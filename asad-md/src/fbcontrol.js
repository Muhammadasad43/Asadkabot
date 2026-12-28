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
//   +TakeGroupID                  this chat's thread id, name, members (+ids) and admins — to fill the two variables above
//   +ChangePrefix <symbols>       change the bot's command prefix (1-3 symbols, no letters/spaces/quotes); saved to Postgres + Telegram
//   +BotDisconnect                switch ONLY this Messenger part off (asks first); WhatsApp/Gmail keep running
//   +Mail / +MailRead N / +MailSummary [query] / +MailSend to | subject | text   (needs the Gmail variables)

import fs from 'node:fs'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { jidNormalizedUser } from '@whiskeysockets/baileys'
import { handleCommand } from './commands.js'
import { handleDeviceCommand, getDeviceSock, listDeviceRows } from './devices.js'
import { toCanonical, applyPrefix, getPrefix, setPrefix, validatePrefix } from './settings.js'
import { bootRestore } from './sync.js'
import { pool } from './store.js'
import { secretGet, secretSet, plainGet, plainSet, stateClear } from './fbstate.js'
import { normalizePhone, formatPkt } from './schedule.js'
import { listChats, getRecent } from './recent.js'
import { callModel } from './chatgpt.js'
import { gmailConfigured, listMail, getMail, sendMail } from './gmail.js'

const require = createRequire(import.meta.url)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const csv = (v) => String(v || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean)
const userPart = (j) => String(j || '').split('@')[0].split(':')[0]

const rawEnv = () => (process.env.ASADMD_FB_COOKIES || '').trim()
const envHash = () => crypto.createHash('sha256').update(rawEnv()).digest('hex').slice(0, 24)

function normalizeCookies(list) {
  // the library wants { key, value, domain, path, … }
  return list.map((c) => ({ key: c.key || c.name, value: c.value, domain: c.domain || 'facebook.com', path: c.path || '/', hostOnly: !!c.hostOnly, creation: c.creation || new Date().toISOString(), lastAccessed: c.lastAccessed || new Date().toISOString() }))
}

function checkCookies(list) {
  const has = (n) => list.some((c) => (c.key || c.name) === n && c.value)
  if (!has('c_user')) throw new Error('the c_user cookie is missing')
  if (!has('xs')) throw new Error('the xs cookie is missing (without it Facebook never logs in — copy the full fbstate again)')
  return list
}

function loadCookies() {
  let raw = rawEnv()
  if (!raw) return null
  if (!raw.startsWith('[') && !raw.startsWith('{')) { try { raw = Buffer.from(raw, 'base64').toString('utf8') } catch { /* not base64 */ } }
  const data = JSON.parse(raw)
  const list = Array.isArray(data) ? data : data.cookies || data.appState
  if (!Array.isArray(list)) throw new Error('not a cookie list (expected [{"key":"c_user","value":"…"}, …])')
  return normalizeCookies(checkCookies(list))
}

// the library is loaded with require() (like the working project does) and every failure is printed
let fcaCache = null
async function loadFca() {
  if (fcaCache) return fcaCache
  const names = [process.env.ASADMD_FCA_PACKAGE, '@dongdev/fca-unofficial', 'fca-unofficial', 'ws3-fca'].filter(Boolean)
  const problems = []
  for (const n of names) {
    try {
      let mod
      try { mod = require(n) } catch (e) {
        if (e?.code === 'MODULE_NOT_FOUND' && String(e.message).includes(`'${n}'`)) throw e
        mod = await import(n) // an ES-module-only build: require() cannot load it
      }
      const login = typeof mod === 'function' ? mod : mod.login || mod.default?.login || (typeof mod.default === 'function' ? mod.default : null)
      if (typeof login === 'function') { fcaCache = { login, name: n }; return fcaCache }
      problems.push(`${n}: loaded but has no login function`)
    } catch (e) { problems.push(`${n}: ${String(e?.message || e).split('\n')[0]}`) }
  }
  throw new Error('no Messenger library could be loaded — ' + problems.join(' | '))
}


