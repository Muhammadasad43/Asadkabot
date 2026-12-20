// src/vault.js — "Vault": every media item that arrives (photo, video, voice, audio, document,
// sticker, GIF, view-once) is copied straight into the owner's OWN WhatsApp chat.
// WhatsApp keeps it there for good, so redeploys, disk limits and the sender deleting the
// original (or turning it into "deleted for everyone") cannot take it away.
//
// Env:  ASADMD_VAULT=0           switch the whole thing off (default on)
//       ASADMD_VAULT_GROUPS=0    do not copy group media (default: copy the groups' items that are captured)
//       ASADMD_VAULT_MAX_MB=40   skip single files bigger than this (the free server has little memory)
import pino from 'pino'
import { jidNormalizedUser, downloadMediaMessage } from '@whiskeysockets/baileys'
import { unwrapMessage } from './media.js'

const logger = pino({ level: 'silent' })
const ON = String(process.env.ASADMD_VAULT ?? '1') !== '0'
const GROUPS = String(process.env.ASADMD_VAULT_GROUPS ?? '1') !== '0'
const MAX_BYTES = (Number(process.env.ASADMD_VAULT_MAX_MB) || 40) * 1048576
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
      (viewOnce ? '👁️ View-once • ' : '📥 ') +
      `${info.from || 'Unknown'}` +
      (info.chat ? ` @ ${info.chat}` : '') +
      ` • ${pkt(info.ts || Date.now())}`
    if (len > MAX_BYTES) {
      queue = queue.then(() => sock.sendMessage(ownJid, { text: `${head}\n⚠️ ${media.kind} is too big to copy (${Math.round(len / 1048576)} MB).` })).catch(() => {})
      return
    }

    // the download begins right now; only the sending waits in line
    const got = downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
      .catch((e) => { console.log(`[vault] download failed for ${m.key.id}: ${e?.message || e}`); return null })

    queue = queue.then(async () => {
      const buf = await got
      if (!buf || !buf.length) {
        await sock.sendMessage(ownJid, { text: `${head}\n⚠️ ${viewOnce ? 'View-once' : media.kind} ${'aayi thi lekin content download nahi ho saka.'}` })
        return
      }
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
    const text = `👁️ View-once • ${info.from || 'Unknown'} • ${pkt(info.ts || Date.now())}\n⚠️ Content WhatsApp ne bot ko nahi bheja, isliye save nahi ho saka.`
    queue = queue.then(() => sock.sendMessage(ownJid, { text })).catch(() => {})
  } catch { /* never break capture */ }
}
