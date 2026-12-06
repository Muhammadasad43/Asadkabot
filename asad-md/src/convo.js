// src/convo.js — +TakeGroupID / +Convo / +StopConvo / +ConvoList
//
// Shared by the main number (commands.js) and every linked device (devices.js).
// Each convo belongs to an "owner": 'main' or a linked device's phone number, and is
// always sent through THAT owner's own WhatsApp connection.
//
//   +TakeGroupID                       own chat: list every group + ID
//                                      inside a group: that group's ID, name, member count
//   +Convo <GroupID> "message" <delay> repeat a text message
//   +Convo <GroupID> /image <delay>    repeat an image   (bot asks you to send it)
//   +Convo <GroupID> /vn <delay>       repeat a voice note / audio (/voicenote works too)
//   +Convo <GroupID> /doc <delay>      repeat a document
//   +ConvoList                         show running convos
//   +StopConvo <number|all>            stop one / all
//
// Delay: number + unit, e.g. 1000ms, 3.2s, 3min, 3m, 1h. Minimum 1 second.
// Convos live in Postgres (asadmd_convos), so they resume after a restart.
//
// NEVER start a bot reply with '+' (index.js treats those as commands).

import pino from 'pino'
import { downloadMediaMessage, normalizeMessageContent } from '@whiskeysockets/baileys'
import { pool } from './store.js'
import { applyPrefix, getPrefix } from './settings.js'

const logger = pino({ level: 'silent' })
const userPart = (j) => String(j || '').split('@')[0].split(':')[0]

// Commands accepted in OTHER people's chats / groups (exact spelling), same idea as commands.js
export const CONVO_STRICT_RE = /^\+(?:TakeGroupID|Convo|StopConvo|ConvoList)$/

const MIN_INTERVAL_MS = 1000
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000
const envNum = (name, dflt) => {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : dflt
}
const MAX_FILE_BYTES = envNum('ASADMD_CONVO_MAX_MB', 8) * 1024 * 1024
const MAX_CONVOS = Math.floor(envNum('ASADMD_CONVO_MAX', 3)) // per owner
const MAX_TEXT_CHARS = 4000
const UPLOAD_WAIT_MS = 3 * 60 * 1000
const FAIL_STOP_MS = 10 * 60 * 1000

// ─── duration parsing ─────────────────────────────────────────────────
const UNITS = [
  [/^(?:ms|msec|msecs|millisecond|milliseconds)$/i, 1],
  [/^(?:s|sec|secs|second|seconds)$/i, 1000],
  [/^(?:m|min|mins|minute|minutes)$/i, 60_000],
  [/^(?:h|hr|hrs|hour|hours)$/i, 3_600_000],
]

// "3.2s" | "3min" | "3m" | "1000ms" | "2 h"  ->  milliseconds, or null
export function parseDuration(raw) {
  const m = String(raw || '').trim().match(/^(\d+(?:\.\d+)?)\s*([a-z]+)$/i)
  if (!m) return null
  const unit = UNITS.find(([re]) => re.test(m[2]))
  if (!unit) return null
  return Math.round(Number(m[1]) * unit[1])
}

