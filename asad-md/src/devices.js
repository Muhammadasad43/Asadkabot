// src/devices.js — secondary WhatsApp accounts linked via +LinkDevice.
//
// Each linked device is its OWN WhatsApp connection (its own socket, its own
// login, its own message archive). Asad never sees their content — he can
// only link a new number (with that person's own participation: THEY enter
// the pairing code on THEIR phone) and delink one later to free memory.
//
// Tables (separate from Asad's own asadmd_auth / asadmd_messages):
//   asadmd_devices        — one row per linked number: status, name, settings
//   asadmd_device_auth    — login keys, namespaced by phone number
//   asadmd_device_messages — their saved messages (content gzip-compressed)

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import pino from 'pino'
import makeWASocket, {
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  jidNormalizedUser,
  normalizeMessageContent,
  initAuthCreds,
  proto,
} from '@whiskeysockets/baileys'
import {
  restoreDevices, devSaveMessage, devGetById, devMarkDeleted, devGetAll, devWipeMessages, devCounts,
  devList, devGet, devUpsertPending, devPatch, devAuthGet, devAuthSet, devAuthDel, devAuthWipe,
} from './devstore.js'
import { getLiveWaVersion } from './wa-version.js'
import { persistDevicesNow } from './devstore.js'
import { tgBackupNow } from './tgbackup.js'
import { normalizePhone, formatPkt, cmdSchedule, cmdScheduleList, cmdUnschedule, purgeSchedulesFor } from './schedule.js'
import { downloadVoice, downloadPhoto, saveVideoLater, wantsVideo, downloadViewOnce, labelMedia, unwrapMessage, flattenMessage, viewOnceExtension } from './media.js'
import { messageText, findContextInfo, numberRegex } from './handlers.js'
import { cmdChatGPT } from './chatgpt.js'
import { recordRecent, findRecentById } from './recent.js'
import { vaultForward } from './vault.js'
import { cmdAutoReply, autoreplyObserve } from './autoreply.js'
import {
  cmdTakeGroupID, cmdConvo, cmdStopConvo, cmdConvoList,
  consumeConvoUpload, purgeConvosFor, CONVO_STRICT_RE,
} from './convo.js'

const logger = pino({ level: 'silent' })
// the small line at the end: ASADMD_SEP_PAD = number of leading spaces (move it left/right)
const SEPARATOR = ' '.repeat(Number.isFinite(Number(process.env.ASADMD_SEP_PAD)) && process.env.ASADMD_SEP_PAD !== undefined && process.env.ASADMD_SEP_PAD !== '' ? Number(process.env.ASADMD_SEP_PAD) : 17) + '─────────'

const MAX_DEVICES = (() => {
  const n = Number(process.env.ASADMD_MAX_DEVICES)
  return Number.isInteger(n) && n > 0 ? n : 3
})()

// ─── storage: LOCAL FIRST (see devstore.js) ───────────────────────────────
// Everything below works on the server disk / memory. Neon and Telegram only get copies
// (at shutdown, redeploy, the safety sync and the Telegram backup timer).

// Saved messages live on the server disk at once; a copy goes to Telegram (encrypted) soon after new ones arrive,
// at most once per ASADMD_DEVICE_BACKUP_MIN minutes (default 15) — not only at the slow 2-hour timer.
const DEVICE_BACKUP_MIN = Number(process.env.ASADMD_DEVICE_BACKUP_MIN ?? 15)
let deviceBackupTimer = null
function scheduleDeviceBackup() {
  if (deviceBackupTimer || !(DEVICE_BACKUP_MIN > 0)) return
  deviceBackupTimer = setTimeout(async () => {
    deviceBackupTimer = null
    try { persistDevicesNow(); await tgBackupNow('devices') } catch { /* best effort */ }
  }, DEVICE_BACKUP_MIN * 60_000)
  deviceBackupTimer.unref?.()
}

async function deviceSaveMessage(phone, msg) {
  await restoreDevices()
  devSaveMessage(phone, msg)
  scheduleDeviceBackup()
}
async function deviceGetById(phone, id) {
  await restoreDevices()
  return devGetById(phone, id)
}
async function deviceMarkDeleted(phone, id) {
  await restoreDevices()
  devMarkDeleted(phone, id)
}
export async function deviceGetAll(phone) {
  await restoreDevices()
  return devGetAll(phone)
}
async function deviceWipeMessages(phone) {
  await restoreDevices()
  devWipeMessages(phone)
}

// ─── per-device Baileys auth state ───────────────────────────────────────
function serialize(value) {
  return JSON.parse(JSON.stringify(value, (k, v) => {
    if (v instanceof Uint8Array) return { __buf: Buffer.from(v).toString('base64') }
    if (v && v.type === 'Buffer' && Array.isArray(v.data)) return { __buf: Buffer.from(v.data).toString('base64') }
    return v
  }))
}
function deserialize(value) {
  return JSON.parse(JSON.stringify(value), (k, v) =>
    v && typeof v === 'object' && typeof v.__buf === 'string' ? Buffer.from(v.__buf, 'base64') : v
  )
}
const authKey = (phone, type, id) => `${phone}::${type}::${id}`
const credsKey = (phone) => `${phone}::creds`

async function useDeviceAuthState(phone) {
  await restoreDevices()
  const stored = devAuthGet(credsKey(phone))
  const creds = stored ? deserialize(stored) : initAuthCreds()

  const state = {
    creds,
    keys: {
      get: async (type, ids) => {
        const result = {}
        for (const id of ids || []) {
          const raw = devAuthGet(authKey(phone, type, id))
          if (raw === null || raw === undefined) continue
          let val = deserialize(raw)
          if (type === 'app-state-sync-key' && val) val = proto.Message.AppStateSyncKeyData.fromObject(val)
          result[id] = val
        }
        return result
      },
      set: async (data) => {
        for (const type of Object.keys(data || {})) {
          for (const id of Object.keys(data[type] || {})) {
            const value = data[type][id]
            const k = authKey(phone, type, id)
            if (value === null || value === undefined) devAuthDel(k)
            else devAuthSet(k, serialize(value))
          }
        }
      },
    },
  }
  const saveCreds = async () => { devAuthSet(credsKey(phone), serialize(state.creds)) }
  return { state, saveCreds }
}

