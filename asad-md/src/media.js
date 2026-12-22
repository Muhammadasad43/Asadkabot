// src/media.js
//
// Media handling for Asad MD: unwrapping ephemeral/view-once wrappers,
// downloading voice notes, labeling non-text media, and downloading
// view-once media for later retrieval.
//
// ── VIEW-ONCE DETECTION (updated) ─────────────────────────────────────────
// Baileys 7 + WhatsApp Web can deliver a view-once item in several shapes:
//   1. { viewOnceMessage: { message: { imageMessage: {...} } } }
//   2. { viewOnceMessageV2: { message: {...} } }
//   3. { viewOnceMessageV2Extension: { message: {...} } }
//   4. { imageMessage: { viewOnce: true, ... } }       <- unwrapped, flag present
//   5. { imageMessage: {...} } with no flag            <- unwrapped, no flag
//      This happens when WhatsApp strips the wrapper under the LID model
//      and also drops the viewOnce boolean. In that case we look at
//      mediaKeyTimestamp / directPath / fileSha256 patterns that only
//      appear on view-once payloads — plus a heuristic: a media message
//      with NO caption AND that arrives with a fresh mediaKey AND is
//      not a status/broadcast is very likely view-once.
//
// Because case 5 cannot be 100% distinguished from a normal photo from
// the message body alone, we ALSO check the envelope for the extra
// fields WhatsApp attaches when the message is genuinely view-once
// (messageContextInfo.expiration and similar). If none of those fire,
// we leave it as a normal photo — safer than mislabeling real photos.
//
// ── GROUP / NEWSLETTER JIDS (Baileys 7) ──────────────────────────────────
// Under the LID model, group and newsletter ids do not always end in
// "@g.us". They can arrive as a bare number starting with 120363, so the
// inbox-only filter in handlers.js checks suffixes AND the 120363 prefix.
// ─────────────────────────────────────────────────────────────────────────

import fs from 'node:fs'
import path from 'node:path'
import pino from 'pino'
import { spawn } from 'node:child_process'
import { downloadMediaMessage } from '@whiskeysockets/baileys'

// Keep 'debug' on until view-once is confirmed working, then flip to 'silent'
const logger = pino({ level: 'silent' })

// ─── unwrapMessage ──────────────────────────────────────────────────────
// Returns { inner, viewOnce, wrapperType }:
//   inner       — the innermost message object (imageMessage, audioMessage, ...)
//   viewOnce    — true if any layer (wrapper OR flag) said this was view-once
//   wrapperType — string describing what was unwrapped, for debugging
// Things a message can actually BE (as opposed to a wrapper around another message).
const CONTENT_KEYS = [
  'conversation', 'extendedTextMessage', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage',
  'stickerMessage', 'ptvMessage', 'contactMessage', 'contactsArrayMessage', 'locationMessage', 'liveLocationMessage',
  'reactionMessage', 'pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3', 'protocolMessage',
  'listMessage', 'buttonsMessage', 'templateMessage', 'interactiveMessage',
]
const hasContent = (o) => !!o && typeof o === 'object' && CONTENT_KEYS.some((k) => o[k] !== undefined && o[k] !== null)

// Any wrapper WhatsApp (or this library) does not know yet: walk down through "{ something: { message: {...} } }"
// until real content shows up. This is what forwarded items, edited items, bot/lottie wrappers and
// future wrappers look like.
function findContentDeep(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null
  if (hasContent(obj)) return obj
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'messageContextInfo' || !v || typeof v !== 'object') continue
    const hit = findContentDeep(v.message && typeof v.message === 'object' ? v.message : v, depth + 1)
    if (hit) return hit
  }
  return null
}

// a short description of a message's shape for the logs, e.g. "forwardWrap>message>imageMessage"
export function describeShape(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 4) return ''
  return Object.entries(obj)
    .filter(([k]) => k !== 'messageContextInfo')
    .map(([k, v]) => (v && typeof v === 'object' ? `${k}${describeShape(v, depth + 1) ? '>' + describeShape(v, depth + 1) : ''}` : k))
    .slice(0, 4).join(',')
}