export function formatDuration(ms) {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`
  if (ms % 60_000 === 0) return `${ms / 60_000}min`
  return `${ms / 1000}s`
}

// ─── command parsing ──────────────────────────────────────────────────
const TAGS = { '/image': 'image', '/vn': 'voice', '/voicenote': 'voice', '/doc': 'document' }
export const MEDIA_TAGS = TAGS

function toGroupJid(raw) {
  const id = String(raw || '').replace(/@g\.us$/i, '')
  return /^\d{5,}(?:-\d+)?$/.test(id) ? `${id}@g.us` : null
}

export function parseConvoCommand(text) {
  const rest = String(text).replace(/^\+convo\b/i, '').trim()
  const idm = rest.match(/^(\S+)\s+([\s\S]+)$/)
  if (!idm) return { error: 'Give a group ID and what to send.' }
  const groupJid = toGroupJid(idm[1])
  if (!groupJid) return { error: 'The group ID must be the number from +TakeGroupID (digits only).' }
  const body = idm[2].trim()

  let kind = 'text'
  let message = null
  let delayRaw
  const tagm = body.match(/^(\/[a-z]+)\s+([\s\S]+)$/i)
  if (tagm && TAGS[tagm[1].toLowerCase()]) {
    kind = TAGS[tagm[1].toLowerCase()]
    delayRaw = tagm[2]
  } else {
    if (!/^["“”„]/.test(body)) {
      return { error: 'Put the message inside "quotes", or use /image, /vn or /doc.' }
    }
    const last = Math.max(body.lastIndexOf('"'), body.lastIndexOf('”'), body.lastIndexOf('“'))
    if (last <= 0) return { error: 'Close the message with a quote mark.' }
    message = body.slice(1, last).trim()
    delayRaw = body.slice(last + 1)
    if (!message) return { error: 'The message is empty.' }
    if (message.length > MAX_TEXT_CHARS) return { error: `The message is too long (max ${MAX_TEXT_CHARS} characters).` }
    const lead = message.trimStart()
    if (lead.startsWith('+') || lead.startsWith(getPrefix())) {
      const pfx = getPrefix()
      return { error: `The message cannot start with ${pfx === '+' ? '"+"' : `"+" or "${pfx}"`} (it would be read as a command).` }
    }
  }

  const ms = parseDuration(delayRaw)
  if (ms === null) {
    return { error: `I could not read the delay "${String(delayRaw).trim()}". Use a unit, e.g. 1000ms, 3.2s, 3min, 1h.` }
  }
  if (ms < MIN_INTERVAL_MS) return { error: 'The minimum delay is 1 second (1000ms).' }
  if (ms > MAX_INTERVAL_MS) return { error: 'The maximum delay is 24 hours.' }
  return { groupJid, kind, message, intervalMs: ms }
}

// ─── database ─────────────────────────────────────────────────────────
let schemaReady = false
async function ensureSchema() {
  if (schemaReady) return
  await pool.query(`
    CREATE TABLE IF NOT EXISTS asadmd_convos (
      id          SERIAL PRIMARY KEY,
      owner       TEXT NOT NULL,
      group_jid   TEXT NOT NULL,
      group_name  TEXT,
      kind        TEXT NOT NULL,
      text        TEXT,
      mimetype    TEXT,
      filename    TEXT,
      ptt         BOOLEAN NOT NULL DEFAULT FALSE,
      media       BYTEA,
      interval_ms BIGINT NOT NULL,
      sent        INTEGER NOT NULL DEFAULT 0,
      status      TEXT NOT NULL DEFAULT 'active',
      notify_jid  TEXT,
      created_at  BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_asadmd_convos_status ON asadmd_convos (status);
  `)
  schemaReady = true
}

// ─── runtime ──────────────────────────────────────────────────────────
let getMainSock = () => null
let getDeviceSock = () => null
const sockFor = (owner) => (owner === 'main' ? getMainSock() : getDeviceSock(owner)) || null
export const getOwnerSock = sockFor

const convos = new Map() // id -> runtime convo
const pending = new Map() // owner -> waiting-for-upload record

function rowToRuntime(r) {
  return {
    id: r.id,
    owner: r.owner,
    groupJid: r.group_jid,
    groupName: r.group_name,
    kind: r.kind,
    text: r.text,
    mimetype: r.mimetype,
    filename: r.filename,
    ptt: !!r.ptt,
    media: r.media || null,
    intervalMs: Number(r.interval_ms),
    sent: r.sent || 0,
    notifyJid: r.notify_jid,
    timer: null,
    stopped: false,
    failSince: 0,
    lastErr: null,
  }
}

// Send stored content ({kind,text,media,mimetype,ptt,filename}) to any chat. Also used by schedule.js.
export async function sendStored(sock, jid, c) {
  switch (c.kind) {
    case 'text':
      return sock.sendMessage(jid, { text: c.text })
    case 'image':
      return sock.sendMessage(jid, { image: c.media, mimetype: c.mimetype, ...(c.text ? { caption: c.text } : {}) })
    case 'voice':
      return sock.sendMessage(jid, { audio: c.media, mimetype: c.mimetype, ptt: c.ptt })
    case 'document':
      return sock.sendMessage(jid, {
        document: c.media,
        mimetype: c.mimetype,
        fileName: c.filename || 'file',
        ...(c.text ? { caption: c.text } : {}),
      })
    default:
      throw new Error(`unknown kind ${c.kind}`)
  }
}
const sendContent = (sock, c) => sendStored(sock, c.groupJid, c)

async function notifyOwner(c, text) {
  try {
    const sock = sockFor(c.owner)
    if (sock && c.notifyJid) await sock.sendMessage(c.notifyJid, { text })
  } catch { /* non-fatal */ }
}

async function stopConvo(c, reason) {
  c.stopped = true
  clearTimeout(c.timer)
  convos.delete(c.id)
  await pool
    .query(`UPDATE asadmd_convos SET status = 'stopped', media = NULL, sent = $2 WHERE id = $1`, [c.id, c.sent])
    .catch((e) => console.log(`[convo] #${c.id} save-stop failed: ${e?.message || e}`))
  console.log(`[convo] #${c.id} stopped after ${c.sent} sends${reason ? ` (${reason})` : ''}`)
  if (reason) await notifyOwner(c, `🛑 Convo #${c.id} stopped: ${reason}`)
}

function arm(c, ms) {
  clearTimeout(c.timer)
  c.timer = setTimeout(() => {
    fire(c).catch((e) => console.log(`[convo] #${c.id} fire error: ${e?.message || e}`))
  }, ms)
}

async function fire(c) {
  if (c.stopped) return
  const started = Date.now()
  try {
    const sock = sockFor(c.owner)
    if (!sock) throw new Error('not connected')
    await sendContent(sock, c)
    c.sent += 1
    c.failSince = 0
    c.lastErr = null
    if (c.sent % 10 === 0) {
      pool.query('UPDATE asadmd_convos SET sent = $2 WHERE id = $1', [c.id, c.sent]).catch(() => {})
    }
  } catch (e) {
    c.lastErr = String(e?.message || e)
    if (!c.failSince) c.failSince = Date.now()
    console.log(`[convo] #${c.id} send failed: ${c.lastErr}`)
    if (Date.now() - c.failSince > FAIL_STOP_MS) {
      await stopConvo(c, `it could not send for 10 minutes (${c.lastErr})`)
      return
    }
  }
  if (c.stopped) return
  const wait = c.failSince
    ? Math.max(c.intervalMs, 2000)
    : Math.max(c.intervalMs - (Date.now() - started), 200)
  arm(c, wait)
}

async function createConvo(owner, f) {
  await ensureSchema()
  const r = await pool.query(
    `INSERT INTO asadmd_convos
       (owner, group_jid, group_name, kind, text, mimetype, filename, ptt, media, interval_ms, notify_jid, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
    [
      owner, f.groupJid, f.groupName || null, f.kind, f.text || null, f.mimetype || null,
      f.filename || null, !!f.ptt, f.media || null, f.intervalMs, f.notifyJid || null, Date.now(),
    ]
  )
  const c = rowToRuntime(r.rows[0])
  c.media = f.media || null
  convos.set(c.id, c)
  arm(c, 0) // first message goes out right away, then every <delay>
  console.log(`[convo] #${c.id} started (${owner}, ${c.kind}, every ${formatDuration(c.intervalMs)})`)
  return c
}

export function startConvo({ getMainSock: gm, getDeviceSock: gd } = {}) {
  if (gm) getMainSock = gm
  if (gd) getDeviceSock = gd
  ensureSchema()
    .then(() => pool.query(`SELECT * FROM asadmd_convos WHERE status = 'active' ORDER BY id`))
    .then((r) => {
      r.rows.forEach((row, i) => {
        const c = rowToRuntime(row)
        convos.set(c.id, c)
        arm(c, 5000 + i * 1500) // give the WhatsApp connections time to come back first
      })
      if (r.rows.length) console.log(`[convo] resuming ${r.rows.length} convo(s)`)
    })
    .catch((e) => console.log(`[convo] init error: ${e?.message || e}`))
}

// A linked device was delinked / removed: end and erase its convos.
export async function purgeConvosFor(owner) {
  pending.delete(owner)
  for (const c of [...convos.values()]) {
    if (c.owner !== owner) continue
    c.stopped = true
    clearTimeout(c.timer)
    convos.delete(c.id)
  }
  await ensureSchema().catch(() => {})
  await pool.query('DELETE FROM asadmd_convos WHERE owner = $1', [owner]).catch(() => {})
}

// ─── helpers ──────────────────────────────────────────────────────────
const MEDIA_WORD = { image: 'image', voice: 'voice note or audio file', document: 'document (send it as a file)' }
const MEDIA_ICON = { text: '📝', image: '📷', voice: '🎤', document: '📎' }

function sameChat(sock, a, b) {
  const A = a.filter(Boolean).map(userPart)
  const B = b.filter(Boolean).map(userPart)
  if (A.some((x) => B.includes(x))) return true
  const mine = new Set([userPart(sock.user?.id), userPart(sock.user?.lid)].filter(Boolean))
  return A.some((x) => mine.has(x)) && B.some((x) => mine.has(x))
}

const toNum = (v) => (v && typeof v.toNumber === 'function' ? v.toNumber() : Number(v))

function describe(c) {
  if (c.kind === 'text') {
    const pv = (c.text || '').length > 40 ? c.text.slice(0, 40) + '…' : c.text
    return `📝 "${pv}"`
  }
  if (c.kind === 'document') return `📎 Document${c.filename ? `: ${c.filename}` : ''}`
  return `${MEDIA_ICON[c.kind]} ${c.kind === 'image' ? 'Image' : 'Voice note / audio'}`
}

const USAGE =
  '🔁 *Convo — repeat a message in a group*\n\n' +
  'Text: +Convo <GroupID> "message" <delay>\n' +
  'Image: +Convo <GroupID> /image <delay>\n' +
  'Voice: +Convo <GroupID> /vn <delay>  (or /voicenote)\n' +
  'File: +Convo <GroupID> /doc <delay>\n\n' +
  'Delay units: ms, s, min (or m), h — like 1000ms, 3.2s, 3min, 1h. Minimum is 1 second.\n' +
  'For /image, /vn and /doc I ask you to send the file next (send *cancel* to abort).\n\n' +
  'Get the GroupID with +TakeGroupID. List with +ConvoList, stop with +StopConvo <number|all>.'

// Ask the owner to send a file. When it arrives, finish(file, say) runs, where
// file = { media, mimetype, ptt, filename, caption } and say(text) answers in the chat.
export function requestUpload(owner, m, kind, finish) {
  pending.set(owner, {
    kind,
    chatJids: [m.key.remoteJid, m.key.remoteJidAlt],
    replyJid: m.key.remoteJid,
    createdAt: Date.now(),
    finish,
  })
}

export function uploadPrompt(kind, what) {
  const ask = kind === 'voice' ? 'Record a voice note or send an audio file (like an mp3)' : kind === 'image' ? 'Send the image' : 'Send the document (as a file)'
  return `${MEDIA_ICON[kind]} ${ask} now. ${what}\nSend *cancel* to abort. I wait 3 minutes.`
}

// ─── +TakeGroupID ─────────────────────────────────────────────────────
// Inside a group  -> that group's ID, name and member count.
// Anywhere else   -> every group this account is in, with its ID.
export async function cmdTakeGroupID(sock, m, originJid) {
  const jid = m.key.remoteJid
  const here = originJid || jid
  const send = (text, quoted = false) => sock.sendMessage(jid, { text }, quoted ? { quoted: m } : {})

  if (String(here).endsWith('@g.us')) {
    try {
      const md = await sock.groupMetadata(here)
      const members = md?.participants?.length ?? md?.size ?? 0
      await send(`👥 *${md?.subject || '(no name)'}*\nID: \`${userPart(md?.id || here)}\`\nMembers: ${members}`, true)
      console.log(`[cmd] +TakeGroupID — group info for ${userPart(here)}`)
    } catch (e) {
      await send(`⚠️ Could not read this group: ${e?.message || e}`, true)
    }
    return
  }

  let groups
  try {
    groups = await sock.groupFetchAllParticipating()
  } catch (e) {
    await send(`Could not fetch groups: ${e.message}`, true)
    console.log(`[cmd] +TakeGroupID error: ${e?.message || e}`)
    return
  }
  const list = Object.values(groups || {})
  if (list.length === 0) {
    await send('You are not in any groups.', true)
    return
  }
  list.sort((a, b) => (a.subject || '').localeCompare(b.subject || ''))
  const lines = list.map(
    (g, i) => `${i + 1}. *${g.subject || '(no name)'}*\n   ID: \`${userPart(g.id)}\`\n   Members: ${g.participants?.length ?? g.size ?? '?'}`
  )
  const body = `*👥 YOUR GROUPS (Total: ${list.length}):*\n\n${lines.join('\n\n')}`
  const chunks = body.match(/[\s\S]{1,3800}(?:\n\n|$)/g) || [body]
  for (let i = 0; i < chunks.length; i++) {
    await send(chunks[i].trimEnd(), i === 0)
    if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, 500))
  }
  console.log(`[cmd] +TakeGroupID — listed ${list.length} groups`)
}

