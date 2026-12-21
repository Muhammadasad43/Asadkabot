// src/tgbackup.js — the SECOND home of the bot's memory: a private Telegram group.
//
//   backup  : the three local state files (login keys, messages, settings) are packed, gzipped,
//             ENCRYPTED (AES-256-GCM) and sent to the Telegram group as document(s); a small pinned
//             "manifest" message says where the newest copy is. Old copies are deleted.
//   restore : on a fresh disk (after a redeploy) the bot compares the newest Telegram copy with the
//             newest Neon copy and starts from whichever is newer; if Neon is down or full it simply
//             uses Telegram. After a Telegram restore everything is marked "not yet in Neon", so
//             Neon catches up by itself once it works again.
//
// Needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (the bot must be an admin of the group so it can pin).
// Optional: ASADMD_BACKUP_KEY (password for the encryption; default is derived from the bot token —
//           set your own so an old backup stays readable if you ever revoke the token),
//           ASADMD_TG_BACKUP_HOURS (default 2, 0 = only at shutdown).
// Please do not pin other messages in that group: the newest pin is taken as the backup.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { DATA_DIR } from './store.js'

const TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim()
const CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim()
export const TG_BACKUP_ON = !!(TOKEN && CHAT) && String(process.env.ASADMD_TG_BACKUP ?? '1') !== '0'
const PART_BYTES = 14 * 1024 * 1024 // Bot API can download files up to 20 MB
const FIXED_FILES = ['auth.json', 'messages.json', 'kv.json', 'devices.json']
const isStateFile = (f) => FIXED_FILES.includes(f) || /^devmsgs-\d+\.json$/.test(f)
const MAGIC = 'ASADMD_BACKUP '

const api = (m) => `https://api.telegram.org/bot${TOKEN}/${m}`
const keyBytes = () => crypto.scryptSync(process.env.ASADMD_BACKUP_KEY || `asadmd:${TOKEN}`, 'asadmd-backup-v1', 32)

async function call(method, body, file) {
  let init
  if (file) {
    const fd = new FormData()
    fd.append('chat_id', CHAT)
    for (const [k, v] of Object.entries(body || {})) fd.append(k, String(v))
    fd.append(file.field, new Blob([file.buf]), file.name)
    init = { method: 'POST', body: fd, signal: AbortSignal.timeout(120_000) }
  } else {
    init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, ...(body || {}) }), signal: AbortSignal.timeout(30_000) }
  }
  const res = await fetch(api(method), init)
  const j = await res.json().catch(() => ({}))
  if (!res.ok || !j.ok) throw new Error(`${method}: ${j.description || res.status}`)
  return j.result
}

function encrypt(buf) {
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', keyBytes(), iv)
  const enc = Buffer.concat([c.update(buf), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), enc])
}
function decrypt(buf) {
  const d = crypto.createDecipheriv('aes-256-gcm', keyBytes(), buf.subarray(0, 12))
  d.setAuthTag(buf.subarray(12, 28))
  return Buffer.concat([d.update(buf.subarray(28)), d.final()])
}

function readState() {
  const files = {}
  let names = []
  try { names = fs.readdirSync(DATA_DIR).filter(isStateFile).sort() } catch { /* no data folder yet */ }
  for (const f of names) {
    try { files[f] = fs.readFileSync(path.join(DATA_DIR, f), 'utf8') } catch { /* gone */ }
  }
  return files
}

let last = null // { hash, ids: [message ids of the current backup] }
let busy = null

