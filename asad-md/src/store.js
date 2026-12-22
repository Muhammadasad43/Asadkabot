// src/store.js — messages: LOCAL FIRST, Neon only when the server starts or stops.
//
// Every message lives in memory and in ./data/messages.json on the server disk. Neon (Postgres)
// is touched only by restoreMessages() (once, at boot, and only if the disk copy is missing, e.g.
// after a redeploy) and flushMessages() (at shutdown / redeploy and a rare safety sync, see
// sync.js). So normal chatting costs Neon no compute time at all.
//
// The newest LOCAL_MAX messages are kept; older ones are dropped one by one (oldest first),
// here and in Neon, so storage never fills up.
//
// Requires DATABASE_URL in the environment.

import fs from 'node:fs'
import path from 'node:path'
import pg from 'pg'
const { Pool } = pg

if (!process.env.DATABASE_URL) {
  console.error('[store] DATABASE_URL env var is required')
  process.exit(1)
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.ASADMD_DB_SSL === '0' ? false : { rejectUnauthorized: false },
  max: 4,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: 20_000, // Neon can take a few seconds to wake up
  keepAlive: false, // never hold the database awake
})

// A dropped idle connection must never kill the process.
pool.on('error', (e) => {
  console.log(`[db] idle connection dropped (ignored): ${e?.message || e}`)
})

// One automatic retry for "connection went away" type errors.
const TRANSIENT = /terminat|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|timeout|Connection|57P0[1-3]|08\d\d\d/i
const rawQuery = pool.query.bind(pool)
pool.query = async (...args) => {
  try {
    return await rawQuery(...args)
  } catch (e) {
    if (!TRANSIENT.test(`${e?.code || ''} ${e?.message || ''}`)) throw e
    await new Promise((r) => setTimeout(r, 700))
    return rawQuery(...args)
  }
}

// Wake the database in the background at boot (the restore / settings loading needs it anyway).
export function warmDb() {
  return pool.query('SELECT 1').catch((e) => console.log(`[db] warm-up failed: ${e?.message || e}`))
}

export const DATA_DIR = process.env.ASADMD_DATA_DIR || path.join(process.cwd(), 'data')
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch { /* reported when writing */ }

const TYPES = new Set(['text', 'voice', 'photo', 'video', 'sticker', 'gif', 'viewonce', 'other', 'call', 'reaction'])
const str = (v) => (v === undefined || v === null ? null : String(v))
const toMs = (ts) => {
  if (ts && typeof ts.toNumber === 'function') ts = ts.toNumber()
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return Date.now()
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

// ─── local copy ────────────────────────────────────────────────────────
const FILE = path.join(DATA_DIR, 'messages.json')
export const LOCAL_MAX = Number(process.env.ASADMD_LOCAL_MAX) > 0 ? Number(process.env.ASADMD_LOCAL_MAX) : 20000

const local = new Map() // id -> row
const dirty = new Set() // ids not yet in Neon
const evicted = new Set() // ids dropped locally, to be removed from Neon too
let wipePending = false
let loadedFromDisk = false
export const syncInfo = { failing: false, lastError: null }

function readDisk() {
  try {
    if (!fs.existsSync(FILE)) return false
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    for (const r of d.rows || []) if (r?.id) local.set(r.id, r)
    for (const id of d.dirty || []) if (local.has(id)) dirty.add(id)
    for (const id of d.evicted || []) evicted.add(id)
    wipePending = !!d.wipePending
    return true
  } catch (e) {
    console.log(`[store] could not read the local copy: ${e?.message || e}`)
    return false
  }
}

let persistTimer = null
function writeDisk() {
  try {
    const tmp = FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ rows: [...local.values()], dirty: [...dirty], evicted: [...evicted], wipePending }))
    fs.renameSync(tmp, FILE)
  } catch (e) {
    console.log(`[store] could not write the local copy: ${e?.message || e}`)
  }
}
function persistLater() {
  if (persistTimer) return
  persistTimer = setTimeout(() => { persistTimer = null; writeDisk() }, 4000)
  persistTimer.unref?.()
}
export function persistMessagesNow() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null }
  writeDisk()
}