async function wipeDeviceAuth(phone) {
  await restoreDevices()
  devAuthWipe(phone)
}

// ─── device settings (name / save-all-groups) ────────────────────────────
export async function getDeviceRow(phone) {
  await restoreDevices()
  return devGet(phone)
}
export async function listDeviceRows() {
  await restoreDevices()
  return devList()
}
async function setDeviceStatus(phone, status) { devPatch(phone, { status }) }
async function setDeviceName(phone, name) { devPatch(phone, { name }) }
async function setDeviceSaveAll(phone, on) { devPatch(phone, { save_all_groups: on ? 1 : 0 }) }

// ─── live sockets ─────────────────────────────────────────────────────
const live = new Map() // phone -> { sock }
const isNonInboxJid = (jid) =>
  jid.endsWith('@g.us') || jid.endsWith('@newsletter') || /^120363/.test(jid) ||
  jid.endsWith('@broadcast') || jid === 'status@broadcast'

function pnOf(...jids) {
  for (const j of jids) if (j && String(j).endsWith('@s.whatsapp.net')) return String(j).split('@')[0]
  return null
}

const nameRegexFor = (name) =>
  name
    ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![\\p{L}\\p{N}])`, 'iu')
    : null

function whyAboutDevice(sock, inner, ownName) {
  const pn = String(sock.user?.id || '').split(':')[0]
  const mine = new Set([pn, String(sock.user?.lid || '').split(':')[0]].filter(Boolean))
  const reasons = []
  const ctx = findContextInfo(inner)
  if (Array.isArray(ctx?.mentionedJid) && ctx.mentionedJid.some((j) => mine.has(String(j).split('@')[0]))) {
    reasons.push('mention')
  }
  if (ctx?.participant && ctx.quotedMessage && mine.has(String(ctx.participant).split('@')[0])) {
    reasons.push('reply')
  }
  const text = messageText(inner)
  if (text) {
    const nameRe = nameRegexFor(ownName)
    if (nameRe && nameRe.test(text)) reasons.push('name')
    const re = numberRegex(pn)
    if (re && re.test(text.replace(/[\s\-()]/g, ''))) reasons.push('number')
  }
  return reasons
}

const chatNameCache = new Map()
async function chatNameFor(sock, jid) {
  const hit = chatNameCache.get(jid)
  if (hit && Date.now() - hit.at < 3600000) return hit.name
  let name = null
  try {
    if (!jid.endsWith('@newsletter')) name = (await sock.groupMetadata(jid))?.subject || null
  } catch { /* no access */ }
  if (!name) name = jid.endsWith('@newsletter') ? 'Channel' : 'Group'
  chatNameCache.set(jid, { name, at: Date.now() })
  return name
}

async function handleDeviceUpsert(phone, sock, row, messages) {
  const fresh = await getDeviceRow(phone) // settings can change live
  const ownName = fresh?.name || row.name
  const saveAll = !!(fresh?.save_all_groups ?? row.save_all_groups)

  for (let m of messages || []) {
    try {
      if (!m?.key || m.key.fromMe) continue
      const jid = m.key.remoteJid
      if (!jid || jid === 'status@broadcast') continue
      if (jid.endsWith('@newsletter')) continue // channels: never, for anyone

      const nonInbox = isNonInboxJid(jid)
      if (!m.message) continue // empty envelope (view-once key withheld) — skip for devices

      if (await deviceGetById(phone, m.key.id)) continue

      const proto_ = m.message?.protocolMessage
      if (proto_ && (proto_.type === 0 || proto_.type === 'REVOKE')) {
        if (proto_.key?.id) await deviceMarkDeleted(phone, proto_.key.id)
        continue
      }

      m = flattenMessage(m) // forwarded / wrapped items: put the real content at the top
      const { inner, viewOnce } = unwrapMessage(m.message)
      if (!inner) continue

      let reasons = []
      if (nonInbox) {
        if (!saveAll) {
          reasons = whyAboutDevice(sock, inner, ownName)
          if (reasons.length === 0) continue
        } else {
          reasons = ['all']
        }
      }
      const chat_kind = nonInbox ? 'group' : 'private'
      const chat_name = nonInbox ? await chatNameFor(sock, jid) : null
      const sender_jid = m.key.participant || jid
      const sender_name = m.pushName || sender_jid.split('@')[0]
      const timestamp = Number(m.messageTimestamp) * 1000

      // copy any media into the owner's own chat right away
      vaultForward(sock, m, { from: sender_name, chat: nonInbox ? chat_name : '', ts: timestamp, isGroup: nonInbox, owner: phone })

      let msgType, content, media_path = null
      let refReason = null
      let queueVideo = false
      if (viewOnce) {
        const r = labelMedia(m)
        msgType = r.type
        content = r.content
        const p = await downloadViewOnce(sock, m, m.key.id, viewOnceExtension(inner))
        media_path = p || null
        if (!media_path) content += ' (content unavailable)'
      } else if (inner.conversation) { msgType = 'text'; content = inner.conversation }
      else if (inner.extendedTextMessage?.text) { msgType = 'text'; content = inner.extendedTextMessage.text }
      else if (inner.reactionMessage) {
        // "Sent ❤️ reaction to message <text>" — linked to the message it belongs to
        const emoji = String(inner.reactionMessage.text || '').trim()
        if (!emoji) continue // a removed reaction
        const targetId = inner.reactionMessage.key?.id
        let preview = ''
        let mine = !!inner.reactionMessage.key?.fromMe
        let targetTs = 0
        const rec = targetId ? await deviceGetById(phone, targetId) : null
        if (rec) {
          targetTs = Number(rec.timestamp)
          preview = rec.type === 'voice' ? '🎤 voice note' : rec.type === 'photo' ? '🖼️ photo' : String(rec.content || '')
        } else {
          const r = targetId ? findRecentById(phone, targetId) : null
          if (r) { preview = r.text; mine = mine || r.fromMe; targetTs = r.ts }
        }
        preview = preview.replace(/\s+/g, ' ').trim()
        if (preview.length > 80) preview = preview.slice(0, 80) + '…'
        msgType = 'reaction'
        if (targetId) refReason = `react:${targetId}:${targetTs || 0}`
        content = `Sent ${emoji} reaction to message` + (preview ? ` "${preview}"` : '') + (mine ? ' (your message)' : '')
      }
      else if (inner.imageMessage && inner.imageMessage.mimetype !== 'image/gif' && (media_path = await downloadPhoto(sock, m, inner))) {
        msgType = 'photo'
        content = inner.imageMessage.caption ? `Photo: ${inner.imageMessage.caption}` : 'Sent a photo'
      }
      else if (inner.imageMessage?.caption) { media_path = null; msgType = 'text'; content = inner.imageMessage.caption }
      else if (wantsVideo(inner)) {
        msgType = 'video'
        content = inner.videoMessage.caption ? `Video: ${inner.videoMessage.caption}` : 'Sent a video'
        queueVideo = true
      }
      else if (inner.videoMessage?.caption) { msgType = 'text'; content = inner.videoMessage.caption }
      else if (inner.audioMessage) {
        const p = await downloadVoice(sock, m)
        msgType = 'voice'
        content = p ? 'Voice note' : 'Voice note (download failed)'
        media_path = p
      } else {
        const r = labelMedia(m)
        msgType = r.type
        content = r.content
      }

      const rowToSave = {
        id: m.key.id, chat_jid: jid, sender_jid, sender_name, timestamp, type: msgType,
        content, media_path, chat_name, chat_kind, reason: refReason || reasons.join(',') || null,
      }
      await deviceSaveMessage(phone, rowToSave)
      if (queueVideo) {
        // shrunk to 360p in the background, then attached to the saved row
        saveVideoLater(sock, m, inner)
          .then((p) => (p ? deviceSaveMessage(phone, { ...rowToSave, media_path: p }) : null))
          .catch(() => {})
      }
    } catch (e) {
      console.log(`[device ${phone}] capture error: ${e?.message || e}`)
    }
  }
}

// ─── pairing / connection lifecycle ───────────────────────────────────
//
// One "session" per linked number. Why sessions (this fixes "code arrives but the
// other phone says Unable to connect"):
//  • The login keys stay IN MEMORY for the whole life of the session and are reused
//    on every reconnect. Before, each reconnect re-read them from Postgres, and
//    WhatsApp's "restart right after pairing" (code 515) could read stale keys
//    because the save to the (remote, sleepy) database had not finished yet.
//  • Key saves are queued and awaited in order (see useDeviceAuthState).
//  • If the connection drops while the code is still unused, a NEW code is
//    requested on the new socket and sent to you, instead of silently leaving a
//    dead code on the screen.
//  • You get a message in your chat when the device is linked, or when pairing
//    failed / timed out, with the reason code.
const PAIR_WINDOW_MS = 4 * 60 * 1000 // a brand-new link may stay "pending" this long
const MAX_CODE_REFRESH = 3
const sessions = new Map() // phone -> session
const deviceSeen = new Set() // handled own-message ids
// Commands a linked device owner may type in ANY chat or group (exact spelling, "+" prefix).
const DEVICE_ANYCHAT_RE =
  /^\+(?:Help|ShowNow|YesVoice\d+|YesView\d+|YesPhoto\d+|YesVideo\d+|SetName|SaveAllGroupChats|SaveOnlyNeededChats|StopGroupChats|DeleteAllChat|DeleteAllVoice|TakeGroupID|Convo|StopConvo|ConvoList|Schedule|ScheduleList|Unschedule|ChatGPT|Autoreply|Autorepy)$/i
// These show or erase the owner's saved data. Safe mode (ASADMD_ALLOW_SHARE_IN_GROUPS=0), same
// switch as the main number: outside their own chat the answer goes to their own chat instead.
const DEVICE_PRIVATE_RE = /^\+(?:ShowNow|YesVoice\d+|YesView\d+|YesPhoto\d+|YesVideo\d+|DeleteAllChat|DeleteAllVoice)$/i
const ALLOW_SHARE = process.env.ASADMD_ALLOW_SHARE_IN_GROUPS !== '0'
const MAX_COMMAND_AGE_S = 300
const tsSeconds = (ts) => {
  const n = ts && typeof ts.toNumber === 'function' ? ts.toNumber() : Number(ts)
  return Number.isFinite(n) && n > 0 ? (n > 1e12 ? n / 1000 : n) : 0
}
let mainSock = null

export function setMainSock(s) {
  mainSock = s
}

// The device's live socket (null while offline) — used by convo.js
export function getDeviceSock(phone) {
  const s = sessions.get(phone)
  return s && s.online && s.sock ? s.sock : null
}

async function getWaVersion() {
  return getLiveWaVersion()
}

async function notifyAdmin(session, text) {
  if (!mainSock || !session?.adminJid) return
  try {
    await mainSock.sendMessage(session.adminJid, { text })
  } catch (e) {
    console.log(`[device ${session.phone}] could not notify admin: ${e?.message || e}`)
  }
}

function teardownSocket(session) {
  const old = session.sock
  session.sock = null
  session.online = false
  if (old) {
    try { old.ev.removeAllListeners('connection.update') } catch { /* ignore */ }
    try { old.end(undefined) } catch { /* ignore */ }
  }
}

async function stopSession(phone, { logout = false } = {}) {
  const session = sessions.get(phone)
  live.delete(phone)
  if (!session) return
  session.stopped = true
  clearTimeout(session.pairTimer)
  clearTimeout(session.retryTimer)
  if (logout && session.sock) {
    try { await session.sock.logout() } catch { /* ignore */ }
  }
  teardownSocket(session)
  sessions.delete(phone)
}

async function failPairing(session, why) {
  const phone = session.phone
  console.log(`[device ${phone}] pairing failed: ${why}`)
  await stopSession(phone)
  await wipeDeviceAuth(phone).catch(() => {})
  await setDeviceStatus(phone, 'delinked').catch(() => {})
  await notifyAdmin(
    session,
    `⚠️ Linking +${phone} did not finish (${why}).\n` +
      `Send *+LinkDevice ${phone}* again and have them enter the new code straight away.`
  )
}

// "Connected Online ✅" goes to the device's own chat after every deploy/start, and again after a real outage
// (more than 3 minutes). Quick reconnects (the watchdog refresh) stay silent.
async function announceDeviceOnline(session, sock, outageMs) {
  try {
    const now = Date.now()
    const afterOutage = outageMs > 180_000
    if (session.announced && !afterOutage) return
    if (now - (session.lastAnnounceAt || 0) < 120_000) return
    session.announced = true
    session.lastAnnounceAt = now
    if (!sock.user?.id) return
    await sock.sendMessage(jidNormalizedUser(sock.user.id), {
      text: `*Connected Online* ✅${afterOutage ? `\n_(back after ${Math.round(outageMs / 60000)} min offline)_` : ''}`,
    })
  } catch (e) {
    console.log(`[device ${session.phone}] could not send the online notice: ${e?.message || e}`)
  }
}

async function openSocket(session) {
  const phone = session.phone
  if (session.stopped) return
  teardownSocket(session)

  const { state, saveCreds } = session.auth
  const version = await getWaVersion()
  if (session.stopped) return

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    connectTimeoutMs: 60_000,
    keepAliveIntervalMs: 25_000,
    defaultQueryTimeoutMs: 60_000,
    getMessage: async () => undefined,
  })
  session.sock = sock
  live.set(phone, { sock })
  session.stateSince = Date.now()
  session.lastInboundAt = Date.now()
  let askedForCode = false

  // any incoming WhatsApp event proves this socket can still RECEIVE (used by the watchdog below)
  sock.ev.process((events) => {
    if (session.sock !== sock) return
    for (const k of Object.keys(events)) if (k !== 'creds.update' && k !== 'connection.update') { session.lastInboundAt = Date.now(); break }
  })

  sock.ev.on('creds.update', () => { saveCreds().catch((e) => console.log(`[device ${phone}] save creds failed: ${e?.message || e}`)) })

  sock.ev.on('connection.update', async (update) => {
    if (session.sock !== sock || session.stopped) return // an older socket — ignore
    const { connection, lastDisconnect, qr } = update

    // WhatsApp only emits "qr" while the account is NOT logged in yet — that is the
    // moment to ask for a pairing code (once per socket).
    if (qr && session.pairing && !askedForCode) {
      askedForCode = true
      try {
        const raw = await sock.requestPairingCode(phone)
        const code = raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw
        console.log(`[device ${phone}] pairing code issued${session.codesIssued ? ' (refresh)' : ''}`)
        session.codesIssued = (session.codesIssued || 0) + 1
        if (session.codesIssued === 1) {
          session.resolveCode?.(code)
        } else {
          await notifyAdmin(
            session,
            `🔄 The connection restarted before +${phone} entered the code.\n` +
              `Use this NEW code instead: *${code}* (the old one no longer works).`
          )
        }
      } catch (e) {
        askedForCode = false
        console.log(`[device ${phone}] could not request pairing code: ${e?.message || e}`)
        if (!session.codesIssued) session.resolveCode?.(null)
      }
    }

    if (connection === 'open') {
      const outageMs = session.offlineSince ? Date.now() - session.offlineSince : 0
      session.offlineSince = null
      session.online = true
      session.stateSince = Date.now()
      session.lastInboundAt = Date.now()
      session.attempts = 0
      session.userName = sock.user?.name || null
      await setDeviceStatus(phone, 'linked').catch(() => {})
      console.log(`[device ${phone}] linked and online`)
      if (session.pairing) {
        session.pairing = false
        clearTimeout(session.pairTimer)
        await notifyAdmin(session, `✅ +${phone} is now linked${session.userName ? ` (${session.userName})` : ''}. It stays connected while the server is running.`)
        session.announced = true // the "linked" message above is the notice for this connection
      } else {
        announceDeviceOnline(session, sock, outageMs)
      }
    }

    if (connection === 'close') {
      session.online = false
      session.stateSince = Date.now()
      if (!session.offlineSince) session.offlineSince = Date.now()
      const statusCode = lastDisconnect?.error?.output?.statusCode
      const msg = lastDisconnect?.error?.message
      console.log(`[device ${phone}] connection closed (code ${statusCode ?? 'unknown'}${msg ? `: ${msg}` : ''})`)
      live.delete(phone)

      if (statusCode === DisconnectReason.loggedOut) {
        if (session.pairing) return failPairing(session, 'WhatsApp rejected the link, code 401')
        await stopSession(phone)
        await wipeDeviceAuth(phone).catch(() => {})
        await purgeConvosFor(phone).catch(() => {})
        await purgeSchedulesFor(phone)
        await setDeviceStatus(phone, 'delinked').catch(() => {})
        await notifyAdmin(session, `⚠️ +${phone} removed this device from their WhatsApp (Linked Devices), so it was delinked. Their saved messages are kept for +Backup until you use +DelinkDevice.`)
        return
      }
      if (statusCode === DisconnectReason.connectionReplaced) {
        await stopSession(phone)
        await setDeviceStatus(phone, 'delinked').catch(() => {})
        console.log(`[device ${phone}] replaced by another connection — not reconnecting`)
        return
      }

      // Unused code and the socket died: allow a few fresh codes inside the window.
      if (session.pairing) {
        if (Date.now() - session.createdAt > PAIR_WINDOW_MS) return failPairing(session, 'time ran out')
        if ((session.codesIssued || 0) > MAX_CODE_REFRESH) return failPairing(session, 'connection kept dropping')
      }

      // After a successful pairing WhatsApp asks for an immediate restart (515).
      const delay =
        statusCode === DisconnectReason.restartRequired
          ? 300
          : Math.min(2000 * ++session.attempts, 30000)
      clearTimeout(session.retryTimer)
      session.retryTimer = setTimeout(() => {
        openSocket(session).catch((e) => console.log(`[device ${phone}] reconnect failed: ${e?.message || e}`))
      }, delay)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (session.sock !== sock) return
    // 'append' also carries the owner's newest messages right after a reconnect: commands are
    // accepted from it (if fresh), archiving only happens for 'notify'.
    if (type !== 'notify' && type !== 'append') return
    recordRecent(phone, messages) // short in-memory history for +ChatGPT summary
    for (const m of messages) autoreplyObserve(phone, sock, m, type) // +Autoreply
    if (type === 'notify') await handleDeviceUpsert(phone, sock, session.row, messages)
    for (let m of messages) {
      if (m?.key?.fromMe && m.message) {
        const ts = tsSeconds(m.messageTimestamp)
        if (ts && Date.now() / 1000 - ts > MAX_COMMAND_AGE_S) continue // old message, not a live command
        // never handle the same message twice (a duplicate delivery must not start two convos)
        const seenKey = `${phone}:${m.key.id}`
        if (m.key.id) {
          if (deviceSeen.has(seenKey)) continue
          deviceSeen.add(seenKey)
          if (deviceSeen.size > 500) deviceSeen.delete(deviceSeen.values().next().value)
        }
        // 1) a file the owner just sent for a pending +Convo /image /vn /doc
        if (await consumeConvoUpload(sock, m, phone).catch(() => false)) continue

        const _c = normalizeMessageContent(m.message)
        const text = (_c?.conversation || _c?.extendedTextMessage?.text ||
          _c?.imageMessage?.caption || _c?.videoMessage?.caption || _c?.documentMessage?.caption || '').trim()
        const mine = new Set([jidNormalizedUser(sock.user?.id), jidNormalizedUser(sock.user?.lid || '')].filter(Boolean))
        const rj = String(m.key.remoteJid || '')
        const metaAi = /@bot$/i.test(rj) || /^1313555\d+@/.test(rj)
        const self = metaAi || [m.key.remoteJid, m.key.remoteJidAlt].filter(Boolean).some((j) => mine.has(jidNormalizedUser(j)))
        // the Meta AI thread cannot receive a reply: answer in the owner's own chat instead
        if (metaAi) m = { ...m, key: { ...m.key, remoteJid: jidNormalizedUser(sock.user?.id || '') } }
        const run = (target, cmdText) =>
          handleDeviceCommand(phone, sock, target, cmdText).catch((e) =>
            console.log(`[device ${phone}] command error: ${e?.message || e}`)
          )
        if (self && (text.startsWith('+') || text.startsWith('.'))) {
          // devices use the fixed '+' prefix regardless of Asad's own +ChangePrefix
          const cmdText = text.replace(/^\./, '+')
          if (cmdText.startsWith('+')) await run(m, cmdText)
        } else if (!self && DEVICE_ANYCHAT_RE.test(text.split(/\s+/)[0])) {
          // OTHER chats and groups: only real command words (capital letters do not matter);
          // the reply appears right there, in the chat where the command was typed.
          let target = m
          if (!ALLOW_SHARE && DEVICE_PRIVATE_RE.test(text.split(/\s+/)[0])) {
            const own = String(sock.user?.id || '').split(':')[0].split('@')[0]
            target = { ...m, key: { ...m.key, remoteJid: `${own}@s.whatsapp.net` } }
          }
          await run(target, text)
        }
      }
    }
  })
}

// ─── watchdog for the linked devices ──────────────────────────────────
// Same two failures as the main number: (1) a socket that is "open" but WhatsApp no longer delivers anything to it
// (commands get no reply, nothing is recorded, WhatsApp shows "last active: yesterday"), (2) a socket that closed
// or hung and never came back. Both are fixed by opening a fresh connection.
const QUIET_MIN = Number(process.env.ASADMD_QUIET_RECONNECT_MIN ?? 30)
let deviceWatchdog = null
function startDeviceWatchdog() {
  if (deviceWatchdog) return
  deviceWatchdog = setInterval(() => {
    const now = Date.now()
    for (const session of sessions.values()) {
      try {
        if (session.stopped || session.pairing || !session.sock) continue
        const phone = session.phone
        if (session.online) {
          const idle = now - Math.max(session.lastInboundAt || 0, session.stateSince || 0)
          if (QUIET_MIN > 0 && idle > QUIET_MIN * 60_000 && now - (session.lastRefreshAt || 0) > QUIET_MIN * 60_000) {
            session.lastRefreshAt = now
            console.log(`[device ${phone}] nothing received for ${Math.round(idle / 60000)} min — refreshing the connection`)
            session.sock.end(new Error('watchdog: no incoming events'))
          }
        } else if (now - (session.stateSince || now) > 180_000 && now - (session.lastForceAt || 0) > 180_000) {
          session.lastForceAt = now
          console.log(`[device ${phone}] offline for 3 min with no reconnect — opening a new connection`)
          clearTimeout(session.retryTimer)
          openSocket(session).catch((e) => console.log(`[device ${phone}] reconnect failed: ${e?.message || e}`))
        }
      } catch (e) { console.log(`[device] watchdog error: ${e?.message || e}`) }
    }
  }, 60_000)
  deviceWatchdog.unref?.()
}

async function createSession(row, { pairing, adminJid }) {
  startDeviceWatchdog()
  const phone = row.phone
  await stopSession(phone) // never two sockets for one number
  const auth = await useDeviceAuthState(phone)
  const session = {
    phone, row, auth, adminJid: adminJid || null,
    pairing, createdAt: Date.now(), attempts: 0, codesIssued: 0,
    sock: null, online: false, stopped: false,
    resolveCode: null, pairTimer: null, retryTimer: null, userName: null,
  }
  sessions.set(phone, session)
  if (pairing) {
    // Give up (and free the memory) if nobody finishes the link in time.
    session.pairTimer = setTimeout(() => {
      if (session.pairing && !session.stopped) failPairing(session, 'nobody entered the code in time').catch(() => {})
    }, PAIR_WINDOW_MS + 15_000)
  }
  return session
}

export async function startLinkedDevices() {
  await restoreDevices()
  const rows = await listDeviceRows()
  // A "pending" row after a restart has a dead code — clean it so +LinkDevice works again.
  for (const r of rows.filter((x) => x.status === 'pending')) {
    await wipeDeviceAuth(r.phone).catch(() => {})
    await setDeviceStatus(r.phone, 'delinked').catch(() => {})
    console.log(`[device ${r.phone}] stale pending link cleaned up`)
  }
  const active = rows.filter((r) => r.status === 'linked')
  let i = 0
  for (const row of active.slice(0, MAX_DEVICES)) {
    const delay = i++ * 1500 // stagger so memory/CPU do not spike at boot
    setTimeout(async () => {
      try {
        const session = await createSession(row, { pairing: false, adminJid: row.linked_by })
        await openSocket(session)
      } catch (e) {
        console.log(`[device ${row.phone}] start failed: ${e?.message || e}`)
      }
    }, delay)
  }
  if (active.length) console.log(`[devices] reconnecting ${Math.min(active.length, MAX_DEVICES)} linked device(s)`)
}

// ─── Asad's management commands ──────────────────────────────────────
export async function cmdLinkDevice(sock, m, args) {
  const jid = m.key.remoteJid
  const reply = (text) => sock.sendMessage(jid, { text }, { quoted: m })
  const digits = normalizePhone(args.join(''))
  if (!digits) return reply('⚠️ Give a valid number. Example: +LinkDevice 03048648492')

  const myOwn = String(sock.user?.id || '').split(':')[0]
  if (digits === myOwn) return reply('⚠️ That is your own number — it is already the main device.')

  await restoreDevices()
  const existing = await getDeviceRow(digits)
  if (existing && existing.status === 'linked') {
    return reply(`⚠️ +${digits} is already linked. Use +DelinkDevice first to re-link.`)
  }
  const rows = await listDeviceRows()
  const activeCount = rows.filter((r) => r.phone !== digits && (r.status === 'pending' || r.status === 'linked')).length
  if (activeCount >= MAX_DEVICES) {
    return reply(`⚠️ Device limit reached (${MAX_DEVICES}). Delink one first, or raise ASADMD_MAX_DEVICES in Render.`)
  }

  setMainSock(sock)
  // A previous unfinished attempt for this number is simply replaced.
  await stopSession(digits)
  await wipeDeviceAuth(digits)
  const row = { phone: digits, name: existing?.name ?? null, save_all_groups: existing?.save_all_groups ?? 0 }
  devUpsertPending(digits, jid)

  const session = await createSession(row, { pairing: true, adminJid: jid })
  const codePromise = new Promise((res) => (session.resolveCode = res))
  openSocket(session).catch((e) => {
    console.log(`[device ${digits}] start failed: ${e?.message || e}`)
    session.resolveCode?.(null)
  })
  const code = await Promise.race([codePromise, new Promise((r) => setTimeout(() => r(null), 45_000))])

  if (!code) {
    await failPairing(session, 'no pairing code received from WhatsApp').catch(() => {})
    return
  }
  await reply(
    `✅ Your code for linking the device is *${code}*\n\n` +
    `Tell +${digits} to open WhatsApp → Linked Devices → Link a device → *Link with phone number instead*, ` +
    `and enter this code *within 60 seconds*. The phone must be online.\n` +
    `I will message you here as soon as it is linked (or if it fails).`
  )
  console.log(`[device ${digits}] pairing code sent to admin`)
}

export async function cmdDelinkDevice(sock, m, args) {
  const jid = m.key.remoteJid
  const reply = (text) => sock.sendMessage(jid, { text }, { quoted: m })
  const digits = normalizePhone(args.join(''))
  if (!digits) return reply('⚠️ Give a valid number. Example: +DelinkDevice 03048648492')

  await restoreDevices()
  const row = await getDeviceRow(digits)
  const hasData = row && devCounts(digits).msgs > 0
  if (!row || (row.status === 'delinked' && !hasData)) return reply(`⚠️ +${digits} is not linked.`)

  await stopSession(digits, { logout: true })
  await purgeConvosFor(digits)
  await purgeSchedulesFor(digits)
  await wipeDeviceAuth(digits)
  await deviceWipeMessages(digits)
  await setDeviceStatus(digits, 'delinked')
  await reply(`🗑️ +${digits} has been delinked. Their saved data has been removed to free up server memory.`)
  console.log(`[device ${digits}] delinked by request`)
}

export async function cmdLinkedDevices(sock, m) {
  const jid = m.key.remoteJid
  const rows = (await listDeviceRows()).filter((r) => r.status === 'pending' || r.status === 'linked')
  if (!rows.length) {
    await sock.sendMessage(jid, { text: `No linked devices. (Limit: ${MAX_DEVICES} — set with ASADMD_MAX_DEVICES.)` }, { quoted: m })
    return
  }
  const lines = await Promise.all(rows.map(async (r, i) => {
    const { msgs, voices } = devCounts(r.phone)
    const online = sessions.get(r.phone)?.online ? '🟢 online' : '🔴 offline'
    return `*Device No.${i + 1}* +${r.phone}${r.name ? ` (${r.name})` : ''} — ${r.status}, ${online} — ${msgs} messages, ${voices} voices`
  }))
  await sock.sendMessage(
    jid,
    { text: `*📱 LINKED DEVICES (${rows.length}/${MAX_DEVICES}):*\n\n${lines.join('\n')}\n\n${SEPARATOR}` },
    { quoted: m }
  )
}

// ─── commands available ON a linked device itself (their own chat only) ──
let devicePendingVoice = new Map() // phone -> { list, createdAt }

function groupByMinute(items) {
  const groups = []
  for (const it of items) {
    const stamp = formatPkt(it.ts)
    const last = groups[groups.length - 1]
    if (last && last.stamp === stamp) last.lines.push(it.line)
    else groups.push({ stamp, lines: [it.line] })
  }
  return groups
}

async function cmdDeviceShowNow(sock, m, phone) {
  const jid = m.key.remoteJid
  const rows = (await deviceGetAll(phone)).filter((r) => r.chat_kind === 'private' || r.reason)
  if (!rows.length) {
    await sock.sendMessage(jid, { text: 'Nothing recorded yet.' }, { quoted: m })
    return
  }
  const voices = []
  const views = []
  const photos = []
  const videos = []
  const byPerson = new Map()
  const order = []
  for (const r of rows) {
    const key = r.sender_jid
    let b = byPerson.get(key)
    if (!b) { b = { name: r.sender_name, groups: [], byId: new Map() }; byPerson.set(key, b); order.push(b) }
    const stamp = formatPkt(r.timestamp)
    const pushLine = (text, st) => {
      const entry = { text, reacts: [] }
      const last = b.groups[b.groups.length - 1]
      if (last && last.stamp === st) last.lines.push(entry)
      else b.groups.push({ stamp: st, lines: [entry] })
      return entry
    }
    // reactions go under the message they belong to:   ↳ 👍 Noman [ 12:59 AM ]
    const rm = String(r.content || '').match(/^Sent (\S+) reaction to message(?: "([\s\S]*)")?( \(your message\))?$/)
    if (rm && (r.type === 'reaction' || r.type === 'other')) {
      const ref = String(r.reason || '').match(/^react:(.+):(\d+)$/)
      const label = `${rm[2] || 'a message'}${rm[3] || ''}`
      let target = ref ? b.byId.get(ref[1]) : null
      if (!target && !ref && rm[2]) {
        const plain = rm[2].replace(/…$/, '')
        for (let i = b.groups.length - 1; i >= 0 && !target; i--) {
          const ls = b.groups[i].lines
          for (let j = ls.length - 1; j >= 0; j--) {
            const t = ls[j].text
            if (t === label || t === rm[2] || (plain.length >= 3 && t.startsWith(plain))) { target = ls[j]; break }
          }
        }
      }
      if (!target) {
        const tts = ref ? Number(ref[2]) || r.timestamp : r.timestamp
        target = pushLine(label, formatPkt(tts))
        if (ref) b.byId.set(ref[1], target)
      }
      target.reacts.push(`   ↳ ${rm[1]} ${r.sender_name} [ ${stamp.split(' ').slice(1).join(' ')} ]`)
      continue
    }
    const ok = r.media_path && fs.existsSync(r.media_path)
    let line
    if (r.type === 'voice') line = ok ? `🎤 Voice note → +YesVoice${(voices.push({ ...r }), voices.length)}` : '🎤 Voice note (file no longer stored)'
    else if (r.type === 'viewonce') line = ok ? `📷 ${r.content} → +YesView${(views.push({ ...r }), views.length)}` : `📷 ${r.content}`
    else if (r.type === 'photo') line = ok ? `🖼️ ${r.content} → +YesPhoto${(photos.push({ ...r }), photos.length)}` : `🖼️ ${r.content} (file removed)`
    else if (r.type === 'video') line = ok ? `🎥 ${r.content} → +YesVideo${(videos.push({ ...r }), videos.length)}` : `🎥 ${r.content} (file removed)`
    else line = r.content
    if (r.deleted) line += '  (Deleted Message)'
    b.byId.set(r.id, pushLine(line, stamp))
  }
  devicePendingVoice.set(phone, { list: voices, views, photos, videos, createdAt: Date.now() })

  const blocks = order.map((b, i) => {
    const parts = b.groups.map((g) => {
      const flat = g.lines.flatMap((e) => [e.text, ...e.reacts])
      const [f, ...rest] = flat
      return [`${f} [ ${g.stamp} ]`, ...rest].join('\n')
    })
    return `\`[${i + 1}] ${b.name}\`\n\n${parts.join('\n\n')}`
  })
  const body = `*📝 YOUR MESSAGES:*\n\n${blocks.join('\n\n' + SEPARATOR + '\n\n')}\n${SEPARATOR}`
  for (const chunk of body.match(/[\s\S]{1,3800}/g) || [body]) {
    await sock.sendMessage(jid, { text: chunk }, { quoted: m })
  }
}

