// src/devstore.js — linked devices, LOCAL FIRST (same idea as store.js / auth-local.js for the main number).
//
// Everything a linked device needs (its row, login keys, saved messages) lives on the server disk and in
// memory. Neon is touched only at boot (restore, when the disk is empty), at shutdown / redeploy and at the
// rare safety sync (flushDevices, called from sync.js). The same files are part of the Telegram backup.
//
// Files in the data folder:  devices.json   (device rows + all their login keys)
//                            devmsgs-<phone>.json  (one per device: its saved messages)
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { pool, DATA_DIR } from './store.js'

const DEV_FILE = path.join(DATA_DIR, 'devices.json')
const msgFile = (phone) => path.join(DATA_DIR, `devmsgs-${phone}.json`)
const DEV_MAX = Number(process.env.ASADMD_DEV_LOCAL_MAX) > 0 ? Number(process.env.ASADMD_DEV_LOCAL_MAX) : 5000

const devices = new Map() // phone -> row
const dirtyDev = new Set()
const auth = new Map() // key -> JSON value
const dirtyAuth = new Set()
const removedAuth = new Set()
const wipeAuthPhones = new Set()
const msgs = new Map() // phone -> { rows: Map(id -> row), dirty: Set, evicted: Set, wipe: bool }
const touchedMsgs = new Set()
let devTouched = false

const state = (phone) => {
  let s = msgs.get(phone)
  if (!s) msgs.set(phone, (s = { rows: new Map(), dirty: new Set(), evicted: new Set(), wipe: false }))
  return s
}

// ─── disk ───────────────────────────────────────────────────────────────
function writeJson(file, obj) {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj))
  fs.renameSync(tmp, file)
}
function writeDisk() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    if (devTouched) {
      writeJson(DEV_FILE, {
        devices: Object.fromEntries(devices), auth: Object.fromEntries(auth),
        dirtyDev: [...dirtyDev], dirtyAuth: [...dirtyAuth], removedAuth: [...removedAuth], wipeAuth: [...wipeAuthPhones],
      })
      devTouched = false
    }
    for (const phone of [...touchedMsgs]) {
      const s = msgs.get(phone)
      if (!s) { try { fs.unlinkSync(msgFile(phone)) } catch { /* none */ } }
      else writeJson(msgFile(phone), { rows: [...s.rows.values()], dirty: [...s.dirty], evicted: [...s.evicted], wipe: s.wipe })
      touchedMsgs.delete(phone)
    }
  } catch (e) {
    console.log(`[devstore] could not write the local copy: ${e?.message || e}`)
  }
}
let timer = null
function persistLater() {
  if (timer) return
  timer = setTimeout(() => { timer = null; writeDisk() }, 5000)
  timer.unref?.()
}
export function persistDevicesNow() {
  if (timer) { clearTimeout(timer); timer = null }
  writeDisk()
}
const markDev = () => { devTouched = true; persistLater() }
const markMsgs = (phone) => { touchedMsgs.add(phone); persistLater() }

// ─── Neon schema (only used at restore / flush) ────────────────────────────
let schemaReady = false
async function ensureSchema() {
  if (schemaReady) return
  await pool.query(`
    CREATE TABLE IF NOT EXISTS asadmd_devices (
      phone TEXT PRIMARY KEY, name TEXT, save_all_groups INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending', linked_by TEXT, linked_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS asadmd_device_auth (
      key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS asadmd_device_messages (
      device_phone TEXT NOT NULL, id TEXT NOT NULL, chat_jid TEXT, sender_jid TEXT, sender_name TEXT,
      timestamp BIGINT NOT NULL, type TEXT NOT NULL DEFAULT 'other', content TEXT, media_path TEXT,
      deleted INTEGER NOT NULL DEFAULT 0, deleted_at BIGINT, chat_name TEXT, chat_kind TEXT, reason TEXT,
      PRIMARY KEY (device_phone, id)
    );
    CREATE INDEX IF NOT EXISTS idx_asadmd_device_messages_phone_ts ON asadmd_device_messages (device_phone, timestamp);
  `)
  schemaReady = true
}
const gz = (t) => (t === null || t === undefined ? null : zlib.gzipSync(Buffer.from(String(t), 'utf8')).toString('base64'))
const gunz = (b) => {
  if (!b) return null
  try { return zlib.gunzipSync(Buffer.from(b, 'base64')).toString('utf8') } catch { return b }
}

