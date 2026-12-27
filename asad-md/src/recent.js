// src/recent.js — short in-memory memory of the latest messages of every chat.
//
// Used by "+ChatGPT summary". It sees messages in BOTH directions (yours too) and in every
// group, even those that are not saved to the database. It is kept in RAM only: it is empty
// after a restart, never written to disk or the database, and capped in size.

import { normalizeMessageContent } from '@whiskeysockets/baileys'

const MAX_CHATS = 200
const MAX_PER_CHAT = 200
const MAX_TEXT = 400

const userPart = (j) => String(j || '').split('@')[0].split(':')[0]
const buffers = new Map() // owner -> Map(chatKey -> [{ id, ts, from, fromMe, text }])

function describe(inner) {
  if (!inner || typeof inner !== 'object') return ''
  if (inner.conversation) return inner.conversation
  if (inner.extendedTextMessage?.text) return inner.extendedTextMessage.text
  if (inner.imageMessage) return `[photo]${inner.imageMessage.caption ? ' ' + inner.imageMessage.caption : ''}`
  if (inner.videoMessage) return `[video]${inner.videoMessage.caption ? ' ' + inner.videoMessage.caption : ''}`
  if (inner.audioMessage) return inner.audioMessage.ptt ? '[voice note]' : '[audio]'
  if (inner.documentMessage) return `[file: ${inner.documentMessage.fileName || 'document'}]`
  if (inner.stickerMessage) return '[sticker]'
  if (inner.contactMessage) return '[contact]'
  if (inner.locationMessage) return '[location]'
  if (inner.pollCreationMessage) return `[poll: ${inner.pollCreationMessage.name || ''}]`
  return ''
}

export function recordRecent(owner, messages) {
  try {
    let chats = buffers.get(owner)
    if (!chats) buffers.set(owner, (chats = new Map()))
    for (const m of messages || []) {
      if (!m?.key?.remoteJid || !m.message) continue
      const jid = m.key.remoteJid
      if (jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue
      const inner = normalizeMessageContent(m.message)
      if (inner?.protocolMessage || inner?.reactionMessage) continue
      const text = String(describe(inner)).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
      if (!text) continue
      const ts = (() => {
        const t = m.messageTimestamp
        const n = t && typeof t.toNumber === 'function' ? t.toNumber() : Number(t)
        return Number.isFinite(n) && n > 0 ? (n > 1e12 ? n : n * 1000) : Date.now()
      })()
      const entry = {
        id: m.key.id,
        ts,
        fromMe: !!m.key.fromMe,
        from: m.key.fromMe ? 'Me' : m.pushName || userPart(m.key.participant || jid),
        who: m.key.fromMe ? '' : userPart(m.key.participant || m.key.remoteJidAlt || jid),
        text,
      }
      for (const key of new Set([userPart(jid), userPart(m.key.remoteJidAlt)].filter(Boolean))) {
        let list = chats.get(key)
        if (!list) {
          if (chats.size >= MAX_CHATS) chats.delete(chats.keys().next().value) // drop the oldest chat
          chats.set(key, (list = []))
        }
        if (entry.id && list.some((e) => e.id === entry.id)) continue
        list.push(entry)
        if (list.length > MAX_PER_CHAT) list.shift()
      }
    }
  } catch { /* never break message handling */ }
}

// the buffered message with this id (any chat, either direction) or null
export function findRecentById(owner, id) {
  const chats = buffers.get(owner)
  if (!chats || !id) return null
  for (const list of chats.values()) {
    for (let i = list.length - 1; i >= 0; i--) if (list[i].id === id) return list[i]
  }
  return null
}

// keys: user parts of the chat's jids (remoteJid, remoteJidAlt, ...)
export function getRecent(owner, keys) {
  const chats = buffers.get(owner)
  if (!chats) return []
  const out = new Map()
  for (const k of keys) for (const e of chats.get(k) || []) out.set(e.id || `${e.ts}:${e.text}`, e)
  return [...out.values()].sort((a, b) => a.ts - b.ts)
}

// the chats seen since the last restart, newest first (for the Messenger control room: +Chats / +Read)
export function listChats(owner) {
  const chats = buffers.get(owner)
  if (!chats) return []
  const seen = new Set()
  const out = []
  for (const [key, list] of chats) {
    if (seen.has(list) || !list.length) continue
    seen.add(list)
    const last = list[list.length - 1]
    const incoming = [...list].reverse().find((e) => !e.fromMe)
    out.push({ key, keys: [...chats].filter(([, l]) => l === list).map(([k]) => k), name: incoming?.from || key, ts: last.ts, last: last.text, fromMe: last.fromMe, count: list.length, group: /^\d{15,}$/.test(key) && key.startsWith('1203') })
  }
  return out.sort((a, b) => b.ts - a.ts)
}
