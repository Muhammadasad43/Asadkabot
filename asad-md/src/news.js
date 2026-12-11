import { jidNormalizedUser } from '@whiskeysockets/baileys'
import { pool } from './store.js'

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta'
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash']
const MODEL_CACHE_MS = 6 * 60 * 60 * 1000
const MAX_WAIT_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 12
const MAX_LATE_MS = 6 * 60 * 60 * 1000
const RETRY_AFTER_MS = 5 * 60 * 1000
const STALE_SEND_MS = 30 * 60 * 1000
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000
const SLOTS = [8, 22]
const CHUNK_SIZE = 3500
const modelState = new Map()
const inFlight = new Set()
let modelCache = { expiresAt: 0, models: [] }

const pktParts = (ms) => {
  const date = new Date(ms + PKT_OFFSET_MS)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
  }
}

export function getDueNewsSlot(nowMs = Date.now()) {
  const now = pktParts(nowMs)
  const todayStart = Date.UTC(now.year, now.month - 1, now.day) - PKT_OFFSET_MS
  const candidates = []

  for (const dayOffset of [-1, 0]) {
    const date = new Date(todayStart + dayOffset * 24 * 60 * 60 * 1000 + PKT_OFFSET_MS)
    const dateKey = [
      date.getUTCFullYear(),
      String(date.getUTCMonth() + 1).padStart(2, '0'),
      String(date.getUTCDate()).padStart(2, '0'),
    ].join('-')

    for (const hour of SLOTS) {
      const slotAt = todayStart + dayOffset * 24 * 60 * 60 * 1000 + hour * 60 * 60 * 1000
      if (slotAt <= nowMs && nowMs - slotAt <= MAX_LATE_MS) {
        candidates.push({ key: `${dateKey}-${String(hour).padStart(2, '0')}`, slotAt })
      }
    }
  }

  return candidates.sort((a, b) => b.slotAt - a.slotAt)[0] || null
}

function retryDelayMs(error) {
  const details = error?.details
  const retryInfo = Array.isArray(details)
    ? details.find((item) => item?.['@type']?.endsWith('.RetryInfo'))
    : null
  const raw = retryInfo?.retryDelay || error?.retryDelay
  const match = typeof raw === 'string' && raw.match(/^(\d+(?:\.\d+)?)s$/)
  return match ? Math.ceil(Number(match[1]) * 1000) + 2000 : 65_000
}

export function parseRetryDelayFromErrorBody(body) {
  try {
    return retryDelayMs(JSON.parse(body)?.error)
  } catch {
    return 65_000
  }
}

async function discoverModels(apiKey) {
  if (modelCache.expiresAt > Date.now() && modelCache.models.length) return modelCache.models
  try {
    const res = await fetch(`${API_ROOT}/models?pageSize=200`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`model list HTTP ${res.status}`)
    const data = await res.json()
    const excluded = ['image', 'tts', 'live', 'audio', 'embedding', 'robotics', 'computer', 'imagen', 'veo']
    const found = (data.models || [])
      .filter((model) =>
        model.supportedGenerationMethods?.includes('generateContent') &&
        /flash/i.test(model.name || '') &&
        !excluded.some((part) => (model.name || '').toLowerCase().includes(part))
      )
      .map((model) => model.name.split('/').pop())
      .sort((a, b) =>
        Number(/lite/i.test(a)) - Number(/lite/i.test(b)) ||
        Number(/preview|exp/i.test(a)) - Number(/preview|exp/i.test(b)) ||
        b.localeCompare(a, undefined, { numeric: true })
      )
    if (found.length) {
      modelCache = { expiresAt: Date.now() + MODEL_CACHE_MS, models: found }
      return found
    }
  } catch (error) {
    console.log(`[news] Gemini model discovery failed: ${error?.message || error}`)
  }
  return FALLBACK_MODELS
}

