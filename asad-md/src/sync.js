// src/sync.js — the only place that decides WHEN Neon is used.
//
//   boot      : restore login state, messages and settings from Neon — but only what is missing on
//               the server disk (after a redeploy the disk is empty; after a plain restart it is not).
//   shutdown  : (redeploy / restart / Render sleep) copy everything new to Neon.
//   safety    : a rare extra copy (ASADMD_DB_SYNC_HOURS, default 6, 0 = never) so a sudden crash
//               loses at most that much.
//   cleanup   : every 10 minutes, delete the oldest voice/view-once files when the media folder
//               gets too big or the disk is nearly full (no Neon involved).
// Normal chatting never touches Neon.

import fs from 'node:fs'
import path from 'node:path'
import { restoreMessages, flushMessages, persistMessagesNow, store, syncInfo } from './store.js'
import { restoreAuth, flushAuth, persistAuthNow } from './auth-local.js'
import { restoreKv, flushKv, persistKvNow } from './kvlocal.js'
import { restoreDevices, flushDevices, persistDevicesNow } from './devstore.js'
import { pool, DATA_DIR } from './store.js'
import { TG_BACKUP_ON, tgBackupNow, tgLatestManifest, tgRestore, startTgBackupTimer } from './tgbackup.js'

export const bootInfo = { auth: null, messages: null, kv: null, devices: null, telegram: null }

// ─── which copy is newer: Neon or Telegram? ────────────────────────────
// Neon keeps a stamp of its last complete sync; Telegram's backup note has its own time.
async function neonStamp() {
  await pool.query('CREATE TABLE IF NOT EXISTS asadmd_sync_meta (k TEXT PRIMARY KEY, v BIGINT NOT NULL)')
  await pool.query(`INSERT INTO asadmd_sync_meta (k, v) VALUES ('synced_at', $1) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`, [Date.now()])
}
// time of Neon's last complete sync; 0 = never / no table, -1 = Neon cannot be reached
async function neonSyncedAt() {
  try {
    const r = await Promise.race([
      pool.query(`SELECT v FROM asadmd_sync_meta WHERE k = 'synced_at'`),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 12_000)),
    ])
    return Number(r.rows[0]?.v) || 0
  } catch (e) {
    return /does not exist/i.test(String(e?.message)) ? 0 : -1
  }
}

async function restoreFromTelegramIfBetter() {
  if (!TG_BACKUP_ON) return
  const diskHasData = ['auth.json', 'messages.json', 'devices.json'].some((f) => fs.existsSync(path.join(DATA_DIR, f)))
  if (diskHasData) return // a plain restart: the server disk is the newest copy
  const found = await tgLatestManifest()
  if (!found) { console.log('[boot] no Telegram backup found (yet)'); return }
  const neonTs = await neonSyncedAt()
  if (neonTs >= found.ts - 60_000) { console.log(`[boot] Neon copy is as new as Telegram's — restoring from Neon`); return }
  try {
    const r = await tgRestore(found)
    bootInfo.telegram = { ts: r.ts, files: r.files, neon: neonTs < 0 ? 'unreachable' : 'older' }
    console.log(`[boot] restored from the Telegram backup of ${new Date(r.ts).toISOString()} (Neon was ${neonTs < 0 ? 'unreachable' : 'older'})`)
  } catch (e) {
    console.log(`[boot] Telegram restore failed (${String(e?.message || e).slice(0, 160)}) — trying Neon`)
  }
}

let bootPromise = null
export function bootRestore() {
  if (!bootPromise) {
    bootPromise = (async () => {
      await restoreFromTelegramIfBetter().catch((e) => console.log(`[boot] telegram check failed: ${e?.message || e}`))
      const [auth, messages, kv, devices] = await Promise.all([restoreAuth(), restoreMessages(), restoreKv(), restoreDevices()])
      Object.assign(bootInfo, { auth, messages, kv, devices })
      return bootInfo
    })()
  }
  return bootPromise
}

