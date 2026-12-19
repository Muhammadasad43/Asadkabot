// src/store.js — Neon Postgres version
//
// Same public API as the SQLite version, but backed by Postgres.
// Schema auto-creates on first import.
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
  ssl: { rejectUnauthorized: false },
  max: 8,
  idleTimeoutMillis: 20_000,
  connectionTimeoutMillis: 15_000, // Neon can take a few seconds to wake up
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
})

// IMPORTANT: Neon closes idle connections (and suspends the database). Without an
// 'error' listener, that kills the whole Node process with an uncaught exception.
pool.on('error', (e) => {
  console.log(`[db] idle connection dropped (ignored): ${e?.message || e}`)
})

// One automatic retry for "connection went away" type errors, so the first command
// after Neon wakes up (or after a redeploy) does not silently fail.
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

// Wake the database up in the background at boot so the first real query is fast.
export function warmDb() {
  return pool.query('SELECT 1').catch((e) => console.log(`[db] warm-up failed: ${e?.message || e}`))
}

const TYPES = new Set(['text', 'voice', 'photo', 'video', 'sticker', 'gif', 'viewonce', 'other', 'call'])

const str = (v) => (v === undefined || v === null ? null : String(v))
const toMs = (ts) => {
  if (ts && typeof ts.toNumber === 'function') ts = ts.toNumber()
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return Date.now()
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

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

function row(r) {
  return r
    ? {
        id: r.id,
        chat_jid: r.chat_jid,
        sender_jid: r.sender_jid,
        sender_name: r.sender_name,
        timestamp: Number(r.timestamp),
        type: r.type,
        content: r.content,
        media_path: r.media_path,
        deleted: Number(r.deleted),
        deleted_at: r.deleted_at != null ? Number(r.deleted_at) : null,
        chat_name: r.chat_name ?? null,
        chat_kind: r.chat_kind ?? null,
        reason: r.reason ?? null,
        sender_pn: r.sender_pn ?? null,
      }
    : null
}

const dbStore = {
  async saveMessage(msg) {
    await ensureSchema()
    if (!msg || !msg.id) return null
    const type = TYPES.has(msg.type) ? msg.type : 'other'
    const isDeleted = msg.deleted ? 1 : 0
    await pool.query(
      `INSERT INTO asadmd_messages (id, chat_jid, sender_jid, sender_name, timestamp, type, content, media_path, deleted, deleted_at, chat_name, chat_kind, reason, sender_pn)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT (id) DO UPDATE SET
         sender_name = COALESCE(EXCLUDED.sender_name, asadmd_messages.sender_name),
         type        = CASE WHEN EXCLUDED.type = 'other' THEN asadmd_messages.type ELSE EXCLUDED.type END,
         content     = COALESCE(EXCLUDED.content, asadmd_messages.content),
         media_path  = COALESCE(EXCLUDED.media_path, asadmd_messages.media_path),
         chat_name   = COALESCE(EXCLUDED.chat_name, asadmd_messages.chat_name),
         chat_kind   = COALESCE(EXCLUDED.chat_kind, asadmd_messages.chat_kind),
         reason      = COALESCE(EXCLUDED.reason, asadmd_messages.reason),
         sender_pn   = COALESCE(EXCLUDED.sender_pn, asadmd_messages.sender_pn)`,
      [
        String(msg.id),
        str(msg.chat_jid),
        str(msg.sender_jid),
        str(msg.sender_name),
        toMs(msg.timestamp),
        type,
        str(msg.content),
        str(msg.media_path),
        isDeleted,
        isDeleted ? toMs(msg.deleted_at) : null,
        str(msg.chat_name),
        str(msg.chat_kind),
        str(msg.reason),
        str(msg.sender_pn),
      ]
    )
    const r = await pool.query('SELECT * FROM asadmd_messages WHERE id = $1', [String(msg.id)])
    return row(r.rows[0])
  },

  async getNameByJid(jids) {
    await ensureSchema()
    const list = (jids || []).filter(Boolean)
    if (!list.length) return null
    const r = await pool.query(
      `SELECT sender_name FROM asadmd_messages
       WHERE (sender_jid = ANY($1::text[]) OR chat_jid = ANY($1::text[]))
         AND sender_name IS NOT NULL AND sender_name <> ''
       ORDER BY timestamp DESC LIMIT 1`,
      [list]
    )
    return r.rows[0]?.sender_name || null
  },

  async getMessageById(id) {
    await ensureSchema()
    if (!id) return null
    const r = await pool.query('SELECT * FROM asadmd_messages WHERE id = $1', [String(id)])
    return row(r.rows[0])
  },

  async markDeleted(id) {
    await ensureSchema()
    if (!id) return null
    await pool.query(
      'UPDATE asadmd_messages SET deleted = 1, deleted_at = $1 WHERE id = $2 AND deleted = 0',
      [Date.now(), String(id)]
    )
    const r = await pool.query('SELECT * FROM asadmd_messages WHERE id = $1', [String(id)])
    return row(r.rows[0])
  },

  async getAll() {
    await ensureSchema()
    const r = await pool.query('SELECT * FROM asadmd_messages ORDER BY timestamp DESC, id DESC')
    return r.rows.map(row)
  },

  async getMessages({ limit = 20, sender } = {}) {
    await ensureSchema()
    const lim = Math.max(1, Math.min(10000, Number(limit) || 20))
    if (sender) {
      const p = `%${sender}%`
      const r = await pool.query(
        'SELECT * FROM asadmd_messages WHERE sender_jid ILIKE $1 OR sender_name ILIKE $1 ORDER BY timestamp DESC, id DESC LIMIT $2',
        [p, lim]
      )
      return r.rows.map(row)
    }
    const r = await pool.query(
      'SELECT * FROM asadmd_messages ORDER BY timestamp DESC, id DESC LIMIT $1',
      [lim]
    )
    return r.rows.map(row)
  },

  async getDeleted(limit = 20) {
    await ensureSchema()
    const lim = Math.max(1, Math.min(10000, Number(limit) || 20))
    const r = await pool.query(
      'SELECT * FROM asadmd_messages WHERE deleted = 1 ORDER BY deleted_at DESC, id DESC LIMIT $1',
      [lim]
    )
    return r.rows.map(row)
  },

  async searchText(keyword, limit = 50) {
    await ensureSchema()
    if (keyword === undefined || keyword === null || String(keyword).trim() === '') return []
    const lim = Math.max(1, Math.min(10000, Number(limit) || 50))
    const r = await pool.query(
      'SELECT * FROM asadmd_messages WHERE content ILIKE $1 ORDER BY timestamp DESC, id DESC LIMIT $2',
      [`%${String(keyword).trim()}%`, lim]
    )
    return r.rows.map(row)
  },

  async stats() {
    await ensureSchema()
    const [total, voice, del, per] = await Promise.all([
      pool.query('SELECT COUNT(*)::int AS n FROM asadmd_messages'),
      pool.query("SELECT COUNT(*)::int AS n FROM asadmd_messages WHERE type = 'voice'"),
      pool.query('SELECT COUNT(*)::int AS n FROM asadmd_messages WHERE deleted = 1'),
      pool.query(
        `SELECT COALESCE(NULLIF(MAX(sender_name),''), sender_jid, 'unknown') AS name,
                COUNT(*)::int AS count
         FROM asadmd_messages GROUP BY sender_jid ORDER BY count DESC`
      ),
    ])
    return {
      total: total.rows[0].n,
      voice: voice.rows[0].n,
      deleted: del.rows[0].n,
      perSender: per.rows.map((r) => ({ name: r.name, count: r.count })),
    }
  },

  async wipeAll() {
    await ensureSchema()
    const r = await pool.query('DELETE FROM asadmd_messages')
    return r.rowCount
  },
}


// ─────────────────────────────────────────────────────────────────────────────
// Local copy on the server disk (./data/messages.json).
// Every message is also kept here, so when Neon is down or its quota is used up the bot keeps
// recording and +ShowNow & co. still show what is saved on the server instead of failing.
// Anything saved while the database was unreachable is sent to it later, when it works again.
// The disk survives restarts, but Render's free disk is wiped on a redeploy.
// ─────────────────────────────────────────────────────────────────────────────
const LOCAL_DIR = process.env.ASADMD_DATA_DIR || path.join(process.cwd(), 'data')
const LOCAL_FILE = path.join(LOCAL_DIR, 'messages.json')
const LOCAL_MAX = Number(process.env.ASADMD_LOCAL_MAX) > 0 ? Number(process.env.ASADMD_LOCAL_MAX) : 20000

const local = new Map() // id -> row
const pending = new Set() // ids not yet confirmed in the database
let dbDownUntil = 0
let offline = false
let lastNote = 0

try {
  fs.mkdirSync(LOCAL_DIR, { recursive: true })
  if (fs.existsSync(LOCAL_FILE)) {
    const d = JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8'))
    for (const r of d.rows || []) if (r?.id) local.set(r.id, r)
    for (const id of d.pending || []) if (local.has(id)) pending.add(id)
    console.log(`[store] local copy loaded: ${local.size} messages (${pending.size} waiting for the database)`)
  }
} catch (e) {
  console.log(`[store] could not read the local copy: ${e?.message || e}`)
}

let persistTimer = null
function persistLater() {
  if (persistTimer) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      const tmp = LOCAL_FILE + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify({ rows: [...local.values()], pending: [...pending] }))
      fs.renameSync(tmp, LOCAL_FILE)
    } catch (e) {
      console.log(`[store] could not write the local copy: ${e?.message || e}`)
    }
  }, 3000)
  persistTimer.unref?.()
}

