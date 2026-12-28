// src/chatgpt.js — +ChatGPT
//
//   +ChatGPT <question>                        answer a question
//   +ChatGPT generate image of <description>   make a picture (also: make / create / draw,
//                                              image / picture / pic / photo / dp / art)
//   +ChatGPT summary [N | Nh]                  what is going on in this group / inbox
//   reply to a message with +ChatGPT [question]  answers about that message (text or photo)
//   send / reply to a photo with +ChatGPT [question]  reads the photo (OCR + understanding)
//
// AI: Gemini first when GEMINI_API (or GEMINI_API_KEY) is set (GEMINI_MODEL, default gemini-2.5-flash), otherwise / on any failure
// the models served by Pollinations (same API keys as the Flask app).

import pino from 'pino'
import { downloadMediaMessage, normalizeMessageContent } from '@whiskeysockets/baileys'
import { applyPrefix } from './settings.js'
import { getRecent } from './recent.js'
import { wantsWeb, webContext, pktNow } from './web.js'

const logger = pino({ level: 'silent' })
const CHAT_URL = 'https://gen.pollinations.ai/v1/chat/completions'
const SYSTEM_PROMPT =
  'You are ChatGPT answering inside WhatsApp. Be clear and reasonably concise. ' +
  'Use plain text with WhatsApp formatting only (*bold*, _italic_), no markdown tables or headings. ' +
  'If an image contains text, read it carefully (OCR) and quote the important text exactly before answering. ' +
  'Reply in the language the user wrote in (Roman Urdu stays Roman Urdu).'

const userPart = (j) => String(j || '').split('@')[0].split(':')[0]

// Same key loading as app.py: POLLINATIONS_API_KEY first, then any POLLINATION* var.
function loadKeys() {
  const keys = []
  const primary = (process.env.POLLINATIONS_API_KEY || '').trim()
  if (primary) keys.push(primary)
  for (const [name, val] of Object.entries(process.env)) {
    if (name.startsWith('POLLINATION') && name !== 'POLLINATIONS_API_KEY') {
      const v = String(val || '').trim()
      if (v && !keys.includes(v)) keys.push(v)
    }
  }
  return keys
}

// ─── text / vision model ───────────────────────────────────────────────
// Gemini (Google) is tried first when GEMINI_API (or GEMINI_API_KEY) is set. Text-only conversations only: anything with an
// image (or any Gemini error / rate limit) falls through to Pollinations below.
async function callGemini(messages, timeout) {
  const key = (process.env.GEMINI_API || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim()
  if (!key) return null
  if (messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type && p.type !== 'text'))) return null
  const textOf = (c) => (Array.isArray(c) ? c.map((p) => p?.text || '').join('\n') : String(c ?? ''))
  const system = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n\n')
  const contents = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: textOf(m.content) }] }))
  if (!contents.length) return null
  const model = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim()
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}), contents }),
      signal: AbortSignal.timeout(Math.min(timeout, 60_000)),
    })
    if (!res.ok) return null
    const data = await res.json()
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim()
    return text || null
  } catch {
    return null
  }
}

export async function callModel(messages, { timeout = 90_000, model: modelOverride } = {}) {
  if (!modelOverride) {
    const g = await callGemini(messages, timeout)
    if (g) return g
  }
  const model = modelOverride || process.env.ASADMD_CHATGPT_MODEL || 'openai'
  const attempts = [...loadKeys(), null] // null = try without a key as a last resort
  let lastErr = 'no response'

  for (const key of attempts) {
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (key) headers.Authorization = `Bearer ${key}`
      const res = await fetch(CHAT_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model, messages, stream: false }),
        signal: AbortSignal.timeout(timeout),
      })
      if (res.ok) {
        const data = await res.json()
        const text = data?.choices?.[0]?.message?.content
        if (text && String(text).trim()) return String(text).trim()
        lastErr = 'empty answer'
        continue
      }
      lastErr = `HTTP ${res.status}`
      if ([401, 402, 403, 429].includes(res.status) || res.status >= 500) continue
      break
    } catch (e) {
      lastErr = e?.name === 'TimeoutError' ? 'timed out' : String(e?.message || e)
    }
  }
  throw new Error(lastErr)
}

