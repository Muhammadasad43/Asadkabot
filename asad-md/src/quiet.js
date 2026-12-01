// src/quiet.js — import this FIRST (index.js does).
// Drops the raw JSON log lines that Baileys/pino print on their own
// ("failed to decrypt message", "transaction failed, rolling back",
// "Buffer timeout reached, auto-flushing", ...). They are harmless: after a fresh
// pairing, group messages from people whose sender-key we do not have yet cannot
// be decrypted until they send again. Our own "[tag] ..." logs are untouched.
// Set ASADMD_VERBOSE=1 to see everything again.

if (process.env.ASADMD_VERBOSE !== '1') {
  const NOISE = /^\s*\{"level":(10|20|30|40|50),/

  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream)
    stream.write = (chunk, ...rest) => {
      try {
        const s = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : ''
        if (s && NOISE.test(s)) {
          // a chunk can hold several lines: keep only the non-noise ones
          const kept = s.split('\n').filter((l) => l && !NOISE.test(l))
          if (kept.length === 0) {
            const cb = rest.find((r) => typeof r === 'function')
            if (cb) cb()
            return true
          }
          return orig(kept.join('\n') + '\n', ...rest)
        }
      } catch { /* never break logging */ }
      return orig(chunk, ...rest)
    }
  }
}

export {}
