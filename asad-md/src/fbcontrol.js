// src/fbcontrol.js — "Messenger control room": run the bot (main WhatsApp + linked devices) from a Facebook
// Messenger chat or group.
//
//   ASADMD_FB_COOKIES   the Facebook cookies as JSON (the "fbstate"/appState list: [{ "key": "c_user", "value": … }, …])
//                       (plain JSON or base64 of it). Not set = this whole feature stays off.
//   ASADMD_FB_ADMINS    optional: Facebook user ids (comma separated) that may use the commands.
//                       NOT set = everybody in every chat the account is in can run EVERYTHING (read/send your
//                       WhatsApp, e-mails). Set it as soon as the room has people you do not fully trust.
//   ASADMD_FB_THREADS   optional: only listen in these thread ids (comma separated).
//   ASADMD_FCA_PACKAGE  optional: npm package name of the Messenger library (default: tries several)
//
// Commands (prefix is the bot's prefix, "+"):
//   +Help                         this list
//   +<any bot command>            runs on your MAIN WhatsApp (+ChatGPT hi, +ShowNow, +News, +Schedule …); the answer
//                                 comes back here
//   +Dev <No|number> <command>    the same on a linked device, e.g.  +Dev 1 ShowNow   +Dev 03001234567 ChatGPT hello
//   +Devices                      list linked devices
//   +Chats [N]                    latest chats (since the bot started)            (add +Dev 1 … for a device)
//   +Read <number|name> [N]       last N messages of a chat
//   +Send <number> <text>         send a WhatsApp message
//   +Mail / +MailRead N / +MailSummary [query] / +MailSend to | subject | text   (needs the Gmail variables)

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { jidNormalizedUser } from '@whiskeysockets/baileys'
import { handleCommand } from './commands.js'
import { handleDeviceCommand, getDeviceSock, listDeviceRows } from './devices.js'
import { toCanonical } from './settings.js'
import { normalizePhone, formatPkt } from './schedule.js'
import { listChats, getRecent } from './recent.js'
import { callModel } from './chatgpt.js'
import { gmailConfigured, listMail, getMail, sendMail } from './gmail.js'

const require = createRequire(import.meta.url)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const csv = (v) => String(v || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean)
const userPart = (j) => String(j || '').split('@')[0].split(':')[0]

function loadCookies() {
  let raw = (process.env.ASADMD_FB_COOKIES || '').trim()
  if (!raw) return null
  if (!raw.startsWith('[') && !raw.startsWith('{')) { try { raw = Buffer.from(raw, 'base64').toString('utf8') } catch { /* not base64 */ } }
  const data = JSON.parse(raw)
  const list = Array.isArray(data) ? data : data.cookies || data.appState
  if (!Array.isArray(list) || !list.some((c) => (c.key || c.name) === 'c_user')) throw new Error('no c_user cookie found in ASADMD_FB_COOKIES')
  // the library wants { key, value, domain, path, … }
  return list.map((c) => ({ key: c.key || c.name, value: c.value, domain: c.domain || 'facebook.com', path: c.path || '/', hostOnly: !!c.hostOnly, creation: c.creation || new Date().toISOString(), lastAccessed: c.lastAccessed || new Date().toISOString() }))
}

async function loadFca() {
  const names = [process.env.ASADMD_FCA_PACKAGE, '@dongdev/fca-unofficial', 'fca-unofficial', 'ws3-fca'].filter(Boolean)
  for (const n of names) {
    try {
      const mod = await import(n)
      const login = mod.default?.login || mod.login || mod.default
      if (typeof login === 'function') return { login, name: n }
    } catch { /* try the next one */ }
  }
  return null
}

// ─── talking to Messenger ────────────────────────────────────────────
let api = null
const sentIds = new Set()
const lastReplyAt = new Map()