// ─── restore (boot) ────────────────────────────────────────────────────
function readDisk() {
  if (!fs.existsSync(DEV_FILE)) return false
  try {
    const d = JSON.parse(fs.readFileSync(DEV_FILE, 'utf8'))
    for (const [p, r] of Object.entries(d.devices || {})) devices.set(p, r)
    for (const [k, v] of Object.entries(d.auth || {})) auth.set(k, v)
    for (const p of d.dirtyDev || []) if (devices.has(p)) dirtyDev.add(p)
    for (const k of d.dirtyAuth || []) if (auth.has(k)) dirtyAuth.add(k)
    for (const k of d.removedAuth || []) removedAuth.add(k)
    for (const p of d.wipeAuth || []) wipeAuthPhones.add(p)
    for (const f of fs.readdirSync(DATA_DIR)) {
      const m = f.match(/^devmsgs-(\d+)\.json$/)
      if (!m) continue
      try {
        const x = JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8'))
        const s = state(m[1])
        for (const r of x.rows || []) if (r?.id) s.rows.set(r.id, r)
        for (const id of x.dirty || []) if (s.rows.has(id)) s.dirty.add(id)
        for (const id of x.evicted || []) s.evicted.add(id)
        s.wipe = !!x.wipe
      } catch (e) { console.log(`[devstore] could not read ${f}: ${e?.message || e}`) }
    }
    return true
  } catch (e) {
    console.log(`[devstore] could not read the local copy: ${e?.message || e}`)
    return false
  }
}

let restored = null
export function restoreDevices() {
  if (restored) return restored
  restored = (async () => {
    if (readDisk()) {
      const n = [...msgs.values()].reduce((a, s) => a + s.rows.size, 0)
      console.log(`[devstore] ${devices.size} linked device(s), ${auth.size} keys, ${n} messages loaded from the server disk`)
      return { source: 'disk', devices: devices.size }
    }
    try {
      await ensureSchema()
      const dv = await pool.query('SELECT * FROM asadmd_devices')
      for (const r of dv.rows) devices.set(r.phone, { ...r, linked_at: Number(r.linked_at), save_all_groups: Number(r.save_all_groups) || 0 })
      if (devices.size) {
        const au = await pool.query('SELECT key, value FROM asadmd_device_auth')
        for (const r of au.rows) auth.set(r.key, typeof r.value === 'string' ? JSON.parse(r.value) : r.value)
        for (const phone of devices.keys()) {
          const r = await pool.query('SELECT * FROM asadmd_device_messages WHERE device_phone = $1 ORDER BY timestamp DESC LIMIT $2', [phone, DEV_MAX])
          const s = state(phone)
          for (const row of r.rows.reverse()) s.rows.set(row.id, { ...row, timestamp: Number(row.timestamp), content: gunz(row.content), deleted: Number(row.deleted) || 0 })
          touchedMsgs.add(phone)
        }
        devTouched = true
        persistDevicesNow()
      }
      console.log(`[devstore] ${devices.size} linked device(s) restored from the database`)
      return { source: 'database', devices: devices.size }
    } catch (e) {
      console.log(`[devstore] could not restore from the database (starting empty): ${String(e?.message || e).slice(0, 160)}`)
      return { source: 'none', devices: 0, error: String(e?.message || e) }
    }
  })()
  return restored
}

// ─── device rows ─────────────────────────────────────────────────────────
export const devList = () => [...devices.values()].sort((a, b) => a.linked_at - b.linked_at)
export const devGet = (phone) => devices.get(phone) || null
export function devUpsertPending(phone, linkedBy) {
  const old = devices.get(phone)
  devices.set(phone, { phone, name: old?.name ?? null, save_all_groups: old?.save_all_groups ?? 0, status: 'pending', linked_by: linkedBy, linked_at: Date.now() })
  dirtyDev.add(phone); markDev()
}
export function devPatch(phone, patch) {
  const r = devices.get(phone)
  if (!r) return
  Object.assign(r, patch)
  dirtyDev.add(phone); markDev()
}