// ─── business / bot messages with buttons, cards, polls ... → plain text or a plain photo/video ───
// (the "Get started" promo from Meta AI, shop messages, polls, list menus, ...)
const clean = (s) => String(s ?? '').trim()
function nativeButtons(btns) {
  return (btns || []).map((b) => {
    let p = {}
    try { p = JSON.parse(b.buttonParamsJson || '{}') } catch { /* not json */ }
    const label = p.display_text || p.title || p.text || ''
    const link = p.url || p.merchant_url || ''
    if (!label && !link) return ''
    return `🔘 ${label}${link ? ` → ${link}` : ''}${p.copy_code ? ` (code: ${p.copy_code})` : ''}`
  }).filter(Boolean)
}
export function richToPlain(inner) {
  if (!inner) return null
  const parts = []
  let media = null
  const take = (o) => {
    if (!o || media) return
    if (o.imageMessage) media = { k: 'imageMessage', v: o.imageMessage }
    else if (o.videoMessage) media = { k: 'videoMessage', v: o.videoMessage }
    else if (o.documentMessage) media = { k: 'documentMessage', v: o.documentMessage }
  }
  const interactive = (im) => {
    if (!im) return
    parts.push(im.header?.title, im.header?.subtitle, im.body?.text, im.footer?.text)
    take(im.header)
    parts.push(...nativeButtons(im.nativeFlowMessage?.buttons))
    for (const card of im.carouselMessage?.cards || []) interactive(card)
  }
  interactive(inner.interactiveMessage)
  const tm = inner.templateMessage
  if (tm) {
    const t = tm.hydratedTemplate || tm.hydratedFourRowTemplate || tm.fourRowTemplate || {}
    parts.push(t.hydratedTitleText, t.hydratedContentText, t.hydratedFooterText)
    take(t)
    for (const b of t.hydratedButtons || []) {
      if (b.urlButton) parts.push(`🔘 ${b.urlButton.displayText || ''} → ${b.urlButton.url || ''}`)
      else if (b.quickReplyButton) parts.push(`🔘 ${b.quickReplyButton.displayText || ''}`)
      else if (b.callButton) parts.push(`📞 ${b.callButton.displayText || ''} ${b.callButton.phoneNumber || ''}`)
    }
    interactive(tm.interactiveMessageTemplate?.interactiveMessage || tm.interactiveMessageTemplate)
  }
  const bm = inner.buttonsMessage
  if (bm) {
    parts.push(bm.text, bm.contentText, bm.footerText)
    take(bm)
    for (const b of bm.buttons || []) parts.push(b.buttonText?.displayText ? `🔘 ${b.buttonText.displayText}` : '')
  }
  const lm = inner.listMessage
  if (lm) {
    parts.push(lm.title, lm.description, lm.footerText)
    for (const s of lm.sections || []) {
      if (s.title) parts.push(`${s.title}:`)
      for (const r of s.rows || []) parts.push(`• ${r.title || ''}${r.description ? ` — ${r.description}` : ''}`)
    }
  }
  // answers to buttons / lists
  if (inner.buttonsResponseMessage) parts.push(`Selected: ${inner.buttonsResponseMessage.selectedDisplayText || inner.buttonsResponseMessage.selectedButtonId || ''}`)
  if (inner.templateButtonReplyMessage) parts.push(`Selected: ${inner.templateButtonReplyMessage.selectedDisplayText || ''}`)
  if (inner.listResponseMessage) parts.push(`Selected: ${inner.listResponseMessage.title || inner.listResponseMessage.singleSelectReply?.selectedRowId || ''}`)
  if (inner.interactiveResponseMessage) parts.push(`Selected: ${inner.interactiveResponseMessage.body?.text || inner.interactiveResponseMessage.nativeFlowResponseMessage?.name || ''}`)
  // polls, events, invites, shop items
  const poll = inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3
  if (poll) parts.push(`📊 Poll: ${poll.name || ''}`, ...(poll.options || []).map((o) => `• ${o.optionName || ''}`))
  if (inner.pollUpdateMessage) parts.push('📊 Voted in a poll')
  const ev = inner.eventMessage
  if (ev) parts.push(`📅 Event: ${ev.name || ''}`, ev.description, ev.location?.name ? `📍 ${ev.location.name}` : '')
  if (inner.groupInviteMessage) parts.push(`👥 Group invite: ${inner.groupInviteMessage.groupName || ''}`, inner.groupInviteMessage.caption)
  const pr = inner.productMessage?.product
  if (inner.productMessage) parts.push(`🛍️ ${pr?.title || 'Product'}`, pr?.description)
  if (inner.orderMessage) parts.push(`🧾 Order${inner.orderMessage.itemCount ? ` (${inner.orderMessage.itemCount} items)` : ''}`, inner.orderMessage.orderTitle)

  const text = parts.map(clean).filter(Boolean).join('\n')
  if (media) return { [media.k]: { ...media.v, caption: text || media.v.caption } }
  return text ? { conversation: text } : null
}