function fbSend(msg, threadID, replyTo) {
  return new Promise((resolve) => {
    try {
      api.sendMessage(msg, threadID, (err, info) => {
        if (err) { console.log(`[messenger] send failed: ${err?.error || err?.message || err}`); return resolve(null) }
        if (info?.messageID) { sentIds.add(info.messageID); if (sentIds.size > 300) sentIds.delete(sentIds.values().next().value) }
        resolve(info)
      }, replyTo)
    } catch (e) { console.log(`[messenger] send failed: ${e?.message || e}`); resolve(null) }
  })
}

async function say(threadID, text, replyTo) {
  const t = String(text ?? '').trim() || '(empty)'
  const gap = Date.now() - (lastReplyAt.get(threadID) || 0)
  if (gap < 1200) await sleep(1200 - gap)
  const chunks = []
  for (let i = 0; i < t.length; i += 3800) chunks.push(t.slice(i, i + 3800))
  for (const c of chunks) { await fbSend(c, threadID, chunks.length === 1 ? replyTo : undefined); await sleep(500) }
  lastReplyAt.set(threadID, Date.now())
}

async function sayFile(threadID, kind, data, caption, fileName) {
  const ext = { image: 'jpg', video: 'mp4', audio: 'ogg', document: 'bin', sticker: 'webp' }[kind] || 'bin'
  const name = (fileName || '').replace(/[^\w.\- ]/g, '_') || `file.${ext}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbsend-'))
  const file = path.join(dir, name)
  try {
    fs.writeFileSync(file, data)
    await fbSend({ body: caption || '', attachment: fs.createReadStream(file) }, threadID)
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } }
}

async function toBuffer(v) {
  if (!v) return null
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v)
  if (v.url) {
    if (/^https?:/i.test(v.url)) return Buffer.from(await (await fetch(v.url, { signal: AbortSignal.timeout(30_000) })).arrayBuffer())
    return fs.readFileSync(v.url)
  }
  return null
}

// a WhatsApp socket whose "send to my own chat" goes to Messenger instead (everything else stays real)
function bridgeSock(real, ownJid, threadID, replyTo) {
  const sendMessage = async (jid, content = {}, opts) => {
    if (String(jid) !== ownJid) return real.sendMessage(jid, content, opts) // a real message to somebody else
    try {
      if (content.react || content.delete || content.edit || content.disappearingMessagesInChat !== undefined) return { key: { id: 'fb' } }
      for (const kind of ['image', 'video', 'audio', 'sticker', 'document']) {
        if (content[kind]) {
          const buf = await toBuffer(content[kind])
          if (buf) { await sayFile(threadID, kind, buf, content.caption || '', content.fileName); return { key: { id: 'fb' } } }
        }
      }
      if (typeof content.text === 'string') await say(threadID, content.text, replyTo)
    } catch (e) { console.log(`[messenger] could not deliver a reply: ${e?.message || e}`) }
    return { key: { id: 'fb' } }
  }
  return new Proxy(real, {
    get(t, p) {
      if (p === 'sendMessage') return sendMessage
      const v = t[p]
      return typeof v === 'function' ? v.bind(t) : v
    },
  })
}

// ─── our own commands ────────────────────────────────────────────────
let lastMail = []

const clip = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s))

function findChat(owner, q) {
  const chats = listChats(owner)
  const digits = String(q).replace(/\D/g, '')
  if (digits.length >= 6) {
    const tail = digits.slice(-10)
    const hit = chats.find((c) => c.keys.some((k) => k.endsWith(tail)))
    if (hit) return hit
  }
  const low = String(q).toLowerCase()
  return chats.find((c) => String(c.name).toLowerCase().includes(low))
}

const OWN = new Set(['chats','read','send','mail','mailread','mailsummary','mailsend'])
async function ownCommands(ctx, cmd, args, rawArgs) {
  if (!OWN.has(cmd)) return false
  await ownCommands2(ctx, cmd, args, rawArgs)
  return true
}
async function ownCommands2(ctx, cmd, args, rawArgs) {
  const { sock, owner, say: reply } = ctx
  if (cmd === 'chats') {
    const n = Math.min(Math.max(parseInt(args[0], 10) || 10, 1), 30)
    const list = listChats(owner).slice(0, n)
    if (!list.length) return reply('No chats seen yet (the bot only knows messages that arrived since it last started).')
    return reply('*Latest chats:*\n\n' + list.map((c, i) => `${i + 1}. ${c.group ? '👥' : '👤'} *${clip(c.name, 30)}* (${c.key.slice(-12)}) — ${formatPkt(c.ts)}\n   ${c.fromMe ? 'You: ' : ''}${clip(c.last, 90)}`).join('\n'))
  }
  if (cmd === 'read') {
    if (!args.length) return reply('Usage: +Read <number or name> [how many]')
    let n = 15
    let q = args.join(' ')
    const lastTok = args[args.length - 1]
    if (args.length > 1 && /^\d{1,2}$/.test(lastTok)) { n = Math.min(Math.max(parseInt(lastTok, 10), 1), 40); q = args.slice(0, -1).join(' ') }
    const chat = findChat(owner, q)
    if (!chat) return reply(`No chat found for "${q}" (only chats that had messages since the bot started are known). Try +Chats.`)
    const rows = getRecent(owner, chat.keys).slice(-n)
    return reply(`*${chat.name}* — last ${rows.length}:\n\n` + rows.map((e) => `[${formatPkt(e.ts)}] ${e.fromMe ? 'Me' : e.from}: ${e.text}`).join('\n'))
  }
  if (cmd === 'send') {
    const digits = normalizePhone(args[0] || '')
    const text = rawArgs.replace(/^\s*\S+\s*/, '').trim()
    if (!digits || !text) return reply('Usage: +Send <number with country code or 03xx…> <text>')
    const jid = `${digits}@s.whatsapp.net`
    try {
      const found = await sock.onWhatsApp(jid).catch(() => null)
      if (Array.isArray(found) && found[0] && found[0].exists === false) return reply(`+${digits} is not on WhatsApp.`)
      await sock.sendMessage(jid, { text })
      return reply(`✅ Sent to +${digits}.`)
    } catch (e) { return reply(`❌ Could not send: ${e?.message || e}`) }
  }
  if (cmd === 'mail' || cmd === 'mailread' || cmd === 'mailsummary' || cmd === 'mailsend') {
    if (!gmailConfigured()) return reply('📧 Gmail is not set up (optional). Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN in Render — see tools/gmail-auth.mjs.')
    try {
      if (cmd === 'mail') {
        const q = rawArgs.trim() || 'in:inbox'
        lastMail = await listMail({ q, max: 10 })
        if (!lastMail.length) return reply('📭 No mail found.')
        return reply(`*📧 ${q}*\n\n` + lastMail.map((m, i) => `${i + 1}. ${m.unread ? '🔵' : '⚪'} *${clip(m.subject, 60)}*\n   ${clip(m.from, 50)} — ${m.ts ? formatPkt(m.ts) : ''}\n   ${clip(m.snippet, 100)}`).join('\n\n') + '\n\nOpen one: +MailRead <No>')
      }
      if (cmd === 'mailread') {
        const m = lastMail[(parseInt(args[0], 10) || 0) - 1]
        if (!m) return reply('Use +Mail first, then +MailRead <No from the list>.')
        const full = await getMail(m.id)
        return reply(`*${full.subject}*\nFrom: ${full.from}\nTo: ${full.to}\n${full.date}\n\n${clip(full.body || full.snippet, 6000)}`)
      }
      if (cmd === 'mailsummary') {
        const q = rawArgs.trim() || 'in:inbox newer_than:2d'
        const list = await listMail({ q, max: 12 })
        if (!list.length) return reply('📭 No mail found for that.')
        lastMail = list
        const digest = list.map((m, i) => `#${i + 1} From: ${m.from}\nSubject: ${m.subject}\n${clip((m.body || m.snippet).replace(/\s+/g, ' '), 700)}`).join('\n\n---\n\n')
        const ans = await callModel([
          { role: 'system', content: 'You summarise e-mails for a busy person. For each important mail give one short line (who, what, any action or deadline). Skip obvious spam/newsletters in one combined line. Plain text, reply in the language of the user ("Roman Urdu" stays Roman Urdu if asked in it), no markdown tables.' },
          { role: 'user', content: `Summarise these e-mails (search: ${q}):\n\n${digest}` },
        ], { timeout: 60_000 })
        return reply(`*📧 Summary (${list.length} mails)*\n\n${ans}`)
      }
      if (cmd === 'mailsend') {
        const parts = rawArgs.split('|').map((x) => x.trim())
        if (parts.length < 3 || !parts[0] || !parts[2]) return reply('Usage: +MailSend someone@example.com | subject | the text of the mail')
        await sendMail({ to: parts[0], subject: parts[1], body: parts.slice(2).join(' | ') })
        return reply(`✅ Mail sent to ${parts[0]}.`)
      }
    } catch (e) { return reply(`❌ ${e?.message || e}`) }
  }
  return undefined
}

