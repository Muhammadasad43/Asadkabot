// src/kvlocal.js — small settings (autoreply, ...): LOCAL FIRST, backed up to Neon only at sync.
import fs from 'node:fs'
import path from 'node:path'
import { pool, DATA_DIR } from './store.js'

const FILE = path.join(DATA_DIR, 'kv.json')
const data = new Map()
const dirty = new Set()

let timer = null
function writeDisk() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const tmp = FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({ data: Object.fromEntries(data), dirty: [...dirty] }))
    fs.renameSync(tmp, FILE)
  } catch (e) {
    console.log(`[kv] could not write the local copy: ${e?.message || e}`)
  }
}
function persistLater() {
  if (timer) return
  timer = setTimeout(() => { timer = null; writeDisk() }, 3000)
  timer.unref?.()
}
export function persistKvNow() {
  if (timer) { clearTimeout(timer); timer = null }
  writeDisk()
}

let restored = null
export function restoreKv() {
  if (restored) return restored
  restored = (async () => {
    try {
      if (fs.existsSync(FILE)) {
        const d = JSON.parse(fs.readFileSync(FILE, 'utf8'))
        for (const [k, v] of Object.entries(d.data || {})) data.set(k, v)
        for (const k of d.dirty || []) dirty.add(k)
        return { source: 'disk', count: data.size }
      }
    } catch (e) {
      console.log(`[kv] could not read the local copy: ${e?.message || e}`)
    }
    try {
      const r = await pool.query(`SELECT key, value FROM asadmd_settings WHERE key LIKE 'autoreply%' OR key = 'save_all_groups'`)
      for (const row of r.rows) data.set(row.key, row.value)
      persistKvNow()
      return { source: 'database', count: data.size }
    } catch (e) {
      // no table yet / database unreachable: start empty
      return { source: 'none', count: 0 }
    }
  })()
  return restored
}

export async function kvGet(key) {
  await restoreKv()
  return data.has(key) ? data.get(key) : null
}
export async function kvSet(key, value) {
  await restoreKv()
  data.set(key, String(value))
  dirty.add(key)
  persistLater()
  return true
}

export async function flushKv() {
  if (!dirty.size) return { saved: 0 }
  await pool.query('CREATE TABLE IF NOT EXISTS asadmd_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  let saved = 0
  for (const k of [...dirty]) {
    const v = data.get(k)
    if (v === undefined) { dirty.delete(k); continue }
    try {
      await pool.query(
        `INSERT INTO asadmd_settings (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [k, v, Date.now()]
      )
    } catch (e) {
      if (!/updated_at/i.test(String(e?.message))) throw e
      await pool.query(
        `INSERT INTO asadmd_settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [k, v]
      )
    }
    dirty.delete(k)
    saved++
  }
  persistKvNow()
  return { saved }
}