// Sends a fresh backup (only if something changed). Never throws.
export function tgBackupNow(reason = 'backup') {
  if (!TG_BACKUP_ON) return Promise.resolve({ skipped: 'telegram not configured' })
  if (busy) return busy
  busy = (async () => {
    try {
      const files = readState()
      if (!Object.keys(files).length) return { skipped: 'nothing to save yet' }
      const hash = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 24)
      if (last?.hash === hash) return { skipped: 'no change' }
      // after a restart we do not remember the previous copy: look at the pinned note so it can be removed too
      if (!last) {
        const prev = await tgLatestManifest()
        last = { hash: null, ids: prev ? [prev.mid, ...(prev.manifest.parts || []).map((p) => p.mid)] : [] }
      }
      const ts = Date.now()
      const packed = encrypt(zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, ts, files }))))
      const id = `${ts}`
      const parts = []
      const n = Math.ceil(packed.length / PART_BYTES)
      for (let i = 0; i < n; i++) {
        const piece = packed.subarray(i * PART_BYTES, (i + 1) * PART_BYTES)
        const msg = await call('sendDocument', { caption: `🗄️ Asad MD backup ${i + 1}/${n} • ${new Date(ts).toISOString().slice(0, 16).replace('T', ' ')} UTC`, disable_notification: 'true' },
          { field: 'document', buf: piece, name: `asadmd-backup-${id}.part${i + 1}of${n}.bin` })
        parts.push({ fid: msg.document.file_id, mid: msg.message_id })
      }
      const manifest = { v: 1, id, ts, hash, size: packed.length, parts }
      const mm = await call('sendMessage', { text: MAGIC + JSON.stringify(manifest), disable_notification: true })
      let pinned = true
      await call('pinChatMessage', { message_id: mm.message_id, disable_notification: true }).catch((e) => {
        pinned = false
        console.log(`[tgbackup] could not pin the backup note (make the bot an admin of the group): ${e.message}`)
      })
      // the new copy is complete: delete the previous one
      const old = last?.ids || []
      last = { hash, ids: [mm.message_id, ...parts.map((p) => p.mid)] }
      for (const mid of old) await call('deleteMessage', { message_id: mid }).catch(() => {})
      console.log(`[tgbackup] ${reason}: saved to Telegram (${Math.round(packed.length / 1024)} KB, ${n} part(s)${pinned ? '' : ', NOT pinned'})`)
      return { saved: true, kb: Math.round(packed.length / 1024), pinned }
    } catch (e) {
      console.log(`[tgbackup] ${reason} failed: ${String(e?.message || e).slice(0, 200)}`)
      return { error: String(e?.message || e).slice(0, 160) }
    } finally {
      busy = null
    }
  })()
  return busy
}

// Looks at the newest backup note in the group → { ts, manifest, mid } or null
export async function tgLatestManifest() {
  if (!TG_BACKUP_ON) return null
  try {
    const chat = await call('getChat', {})
    const text = chat?.pinned_message?.text || ''
    if (!text.startsWith(MAGIC)) return null
    const manifest = JSON.parse(text.slice(MAGIC.length))
    return { ts: Number(manifest.ts) || 0, manifest, mid: chat.pinned_message.message_id }
  } catch (e) {
    console.log(`[tgbackup] could not look for a backup: ${String(e?.message || e).slice(0, 160)}`)
    return null
  }
}

// Writes the three state files from the Telegram backup into the data folder.
// Everything is marked "not yet in the database" so Neon catches up when it works.
export async function tgRestore(found) {
  const { manifest } = found
  const chunks = []
  for (const p of manifest.parts) {
    const f = await call('getFile', { file_id: p.fid })
    const res = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${f.file_path}`, { signal: AbortSignal.timeout(120_000) })
    if (!res.ok) throw new Error(`download HTTP ${res.status}`)
    chunks.push(Buffer.from(await res.arrayBuffer()))
  }
  const payload = JSON.parse(zlib.gunzipSync(decrypt(Buffer.concat(chunks))).toString('utf8'))
  fs.mkdirSync(DATA_DIR, { recursive: true })
  for (const [name, text] of Object.entries(payload.files || {})) {
    if (!isStateFile(name)) continue
    let obj
    try { obj = JSON.parse(text) } catch { continue }
    if (name === 'auth.json') obj.dirty = Object.keys(obj.keys || {})
    else if (name === 'messages.json') obj.dirty = (obj.rows || []).map((r) => r.id)
    else if (name === 'kv.json') obj.dirty = Object.keys(obj.data || {})
    else if (name === 'devices.json') {
      obj.dirtyDev = Object.keys(obj.devices || {})
      obj.dirtyAuth = Object.keys(obj.auth || {})
    } else if (/^devmsgs-/.test(name)) obj.dirty = (obj.rows || []).map((r) => r.id)
    fs.writeFileSync(path.join(DATA_DIR, name), JSON.stringify(obj))
  }
  last = { hash: null, ids: [found.mid, ...manifest.parts.map((p) => p.mid)] }
  return { ts: payload.ts, files: Object.keys(payload.files || {}) }
}

export function startTgBackupTimer() {
  if (!TG_BACKUP_ON) return
  const hours = Number(process.env.ASADMD_TG_BACKUP_HOURS ?? 2)
  if (Number.isFinite(hours) && hours > 0) {
    setInterval(() => tgBackupNow('scheduled').catch(() => {}), hours * 3_600_000).unref?.()
  }
  // one early copy shortly after a start, so a fresh deploy is protected quickly
  setTimeout(() => tgBackupNow('after start').catch(() => {}), 5 * 60_000).unref?.()
}
