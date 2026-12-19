import { jidNormalizedUser } from '@whiskeysockets/baileys'
import { pool } from './store.js'

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta'
const FALLBACK_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash']
const MODEL_CACHE_MS = 6 * 60 * 60 * 1000
const MAX_WAIT_MS = 10 * 60 * 1000
const MAX_ATTEMPTS = 12
const LONG_COOLDOWN_MS = 12 * 60 * 60 * 1000
// A briefing is only sent around its scheduled time (default: up to 10 minutes late), never as a
// catch-up when the bot connects hours later.
const MAX_LATE_MS = (Number(process.env.ASADMD_NEWS_LATE_MIN) > 0 ? Number(process.env.ASADMD_NEWS_LATE_MIN) : 10) * 60 * 1000
const RETRY_AFTER_MS = 5 * 60 * 1000
const STALE_SEND_MS = 30 * 60 * 1000
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_SLOTS = [8 * 60, 22 * 60] // minutes after midnight, PKT
let slots = [...DEFAULT_SLOTS]
let slotsSince = 0 // slots at or before this moment are ignored (set when the times are changed)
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

export function getDueNewsSlot(nowMs = Date.now(), slotList = slots, sinceMs = slotsSince) {
  const now = pktParts(nowMs)
  const todayStart = Date.UTC(now.year, now.month - 1, now.day) - PKT_OFFSET_MS
  const candidates = []

  for (const dayOffset of [-1, 0]) {
    const dayStart = todayStart + dayOffset * DAY_MS
    const date = new Date(dayStart + PKT_OFFSET_MS)
    const dateKey = [
      date.getUTCFullYear(),
      String(date.getUTCMonth() + 1).padStart(2, '0'),
      String(date.getUTCDate()).padStart(2, '0'),
    ].join('-')

    for (const minutes of slotList) {
      const slotAt = dayStart + minutes * 60 * 1000
      if (slotAt > sinceMs && slotAt <= nowMs && nowMs - slotAt <= MAX_LATE_MS) {
        const hh = String(Math.floor(minutes / 60)).padStart(2, '0')
        const mm = minutes % 60 ? String(minutes % 60).padStart(2, '0') : ''
        candidates.push({ key: `${dateKey}-${hh}${mm}`, slotAt })
      }
    }
  }

  return candidates.sort((a, b) => b.slotAt - a.slotAt)[0] || null
}