function evictIfNeeded() {
  if (local.size <= LOCAL_MAX + 300) return
  const rows = [...local.values()].sort((a, b) => a.timestamp - b.timestamp)
  const drop = rows.slice(0, local.size - LOCAL_MAX)
  for (const r of drop) {
    local.delete(r.id)
    dirty.delete(r.id)
    evicted.add(r.id)
  }
  console.log(`[store] ${drop.length} oldest messages dropped to keep the storage small`)
}

function normalize(msg) {
  const isDeleted = msg.deleted ? 1 : 0
  return {
    id: String(msg.id),
    chat_jid: str(msg.chat_jid),
    sender_jid: str(msg.sender_jid),
    sender_name: str(msg.sender_name),
    timestamp: toMs(msg.timestamp),
    type: TYPES.has(msg.type) ? msg.type : 'other',
    content: str(msg.content),
    media_path: str(msg.media_path),
    deleted: isDeleted,
    deleted_at: isDeleted ? toMs(msg.deleted_at) : null,
    chat_name: str(msg.chat_name),
    chat_kind: str(msg.chat_kind),
    reason: str(msg.reason),
    sender_pn: str(msg.sender_pn),
  }
}

const byNewest = (a, b) => b.timestamp - a.timestamp || String(b.id).localeCompare(String(a.id))
const localRows = () => [...local.values()].sort(byNewest)

// ─── Neon: restore at boot, flush at shutdown ──────────────────────────
let schemaReady = false
async function ensureSchema() {
  if (schemaReady) return
  await pool.query(`
    CREATE TABLE IF NOT EXISTS asadmd_messages (
      id          TEXT PRIMARY KEY,
      chat_jid    TEXT,
      sender_jid  TEXT,
      sender_name TEXT,
      timestamp   BIGINT NOT NULL,
      type        TEXT NOT NULL DEFAULT 'other',
      content     TEXT,
      media_path  TEXT,
      deleted     INTEGER NOT NULL DEFAULT 0,
      deleted_at  BIGINT
    );
    ALTER TABLE asadmd_messages ADD COLUMN IF NOT EXISTS chat_name TEXT;
    ALTER TABLE asadmd_messages ADD COLUMN IF NOT EXISTS chat_kind TEXT;
    ALTER TABLE asadmd_messages ADD COLUMN IF NOT EXISTS reason    TEXT;
    ALTER TABLE asadmd_messages ADD COLUMN IF NOT EXISTS sender_pn TEXT;
    CREATE INDEX IF NOT EXISTS idx_asadmd_messages_timestamp ON asadmd_messages (timestamp);
    CREATE INDEX IF NOT EXISTS idx_asadmd_messages_sender    ON asadmd_messages (sender_jid);
    CREATE INDEX IF NOT EXISTS idx_asadmd_messages_deleted   ON asadmd_messages (deleted, deleted_at);
  `)
  schemaReady = true
}

const numOrNull = (v) => (v != null ? Number(v) : null)
function fromDb(r) {
  return {
    id: r.id, chat_jid: r.chat_jid, sender_jid: r.sender_jid, sender_name: r.sender_name,
    timestamp: Number(r.timestamp), type: r.type, content: r.content, media_path: r.media_path,
    deleted: Number(r.deleted), deleted_at: numOrNull(r.deleted_at),
    chat_name: r.chat_name ?? null, chat_kind: r.chat_kind ?? null, reason: r.reason ?? null, sender_pn: r.sender_pn ?? null,
  }
}