async function cmdDeviceYesVoice(sock, m, phone, cmdRaw) {
  const jid = m.key.remoteJid
  const match = /^\+yesvoice(\d+)$/i.exec(cmdRaw)
  const state = devicePendingVoice.get(phone)
  if (!match || !state) return sock.sendMessage(jid, { text: '⚠️ Send +ShowNow first.' }, { quoted: m })
  const N = parseInt(match[1], 10)
  const v = state.list[N - 1]
  if (!v) return sock.sendMessage(jid, { text: `No voice #${N}.` }, { quoted: m })
  if (!v.media_path || !fs.existsSync(v.media_path)) return sock.sendMessage(jid, { text: 'That file is no longer stored.' }, { quoted: m })
  await sock.sendMessage(jid, { audio: fs.readFileSync(v.media_path), mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: m })
}

async function cmdDeviceYesView(sock, m, phone, cmdRaw) {
  const jid = m.key.remoteJid
  const match = /^\+yesview(\d+)$/i.exec(cmdRaw)
  const state = devicePendingVoice.get(phone)
  if (!match || !state) return sock.sendMessage(jid, { text: '⚠️ Send +ShowNow first.' }, { quoted: m })
  const N = parseInt(match[1], 10)
  const v = (state.views || [])[N - 1]
  if (!v) return sock.sendMessage(jid, { text: `No view-once item #${N}.` }, { quoted: m })
  if (!v.media_path || !fs.existsSync(v.media_path)) return sock.sendMessage(jid, { text: 'That file is no longer stored.' }, { quoted: m })
  const ext = (v.media_path.split('.').pop() || '').toLowerCase()
  const data = fs.readFileSync(v.media_path)
  const caption = `View #${N} (${v.content}) from ${v.sender_name} • ${formatPkt(Number(v.timestamp))}`
  if (ext === 'jpg' || ext === 'jpeg') await sock.sendMessage(jid, { image: data, caption: `📷 ${caption}` }, { quoted: m })
  else if (ext === 'mp4') await sock.sendMessage(jid, { video: data, caption: `🎥 ${caption}` }, { quoted: m })
  else if (ext === 'ogg') {
    await sock.sendMessage(jid, { audio: data, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: m })
    await sock.sendMessage(jid, { text: `🎤 ${caption}` })
  } else if (ext === 'webp') {
    await sock.sendMessage(jid, { sticker: data }, { quoted: m })
    await sock.sendMessage(jid, { text: `🎨 ${caption}` })
  } else {
    await sock.sendMessage(jid, { document: data, fileName: `viewonce-${N}.${ext}`, mimetype: 'application/octet-stream', caption }, { quoted: m })
  }
}