// For code that downloads media with the whole message: put the real content at the top.
export function flattenMessage(m) {
  if (!m?.message) return m
  const { inner, wrapperType, viewOnce } = unwrapMessage(m.message)
  const plain = inner && !viewOnce ? richToPlain(inner) : null
  if (plain) return { ...m, message: plain }
  if (inner && wrapperType.includes('deep')) return { ...m, message: viewOnce ? { viewOnceMessage: { message: inner } } : inner }
  return m
}

export function unwrapMessage(message) {
  let current = message
  let viewOnce = false
  let wrapperType = 'none'
  const MAX_DEPTH = 8

  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (!current || typeof current !== 'object') break

    if (current.viewOnceMessage) {
      viewOnce = true
      wrapperType = wrapperType === 'none' ? 'viewOnceMessage' : wrapperType
      current = current.viewOnceMessage.message
      continue
    }
    if (current.viewOnceMessageV2) {
      viewOnce = true
      wrapperType = wrapperType === 'none' ? 'viewOnceMessageV2' : wrapperType
      current = current.viewOnceMessageV2.message
      continue
    }
    if (current.viewOnceMessageV2Extension) {
      viewOnce = true
      wrapperType = wrapperType === 'none' ? 'viewOnceMessageV2Extension' : wrapperType
      current = current.viewOnceMessageV2Extension.message
      continue
    }
    if (current.ephemeralMessage) {
      wrapperType = wrapperType === 'none' ? 'ephemeralMessage' : wrapperType
      current = current.ephemeralMessage.message
      continue
    }
    if (current.documentWithCaptionMessage) {
      wrapperType = wrapperType === 'none' ? 'documentWithCaptionMessage' : wrapperType
      current = current.documentWithCaptionMessage.message
      continue
    }
    break
  }

  if (!current) return { inner: null, viewOnce, wrapperType }

  // an unknown wrapper (forwarded / edited / bot ...): look deeper for the real content
  if (!hasContent(current)) {
    const deep = findContentDeep(current)
    if (deep) { current = deep; wrapperType = `${wrapperType === 'none' ? '' : wrapperType + '+'}deep` }
  }
  // round "video messages" are videos for our purposes
  if (current.ptvMessage && !current.videoMessage) current = { ...current, videoMessage: current.ptvMessage }

  // Inner flags — the flag variant of view-once
  if (current.imageMessage?.viewOnce === true) viewOnce = true
  if (current.videoMessage?.viewOnce === true) viewOnce = true
  if (current.audioMessage?.viewOnce === true) viewOnce = true
  if (current.stickerMessage?.viewOnce === true) viewOnce = true

  // Envelope-level fallback: WhatsApp sometimes strips both wrapper AND
  // flag, but sets these on the message itself.
  if (!viewOnce && isViewOnceByEnvelope(current)) viewOnce = true

  return { inner: current, viewOnce, wrapperType }
}

// Heuristic: view-once media carries one of these markers that normal
// photos/videos do not. They are not guaranteed, so we ONLY use them
// when neither wrapper nor viewOnce flag was present.
function isViewOnceByEnvelope(inner) {
  const media =
    inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.stickerMessage
  if (!media) return false

  // WhatsApp tags view-once media with futureProofMessage / specific
  // messageContextInfo. If the media has a caption, it's NOT view-once
  // (view-once never carries a caption in the wild).
  if (media.caption) return false

  // Direct structural tell: view-once media frequently has empty
  // fileSha256 or a distinct mediaKey shape compared to normal media.
  // We only trust the strongest signal here to avoid false positives.
  if (inner.messageContextInfo?.expiration) return true

  return false
}

// ─── downloadVoice ──────────────────────────────────────────────────────
// Downloads a regular (non-view-once) voice note and saves it as .ogg.
export async function downloadVoice(sock, m) {
  const rawId = m?.key?.id ?? 'unknown'
  try {
    const buffer = await downloadMediaMessage(
      m,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    )
    if (!buffer || buffer.length === 0) {
      console.log(`[media] voice download returned empty buffer for ${rawId}`)
      return null
    }

    const safeId = String(rawId).replace(/[^A-Za-z0-9_-]/g, '_')
    const dir = './media/voice'
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, `${safeId}.ogg`)
    await fs.promises.writeFile(filePath, buffer)
    return filePath
  } catch (err) {
    console.log(`[media] voice download failed for ${rawId}: ${err?.message || err}`)
    logger.error(err)
    return null
  }
}

