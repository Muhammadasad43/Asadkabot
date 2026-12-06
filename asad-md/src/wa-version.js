// src/wa-version.js — pick the WhatsApp Web version to announce to WhatsApp.
//
// WhatsApp rejects clients that announce an outdated version ("rejected this connection",
// code 405). So we always announce the version a real browser sends RIGHT NOW: the
// "client_revision" that WhatsApp Web itself publishes. We do NOT use the version file from
// the Baileys GitHub repo (it lags behind) and we never keep an old version forever.
//
// Order tried (first success wins):
//   0. ASADMD_WA_VERSION env var, if you set one (e.g. 2.3000.1035194821) — manual pin
//   1. https://web.whatsapp.com/sw.js     (the live service worker), tried twice
//   2. https://web.whatsapp.com/          (the live web page)
//   3. Baileys' own fetchLatestWaWebVersion() (same live source, different HTTP client)
// If every lookup fails the last live version (or the library default) is used, and the
// next reconnect tries the live lookup again.

import { fetchLatestWaWebVersion } from '@whiskeysockets/baileys'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const REVISION_RE = /\\?"client_revision\\?":\s*(\d+)/
const CACHE_MS = 30 * 60 * 1000 // re-check WhatsApp Web every 30 minutes at most

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])

let cached = null // { version, at }

function fromEnv() {
  const raw = process.env.ASADMD_WA_VERSION
  if (!raw) return null
  const parts = String(raw).split(/[.,\s]+/).filter(Boolean).map(Number)
  return parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0) ? parts : null
}

async function fromPage(url) {
  const res = await withTimeout(
    fetch(url, { headers: { 'user-agent': UA, accept: '*/*', 'sec-fetch-site': 'none' } }),
    8000
  )
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const text = await withTimeout(res.text(), 8000)
  const m = text.match(REVISION_RE)
  if (!m) throw new Error('client_revision not found')
  return [2, 3000, Number(m[1])]
}

async function fromBaileysLive() {
  const r = await withTimeout(fetchLatestWaWebVersion(), 8000)
  if (r?.isLatest && Array.isArray(r.version)) return r.version
  throw new Error(r?.error?.message || 'live lookup failed')
}

const SOURCES = [
  ['sw.js', () => fromPage('https://web.whatsapp.com/sw.js')],
  ['sw.js (retry)', () => fromPage('https://web.whatsapp.com/sw.js')],
  ['web page', () => fromPage('https://web.whatsapp.com/')],
  ['baileys live lookup', fromBaileysLive],
]

export async function getLiveWaVersion() {
  const pinned = fromEnv()
  if (pinned) {
    console.log(`[wa-version] using pinned ASADMD_WA_VERSION: ${pinned.join('.')}`)
    return pinned
  }
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.version

  for (const [name, load] of SOURCES) {
    try {
      const version = await load()
      if (!Array.isArray(version) || version.length !== 3 || !version.every(Number.isFinite)) throw new Error('bad version')
      if (!cached || cached.version.join('.') !== version.join('.')) {
        console.log(`[wa-version] live WhatsApp Web version: ${version.join('.')} (via ${name})`)
      }
      cached = { version, at: Date.now() }
      return version
    } catch (e) {
      console.log(`[wa-version] ${name} failed: ${e?.message || e}`)
    }
  }

  // Every live lookup failed. A previously fetched live version is still better than none.
  if (cached) {
    console.log(`[wa-version] using the last live version: ${cached.version.join('.')}`)
    return cached.version
  }
  console.log('[wa-version] could not read the live version - using the library default (will retry on the next reconnect)')
  return undefined
}
