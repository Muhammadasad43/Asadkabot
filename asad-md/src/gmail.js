// src/gmail.js — Gmail through the official Gmail REST API (OAuth refresh token). Optional: without the env
// variables below everything else in the bot works and the mail commands just say "not configured".
//
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN   (get the token once with tools/gmail-auth.mjs)

const env = (...names) => { for (const n of names) { const v = (process.env[n] || '').trim(); if (v) return v } return '' }
const CLIENT_ID = () => env('GOOGLE_CLIENT_ID', 'GMAIL_CLIENT_ID')
const CLIENT_SECRET = () => env('GOOGLE_CLIENT_SECRET', 'GMAIL_CLIENT_SECRET')
const REFRESH = () => env('GOOGLE_REFRESH_TOKEN', 'GMAIL_REFRESH_TOKEN')

export const gmailConfigured = () => !!(CLIENT_ID() && CLIENT_SECRET() && REFRESH())

let token = null // { value, exp }
async function accessToken() {
  if (token && token.exp > Date.now() + 60_000) return token.value
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID(), client_secret: CLIENT_SECRET(), refresh_token: REFRESH(), grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(20_000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok || !data.access_token) {
    const why = data.error_description || data.error || `HTTP ${res.status}`
    throw new Error(/invalid_grant/.test(String(data.error)) ? 'Gmail login expired (invalid_grant) — run tools/gmail-auth.mjs again and update GOOGLE_REFRESH_TOKEN' : `Gmail login failed: ${why}`)
  }
  token = { value: data.access_token, exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 }
  return token.value
}

async function api(path, opts = {}) {
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
    signal: AbortSignal.timeout(25_000),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Gmail API ${res.status}: ${data?.error?.message || 'request failed'}`)
  return data
}

const b64urlDecode = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || ''
const stripHtml = (h) => String(h).replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim()

function bodyOf(payload) {
  let plain = '', html = ''
  const walk = (p) => {
    if (!p) return
    if (p.mimeType === 'text/plain' && p.body?.data) plain += b64urlDecode(p.body.data) + '\n'
    else if (p.mimeType === 'text/html' && p.body?.data) html += b64urlDecode(p.body.data) + '\n'
    for (const c of p.parts || []) walk(c)
  }
  walk(payload)
  return (plain.trim() || stripHtml(html)).trim()
}

function shape(msg) {
  return {
    id: msg.id,
    from: header(msg, 'From'),
    to: header(msg, 'To'),
    subject: header(msg, 'Subject') || '(no subject)',
    date: header(msg, 'Date'),
    ts: Number(msg.internalDate) || 0,
    unread: (msg.labelIds || []).includes('UNREAD'),
    snippet: msg.snippet || '',
    body: bodyOf(msg.payload),
  }
}

// q = Gmail search text, e.g. "is:unread", "from:bank newer_than:2d"
export async function listMail({ q = 'in:inbox', max = 10 } = {}) {
  const list = await api(`messages?maxResults=${Math.min(Math.max(max, 1), 25)}&q=${encodeURIComponent(q)}`)
  const ids = (list.messages || []).map((m) => m.id)
  const out = []
  for (const id of ids) out.push(shape(await api(`messages/${id}?format=full`)))
  return out
}

export async function getMail(id) {
  return shape(await api(`messages/${id}?format=full`))
}

const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`)

export async function sendMail({ to, subject, body }) {
  if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(String(to || '').trim())) throw new Error('that does not look like an email address')
  const raw = [
    `To: ${to.trim()}`,
    `Subject: ${encWord(String(subject || '').replace(/[\r\n]+/g, ' '))}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(body || ''), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
  ].join('\r\n')
  const sent = await api('messages/send', { method: 'POST', body: JSON.stringify({ raw: Buffer.from(raw).toString('base64url') }) })
  return sent.id
}