// ─── login keys ──────────────────────────────────────────────────────────
export const devAuthGet = (key) => (auth.has(key) ? auth.get(key) : null)
export function devAuthSet(key, value) { auth.set(key, value); dirtyAuth.add(key); removedAuth.delete(key); markDev() }
export function devAuthDel(key) {
  if (auth.delete(key)) removedAuth.add(key)
  dirtyAuth.delete(key); markDev()
}
export function devAuthWipe(phone) {
  const prefix = `${phone}::`
  for (const k of [...auth.keys()]) if (k.startsWith(prefix)) { auth.delete(k); dirtyAuth.delete(k); removedAuth.delete(k) }
  wipeAuthPhones.add(phone); markDev()
}

// ─── messages ────────────────────────────────────────────────────────────
function evict(phone) {
  const s = state(phone)
  if (s.rows.size <= DEV_MAX + 200) return
  const old = [...s.rows.values()].sort((a, b) => a.timestamp - b.timestamp).slice(0, s.rows.size - DEV_MAX)
  for (const r of old) { s.rows.delete(r.id); s.dirty.delete(r.id); s.evicted.add(r.id) }
}
export function devSaveMessage(phone, msg) {
  const s = state(phone)
  const old = s.rows.get(String(msg.id))
  const row = {
    device_phone: phone, id: String(msg.id), chat_jid: msg.chat_jid ?? null, sender_jid: msg.sender_jid ?? null,
    sender_name: msg.sender_name ?? null, timestamp: Number(msg.timestamp) || Date.now(), type: msg.type || 'other',
    content: msg.content ?? null, media_path: msg.media_path ?? null, deleted: msg.deleted ? 1 : 0, deleted_at: msg.deleted_at ?? null,
    chat_name: msg.chat_name ?? null, chat_kind: msg.chat_kind ?? null, reason: msg.reason ?? null,
  }
  if (old) { // same rules as before: new non-empty values win, "deleted" never goes back
    row.content = row.content ?? old.content
    row.media_path = row.media_path ?? old.media_path
    row.deleted = Math.max(old.deleted || 0, row.deleted)
    row.deleted_at = row.deleted_at ?? old.deleted_at
    for (const k of ['chat_jid', 'sender_jid', 'sender_name', 'chat_name', 'chat_kind', 'reason']) row[k] = old[k] ?? row[k]
    row.type = old.type
    row.timestamp = old.timestamp
  }
  s.rows.set(row.id, row); s.dirty.add(row.id)
  evict(phone); markMsgs(phone)
}
export const devGetById = (phone, id) => msgs.get(phone)?.rows.get(String(id)) || null
export function devMarkDeleted(phone, id) {
  const r = msgs.get(phone)?.rows.get(String(id))
  if (!r || r.deleted) return
  r.deleted = 1; r.deleted_at = Date.now(); msgs.get(phone).dirty.add(r.id); markMsgs(phone)
}
export const devGetAll = (phone) => [...(msgs.get(phone)?.rows.values() || [])].sort((a, b) => a.timestamp - b.timestamp || String(a.id).localeCompare(String(b.id)))
export function devWipeMessages(phone) {
  const s = state(phone)
  s.rows.clear(); s.dirty.clear(); s.evicted.clear(); s.wipe = true; markMsgs(phone)
}
export function devRemoveMatching(phone, test) {
  const s = msgs.get(phone)
  if (!s) return 0
  let n = 0
  for (const r of [...s.rows.values()]) {
    if (!test(r)) continue
    s.rows.delete(r.id); s.dirty.delete(r.id); s.evicted.add(r.id); n++
  }
  if (n) markMsgs(phone)
  return n
}
export function devCounts(phone) {
  const rows = [...(msgs.get(phone)?.rows.values() || [])]
  return { msgs: rows.length, voices: rows.filter((r) => r.type === 'voice').length }
}

