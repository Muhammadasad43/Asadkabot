// src/auth-local.js — WhatsApp login state (Baileys auth): LOCAL FIRST.
//
// Keys and credentials live in memory and in ./data/auth.json. Neon (asadmd_auth) is read only
// when the disk copy is missing (new container after a redeploy) and written only by flushAuth()
// (shutdown / redeploy and the rare safety sync, see sync.js). Chatting costs Neon nothing.

import fs from 'node:fs'
import path from 'node:path'
import { initAuthCreds, proto } from '@whiskeysockets/baileys'
import { pool, DATA_DIR } from './store.js'

const FILE = path.join(DATA_DIR, 'auth.json')
const keys = new Map() // 'creds' | 'type:id' -> serialized JSON value
const dirty = new Set()
const removed = new Set()
let clearPending = false

// Uint8Array / Buffer survive JSON through a { __buf: base64 } tag.
function serialize(value) {
  return JSON.parse(
    JSON.stringify(value, (k, v) => {
      if (v instanceof Uint8Array) return { __buf: Buffer.from(v).toString('base64') }
      if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { __buf: Buffer.from(v.data).toString('base64') }
      return v
    })
  )
}
function deserialize(value) {
  return JSON.parse(JSON.stringify(value), (k, v) => {
    if (v && typeof v === 'object' && typeof v.__buf === 'string') return Buffer.from(v.__buf, 'base64')
    return v
  })
}

let timer = null
function writeDisk() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const tmp = FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ keys: Object.fromEntries(keys), dirty: [...dirty], removed: [...removed], clearPending }))
    fs.renameSync(tmp, FILE)
  } catch (e) {
    console.log(`[auth] could not write the local copy: ${e?.message || e}`)
  }
}
function persistLater() {
  if (timer) return
  timer = setTimeout(() => { timer = null; writeDisk() }, 5000)
  timer.unref?.()
}
export function persistAuthNow() {
  if (timer) { clearTimeout(timer); timer = null }
  writeDisk()
}

function readDisk() {
  try {
    if (!fs.existsSync(FILE)) return false
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    for (const [k, v] of Object.entries(d.keys || {})) keys.set(k, v)
    for (const k of d.dirty || []) if (keys.has(k)) dirty.add(k)
    for (const k of d.removed || []) removed.add(k)
    clearPending = !!d.clearPending
    return keys.has('creds')
  } catch (e) {
    console.log(`[auth] could not read the local copy: ${e?.message || e}`)
    return false
  }
}

async function ensureTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS asadmd_auth (
      key        TEXT PRIMARY KEY,
      value      JSONB NOT NULL,
      updated_at BIGINT NOT NULL
    )
  `)
}

let restored = null
export function restoreAuth() {
  if (restored) return restored
  restored = (async () => {
    if (readDisk()) {
      console.log(`[auth] login state loaded from the server disk (${keys.size} keys)`)
      return { source: 'disk', count: keys.size }
    }
    keys.clear(); dirty.clear(); removed.clear()
    try {
      await ensureTable()
      const r = await pool.query('SELECT key, value FROM asadmd_auth')
      for (const row of r.rows) keys.set(row.key, row.value)
      persistAuthNow()
      console.log(`[auth] login state restored from the database (${keys.size} keys)`)
      return { source: 'database', count: keys.size }
    } catch (e) {
      console.log(`[auth] could not restore from the database: ${String(e?.message || e).slice(0, 160)}`)
      return { source: 'none', count: 0, error: String(e?.message || e) }
    }
  })()
  return restored
}

export async function flushAuth() {
  if (!dirty.size && !removed.size && !clearPending) return { saved: 0, removed: 0 }
  await ensureTable()
  if (clearPending) {
    await pool.query('DELETE FROM asadmd_auth')
    clearPending = false
  }
  const gone = [...removed]
  for (let i = 0; i < gone.length; i += 500) {
    await pool.query('DELETE FROM asadmd_auth WHERE key = ANY($1::text[])', [gone.slice(i, i + 500)])
  }
  const ks = [...dirty].filter((k) => keys.has(k))
  const CHUNK = 300
  for (let i = 0; i < ks.length; i += CHUNK) {
    const part = ks.slice(i, i + CHUNK)
    await pool.query(
      `INSERT INTO asadmd_auth (key, value, updated_at)
       SELECT t.k, t.v::jsonb, $3::bigint FROM unnest($1::text[], $2::text[]) AS t(k, v)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [part, part.map((k) => JSON.stringify(keys.get(k))), Date.now()]
    )
  }
  const out = { saved: ks.length, removed: gone.length }
  dirty.clear()
  removed.clear()
  persistAuthNow()
  return out
}

export async function useLocalAuthState() {
  await restoreAuth()
  const stored = keys.get('creds')
  const creds = stored ? deserialize(stored) : initAuthCreds()

  const state = {
    creds,
    keys: {
      get: async (type, ids) => {
        const result = {}
        for (const id of ids || []) {
          const raw = keys.get(`${type}:${id}`)
          if (raw === undefined) continue
          let val = deserialize(raw)
          if (type === 'app-state-sync-key' && val) val = proto.Message.AppStateSyncKeyData.fromObject(val)
          result[id] = val
        }
        return result
      },
      set: async (data) => {
        for (const type of Object.keys(data || {})) {
          const bucket = data[type]
          for (const id of Object.keys(bucket || {})) {
            const k = `${type}:${id}`
            const value = bucket[id]
            if (value === null || value === undefined) {
              if (keys.delete(k)) removed.add(k)
              dirty.delete(k)
            } else {
              keys.set(k, serialize(value))
              dirty.add(k)
              removed.delete(k)
            }
          }
        }
        persistLater()
      },
    },
  }

  const saveCreds = async () => {
    keys.set('creds', serialize(state.creds))
    dirty.add('creds')
    removed.delete('creds')
    persistLater()
  }

  const clearAuth = async () => {
    keys.clear(); dirty.clear(); removed.clear()
    clearPending = true
    persistAuthNow()
    try {
      await ensureTable()
      await pool.query('DELETE FROM asadmd_auth')
      clearPending = false
      persistAuthNow()
    } catch { /* stays pending: cleared in Neon at the next sync */ }
  }

  return { state, saveCreds, clearAuth }
}

// Used by the "Bad MAC" self-heal: drop signal sessions whose key matches.
export function deleteAuthKeysWhere(test) {
  let n = 0
  for (const k of [...keys.keys()]) {
    if (k !== 'creds' && test(k)) {
      keys.delete(k)
      dirty.delete(k)
      removed.add(k)
      n++
    }
  }
  if (n) persistLater()
  return n
}
