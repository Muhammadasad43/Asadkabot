// src/index.js
// Asad MD entry point: pairing-code login, reconnect logic, event wiring.
//
// Auth state lives in Postgres (src/auth-store.js) with a local disk
// cache in ./auth-cache/ so short Neon outages do not force a re-pair.
//
// Env vars:
//   DATABASE_URL   required — Neon Postgres connection string
//   ASADMD_PHONE_NUMBER   required on headless hosts; optional on Termux (interactive)
//   PORT           optional — health endpoint port (defaults to 10000)

import './quiet.js'; // must stay first: hides Baileys' raw JSON log noise
import fs from 'node:fs';
import { startScheduler, setSchedulerOnline } from './schedule.js';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import pino from 'pino';
import express from 'express';
import makeWASocket, {
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  jidNormalizedUser,
  normalizeMessageContent,
  initAuthCreds,
  proto,
} from '@whiskeysockets/baileys';

import { warmDb, pool as dbPool } from './store.js'; // also creates the pool on first import
import { usePgAuthState, closePgAuth } from './auth-store.js';
import { startLinkedDevices, setMainSock, getDeviceSock } from './devices.js';
import { startConvo, consumeConvoUpload } from './convo.js';
import { loadSettings, toCanonical } from './settings.js';
import { backupRouter, BACKUP_PORT } from './backup.js';
import { getLiveWaVersion } from './wa-version.js';
import { startDailyNews } from './news.js';
import { recordRecent } from './recent.js';
import { autoreplyObserve } from './autoreply.js';

// The command prefix is configurable (+ChangePrefix) and lives in settings.js.
// toCanonical() turns "<prefix>Command" into "+Command" so commands.js stays unchanged.
// Commands sent while the bot was restarting still run if they are fresh enough.
const MAX_COMMAND_AGE_SECONDS = 300;
// Baileys' own logger stays silent (its decrypt/retry messages are harmless noise).
// Use ASADMD_LOG_LEVEL=debug only when debugging; the generic LOG_LEVEL is ignored.
const logger = pino({ level: process.env.ASADMD_LOG_LEVEL || 'silent' });

// Local cache directory — mirrors auth state to disk so a Neon hiccup
// does not force a re-pair. Not authoritative; Postgres is the source
// of truth. Deleted only by manual intervention.
const AUTH_CACHE_DIR = './auth-cache';
fs.mkdirSync(AUTH_CACHE_DIR, { recursive: true });
fs.mkdirSync('./media/voice', { recursive: true });
fs.mkdirSync('./media/viewonce', { recursive: true });

let phoneNumber = null;
let reconnectAttempts = 0;
const seenCommandIds = new Set();

// ---------- local auth cache helpers ----------

function cachePath(key) {
  return path.join(AUTH_CACHE_DIR, key.replace(/[^A-Za-z0-9_-]/g, '_') + '.json');
}

function writeCache(key, value) {
  try {
    fs.writeFileSync(cachePath(key), JSON.stringify(value, (k, v) => {
      if (v instanceof Uint8Array) return { __buf: Buffer.from(v).toString('base64') };
      if (v && v.type === 'Buffer' && Array.isArray(v.data)) {
        return { __buf: Buffer.from(v.data).toString('base64') };
      }
      return v;
    }));
  } catch (e) {
    console.log(`[cache] write ${key} failed: ${e?.message || e}`);
  }
}

function readCache(key) {
  try {
    const p = cachePath(key);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'), (k, v) => {
      if (v && typeof v === 'object' && typeof v.__buf === 'string') {
        return Buffer.from(v.__buf, 'base64');
      }
      return v;
    });
  } catch (e) {
    console.log(`[cache] read ${key} failed: ${e?.message || e}`);
    return null;
  }
}