async function generateWithGemini(prompt) {
  const apiKey = (process.env.GEMINI_API || '').trim()
  if (!apiKey) throw new Error('GEMINI_API is not configured')

  let models = [...new Set([...(await discoverModels(apiKey)), ...FALLBACK_MODELS])]
  let attempts = 0
  let waitedMs = 0
  let lastError = 'no response'

  while (attempts < MAX_ATTEMPTS) {
    const now = Date.now()
    const ready = models.find((model) => {
      const state = modelState.get(model)
      return !state?.dead && (state?.cooldownUntil || 0) <= now
    })

    if (!ready) {
      if (models.every((model) => modelState.get(model)?.dead)) {
        if (attempts < MAX_ATTEMPTS) {
          const discovered = await discoverModels(apiKey)
          const added = discovered.filter((model) => !models.includes(model))
          if (added.length) {
            models.push(...added.slice(0, 3))
            continue
          }
        }
        throw new Error(`Gemini models exhausted: ${lastError}`)
      }

      const waitMs = Math.max(1000, Math.min(...models
        .filter((model) => !modelState.get(model)?.dead)
        .map((model) => (modelState.get(model)?.cooldownUntil || now) - now)))
      if (waitedMs + waitMs > MAX_WAIT_MS) throw new Error(`Gemini rate limited: ${lastError}`)
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      waitedMs += waitMs
      continue
    }

    attempts += 1
    try {
      const res = await fetch(`${API_ROOT}/models/${encodeURIComponent(ready)}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 3000 },
        }),
        signal: AbortSignal.timeout(90_000),
      })
      if (!res.ok) {
        const body = await res.text()
        const message = (() => {
          try { return JSON.parse(body)?.error?.message || body } catch { return body }
        })()
        lastError = `${ready} HTTP ${res.status}: ${String(message).slice(0, 200)}`

        if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key/i.test(body))) {
          throw new Error(`Gemini API key rejected: ${lastError}`)
        }
        if (res.status === 404 || res.status === 400) {
          modelState.set(ready, { dead: true })
        } else if (res.status === 429) {
          const perDay = /PerDay|per day|daily quota/i.test(body)
          const delay = perDay ? 6 * 60 * 60 * 1000 : parseRetryDelayFromErrorBody(body)
          modelState.set(ready, { cooldownUntil: Date.now() + delay })
        } else {
          modelState.set(ready, { cooldownUntil: Date.now() + (res.status >= 500 ? 180_000 : 60_000) })
        }
        continue
      }

      const data = await res.json()
      const candidate = data.candidates?.[0]
      const text = candidate?.content?.parts?.map((part) => part.text || '').join('').trim()
      if (!text) {
        lastError = `${ready} returned no text`
        modelState.set(ready, { cooldownUntil: Date.now() + 90_000 })
        continue
      }
      const chunks = candidate.groundingMetadata?.groundingChunks || []
      const sources = [...new Map(chunks
        .map((chunk) => chunk.web)
        .filter((web) => web?.uri)
        .map((web) => [web.uri, { title: web.title || web.uri, uri: web.uri }])).values()]
      return { text, sources }
    } catch (error) {
      if (/^Gemini API key rejected:/.test(error?.message || '')) throw error
      lastError = `${ready} ${error?.name || 'Error'}: ${error?.message || error}`
      modelState.set(ready, { cooldownUntil: Date.now() + 90_000 })
    }
  }
  throw new Error(`Gemini retries exhausted: ${lastError}`)
}

function buildNewsPrompt() {
  return [
    'Create a concise, factual twice-daily news briefing for a reader in Pakistan.',
    'Use Google Search now; do not rely on memory. Cover significant news published or updated in roughly the last 24 hours.',
    'Include a Pakistan section and a World section. Select up to 6 important stories per section, prioritizing national developments in Pakistan and major international events.',
    'For each story give a short headline and one or two sentences with the key verified facts. Include the date when it matters. Avoid rumors, duplicate stories, opinion, and unsupported claims.',
    'If fewer stories are newsworthy, include fewer rather than padding. Keep the whole briefing suitable for WhatsApp (under 2800 characters, excluding source links).',
    'Write in clear English. Use plain text and WhatsApp *bold* only. Do not invent URLs; source links will be appended separately.',
  ].join(' ')
}

function splitMessage(text, size = CHUNK_SIZE) {
  const parts = []
  let remaining = text
  while (remaining.length > size) {
    let cut = remaining.lastIndexOf('\n', size)
    if (cut < size * 0.5) cut = remaining.lastIndexOf(' ', size)
    if (cut < size * 0.5) cut = size
    parts.push(remaining.slice(0, cut))
    remaining = remaining.slice(cut).trimStart()
  }
  if (remaining) parts.push(remaining)
  return parts
}

function formatBriefing({ text, sources }, slotAt) {
  const date = new Date(slotAt + PKT_OFFSET_MS)
  const stamp = `${String(date.getUTCDate()).padStart(2, '0')}/${String(date.getUTCMonth() + 1).padStart(2, '0')}/${date.getUTCFullYear()}`
  const lines = [`📰 *Pakistan & World News* • ${stamp} • PKT`, '', text]
  if (sources.length) {
    lines.push('', '*Sources*')
    for (const source of sources.slice(0, 8)) lines.push(`• ${source.title}: ${source.uri}`)
  }
  return splitMessage(lines.join('\n'))
}

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS asadmd_news_runs (
      slot_key   TEXT PRIMARY KEY,
      slot_at    BIGINT NOT NULL,
      status     TEXT NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      updated_at BIGINT NOT NULL,
      error      TEXT
    )
  `)
}

async function sendNews(getSock, slot) {
  const sock = getSock()
  const ownJid = sock?.user?.id ? jidNormalizedUser(sock.user.id) : null
  if (!sock || !ownJid) return

  const inserted = await pool.query(
    `INSERT INTO asadmd_news_runs (slot_key, slot_at, status, attempts, updated_at)
     VALUES ($1, $2, 'sending', 1, $3)
     ON CONFLICT (slot_key) DO NOTHING RETURNING slot_key`,
    [slot.key, slot.slotAt, Date.now()]
  )

  if (!inserted.rowCount) {
    const retried = await pool.query(
      `UPDATE asadmd_news_runs
       SET status = 'sending', attempts = attempts + 1, updated_at = $2
       WHERE slot_key = $1 AND attempts < 3
         AND ((status = 'failed' AND updated_at <= $3)
           OR (status = 'sending' AND updated_at <= $4))
       RETURNING attempts`,
      [slot.key, Date.now(), Date.now() - RETRY_AFTER_MS, Date.now() - STALE_SEND_MS]
    )
    if (!retried.rowCount) return
  }

  const key = slot.key
  if (inFlight.has(key)) return
  inFlight.add(key)
  try {
    const result = await generateWithGemini(buildNewsPrompt())
    const parts = formatBriefing(result, slot.slotAt)
    for (const part of parts) await sock.sendMessage(ownJid, { text: part })
    await pool.query(
      `UPDATE asadmd_news_runs SET status = 'sent', updated_at = $2, error = NULL WHERE slot_key = $1`,
      [key, Date.now()]
    )
    console.log(`[news] sent ${key} to the bot's own WhatsApp chat`)
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500)
    await pool.query(
      `UPDATE asadmd_news_runs SET status = 'failed', updated_at = $2, error = $3 WHERE slot_key = $1`,
      [key, Date.now(), message]
    )
    console.log(`[news] ${key} failed; will retry: ${message}`)
    try {
      await sock.sendMessage(ownJid, { text: `⚠️ The ${key.slice(-2) === '08' ? '8 AM' : '10 PM'} news briefing could not be generated. The bot will retry shortly.` })
    } catch (notifyError) {
      console.log(`[news] could not send failure notice: ${notifyError?.message || notifyError}`)
    }
  } finally {
    inFlight.delete(key)
  }
}

export function startDailyNews(getSock) {
  if (!(process.env.GEMINI_API || '').trim()) {
    console.log('[news] disabled: GEMINI_API is not configured')
    return
  }

  let started = false
  const tick = async () => {
    try {
      if (!started) {
        await ensureSchema()
        started = true
      }
      const slot = getDueNewsSlot()
      if (slot && getSock()?.user?.id) await sendNews(getSock, slot)
    } catch (error) {
      console.log(`[news] scheduler error: ${error?.message || error}`)
    }
  }

  tick()
  setInterval(tick, 30_000)
  console.log('[news] daily Pakistan & world news enabled for 8 AM and 10 PM PKT')
}
