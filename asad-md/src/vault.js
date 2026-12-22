// src/vault.js — "Vault": every media item that arrives (photo, video, voice, audio, document,
// sticker, GIF, view-once) is copied straight into the owner's OWN WhatsApp chat.
// WhatsApp keeps it there for good, so redeploys, disk limits and the sender deleting the
// original (or turning it into "deleted for everyone") cannot take it away.
//
// Env:  ASADMD_VAULT=0           switch the whole thing off (default on)
//       ASADMD_VAULT_GROUPS=0    do not copy group media (default: copy the groups' items that are captured)
//       ASADMD_VAULT_MAX_MB=40   skip single files bigger than this for WhatsApp (the free server has little memory)
//       ASADMD_VAULT_WHATSAPP=1  also copy to my own WhatsApp chat (default: off when Telegram is set up)
//   Telegram (optional, files up to 50 MB): TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (the private group's id)
import pino from 'pino'
import { jidNormalizedUser, downloadMediaMessage } from '@whiskeysockets/baileys'
import { unwrapMessage } from './media.js'

const logger = pino({ level: 'silent' })
const ON = String(process.env.ASADMD_VAULT ?? '1') !== '0'
const GROUPS = String(process.env.ASADMD_VAULT_GROUPS ?? '1') !== '0'
const MAX_BYTES = (Number(process.env.ASADMD_VAULT_MAX_MB) || 40) * 1048576
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim()
const TG_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim()
const TG_ON = !!(TG_TOKEN && TG_CHAT)
// Telegram is the main vault: with Telegram set up, nothing is posted into my own WhatsApp chat any more
// (set ASADMD_VAULT_WHATSAPP=1 to get the WhatsApp copy back). Without Telegram the WhatsApp copy stays on.
const WA_ON = String(process.env.ASADMD_VAULT_WHATSAPP ?? (TG_ON ? '0' : '1')) !== '0'
const TG_MAX = 49 * 1048576
const GAP_MS = 1200 // small pause between sends, WhatsApp does not like bursts

const sentIds = new Set()
let queue = Promise.resolve()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function pkt(tsMs) {
  try {
    return new Date(tsMs).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })
  } catch { return '' }
}

// what kind of media is this?  → { kind, part } or null (plain text etc.)
function mediaOf(inner) {
  if (!inner) return null
  if (inner.imageMessage) return { kind: 'image', part: inner.imageMessage }
  if (inner.videoMessage) return { kind: 'video', part: inner.videoMessage }
  if (inner.audioMessage) return { kind: 'audio', part: inner.audioMessage }
  if (inner.documentMessage) return { kind: 'document', part: inner.documentMessage }
  if (inner.documentWithCaptionMessage?.message?.documentMessage) return { kind: 'document', part: inner.documentWithCaptionMessage.message.documentMessage }
  if (inner.stickerMessage) return { kind: 'sticker', part: inner.stickerMessage }
  return null
}

// used by +Clear (clear.js)
export const TG_READY = TG_ON
export async function tgSendFile(kind, buf, part, head, id) { return tgMedia(kind, buf, part, head, id) }
export async function tgSendDocument(buf, name, caption, mime = 'application/octet-stream') {
  return tgCall('sendDocument', { caption: String(caption || '').slice(0, 1000) }, { field: 'document', buf, mime, name })
}

// ─── Telegram (Bot API) ────────────────────────────────────────────────
async function tgCall(method, fields, file) {
  const fd = new FormData()
  fd.append('chat_id', TG_CHAT)
  for (const [k, v] of Object.entries(fields || {})) if (v !== undefined && v !== null && v !== '') fd.append(k, String(v))
  if (file) fd.append(file.field, new Blob([file.buf], { type: file.mime || 'application/octet-stream' }), file.name || 'file')
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, { method: 'POST', body: fd, signal: AbortSignal.timeout(120_000) })
  const j = await res.json().catch(() => ({}))
  if (!res.ok || !j.ok) throw new Error(`${method}: ${j.description || res.status}`)
  return j
}
export async function tgText(text) {
  if (!TG_ON) return
  await tgCall('sendMessage', { text: String(text).slice(0, 4000) }).catch((e) => console.log(`[vault] telegram text failed: ${e.message}`))
}
async function tgMedia(kind, buf, part, head, id) {
  const cap = String(head).slice(0, 1000)
  const ext = (name) => (name && name.includes('.') ? '' : '')
  const mime = part.mimetype || ''
  const asDoc = (name) => tgCall('sendDocument', { caption: cap }, { field: 'document', buf, mime, name: part.fileName || name })
  try {
    if (kind === 'image') await tgCall('sendPhoto', { caption: cap }, { field: 'photo', buf, mime: mime || 'image/jpeg', name: `${id}.jpg` })
    else if (kind === 'video') await tgCall('sendVideo', { caption: cap, supports_streaming: 'true' }, { field: 'video', buf, mime: mime || 'video/mp4', name: `${id}.mp4` })
    else if (kind === 'audio') {
      if (part.ptt) await tgCall('sendVoice', { caption: cap }, { field: 'voice', buf, mime: 'audio/ogg', name: `${id}.ogg` })
      else await tgCall('sendAudio', { caption: cap }, { field: 'audio', buf, mime: mime || 'audio/mpeg', name: `${id}.mp3` })
    } else if (kind === 'sticker') {
      await tgCall('sendDocument', { caption: `🎨 Sticker • ${cap}` }, { field: 'document', buf, mime: 'image/webp', name: `${id}.webp` })
    } else await asDoc(`file-${id}`)
  } catch (e) {
    // e.g. a photo over 10 MB or a voice Telegram refuses: send it as a plain file instead
    console.log(`[vault] telegram ${kind} failed (${e.message}) — sending as a file`)
    await asDoc(`${id}`)
  }
}