// Wraps the Postgres auth state with a local cache layer:
//   - reads: try Postgres first, fall back to cache on failure
//   - writes: always write to Postgres, always write to cache
// If Postgres is unreachable at boot but cache has valid creds, the bot
// still connects. saveCreds will retry Neon on the next save.
async function useCachedPgAuthState() {
  let pgState;
  let pgSaveCreds;
  let pgClearAuth;
  let pgAvailable = true;

  try {
    const r = await usePgAuthState();
    pgState = r.state;
    pgSaveCreds = r.saveCreds;
    pgClearAuth = r.clearAuth;
    console.log('[auth] Postgres auth state loaded');
  } catch (e) {
    pgAvailable = false;
    console.log(`[auth] Postgres unavailable at boot: ${e?.message || e}`);
    // fall back entirely to local cache
    const cachedCreds = readCache('creds');
    pgState = {
      creds: cachedCreds || initAuthCreds(),
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            const v = readCache(`${type}:${id}`);
            if (v !== null) out[id] = (type === 'app-state-sync-key' && v) ? proto.Message.AppStateSyncKeyData.fromObject(v) : v;
          }
          return out;
        },
        set: async () => {
          /* local-cache-only mode: writes handled by saveCreds below */
        },
      },
    };
  }

  // Always mirror creds to cache immediately after Postgres save
  const saveCreds = async () => {
    writeCache('creds', pgState.creds);
    if (pgAvailable && pgSaveCreds) {
      try {
        await pgSaveCreds();
      } catch (e) {
        console.log(`[auth] Postgres saveCreds failed (cache safe): ${e?.message || e}`);
      }
    }
  };

  return {
    state: pgState,
    saveCreds,
    clearAuth: async () => {
      // Wipe cache
      try {
        for (const f of fs.readdirSync(AUTH_CACHE_DIR)) fs.unlinkSync(path.join(AUTH_CACHE_DIR, f));
      } catch { /* non-fatal */ }
      if (pgAvailable && pgClearAuth) await pgClearAuth();
    },
  };
}

// ---------- guarded loading of Part 2 / Part 3 modules ----------

const MODULES = {
  handlers: { loader: () => import('./handlers.js'), file: 'handlers.js' },
  commands: { loader: () => import('./commands.js'), file: 'commands.js' },
};

async function callModule(name, fn, ...args) {
  const { loader, file } = MODULES[name];
  if (!fs.existsSync(new URL(`./${file}`, import.meta.url))) {
    console.log(`[Asad MD] ${file} not yet present - skipping ${fn}`);
    return;
  }
  let mod;
  try {
    mod = await loader();
  } catch (e) {
    console.error(`[Asad MD] failed to load ${file}:`, e);
    return;
  }
  if (typeof mod[fn] !== 'function') {
    console.log(`[Asad MD] ${file} has no export "${fn}" - skipping`);
    return;
  }
  try {
    await mod[fn](...args);
  } catch (e) {
    console.error(`[Asad MD] ${fn} threw an error:`, e);
  }
}

// ---------- helpers ----------