// ─── +Convo ───────────────────────────────────────────────────────────
// ctx: { owner: 'main' | '<device phone>' }
export async function cmdConvo(sock, m, text, { owner }) {
  const jid = m.key.remoteJid
  const fmt = (t) => (owner === 'main' ? applyPrefix(t) : t)
  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m })

  const arg = String(text).replace(/^\+convo\b/i, '').trim()
  if (!arg || /^(help|-help|--help|-h|\?)$/i.test(arg)) return reply(fmt(USAGE))

  const p = parseConvoCommand(text)
  if (p.error) return reply(fmt(`⚠️ ${p.error}\n\nSend *+Convo help* for the format.`))

  const running = [...convos.values()].filter((c) => c.owner === owner).length
  if (running >= MAX_CONVOS) {
    return reply(fmt(`⚠️ You already have ${running} convo(s) running (limit ${MAX_CONVOS}). Stop one first with +StopConvo <number>.`))
  }

  let groupName = null
  try {
    groupName = (await sock.groupMetadata(p.groupJid))?.subject || null
  } catch {
    return reply(fmt('⚠️ I could not open that group. Check the ID with +TakeGroupID, and make sure this account is a member.'))
  }

  if (p.kind === 'text') {
    const c = await createConvo(owner, {
      groupJid: p.groupJid, groupName, kind: 'text', text: p.message,
      intervalMs: p.intervalMs, notifyJid: jid,
    })
    const pv = p.message.length > 200 ? p.message.slice(0, 200) + '…' : p.message
    return reply(
      fmt(
        `✅ Convo #${c.id} started\nGroup: ${groupName || userPart(p.groupJid)}\nEvery: ${formatDuration(p.intervalMs)}\n` +
          `Message: "${pv}"\n\nStop it with +StopConvo ${c.id}`
      )
    )
  }

  requestUpload(owner, m, p.kind, async (file, say) => {
    const running2 = [...convos.values()].filter((c) => c.owner === owner).length
    if (running2 >= MAX_CONVOS) {
      await say(`⚠️ Limit of ${MAX_CONVOS} convo(s) reached. Stop one first with +StopConvo <number>.`)
      return
    }
    const c = await createConvo(owner, {
      groupJid: p.groupJid, groupName, kind: p.kind, intervalMs: p.intervalMs, notifyJid: jid,
      media: file.media, mimetype: file.mimetype, ptt: file.ptt, filename: file.filename, text: file.caption,
    })
    await say(
      `✅ Convo #${c.id} started\nGroup: ${groupName || userPart(p.groupJid)}\nEvery: ${formatDuration(p.intervalMs)}\n` +
        `Content: ${describe(c)}\n\nStop it with +StopConvo ${c.id}`
    )
  })
  return reply(uploadPrompt(p.kind, `It will be sent to *${groupName || userPart(p.groupJid)}* every ${formatDuration(p.intervalMs)}.`))
}

