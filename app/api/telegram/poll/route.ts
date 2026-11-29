/**
 * Polls multiple Telegram channels for new messages and fires them
 * through the signal parser → Alpaca Paper + Schwab Live execution.
 * Called by Vercel cron every minute, 24/7 — signals logged for learning any time.
 *
 * Channels (in priority order):
 *  - SF Trades (Pavan exclusive paid): HIGHEST PRIORITY — full trade execution
 *  - US Equities (@OptionT1):          ACTIVE — full trade execution
 *  - Jimmy Trader's Life:              ACTIVE — crypto-mapped execution
 *  - SF Essential Trades (public):     LEARN ONLY — muted, no trade execution
 */

export const runtime = 'nodejs'
export const maxDuration = 300

import { NextResponse } from 'next/server'
import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'
import { getStoredSession, saveSession, TG_SESSION_SF } from '@/lib/telegram-client'
import { parseSignal, isWorthClassifying, isOptionsSignal, isOCCSymbol } from '@/lib/telegram-signal'
import { addIntention, parseZonePrices } from '@/lib/tg-intentions'
import { resolveOptionToOCC } from '@/lib/options'
import * as Alpaca from '@/lib/alpaca'
import { placeStopOrder, getAccountBalance } from '@/lib/alpaca'
import { parsePavan, holdModeFor } from '@/lib/pavan-parse'
import * as Schwab from '@/lib/schwab'
import { createServiceClient } from '@/lib/supabase-server'
import { claimSignalExecution, markSignalExecution } from '@/lib/signal-dedupe'
import { cronAuthorized } from '@/lib/cron-auth'
import { isZombie } from '@/lib/zombie'
import { calculatePositionSize, exposureCapForConfidence } from '@/lib/risk'
import { PROFILES } from '@/lib/strategy-profiles'
import { groqVisionExtract, tgMediaToDataUrl } from '@/lib/groq-vision'

const API_ID       = parseInt(process.env.TELEGRAM_API_ID ?? '0')
const API_HASH     = process.env.TELEGRAM_API_HASH ?? ''
const BOT_TOKEN    = process.env.TELEGRAM_BOT_TOKEN!
const GROUP_ID     = parseInt(process.env.TELEGRAM_ALLOWED_CHAT_ID ?? '0')
const RELAY_CHAT   = process.env.TELEGRAM_RELAY_CHAT_ID ?? ''   // new relay group chat ID

interface ChannelCfg {
  id: number | string   // numeric ID or '@username'
  name: string
  watermarkKey: string  // key in tb_settings for last-seen message ID
  source: string        // written to tb_learning.source
  tradeEnabled: boolean // false = learn/log only, no order execution
  schwabEnabled: boolean // true = also execute on Schwab live; false = paper only
  skipSpamFilter: boolean // trusted curated channels — don't apply generic spam regex
  signalStyle: string   // injected into AI prompt so Groq knows the channel's signal format
  relayEnabled: boolean // true = forward every raw message to TELEGRAM_RELAY_CHAT_ID as-is
}

// Index + commodity/forex → tradeable ETF equivalents
const INDEX_MAP: Record<string, string> = {
  // Equity indices
  RUT: 'IWM', RTY: 'IWM',
  SPX: 'SPY', ES:  'SPY',
  NDX: 'QQQ', NQ:  'QQQ',
  DJI: 'DIA', YM:  'DIA',
  VIX: 'UVXY',
  // Commodities / forex → best liquid ETF proxy
  XAUUSD: 'GLD', GOLD: 'GLD',
  XAGUSD: 'SLV', SILVER: 'SLV',
  OIL: 'USO', CL: 'USO', CRUDE: 'USO', WTI: 'USO',
  BTC: 'MSTR', BTCUSD: 'MSTR', BITCOIN: 'MSTR',
  ETH: 'COIN', ETHUSD: 'COIN', ETHEREUM: 'COIN',
  NG: 'UNG', NATGAS: 'UNG',
  // Altcoins → COIN (Coinbase) as tradeable crypto proxy
  POL: 'COIN', POLUSDT: 'COIN', MATIC: 'COIN', MATICUSDT: 'COIN', POLYGON: 'COIN',
  SOL: 'COIN', SOLUSDT: 'COIN', SOLANA: 'COIN',
  BNB: 'COIN', BNBUSDT: 'COIN',
  XRP: 'COIN', XRPUSDT: 'COIN', RIPPLE: 'COIN',
  ADA: 'COIN', ADAUSDT: 'COIN', CARDANO: 'COIN',
  DOT: 'COIN', DOTUSDT: 'COIN',
  DOGE: 'MSTR', DOGEUSDT: 'MSTR',
  LINK: 'COIN', LINKUSDT: 'COIN',
  AVAX: 'COIN', AVAXUSDT: 'COIN',
  TON: 'COIN', TONUSDT: 'COIN',
  SUI: 'COIN', SUIUSDT: 'COIN',
  APT: 'COIN', APTUSDT: 'COIN',
  // Crypto mining stocks (already equities)
  RIOT: 'RIOT', MARA: 'MARA', CLSK: 'CLSK',
}

// Pre-AI spam filter — promo/affiliate/prop-firm noise that wastes API tokens
const SPAM_PATTERN = /\b(prop.?firm|subscribe|40%.?off|linktr\.ee|tinyurl|referral|funded.?account|activation.?fee|challenge.*\d+[Kk]|\d+[Kk].*challenge|payouts?|coupon|discount code|get \d+|Join.*free|DM me|click.*link|check.*bio)\b/i

function isSpam(text: string): boolean {
  return SPAM_PATTERN.test(text)
}

function resolveSymbol(sym: string): string {
  return INDEX_MAP[sym.toUpperCase()] ?? sym.toUpperCase()
}

const SF_PAVAN_ID: string | number = (() => {
  const raw = process.env.TELEGRAM_SF_TRADES_CHANNEL_ID ?? ''
  const n = parseInt(raw)
  return isNaN(n) ? raw : n
})()

