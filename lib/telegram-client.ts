/**
 * Telegram MTProto client (gramjs) — reads channels as a real user.
 * Session string is stored in Supabase so it persists across Vercel invocations.
 */

import { TelegramClient } from 'telegram'
import { StringSession } from 'telegram/sessions'
import { createServiceClient } from './supabase-server'

const API_ID   = parseInt(process.env.TELEGRAM_API_ID ?? '0')
const API_HASH = process.env.TELEGRAM_API_HASH ?? ''

// One Telegram login per concurrent reader (28 Nov 2026): Telegram answers 406 AUTH_KEY_DUPLICATED and kills
// a login used from two places at once, and the 3-channel and SF pollers both run every minute on different
// Vercel servers. Each reader passes its own key; never share one key between jobs that can overlap.
export const TG_SESSION_MAIN = 'telegram_session'      // legacy key (auth route); no cron uses it since 29 Nov 2026
export const TG_SESSION_SF = 'telegram_session_sf'     // /api/telegram/poll-sf AND /api/telegram/poll: alternate minutes + shared run lock
export const TG_SESSION_AUX = 'telegram_session_aux'   // relay-audit, pavan-archive, sf-backfill, sf-status (never overlap each other)

async function getStoredSession(key: string = TG_SESSION_MAIN): Promise<string> {
  const db = createServiceClient()
  const { data } = await db.from('tb_settings').select('value').eq('key', key).single()
  return data?.value ?? ''
}

async function saveSession(session: string, key: string = TG_SESSION_MAIN) {
  const db = createServiceClient()
  await db.from('tb_settings').upsert({ key, value: session })
}

export async function getClient(): Promise<TelegramClient> {
  const sessionStr = await getStoredSession()
  const session = new StringSession(sessionStr)
  const client = new TelegramClient(session, API_ID, API_HASH, {
    connectionRetries: 3,
    useWSS: true,
  })
  await client.connect()
  if (sessionStr === '') {
    await saveSession(client.session.save() as unknown as string)
  }
  return client
}

export async function saveClientSession(client: TelegramClient) {
  await saveSession(client.session.save() as unknown as string)
}

export { getStoredSession, saveSession }