// ─── every status line goes to the server log AND (so problems can be seen without Render) to your WhatsApp ───
// Set ASADMD_FB_WA_LOGS=0 to stop the WhatsApp copies once everything works.
const waQueue = []
let waTimer = null
let waTries = 0
function flog(msg) {
  console.log(`[messenger] ${msg}`)
  if (String(process.env.ASADMD_FB_WA_LOGS ?? '1') === '0') return
  waQueue.push(`${new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Karachi' })} ${String(msg).slice(0, 700)}`)
  while (waQueue.length > 40) waQueue.shift()
  scheduleWa(3000)
}
function scheduleWa(ms) {
  if (waTimer || !waQueue.length) return
  waTimer = setTimeout(async () => {
    waTimer = null
    try {
      const sock = lastGetMain?.()
      if (!sock?.user) throw new Error('WhatsApp not connected yet')
      const lines = waQueue.splice(0, waQueue.length)
      try {
        await sock.sendMessage(jidNormalizedUser(sock.user.id), { text: `📡 *Messenger control room*\n\n${lines.join('\n\n')}` })
        waTries = 0
      } catch (e) { waQueue.unshift(...lines); throw e }
    } catch (e) {
      if (++waTries > 120) { waQueue.length = 0; waTries = 0; return } // ~20 min without WhatsApp: give up on these lines
      scheduleWa(10_000)
    }
  }, ms)
  waTimer.unref?.()
}

// ─── talking to Messenger ────────────────────────────────────────────
let api = null
const sentIds = new Set()
const lastReplyAt = new Map()