async function askPhoneNumber() {
  if (!process.stdin.isTTY) {
    console.error('[Asad MD] First-run login needs ASADMD_PHONE_NUMBER env var or an interactive terminal.');
    process.exit(1);
  }
  const rl = readline.createInterface({ input, output });
  try {
    while (true) {
      const answer = await rl.question(
        '\nEnter your WhatsApp number with country code, digits only (e.g. 923001234567): '
      );
      const digits = answer.replace(/\D/g, '');
      if (digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0')) return digits;
      console.log('That does not look right. Use the country code, no "+", no leading 0, 8-15 digits.');
    }
  } finally {
    rl.close();
  }
}

function isSelfChat(sock, key) {
  const mine = new Set(
    [sock.user?.id, sock.user?.lid].filter(Boolean).map((j) => jidNormalizedUser(j))
  );
  return [key.remoteJid, key.remoteJidAlt]
    .filter(Boolean)
    .some((j) => mine.has(jidNormalizedUser(j)));
}

function getText(message) {
  const content = normalizeMessageContent(message);
  // photos / videos / files can carry a command in their caption (e.g. a photo with +ChatGPT)
  return (
    content?.conversation ??
    content?.extendedTextMessage?.text ??
    content?.imageMessage?.caption ??
    content?.videoMessage?.caption ??
    content?.documentMessage?.caption ??
    ''
  );
}

function toSeconds(ts) {
  if (ts && typeof ts.toNumber === 'function') ts = ts.toNumber();
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? (n > 1e12 ? n / 1000 : n) : 0;
}

async function maybeRunCommand(sock, m) {
  // Only messages sent from MY account count (fromMe) — nobody else can run commands.
  if (!m?.key?.fromMe || !m.message) return;
  if (await consumeConvoUpload(sock, m, 'main').catch(() => false)) return;
  const self = isSelfChat(sock, m.key);

  const text = toCanonical(getText(m.message));
  if (!text) return;

  const ts = toSeconds(m.messageTimestamp);
  if (ts && Date.now() / 1000 - ts > MAX_COMMAND_AGE_SECONDS) return;

  if (m.key.id) {
    if (seenCommandIds.has(m.key.id)) return;
    seenCommandIds.add(m.key.id);
    if (seenCommandIds.size > 500) seenCommandIds.delete(seenCommandIds.values().next().value);
  }

  await callModule('commands', 'handleCommand', sock, m, text, { self });
}

// ---------- health endpoint ----------

function startHealthServer() {
  // Embedded mode (inside another service that already owns $PORT, i.e. Render with
  // Flask): no public server here. The backup download routes are served on a
  // private loopback port and Flask forwards /backup/* to it.
  if (process.env.ASADMD_EMBEDDED === '1') {
    const inner = express();
    inner.disable('x-powered-by');
    inner.use(backupRouter());
    const srv = inner.listen(BACKUP_PORT, '127.0.0.1', () => {
      console.log(`[Asad MD] backup service on 127.0.0.1:${BACKUP_PORT}`);
    });
    srv.on('error', (e) => console.log(`[Asad MD] backup service could not start: ${e?.message || e}`));
    return;
  }
  const app = express();
  app.disable('x-powered-by');
  app.use(backupRouter());
  app.get('/health', (req, res) => res.status(200).send('ok'));
  app.get('/', (req, res) => res.status(200).send('Asad MD is running'));
  const port = Number(process.env.ASADMD_HEALTH_PORT || process.env.PORT) || 10000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`[Asad MD] health endpoint on :${port}`);
  });
}

// ---------- main ----------

let currentSock = null;
let archiveQueue = Promise.resolve();


// ---------- Signal session self-heal ("Bad MAC") ----------
// "Session error: Bad MAC" means the encryption session with ONE device is out of sync, so
// every message from it (for example your phone's commands) is silently dropped, while sending
// (news, schedules, the agent) still works. Deleting just that session lets WhatsApp set up a
// fresh one on the next message. libsignal prints the failing address in the error text.
const badMac = new Map(); // address -> [timestamps]
const healedAt = new Map(); // address -> time of last heal
let healing = false;
let lastHealAny = 0; // while WhatsApp renegotiates a session, a few decrypt errors are normal

async function deleteSessions(addresses) {
  for (const addr of addresses) {
    try {
      await dbPool.query('DELETE FROM asadmd_auth WHERE key = $1', [`session:${addr}`]);
    } catch (e) {
      console.log(`[heal] could not delete session ${addr}: ${e?.message || e}`);
    }
  }
}

async function healSessions(addresses, why) {
  if (healing) return;
  healing = true;
  try {
    console.log(`[heal] ${why}: resetting encryption session(s) ${addresses.join(', ')}`);
    await deleteSessions(addresses);
    // the running socket keeps sessions in memory: reconnect so it starts clean
    try { activeSock?.end(new Error('heal: sessions reset')); } catch { /* ignore */ }
  } finally {
    setTimeout(() => { healing = false; }, 15_000);
  }
}