const HELP =
  '*🛰️ Messenger control room*\n\n' +
  '• `+<command>` — runs on your *main* WhatsApp (e.g. `+ChatGPT hello`, `+ShowNow`, `+News`, `+Schedule …`)\n' +
  '• `+Dev <No|number> <command>` — the same on a linked device (`+Dev 1 ShowNow`)\n' +
  '• `+Devices` — linked devices\n' +
  '• `+Chats [N]` — latest chats · `+Read <number|name> [N]` — read a chat\n' +
  '• `+Send <number> <text>` — send a WhatsApp message\n' +
  '• `+Mail [search]` · `+MailRead <No>` · `+MailSummary [search]` · `+MailSend to | subject | text`\n' +
  '• `+Help <command>` — help of a normal bot command\n\n' +
  'Add `+Dev 1` in front of `+Chats`, `+Read`, `+Send` to use a linked device.'

// ─── one incoming Messenger message ──────────────────────────────────
const ADMINS = new Set(csv(process.env.ASADMD_FB_ADMINS))
const THREADS = new Set(csv(process.env.ASADMD_FB_THREADS))
const seen = new Set()
const stamps = []

async function resolveTarget(getMainSock, token) {
  // returns { sock, owner, ownJid, device? } or an error string
  if (token === undefined) {
    const s = getMainSock()
    if (!s?.user) return 'The main WhatsApp is offline right now.'
    return { kind: 'main', sock: s, owner: 'main', ownJid: jidNormalizedUser(s.user.id) }
  }
  const rows = (await listDeviceRows()).filter((r) => r.status === 'pending' || r.status === 'linked')
  let row = null
  if (/^\d{1,2}$/.test(token)) row = rows[parseInt(token, 10) - 1]
  else { const d = normalizePhone(token); row = rows.find((r) => r.phone === d) }
  if (!row) return `No such linked device "${token}". Send +Devices to see them.`
  const s = getDeviceSock(row.phone)
  if (!s?.user) return `Device +${row.phone} is offline right now.`
  return { kind: 'device', phone: row.phone, sock: s, owner: row.phone, ownJid: jidNormalizedUser(s.user.id) }
}