// ─── flush to Neon (shutdown / redeploy / safety sync). Throws if Neon is unreachable. ───
export async function flushDevices() {
  const out = { devices: 0, keys: 0, messages: 0 }
  const nothing = !dirtyDev.size && !dirtyAuth.size && !removedAuth.size && !wipeAuthPhones.size &&
    ![...msgs.values()].some((s) => s.dirty.size || s.evicted.size || s.wipe)
  if (nothing) return out
  persistDevicesNow()
  await ensureSchema()
  for (const phone of [...dirtyDev]) {
    const r = devices.get(phone)
    if (r) {
      await pool.query(
        `INSERT INTO asadmd_devices (phone, name, save_all_groups, status, linked_by, linked_at) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name, save_all_groups = EXCLUDED.save_all_groups,
           status = EXCLUDED.status, linked_by = EXCLUDED.linked_by, linked_at = EXCLUDED.linked_at`,
        [r.phone, r.name ?? null, r.save_all_groups ? 1 : 0, r.status, r.linked_by ?? null, r.linked_at]
      )
      out.devices++
    }
    dirtyDev.delete(phone)
  }
  for (const phone of [...wipeAuthPhones]) {
    await pool.query('DELETE FROM asadmd_device_auth WHERE key LIKE $1', [`${phone}::%`])
    wipeAuthPhones.delete(phone)
  }
  const gone = [...removedAuth]
  for (let i = 0; i < gone.length; i += 500) await pool.query('DELETE FROM asadmd_device_auth WHERE key = ANY($1::text[])', [gone.slice(i, i + 500)])
  removedAuth.clear()
  const ks = [...dirtyAuth].filter((k) => auth.has(k))
  for (let i = 0; i < ks.length; i += 300) {
    const part = ks.slice(i, i + 300)
    await pool.query(
      `INSERT INTO asadmd_device_auth (key, value, updated_at)
       SELECT t.k, t.v::jsonb, $3::bigint FROM unnest($1::text[], $2::text[]) AS t(k, v)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [part, part.map((k) => JSON.stringify(auth.get(k))), Date.now()]
    )
  }
  out.keys = ks.length
  dirtyAuth.clear()
  for (const [phone, s] of msgs) {
    if (s.wipe) { await pool.query('DELETE FROM asadmd_device_messages WHERE device_phone = $1', [phone]); s.wipe = false }
    const ids = [...s.dirty]
    for (let i = 0; i < ids.length; i += 200) {
      const rows = ids.slice(i, i + 200).map((id) => s.rows.get(id)).filter(Boolean)
      if (!rows.length) continue
      const col = (k) => rows.map((r) => r[k] ?? null)
      await pool.query(
        `INSERT INTO asadmd_device_messages (device_phone, id, chat_jid, sender_jid, sender_name, timestamp, type, content, media_path, deleted, deleted_at, chat_name, chat_kind, reason)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::text[], $10::int[], $11::bigint[], $12::text[], $13::text[], $14::text[])
         ON CONFLICT (device_phone, id) DO UPDATE SET
           content = COALESCE(EXCLUDED.content, asadmd_device_messages.content),
           media_path = COALESCE(EXCLUDED.media_path, asadmd_device_messages.media_path),
           deleted = GREATEST(asadmd_device_messages.deleted, EXCLUDED.deleted),
           deleted_at = COALESCE(EXCLUDED.deleted_at, asadmd_device_messages.deleted_at),
           reason = COALESCE(EXCLUDED.reason, asadmd_device_messages.reason)`,
        [rows.map(() => phone), col('id'), col('chat_jid'), col('sender_jid'), col('sender_name'), col('timestamp'), col('type'),
         rows.map((r) => gz(r.content)), col('media_path'), rows.map((r) => (r.deleted ? 1 : 0)), col('deleted_at'), col('chat_name'), col('chat_kind'), col('reason')]
      )
      for (const r of rows) s.dirty.delete(r.id)
      out.messages += rows.length
    }
    const ev = [...s.evicted]
    for (let i = 0; i < ev.length; i += 500) await pool.query('DELETE FROM asadmd_device_messages WHERE device_phone = $1 AND id = ANY($2::text[])', [phone, ev.slice(i, i + 500)])
    s.evicted.clear()
  }
  devTouched = true
  for (const phone of msgs.keys()) touchedMsgs.add(phone)
  persistDevicesNow()
  return out
}