const origConsoleError = console.error.bind(console);
console.error = (...args) => {
  try {
    const text = args.map((a) => (typeof a === 'string' ? a : a?.stack || a?.message || '')).join(' ');
    if (text.includes('Bad MAC')) {
      const addr = (text.match(/([0-9A-Za-z]+(?:_\d+)?\.\d+) \[as awaitable\]/) || [])[1];
      if (addr && Date.now() - lastHealAny > 3 * 60_000) {
        const now = Date.now();
        const list = (badMac.get(addr) || []).filter((t) => now - t < 5 * 60_000);
        list.push(now);
        badMac.set(addr, list);
        if (list.length >= 4 && now - (healedAt.get(addr) || 0) > 10 * 60_000) {
          healedAt.set(addr, now);
          lastHealAny = now;
          badMac.delete(addr);
          healSessions([addr], `Bad MAC x${list.length}`).catch(() => {});
        }
      }
      return; // do not flood the logs with the same stack trace
    }
  } catch { /* never break logging */ }
  origConsoleError(...args);
};

// One-time sweep after this update: reset the sessions between the bot and YOUR OWN other
// devices (your phone). They renegotiate automatically. Runs once per installation.
let sweepTried = false;
async function ownSessionSweep(sock) {
  if (sweepTried) return; // at most once per process, even if saving the flag fails
  sweepTried = true;
  try {
    await dbPool.query('CREATE TABLE IF NOT EXISTS asadmd_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').catch(() => {});
    const done = await dbPool.query(`SELECT value FROM asadmd_settings WHERE key = 'session_sweep_v1'`).catch(() => ({ rows: [] }));
    if (done.rows[0]?.value) return;
    const users = [sock.user?.id, sock.user?.lid].filter(Boolean).map((j) => String(j).split('@')[0].split(':')[0]);
    for (const u of new Set(users)) {
      await dbPool.query(`DELETE FROM asadmd_auth WHERE key LIKE $1 OR key LIKE $2`, [`session:${u}.%`, `session:${u}\\_%`]);
    }
    try {
      await dbPool.query(`INSERT INTO asadmd_settings (key, value, updated_at) VALUES ('session_sweep_v1','1',$1) ON CONFLICT (key) DO UPDATE SET value='1'`, [Date.now()]);
    } catch {
      await dbPool.query(`INSERT INTO asadmd_settings (key, value) VALUES ('session_sweep_v1','1') ON CONFLICT (key) DO UPDATE SET value='1'`);
    }
    lastHealAny = Date.now();
    console.log('[heal] own-device sessions reset once; reconnecting so they are re-created');
    setTimeout(() => { try { sock.end(new Error('heal: own sessions reset')); } catch { /* ignore */ } }, 1500);
  } catch (e) {
    console.log(`[heal] own-session sweep skipped: ${e?.message || e}`);
  }
}

// ---------- connection watchdog ----------
// A WhatsApp socket can go silently dead (no 'close' event): the process looks fine, the
// agent keeps working, but the main number stops receiving commands. This watchdog pings
// WhatsApp every 45 s and forces a reconnect when the link does not answer, or when a
// connection attempt hangs for too long.
let activeSock = null;
let connState = 'connecting'; // 'connecting' | 'open' | 'closed'
let stateSince = Date.now();
let pingFails = 0;
let lastReconnectAt = 0;
const setConnState = (st) => {
  connState = st;
  stateSince = Date.now();
  pingFails = 0;
};

async function pingWhatsApp(sock) {
  await Promise.race([
    sock.query({
      tag: 'iq',
      attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
      content: [{ tag: 'ping', attrs: {} }],
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error('ping timeout')), 20_000)),
  ]);
}

function startWatchdog() {
  setInterval(async () => {
    const s = activeSock;
    if (!s) return;
    try {
      if (connState === 'open') {
        try {
          await pingWhatsApp(s);
          pingFails = 0;
        } catch (e) {
          pingFails += 1;
          console.log(`[watchdog] WhatsApp did not answer (${pingFails}/2): ${e?.message || e}`);
          if (pingFails >= 2 && s === activeSock) {
            console.log('[watchdog] connection is dead — reconnecting now');
            pingFails = 0;
            s.end(new Error('watchdog: connection lost'));
          }
        }
      } else if (Date.now() - stateSince > 150_000 && Date.now() - lastReconnectAt > 150_000) {
        console.log(`[watchdog] stuck in "${connState}" for 2.5 min — forcing a new connection`);
        lastReconnectAt = Date.now();
        try { s.end(new Error('watchdog: stuck connecting')); } catch { /* ignore */ }
        // if end() produced no 'close' event, start a fresh socket ourselves
        setTimeout(() => {
          if (s === activeSock && connState !== 'open') {
            start().catch((e) => console.error('[watchdog] restart failed:', e?.message || e));
          }
        }, 5000);
      }
    } catch (e) {
      console.log(`[watchdog] error: ${e?.message || e}`);
    }
  }, 45_000);
}

