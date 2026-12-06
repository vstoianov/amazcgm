/**
 * Dexcom ONE+ / G7 auth, glucose and backfill frames.
 * The glucose frame layout is derived from xDrip+ EGlucoseRxMessage
 * (GPL-3.0-or-later) and DiaBLE's DexcomG7 notes (MIT, Guido Soranzio).
 */

export const MGDL_PER_MMOL = 18.016

function u16le(b, o) {
  return b[o] | (b[o + 1] << 8)
}

function u32le(b, o) {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0
}

function i8(b) {
  return b > 127 ? b - 256 : b
}

function putU32le(out, o, n) {
  const v = n >>> 0
  out[o] = v & 0xff
  out[o + 1] = (v >>> 8) & 0xff
  out[o + 2] = (v >>> 16) & 0xff
  out[o + 3] = (v >>> 24) & 0xff
}

export function bytesToHex(bytes) {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0')
  return s
}

export function hexToBytes(hex) {
  const clean = String(hex).replace(/[^0-9a-fA-F]/g, '')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16)
  return out
}

/**
 * 0x02 || 8-byte token || slot. The slot picks one of the sensor's
 * independent pairings: 0x02 phone app, 0x01 receiver, 0x03 smart watch.
 */
export function authRequest(token8, slot) {
  const out = new Uint8Array(10)
  out[0] = 0x02
  out.set(token8.subarray(0, 8), 1)
  out[9] = slot == null ? 0x02 : slot & 0xff
  return out
}

/** 0x03 || 8-byte echo of our token's AES || 8-byte sensor challenge. */
export function parseAuthChallenge(bytes) {
  if (!bytes || bytes.length < 17 || bytes[0] !== 0x03) return null
  return { echo: bytes.subarray(1, 9), challenge: bytes.subarray(9, 17) }
}

export function authReply(hash8) {
  const out = new Uint8Array(9)
  out[0] = 0x04
  out.set(hash8.subarray(0, 8), 1)
  return out
}

export function parseAuthStatus(bytes) {
  if (!bytes || bytes.length < 3 || bytes[0] !== 0x05) return null
  return { authenticated: bytes[1] === 1, bonded: bytes[2] === 1, bond: bytes[2] }
}

export function pakeCommand(phase) {
  return Uint8Array.from([0x0a, phase & 0xff])
}

/** 0x0B, which, length as little-endian uint32. */
export function certRequest(which, length) {
  const out = new Uint8Array(6)
  out[0] = 0x0b
  out[1] = which & 0xff
  putU32le(out, 2, length)
  return out
}

/** Sensor's 7-byte reply: 0x0B, status, which, size uint16 LE. */
export function parseCertInfo(bytes) {
  if (!bytes || bytes.length < 5 || bytes[0] !== 0x0b) return null
  const size = u16le(bytes, 3)
  return { status: bytes[1], which: bytes[2], size: size }
}

export function signRequest(token16) {
  const out = new Uint8Array(17)
  out[0] = 0x0c
  out.set(token16.subarray(0, 16), 1)
  return out
}

export function challengeOut() {
  return Uint8Array.from([0x0d, 0x00, 0x02])
}

export function keepAlive() {
  return Uint8Array.from([0x06, 0x19])
}

export function bondRequest() {
  return Uint8Array.from([0x07])
}

export function glucoseRequest() {
  return Uint8Array.from([0x4e])
}

/** 0x59 || start || end, seconds since activation, little-endian. */
export function backfillRequest(startSec, endSec) {
  const out = new Uint8Array(9)
  out[0] = 0x59
  putU32le(out, 1, startSec)
  putU32le(out, 5, endSec)
  return out
}

/**
 * EGV on characteristic 3534.
 * Returns null when the frame is not an EGV. glucose null means 0xFFFF (none).
 * rate null means 0x7F (no trend).
 */
export function parseEgv(bytes) {
  if (!bytes || bytes.length < 16 || bytes[0] !== 0x4e) return null
  const txTime = u32le(bytes, 2)
  const sequence = u16le(bytes, 6)
  const age = u16le(bytes, 10)
  const glucoseWord = u16le(bytes, 12)
  const glucose = glucoseWord === 0xffff ? null : glucoseWord & 0x0fff
  const state = bytes[14]
  const trendRaw = bytes[15]
  const rate = trendRaw === 0x7f ? null : i8(trendRaw) / 10
  return { txTime, sequence, age, glucose, state, rate }
}

/** One 9-byte backfill record from characteristic 3536. */
export function parseBackfillRecord(bytes, offset) {
  const o = offset || 0
  if (!bytes || bytes.length < o + 9) return null
  const txTime = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16)
  const glucoseWord = u16le(bytes, o + 4)
  const glucose = glucoseWord === 0xffff ? null : glucoseWord & 0x0fff
  const state = bytes[o + 6]
  const trendRaw = bytes[o + 8]
  const rate = trendRaw === 0x7f ? null : i8(trendRaw) / 10
  return { txTime, glucose, state, rate }
}

/** Whole 9-byte records in one buffer. A trailing partial record is dropped. */
export function parseBackfill(bytes) {
  if (!bytes || bytes.length < 9) return []
  const out = []
  for (let o = 0; o + 9 <= bytes.length; o += 9) {
    const rec = parseBackfillRecord(bytes, o)
    if (rec) out.push(rec)
  }
  return out
}

/**
 * Records from a list of 3536 notifications. Each notification is parsed on
 * its own, so one short packet does not shift every record after it.
 */
export function parseBackfillPackets(packets) {
  const out = []
  if (!packets) return out
  for (let i = 0; i < packets.length; i++) {
    const recs = parseBackfill(packets[i])
    for (let j = 0; j < recs.length; j++) out.push(recs[j])
  }
  return out
}

/**
 * Algorithm state byte (G7SensorKit AlgorithmState). Returns a short status
 * for states with no usable glucose, or '' when the state is normal.
 */
export function algorithmStateText(state) {
  const s = Number(state)
  if (s === 2) return 'Sensor warming up'
  if (s === 1 || s === 15 || s === 24 || s === 26) return 'Sensor session ended'
  if (s === 11 || s === 12 || s === 16 || s === 17 || (s >= 19 && s <= 22) || s === 25) {
    return 'Sensor failed'
  }
  if (s === 18) return 'Temporary sensor issue'
  if (s === 3) return 'Sensor signal noisy'
  return ''
}

export function splitPackets(bytes, size) {
  const n = size || 20
  const out = []
  for (let o = 0; o < bytes.length; o += n) {
    out.push(bytes.subarray(o, Math.min(bytes.length, o + n)))
  }
  return out
}

export function joinPackets(parts) {
  let n = 0
  for (let i = 0; i < parts.length; i++) n += parts[i].length
  const out = new Uint8Array(n)
  let o = 0
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], o)
    o += parts[i].length
  }
  return out
}

/** mg/dL to the mmol value the rest of AmazCGM stores. */
export function mgdlToMmol(mgdl) {
  return mgdl / MGDL_PER_MMOL
}

export function readingFromEgv(egv, nowMs) {
  if (!egv || egv.glucose == null) return null
  const mmol = mgdlToMmol(egv.glucose)
  const at = nowMs - egv.age * 1000
  return {
    mmol: mmol,
    rawMmol: mmol,
    mgdl: egv.glucose,
    at: at,
    trend: [],
    rate: egv.rate,
    sequence: egv.sequence,
    txTime: egv.txTime,
    state: egv.state
  }
}