async function cmdDeviceYesMedia(sock, m, phone, cmdRaw, kind) {
  const jid = m.key.remoteJid
  const match = new RegExp(`^\\+yes${kind}(\\d+)$`, 'i').exec(cmdRaw)
  const state = devicePendingVoice.get(phone)
  if (!match || !state) return sock.sendMessage(jid, { text: '⚠️ Send +ShowNow first.' }, { quoted: m })
  const N = parseInt(match[1], 10)
  const v = ((kind === 'photo' ? state.photos : state.videos) || [])[N - 1]
  if (!v) return sock.sendMessage(jid, { text: `No ${kind} #${N}.` }, { quoted: m })
  if (!v.media_path || !fs.existsSync(v.media_path)) return sock.sendMessage(jid, { text: 'That file is no longer stored.' }, { quoted: m })
  const cap = String(v.content || '').replace(/^(Photo|Video):\s*/, '')
  const caption = `${kind === 'photo' ? '🖼️ Photo' : '🎥 Video'} #${N} from ${v.sender_name} • ${formatPkt(Number(v.timestamp))}` + (cap && !/^Sent a (photo|video)$/.test(cap) ? `\n${cap}` : '')
  const data = fs.readFileSync(v.media_path)
  await sock.sendMessage(jid, kind === 'photo' ? { image: data, caption } : { video: data, caption }, { quoted: m })
}