const CHANNELS: ChannelCfg[] = [
  // ── HIGHEST PRIORITY: Pavan's exclusive paid channel ─────────────────────────
  // Separate watermark from poll-sf relay (tg_last_msg_id_sf_trades) so the two
  // pollers are fully independent — relay copies everything, this one trades.
  ...(SF_PAVAN_ID ? [{
    id:              SF_PAVAN_ID,
    name:            'SF Trades (Pavan)',
    watermarkKey:    'tg_last_trade_id_sf_pavan',
    source:          'sf_pavan',
    tradeEnabled:    true,    // HIGHEST PRIORITY — curated paid signals, execute always
    schwabEnabled:   true,    // SF Trades relay = top priority; execute on Schwab live (conf=90 clears 78% gate, 1.5% risk/trade)
    skipSpamFilter:  true,    // trusted paid channel — never spam-filter
    signalStyle:     `Paid US equity alerts from an expert trader. Read each message as a human trader would — understand what the trader intends, regardless of how it is phrased.

A message is a BUY trade signal if the trader is entering or has entered a stock position with a defined risk (stop loss). The phrasing can vary widely — "buying X", "entering X at Y", "added X", "long X near Y with Z as stop", or any similar intent. Always extract: ticker, entry price, stop loss. Confidence = 90 when a stop is defined.

A message is an EXIT signal if the trader says to close, trim, book profits, or a stop/target was hit on a stock they're in.

A message is LEARN if the trader is giving context, updates on an existing position, sector views, or saying "holding" / "watching" without opening a new trade.

Trust your reading of the message — don't look for specific keywords or formats.`,
    relayEnabled:    false,   // poll-sf handles relay separately — no duplication here
  }] : []),
  // ── Public SF Essential Trades (macro context, learn only) ───────────────────
  {
    id:              parseInt(process.env.TELEGRAM_CHANNEL_ID ?? '-1002381909837'),
    name:            'SF Essential Trades',
    watermarkKey:    'tg_last_msg_id',
    source:          'sf_essential_trades',
    tradeEnabled:    false,   // muted — macro/learn context only
    schwabEnabled:   false,
    skipSpamFilter:  false,
    signalStyle:     'General US equity and macro commentary. May contain watchlists, sector views, earnings previews.',
    relayEnabled:    false,
  },
  {
    id:              '@OptionT1',
    name:            'US Equities',
    watermarkKey:    'tg_last_msg_id_us_equities',
    source:          'us_equities',
    tradeEnabled:    true,
    schwabEnabled:   true,    // US Equities: execute on Schwab live when confidence >= gate
    skipSpamFilter:  true,    // curated channel — skip generic spam regex, trust every message
    signalStyle:     'US equity trading signals. Format: "Buy TICKER at PRICE SL PRICE target PRICE" or "Watch TICKER near PRICE" or momentum callouts like "INTC AMD moving — entry near X". Also posts earnings previews, watchlists, and "X% up today" momentum alerts. Act on explicit BUY/SELL entries only — confidence must be ≥80 to execute. Learn from watchlist, momentum callouts, and any options/SPX/iron fly commentary (type:learn, never type:trade).',
    relayEnabled:    true,   // forward every raw message to relay group as-is
  },
  {
    id:              '@JimmyLeshTrades',
    name:            "Jimmy Trader's Life",
    watermarkKey:    'tg_last_msg_id_jimmy_trades',
    source:          'jimmy_trades',
    tradeEnabled:    true,    // crypto signals → equity proxies via INDEX_MAP (XRP→COIN, BTC→MSTR, etc.)
    schwabEnabled:   true,
    skipSpamFilter:  true,    // curated channel — skip generic spam regex
    signalStyle:     'Crypto futures signals, occasionally US equities. Crypto format: "XRPUSDT LONG entry 0.22 SL 0.21 TP 0.25" or "XRP long, entry X SL Y". Equity format: "Buy TICKER at X SL Y". Also posts "if you entered the trade, TP hit" updates — classify those as exit or learn. Always extract the ticker and direction; the system maps crypto → equity proxies automatically.',
    relayEnabled:    false,
  },
]

// Forward raw message text to the relay group — no parsing, no modification
// Returns true on success so callers can track relay health.
async function tgRelayRaw(channelName: string, text: string): Promise<boolean> {
  if (!RELAY_CHAT || !BOT_TOKEN || !text.trim()) return false
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: RELAY_CHAT,
        text: `📡 [${channelName}]\n\n${text}`,
      }),
    })
    const data = await res.json() as { ok: boolean }
    return data.ok === true
  } catch (e) {
    console.error('[relay]', String(e).slice(0, 80))
    return false
  }
}

const IMG_PROMPT = (caption: string) =>
  `Caption: "${caption}"\nLook at this trading signal image. If it shows a trade setup or brokerage order, respond ONLY with:\nTICKER: XYZ | ACTION: BUY or SELL or TRIM | PRICE: 0 | TARGET: 0\nIf options/futures (not US equity), add | TYPE: OPTIONS\nIf no clear ticker + action visible, respond: NONE`

/**
 * Extract a trade signal from an image attached to a Telegram message.
 * Groq vision only (free tier) — llama-4-scout, falls back to llama-4-maverick.
 */
async function extractImageOCR(
  client: TelegramClient,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  msg: any,
  caption: string,
): Promise<string | null> {
  try {
    const dataUrl = await tgMediaToDataUrl(client, msg)
    if (!dataUrl) return null
    return await groqVisionExtract(dataUrl, IMG_PROMPT(caption))
  } catch (e) {
    console.error('[IMG_OCR]', String(e).slice(0, 80))
    return null
  }
}

async function tgSend(text: string) {
  if (!GROUP_ID) return
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: GROUP_ID, text, parse_mode: 'Markdown' }),
  })
}

