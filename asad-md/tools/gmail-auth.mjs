// tools/gmail-auth.mjs — one-time helper that prints your GOOGLE_REFRESH_TOKEN.
//
// Before: Google Cloud Console → create a project → enable "Gmail API" → OAuth consent screen
//   (publish it "In production", otherwise the token dies after 7 days) → Credentials → "OAuth client ID"
//   → type "Desktop app". Copy the client id and secret.
//
// Run (Termux / PC):   GOOGLE_CLIENT_ID=xxx GOOGLE_CLIENT_SECRET=yyy node tools/gmail-auth.mjs
// Open the printed link in the browser of the same device, allow access, and copy the printed token into Render.
import http from 'node:http'

const id = process.env.GOOGLE_CLIENT_ID
const secret = process.env.GOOGLE_CLIENT_SECRET
if (!id || !secret) { console.log('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET first.'); process.exit(1) }
const PORT = 8085
const redirect = `http://localhost:${PORT}`
const scope = 'https://www.googleapis.com/auth/gmail.readonly' // read-only is all the daily summary needs
const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', scope, access_type: 'offline', prompt: 'consent' })

const server = http.createServer(async (req, res) => {
  const code = new URL(req.url, redirect).searchParams.get('code')
  if (!code) { res.end('waiting…'); return }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: id, client_secret: secret, redirect_uri: redirect, grant_type: 'authorization_code' }),
  })
  const d = await r.json()
  res.end(d.refresh_token ? 'Done — go back to the terminal.' : 'No refresh token: ' + JSON.stringify(d))
  console.log(d.refresh_token ? `\nGOOGLE_REFRESH_TOKEN=${d.refresh_token}\n` : `\nFailed: ${JSON.stringify(d)}\n`)
  server.close(); process.exit(0)
})
server.listen(PORT, () => console.log(`Open this link in your browser:\n\n${url}\n`))