export async function handleDeviceCommand(phone, sock, m, text) {
  const jid = m.key.remoteJid
  const tokens = text.trim().split(/\s+/)
  const cmd = tokens[0].toLowerCase()
  const args = tokens.slice(1)
  const reply = (t) => sock.sendMessage(jid, { text: t }, { quoted: m })

  if (cmd === '+help') {
    return reply(
      '*`👾 Your Asad MD Linked Device 👾`*\n\n' +
      '• `+ShowNow` — your saved messages & voices\n' +
      '• `+YesVoice<N>` / `+YesView<N>` / `+YesPhoto<N>` / `+YesVideo<N>` — send a saved voice note / view-once item / photo / video (360p)\n' +
      '• `+SetName <name>` — save group messages that mention this name\n' +
      '• `+SaveAllGroupChats` — save every message in your groups\n' +
      '• `+StopGroupChats` or `+SaveOnlyNeededChats` — only save messages that mention you (default)\n' +
      '• `+DeleteAllChat` / `+DeleteAllVoice confirm` — erase your saved data\n' +
      '• `+TakeGroupID` — in your own chat: all groups + IDs; inside a group: its ID, name, members\n' +
      '• `+Convo <GroupID> "text" <delay>` (or `/image`, `/vn`, `/doc`) — repeat a message in a group\n' +
      '• `+ConvoList` / `+StopConvo <N|all>` — see / stop your convos\n' +
      '• `+Schedule <number or GroupID> "text" [5:30PM 3-Nov]` (or `/image`, `/vn`, `/doc` instead of the text) — schedule a message\n' +
      '• `+ScheduleList` / `+Unschedule <N>` — see / cancel your scheduled messages\n' +
      '• `+ChatGPT <question>` — ask ChatGPT. Also: `generate image of …`, `summary` (this chat), reply to a message / photo with `+ChatGPT` (reads text & photos)\n' +
      '• `+Autoreply ib on|off` / `gc on|off` — AI replies in your style in inboxes / groups (`+Autoreply status`)\n' +
      '• `+Help` — this list\n\n' +
      'In your own chat only you see the replies. In any other chat or group, type the command (capital letters do not matter) and the reply appears right there — even in the Meta AI thread (the answer comes in your own chat). Channels are never saved.'
    )
  }
  if (cmd === '+autoreply' || cmd === '+autorepy') return cmdAutoReply(sock, m, text, { owner: phone })
  if (cmd === '+chatgpt') return cmdChatGPT(sock, m, text, { owner: phone, savedRows: () => deviceGetAll(phone) })
  if (cmd === '+takegroupid') return cmdTakeGroupID(sock, m, m.key.remoteJid)
  if (cmd === '+schedule') return cmdSchedule(sock, m, text, { owner: phone })
  if (cmd === '+schedulelist') return cmdScheduleList(sock, m, { owner: phone })
  if (cmd === '+unschedule') return cmdUnschedule(sock, m, args, { owner: phone })
  if (cmd.startsWith('+yesview')) return cmdDeviceYesView(sock, m, phone, cmd)
  if (cmd.startsWith('+yesphoto')) return cmdDeviceYesMedia(sock, m, phone, cmd, 'photo')
  if (cmd.startsWith('+yesvideo')) return cmdDeviceYesMedia(sock, m, phone, cmd, 'video')
  if (cmd === '+convo') return cmdConvo(sock, m, text, { owner: phone })
  if (cmd === '+stopconvo') return cmdStopConvo(sock, m, args, { owner: phone })
  if (cmd === '+convolist') return cmdConvoList(sock, m, { owner: phone })
  if (cmd === '+shownow') return cmdDeviceShowNow(sock, m, phone)
  if (cmd.startsWith('+yesvoice')) return cmdDeviceYesVoice(sock, m, phone, cmd)
  if (cmd === '+setname') {
    const name = args.join(' ').trim()
    if (!name) return reply('⚠️ Usage: +SetName Ayyan')
    await setDeviceName(phone, name.slice(0, 40))
    return reply(`✅ Group messages mentioning "${name}" (or replies to you) will now be saved.`)
  }
  if (cmd === '+saveallgroupchats') {
    await setDeviceSaveAll(phone, true)
    return reply('✅ All your group messages and voices will now be saved.')
  }
  if (cmd === '+stopgroupchats' || cmd === '+saveonlyneededchats') {
    await setDeviceSaveAll(phone, false)
    return reply('✅ Back to saving only messages that mention or reply to you in groups.')
  }
  if (cmd === '+deleteallchat' && args[0]?.toLowerCase() === 'confirm') {
    await deviceWipeMessages(phone)
    return reply('🗑️ All your saved messages have been deleted.')
  }
  if (cmd === '+deleteallchat') return reply('⚠️ This deletes everything saved for you. Send +DeleteAllChat confirm.')
  if (cmd === '+deleteallvoice' && args[0]?.toLowerCase() === 'confirm') {
    const rows = await deviceGetAll(phone)
    for (const r of rows) if (r.type === 'voice' && r.media_path) { try { fs.unlinkSync(r.media_path) } catch { /* ignore */ } }
    return reply('🗑️ Your saved voice files have been deleted.')
  }
  if (cmd === '+deleteallvoice') return reply('⚠️ This deletes your voice files. Send +DeleteAllVoice confirm.')
  // anything else: silently ignored, same as Asad's own strict-elsewhere rule
}