// ─── downloadPhoto ──────────────────────────────────────────────────────
// Saves an ordinary (not view-once) photo to ./media/photo/<id>.<ext>.
const PHOTO_MAX_BYTES = 12 * 1024 * 1024
export async function downloadPhoto(sock, m, inner) {
  const rawId = m?.key?.id ?? 'unknown'
  try {
    const len = Number(inner?.imageMessage?.fileLength?.toNumber ? inner.imageMessage.fileLength.toNumber() : inner?.imageMessage?.fileLength) || 0
    if (len > PHOTO_MAX_BYTES) return null
    const buffer = await downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
    if (!buffer || buffer.length === 0 || buffer.length > PHOTO_MAX_BYTES) return null
    const mime = String(inner?.imageMessage?.mimetype || '').toLowerCase()
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : 'jpg'
    const dir = './media/photo'
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, `${String(rawId).replace(/[^A-Za-z0-9_-]/g, '_')}.${ext}`)
    await fs.promises.writeFile(filePath, buffer)
    return filePath
  } catch (err) {
    console.log(`[media] photo download failed for ${rawId}: ${err?.message || err}`)
    return null
  }
}

// ─── videos: saved as small 360p MP4s ───────────────────────────────────
// The original is downloaded, shrunk with ffmpeg (max 360p, H.264, mono-ish AAC) and only the small
// copy is kept. One video at a time, at the lowest CPU priority, so the bot itself never stalls.
const VIDEO_MAX_ORIG_MB = Number(process.env.ASADMD_VIDEO_MAX_MB) > 0 ? Number(process.env.ASADMD_VIDEO_MAX_MB) : 50
const VIDEO_MAX_SECONDS = Number(process.env.ASADMD_VIDEO_MAX_SECONDS) > 0 ? Number(process.env.ASADMD_VIDEO_MAX_SECONDS) : 300
const VIDEO_HEIGHT = Number(process.env.ASADMD_VIDEO_HEIGHT) > 0 ? Number(process.env.ASADMD_VIDEO_HEIGHT) : 360
const VIDEO_TIMEOUT_MS = 12 * 60 * 1000

export function compressVideo(src, out) {
  return new Promise((resolve, reject) => {
    const args = [
      '-y', '-hide_banner', '-loglevel', 'error', '-i', src,
      '-vf', `scale=-2:'min(${VIDEO_HEIGHT},ih)'`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-threads', '1',
      '-c:a', 'aac', '-b:a', '48k', '-ac', '1',
      '-movflags', '+faststart', out,
    ]
    let child
    try { child = spawn('nice', ['-n', '19', 'ffmpeg', ...args]) } catch (e) { return reject(e) }
    let err = ''
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, VIDEO_TIMEOUT_MS)
    child.stderr.on('data', (d) => { err += d.toString().slice(-400) })
    child.on('error', (e) => { clearTimeout(timer); reject(e.code === 'ENOENT' ? new Error('ffmpeg is not installed') : e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(`ffmpeg failed (${code}): ${err.slice(-200)}`))
    })
  })
}

let videoQueue = Promise.resolve()
// The DOWNLOAD starts right away (so a sender deleting the video a second later cannot cost us the
// file); only the slow shrinking waits in the one-at-a-time queue. Resolves with the saved path or null.
export function saveVideoLater(sock, m, inner) {
  const id = String(m?.key?.id ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '_')
  const tmpDir = './media/tmp'
  fs.mkdirSync(tmpDir, { recursive: true })
  const src = path.join(tmpDir, `${id}.src`)
  const got = downloadMediaMessage(m, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage })
    .then(async (buffer) => {
      if (!buffer || !buffer.length) return null
      await fs.promises.writeFile(src, buffer) // on disk now, memory freed
      return { size: buffer.length }
    })
    .catch((e) => { console.log(`[media] video download failed for ${id}: ${e?.message || e}`); return null })
  const job = got.then((info) => {
    if (!info) return null
    return (videoQueue = videoQueue.then(() => doSaveVideo(id, src, info.size, inner))
      .catch((e) => { console.log(`[media] video job failed: ${e?.message || e}`); return null }))
  })
  return job
}

export function wantsVideo(inner) {
  const v = inner?.videoMessage
  if (!v || v.gifPlayback === true || v.mimetype === 'image/gif') return false
  const len = Number(v.fileLength?.toNumber ? v.fileLength.toNumber() : v.fileLength) || 0
  if (len > VIDEO_MAX_ORIG_MB * 1048576) return false
  if (Number(v.seconds) > VIDEO_MAX_SECONDS) return false
  return true
}

