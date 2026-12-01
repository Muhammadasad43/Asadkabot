// src/wa-version.js — pick the WhatsApp Web version to announce to WhatsApp.
//
// WhatsApp rejects clients that announce an outdated version ("rejected this connection",
// code 405). fetchLatestBaileysVersion() only reads a version file from the Baileys GitHub
// repo, which can lag behind. fetchLatestWaWebVersion() reads the live WhatsApp Web page,
// i.e. the version a real browser would send, so we try that first.

import { fetchLatestWaWebVersion, fetchLatestBaileysVersion } from '@whiskeysockets/baileys'

const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])

let cached = null

export async function getLiveWaVersion() {
  if (cached) return cached
  try {
    const r = await withTimeout(fetchLatestWaWebVersion(), 10000)
    if (r?.isLatest && Array.isArray(r.version)) {
      cached = r.version
      console.log(`[wa-version] live WhatsApp Web version: ${cached.join('.')}`)
      return cached
    }
  } catch (e) {
    console.log(`[wa-version] live lookup failed: ${e?.message || e}`)
  }
  try {
    const r = await withTimeout(fetchLatestBaileysVersion(), 8000)
    if (Array.isArray(r?.version)) {
      cached = r.version
      console.log(`[wa-version] fallback (Baileys repo) version: ${cached.join('.')}`)
      return cached
    }
  } catch (e) {
    console.log(`[wa-version] fallback lookup failed: ${e?.message || e}`)
  }
  console.log('[wa-version] using the library default version')
  return undefined
}