// Called once at boot. A disk copy (the bot only restarted) is used as it is and Neon is not
// touched; with no disk copy (new container after a redeploy) the newest messages come from Neon.
let restored = null
export function restoreMessages() {
  if (restored) return restored
  restored = (async () => {
    if (readDisk()) {
      loadedFromDisk = true
      console.log(`[store] ${local.size} messages loaded from the server disk (${dirty.size} not yet in the database)`)
      return { source: 'disk', count: local.size }
    }
    try {
      await ensureSchema()
      const r = await pool.query('SELECT * FROM asadmd_messages ORDER BY timestamp DESC, id DESC LIMIT $1', [LOCAL_MAX])
      for (const row of r.rows.reverse()) local.set(row.id, fromDb(row))
      persistMessagesNow()
      console.log(`[store] ${local.size} messages restored from the database`)
      return { source: 'database', count: local.size }
    } catch (e) {
      syncInfo.failing = true
      syncInfo.lastError = String(e?.message || e)
      console.log(`[store] could not restore from the database (starting empty): ${syncInfo.lastError.slice(0, 160)}`)
      return { source: 'none', count: 0, error: syncInfo.lastError }
    }
  })()
  return restored
}

// Sends everything new to Neon and removes what was dropped. Throws if Neon is unreachable.
export async function flushMessages() {
  const out = { saved: 0, removed: 0 }
  if (!dirty.size && !evicted.size && !wipePending) return out
  await ensureSchema()
  if (wipePending) {
    await pool.query('DELETE FROM asadmd_messages')
    wipePending = false
  }
  const ids = [...dirty]
  const CHUNK = 200
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = ids.slice(i, i + CHUNK).map((id) => local.get(id)).filter(Boolean)
    if (!rows.length) continue
    const col = (k) => rows.map((r) => r[k])
    await pool.query(
      `INSERT INTO asadmd_messages (id, chat_jid, sender_jid, sender_name, timestamp, type, content, media_path, deleted, deleted_at, chat_name, chat_kind, reason, sender_pn)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::int[], $10::bigint[], $11::text[], $12::text[], $13::text[], $14::text[])
       ON CONFLICT (id) DO UPDATE SET
         sender_name = COALESCE(EXCLUDED.sender_name, asadmd_messages.sender_name),
         type        = EXCLUDED.type,
         content     = EXCLUDED.content,
         media_path  = EXCLUDED.media_path,
         deleted     = GREATEST(asadmd_messages.deleted, EXCLUDED.deleted),
         deleted_at  = COALESCE(EXCLUDED.deleted_at, asadmd_messages.deleted_at),
         chat_name   = COALESCE(EXCLUDED.chat_name, asadmd_messages.chat_name),
         chat_kind   = COALESCE(EXCLUDED.chat_kind, asadmd_messages.chat_kind),
         reason      = COALESCE(EXCLUDED.reason, asadmd_messages.reason),
         sender_pn   = COALESCE(EXCLUDED.sender_pn, asadmd_messages.sender_pn)`,
      [col('id'), col('chat_jid'), col('sender_jid'), col('sender_name'), col('timestamp'), col('type'), col('content'),
       col('media_path'), col('deleted'), col('deleted_at'), col('chat_name'), col('chat_kind'), col('reason'), col('sender_pn')]
    )
    for (const r of rows) dirty.delete(r.id)
    out.saved += rows.length
  }
  const gone = [...evicted]
  for (let i = 0; i < gone.length; i += 500) {
    await pool.query('DELETE FROM asadmd_messages WHERE id = ANY($1::text[])', [gone.slice(i, i + 500)])
  }
  out.removed = gone.length
  evicted.clear()
  // keep Neon as small as the local copy: remove whatever is older than the oldest local message
  if (local.size >= LOCAL_MAX * 0.98) {
    let oldest = Infinity
    for (const r of local.values()) if (r.timestamp < oldest) oldest = r.timestamp
    if (Number.isFinite(oldest)) {
      const d = await pool.query('DELETE FROM asadmd_messages WHERE timestamp < $1', [oldest])
      out.removed += d.rowCount || 0
    }
  }
  persistMessagesNow()
  return out
}

