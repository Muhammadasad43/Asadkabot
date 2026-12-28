// src/datelines.js — the date lines that open each news message (Gregorian, Islamic, Saraiki/desi).
//
// Islamic date: Umm al-Qura calendar from the system, shifted by ASADMD_HIJRI_OFFSET days (default -1, because Pakistan
//   normally starts a month a day after Saudi Arabia; use 0 or -2 if the moon sighting made it differ).
// Saraiki (desi / Bikrami) date: months start on fixed dates (Poh starts on 14 Dec, Magh 13 Jan …). The real calendar
//   moves by a day sometimes; ASADMD_DESI_OFFSET (days, default 0) corrects it.
const PKT = 5 * 3600_000
const DAY = 86_400_000
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// [gregorian month, day, name] — first day of each desi month
const DESI = [
  [1, 13, 'Magh'], [2, 12, 'Phagun'], [3, 14, 'Chet'], [4, 14, 'Vaisakh'], [5, 15, 'Jeth'], [6, 15, 'Harh'],
  [7, 16, 'Sawan'], [8, 16, 'Bhadon'], [9, 15, 'Assu'], [10, 15, 'Katak'], [11, 14, 'Maghar'], [12, 14, 'Poh'],
]
const num = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d)

function desiDate(ms) {
  const d = new Date(ms + PKT + num(process.env.ASADMD_DESI_OFFSET, 0) * DAY) // PKT calendar day, as UTC fields
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, day = d.getUTCDate()
  const before = (a, b) => a < b
  // latest month start that is on/before this day
  let cur = DESI[DESI.length - 1], curYear = y - 1
  for (const [mm, dd, name] of DESI) {
    if (!before(m * 100 + day, mm * 100 + dd)) { cur = [mm, dd, name]; curYear = y }
  }
  const start = Date.UTC(curYear, cur[0] - 1, cur[1])
  const n = Math.round((Date.UTC(y, m - 1, day) - start) / DAY) + 1
  const vs = m * 100 + day >= 414 ? y + 57 : y + 56 // Bikrami year changes mid-April
  return `${n} ${cur[2]}, ${vs}`
}

function hijriDate(ms) {
  const shifted = ms + num(process.env.ASADMD_HIJRI_OFFSET, -1) * DAY
  try {
    const parts = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura-nu-latn', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Karachi' }).formatToParts(new Date(shifted))
    const get = (t) => parts.find((p) => p.type === t)?.value
    return `${get('day')} ${get('month')}, ${String(get('year')).replace(/\D/g, '')} AH`
  } catch { return null }
}

export function dateLines(ms = Date.now()) {
  const d = new Date(ms + PKT)
  const lines = [`📅 ${WEEKDAYS[d.getUTCDay()]}: ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`]
  const h = hijriDate(ms)
  if (h) lines.push(`🌙 Islamic: ${h}`)
  try { lines.push(`🌾 Saraiki: ${desiDate(ms)}`) } catch { /* skip */ }
  return lines
}