export async function GET(req: Request) {
  const db = createServiceClient()

  // Heartbeat first — confirms Vercel is calling this endpoint regardless of auth outcome.
  // This lets the dashboard distinguish "cron down" from "cron running but TG session issue".
  await db.from('tb_settings').upsert({ key: 'tg_cron_ping', value: new Date().toISOString() }).then(() => {}, () => {})

  // Shared fail-closed cron auth (was: `secret !== process.env.CRON_SECRET`,
  // which failed open when CRON_SECRET was unset). Heartbeat above stays first
  // so the dashboard can distinguish "cron down" from "auth rejected".
  if (!cronAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // 29 Nov 2026: the 3-channel poller shares the SF login with poll-sf. They run on alternate minutes and
  // share one run lock, so the login is never used from two places at once (no AUTH_KEY_DUPLICATED).
  const sessionStr = await getStoredSession(TG_SESSION_SF)
  if (!sessionStr) {
    await db.from('tb_settings').upsert({ key: 'tg_status', value: 'no_session' })
    return NextResponse.json({ error: 'Not authenticated. Visit /api/telegram/auth first.' })
  }

  // Single-run lock BEFORE connecting (28 Nov 2026): two overlapping runs on different Vercel
  // instances present one auth key from two IPs -> 406 AUTH_KEY_DUPLICATED. Released at the end of a
  // successful run; a failed run lets it expire (110 s), costing at most one skipped minute.
  const RUN_LOCK = 'tg_shared_run_lock'
  const runStart = Date.now()
  const { data: runLockRow } = await db.from('tb_settings').select('value').eq('key', RUN_LOCK).single()
  if (runLockRow?.value && runStart - Number(runLockRow.value) < 110_000) {
    return NextResponse.json({ ok: true, skipped: 'poll: previous run still active' })
  }
  await db.from('tb_settings').upsert({ key: RUN_LOCK, value: String(runStart) })

  let client: TelegramClient | null = null
  let connectErr: string | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      client = new TelegramClient(new StringSession(sessionStr), API_ID, API_HASH, { connectionRetries: 2, useWSS: true })
      await client.connect()
      connectErr = null
      break
    } catch (e) {
      connectErr = String(e).slice(0, 120)
      // destroy, not disconnect: a half-open gramJS client keeps an update loop that reconnects by itself (28 Nov 2026, AUTH_KEY_DUPLICATED)
      try { await client?.destroy() } catch { /* already down */ }
      client = null
      if (attempt < 2) await new Promise(r => setTimeout(r, 2000 * (attempt + 1)))
    }
  }
  if (!client || connectErr) {
    await db.from('tb_settings').upsert({ key: 'tg_status', value: `error: ${connectErr}` })
    // Alert once per 30 min so we don't spam ourselves
    const { data: lastAlertRow } = await db.from('tb_settings').select('value').eq('key', 'tg_disconnect_alerted_at').single()
    const lastAlert = lastAlertRow?.value ? new Date(lastAlertRow.value).getTime() : 0
    if (BOT_TOKEN && Date.now() - lastAlert > 30 * 60_000) {
      await db.from('tb_settings').upsert({ key: 'tg_disconnect_alerted_at', value: new Date().toISOString() })
      const alertText = `🔴 *3-Channel Poller — Connection Lost*\n\nUS Equities · SF Essential · Jimmy signals paused.\nFailed to connect after 3 attempts.\n\nError: ${connectErr}\n\nVisit /tg-connect to restore.`
      // Alert in both Akhil & myapp AND SF Trades Relay so group members know
      for (const chatId of [GROUP_ID, RELAY_CHAT].filter(Boolean)) {
        await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text: alertText, parse_mode: 'Markdown' }),
        }).catch(() => {})
      }
    }
    return NextResponse.json({ ok: false, error: 'TG connect failed after 3 retries', detail: connectErr })
  }

  try {
    await saveSession(client.session.save() as unknown as string, TG_SESSION_SF)
  } catch { /* non-fatal */ }

  await db.from('tb_settings').upsert({ key: 'tg_last_poll', value: new Date().toISOString() })
  await db.from('tb_settings').upsert({ key: 'tg_status', value: 'ok' })

  // Duplicate-run lock — one lock covers the whole tick across all channels
  const lockKey = `tg_poll_lock_${Date.now()}`
  await db.from('tb_settings').upsert({ key: 'tg_poll_lock', value: lockKey })
  const { data: lockCheck } = await db.from('tb_settings').select('value').eq('key', 'tg_poll_lock').single()
  if (lockCheck?.value !== lockKey) {
    await client.destroy().catch(() => {})
    await db.from('tb_settings').upsert({ key: RUN_LOCK, value: '0' }).then(() => {}, () => {})
    return NextResponse.json({ ok: true, skipped: 'concurrent poll detected' })
  }

  const profile      = PROFILES.alpaca_paper
  const schwabProfile = PROFILES.schwab
  const equity       = (await getAccountBalance()) ?? 100_000

  const allResults: Record<string, unknown>[] = []

  for (const ch of CHANNELS) {
    // Load watermark for this channel
    const { data: lastData } = await db.from('tb_settings').select('value').eq('key', ch.watermarkKey).single()
    const lastId = parseInt(lastData?.value ?? '0')

    let messages: Awaited<ReturnType<typeof client.getMessages>>
    try {
      messages = await client.getMessages(ch.id, { limit: 10 })
    } catch (e) {
      allResults.push({ channel: ch.name, error: `getMessages failed: ${String(e).slice(0, 80)}` })
      continue
    }

    const newMsgs = messages
      .filter((m) => m.id > lastId && (m.text?.length > 5 || m.media != null))
      .sort((a, b) => b.id - a.id)
      .slice(0, 5)

    if (newMsgs.length === 0) {
      allResults.push({ channel: ch.name, checked: messages.length, new: 0 })
      continue
    }

    const maxId = Math.max(...newMsgs.map((m) => m.id))
    await db.from('tb_settings').upsert({ key: ch.watermarkKey, value: String(maxId) })

    const chResults = await Promise.all(newMsgs.map(async (msg) => {
      let text = msg.text ?? ''

      // Relay raw message to relay group BEFORE any parsing or filtering
      if (ch.relayEnabled && text.trim()) {
        const relayed = await tgRelayRaw(ch.name, text)
        if (relayed) {
          // Track health — dashboard uses this to show last relay time
          await db.from('tb_settings').upsert({ key: 'tg_relay_last_msg', value: new Date().toISOString() }).then(() => {}, () => {})
        }
      }

      // Image OCR: run before isWorthClassifying so image-only messages get classified
      if (msg.media && ch.tradeEnabled) {
        const ocrResult = await extractImageOCR(client, msg, text)
        if (ocrResult) {
          text = text ? `${text} | [IMG]: ${ocrResult}` : ocrResult
          console.log(`[IMG_OCR][${ch.name}] msg#${msg.id}: ${ocrResult}`)
        }
      }

      // Trusted channels (skipSpamFilter=true): send everything to Groq — don't keyword-gate.
      // Pattern matching misses signals that don't use exact buy/sell words (e.g. "entering X at Y").
      // Untrusted channels: still pre-filter to save Groq calls on obvious noise.
      if (!ch.skipSpamFilter && !isWorthClassifying(text)) return { id: msg.id, type: 'ignore' }

      // Spam gate — only apply to untrusted/muted channels.
      // Active trade channels (@OptionT1, @JimmyLeshTrades) are curated — never spam-filter them.
      if (!ch.skipSpamFilter && isSpam(text)) {
        await db.from('tb_alerts').insert({ type: 'INFO', symbol: null, message: `🚫 ${ch.name} [spam]: ${text.slice(0, 80)}` })
        return { id: msg.id, type: 'spam' }
      }

      // Closed-trade result (e.g. "XAUUSD TP hit +$4,769") — extract commodity insight
      // without burning a full AI classify call. Map to equity proxy and store as learning.
      const CRYPTO_PATTERN = 'XAUUSD|XAGUSD|BTC\\w*|ETH\\w*|OIL|CRUDE|CL|NG|GOLD|SILVER|POL\\w*|MATIC\\w*|SOL\\w*|XRP\\w*|ADA\\w*|BNB\\w*|DOGE\\w*|LINK\\w*|AVAX\\w*'
      const tpMatch = text.match(new RegExp(`\\b(${CRYPTO_PATTERN})\\b.*\\bTP\\s*(hit|secured|done)\\b`, 'i'))
                   ?? text.match(new RegExp(`\\bTP\\s*(hit|secured|done|\\d)\\b.*\\b(${CRYPTO_PATTERN})\\b`, 'i'))
                   ?? text.match(/\bfirst\s+tp\s+secured\b.*\b([A-Z]{2,8}USDT?)\b/i)
                   ?? text.match(/\b([A-Z]{2,8}USDT?)\b.*\bfirst\s+tp\s+secured\b/i)
      if (tpMatch) {
        const raw = tpMatch[1].toUpperCase()
        const etf = resolveSymbol(raw)
        const pnlM = text.match(/\+\$?([\d,]+)/)
        const pnlStr = pnlM ? ` (+$${pnlM[1]})` : ''
        await db.from('tb_learning').insert({
          symbol: etf, source: ch.source, sentiment: 'bullish', sector: 'commodities',
          insight: `${raw} TP hit${pnlStr} — ${raw} running, ${etf} is the equity proxy. Momentum signal.`,
          created_at: new Date().toISOString(),
        })
        await addIntention({ symbol: etf, type: 'watch_only', urgency: 'medium', price_zone: null, context: `${raw} TP hit${pnlStr} — momentum`, expires_hours: 24 })
        const tgMsg = `📚 *${ch.name} insight* 🟢\n${raw} TP hit${pnlStr} — mapped to *${etf}* · Adding to scanner watchlist for 24h`
        await tgSend(tgMsg)
        await db.from('tb_alerts').insert({ type: 'INFO', symbol: etf, message: tgMsg.replace(/\*/g, '') })
        return { id: msg.id, type: 'commodity_learn', symbol: etf }
      }

      // Multi-leg options — log only
      if (isOptionsSignal(text)) {
        await db.from('tb_alerts').insert({ type: 'INFO', symbol: null, message: `📊 ${ch.name} [complex-options]: ${text.slice(0, 120)}` })
        return { id: msg.id, type: 'options_learn' }
      }

      const signal = await parseSignal(text, ch.name, ch.signalStyle)
      if (signal.type === 'ignore') return { id: msg.id, type: 'ignore' }

      // Normalize LONG→BUY and SHORT→SELL (some channels use futures-style language)
      if ('action' in signal && signal.action) {
        const a = String(signal.action).toUpperCase()
        if (a === 'LONG')  (signal as unknown as Record<string, unknown>).action = 'BUY'
        if (a === 'SHORT') (signal as unknown as Record<string, unknown>).action = 'SELL'
      }

      // Reject symbols that can't be valid US equity tickers (numbers, spaces, too long)
      if ((signal.type === 'trade' || signal.type === 'exit') && 'symbol' in signal && signal.symbol) {
        const sym = String(signal.symbol)
        if (!/^[A-Z]{1,6}$/.test(sym)) {
          await tgSend(`⚠️ *Skip ${sym}* (${ch.name}) — invalid ticker format, ignoring signal`)
          return { id: msg.id, type: 'skip_bad_symbol', symbol: sym }
        }
      }

      // Resolve index/commodity symbols → ETF for TRADE and EXIT signals
      if ((signal.type === 'trade' || signal.type === 'exit') && 'symbol' in signal && signal.symbol) {
        const resolved = resolveSymbol(signal.symbol)
        if (resolved !== signal.symbol) {
          console.log(`[tg-poll] ${ch.name}: mapped ${signal.symbol} → ${resolved}`)
          ;(signal as unknown as Record<string, unknown>).symbol = resolved
          // Crypto SL is in crypto price units — invalid for the equity proxy.
          // Null it so the equity SL is auto-calculated from livePrice below.
          ;(signal as unknown as Record<string, unknown>).stop_loss = null
        }
      }

      // ── EXIT ──────────────────────────────────────────────────────────────────
      if (signal.type === 'exit') {
        const { data: openTrade } = await db.from('tb_trades')
          .select('id, quantity, broker').eq('symbol', signal.symbol).eq('status', 'OPEN').limit(1).single()

        if (openTrade) {
          const broker = openTrade.broker as string
          // DEDUP: shared cross-path claim — the Mac ingest path may be
          // processing the same message concurrently. Loser skips.
          const exitBroker = (broker === 'schwab' ? 'schwab' : 'alpaca_paper') as 'schwab' | 'alpaca_paper'
          const exitClaim = { source: ch.source, msgId: msg.id, symbol: signal.symbol, action: 'SELL' as const, broker: exitBroker }
          if (!(await claimSignalExecution(db, exitClaim, ch.name))) {
            return { id: msg.id, type: 'exit_duplicate', symbol: signal.symbol }
          }
          const sellOrder = broker === 'schwab'
            ? await Schwab.placeOrder(signal.symbol, openTrade.quantity, 'SELL', 'MARKET')
            : await Alpaca.placeOrder(signal.symbol, openTrade.quantity, 'SELL', 'MARKET')
          await markSignalExecution(db, exitClaim, sellOrder.status === 'PLACED' ? 'PLACED' : 'FAILED', (sellOrder as { order_id?: string }).order_id ?? null)

          if (sellOrder.status === 'PLACED') {
            await db.from('tb_trades').update({ status: 'CLOSED', closed_at: new Date().toISOString(), reason: `TG exit: ${signal.reason}` }).eq('id', openTrade.id)
          }

          await db.from('tb_alerts').insert({ type: 'SELL', symbol: signal.symbol, message: `🚨 TG EXIT ${signal.symbol} — ${signal.summary} [${sellOrder.status}]` })
          await tgSend(`🚨 *${ch.name} Exit: ${signal.symbol}*\n${signal.summary}\nStatus: ${sellOrder.status} · ${broker}`)
          return { id: msg.id, type: 'exit', symbol: signal.symbol }
        }

        await tgSend(`📌 *${signal.symbol} exit signal* (not held) — ${ch.name}`)
        return { id: msg.id, type: 'exit_not_held', symbol: signal.symbol }
      }

      // ── LEARN ─────────────────────────────────────────────────────────────────
      if (signal.type === 'learn') {
        const learnMsg = `📚 ${ch.name} [${signal.sentiment}${signal.sector ? ' · ' + signal.sector : ''}]: ${signal.summary}${signal.symbols.length ? ` [${signal.symbols.join(', ')}]` : ''}`
        await db.from('tb_alerts').insert({ type: 'INFO', symbol: signal.symbols[0] ?? null, message: learnMsg })

        const isMacroSignal = signal.symbols.length === 0
        // Only update macro stance when the signal actually discusses market/index direction.
        // Personal account updates, options P/L summaries, and "X trades closed" messages
        // have no directional info and should never flip the scanner's macro gate.
        const hasMacroKeyword = /\b(SPX|SPY|QQQ|IWM|RUT|NDX|DJI|market|indices|index|gap.?down|gap.?up|broad.?market|macro|regime|risk.?off|risk.?on|sell.?off|rally|correction)\b/i.test(signal.summary)

        // ── Economic event detection ───────────────────────────────────────────
        // FOMC, CPI, NFP, or any "big move expected" language → pause new live entries
        // for a 2-hour window around the event time mentioned in the message.
        // "huge moves on both sides from 1pm CST" / "FOMC at 2pm ET" → pause 1:30–3:30 ET
        const EVENT_KW = /\b(FOMC|CPI|NFP|payroll|fed.?(meeting|decision|rate)|rate.?decision|rate.?hike|rate.?cut|jobs.?report|inflation.?report|powell)\b/i
        const BIG_MOVE_KW = /\b(huge.?move|big.?move|both.?side|volatile|whipsaw|choppy)\b/i
        const rawText = msg.text ?? ''
        if ((EVENT_KW.test(rawText) || BIG_MOVE_KW.test(rawText))) {
          // Extract time mention — must be "H:MM" format OR "H am/pm" (with meridiem or TZ).
          // Bare numbers like "60%" or "7507" are NOT valid times — reject them.
          // Valid: "2pm ET", "1:30 CST", "14:00 UTC". Invalid: "60%", "SPX 7507".
          const timeMatch = rawText.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\s*(CST|CDT|EST|ET|EDT|CT|UTC)?\b/i)
                         ?? rawText.match(/\b(\d{1,2})\s*(am|pm)\s*(CST|CDT|EST|ET|EDT|CT|UTC)?\b/i)
          let pauseUntil: Date | null = null
          if (timeMatch) {
            let hour = parseInt(timeMatch[1], 10)
            // Reject obviously invalid hours (> 23) — catches any remaining bad matches
            if (hour <= 23) {
              const meridiem = (timeMatch[3] ?? timeMatch[2] ?? '').toLowerCase()
              const tz = (timeMatch[4] ?? timeMatch[3] ?? 'ET').toUpperCase()
              if (meridiem === 'pm' && hour < 12) hour += 12
              if (meridiem === 'am' && hour === 12) hour = 0
              const tzOffset: Record<string, number> = { CST: 1, CDT: 1, CT: 1, EST: 0, EDT: 0, ET: 0, UTC: -5 }
              const etHour = hour + (tzOffset[tz] ?? 0)
              const now = new Date()
              const eventET = new Date(now)
              eventET.setUTCHours(etHour + 5, 0, 0, 0)  // ET = UTC-5 (rough)
              const pauseStart = new Date(eventET.getTime() - 30 * 60_000)
              pauseUntil = new Date(eventET.getTime() + 90 * 60_000)
              if (Date.now() < pauseUntil.getTime()) {
                await db.from('tb_settings').upsert({
                  key: 'event_pause_until',
                  value: JSON.stringify({ until: pauseUntil.toISOString(), reason: rawText.slice(0, 120), set_at: new Date().toISOString() }),
                })
                await tgSend(`⏸️ *Event pause set* — no new live entries from ${pauseStart.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET until ${pauseUntil.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET\nReason: ${rawText.slice(0, 80)}`)
              }
            }
          } else if (EVENT_KW.test(rawText)) {
            // Named event (FOMC/CPI/NFP) but no parseable time → 3h safety pause
            pauseUntil = new Date(Date.now() + 3 * 3600_000)
            await db.from('tb_settings').upsert({
              key: 'event_pause_until',
              value: JSON.stringify({ until: pauseUntil.toISOString(), reason: rawText.slice(0, 120), set_at: new Date().toISOString() }),
            })
            await tgSend(`⏸️ *Event pause set (3h)* — FOMC/CPI/NFP detected, pausing live entries\n${rawText.slice(0, 80)}`)
          }
          // BIG_MOVE_KW without a parseable time and without EVENT_KW → no pause (just volatile language, not an event)
        }

        if (isMacroSignal) {
          await db.from('tb_learning').insert({
            symbol: null, source: ch.source, sentiment: signal.sentiment,
            sector: signal.sector ?? null, insight: signal.summary, created_at: new Date().toISOString(),
          })
          if (hasMacroKeyword) {
            if (signal.sentiment === 'bearish') {
              await db.from('tb_settings').upsert({ key: 'tg_macro_stance', value: JSON.stringify({ stance: 'bearish', set_at: new Date().toISOString(), insight: signal.summary }) })
              await tgSend(`🛑 *Macro bearish stance saved* (${ch.name}) — AI scanner will pause new entries for 18h\n${signal.summary}`)
            } else if (signal.sentiment === 'bullish') {
              await db.from('tb_settings').upsert({ key: 'tg_macro_stance', value: JSON.stringify({ stance: 'bullish', set_at: new Date().toISOString(), insight: signal.summary }) })
            }
          }
        } else {
          for (const sym of signal.symbols) {
            await db.from('tb_learning').insert({
              symbol: sym, source: ch.source, sentiment: signal.sentiment,
              sector: signal.sector, insight: signal.summary + (signal.watch_zone ? ` Watch zone: ${signal.watch_zone}` : ''),
              created_at: new Date().toISOString(),
            })

            // TG_WATCH: write to tb_alerts so the scan gives this symbol a +8 confidence boost.
            // Only for active channels with bullish/actionable signals — gives scanner a nudge.
            if (ch.tradeEnabled && signal.actionable && (signal.sentiment === 'bullish' || signal.sentiment === 'neutral')) {
              await db.from('tb_alerts').insert({
                type: 'TG_WATCH', symbol: sym, broker: null,
                message: `[${ch.name}] watchlist/momentum: ${signal.summary.slice(0, 100)}`,
              })
              console.log(`[TG][${ch.name}] WATCH ${sym} — +8 scan boost queued | ${signal.summary.slice(0, 60)}`)
            }

            if (signal.sentiment === 'bullish' || signal.sentiment === 'neutral') {
              const priceZone = signal.watch_zone ? parseZonePrices(signal.watch_zone) : null
              const isHoldSignal = /hold|don'?t.exit|remain.bullish|stay.in|keep/i.test(signal.summary)
              if (isHoldSignal) {
                await addIntention({ symbol: sym, type: 'hold_position', urgency: 'high', price_zone: null, context: signal.summary.slice(0, 120), expires_hours: 24 })
              } else if (priceZone) {
                await addIntention({ symbol: sym, type: 'buy_zone', urgency: 'medium', price_zone: priceZone, context: signal.summary.slice(0, 120), expires_hours: 72 })
              } else if (signal.actionable) {
                await addIntention({ symbol: sym, type: 'watch_only', urgency: 'low', price_zone: null, context: signal.summary.slice(0, 120), expires_hours: 48 })
              }
            } else if (signal.sentiment === 'bearish') {
              await addIntention({ symbol: sym, type: 'avoid', urgency: 'high', price_zone: null, context: signal.summary.slice(0, 120), expires_hours: 48 })
            }
          }
        }

        const sentimentTag = signal.sentiment === 'bearish' ? '🔴' : signal.sentiment === 'bullish' ? '🟢' : '⚪'
        const watchTag = signal.watch_zone ? `\n👁 Watch zone: ${signal.watch_zone}` : ''
        // Muted channel + actionable signal with a ticker → surface as 💡 Suggestion (not muted noise)
        if (!ch.tradeEnabled && signal.actionable && signal.symbols.length > 0) {
          await tgSend(`💡 *SF Trades Suggestion* ${sentimentTag}\n${signal.summary}${signal.symbols.length ? `\nTickers: ${signal.symbols.join(', ')}` : ''}${watchTag}\n_(watch manually — IPO/setup not auto-traded)_`)
        } else {
          const mutedTag = !ch.tradeEnabled ? ' _(muted)_' : ''
          await tgSend(`📚 *${ch.name} insight*${mutedTag} ${sentimentTag}\n${signal.summary}${signal.symbols.length ? `\nTickers: ${signal.symbols.join(', ')}` : ''}${watchTag}`)
        }

        // Only trigger AI scanner for active (non-muted) channels
        if (ch.tradeEnabled) {
          const DEFENSIVE_PATTERN = /book.*(gain|profit|partial)|hold.*(cash|off)|precaution|step\s*back|minor\s*pull|small\s*account|reduce|trim|caution|wait\s*for|not.*buy/i
          const isDefensive = DEFENSIVE_PATTERN.test(signal.summary)
          let macroIsBearish = false
          try {
            const { data: macroRow } = await db.from('tb_settings').select('value').eq('key', 'tg_macro_stance').single()
            if (macroRow?.value) {
              const macro = JSON.parse(macroRow.value) as { stance: string; set_at: string }
              macroIsBearish = macro.stance === 'bearish' && (Date.now() - new Date(macro.set_at).getTime()) < 18 * 3600000
            }
          } catch { /* non-fatal */ }

          const isDipSignal = signal.actionable && signal.sentiment === 'bullish' && isMacroSignal && !isDefensive && !macroIsBearish
          if (isDipSignal) {
            const appUrl = process.env.VERCEL_APP_URL ?? 'https://trading-bot-hazel-one.vercel.app'
            fetch(`${appUrl}/api/engine?secret=${process.env.CRON_SECRET}&source=tg_dip_signal`, { method: 'POST' }).catch(() => {})
            await tgSend(`🔍 *Dip signal (${ch.name}) — triggering AI scanner now*\nLooking for buy setups across watchlist...`)
          } else if (signal.actionable && signal.sentiment === 'bullish' && isMacroSignal && (isDefensive || macroIsBearish)) {
            await tgSend(`📌 *Bullish but cautious* (${ch.name}) — scanner NOT triggered${macroIsBearish ? ' (macro bearish stance active)' : ' (defensive signal)'}`)
          }
        }

        return { id: msg.id, type: 'learn', summary: signal.summary }
      }

      // ── TRADE EXECUTION (active channels only) ────────────────────────────────
      if (!ch.tradeEnabled) {
        // Muted channel — log the signal but don't trade
        await db.from('tb_alerts').insert({ type: 'INFO', symbol: signal.symbol ?? null, message: `[MUTED] ${ch.name}: ${signal.action ?? ''} ${signal.symbol ?? ''} — not executed` })
        return { id: msg.id, type: 'muted', channel: ch.name }
      }

      // Guard 1: BUY — skip if we already hold this symbol
      if (signal.action === 'BUY') {
        const { data: existing } = await db.from('tb_trades')
          .select('id').eq('symbol', signal.symbol).eq('status', 'OPEN').eq('broker', 'alpaca_paper').limit(1)
        if (existing && existing.length > 0) {
          await tgSend(`⚠️ *Skipped ${signal.symbol}* — already have open position`)
          return { id: msg.id, type: 'skip', reason: 'already_open' }
        }
      }

      // Guard 2: SELL — verify we actually hold the position in Alpaca (not just tb_trades)
      // tb_trades can have stale OPEN records from positions already closed by monitor/stop crons.
      if (signal.action === 'SELL') {
        const livePositions = await Alpaca.getPositions()
        const livePos = livePositions.find((p) => p.symbol === signal.symbol && p.quantity > 0)
        if (!livePos) {
          await tgSend(`📌 *Skipped SELL ${signal.symbol}* (${ch.name}) — not held in Alpaca, no short selling`)
          return { id: msg.id, type: 'skip', reason: 'not_held_live' }
        }
        // Execute as a full position close using the actual held quantity
        // DEDUP: shared cross-path claim — same message via Mac ingest path would double-sell.
        const sellClaim = { source: ch.source, msgId: msg.id, symbol: signal.symbol, action: 'SELL' as const, broker: 'alpaca_paper' as const }
        if (!(await claimSignalExecution(db, sellClaim, ch.name))) {
          return { id: msg.id, type: 'sell_duplicate', symbol: signal.symbol }
        }
        const closeOrder = await Alpaca.closePosition(signal.symbol)
        await markSignalExecution(db, sellClaim, closeOrder.status === 'PLACED' ? 'PLACED' : 'FAILED', (closeOrder as { order_id?: string }).order_id ?? null)
        const status = closeOrder.status === 'PLACED' ? 'CLOSED' : 'FAILED'
        await db.from('tb_trades').update({ status: 'CLOSED', closed_at: new Date().toISOString(), reason: `TG SELL: ${ch.name} (conf=${signal.confidence}%)` })
          .eq('symbol', signal.symbol).eq('status', 'OPEN').eq('broker', 'alpaca_paper')
        await tgSend(`${status === 'CLOSED' ? '✅' : '❌'} *${ch.name} → SELL ${livePos.quantity} ${signal.symbol}* — ${status}`)
        return { id: msg.id, type: 'sell', symbol: signal.symbol, status }
      }

      // Guard 3: block after market hours
      const etHour = new Date().toLocaleString('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false })
      const afterHours = parseInt(etHour) >= 16 || parseInt(etHour) < 9
      const afterHoursTag = afterHours ? ' [FILLS AT OPEN]' : ''

      // ── Options single-leg: route through dedicated options handler ─────────────
      // Groq returns either a raw OCC symbol OR the human-readable "TICKER STRIKE TYPE DATE"
      // format. Detect and resolve the human-readable one to OCC first.
      const optDescMatch = signal.symbol.match(/^([A-Z]{1,6})\s+([\d.]+)\s+(CALL|PUT|C|P)\s+(\d{4}-\d{2}-\d{2})$/i)
      if (optDescMatch && signal.action === 'BUY') {
        const liveQuoteForOpts = await Alpaca.getQuote(optDescMatch[1])
        const underlyingPrice = liveQuoteForOpts?.price ?? 0
        const resolved = await resolveOptionToOCC(signal.symbol, underlyingPrice)
        if (!resolved) {
          await tgSend(`⚠️ *Options skipped* (${ch.name}) — could not find contract for ${signal.symbol}`)
          return { id: msg.id, type: 'skip', reason: 'options_contract_not_found' }
        }
        // Mutate signal to use OCC symbol so the OCC handler below processes it
        ;(signal as unknown as Record<string, unknown>).symbol = resolved.occ
        ;(signal as unknown as Record<string, unknown>).entry_price = resolved.premium
        console.log(`[TG][${ch.name}] options resolved: ${signal.symbol} → ${resolved.occ} (${resolved.displayLabel}) prem~$${resolved.premium.toFixed(2)}`)
      }

      if (isOCCSymbol(signal.symbol)) {
        // OCC symbol → options trade. Place order, journal with raw_symbol for monitor.
        const m = signal.symbol.match(/^([A-Z]+)(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/)
        const displayLabel = m
          ? (() => { const [,und,yy,mm,dd,type,sr] = m; const strike = parseInt(sr)/1000; return `${und} $${strike%1===0?strike.toFixed(0):strike.toFixed(1)}${type} ${parseInt(mm)}/${parseInt(dd)}` })()
          : signal.symbol
        const expiry = m ? `20${m[2]}-${m[3]}-${m[4]}` : null
        const dteDays = expiry ? (new Date(expiry).getTime() - Date.now()) / 86400000 : 999

        if (dteDays < 3) {
          await tgSend(`⚠️ *Skipped options signal* — ${displayLabel} expires in <3 days, too risky`)
          return { id: msg.id, type: 'skip', reason: 'options_expiry_too_close' }
        }



        // Options exposure cap: read from LIVE Alpaca positions to avoid race-condition where
        // two parallel messages both see 0% in tb_trades and both enter before either is committed.
        const livePositions   = await Alpaca.getPositions()
        const currentOptExp   = livePositions
          .filter((p) => p.asset_type === 'OPTION')
          .reduce((s, p) => s + Math.abs(p.market_value), 0)
        const optExpPct = currentOptExp / equity
        if (optExpPct >= 0.15) {
          await tgSend(`⚠️ *Options skipped* — ${displayLabel}\nLive options exposure ${(optExpPct * 100).toFixed(1)}% ≥ 15% cap. Close existing options first.`)
          return { id: msg.id, type: 'skip', reason: 'options_exposure_cap' }
        }

        // Size by premium risk: risk 2% of equity on premium paid (tighter than equity trades)
        const premiumPerShare = signal.entry_price ?? 5  // fallback estimate
        const maxRiskDollars  = equity * 0.02            // was 0.03 — tighter options sizing
        const contracts       = Math.max(1, Math.floor(maxRiskDollars / (premiumPerShare * 100)))

        // DEDUP: shared cross-path claim on the resolved OCC symbol.
        const optClaim = { source: ch.source, msgId: msg.id, symbol: signal.symbol, action: String(signal.action), broker: 'alpaca_paper' as const }
        if (!(await claimSignalExecution(db, optClaim, ch.name))) {
          return { id: msg.id, type: 'options_duplicate', symbol: displayLabel }
        }
        const order = await Alpaca.placeOrder(signal.symbol, contracts, signal.action, 'MARKET')
        await markSignalExecution(db, optClaim, order.status === 'PLACED' ? 'PLACED' : 'FAILED', (order as { order_id?: string }).order_id ?? null)

        await db.from('tb_alerts').insert({
          type: signal.action, symbol: signal.symbol,
          message: `${ch.name} → OPTIONS ${signal.action} ${contracts}x ${displayLabel} [conf:${signal.confidence}%]${afterHoursTag} — ${order.status}`,
        })

        if (order.status === 'PLACED' && signal.action === 'BUY') {
          await db.from('tb_trades').insert({
            symbol: displayLabel, broker: 'alpaca_paper', action: 'BUY',
            quantity: contracts, entry_price: premiumPerShare,
            status: 'OPEN',
            confidence: signal.confidence, strategy: 'OPTION',
            reason: `raw_symbol=${signal.symbol} | option_expiry=${expiry} | stop=25%prem | TG: ${ch.name} | order=${order.order_id ?? 'n/a'}`,
          })
          await tgSend(`📈 *Options BUY* (${ch.name})\n${displayLabel} · ${contracts} contract${contracts > 1 ? 's' : ''} @ est $${premiumPerShare}/sh\nExpiry: ${expiry} · DTE: ${Math.floor(dteDays)}d\nStop: -25% premium | Target: +80%/+100%`)
        }
        return { id: msg.id, type: 'options_trade', symbol: displayLabel }
      }

      const liveQuote = await Alpaca.getQuote(signal.symbol)
      // Skip if Alpaca doesn't know this symbol — crypto ticker, UK stock, bad parse, etc.
      if (!liveQuote) {
        await tgSend(`⚠️ *Skip ${signal.symbol}* (${ch.name}) — not found in Alpaca, may not be a US equity`)
        return { id: msg.id, type: 'skip_invalid_symbol', symbol: signal.symbol }
      }
      const livePrice = liveQuote.price ?? signal.entry_price
      // Deep recovery sizing: account down >18% ($82K) → cap each TG position at 5%.
      // Normal mode: use confidence-based cap (up to 20% for 90% conf TG signals).
      // $67K account was getting 1558-share SHLS entries = 20% of account from one TG signal.
      const isDeepRecovery = equity < 82_000
      const isRecovery     = equity < 92_000
      const baseCap = exposureCapForConfidence(signal.confidence)
      const exposureCap = isDeepRecovery ? Math.min(baseCap, 0.05) : isRecovery ? Math.min(baseCap, 0.08) : baseCap
      const sizing = livePrice
        ? calculatePositionSize(equity, livePrice, profile.initial_stop_pct, profile.risk_pct, exposureCap)
        : { qty: 10 }
      const qty = sizing.qty

      // Resolve the display symbol for logging (handles crypto mapping that already happened above)
      const displaySym = signal.symbol
      console.log(`[TG][${ch.name}] ${signal.action} ${qty} ${displaySym} @ ${livePrice ? `$${livePrice}` : 'market'} SL${signal.stop_loss ?? 'auto'} conf=${signal.confidence}%${afterHoursTag}`)

      // Pavan marks 90% of his calls "purchase type as: Investment" — multi-year
      // theses with a wide stop, not swings. Journaling them as hold_mode=swing
      // applied day-trade exit logic to positions meant to be held for years.
      // Read it off his own wording rather than the LLM: it is an exact phrase.
      const pavanMeta = parsePavan(text)
      const holdMode  = holdModeFor(pavanMeta.purchase_type)

      // Duplicate-entry guard. The Schwab path below already checks this; the paper
      // path did not, so the same Pavan message arriving through two routes double-bought:
      // 2026-09-08 HIMX took 879 shares via /telegram/ingest at 16:49 and another 219
      // via this poller at 16:50. Same signal, two positions, twice the risk.
      if (signal.action === 'BUY') {
        const heldAlready = await Alpaca.getPositions()
          .then(ps => ps.some(p => p.symbol === signal.symbol))
          .catch(() => false)
        if (heldAlready) {
          await db.from('tb_alerts').insert({
            type: 'INFO', symbol: signal.symbol,
            message: `[DEDUP] ${ch.name} → BUY ${signal.symbol} skipped — already holding on alpaca_paper`,
          })
          return { id: msg.id, type: 'skip_already_held', symbol: signal.symbol }
        }
      }

      // DEDUP: shared cross-path claim — the money fix. Concurrent/overlapping
      // runs processing the same message: exactly one wins, the rest skip.
      const buyClaim = { source: ch.source, msgId: msg.id, symbol: signal.symbol, action: String(signal.action), broker: 'alpaca_paper' as const }
      if (!(await claimSignalExecution(db, buyClaim, ch.name))) {
        return { id: msg.id, type: 'trade_duplicate', symbol: signal.symbol }
      }
      const order = await Alpaca.placeOrder(signal.symbol, qty, signal.action, 'MARKET')
      await markSignalExecution(db, buyClaim, order.status === 'PLACED' ? 'PLACED' : 'FAILED', (order as { order_id?: string }).order_id ?? null)
      const stopPrice = signal.stop_loss ?? (livePrice ? Math.round(livePrice * (1 - profile.initial_stop_pct) * 100) / 100 : null)

      console.log(`[TG][${ch.name}] ${displaySym} order → ${order.status}`)

      await db.from('tb_alerts').insert({
        type: signal.action,
        symbol: signal.symbol,
        message: `${ch.name} → ${signal.action} ${qty} ${signal.symbol} mkt${stopPrice ? ` SL$${stopPrice}` : ''} [conf:${signal.confidence}%]${afterHoursTag} — ${order.status}`,
      })

      if (order.status === 'PLACED' && signal.action === 'BUY') {
        await db.from('tb_learning').insert({
          symbol: signal.symbol, source: ch.source, sentiment: 'bullish', sector: null,
          insight: `Advisor recommended BUY at market, SL $${stopPrice ?? 'N/A'}, confidence ${signal.confidence}%`,
          created_at: new Date().toISOString(),
        })

        if (stopPrice && !afterHours) {
          // A TG trade skips every internal trailing/time exit, so this broker-side
          // stop is its ONLY protection. Swallowing the failure left positions
          // completely unguarded — surface it loudly instead.
          const stopOk = await placeStopOrder(signal.symbol, qty, stopPrice)
            .then(() => true).catch(() => false)
          if (!stopOk) {
            await tgSend(`🔴 *STOP ORDER FAILED* — ${signal.symbol} (alpaca_paper)\n\nPosition is OPEN with NO broker stop, and TG trades skip internal exits.\nIntended stop: $${stopPrice}\n\nPlace it manually or close the position.`)
            await db.from('tb_alerts').insert({
              type: 'WARN', symbol: signal.symbol,
              message: `[TG] stop order FAILED for ${signal.symbol} @ $${stopPrice} — position unguarded`,
            })
          }
        }

        const { error: insertErr } = await db.from('tb_trades').insert({
          symbol: signal.symbol, broker: 'alpaca_paper', action: 'BUY',
          quantity: qty, entry_price: livePrice ?? 0,
          confidence: signal.confidence,
          status: 'OPEN',
          strategy: 'TG_SIGNAL',   // explicit label so health cron doesn't re-journal as RECOVERED
          // tg_trade=1 → monitor/close/health follow signal's SL only, not internal rules
          reason: `TG: ${ch.name} | stop=$${stopPrice ?? 0}${signal.target ? ` | target=$${signal.target}` : ''} | hold_mode=${holdMode} | tg_trade=1${pavanMeta.purchase_type ? ` | purchase_type=${pavanMeta.purchase_type}` : ''}${pavanMeta.trade_id ? ` | trade_id=${pavanMeta.trade_id}` : ''} | order=${order.order_id ?? 'n/a'}`,
        })
        // A failed insert means the broker holds a position with NO journal row.
        // health-cron then re-journals it as RECOVERED, losing tg_trade=1 and the
        // signal's stop — so the trade silently falls back to internal exit rules.
        // This went unnoticed for months (order_id/target_price columns never existed).
        if (insertErr) {
          console.error(`[TG] tb_trades insert failed for ${signal.symbol}: ${insertErr.message}`)
          await tgSend(`🔴 *Journal write FAILED* — ${signal.symbol} (alpaca_paper)\n\nOrder was PLACED at the broker but tb_trades insert failed:\n\`${insertErr.message}\`\n\nPosition is UNTRACKED — it will be re-journaled as RECOVERED and lose its signal stop.`)
        }
      }

      // ── SCHWAB LIVE (only if channel has schwabEnabled=true) ─────────────────
      // SF Pavan is paper-only until pattern is proven. US Equities + Jimmy → Schwab enabled.
      let schwabNote = ''
      if (ch.schwabEnabled && signal.action === 'BUY' && !afterHours && signal.confidence >= schwabProfile.min_confidence) {
        try {
          const [schwabPositions, schwabBalance] = await Promise.all([Schwab.getPositions(), Schwab.getAccountBalance()])
          const schwabEquity = schwabBalance ?? 2000
          const alreadyOpen = schwabPositions.some(p => p.symbol === signal.symbol)
          const atMaxPositions = schwabPositions.length >= schwabProfile.max_positions
          // ZOMBIE guard (Bug 2): never re-enter a broker-persisted zombie until
          // manually reviewed (clear via /api/cron/health?clear_zombie=SYMBOL).
          const zombied = await isZombie(db, 'schwab', signal.symbol)

          if (!alreadyOpen && !atMaxPositions && !zombied) {
            const schwabQty = livePrice
              ? calculatePositionSize(schwabEquity, livePrice, schwabProfile.initial_stop_pct, schwabProfile.risk_pct, 0.25).qty
              : 1
            // DEDUP: shared cross-path claim — the same signal arriving via
            // overlapping runs fired 2x on Schwab (RKLB 2026-09-17). Loser skips.
            const schwabClaim = { source: ch.source, msgId: msg.id, symbol: signal.symbol, action: 'BUY' as const, broker: 'schwab' as const }
            const schwabClaimWon = await claimSignalExecution(db, schwabClaim, ch.name)
            const schwabOrder = schwabClaimWon ? await Schwab.placeOrder(signal.symbol, schwabQty, 'BUY', 'MARKET') : null
            if (!schwabClaimWon) {
              schwabNote = `\n📌 Schwab: duplicate suppressed — already executed for this signal`
            } else {
              await markSignalExecution(db, schwabClaim, schwabOrder!.status === 'PLACED' ? 'PLACED' : 'FAILED', (schwabOrder as unknown as { order_id?: string | null }).order_id ?? null)
            }

            if (schwabOrder && schwabOrder.status === 'PLACED') {
              const schwabStop = stopPrice ?? (livePrice ? Math.round(livePrice * (1 - schwabProfile.initial_stop_pct) * 100) / 100 : null)
              const { error: schwabInsertErr } = await db.from('tb_trades').insert({
                symbol: signal.symbol, broker: 'schwab', action: 'BUY',
                quantity: schwabQty, entry_price: livePrice ?? 0,
                confidence: signal.confidence,
                status: 'OPEN',
                strategy: 'TG_SIGNAL',
                reason: `TG: ${ch.name} (live) | stop=$${schwabStop ?? 0}${signal.target ? ` | target=$${signal.target}` : ''} | hold_mode=${holdMode} | tg_trade=1${pavanMeta.purchase_type ? ` | purchase_type=${pavanMeta.purchase_type}` : ''}${pavanMeta.trade_id ? ` | trade_id=${pavanMeta.trade_id}` : ''} | order=${schwabOrder.order_id ?? 'n/a'}`,
              })
              if (schwabInsertErr) {
                console.error(`[TG] schwab tb_trades insert failed for ${signal.symbol}: ${schwabInsertErr.message}`)
                await tgSend(`🔴 *Journal write FAILED (LIVE $)* — ${signal.symbol} (schwab)\n\nReal-money order PLACED but tb_trades insert failed:\n\`${schwabInsertErr.message}\`\n\nPosition is UNTRACKED at Schwab.`)
              }
              schwabNote = `\n💰 *Schwab LIVE: BUY ${schwabQty} ${signal.symbol}* · $${((livePrice ?? 0) * schwabQty).toFixed(0)}`
            }
          } else {
            schwabNote = alreadyOpen
              ? `\n📌 Schwab: already holding ${signal.symbol}`
              : zombied
                ? `\n🧟 Schwab: ${signal.symbol} is ZOMBIE-blocked — manual review required`
                : `\n📌 Schwab: at max ${schwabProfile.max_positions} positions`
          }
        } catch { /* Schwab failures never block paper trade */ }
      }

      const emoji = order.status === 'PLACED' ? '✅' : '❌'
      await tgSend(`*${emoji} ${ch.name} → ${signal.action} ${qty} ${signal.symbol}*\nEntry: Market${stopPrice ? `\nSL: $${stopPrice}` : ''}\nConf: ${signal.confidence}%\nPaper: ${order.status}${afterHoursTag}${schwabNote}`)

      return { id: msg.id, type: 'trade', signal, order }
    }))

    allResults.push({ channel: ch.name, processed: newMsgs.length, results: chResults })
  }

  await client.destroy().catch(() => {})
  await db.from('tb_settings').upsert({ key: RUN_LOCK, value: '0' }).then(() => {}, () => {})
  return NextResponse.json({ ok: true, channels: allResults })
}
