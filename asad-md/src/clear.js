// src/clear.js — +Clear / +ClearAll : erase what the bot saved (messages + media), optionally after a backup to Telegram.
//
//   +ClearAll                        everything saved (asks "confirm" first)
//   +ClearAll backup media           media files go to Telegram first, then everything is cleared
//   +ClearAll backup chats           the chats go to Telegram as a text file (+ json), then everything is cleared
//   +ClearAll backup all             chats AND media go to Telegram, then everything is cleared
//   +Clear [all] ...                 same thing ("+Clear all" = "+ClearAll")
//   +Clear                           only THIS chat (type it inside that inbox / group), same backup words
//   +Clear 03001234567 backup all    only that person's chat, from anywhere
//
// "Clear" means the bot's saved copy (messages + files on the server). Your real WhatsApp chats are never touched.
// A backup that fails stops everything: nothing is deleted unless the backup is complete.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { jidNormalizedUser } from '@whiskeysockets/baileys'
import { TG_READY, tgSendFile, tgSendDocument } from './vault.js'

const MEDIA_DIRS = ['./media/voice', './media/photo', './media/video', './media/viewonce']
const GAP_MS = 3200 // Telegram allows roughly 20 messages a minute in a group
const TG_MAX = 49 * 1048576
const CONFIRM_TTL_MS = 60_000
const pending = new Map() // owner -> { key, createdAt }
const running = new Set()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const digits = (s) => String(s || '').replace(/\D/g, '')

function pkt(ts) {
  try { return new Date(Number(ts)).toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) } catch { return '' }
}

// words → { all, number, confirm, backup: null|'media'|'chats'|'all', error }
export function parseClear(cmd, args) {
  const toks = args.map((a) => a.toLowerCase())
  let all = cmd === '+clearall'
  const out = { all, number: null, confirm: false, backup: null, error: null }
  const rest = []
  for (const t of toks) {
    if (t === 'confirm') out.confirm = true
    else if (t === 'all' && !rest.length && !out.all && !out.number) out.all = true
    else rest.push(t)
  }
  let i = 0
  if (!out.all && rest[0] && digits(rest[0]).length >= 7 && /^\+?[\d-]+$/.test(rest[0])) { out.number = digits(rest[0]); i = 1 }
  if (rest[i] === 'backup' || rest[i] === 'bckup' || rest[i] === 'backups') {
    const w = rest[i + 1] || ''
    if (/^(media|medias|nedia|files|file)$/.test(w)) out.backup = 'media'
    else if (/^(chat|chats|messages|msgs|text)$/.test(w)) out.backup = 'chats'
    else if (/^(all|both|everything)$/.test(w)) out.backup = 'all'
    else out.error = 'Backup ke baad likho: *media*, *chats* ya *all* (jaise: +ClearAll backup all).'
  } else if (rest[i]) {
    out.error = `Samajh nahi aaya: "${rest[i]}". Misal: +ClearAll, +ClearAll backup media, +Clear backup all, +Clear 03001234567 backup chats.`
  }
  return out
}

const sizeOf = (p) => { try { return fs.statSync(p).size } catch { return -1 } }
const mb = (n) => (n / 1048576).toFixed(n > 10485760 ? 0 : 1)

function chatMatches(r, origin, number) {
  if (number) {
    const tail = number.slice(-10)
    return [r.chat_jid, r.sender_jid, r.sender_pn].some((j) => digits(j).endsWith(tail))
  }
  const o = jidNormalizedUser(origin || '')
  if (r.chat_jid === origin || r.chat_jid === o) return true
  if (o.endsWith('@s.whatsapp.net') && r.sender_pn && digits(r.sender_pn) === digits(o)) return true
  return false
}

function chatText(rows, owner) {
  const byChat = new Map()
  for (const r of rows) {
    const k = r.chat_jid || 'unknown'
    if (!byChat.has(k)) byChat.set(k, [])
    byChat.get(k).push(r)
  }
  const out = [`Asad MD chat backup — ${owner} — ${pkt(Date.now())} PKT — ${rows.length} messages`, '']
  for (const [jid, list] of byChat) {
    const name = list.find((r) => r.chat_name)?.chat_name || list.find((r) => r.sender_name && !r.sender_jid?.includes('@g.us'))?.sender_name || jid
    out.push(`════════ ${name} (${jid}) ════════`)
    for (const r of list.sort((a, b) => a.timestamp - b.timestamp)) {
      const media = r.media_path ? `  [file: ${path.basename(r.media_path)}]` : ''
      out.push(`[${pkt(r.timestamp)}] ${r.sender_name || r.sender_jid}: ${String(r.content ?? '').replace(/\n/g, '\n    ')}${r.deleted ? '  (deleted by sender)' : ''}${media}`)
    }
    out.push('')
  }
  return out.join('\n')
}