// "8:30 AM" style label for a minutes-after-midnight value
export function formatSlot(minutes) {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${h % 12 === 0 ? 12 : h % 12}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`
}

// "7am 1:30pm 21" / "8, 22" / "off" / "default"  ->  { slots: [minutes] } | { error }
export function parseNewsTimes(input) {
  const raw = String(input || '').trim().toLowerCase()
  if (/^(off|stop|disable|disabled|none)$/.test(raw)) return { slots: [] }
  if (/^(default|reset)$/.test(raw)) return { slots: [...DEFAULT_SLOTS] }
  const cleaned = raw.replace(/(\d)\s+(am|pm)\b/g, '$1$2').replace(/\band\b|&/g, ' ')
  const tokens = cleaned.split(/[\s,]+/).filter(Boolean)
  if (!tokens.length) return { error: 'Give at least one time, like 8am or 10pm.' }
  const out = new Set()
  for (const t of tokens) {
    const m = t.match(/^(\d{1,2})(?::(\d{2}))?(am|pm|a|p)?$/)
    if (!m) return { error: `I could not read "${t}" as a time.` }
    let h = Number(m[1])
    const min = m[2] ? Number(m[2]) : 0
    if (min > 59) return { error: `"${t}": minutes must be 0-59.` }
    if (m[3]) {
      if (h < 1 || h > 12) return { error: `"${t}": with am/pm the hour must be 1-12.` }
      h = (h % 12) + (m[3][0] === 'p' ? 12 : 0)
    } else if (h > 23) {
      return { error: `"${t}": hour must be 0-23.` }
    }
    out.add(h * 60 + min)
  }
  if (out.size > 6) return { error: 'At most 6 times per day.' }
  return { slots: [...out].sort((a, b) => a - b) }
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

async function generateWithGeminiLegacy(prompt) {
  const apiKey = (process.env.GEMINI_API || '').trim()
  if (!apiKey) throw new Error('GEMINI_API is not configured')

  // GEMINI_NEWS_MODEL (comma separated) is tried first, e.g. GEMINI_NEWS_MODEL=gemini-2.5-flash
  const pinned = (process.env.GEMINI_NEWS_MODEL || '').split(',').map((x) => x.trim()).filter(Boolean)
  let models = [...new Set([...pinned, ...(await discoverModels(apiKey)), ...FALLBACK_MODELS])]
  let attempts = 0
  let waitedMs = 0
  let lastError = 'no response'
  const allErrors = new Map()

  while (attempts < MAX_ATTEMPTS) {
    const now = Date.now()
    const ready = models.find((model) => (modelState.get(model)?.cooldownUntil || 0) <= now)

    if (!ready) {
      // every model is cooling down: wait if it is short, otherwise give up with the real reasons
      const waitMs = Math.max(1000, Math.min(...models.map((model) => (modelState.get(model)?.cooldownUntil || now) - now)))
      if (waitedMs + waitMs > MAX_WAIT_MS) {
        const why = models
          .map((model) => `${model}: ${modelState.get(model)?.error || 'cooling down'}`)
          .slice(0, 4)
          .join(' | ')
        throw new Error(`no Gemini model could answer (${why})`)
      }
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
          generationConfig: { temperature: 0.3, maxOutputTokens: 8192 },
        }),
        signal: AbortSignal.timeout(120_000),
      })
      if (!res.ok) {
        const body = await res.text()
        const message = (() => {
          try { return JSON.parse(body)?.error?.message || body } catch { return body }
        })()
        lastError = `${ready} HTTP ${res.status}: ${String(message).slice(0, 200)}`
        allErrors.set(ready, `HTTP ${res.status} ${String(message).replace(/For more information.*$/s, '').slice(0, 90)}`)

        if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key/i.test(body))) {
          throw new Error(`Gemini API key rejected: ${lastError}`)
        }
        const unsupported = res.status === 404 || (res.status === 400 && /not found|not supported|unsupported|deprecated|no longer|invalid model/i.test(body))
        if (unsupported) {
          modelState.set(ready, { cooldownUntil: Date.now() + LONG_COOLDOWN_MS, error: lastError })
        } else if (res.status === 429) {
          const perDay = /PerDay|per day|daily quota|limit: 0/i.test(body)
          const delay = perDay ? 6 * 60 * 60 * 1000 : parseRetryDelayFromErrorBody(body)
          modelState.set(ready, { cooldownUntil: Date.now() + delay, error: lastError })
        } else {
          modelState.set(ready, { cooldownUntil: Date.now() + (res.status >= 500 ? 180_000 : 60_000), error: lastError })
        }
        continue
      }

      const data = await res.json()
      const candidate = data.candidates?.[0]
      const text = candidate?.content?.parts?.map((part) => part.text || '').join('').trim()
      if (!text) {
        const why = candidate?.finishReason || data.promptFeedback?.blockReason || 'empty'
        lastError = `${ready} returned no text (${why})`
        modelState.set(ready, { cooldownUntil: Date.now() + 90_000, error: lastError })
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
      modelState.set(ready, { cooldownUntil: Date.now() + 90_000, error: lastError })
    }
  }
  const summary = [...allErrors].slice(0, 6).map(([m, e]) => `${m}: ${e}`).join(' | ')
  throw new Error(`Gemini retries exhausted, ${allErrors.size} models tried (${summary || lastError})`)
}


// ─── news source: free RSS feeds (+ optional free AI summary) ─────────
// No Gemini needed. Headlines come from RSS feeds; if a free AI key exists
// (POLLINATIONS_API_KEY / GROQ_API_KEY / CEREBRAS_API_KEY, or Pollinations with no key)
// it only rewrites those headlines into a tidy briefing. If the AI fails, plain headlines are sent.
const FEEDS = {
  Pakistan: [
    ['Dawn', 'https://www.dawn.com/feeds/home'],
    ['Express Tribune', 'https://tribune.com.pk/feed/home'],
    ['Google News', 'https://news.google.com/rss/search?q=Pakistan+when:1d&hl=en-PK&gl=PK&ceid=PK:en'],
    ['Geo', 'https://www.geo.tv/rss/1/1'],
  ],
  World: [
    ['BBC', 'https://feeds.bbci.co.uk/news/world/rss.xml'],
    ['Al Jazeera', 'https://www.aljazeera.com/xml/rss/all.xml'],
    ['Google News', 'https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-PK&gl=PK&ceid=PK:en'],
  ],
}

const decodeXml = (t) => String(t || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&')
  .replace(/<[^>]+>/g, ' ')
  .replace(/\s+/g, ' ').trim()

function parseRss(xml, source) {
  const items = []
  for (const block of String(xml).match(/<item[\s>][\s\S]*?<\/item>/g) || []) {
    const tag = (name) => (block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`)) || [])[1]
    const title = decodeXml(tag('title')).replace(/\s+-\s+[^-]{2,40}$/, '')
    if (!title) continue
    const time = Date.parse(decodeXml(tag('pubDate'))) || 0
    let summary = decodeXml(tag('description'))
    if (summary.toLowerCase().startsWith(title.toLowerCase().slice(0, 30))) summary = ''
    items.push({ title, summary: summary.slice(0, 220), time, source })
  }
  return items
}