let flushing = null
export function flushEverything(reason = 'sync') {
  if (flushing) return flushing
  flushing = (async () => {
    persistAuthNow(); persistMessagesNow(); persistKvNow(); persistDevicesNow() // disk first: always safe
    const tgPromise = tgBackupNow(reason) // Telegram copy runs at the same time, independent of Neon
    const res = {}
    for (const [name, fn] of [['auth', flushAuth], ['messages', flushMessages], ['settings', flushKv], ['devices', flushDevices]]) {
      try {
        res[name] = await fn()
      } catch (e) {
        res[name] = { error: String(e?.message || e).slice(0, 160) }
        syncInfo.failing = true
        syncInfo.lastError = res[name].error
      }
    }
    if (!Object.values(res).some((r) => r.error)) {
      syncInfo.failing = false; syncInfo.lastError = null
      await neonStamp().catch(() => {})
    }
    res.telegram = await tgPromise
    console.log(`[sync] ${reason}: ${JSON.stringify(res)}`)
    return res
  })().finally(() => { flushing = null })
  return flushing
}

// ─── media cleanup (oldest first) ──────────────────────────────────────
const MEDIA_DIRS = ['./media/voice', './media/viewonce', './media/photo', './media/video']
const MEDIA_MAX_MB = Number(process.env.ASADMD_MEDIA_MAX_MB) > 0 ? Number(process.env.ASADMD_MEDIA_MAX_MB) : 250
const MIN_FREE_MB = Number(process.env.ASADMD_MIN_FREE_MB) > 0 ? Number(process.env.ASADMD_MIN_FREE_MB) : 150

function freeMb() {
  try {
    const s = fs.statfsSync('.')
    return (Number(s.bavail) * Number(s.bsize)) / 1048576
  } catch {
    return Infinity
  }
}

const VIDEO_MAX_MB = Number(process.env.ASADMD_VIDEO_MAX_MB_TOTAL) > 0 ? Number(process.env.ASADMD_VIDEO_MAX_MB_TOTAL) : 150

// videos are the biggest files: they get their own limit, oldest deleted first, one by one
async function pruneVideos() {
  const dir = './media/video'
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 0 }
  const files = []
  for (const n of names) {
    const p = path.join(dir, n)
    try { const st = fs.statSync(p); if (st.isFile()) files.push({ p, size: st.size, t: st.mtimeMs }) } catch { /* gone */ }
  }
  let total = files.reduce((a, f) => a + f.size, 0)
  const limit = VIDEO_MAX_MB * 1048576
  if (total <= limit) return 0
  files.sort((a, b) => a.t - b.t)
  let n = 0
  for (const f of files) {
    if (total <= limit * 0.9) break
    try { fs.unlinkSync(f.p); total -= f.size; await store.clearMedia(f.p); n++ } catch { /* skip */ }
  }
  if (n) console.log(`[cleanup] ${n} oldest videos deleted (videos now ${(total / 1048576).toFixed(0)} MB)`)
  return n
}

export async function pruneMedia() {
  try {
    await pruneVideos()
    const files = []
    for (const dir of MEDIA_DIRS) {
      let names = []
      try { names = fs.readdirSync(dir) } catch { continue }
      for (const n of names) {
        const p = path.join(dir, n)
        try {
          const st = fs.statSync(p)
          if (st.isFile()) files.push({ p, size: st.size, t: st.mtimeMs })
        } catch { /* gone */ }
      }
    }
    let total = files.reduce((a, f) => a + f.size, 0)
    const limit = MEDIA_MAX_MB * 1048576
    const tooBig = () => total > limit * 0.9
    const tooFull = () => freeMb() < MIN_FREE_MB
    if (!(total > limit || tooFull())) return 0
    files.sort((a, b) => a.t - b.t) // oldest first, one by one
    let n = 0
    for (const f of files) {
      if (!(tooBig() || tooFull())) break
      try {
        fs.unlinkSync(f.p)
        total -= f.size
        await store.clearMedia(f.p)
        n++
      } catch { /* skip */ }
    }
    if (n) console.log(`[cleanup] ${n} oldest media files deleted to free space (media now ${(total / 1048576).toFixed(0)} MB)`)
    return n
  } catch (e) {
    console.log(`[cleanup] error: ${e?.message || e}`)
    return 0
  }
}

export function startSync() {
  startTgBackupTimer()
  const hours = Number(process.env.ASADMD_DB_SYNC_HOURS ?? 6)
  if (Number.isFinite(hours) && hours > 0) {
    setInterval(() => flushEverything('safety sync').catch(() => {}), hours * 3_600_000).unref?.()
  }
  setInterval(() => pruneMedia().catch(() => {}), 10 * 60_000).unref?.()
  setTimeout(() => pruneMedia().catch(() => {}), 60_000).unref?.()
  try { fs.rmSync('./media/tmp', { recursive: true, force: true }) } catch { /* nothing to clean */ }
}