function remember(r) {
  const old = local.get(r.id)
  const merged = old
    ? {
        ...old,
        ...Object.fromEntries(Object.entries(r).filter(([k, v]) => v !== null && v !== undefined && !(k === 'type' && v === 'other'))),
      }
    : r
  local.delete(r.id)
  local.set(r.id, merged) // newest last
  while (local.size > LOCAL_MAX) {
    const k = local.keys().next().value
    local.delete(k)
    pending.delete(k)
  }
  return merged
}

function note(e) {
  if (Date.now() - lastNote > 5 * 60_000) {
    lastNote = Date.now()
    console.log(`[store] database unavailable, using the local copy: ${String(e?.message || e).slice(0, 160)}`)
  }
}

// run a database call; on failure remember it for a minute and return { failed: true }
async function viaDb(fn) {
  if (Date.now() < dbDownUntil) return { failed: true }
  try {
    const value = await fn()
    offline = false
    return { value }
  } catch (e) {
    offline = true
    dbDownUntil = Date.now() + (/quota|exceeded|limit/i.test(String(e?.message)) ? 5 * 60_000 : 30_000)
    note(e)
    return { failed: true, error: e }
  }
}

let flushing = false
async function flushPending() {
  if (flushing || !pending.size || Date.now() < dbDownUntil) return
  flushing = true
  try {
    for (const id of [...pending].slice(0, 200)) {
      const r = local.get(id)
      if (!r) { pending.delete(id); continue }
      const res = await viaDb(() => dbStore.saveMessage(r))
      if (res.failed) break
      pending.delete(id)
    }
    persistLater()
  } finally {
    flushing = false
  }
}
setInterval(() => flushPending().catch(() => {}), 2 * 60_000).unref?.()

