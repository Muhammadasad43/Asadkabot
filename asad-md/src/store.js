// src/store.js — Neon Postgres version
//
// Same public API as the SQLite version, but backed by Postgres.
// Schema auto-creates on first import.
// Requires DATABASE_URL in the environment.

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

export const store = {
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

export { pool }
export default store