let settingsLoaded = false;

async function start() {
  // Settings, auth state and the WhatsApp version are independent: load them together
  // instead of one after another (this was the main reason the bot felt slow to start).
  const versionPromise = getLiveWaVersion();
  let settingsPromise = Promise.resolve();
  if (!settingsLoaded) {
    settingsLoaded = true;
    settingsPromise = loadSettings();
  }
  const [{ state, saveCreds, clearAuth }] = await Promise.all([useCachedPgAuthState(), settingsPromise]);

  if (!state.creds.registered && !phoneNumber) {
    if (process.env.ASADMD_PHONE_NUMBER) {
      phoneNumber = String(process.env.ASADMD_PHONE_NUMBER).replace(/\D/g, '');
      console.log(`[Asad MD] Using ASADMD_PHONE_NUMBER from env: ${phoneNumber.slice(0, 4)}***`);
    } else if (process.stdin.isTTY) {
      phoneNumber = await askPhoneNumber();
    } else {
      console.error('[Asad MD] Headless environment: set ASADMD_PHONE_NUMBER env var.');
      process.exit(1);
    }
  }

  const version = await versionPromise;

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async () => undefined,
  });

  let pairingRequested = false;
  activeSock = sock;
  setConnState('connecting');

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !sock.authState.creds.registered && !pairingRequested) {
      pairingRequested = true;
      try {
        const code = await sock.requestPairingCode(phoneNumber);
        const pretty = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
        console.log('\n==============================================');
        console.log(`  PAIRING CODE:  ${pretty}`);
        console.log('==============================================');
        console.log('On your phone:');
        console.log('  WhatsApp -> Linked Devices -> Link with phone number');
        console.log('  (Android: tap the three-dot menu -> Linked devices -> Link a device)');
        console.log('  then choose "Link with phone number instead" and type the code above.\n');
      } catch (e) {
        pairingRequested = false;
        console.error('[Asad MD] Could not request a pairing code:', e?.message ?? e);
      }
    }

    if (sock !== activeSock) return; // late event from an old socket: ignore it

    if (connection === 'open') {
      setConnState('open');
      currentSock = sock;
      setMainSock(sock);
      setSchedulerOnline(true);
      reconnectAttempts = 0;
      const ownJid = jidNormalizedUser(sock.user.id);
      console.log(`[Asad MD] Logged in as ${ownJid}${sock.user.lid ? ` (LID: ${jidNormalizedUser(sock.user.lid)})` : ''}`);
      console.log('[Asad MD] Asad MD is online');
      ownSessionSweep(sock);
    }

    if (connection === 'close') {
      setConnState('closed');
      setSchedulerOnline(false);
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log('[Asad MD] close reason:', lastDisconnect?.error?.message);
      if (statusCode === DisconnectReason.loggedOut) {
        console.log('\n[Asad MD] Logged out from WhatsApp (e.g. removed from Linked Devices).');
        console.log('[Asad MD] Clearing the old session automatically and requesting a fresh pairing code...');
        // Force start() to read ASADMD_PHONE_NUMBER again instead of reusing the dead session.
        phoneNumber = null;
        reconnectAttempts = 0;
        // Wait for the wipe to finish BEFORE restarting, otherwise start() can reload the old creds.
        clearAuth()
          .catch((e) => console.log('[Asad MD] Could not fully clear the old session:', e?.message || e))
          .finally(() => {
            setTimeout(() => {
              start().catch((e) => {
                console.error('[Asad MD] Restart failed:', e);
                process.exit(1);
              });
            }, 1500);
          });
        return;
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        console.log('\n[Asad MD] This session was replaced by another connection. Not reconnecting.');
        console.log('Make sure only one copy of the bot is using this auth state, then start again.');
        process.exit(1);
      }

      // restartRequired is a normal step right after pairing, not a failure — don't count it.
      if (statusCode !== DisconnectReason.restartRequired) reconnectAttempts += 1;

      // IMPORTANT: only a real logout (401) wipes the session. Codes like 405/408/428/500
      // are network / WhatsApp-side problems; wiping a valid session on those just throws
      // away a working login and forces a new pairing code (and too many pairing requests
      // can get the number temporarily blocked from linking). So: keep retrying, never wipe.
      if (reconnectAttempts === 6 || reconnectAttempts % 20 === 0) {
        console.log(`[Asad MD] ${reconnectAttempts} reconnect attempts failed (code ${statusCode ?? 'unknown'}). Session is KEPT. Check: only one copy of the bot running, DATABASE_URL reachable, no other deploy using the same session.`);
      }

      const delay =
        statusCode === DisconnectReason.restartRequired ? 500 : Math.min(2000 * reconnectAttempts, 20000);
      console.log(`[Asad MD] Connection closed (code ${statusCode ?? 'unknown'}). Reconnecting in ${Math.round((delay / 1000) * 10) / 10}s...`);
      setTimeout(() => {
        start().catch((e) => {
          console.error('[Asad MD] Restart failed:', e);
          process.exit(1);
        });
      }, delay);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type === 'notify' || type === 'append') recordRecent('main', messages); // for +ChatGPT summary
    if (type === 'notify' || type === 'append') {
      for (const m of messages) autoreplyObserve('main', sock, m, type); // +Autoreply
    }
    // 1) Commands FIRST and immediately — they must never wait for archiving
    //    (database writes, voice-note downloads, ...). 'append' is allowed too: right after a
    //    reconnect WhatsApp can deliver your latest messages that way. maybeRunCommand only
    //    accepts messages from my own account that are fresh and not seen before.
    if (type === 'notify' || type === 'append') {
      for (const m of messages) {
        maybeRunCommand(sock, m).catch((e) => console.log(`[command] error: ${e?.message || e}`));
      }
    }
    // 2) Archiving runs in its own queue in the background, one batch at a time.
    archiveQueue = archiveQueue
      .then(() => callModule('handlers', 'handleUpsert', sock, messages, type))
      .catch((e) => console.log(`[archive] error: ${e?.message || e}`));
  });

  sock.ev.on('call', async (calls) => {
    await callModule('handlers', 'handleCall', sock, calls);
  });

  sock.ev.on('messages.update', async (updates) => {
    await callModule('handlers', 'handleRevoke', sock, updates);
  });
}