const num = (v) => Number(v?.toNumber ? v.toNumber() : v) || 0

/**
 * Copy an incoming message's media to my own chat.
 * Call it as early as possible (the download starts at once) and do not await it.
 *   info = { from, chat, ts (ms), isGroup }
 */
export function vaultForward(sock, m, info = {}) {
  try {
    if (!ON || !sock?.user?.id || !m?.key?.id || m.key.fromMe) return
    if (info.isGroup && !GROUPS) return
    const ownJid = jidNormalizedUser(sock.user.id)
    if (jidNormalizedUser(m.key.remoteJid || '') === ownJid) return
    const { inner, viewOnce } = unwrapMessage(m.message || {})
    const media = mediaOf(inner)
    if (!media) return
    const key = `${m.key.remoteJid}:${m.key.id}`
    if (sentIds.has(key)) return
    sentIds.add(key)
    if (sentIds.size > 2000) sentIds.delete(sentIds.values().next().value)

    const len = num(media.part.fileLength)
    const head =
      (info.owner && info.owner !== 'main' ? `[+${info.owner}] ` : '') +
      (viewOnce ? '👁️ View-once • ' : '📥 ') +
      `${info.from || 'Unknown'}` +
      (info.chat ? ` @ ${info.chat}` : '') +
      ` • ${pkt(info.ts || Date.now())}`
    const waOk = WA_ON && !(len > MAX_BYTES)
    const tgOk = TG_ON && !(len > TG_MAX)
    if (!waOk && !tgOk) {
      const note = `${head}\n⚠️ ${media.kind} is too big to copy (${Math.round(len / 1048576)} MB).`
      queue = queue.then(async () => { if (WA_ON) await sock.sendMessage(ownJid, { text: note }); await tgText(note) }).catch(() => {})
      return
    }

    // the download begins right now; only the sending waits in line
    const got = downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
      .catch((e) => { console.log(`[vault] download failed for ${m.key.id}: ${e?.message || e}`); return null })

    queue = queue.then(async () => {
      const buf = await got
      if (!buf || !buf.length) {
        const note = `${head}\n⚠️ ${viewOnce ? 'View-once' : media.kind} aayi thi lekin content download nahi ho saka.`
        if (WA_ON) await sock.sendMessage(ownJid, { text: note })
        await tgText(note)
        return
      }
      if (tgOk) await tgMedia(media.kind, buf, media.part, head + (media.part.caption ? `\n${media.part.caption}` : ''), m.key.id).catch((e) => console.log(`[vault] telegram failed: ${e.message}`))
      if (!waOk) { console.log(`[vault] ${media.kind} ${m.key.id} copied to Telegram only (${Math.round(buf.length / 1024)} KB)`); return }
      const cap = String(media.part.caption || '').trim()
      const caption = cap ? `${head}\n${cap}` : head
      const mime = media.part.mimetype
      if (media.kind === 'image') await sock.sendMessage(ownJid, { image: buf, caption })
      else if (media.kind === 'video') await sock.sendMessage(ownJid, { video: buf, caption, ...(media.part.gifPlayback ? { gifPlayback: true } : {}) })
      else if (media.kind === 'document') {
        await sock.sendMessage(ownJid, { document: buf, mimetype: mime || 'application/octet-stream', fileName: media.part.fileName || `file-${m.key.id}`, caption })
      } else if (media.kind === 'audio') {
        await sock.sendMessage(ownJid, { audio: buf, mimetype: mime || 'audio/ogg; codecs=opus', ptt: !!media.part.ptt })
        await sock.sendMessage(ownJid, { text: `${media.part.ptt ? '🎤 Voice note' : '🎵 Audio'} • ${head}` })
      } else if (media.kind === 'sticker') {
        await sock.sendMessage(ownJid, { sticker: buf })
        await sock.sendMessage(ownJid, { text: `🎨 Sticker • ${head}` })
      }
      console.log(`[vault] ${media.kind} ${m.key.id} copied to own chat (${Math.round(buf.length / 1024)} KB)`)
      await sleep(GAP_MS)
    }).catch((e) => console.log(`[vault] send failed for ${m.key.id}: ${e?.message || e}`))
  } catch (e) {
    console.log(`[vault] error: ${e?.message || e}`)
  }
}

// view-once that arrived EMPTY (WhatsApp withheld the content): at least tell me
export function vaultNoteMissing(sock, info = {}) {
  try {
    if (!ON || !sock?.user?.id) return
    const ownJid = jidNormalizedUser(sock.user.id)
    const text = `${info.owner && info.owner !== 'main' ? `[+${info.owner}] ` : ''}👁️ View-once • ${info.from || 'Unknown'} • ${pkt(info.ts || Date.now())}\n⚠️ Content WhatsApp ne bot ko nahi bheja, isliye save nahi ho saka.`
    queue = queue.then(async () => { if (WA_ON) await sock.sendMessage(ownJid, { text }); await tgText(text) }).catch(() => {})
  } catch { /* never break capture */ }
}
