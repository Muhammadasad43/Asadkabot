import test from 'node:test'
import assert from 'node:assert/strict'

process.env.DATABASE_URL ||= 'postgresql://test:test@127.0.0.1:5432/test'
const { getDueNewsSlot, parseRetryDelayFromErrorBody } = await import('./news.js')

const pktTime = (year, month, day, hour, minute = 0) =>
  Date.UTC(year, month - 1, day, hour, minute) - 5 * 60 * 60 * 1000

test('daily news slots follow Pakistan Standard Time', () => {
  const atEight = pktTime(2026, 12, 11, 8)
  assert.deepEqual(getDueNewsSlot(atEight), {
    key: '2026-12-11-08',
    slotAt: atEight,
  })
  assert.equal(getDueNewsSlot(atEight - 1), null)
  assert.equal(getDueNewsSlot(pktTime(2026, 12, 11, 22)).key, '2026-12-11-22')
})

test('a missed slot is eligible for six hours and not later', () => {
  const atEight = pktTime(2026, 12, 11, 8)
  assert.equal(getDueNewsSlot(atEight + 6 * 60 * 60 * 1000).key, '2026-12-11-08')
  assert.equal(getDueNewsSlot(atEight + 6 * 60 * 60 * 1000 + 1), null)
})

test('the retry delay parser honors Gemini RetryInfo and falls back safely', () => {
  assert.equal(
    parseRetryDelayFromErrorBody(JSON.stringify({
      error: { details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }] },
    })),
    14_000,
  )
  assert.equal(parseRetryDelayFromErrorBody('not-json'), 65_000)
})