async function onMessage(getMainSock, ev) {
  const body = String(ev.body || '').trim()
  if (!body || sentIds.has(ev.messageID) || seen.has(ev.messageID)) return
  if (THREADS.size && !THREADS.has(String(ev.threadID))) return
  let text = toCanonical(body)
  if (!text || text[0] !== '+') return
  if (ADMINS.size && !ADMINS.has(String(ev.senderID))) return
  seen.add(ev.messageID); if (seen.size > 500) seen.delete(seen.values().next().value)

  // never more than 40 commands a minute (Facebook dislikes machine-gun accounts)
  const now = Date.now()
  while (stamps.length && now - stamps[0] > 60_000) stamps.shift()
  if (stamps.length >= 40) return
  stamps.push(now)

  const threadID = String(ev.threadID)
  const reply = (t) => say(threadID, t, ev.messageID)
  try { api.markAsRead?.(threadID, true, () => {}) } catch { /* ignore */ }
  await sleep(400 + Math.random() * 900) // look a little less like a machine

  let tokens = text.split(/\s+/)
  let devToken
  if (/^\+dev$/i.test(tokens[0])) {
    devToken = tokens[1]
    if (!devToken || !tokens[2]) return reply('Usage: +Dev <No|number> <command>   e.g. +Dev 1 ShowNow')
    tokens = tokens.slice(2)
    if (tokens[0][0] !== '+') tokens[0] = '+' + tokens[0]
    text = tokens.join(' ')
  }
  const cmd = tokens[0].slice(1).toLowerCase()
  const args = tokens.slice(1)
  const rawArgs = text.replace(/^\S+\s*/, '')

  if (cmd === 'help' && !args.length) return reply(HELP)

  const target = await resolveTarget(getMainSock, devToken)
  if (typeof target === 'string') return reply(`⚠️ ${target}`)

  const ctx = { sock: target.sock, owner: target.owner, say: reply }
  const mine = await ownCommands(ctx, cmd, args, rawArgs)
  if (mine) return

  // everything else: the normal bot command, with its answer redirected to this Messenger chat
  const m = {
    key: { remoteJid: target.ownJid, fromMe: true, id: `FB${ev.messageID || Date.now()}`.slice(0, 40) },
    message: { conversation: text },
    messageTimestamp: Math.floor(Date.now() / 1000),
    pushName: 'Messenger',
  }
  const proxy = bridgeSock(target.sock, target.ownJid, threadID, ev.messageID)
  if (target.kind === 'device') await handleDeviceCommand(target.phone, proxy, m, text)
  else await handleCommand(proxy, m, text, { self: true })
}