// Called for EVERY message the owner sends (before normal command handling).
// Returns true when the message was used up as a convo upload (or a cancel).
export async function consumeConvoUpload(sock, m, owner) {
  const p = pending.get(owner)
  if (!p) return false
  if (Date.now() - p.createdAt > UPLOAD_WAIT_MS) {
    pending.delete(owner)
    return false
  }
  if (!m?.key?.fromMe || !m.message) return false
  if (!sameChat(sock, p.chatJids, [m.key.remoteJid, m.key.remoteJidAlt])) return false

  const inner = normalizeMessageContent(m.message)
  if (!inner) return false
  const say = (t) => sock.sendMessage(p.replyJid, { text: t }).catch(() => {})

  const txt = inner.conversation || inner.extendedTextMessage?.text || ''
  if (txt) {
    if (/^\s*cancel\s*$/i.test(txt)) {
      pending.delete(owner)
      await say('🛑 Convo cancelled.')
      return true
    }
    return false // normal text: not ours
  }

  let node = null
  if (p.kind === 'image') node = inner.imageMessage
  else if (p.kind === 'voice') {
    node = inner.audioMessage || (String(inner.documentMessage?.mimetype || '').startsWith('audio/') ? inner.documentMessage : null)
  } else node = inner.documentMessage

  if (!node) {
    const isMedia = inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage || inner.stickerMessage
    if (!isMedia) return false
    await say(`⚠️ That is not the right type. Send a ${MEDIA_WORD[p.kind]}, or send *cancel*.`)
    return true
  }

  pending.delete(owner) // claim it now so a duplicate delivery cannot start two convos
  const declared = toNum(node.fileLength)
  if (declared > MAX_FILE_BYTES) {
    await say(`⚠️ That file is too big (limit ${Math.round(MAX_FILE_BYTES / 1048576)} MB). Nothing started.`)
    return true
  }

  let buf
  try {
    buf = await downloadMediaMessage({ key: m.key, message: inner }, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
  } catch (e) {
    console.log(`[convo] upload download failed: ${e?.message || e}`)
    await say('⚠️ I could not download that file. Run the +Convo command again and resend it.')
    return true
  }
  if (!buf || !buf.length || buf.length > MAX_FILE_BYTES) {
    await say(`⚠️ That file is empty or too big (limit ${Math.round(MAX_FILE_BYTES / 1048576)} MB). Nothing started.`)
    return true
  }

  const file = { media: buf }
  if (p.kind === 'image') {
    file.mimetype = node.mimetype || 'image/jpeg'
    file.caption = node.caption || null
  } else if (p.kind === 'voice') {
    file.ptt = node === inner.audioMessage ? !!node.ptt : false
    file.mimetype = node.mimetype || 'audio/ogg; codecs=opus'
  } else {
    file.mimetype = node.mimetype || 'application/octet-stream'
    file.filename = node.fileName || 'file'
    file.caption = node.caption || null
  }

  try {
    await p.finish(file, say)
  } catch (e) {
    console.log(`[convo] upload finish failed: ${e?.message || e}`)
    await say(`⚠️ Could not finish: ${e?.message || e}`)
  }
  return true
}

// ─── +ConvoList / +StopConvo ──────────────────────────────────────────
export async function cmdConvoList(sock, m, { owner }) {
  const jid = m.key.remoteJid
  const mine = [...convos.values()].filter((c) => c.owner === owner).sort((a, b) => a.id - b.id)
  if (!mine.length) return sock.sendMessage(jid, { text: 'No convos running.' }, { quoted: m })
  const lines = mine.map(
    (c) =>
      `#${c.id} • ${c.groupName || userPart(c.groupJid)}\nID: \`${userPart(c.groupJid)}\`\n${describe(c)}\n` +
      `Every ${formatDuration(c.intervalMs)} • sent ${c.sent}${c.failSince ? ' • ⚠️ failing, retrying' : ''}`
  )
  await sock.sendMessage(jid, { text: `*🔁 RUNNING CONVOS (${mine.length}):*\n\n${lines.join('\n\n')}` }, { quoted: m })
}

export async function cmdStopConvo(sock, m, args, { owner }) {
  const jid = m.key.remoteJid
  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m })
  const mine = [...convos.values()].filter((c) => c.owner === owner)
  const a = String(args[0] || '').replace(/^#/, '').toLowerCase()

  if (pending.has(owner) && !a) {
    pending.delete(owner)
    return reply('🛑 The convo that was waiting for your file is cancelled.')
  }
  if (a === 'all') {
    if (!mine.length) return reply('No convos running.')
    for (const c of mine) await stopConvo(c, null)
    pending.delete(owner)
    return reply(`🛑 Stopped ${mine.length} convo(s).`)
  }
  let target = null
  if (!a) {
    if (mine.length === 1) target = mine[0]
    else if (!mine.length) return reply('No convos running.')
    else return reply('⚠️ Several convos are running. Send +StopConvo <number> (see +ConvoList) or +StopConvo all.')
  } else {
    const id = Number(a)
    target = Number.isInteger(id) ? mine.find((c) => c.id === id) : null
    if (!target) return reply(`⚠️ No running convo #${a}.`)
  }
  await stopConvo(target, null)
  return reply(`🛑 Convo #${target.id} stopped after ${target.sent} message(s).`)
}
