// src/autoreply.js — +Autoreply
//
//   +Autoreply ib on | off        auto reply in private chats (inboxes)
//   +Autoreply gc on | off        auto reply in group chats (only when addressed to me)
//   +Autoreply gc on all          …in groups, to every message
//   +Autoreply here off | on      leave this one chat out / put it back
//   +Autoreply status
// (words can be in any order: "+Autoreply on gc", "+Autoreply off ib")
//
// The reply is written by the ChatGPT model, imitating MY typing style (learnt from my own
// messages) and using the recent messages of that chat as context. It never answers like an
// assistant, and stays silent (SKIP) when a reply would need a real decision from me.
//
// Works for the main number (owner "main") and for every linked device (owner = phone).

import { normalizeMessageContent } from '@whiskeysockets/baileys'
import { pool } from './store.js'
import { callModel } from './chatgpt.js'
import { getRecent } from './recent.js'

const userPart = (j) => String(j || '').split('@')[0].split(':')[0]
const isGroupJid = (jid) => /@g\.us$/.test(jid) || /^120363/.test(jid)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ─── tiny key/value storage (asadmd_settings) ──────────────────────────
let tableReady = false
async function ensureTable() {
  if (tableReady) return
  await pool.query('CREATE TABLE IF NOT EXISTS asadmd_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  tableReady = true
}
async function kvGet(key) {
  await ensureTable()
  const r = await pool.query('SELECT value FROM asadmd_settings WHERE key = $1', [key])
  return r.rows[0]?.value ?? null
}
async function kvSet(key, value) {
  await ensureTable()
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

// ─── settings per owner ────────────────────────────────────────────────
// { ib: boolean, gc: 'off' | 'directed' | 'all', excluded: [chat user-parts] }
const cfgCache = new Map()
const cfgPromises = new Map()
async function getCfg(owner) {
  if (cfgCache.has(owner)) return cfgCache.get(owner)
  if (!cfgPromises.has(owner)) {
    cfgPromises.set(
      owner,
      (async () => {
        let cfg = { ib: false, gc: 'off', excluded: [] }
        try {
          const raw = await kvGet(`autoreply:${owner}`)
          if (raw) cfg = { ...cfg, ...JSON.parse(raw) }
        } catch (e) {
          console.log(`[autoreply] could not load settings: ${e?.message || e}`)
        }
        if (!cfgCache.has(owner)) cfgCache.set(owner, cfg)
        return cfgCache.get(owner)
      })()
    )
  }
  return cfgPromises.get(owner)
}
async function saveCfg(owner, cfg) {
  cfgCache.set(owner, cfg)
  try {
    await kvSet(`autoreply:${owner}`, JSON.stringify(cfg))
    return true
  } catch (e) {
    console.log(`[autoreply] could not save settings: ${e?.message || e}`)
    return false
  }
}

// ─── my own typing style ───────────────────────────────────────────────
// Last messages I typed myself (never the ones the auto reply sent). Kept in the database so
// the style survives restarts.
const MAX_STYLE = 80
const styleCache = new Map() // owner -> [{ k: 'ib'|'gc', jid, t }]
const styleDirty = new Set()
const stylePromises = new Map()
function getStyle(owner) {
  // one shared load per owner (several messages can arrive at the same moment)
  if (!stylePromises.has(owner)) {
    stylePromises.set(
      owner,
      (async () => {
        let list = []
        try {
          const raw = await kvGet(`autoreply_style:${owner}`)
          if (raw) list = JSON.parse(raw)
        } catch { /* start empty */ }
        styleCache.set(owner, list)
        return list
      })()
    )
  }
  return stylePromises.get(owner)
}
function flushStyleLater(owner) {
  if (styleDirty.has(owner)) return
  styleDirty.add(owner)
  setTimeout(async () => {
    styleDirty.delete(owner)
    try { await kvSet(`autoreply_style:${owner}`, JSON.stringify(styleCache.get(owner) || [])) } catch { /* best effort */ }
  }, 60_000).unref?.()
}
async function learn(owner, jid, text) {
  const list = await getStyle(owner)
  list.push({ k: isGroupJid(jid) ? 'gc' : 'ib', jid: userPart(jid), t: text.slice(0, 200) })
  while (list.length > MAX_STYLE) list.shift()
  flushStyleLater(owner)
}

// ─── reading messages ──────────────────────────────────────────────────
const textOf = (inner) =>
  inner?.conversation || inner?.extendedTextMessage?.text || inner?.imageMessage?.caption || inner?.videoMessage?.caption || ''

function contextOf(inner) {
  if (!inner || typeof inner !== 'object') return null
  for (const v of Object.values(inner)) if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo
  return null
}

const ownIds = (sock) => new Set([userPart(sock.user?.id), userPart(sock.user?.lid)].filter(Boolean))

function nameRegex(sock) {
  const names = new Set()
  const first = String(sock.user?.name || '').trim().split(/\s+/)[0]
  if (first && first.length >= 3) names.add(first)
  for (const n of String(process.env.ASADMD_AUTOREPLY_NAMES || 'asad').split(',')) {
    if (n.trim().length >= 3) names.add(n.trim())
  }
  if (!names.size) return null
  return new RegExp(`(^|[^\\p{L}\\p{N}])(?:${[...names].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[^\\p{L}\\p{N}])`, 'iu')
}

function isDirected(sock, inner, text) {
  const own = ownIds(sock)
  const ci = contextOf(inner)
  if (ci?.mentionedJid?.some((j) => own.has(userPart(j)))) return true
  if (ci?.participant && own.has(userPart(ci.participant))) return true // a reply to something I wrote
  const re = nameRegex(sock)
  return !!(re && re.test(text))
}

// ─── per-chat state ────────────────────────────────────────────────────
const chats = new Map() // `${owner}|${jid}` -> { timer, lastManual, last, sent: [] }
const autoSent = new Set() // ids of messages the auto reply sent (they are not "me typing")
const state = (key) => {
  let s = chats.get(key)
  if (!s) chats.set(key, (s = { timer: null, lastManual: 0, last: 0, sent: [] }))
  return s
}

const PRESENT_MS = 2 * 60_000 // I wrote in this chat myself a moment ago: stay quiet
const MIN_GAP_MS = 10_000
const MAX_PER_HOUR = { ib: 15, gc: 6 }

// ─── entry point: call for every message of the account ────────────────
export function autoreplyObserve(owner, sock, m, type = 'notify') {
  handle(owner, sock, m, type).catch((e) => console.log(`[autoreply] error: ${e?.message || e}`))
}

async function handle(owner, sock, m, type) {
  const jid = m?.key?.remoteJid
  if (!jid || !m.message) return
  if (jid === 'status@broadcast' || jid.endsWith('@newsletter') || jid.endsWith('@broadcast')) return
  const inner = normalizeMessageContent(m.message)
  if (!inner || inner.protocolMessage || inner.reactionMessage) return
  const text = String(textOf(inner) || '').trim()
  const key = `${owner}|${jid}`
  const own = ownIds(sock)
  const isSelfChat = own.has(userPart(jid)) || own.has(userPart(m.key.remoteJidAlt))

  if (m.key.fromMe) {
    if (m.key.id && autoSent.has(m.key.id)) return // sent by the auto reply itself
    if (isSelfChat) return
    const st = state(key)
    st.lastManual = Date.now()
    if (st.timer) { clearTimeout(st.timer); st.timer = null } // I answered myself
    if (text && text.length >= 2 && !/^[+.\-/]/.test(text)) await learn(owner, jid, text)
    return
  }

  if (type !== 'notify' || isSelfChat || !text || /^[+]/.test(text)) return
  const ts = Number(m.messageTimestamp?.toNumber ? m.messageTimestamp.toNumber() : m.messageTimestamp) || 0
  if (ts && Date.now() / 1000 - ts > 90) return // old message (history sync / offline backlog)

  const cfg = await getCfg(owner)
  if (cfg.excluded?.includes(userPart(jid))) return
  const group = isGroupJid(jid)
  if (group) {
    if (cfg.gc === 'off') return
    if (cfg.gc === 'directed' && !isDirected(sock, inner, text)) return
  } else if (!cfg.ib) return

  const st = state(key)
  if (st.timer) clearTimeout(st.timer)
  // wait a few seconds: people send several short messages in a row, answer once
  const wait = (group ? 8000 : 5000) + Math.floor(Math.random() * 2500)
  st.timer = setTimeout(() => {
    st.timer = null
    respond(owner, sock, m, group).catch((e) => console.log(`[autoreply] reply failed: ${e?.message || e}`))
  }, wait)
}

// ─── writing the reply ─────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are Muhammad Asad, replying on WhatsApp from your own phone. You ARE him, not an assistant.
Write exactly the way he writes (see "HOW I TYPE"): the same language mix (Roman Urdu / English / Urdu), casing, punctuation, spelling habits, slang, emoji habits (use emoji only if his samples do) and message length (usually very short).
Hard rules:
- Never say or hint that you are an AI, a bot, an assistant or an auto reply. Never write things like "How can I help you", "Sure!", "Of course", "Feel free", "Let me know if", "I'd be happy to", "Is there anything else". No offers of help, no customer-service tone, no explanations, no lists, no markdown.
- Reply like a real person inside THIS conversation: answer what was actually said, follow the chat context, keep it natural and brief (one short line is normal, two at most).
- Never invent facts about where you are, what you did, plans, times, prices, promises or personal details. If the answer depends on that, give a vague natural reply in his style (for example that you are busy and will talk later) or output SKIP.
- Output exactly SKIP, and nothing else, when: the message needs a real decision or commitment from him, asks for money, passwords/OTP/codes or private information, is emotional, serious or an emergency, is spam / a forward / an ad / only a link, is just an acknowledgement ("ok", "thanks", "👍") or ends the conversation, is not really addressed to you in a group, or when you are not sure.
- Output only the text of the message, nothing else.`

const GENERIC = [
  /how (can|may|could) i (help|assist)/i,
  /\bas an ai\b/i,
  /\b(i am|i'm) (an? )?(ai|artificial|language model|bot|assistant|chatgpt)\b/i,
  /\bhappy to help\b/i,
  /feel free to/i,
  /let me know if/i,
  /is there anything else/i,
  /^(sure|certainly|of course|absolutely)[!,. ]/i,
]

function clean(raw) {
  let t = String(raw || '').trim()
  t = t.replace(/^["“'`]+|["”'`]+$/g, '').replace(/^\s*(me|asad|muhammad asad)\s*:\s*/i, '').trim()
  t = t.replace(/\*\*/g, '*').replace(/^#+\s*/gm, '')
  return t.slice(0, 600)
}

async function respond(owner, sock, m, group) {
  const jid = m.key.remoteJid
  const key = `${owner}|${jid}`
  const st = state(key)
  const cfg = await getCfg(owner)
  const now = Date.now()

  // settings may have changed while waiting; also stay silent when I am typing myself
  if (cfg.excluded?.includes(userPart(jid))) return
  if (group ? cfg.gc === 'off' : !cfg.ib) return
  if (now - st.lastManual < PRESENT_MS) return
  st.sent = st.sent.filter((t) => now - t < 3_600_000)
  if (st.sent.length >= MAX_PER_HOUR[group ? 'gc' : 'ib']) return
  if (now - st.last < MIN_GAP_MS) return

  const keys = new Set([userPart(jid), userPart(m.key.remoteJidAlt)].filter(Boolean))
  const recent = getRecent(owner, keys).slice(-25)
  const convo = recent.map((e) => `${e.fromMe ? 'Me' : e.from}: ${e.text}`)
  const incoming = String(textOf(normalizeMessageContent(m.message)) || '').slice(0, 800)
  if (!convo.length) convo.push(`${m.pushName || 'Them'}: ${incoming}`)

  // style samples: this chat first, then the same kind of chat, then anything
  const kind = group ? 'gc' : 'ib'
  const style = await getStyle(owner)
  const here = userPart(jid)
  const newest = [...style].reverse()
  const pick = [
    ...newest.filter((s) => s.jid === here),
    ...newest.filter((s) => s.jid !== here && s.k === kind),
    ...newest.filter((s) => s.jid !== here && s.k !== kind),
  ]
  const samples = [...new Set(pick.map((s) => s.t))].slice(0, 25)

  let where = `private chat with ${m.pushName || userPart(jid)}`
  if (group) {
    where = 'group chat'
    try {
      const subject = (await sock.groupMetadata(jid))?.subject
      if (subject) where = `group chat "${subject}"`
    } catch { /* no name */ }
  }

  const prompt = [
    `HOW I TYPE (my real messages, most recent first):`,
    samples.length ? samples.map((s) => `- ${s}`).join('\n') : '- (no samples yet: keep it short, casual, lowercase-friendly Roman Urdu/English)',
    '',
    `CONVERSATION — ${where} (oldest to newest, "Me" is me):`,
    convo.join('\n'),
    '',
    `Reply now to the latest message${group ? ` from ${m.pushName || 'them'}` : ''}. Output only my reply, or SKIP.`,
  ].join('\n')

  const raw = await callModel(
    [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: prompt },
    ],
    { timeout: 45_000, model: process.env.ASADMD_AUTOREPLY_MODEL || undefined }
  )
  const reply = clean(raw)
  if (!reply || /^skip\b/i.test(reply)) {
    console.log(`[autoreply] ${owner}: skipped (${group ? 'group' : 'inbox'})`)
    return
  }
  if (GENERIC.some((re) => re.test(reply)) || /^[+]/.test(reply)) {
    console.log(`[autoreply] ${owner}: dropped an assistant-sounding reply`)
    return
  }

  // somebody (me) may have written while the model was thinking
  if (Date.now() - st.lastManual < PRESENT_MS) return

  try {
    await sock.sendPresenceUpdate('composing', jid)
    await sleep(Math.min(6500, Math.max(1500, reply.length * 70)))
    await sock.sendPresenceUpdate('paused', jid)
  } catch { /* presence is optional */ }

  const sent = await sock.sendMessage(jid, { text: reply }, group ? { quoted: m } : {})
  if (sent?.key?.id) {
    autoSent.add(sent.key.id)
    if (autoSent.size > 400) autoSent.delete(autoSent.values().next().value)
  }
  st.sent.push(Date.now())
  st.last = Date.now()
  console.log(`[autoreply] ${owner}: replied in ${group ? 'group' : 'inbox'} (${reply.length} chars)`)
}

// ─── the command ───────────────────────────────────────────────────────
const IB = new Set(['ib', 'inbox', 'inboxes', 'dm', 'dms', 'pm', 'private'])
const GC = new Set(['gc', 'group', 'groups', 'groupchat', 'groupchats'])
const ON = new Set(['on', 'enable', 'enabled', 'start'])
const OFF = new Set(['off', 'disable', 'disabled', 'stop'])
const HERE = new Set(['here', 'this'])

function statusText(cfg) {
  const gc = cfg.gc === 'all' ? '✅ ON — every message' : cfg.gc === 'directed' ? '✅ ON — only when I am mentioned / replied to / named' : '❌ OFF'
  return (
    '*🤖 Auto reply*\n' +
    `• Inbox (private chats): ${cfg.ib ? '✅ ON' : '❌ OFF'}\n` +
    `• Group chats: ${gc}\n` +
    `• Left out chats: ${cfg.excluded?.length || 0}`
  )
}

const USAGE =
  '\n\n*Use:*\n' +
  '```+Autoreply ib on``` / ```+Autoreply ib off```\n' +
  '```+Autoreply gc on``` / ```+Autoreply gc off```\n' +
  '```+Autoreply gc on all``` (every group message)\n' +
  '```+Autoreply here off``` / ```here on``` (leave this chat out / put it back)\n' +
  '```+Autoreply status```'

export async function cmdAutoReply(sock, m, text, ctx = {}) {
  const owner = ctx.owner || 'main'
  const origin = m.key.remoteJid
  const own = ownIds(sock)
  const inSelf = own.has(userPart(origin)) || own.has(userPart(m.key.remoteJidAlt))
  // the answer goes to MY chat, so nobody else sees it when I type this inside their chat
  const dest = inSelf ? origin : `${userPart(sock.user?.id)}@s.whatsapp.net`
  const say = (t) => sock.sendMessage(dest, { text: t }, inSelf ? { quoted: m } : {})

  const tokens = String(text).replace(/^\s*\+\S+/, '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  const cfg = { ...(await getCfg(owner)), excluded: [...((await getCfg(owner)).excluded || [])] }
  if (!tokens.length || tokens.includes('status') || tokens.includes('list')) return say(statusText(cfg) + USAGE)

  const on = tokens.some((t) => ON.has(t))
  const off = tokens.some((t) => OFF.has(t))
  if (on === off) return say('⚠️ Say *on* or *off*.' + USAGE)

  if (tokens.some((t) => HERE.has(t))) {
    if (inSelf) return say('⚠️ Use this inside the chat you want to leave out, e.g. in a friend’s inbox or a group.')
    const id = userPart(origin)
    const set = new Set(cfg.excluded)
    if (off) set.add(id)
    else set.delete(id)
    cfg.excluded = [...set]
    await saveCfg(owner, cfg)
    return say(off ? '✅ Auto reply will stay silent in that chat.' : '✅ Auto reply is allowed in that chat again.')
  }

  const ib = tokens.some((t) => IB.has(t))
  const gc = tokens.some((t) => GC.has(t))
  if (!ib && !gc) return say('⚠️ Which chats — *ib* (inbox) or *gc* (group chats)?' + USAGE)

  if (ib) cfg.ib = on
  if (gc) cfg.gc = off ? 'off' : tokens.includes('all') ? 'all' : 'directed'
  const saved = await saveCfg(owner, cfg)
  return say(`✅ Done.\n\n${statusText(cfg)}${saved ? '' : '\n\n⚠️ Could not save to the database — this will reset on restart.'}`)
}