export async function askChatGPT(query) {
  return callModel([
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: query },
  ])
}

// ─── image generation ──────────────────────────────────────────────────
const IMG_RE =
  /^(?:please\s+)?(?:generate|make|create|draw|design)\s+(?:me\s+)?(?:an?\s+|the\s+)?(image|picture|pic|photo|dp|art|artwork)s?\s*(?:of|for|about|showing|with)?\s*[:,-]?\s*([\s\S]*)$/i

async function generateImage(description, kind) {
  let prompt = description.slice(0, 600)
  if (kind === 'dp') prompt = `profile picture (square avatar), ${prompt}`
  const enc = encodeURIComponent(prompt)
  const model = process.env.ASADMD_IMAGE_MODEL || 'flux'
  const qs = `?model=${encodeURIComponent(model)}&width=1024&height=1024&nologo=true&enhance=true&seed=${Math.floor(Math.random() * 1e9)}`
  const urls = [`https://gen.pollinations.ai/image/${enc}${qs}`, `https://image.pollinations.ai/prompt/${enc}${qs}`]
  const deadline = Date.now() + 170_000
  let lastErr = 'no response'

  for (const url of urls) {
    for (const key of [...loadKeys(), null]) {
      if (Date.now() > deadline) throw new Error('timed out')
      try {
        const headers = { Accept: 'image/*' }
        if (key) headers.Authorization = `Bearer ${key}`
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(90_000) })
        const type = res.headers.get('content-type') || ''
        if (res.ok && type.startsWith('image/')) {
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.length > 2000) return { buf, mimetype: type.split(';')[0] }
          lastErr = 'image too small'
          continue
        }
        lastErr = `HTTP ${res.status}`
      } catch (e) {
        lastErr = e?.name === 'TimeoutError' ? 'timed out' : String(e?.message || e)
      }
    }
  }
  throw new Error(lastErr)
}

// ─── reading the message / its reply target ────────────────────────────
function textOf(inner) {
  return (
    inner?.conversation ||
    inner?.extendedTextMessage?.text ||
    inner?.imageMessage?.caption ||
    inner?.videoMessage?.caption ||
    inner?.documentMessage?.caption ||
    ''
  )
}

function contextOf(inner) {
  if (!inner || typeof inner !== 'object') return null
  for (const v of Object.values(inner)) if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo
  return null
}

async function fetchImage(sock, msg) {
  const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
  if (!buf?.length) throw new Error('empty image')
  if (buf.length > 6 * 1024 * 1024) throw new Error('image is too large (max 6 MB)')
  return buf
}

// ─── +ChatGPT summary ──────────────────────────────────────────────────
const SUMMARY_RE =
  /^(?:summary|summari[sz]e|summari[sz]ation|sum\s*up|recap|tl;?dr|what(?:'s|\s+is|\s+are)?\s+(?:going\s+on|happening|happened)(?:\s+here)?)\b\s*(?:of\s+(?:this\s+)?(?:chat|group|inbox))?\s*([\s\S]*)$/i

const pktTime = (ts) =>
  new Date(ts).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })

async function summarise(sock, m, extra, ctx) {
  const jid = m.key.remoteJid
  const owner = ctx.owner || 'main'
  const keys = new Set([userPart(jid), userPart(m.key.remoteJidAlt)].filter(Boolean))

  // how much: "50" = last 50 messages, "6h" / "2 days" = that time window
  let limitCount = 150
  let sinceMs = 0
  const hm = extra.match(/(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|d|day|days)\b/i)
  const nm = extra.match(/\b(\d{1,4})\b/)
  if (hm) sinceMs = Date.now() - Number(hm[1]) * (/^d/i.test(hm[2]) ? 86_400_000 : 3_600_000)
  else if (nm) limitCount = Math.min(Math.max(Number(nm[1]), 5), 400)

  // messages the bot saw since it started (both directions) + saved ones from the database
  const merged = new Map()
  for (const e of getRecent(owner, keys)) merged.set(e.id || `${e.ts}:${e.text}`, e)
  try {
    const saved = ctx.savedRows ? await ctx.savedRows() : []
    for (const r of saved) {
      const here =
        keys.has(userPart(r.chat_jid)) ||
        ((!r.chat_kind || r.chat_kind === 'private') && (keys.has(userPart(r.sender_jid)) || (r.sender_pn && keys.has(r.sender_pn))))
      if (!here) continue
      const text = r.type === 'voice' ? '[voice note]' : String(r.content || '')
      if (!text) continue
      const id = r.id || `${r.timestamp}:${text}`
      if (!merged.has(id)) {
        merged.set(id, { id, ts: Number(r.timestamp), from: r.sender_name || userPart(r.sender_jid), text: text.replace(/\s+/g, ' ').slice(0, 400) + (r.deleted ? ' (deleted)' : '') })
      }
    }
  } catch (e) {
    console.log(`[cmd] +ChatGPT summary: could not read saved messages: ${e?.message || e}`)
  }

  let list = [...merged.values()].sort((a, b) => a.ts - b.ts)
  if (sinceMs) list = list.filter((e) => e.ts >= sinceMs)
  else list = list.slice(-limitCount)

  if (!list.length) {
    return {
      error:
        '🤖 I have no messages from this chat to summarise yet. I only remember messages that arrived after the bot last started, plus saved ones' +
        (/@g\.us$|^120363/.test(jid) ? ' (turn on +SaveAllGroupChats to keep every group message).' : '.') +
        ' Try again after a few messages.',
    }
  }

  // newest messages matter most: keep the tail if it is too long
  let lines = list.map((e) => `[${pktTime(e.ts)}] ${e.from}: ${e.text}`)
  let transcript = lines.join('\n')
  while (transcript.length > 14000 && lines.length > 10) {
    lines = lines.slice(Math.ceil(lines.length * 0.1))
    transcript = lines.join('\n')
  }

  let label = 'private chat'
  if (/@g\.us$|^120363/.test(jid)) {
    label = 'group chat'
    try {
      const subject = (await sock.groupMetadata(jid))?.subject
      if (subject) label = `group chat "${subject}"`
    } catch { /* name unavailable */ }
  }

  const prompt = [
    `Summarise this WhatsApp ${label} for the reader. Messages are oldest to newest ("Me" is the reader).`,
    'Give: 1) a 2-3 line overview of what is going on now, 2) the main topics (short bullets), 3) decisions made or plans, 4) questions or tasks still waiting for an answer — and who they are waiting on, 5) the mood/tone in one line if it matters.',
    'Be brief and accurate; do not invent anything that is not in the messages. Write in the chat\'s main language (Roman Urdu stays Roman Urdu), plain WhatsApp formatting (*bold*, bullets with •).',
    '',
    transcript,
  ].join('\n')

  const answer = await callModel(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    { timeout: 120_000 }
  )
  return { text: `📝 *Summary* (${list.length} messages)\n\n${answer}` }
}

// ─── sending ───────────────────────────────────────────────────────────
function chunk(text, size = 3800) {
  const out = []
  let rest = text
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size)
    if (cut < size * 0.5) cut = rest.lastIndexOf(' ', size)
    if (cut < size * 0.5) cut = size
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  if (rest) out.push(rest)
  return out
}