async function doSaveVideo(id, src, size, inner) {
  const outDir = './media/video'
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, `${id}.mp4`)
  try {
    try {
      await compressVideo(src, out)
      // keep the original instead when it is already smaller than the shrunk copy
      if (fs.statSync(out).size >= size && String(inner?.videoMessage?.mimetype || '').includes('mp4')) {
        fs.copyFileSync(src, out)
      }
    } catch (e) {
      console.log(`[media] video shrink failed for ${id}: ${e?.message || e}`)
      if (size <= 8 * 1048576) fs.copyFileSync(src, out) // small enough to keep as it is
      else return null
    }
    const kb = Math.round(fs.statSync(out).size / 1024)
    console.log(`[media] video ${id} saved (${Math.round(size / 1024)} KB -> ${kb} KB)`)
    return out
  } finally {
    try { fs.unlinkSync(src) } catch { /* nothing to clean */ }
  }
}

// ─── labelMedia ─────────────────────────────────────────────────────────
// Classifies a non-text message into { type, content }. Takes the full
// envelope m and reads m.message itself. GIF checks run before photo/video.
// Any view-once item returns type 'viewonce'.
export function labelMedia(m) {
  const message = m?.message
  if (!message) return { type: 'other', content: 'Sent an item' }

  const { inner, viewOnce } = unwrapMessage(message)
  if (!inner) return { type: 'other', content: 'Sent an item' }

  const isGif =
    inner.videoMessage?.gifPlayback === true ||
    inner.videoMessage?.mimetype === 'image/gif' ||
    inner.imageMessage?.mimetype === 'image/gif'

  if (isGif) {
    return viewOnce
      ? { type: 'viewonce', content: 'Sent a GIF (view once)' }
      : { type: 'gif', content: 'Sent a GIF' }
  }
  if (inner.imageMessage) {
    return viewOnce
      ? { type: 'viewonce', content: 'Sent a photo (view once)' }
      : { type: 'photo', content: 'Sent a photo' }
  }
  if (inner.videoMessage) {
    return viewOnce
      ? { type: 'viewonce', content: 'Sent a video (view once)' }
      : { type: 'video', content: 'Sent a video' }
  }
  if (inner.stickerMessage) {
    return viewOnce
      ? { type: 'viewonce', content: 'Sent a sticker (view once)' }
      : { type: 'sticker', content: 'Sent a sticker' }
  }
  if (inner.audioMessage) {
    // Reached only for view-once audio — regular audio is handled by
    // handlers.js before labelMedia is ever called.
    return { type: 'viewonce', content: 'Item sent in view once' }
  }
  if (inner.documentMessage) {
    return viewOnce
      ? { type: 'viewonce', content: 'Item sent in view once' }
      : { type: 'other', content: 'Sent a document' }
  }
  if (inner.contactMessage || inner.contactsArrayMessage) {
    return { type: 'other', content: 'Sent a contact' }
  }
  if (inner.locationMessage || inner.liveLocationMessage) {
    return { type: 'other', content: 'Sent a location' }
  }

  if (viewOnce) return { type: 'viewonce', content: 'Item sent in view once' }
  if (inner.pollUpdateMessage) return { type: 'other', content: 'Voted in a poll' }
  if (inner.callLogMesssage || inner.bcallMessage) return { type: 'other', content: 'Call log item' }
  return { type: 'other', content: 'Sent an item' }
}

// ─── viewOnceExtension ──────────────────────────────────────────────────
// Picks a file extension for a view-once item based on its inner message.
export function viewOnceExtension(inner) {
  if (inner?.imageMessage) return 'jpg'
  if (inner?.videoMessage) return 'mp4'
  if (inner?.audioMessage) return 'ogg'
  if (inner?.stickerMessage) return 'webp'
  return 'bin'
}

// ─── downloadViewOnce ───────────────────────────────────────────────────
// Downloads view-once media to disk. Baileys decrypts it transparently.
export async function downloadViewOnce(sock, m, id, ext) {
  try {
    // Crucial: pass the ORIGINAL envelope m — Baileys needs the wrapper
    // to find the media key, even if we already unwrapped it for detection.
    const buffer = await downloadMediaMessage(
      m,
      'buffer',
      {},
      { logger, reuploadRequest: sock.updateMediaMessage }
    )
    if (!buffer || buffer.length === 0) {
      console.log(`[media] viewonce download returned empty buffer for ${id}`)
      return null
    }

    const dir = './media/viewonce'
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })

    const safeId = String(id).replace(/[^A-Za-z0-9_-]/g, '_')
    const filePath = path.join(dir, `${safeId}.${ext}`)
    await fs.promises.writeFile(filePath, buffer)
    console.log(`[media] viewonce saved for ${id} → ${filePath} (${buffer.length} bytes)`)
    return filePath
  } catch (err) {
    console.log(`[media] viewonce download failed for ${id}: ${err?.message || err}`)
    logger.error(err)
    return null
  }
}