function fbSend(msg, threadID, replyTo) {
  return new Promise((resolve) => {
    try {
      api.sendMessage(msg, threadID, (err, info) => {
        if (err) { flog(`send failed: ${err?.error || err?.message || err}`); return resolve(null) }
        if (info?.messageID) { sentIds.add(info.messageID); if (sentIds.size > 300) sentIds.delete(sentIds.values().next().value) }
        resolve(info)
      }, replyTo)
    } catch (e) { flog(`send failed: ${e?.message || e}`); resolve(null) }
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
    } catch (e) { flog(`could not deliver a reply: ${e?.message || e}`) }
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
  '• `+TakeGroupID` — this chat\'s ID, members and admins · `+ChangePrefix <symbols>` · `+BotDisconnect` — switch Messenger off\n' +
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
  if (stopped || !api) return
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
  const reply = (t) => say(threadID, applyPrefix(String(t ?? '')), ev.messageID)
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
  if (cmd === 'takegroupid' && devToken === undefined) return cmdTakeGroupID(ev, reply)
  if (cmd === 'changeprefix' && devToken === undefined) return cmdChangePrefix(rawArgs, reply)
  if (cmd === 'botdisconnect' && devToken === undefined) return cmdBotDisconnect(ev, args, reply)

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

// ─── group info / prefix / disconnect ───────────────────────────────
const cb = (fn, ...a) => new Promise((res) => { try { fn(...a, (err, d) => res(err ? null : d)) } catch { res(null) } })

async function cmdTakeGroupID(ev, reply) {
  const threadID = String(ev.threadID)
  const info = api?.getThreadInfo ? await cb(api.getThreadInfo.bind(api), threadID) : null
  const ids = (info?.participantIDs || []).map(String)
  const names = new Map()
  for (const u of info?.userInfo || []) if (u?.id) names.set(String(u.id), u.name || u.fullName || '')
  const missing = ids.filter((x) => !names.get(x))
  if (missing.length && api?.getUserInfo) {
    const ui = await cb(api.getUserInfo.bind(api), missing)
    for (const [id, u] of Object.entries(ui || {})) names.set(String(id), u?.name || u?.fullName || '')
  }
  const admins = (info?.adminIDs || []).map((a) => String(typeof a === 'object' ? a.id : a))
  const nm = (id) => names.get(id) || '(name unknown)'
  const isGroup = info ? (info.isGroup ?? ids.length > 2) : !!ev.isGroup
  let out = `*🆔 ${isGroup ? 'Group' : 'Chat'} details*\n\n` +
    `Name: ${info?.threadName || info?.name || (isGroup ? '(no group name)' : '(private chat)')}\n` +
    `Thread ID: ${threadID}\n` +
    `Members: ${ids.length || '?'}\n` +
    `Your ID (the sender of this command): ${ev.senderID} — ${nm(String(ev.senderID))}\n`
  out += `\n*Admins (${admins.length}):*\n` + (admins.length ? admins.map((a) => `• ${nm(a)} — ${a}`).join('\n') : '(none reported)')
  out += `\n\n*Members:*\n` + (ids.length ? ids.map((x, i) => `${i + 1}. ${nm(x)} — ${x}`).join('\n') : '(Facebook did not give the member list)')
  out += `\n\nUse these in Render:\nASADMD_FB_THREADS=${threadID}\nASADMD_FB_ADMINS=${[...new Set([...admins, String(ev.senderID)])].join(',')}`
  return reply(out)
}

async function cmdChangePrefix(rawArgs, reply) {
  const v = rawArgs.trim()
  if (!v) return reply(`Current prefix: *${getPrefix()}*\nUsage: +ChangePrefix <1-3 symbols>   e.g. +ChangePrefix !\nAllowed: ! # $ % & + , - . / : ; = ? ^ |  (no letters, digits, spaces or quotes). +ResetPrefix always brings back +.`)
  if (/\s/.test(v)) return reply('⚠️ A prefix cannot contain spaces.')
  const ok = validatePrefix(v)
  if (!ok) return reply('⚠️ A prefix must be 1 to 3 symbols from:  ! # $ % & + , - . / : ; = ? ^ |\nLetters, digits, spaces and quotes (\' " ` “ ”) are not allowed.')
  const saved = await setPrefix(ok)
  return reply(`✅ Command prefix is now *${ok}* (for WhatsApp and Messenger).\nExample: ${ok}Help\n${saved ? 'Saved to Postgres and the Telegram backup.' : '⚠️ Could not save it to Postgres; it is kept on the disk/Telegram copy and active now.'}\nForgot it? Send *+ResetPrefix* — that always works.`)
}

const pendingDisconnect = new Map()
async function cmdBotDisconnect(ev, args, reply) {
  const key = `${ev.threadID}:${ev.senderID}`
  const yes = /^(yes|confirm|haan|han|ok)$/i.test(args[0] || '')
  const until = pendingDisconnect.get(key)
  if (!yes || !until || until < Date.now()) {
    pendingDisconnect.set(key, Date.now() + 60_000)
    return reply('⚠️ This switches the *Facebook Messenger control room OFF* (WhatsApp and Gmail keep running) and deletes the saved Facebook login.\n\nTo really do it, send *+BotDisconnect yes* within 60 seconds. Anything else cancels.')
  }
  pendingDisconnect.delete(key)
  await reply('✅ Disconnecting the Messenger part now. Saved Facebook login deleted.\n\nTo switch it on again: put FRESH cookies in the Render variable ASADMD_FB_COOKIES (different from the current ones) and redeploy. The old cookies will not log in again by themselves.')
  await sleep(1500)
  await shutdownMessenger(true)
}

// ─── one copy only: a lease row in Postgres ─────────────────────────
// A redeploy starts the new copy while the old one still runs. Only the copy holding the lease talks to Facebook.
const INSTANCE = crypto.randomBytes(6).toString('hex')
const LEASE_MS = 75_000
let leaseTimer = null
let haveLease = false

async function leaseTry() {
  await pool.query('CREATE TABLE IF NOT EXISTS asadmd_fb_lease (id INT PRIMARY KEY, owner TEXT NOT NULL, until_ms BIGINT NOT NULL)')
  const r = await pool.query(
    `INSERT INTO asadmd_fb_lease (id, owner, until_ms) VALUES (1, $1, $2)
     ON CONFLICT (id) DO UPDATE SET owner = EXCLUDED.owner, until_ms = EXCLUDED.until_ms
     WHERE asadmd_fb_lease.owner = $1 OR asadmd_fb_lease.until_ms < $3
     RETURNING owner`,
    [INSTANCE, Date.now() + LEASE_MS, Date.now()]
  )
  return (r.rowCount || 0) > 0 || r.rows.length > 0
}

async function acquireLease(isStopped) {
  let told = false
  for (;;) {
    if (isStopped()) return false
    try {
      if (await leaseTry()) { haveLease = true; break }
      if (!told) { flog('another copy of the bot is still running — waiting for it to leave (only one may use the Facebook login)'); told = true }
      await sleep(10_000)
    } catch (e) {
      flog(`could not check the one-copy lock (${String(e?.message || e).slice(0, 100)}) — continuing without it`)
      return true
    }
  }
  clearInterval(leaseTimer)
  leaseTimer = setInterval(async () => {
    try {
      if (!(await leaseTry())) {
        haveLease = false
        flog('another copy took over — this copy stops using Facebook')
        stopConnection()
        acquireLease(isStopped).then((ok) => { if (ok && !isStopped()) connect(lastGetMain, 0, false).catch(() => {}) }).catch(() => {})
      }
    } catch { /* database hiccup: keep going, the lease is still ours until it expires */ }
  }, 25_000)
  leaseTimer.unref?.()
  return true
}

async function releaseLease() {
  clearInterval(leaseTimer); leaseTimer = null
  if (!haveLease) return
  haveLease = false
  try { await Promise.race([pool.query('UPDATE asadmd_fb_lease SET until_ms = 0 WHERE id = 1 AND owner = $1', [INSTANCE]), sleep(3000)]) } catch { /* ignore */ }
}

// ─── start / connect ─────────────────────────────────────────────────
let started = false
let stopped = false
let stopListen = null
let retryTimer = null
let saveTimer = null
let lastGetMain = null

function stopConnection() {
  try { stopListen?.() } catch { /* ignore */ }
  stopListen = null
  clearTimeout(retryTimer); retryTimer = null
  clearInterval(saveTimer); saveTimer = null
  api = null
}

async function shutdownMessenger(wipe) {
  stopped = true
  stopConnection()
  if (wipe) {
    try {
      await plainSet('fb_disabled', envHash(), 'fb-disconnect')
      await stateClear(['fb_appstate'], 'fb-disconnect')
    } catch (e) { flog(`could not clear the saved login: ${e?.message || e}`) }
  }
  await releaseLease()
  flog(`control room ${wipe ? 'disconnected (+BotDisconnect), saved login deleted' : 'stopped'}`)
}

export function startFbControl({ getMainSock }) {
  if (started) return
  started = true
  lastGetMain = getMainSock
  const len = rawEnv().length
  flog(`ASADMD_FB_COOKIES: ${len} characters${len ? '' : ' — Messenger control room is OFF (variable missing or empty)'}`)
  if (!len) return
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { stopped = true; stopConnection(); releaseLease() })
  boot(getMainSock).catch((e) => flog(`could not start: ${e?.message || e}`))
}

async function boot(getMainSock) {
  try { await bootRestore() } catch { /* the rest of the bot reports it */ }
  const off = await plainGet('fb_disabled')
  if (off && off === envHash()) {
    flog('switched off by +BotDisconnect — it stays off until ASADMD_FB_COOKIES is replaced with fresh cookies')
    return
  }
  if (!(await acquireLease(() => stopped))) return
  await connect(getMainSock, 0, false)
}

// tell every group the account is in (or only ASADMD_FB_THREADS, if set) that the bot is online — once per start
let announced = false
async function announceOnline() {
  if (announced || !api?.getThreadList) return
  announced = true
  try {
    const list = (await cb(api.getThreadList.bind(api), 100, null, ['INBOX'])) || []
    let groups = list.filter((t) => t && (t.isGroup || (t.participantIDs || []).length > 2)).map((t) => String(t.threadID))
    if (THREADS.size) groups = groups.filter((id) => THREADS.has(id))
    for (const id of THREADS) if (!groups.includes(id)) groups.push(id)
    groups = groups.slice(0, 60)
    flog(`announcing "connected" in ${groups.length} group(s)`)
    for (const id of groups) {
      if (stopped || !api) return
      await say(id, applyPrefix(`✅ Asad MD connected successfully.\nSend +Help to see the commands.`))
      await sleep(2000 + Math.random() * 2000)
    }
  } catch (e) { flog(`could not announce: ${e?.message || e}`) }
}

async function saveState() {
  try {
    const st = api?.getAppState?.()
    if (!Array.isArray(st) || !st.some((c) => c.key === 'c_user') || !st.some((c) => c.key === 'xs')) return
    await secretSet('fb_appstate', { envHash: envHash(), at: Date.now(), state: st }, 'fb-login')
  } catch (e) { flog(`could not save the login state: ${e?.message || e}`) }
}

async function connect(getMainSock, attempt, forceEnv) {
  if (stopped) return
  let appState = null
  let source = 'env'
  if (!forceEnv) {
    // a login saved after an earlier run is fresher than the variable — unless the variable was replaced since
    const saved = await secretGet('fb_appstate')
    if (saved?.envHash === envHash() && Array.isArray(saved.state) && saved.state.some((c) => c.key === 'xs')) { appState = saved.state; source = 'saved' }
  }
  if (!appState) {
    try { appState = loadCookies() } catch (e) { flog(`ASADMD_FB_COOKIES is not usable: ${e?.message || e}`); return }
  }
  let fca
  try { fca = await loadFca() } catch (e) { flog(`${e?.message || e}\n[messenger] fix: look at the Render BUILD log for "[build] Messenger library" (the Dockerfile installs it in its own step), or set ASADMD_FCA_PACKAGE`); return }

  const retry = (why, nextForceEnv = false) => {
    if (stopped) return
    const wait = Math.min(60_000 * 2 ** attempt, 30 * 60_000)
    if (attempt >= 6) { flog(`giving up (${why}). Probably the cookies expired: put fresh ones in ASADMD_FB_COOKIES.`); return }
    flog(`${why} — retrying in ${Math.round(wait / 60000)} min`)
    clearTimeout(retryTimer)
    retryTimer = setTimeout(() => connect(getMainSock, attempt + 1, nextForceEnv).catch(() => {}), nextForceEnv ? 5000 : wait)
    retryTimer.unref?.()
  }

  flog(`logging in with the ${source === 'saved' ? 'saved login' : 'cookies from ASADMD_FB_COOKIES'} (${fca.name})…`)
  fca.login({ appState }, { logLevel: 'silent', forceLogin: true, selfListen: true, listenEvents: true, autoMarkRead: false, online: false }, (err, a) => {
    if (stopped) return
    if (err || !a) { retry(`login failed (${(err && (err.error || err.message || JSON.stringify(err))) ? String(err.error || err.message || JSON.stringify(err)).slice(0, 300) : 'no answer'})`, source === 'saved'); return }
    api = a
    attempt = 0
    try { api.setOptions({ listenEvents: true, selfListen: true, logLevel: 'silent', online: false }) } catch { /* older forks */ }
    const me = api.getCurrentUserID?.()
    flog(`✅ control room online as ${me} (${fca.name})${ADMINS.size ? ` — ${ADMINS.size} admin(s)` : ' — OPEN to everyone in the chats (set ASADMD_FB_ADMINS to restrict)'}`)
    saveState()
    announceOnline()
    clearInterval(saveTimer)
    saveTimer = setInterval(saveState, 6 * 3600_000)
    saveTimer.unref?.()
    try {
      stopListen = api.listenMqtt((e, ev) => {
        if (stopped) return
        if (e) {
          try { stopListen?.() } catch { /* ignore */ }
          return retry(`connection lost (${e?.error || e?.message || e})`)
        }
        if (!ev || (ev.type !== 'message' && ev.type !== 'message_reply')) return
        onMessage(getMainSock, ev).catch((x) => flog(`command error: ${x?.message || x}`))
      })
    } catch (x) { retry(`could not listen (${x?.message || x})`) }
  })
}
