// src/db.js — embedded local database (no Neon, no DATABASE_URL, no extra install).
//
// Uses Node's built-in SQLite (node:sqlite, Node 22.13+). It is tiny (a few MB of RAM)
// and keeps everything in one file on local disk. The rest of the bot was written for
// Postgres, so this file also translates the handful of Postgres-only SQL bits
// ($1 params, ::casts, ANY(), ILIKE, SERIAL, GREATEST ...) into SQLite and exposes the
// same `pool.query(sql, params) -> { rows, rowCount }` interface the modules already use.
//
// Where the file lives:
//   ASADMD_DATA_DIR  (optional)  default: ./data   -> ./data/asadmd.db
// NOTE: on Render's free plan the container disk is wiped on every redeploy and every
// spin-down. To keep the WhatsApp login + messages across those, attach a Render Disk
// and set ASADMD_DATA_DIR to its mount path (e.g. /var/data).

import fs from 'node:fs'
import path from 'node:path'

let DatabaseSync
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch (e) {
  console.error('[db] node:sqlite is not available — this bot needs Node 22.13 or newer.', e?.message || e)
  process.exit(1)
}

const DATA_DIR = process.env.ASADMD_DATA_DIR || path.join(process.cwd(), 'data')
const DB_FILE = path.join(DATA_DIR, 'asadmd.db')
fs.mkdirSync(DATA_DIR, { recursive: true })

function openDb() {
  try {
    const d = new DatabaseSync(DB_FILE)
    d.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    d.exec('SELECT count(*) FROM sqlite_master') // forces a real read: fails fast on a corrupt file
    return d
  } catch (e) {
    // A damaged file must never keep the bot down: set it aside and start empty.
    const aside = `${DB_FILE}.broken-${Date.now()}`
    console.log(`[db] could not open ${DB_FILE} (${e?.message || e}); moving it to ${aside} and starting fresh`)
    for (const ext of ['', '-wal', '-shm']) {
      try { fs.renameSync(DB_FILE + ext, aside + ext) } catch { /* ignore */ }
    }
    const d = new DatabaseSync(DB_FILE)
    d.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    return d
  }
}

const db = openDb()
console.log(`[db] local database ready at ${DB_FILE}`)

// ── Postgres → SQLite translation ────────────────────────────────────────────
const cache = new Map()
function translate(sql) {
  let out = cache.get(sql)
  if (out) return out
  out = sql
    // col = ANY($1::text[])  ->  col IN (SELECT value FROM json_each(?1))   (param is sent as a JSON array)
    .replace(/([A-Za-z_][\w.]*)\s*=\s*ANY\(\s*\$(\d+)(?:::\w+\[\])?\s*\)/g, '$1 IN (SELECT value FROM json_each(?$2))')
    .replace(/\$(\d+)/g, '?$1')
    .replace(/::\s*(?:int|integer|bigint|text|jsonb)(?:\[\])?/gi, '')
    .replace(/\bJSONB\b/g, 'TEXT')
    .replace(/\bBYTEA\b/g, 'BLOB')
    .replace(/\bSERIAL\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(/\bILIKE\b/g, 'LIKE')
    .replace(/\bGREATEST\s*\(/g, 'MAX(')
    .replace(/\bLEAST\s*\(/g, 'MIN(')
    .replace(/ADD COLUMN IF NOT EXISTS/gi, 'ADD COLUMN')
  cache.set(sql, out)
  return out
}

function bindable(v) {
  if (v === undefined) return null
  if (typeof v === 'boolean') return v ? 1 : 0
  if (Array.isArray(v)) return JSON.stringify(v)
  if (v instanceof Uint8Array || typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint' || v === null) return v
  if (v instanceof Date) return v.getTime()
  return String(v)
}

// The auth tables used to be JSONB: hand back parsed objects like Postgres did.
function fixRows(sql, rows) {
  if (!/asadmd_(device_)?auth\b/.test(sql)) return rows
  for (const r of rows) {
    if (typeof r.value === 'string') {
      try { r.value = JSON.parse(r.value) } catch { /* leave as is */ }
    }
  }
  return rows
}

function runOne(rawSql, params) {
  const sql = translate(rawSql)
  const stmt = db.prepare(sql)
  const args = (params || []).map(bindable)
  if (stmt.columns().length > 0) {
    const rows = stmt.all(...args).map((r) => ({ ...r }))
    return { rows: fixRows(rawSql, rows), rowCount: rows.length }
  }
  const info = stmt.run(...args)
  return { rows: [], rowCount: Number(info.changes) }
}

function runScript(rawSql) {
  // several statements in one string (schema setup): run one by one
  let last = { rows: [], rowCount: 0 }
  for (const part of rawSql.split(';')) {
    if (!part.trim()) continue
    try {
      last = runOne(part, [])
    } catch (e) {
      if (/duplicate column name/i.test(e?.message || '')) continue // ADD COLUMN IF NOT EXISTS
      throw e
    }
  }
  return last
}

export const pool = {
  async query(text, params) {
    if (params && params.length) return runOne(text, params)
    return runScript(text)
  },
  // many writes in ONE transaction with no await in between (fast, and nothing else can interleave)
  async batch(list) {
    db.exec('BEGIN')
    try {
      for (const { text, params } of list) runOne(text, params)
      db.exec('COMMIT')
    } catch (e) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw e
    }
  },
  async end() {
    closeDb()
  },
}

let closed = false
export function closeDb() {
  if (closed) return
  closed = true
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    db.close()
  } catch (e) {
    console.log(`[db] close failed: ${e?.message || e}`)
  }
}

// Render sends SIGTERM on redeploy/stop: close cleanly so the file is consistent.
process.on('SIGTERM', () => {
  console.log('[db] SIGTERM — closing the local database')
  closeDb()
  process.exit(0)
})