async function fetchFeed([source, url]) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AsadMD-news/1.0)', Accept: 'application/rss+xml, application/xml, text/xml, */*' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`${source} HTTP ${res.status}`)
  return parseRss(await res.text(), source)
}

async function collectNews() {
  const sections = {}
  const notes = []
  for (const [section, feeds] of Object.entries(FEEDS)) {
    const results = await Promise.allSettled(feeds.map(fetchFeed))
    const all = []
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') all.push(r.value.slice(0, 15))
      else notes.push(`${feeds[i][0]}: ${r.reason?.message || r.reason}`)
    })
    // round-robin across sources so one outlet does not dominate; newest first inside each
    const picked = []
    const seen = new Set()
    const cutoff = Date.now() - 48 * 3600_000
    for (let i = 0; i < 15 && picked.length < 7; i++) {
      for (const list of all) {
        const it = list[i]
        if (!it || (it.time && it.time < cutoff)) continue
        const k = it.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').slice(0, 40)
        if (seen.has(k)) continue
        seen.add(k)
        picked.push(it)
        if (picked.length >= 7) break
      }
    }
    sections[section] = picked
  }
  if (!sections.Pakistan.length && !sections.World.length) {
    throw new Error(`no news feed could be read (${notes.slice(0, 4).join(' | ') || 'empty'})`)
  }
  return sections
}

function plainBriefing(sections) {
  const lines = []
  for (const [section, items] of Object.entries(sections)) {
    if (!items.length) continue
    lines.push(`*${section === 'Pakistan' ? '🇵🇰 Pakistan' : '🌍 World'}*`)
    for (const it of items) {
      lines.push(`• *${it.title}*${it.summary ? `\n  ${it.summary.slice(0, 160)}` : ''} _(${it.source})_`)
    }
    lines.push('')
  }
  return lines.join('\n').trim()
}

async function aiSummarise(sections) {
  const material = Object.entries(sections).map(([sec, items]) =>
    `${sec.toUpperCase()}:\n` + items.map((it, i) => `${i + 1}. ${it.title}${it.summary ? ` — ${it.summary}` : ''} [${it.source}]`).join('\n')
  ).join('\n\n')
  const prompt = [
    'Write a concise news briefing for a reader in Pakistan using ONLY the headlines below. Do not add facts that are not in them.',
    'Two sections: "🇵🇰 Pakistan" and "🌍 World". For each item: a short bold headline (WhatsApp *bold*) and one short sentence. Skip duplicates. Plain text, no links, under 2500 characters.',
    '', material,
  ].join('\n')

  const providers = []
  const polKey = (process.env.POLLINATIONS_API_KEY || '').trim()
  if (process.env.GROQ_API_KEY) providers.push(['groq', 'https://api.groq.com/openai/v1/chat/completions', process.env.GROQ_API_KEY.trim(), 'llama-3.3-70b-versatile'])
  if (process.env.CEREBRAS_API_KEY) providers.push(['cerebras', 'https://api.cerebras.ai/v1/chat/completions', process.env.CEREBRAS_API_KEY.trim(), 'llama-3.3-70b'])
  providers.push(['pollinations', 'https://text.pollinations.ai/openai', polKey, 'openai'])
  for (const [name, url, key, model] of providers) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }),
        signal: AbortSignal.timeout(45_000),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = (await res.json())?.choices?.[0]?.message?.content?.trim()
      if (text && text.length > 300) return text
      throw new Error('empty answer')
    } catch (error) {
      console.log(`[news] AI summary via ${name} failed: ${error?.message || error}`)
    }
  }
  return null
}

// drop-in replacement for the old Gemini call: returns { text, sources }
async function generateWithGemini() {
  const sections = await collectNews()
  const text = (await aiSummarise(sections)) || plainBriefing(sections)
  return { text, sources: [] }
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

async function getSetting(key) {
  const r = await pool.query('SELECT value FROM asadmd_settings WHERE key = $1', [key])
  return r.rows[0]?.value ?? null
}

// works whether asadmd_settings has the NOT NULL updated_at column or not
async function putSetting(key, value) {
  try {
    await pool.query(
      `INSERT INTO asadmd_settings (key, value, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [key, String(value), Date.now()]
    )
  } catch {
    await pool.query(
      `INSERT INTO asadmd_settings (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [key, String(value)]
    )
  }
}

async function loadNewsSettings() {
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS asadmd_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const times = await getSetting('news_times')
    if (times !== null) {
      slots = times === '' ? [] : times.split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < 1440)
    }
    slotsSince = Number(await getSetting('news_since')) || 0
  } catch (error) {
    console.log(`[news] could not load saved times (using defaults): ${error?.message || error}`)
  }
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

  let attempt = 1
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
    attempt = Number(retried.rows[0].attempts) || 2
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
    console.log(`[news] ${key} failed (attempt ${attempt}/3)${attempt < 3 ? '; will retry' : ''}: ${message}`)
    // one notice only, after the last attempt, with the real reason
    if (attempt >= 3) {
      try {
        await sock.sendMessage(ownJid, {
          text: `⚠️ The ${formatSlot(Math.round(((slot.slotAt + PKT_OFFSET_MS) % DAY_MS) / 60000))} news briefing could not be generated.\nReason: ${message.slice(0, 350)}`,
        })
      } catch (notifyError) {
        console.log(`[news] could not send failure notice: ${notifyError?.message || notifyError}`)
      }
    }
  } finally {
    inFlight.delete(key)
  }
}

async function waitForSock(getSock) {
  for (let i = 0; i < 60 && !getSock()?.user?.id; i++) await new Promise((r) => setTimeout(r, 3000))
  return getSock()?.user?.id ? getSock() : null
}

let manualBusy = false

// Builds one briefing now and sends it to `jid` (or the exact error).
async function sendBriefingNow(sock, jid, quoted) {
  if (manualBusy) {
    await sock.sendMessage(jid, { text: '⏳ A briefing is already being prepared. Please wait a moment.' }, quoted ? { quoted } : {})
    return
  }
  manualBusy = true
  try {
    await sock.sendMessage(jid, { text: '📰 Preparing the news… this can take up to a minute.' }, quoted ? { quoted } : {})
    const result = await generateWithGemini(buildNewsPrompt())
    for (const part of formatBriefing(result, Date.now())) await sock.sendMessage(jid, { text: part })
    console.log('[news] manual briefing sent')
  } catch (error) {
    const message = String(error?.message || error).slice(0, 500)
    console.log(`[news] manual briefing failed: ${message}`)
    await sock.sendMessage(jid, { text: `⚠️ The news could not be generated.\nReason: ${message}` }).catch(() => {})
  } finally {
    manualBusy = false
  }
}

// ─── commands (main number, own chat) ─────────────────────────────────
export async function cmdNewsNow(sock, m) {
  await sendBriefingNow(sock, m.key.remoteJid, m)
}

const describeSlots = () => (slots.length ? slots.map(formatSlot).join(', ') : 'OFF')

export async function cmdNewsTime(sock, m, args) {
  const jid = m.key.remoteJid
  const reply = (text) => sock.sendMessage(jid, { text }, { quoted: m })
  if (!args.length) {
    return reply(
      `📰 *News times (Pakistan time):* ${describeSlots()}\n\n` +
        'Change: *+NewsTime 7am 1pm 9pm*  (up to 6 times)\n' +
        'Turn off: *+NewsTime off*  ·  Back to normal: *+NewsTime default*\n' +
        'Send one right now: *+NewsNow*'
    )
  }
  const parsed = parseNewsTimes(args.join(' '))
  if (parsed.error) return reply(`⚠️ ${parsed.error}\nExample: *+NewsTime 8am 10pm*`)
  slots = parsed.slots
  slotsSince = Date.now() // times that already passed today are not sent late
  try {
    await putSetting('news_times', slots.join(','))
    await putSetting('news_since', String(slotsSince))
  } catch (error) {
    console.log(`[news] could not save times: ${error?.message || error}`)
    return reply(`✅ News times are now: ${describeSlots()}\n⚠️ I could not save them to the database, so they last until the next restart.`)
  }
  console.log(`[news] times set: ${describeSlots()}`)
  return reply(
    slots.length
      ? `✅ The news will now come at: *${describeSlots()}* (Pakistan time).`
      : '✅ Daily news is turned off. Turn it on again with *+NewsTime default*.'
  )
}

// The first start after this update sends one briefing right away, so you can see it works.
// ASADMD_NEWS_TEST=1 does the same on every start (for testing).
async function bootBriefing(getSock) {
  try {
    const done = await getSetting('news_boot_v1')
    if (done && process.env.ASADMD_NEWS_TEST !== '1') return
    await putSetting('news_boot_v1', '1')
    const sock = await waitForSock(getSock)
    if (!sock) return
    await sendBriefingNow(sock, jidNormalizedUser(sock.user.id))
  } catch (error) {
    console.log(`[news] boot briefing error: ${error?.message || error}`)
  }
}

export function startDailyNews(getSock) {
  let started = false
  const tick = async () => {
    try {
      if (!started) {
        await loadNewsSettings()
        await ensureSchema()
        started = true
        // (no briefing on start: only at the scheduled times, or with +NewsNow)
      }
      const slot = getDueNewsSlot()
      if (slot && getSock()?.user?.id) await sendNews(getSock, slot)
    } catch (error) {
      console.log(`[news] scheduler error: ${error?.message || error}`)
    }
  }

  tick()
  setInterval(tick, 30_000)
  console.log('[news] daily Pakistan & world news enabled (change times with +NewsTime)')
}
