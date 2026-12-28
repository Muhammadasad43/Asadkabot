// src/fbstate.js — small encrypted storage for the Messenger control room (and the prefix).
//
// Values live in kv.json on the server disk, which the bot already copies to BOTH Postgres (Neon) and the
// Telegram backup. So if Postgres is down tomorrow, Telegram still has them (and the other way round).
// Secrets are encrypted (AES-256-GCM, key = ASADMD_BACKUP_KEY, else the Telegram bot token), so even the
// Postgres copy is not readable as plain cookies.
import crypto from 'node:crypto'
import { kvGet, kvSet, persistKvNow, flushKv } from './kvlocal.js'
import { tgBackupNow, TG_BACKUP_ON } from './tgbackup.js'
import { pool } from './store.js'

const keyBytes = () =>
  crypto.scryptSync(process.env.ASADMD_BACKUP_KEY || `asadmd:${process.env.TELEGRAM_BOT_TOKEN || 'local'}`, 'asadmd-fb-v1', 32)

function enc(text) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv)
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return 'enc1:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}
function dec(s) {
  const b = Buffer.from(String(s).slice(5), 'base64')
  const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), b.subarray(0, 12))
  d.setAuthTag(b.subarray(12, 28))
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8')
}

// the value from disk/Telegram (kv.json) — and, if kv.json has never heard of the key, straight from Postgres
async function getRaw(key) {
  const v = await kvGet(key)
  if (v !== null && v !== undefined) return v
  try {
    const r = await Promise.race([
      pool.query('SELECT value FROM asadmd_settings WHERE key = $1', [key]),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 10_000)),
    ])
    return r.rows[0]?.value ?? null
  } catch { return null }
}

export async function plainGet(key) { return (await getRaw(key)) || null }
export async function secretGet(key) {
  const raw = await getRaw(key)
  if (!raw || !String(raw).startsWith('enc1:')) return null
  try { return JSON.parse(dec(raw)) } catch { return null } // wrong key / damaged: treat as "nothing saved"
}

// save to disk now, then to Telegram and Postgres right away (both best-effort, independent)
async function pushEverywhere(reason) {
  persistKvNow()
  const jobs = [flushKv().catch((e) => `postgres: ${String(e?.message || e).slice(0, 100)}`)]
  if (TG_BACKUP_ON) jobs.push(tgBackupNow(reason).catch((e) => `telegram: ${String(e?.message || e).slice(0, 100)}`))
  await Promise.all(jobs)
}
export async function plainSet(key, value, reason = 'fb') { await kvSet(key, value); await pushEverywhere(reason) }
export async function secretSet(key, obj, reason = 'fb') { await kvSet(key, enc(JSON.stringify(obj))); await pushEverywhere(reason) }
export async function stateClear(keys, reason = 'fb-clear') { for (const k of keys) await kvSet(k, ''); await pushEverywhere(reason) }