process.on('SIGINT', async () => {
  console.log('\n[Asad MD] Shutting down.');
  try { await closePgAuth(); } catch { /* non-fatal */ }
  process.exit(0);
});

process.on('unhandledRejection', (e) => {
  console.error('[Asad MD] Unhandled rejection:', e?.message || e);
});

// A dropped Neon connection or a stray socket error must never kill the bot
// (a crash means a restart delay and unanswered commands).
process.on('uncaughtException', (e) => {
  console.error('[Asad MD] Uncaught exception (kept running):', e?.message || e);
});

process.on('SIGTERM', async () => {
  console.log('[Asad MD] SIGTERM — shutting down.');
  try { await closePgAuth(); } catch { /* non-fatal */ }
  process.exit(0);
});

startHealthServer();
warmDb();
startWatchdog();
startScheduler(() => currentSock);
startDailyNews(() => currentSock);
startConvo({ getMainSock: () => currentSock, getDeviceSock });
start().catch((e) => {
  console.error('[Asad MD] Fatal error while starting:', e);
  process.exit(1);
});
// Reconnect any devices linked with +LinkDevice before the last restart.
// Wrapped so a problem here can never take down the main bot.
startLinkedDevices().catch((e) => console.log('[devices] could not start linked devices:', e?.message || e));
