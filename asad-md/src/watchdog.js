// src/watchdog.js — ONE watchdog that keeps the main number AND every linked device alive.
//
// Each WhatsApp connection registers itself with registerLink(). Every 45 s the watchdog looks at all of them:
//   1. online but nothing received for ASADMD_QUIET_RECONNECT_MIN minutes (default 30) -> refresh the connection
//      (the "half-dead" socket: sending works, WhatsApp no longer delivers incoming messages);
//   2. online but WhatsApp does not answer a ping twice in a row -> reconnect;
//   3. offline / stuck connecting for more than 2.5 minutes -> open a new connection.
const QUIET_MIN = Number(process.env.ASADMD_QUIET_RECONNECT_MIN ?? 30)
const STUCK_MS = 150_000
const links = new Map() // name -> { link, pingFails, lastQuiet, lastForce }
let timer = null

export async function pingSock(sock) {
  await Promise.race([
    sock.query({ tag: 'iq', attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' }, content: [{ tag: 'ping', attrs: {} }] }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('ping timeout')), 20_000)),
  ])
}

// link = {
//   snapshot(): null (skip now) | false (gone, forget it) | { online, since, lastInbound },
//   ping?(): Promise, reconnect(why): end the socket (the normal close handler reconnects), reopen(): start a new one
// }
export function registerLink(name, link) {
  links.set(name, { link, pingFails: 0, lastQuiet: 0, lastForce: 0 })
  if (!timer) { timer = setInterval(() => tick().catch(() => {}), 45_000); timer.unref?.() }
}
export function unregisterLink(name) { links.delete(name) }

export async function tick() {
  const now = Date.now()
  for (const [name, e] of [...links]) {
    try {
      const s = e.link.snapshot()
      if (s === false) { links.delete(name); continue }
      if (!s) continue
      if (s.online) {
        const idle = now - Math.max(s.lastInbound || 0, s.since || 0)
        if (QUIET_MIN > 0 && idle > QUIET_MIN * 60_000 && now - e.lastQuiet > QUIET_MIN * 60_000) {
          e.lastQuiet = now
          console.log(`[watchdog] ${name}: nothing received for ${Math.round(idle / 60000)} min — refreshing the connection`)
          await e.link.reconnect('no incoming events')
          continue
        }
        if (e.link.ping) {
          try { await e.link.ping(); e.pingFails = 0 } catch (err) {
            e.pingFails += 1
            console.log(`[watchdog] ${name}: WhatsApp did not answer (${e.pingFails}/2): ${err?.message || err}`)
            if (e.pingFails >= 2) { e.pingFails = 0; console.log(`[watchdog] ${name}: connection is dead — reconnecting now`); await e.link.reconnect('connection lost') }
          }
        }
      } else {
        e.pingFails = 0
        if (now - (s.since || now) > STUCK_MS && now - e.lastForce > STUCK_MS) {
          e.lastForce = now
          console.log(`[watchdog] ${name}: offline for ${Math.round((now - s.since) / 60000 * 10) / 10} min — opening a new connection`)
          await e.link.reopen()
        }
      }
    } catch (err) { console.log(`[watchdog] ${name}: error: ${err?.message || err}`) }
  }
}
