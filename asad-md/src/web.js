// src/web.js — live internet for +ChatGPT and the news details.
// No API keys: DuckDuckGo / Bing result pages + Google News RSS, then the text of the best pages.
// Everything is best-effort: if a site blocks the server, the others still answer.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

export const decodeHtml = (t) => String(t || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&')

export const stripTags = (h) =>
  decodeHtml(String(h || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' '))
    .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

export function pktNow() {
  try {
    return new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi', weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' PKT'
  } catch { return new Date().toISOString() }
}

async function get(url, { timeout = 9000, accept = 'text/html,*/*', max = 1_500_000 } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en-US,en;q=0.8,ur;q=0.6' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const text = await res.text()
  return text.length > max ? text.slice(0, max) : text
}

const hasUrdu = (s) => /[\u0600-\u06FF]/.test(s)

// ─── search engines ────────────────────────────────────────────────────
async function ddg(q) {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
    body: new URLSearchParams({ q, kl: 'wt-wt' }).toString(),
    signal: AbortSignal.timeout(9000),
  })
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`)
  const html = await res.text()
  const out = []
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g
  let m
  while ((m = re.exec(html)) && out.length < 8) {
    let url = decodeHtml(m[1])
    const u = url.match(/[?&]uddg=([^&]+)/)
    if (u) url = decodeURIComponent(u[1])
    if (url.startsWith('//')) url = 'https:' + url
    if (!/^https?:/.test(url) || /duckduckgo\.com\/y\.js/.test(url)) continue
    out.push({ title: stripTags(m[2]), url, snippet: stripTags(m[3] || ''), src: 'web' })
  }
  if (!out.length) throw new Error('DuckDuckGo gave no results')
  return out
}

function bingUrl(href) {
  const m = href.match(/[?&]u=a1([^&]+)/)
  if (!m) return href
  try { return Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') } catch { return href }
}
async function bing(q) {
  const html = await get(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en&cc=PK`)
  const out = []
  for (const b of html.match(/<li class="b_algo"[\s\S]*?<\/li>/g) || []) {
    const a = b.match(/<h2[^>]*><a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/)
    if (!a) continue
    const p = b.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    const url = bingUrl(decodeHtml(a[1]))
    if (!/^https?:/.test(url)) continue
    out.push({ title: stripTags(a[2]), url, snippet: stripTags(p?.[1] || ''), src: 'web' })
    if (out.length >= 8) break
  }
  if (!out.length) throw new Error('Bing gave no results')
  return out
}

async function googleNews(q) {
  const ur = hasUrdu(q)
  const xml = await get(
    `https://news.google.com/rss/search?q=${encodeURIComponent(q + ' when:7d')}&hl=${ur ? 'ur' : 'en-PK'}&gl=PK&ceid=PK:${ur ? 'ur' : 'en'}`,
    { accept: 'application/rss+xml, */*' }
  )
  const out = []
  for (const b of xml.match(/<item>[\s\S]*?<\/item>/g) || []) {
    const tag = (n) => (b.match(new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`)) || [])[1]
    const title = stripTags(tag('title'))
    if (!title) continue
    const when = Date.parse(stripTags(tag('pubDate')))
    out.push({
      title, url: stripTags(tag('link')), snippet: '', src: 'news',
      source: stripTags(tag('source')), time: when || 0,
    })
    if (out.length >= 8) break
  }
  if (!out.length) throw new Error('Google News gave no results')
  return out
}

export async function searchWeb(q) {
  const [a, n] = await Promise.allSettled([ddg(q).catch(() => bing(q)), googleNews(q)])
  const web = a.status === 'fulfilled' ? a.value : []
  const news = n.status === 'fulfilled' ? n.value : []
  return { web, news, errors: [a, n].filter((r) => r.status === 'rejected').map((r) => String(r.reason?.message || r.reason)) }
}

// the readable text of a page (first `limit` characters)
export async function pageText(url, limit = 3000) {
  const html = await get(url, { timeout: 8000 })
  const body = html
    .replace(/<(script|style|noscript|svg|header|footer|nav|form|aside)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
  // prefer the <article> / <main> block when there is one
  const main = body.match(/<article[\s\S]*?<\/article>/i) || body.match(/<main[\s\S]*?<\/main>/i)
  const paras = ((main ? main[0] : body).match(/<p[\s\S]*?<\/p>/gi) || []).map(stripTags).filter((t) => t.length > 40)
  let text = paras.join('\n')
  if (text.length < 300) text = stripTags(main ? main[0] : body)
  return text.slice(0, limit)
}

// ─── should this question look at the internet? ────────────────────────
export function wantsWeb(query) {
  if (String(process.env.ASADMD_CHATGPT_WEB ?? '1') === '0') return false
  const q = String(query || '').trim()
  if (q.split(/\s+/).length < 2 && q.length < 12) return false
  if (/^(hi|hello|hey|salam|assalam|aoa|thanks|thank you|shukriya|ok|okay)\b/i.test(q) && q.length < 25) return false
  if (/\b(translate|rewrite|rephrase|proofread|poem|poetry|ghazal|shayari|essay|joke|story|code|script|function|regex|sql)\b/i.test(q) && !/\b(latest|today|news|now|current)\b/i.test(q)) return false
  return true
}

// Searches, reads the best pages and returns text for the model + the sources used.
export async function webContext(query, { pages = 2, maxChars = 9000 } = {}) {
  const q = String(query || '').replace(/\s+/g, ' ').trim().slice(0, 200)
  const { web, news, errors } = await searchWeb(q)
  if (!web.length && !news.length) throw new Error(errors[0] || 'no results')
  const lines = [`Today is ${pktNow()}.`, 'WEB RESULTS (live from the internet just now):']
  const sources = []
  let n = 0
  for (const r of web.slice(0, 5)) {
    n++
    lines.push(`[${n}] ${r.title}\n    ${r.url}${r.snippet ? `\n    ${r.snippet}` : ''}`)
    sources.push({ title: r.title, url: r.url })
  }
  if (news.length) {
    lines.push('LATEST NEWS HEADLINES:')
    for (const r of news.slice(0, 6)) {
      const age = r.time ? ` (${new Date(r.time).toLocaleDateString('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short' })})` : ''
      lines.push(`- ${r.title}${r.source ? ` — ${r.source}` : ''}${age}`)
    }
  }
  // read the first pages for real detail
  const reads = await Promise.allSettled(
    web.filter((r) => !/(youtube\.com|facebook\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com)/.test(r.url)).slice(0, pages)
      .map(async (r) => ({ r, text: await pageText(r.url, 2200) }))
  )
  for (const x of reads) {
    if (x.status === 'fulfilled' && x.value.text.length > 200) lines.push(`PAGE TEXT from ${x.value.r.url}:\n${x.value.text}`)
  }
  return { text: lines.join('\n').slice(0, maxChars), sources }
}