// ─── start ───────────────────────────────────────────────────────────
export function startFbControl({ getMainSock }) {
  if (!(process.env.ASADMD_FB_COOKIES || '').trim()) return // feature off: no log noise
  connect(getMainSock, 0).catch((e) => console.log(`[messenger] could not start: ${e?.message || e}`))
}

async function connect(getMainSock, attempt) {
  let appState
  try { appState = loadCookies() } catch (e) { console.log(`[messenger] ASADMD_FB_COOKIES is not usable: ${e?.message || e}`); return }
  const fca = await loadFca()
  if (!fca) { console.log('[messenger] no Messenger library installed (tried @dongdev/fca-unofficial, fca-unofficial, ws3-fca). Set ASADMD_FCA_PACKAGE or add one to package.json.'); return }

  const retry = (why) => {
    const wait = Math.min(60_000 * 2 ** attempt, 30 * 60_000)
    if (attempt >= 6) { console.log(`[messenger] giving up (${why}). Probably the cookies expired: put fresh ones in ASADMD_FB_COOKIES.`); return }
    console.log(`[messenger] ${why} — retrying in ${Math.round(wait / 60000)} min`)
    setTimeout(() => connect(getMainSock, attempt + 1).catch(() => {}), wait).unref?.()
  }

  fca.login({ appState }, { logLevel: 'silent', forceLogin: true, selfListen: true, listenEvents: true, autoMarkRead: false, online: false }, (err, a) => {
    if (err || !a) { retry(`login failed (${err?.error || err?.message || 'no answer'})`); return }
    api = a
    attempt = 0
    try { api.setOptions({ listenEvents: true, selfListen: true, logLevel: 'silent', online: false }) } catch { /* older forks */ }
    const me = api.getCurrentUserID?.()
    console.log(`[messenger] ✅ control room online as ${me} (${fca.name})${ADMINS.size ? ` — ${ADMINS.size} admin(s)` : ' — OPEN to everyone in the chats (set ASADMD_FB_ADMINS to restrict)'}`)
    let stop = null
    try {
      stop = api.listenMqtt((e, ev) => {
        if (e) {
          try { stop?.() } catch { /* ignore */ }
          return retry(`connection lost (${e?.error || e?.message || e})`)
        }
        if (!ev || (ev.type !== 'message' && ev.type !== 'message_reply')) return
        onMessage(getMainSock, ev).catch((x) => console.log(`[messenger] command error: ${x?.message || x}`))
      })
    } catch (x) { retry(`could not listen (${x?.message || x})`) }
  })
}