// one file → Telegram (retries when Telegram says "slow down")
async function sendWithRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try { return await fn() } catch (e) {
      const wait = String(e?.message || '').match(/retry after (\d+)/i)
      if (wait && attempt < 4) { await sleep((Number(wait[1]) + 1) * 1000); continue }
      throw e
    }
  }
}

const kindOf = (r) => (r.type === 'voice' ? 'audio' : r.type === 'photo' ? 'image' : r.type === 'video' ? 'video' : r.type === 'viewonce' ? (/\.(jpe?g|png|webp)$/i.test(r.media_path) ? 'image' : /\.(mp4|mov|3gp)$/i.test(r.media_path) ? 'video' : /\.(ogg|opus|mp3|m4a)$/i.test(r.media_path) ? 'audio' : 'document') : 'document')

/**
 * adapter: { owner, ownJid, rows(): Promise<row[]>, removeWhere(fn): Promise<n>, wipeAll(): Promise<n> }
 * origin : the chat where the command was typed
 */
export async function cmdClear(sock, m, cmd, args, adapter, origin) {
  const say = (text) => sock.sendMessage(adapter.ownJid, { text })
  const opt = parseClear(cmd, args)
  if (opt.error) return say(`⚠️ ${opt.error}`)
  if (opt.backup && !TG_READY) return say('⚠️ Backup ke liye Telegram set hona chahiye (TELEGRAM_BOT_TOKEN aur TELEGRAM_CHAT_ID). Abhi Telegram connected nahi hai, is liye kuch delete nahi kiya.')
  if (running.has(adapter.owner)) return say('⏳ Pehle wala clear/backup abhi chal raha hai. Khatam hone do.')

  // which chat(s)?
  const everything = await adapter.rows()
  let scopeLabel
  let test
  if (opt.all) { scopeLabel = 'SAARI chats'; test = () => true }
  else if (opt.number) { scopeLabel = `+${opt.number} ki chat`; test = (r) => chatMatches(r, null, opt.number) }
  else {
    const o = String(origin || '')
    if (!o || o === adapter.ownJid || /@bot$/i.test(o) || /^1313555/.test(o)) {
      return say('⚠️ Ye *+Clear* sirf usi chat ko clear karta hai jis mein likha jaye. Apne chat mein likhoge to koi chat nahi milti. Kisi inbox/group mein likho, ya number do (+Clear 03001234567), ya poora saaf karne ke liye *+ClearAll* likho.')
    }
    scopeLabel = 'Is chat'; test = (r) => chatMatches(r, o, null)
  }
  const rows = everything.filter(test)
  const files = rows.filter((r) => r.media_path && sizeOf(r.media_path) >= 0)
  const bytes = files.reduce((a, r) => a + Math.max(0, sizeOf(r.media_path)), 0)
  const summary = `${scopeLabel}: ${rows.length} messages, ${files.length} media files (${mb(bytes)} MB)`

  // plain delete (no backup) needs a "confirm"
  const sig = `${opt.all ? 'all' : opt.number || origin}`
  if (!opt.backup) {
    if (!opt.confirm) {
      pending.set(adapter.owner, { key: sig, createdAt: Date.now() })
      const again = opt.all ? '+ClearAll confirm' : opt.number ? `+Clear ${opt.number} confirm` : '+Clear confirm'
      return say(`⚠️ ${summary}.\nYe sab *hamesha ke liye* delete ho jayega (backup ke bina).\n\n60 second ke andar likho: *${again}*\nYa pehle Telegram backup lo: *+ClearAll backup all*`)
    }
    const p = pending.get(adapter.owner)
    if (!p || p.key !== sig || Date.now() - p.createdAt > CONFIRM_TTL_MS) return say('⚠️ Confirm ka waqt khatam ho gaya (ya pehle command nahi bheja). Pehle wahi command bina confirm ke likho.')
    pending.delete(adapter.owner)
  }

  if (!rows.length && !opt.all) return say(`ℹ️ ${scopeLabel} ka kuch saved nahi mila.`)
  running.add(adapter.owner)
  try {
    const wantChats = opt.backup === 'chats' || opt.backup === 'all'
    const wantMedia = opt.backup === 'media' || opt.backup === 'all'
    if (opt.backup) await say(`🗄️ Backup shuru: ${summary}.\nTelegram par bheja ja raha hai; mukammal hone par hi delete hoga.`)

    // 1) chats → Telegram (text + json)
    if (wantChats) {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-')
      const txt = Buffer.from(chatText(rows, adapter.owner), 'utf8')
      const json = zlib.gzipSync(Buffer.from(JSON.stringify(rows)))
      if (txt.length > TG_MAX || json.length > TG_MAX) return say('⚠️ Chats ki file Telegram ki 49 MB hadd se bari hai. Kuch delete nahi kiya. Pehle chhote hisson mein (+Clear <number>) try karo.')
      await sendWithRetry(() => tgSendDocument(txt, `chats-${stamp}.txt`, `🗄️ Chat backup (${scopeLabel}) • ${rows.length} messages • ${adapter.owner}`, 'text/plain'))
      await sendWithRetry(() => tgSendDocument(json, `chats-${stamp}.json.gz`, `🗄️ Chat backup (json) • ${rows.length} messages`, 'application/gzip'))
    }

    // 2) media → Telegram, one by one
    const keep = new Set() // files that stay (too big for Telegram)
    if (wantMedia) {
      let done = 0
      for (const r of files) {
        const size = sizeOf(r.media_path)
        if (size > TG_MAX) { keep.add(r.media_path); continue }
        const buf = fs.readFileSync(r.media_path)
        const head = `🗄️ ${r.sender_name || r.sender_jid}${r.chat_name ? ` @ ${r.chat_name}` : ''} • ${pkt(r.timestamp)}${r.content && !/^Sent a|^Voice note|^Photo$/.test(r.content) ? `\n${String(r.content).slice(0, 200)}` : ''}`
        await sendWithRetry(() => tgSendFile(kindOf(r), buf, { mimetype: undefined, fileName: path.basename(r.media_path), ptt: r.type === 'voice', caption: '' }, head, r.id))
        done++
        if (done % 25 === 0) await say(`🗄️ Backup: ${done}/${files.length} files Telegram par pahunch gayi…`)
        await sleep(GAP_MS)
      }
      if (keep.size) await say(`ℹ️ ${keep.size} file(s) Telegram ke liye bohat bari thi (49 MB se upar); wo delete nahi hongi.`)
    }

    // 3) now delete
    let removed
    if (opt.all) removed = await adapter.wipeAll()
    else removed = await adapter.removeWhere(test)
    let freed = 0
    const unlink = (p) => { const s = sizeOf(p); if (s >= 0 && !keep.has(p)) { try { fs.unlinkSync(p); freed += s } catch { /* already gone */ } } }
    if (opt.all) {
      for (const dir of MEDIA_DIRS) { try { for (const f of fs.readdirSync(dir)) unlink(path.join(dir, f)) } catch { /* no folder */ } }
    } else for (const r of files) unlink(r.media_path)

    await say(`✅ Clear mukammal (${scopeLabel}).\n🗑️ ${removed} messages aur ${mb(freed)} MB media server se hata di.` + (opt.backup ? `\n🗄️ Backup Telegram group mein hai (${opt.backup === 'all' ? 'chats + media' : opt.backup === 'media' ? 'media' : 'chats'}).` : '') + '\n(WhatsApp ki apni chats ko kuch nahi hua.)')
    console.log(`[clear] ${adapter.owner}: ${scopeLabel} — ${removed} messages, ${mb(freed)} MB, backup=${opt.backup || 'none'}`)
  } catch (e) {
    console.log(`[clear] failed: ${e?.message || e}`)
    await say(`❌ Backup/clear beech mein ruk gaya: ${String(e?.message || e).slice(0, 200)}\nKuch delete nahi kiya. Dobara try kar sakte ho.`).catch(() => {})
  } finally {
    running.delete(adapter.owner)
  }
}