// ─── the command ───────────────────────────────────────────────────────
// ctx: { owner: 'main' | <linked phone>, savedRows?: async () => rows from the database }
export async function cmdChatGPT(sock, m, text, ctx = {}) {
  const jid = m.key.remoteJid
  const say = async (t, first = true) => {
    for (const [i, part] of chunk(t).entries()) {
      await sock.sendMessage(jid, { text: part }, i === 0 && first ? { quoted: m } : {})
    }
  }

  const query = String(text).replace(/^\s*\+chatgpt\b/i, '').trim()
  const inner = normalizeMessageContent(m.message)
  const ci = contextOf(inner)
  const quoted = ci?.quotedMessage ? normalizeMessageContent(ci.quotedMessage) : null
  const quotedText = String(textOf(quoted) || '').trim()
  const ownHasImage = !!inner?.imageMessage
  const quotedHasImage = !!quoted?.imageMessage

  if (!query && !ownHasImage && !quotedHasImage && !quotedText) {
    await say(applyPrefix('⚠️ Write your question after the command, or reply to a message / photo with it. Send *+ChatGPT help* for instructions.'))
    return
  }

  try {
    // 1) draw a picture
    const img = query.match(IMG_RE)
    if (img) {
      const kind = img[1].toLowerCase()
      let description = img[2].trim()
      if ((!description || /^(this|it|that)$/i.test(description)) && quotedText) description = quotedText
      if (!description) {
        await say(applyPrefix('⚠️ Tell me what to draw, e.g. *+ChatGPT generate image of a lion in the snow*.'))
        return
      }
      const { buf } = await generateImage(description, kind)
      await sock.sendMessage(jid, { image: buf, caption: `🎨 ${description.slice(0, 200)}` }, { quoted: m })
      console.log(`[cmd] +ChatGPT generated a ${kind} (${buf.length} bytes)`)
      return
    }

    // 2) summary of the chat (not when a photo / reply is the subject)
    const sm = !ownHasImage && !quotedHasImage && !quotedText ? query.match(SUMMARY_RE) : null
    if (sm) {
      const r = await summarise(sock, m, sm[1] || '', ctx)
      await say(r.error || r.text)
      console.log('[cmd] +ChatGPT summary sent')
      return
    }

    // 3) normal question — optionally about a quoted message and/or a photo
    const content = []
    const images = []
    if (ownHasImage) images.push(await fetchImage(sock, m))
    if (quotedHasImage) {
      const qm = {
        key: { remoteJid: jid, id: ci.stanzaId, fromMe: false, participant: ci.participant },
        message: ci.quotedMessage,
      }
      images.push(await fetchImage(sock, qm))
    }

    let userText = ''
    if (quotedText) {
      const who = ci?.participant ? userPart(ci.participant) : 'someone'
      userText += `The user is replying to this earlier message (from ${who}):\n"""\n${quotedText.slice(0, 4000)}\n"""\n\n`
    }
    if (query) userText += `User request: ${query}`
    else if (images.length) userText += 'User request: Read all text in the image (OCR), then briefly describe it. Answer any question it contains.'
    else userText += 'User request: Reply to / explain the message above. If it is a question, answer it; if it is in another language, translate it and explain.'
    if (quoted && !quotedText && !quotedHasImage && !query) {
      await say('🤖 I can read text messages and photos. Voice notes, videos and stickers are not supported yet.')
      return
    }

    content.push({ type: 'text', text: userText })
    for (const b of images) {
      content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b.toString('base64')}` } })
    }

    // live internet: look the question up first, so the answer is current (not older than the model)
    let web = null
    const forceWeb = /^web\s+/i.test(query)
    if (!images.length && query && (forceWeb || wantsWeb(query))) {
      const q = query.replace(/^web\s+/i, '')
      web = await Promise.race([
        webContext(q),
        new Promise((_, rej) => setTimeout(() => rej(new Error('search timed out')), 20_000)),
      ]).catch((e) => { console.log(`[cmd] +ChatGPT web search failed: ${e?.message || e}`); return null })
      if (web) userText = `${web.text}\n\n${userText.replace(/^User request: web\s+/i, 'User request: ')}`
    }
    const system = SYSTEM_PROMPT +
      ` Today is ${pktNow()}.` +
      (web ? ' You were given WEB RESULTS fetched live just now: they are newer than your training, so trust them over memory for anything recent. Answer from them, say which source (site name) a key fact came from, and if they do not contain the answer, say so honestly instead of guessing.' : '')

    const answer = await callModel([
      { role: 'system', content: system },
      { role: 'user', content: images.length ? content : userText },
    ], { timeout: 120_000 })
    const hosts = web ? [...new Set(web.sources.map((x) => { try { return new URL(x.url).hostname.replace(/^www\./, '') } catch { return '' } }).filter(Boolean))].slice(0, 3) : []
    await say(`🤖 ${answer}` + (hosts.length ? `\n\n🔎 _${hosts.join(' • ')}_` : ''))
    console.log(`[cmd] +ChatGPT answered (${answer.length} chars${images.length ? `, ${images.length} image(s)` : ''})`)
  } catch (e) {
    console.log(`[cmd] +ChatGPT failed: ${e?.message || e}`)
    await sock.sendMessage(jid, { text: `⚠️ ChatGPT could not do that right now (${e?.message || e}).` }, { quoted: m })
  }
}