const byNewest = (a, b) => b.timestamp - a.timestamp || String(b.id).localeCompare(String(a.id))
const localRows = () => [...local.values()].sort(byNewest)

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

export const store = {
  // true while the last database call failed: what is shown comes from the server's local copy
  get offline() { return offline },

  async saveMessage(msg) {
    if (!msg || !msg.id) return null
    const mine = remember(normalize(msg))
    pending.add(mine.id)
    persistLater()
    const res = await viaDb(() => dbStore.saveMessage(msg))
    if (res.failed) return mine
    pending.delete(mine.id)
    if (res.value) local.set(mine.id, { ...mine, ...res.value })
    flushPending().catch(() => {})
    return res.value || mine
  },

  async getNameByJid(jids) {
    const res = await viaDb(() => dbStore.getNameByJid(jids))
    if (!res.failed) return res.value
    const list = new Set((jids || []).filter(Boolean))
    return localRows().find((r) => r.sender_name && (list.has(r.sender_jid) || list.has(r.chat_jid)))?.sender_name || null
  },

  async getMessageById(id) {
    const res = await viaDb(() => dbStore.getMessageById(id))
    if (!res.failed && res.value) return res.value
    return local.get(String(id)) || (res.failed ? null : res.value)
  },

  async markDeleted(id) {
    const r = local.get(String(id))
    if (r && !r.deleted) {
      local.set(r.id, { ...r, deleted: 1, deleted_at: Date.now() })
      pending.add(r.id)
      persistLater()
    }
    const res = await viaDb(() => dbStore.markDeleted(id))
    if (res.failed) return local.get(String(id)) || null
    if (res.value) { local.set(res.value.id, res.value); pending.delete(res.value.id) }
    return res.value
  },

  async getAll() {
    const res = await viaDb(() => dbStore.getAll())
    return res.failed ? localRows() : res.value
  },

  async getMessages({ limit = 20, sender } = {}) {
    const res = await viaDb(() => dbStore.getMessages({ limit, sender }))
    if (!res.failed) return res.value
    const lim = Math.max(1, Math.min(10000, Number(limit) || 20))
    const q = sender ? String(sender).toLowerCase() : null
    return localRows()
      .filter((r) => !q || String(r.sender_jid || '').toLowerCase().includes(q) || String(r.sender_name || '').toLowerCase().includes(q))
      .slice(0, lim)
  },

  async getDeleted(limit = 20) {
    const res = await viaDb(() => dbStore.getDeleted(limit))
    if (!res.failed) return res.value
    const lim = Math.max(1, Math.min(10000, Number(limit) || 20))
    return localRows().filter((r) => r.deleted === 1).sort((a, b) => (b.deleted_at || 0) - (a.deleted_at || 0)).slice(0, lim)
  },

  async searchText(keyword, limit = 50) {
    const res = await viaDb(() => dbStore.searchText(keyword, limit))
    if (!res.failed) return res.value
    if (keyword === undefined || keyword === null || String(keyword).trim() === '') return []
    const k = String(keyword).trim().toLowerCase()
    return localRows().filter((r) => String(r.content || '').toLowerCase().includes(k)).slice(0, Math.max(1, Math.min(10000, Number(limit) || 50)))
  },

  async stats() {
    const res = await viaDb(() => dbStore.stats())
    if (!res.failed) return res.value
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
    pending.clear()
    persistLater()
    const res = await viaDb(() => dbStore.wipeAll())
    return res.failed ? n : res.value
  },
}

export { pool }
export default store