// ─── public API (same as before; everything is local) ──────────────────
export const store = {
  // true while the last attempt to back up to Neon failed (data is still safe on the server disk)
  get offline() { return syncInfo.failing },

  async saveMessage(msg) {
    if (!msg || !msg.id) return null
    const n = normalize(msg)
    const old = local.get(n.id)
    const merged = old
      ? { ...old, ...Object.fromEntries(Object.entries(n).filter(([k, v]) => v !== null && v !== undefined && !(k === 'type' && v === 'other'))) }
      : n
    local.set(n.id, merged)
    dirty.add(n.id)
    evictIfNeeded()
    persistLater()
    return merged
  },

  async getNameByJid(jids) {
    const list = new Set((jids || []).filter(Boolean))
    if (!list.size) return null
    return localRows().find((r) => r.sender_name && (list.has(r.sender_jid) || list.has(r.chat_jid)))?.sender_name || null
  },

  async getMessageById(id) {
    return id ? local.get(String(id)) || null : null
  },

  async markDeleted(id) {
    const r = local.get(String(id))
    if (!r) return null
    if (!r.deleted) {
      const upd = { ...r, deleted: 1, deleted_at: Date.now() }
      local.set(r.id, upd)
      dirty.add(r.id)
      persistLater()
      return upd
    }
    return r
  },

  // a video that finished shrinking in the background
  async setMedia(id, filePath) {
    const r = local.get(String(id))
    if (!r) return false
    local.set(r.id, { ...r, media_path: filePath })
    dirty.add(r.id)
    persistLater()
    return true
  },

  // used when a stored media file is deleted to free disk space
  async clearMedia(filePath) {
    const base = path.basename(String(filePath))
    let n = 0
    for (const r of local.values()) {
      if (r.media_path && path.basename(r.media_path) === base) {
        local.set(r.id, {
          ...r,
          media_path: null,
          content: r.type === 'voice' ? 'Voice note (file removed)' : `${r.content || 'Media'} (file removed)`,
        })
        dirty.add(r.id)
        n++
      }
    }
    if (n) persistLater()
    return n
  },

  // removes every saved message for which test(row) is true (Neon follows at the next sync); returns how many
  async removeMatching(test) {
    let n = 0
    for (const r of [...local.values()]) {
      if (!test(r)) continue
      local.delete(r.id); dirty.delete(r.id); evicted.add(r.id); n++
    }
    if (n) persistMessagesNow()
    return n
  },

  async getAll() {
    return localRows()
  },

  async getMessages({ limit = 20, sender } = {}) {
    const lim = Math.max(1, Math.min(10000, Number(limit) || 20))
    const q = sender ? String(sender).toLowerCase() : null
    return localRows()
      .filter((r) => !q || String(r.sender_jid || '').toLowerCase().includes(q) || String(r.sender_name || '').toLowerCase().includes(q))
      .slice(0, lim)
  },

  async getDeleted(limit = 20) {
    const lim = Math.max(1, Math.min(10000, Number(limit) || 20))
    return localRows().filter((r) => r.deleted === 1).sort((a, b) => (b.deleted_at || 0) - (a.deleted_at || 0)).slice(0, lim)
  },

  async searchText(keyword, limit = 50) {
    if (keyword === undefined || keyword === null || String(keyword).trim() === '') return []
    const k = String(keyword).trim().toLowerCase()
    return localRows().filter((r) => String(r.content || '').toLowerCase().includes(k)).slice(0, Math.max(1, Math.min(10000, Number(limit) || 50)))
  },

  async stats() {
    const rows = localRows()
    const per = new Map()
    for (const r of rows) {
      const k = r.sender_jid || 'unknown'
      const e = per.get(k) || { name: r.sender_name || k, count: 0 }
      e.count++
      if (r.sender_name) e.name = r.sender_name
      per.set(k, e)
    }
    return {
      total: rows.length,
      voice: rows.filter((r) => r.type === 'voice').length,
      deleted: rows.filter((r) => r.deleted === 1).length,
      perSender: [...per.values()].sort((a, b) => b.count - a.count),
    }
  },

  async wipeAll() {
    const n = local.size
    local.clear()
    dirty.clear()
    evicted.clear()
    wipePending = true
    persistMessagesNow()
    try {
      await ensureSchema()
      await pool.query('DELETE FROM asadmd_messages')
      wipePending = false
      persistMessagesNow()
    } catch { /* stays pending: removed from Neon at the next sync */ }
    return n
  },
}

export { pool }
export default store
