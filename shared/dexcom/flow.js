/**
 * Dexcom ONE+ / G7 protocol steps, independent of the BLE stack.
 *
 * Every step talks to the sensor through `io`:
 *   write(id, bytes, noResponse)  id is '3534' | '3535' | '3536' | '3538'
 *   expect(id, pred, ms)          next notification on id matching pred;
 *                                 throws an error with code 'timeout' or 'stopped'
 *   collect(id, total, ms)        `total` bytes from id, joined
 *   drain(id)                     every queued notification on id
 *   clear()                       drop every queued notification
 *   sleep(ms)
 *   log(text)
 *   bond()                        optional, asks the OS to bond; returns a boolean
 *
 * Errors carry `code`:
 *   timeout  no reply in time
 *   stopped  the session was cancelled
 *   proto    a reply did not parse
 *   pake     a J-PAKE proof from the sensor did not verify
 *   code     a fresh J-PAKE key was rejected: the pairing code is wrong
 *   key      a stored key was rejected
 *   unauth   the sensor says not authenticated
 *   unbond   the sensor asks for the keys to be thrown away (bond byte 3)
 */

import { fromBytes } from './p256.js'
import {
  PARTY_CLIENT,
  PARTY_SENSOR,
  authHash,
  keyPair,
  parsePacket,
  round12,
  round3,
  shortSharedKey,
  validateRound12,
  validateRound3
} from './jpake.js'
import { signChallenge } from './ecdsa.js'
import { appCertificates, appPrivateKey } from './certs.js'
import {
  authReply,
  authRequest,
  backfillRequest,
  bondRequest,
  bytesToHex,
  certRequest,
  challengeOut,
  glucoseRequest,
  keepAlive,
  parseAuthChallenge,
  parseAuthStatus,
  parseBackfillPackets,
  parseCertInfo,
  parseEgv,
  pakeCommand,
  signRequest,
  splitPackets
} from './frames.js'

export const BACKFILL_MAX_SEC = 24 * 3600

export function flowError(code, message) {
  const e = new Error(message || code)
  e.code = code
  return e
}

function isStopped(e) {
  return !!(e && e.code === 'stopped')
}

export function randomBytes(n) {
  const out = new Uint8Array(n)
  const c = typeof crypto !== 'undefined' && crypto && crypto.getRandomValues ? crypto : null
  if (c) c.getRandomValues(out)
  else for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256)
  return out
}

export async function writeChunks(io, bytes) {
  const parts = splitPackets(bytes, 20)
  for (let i = 0; i < parts.length; i++) {
    io.write('3538', parts[i], true)
    await io.sleep(40)
  }
}

/** Wait for a reply that is nice to have. A timeout returns null. */
async function soft(io, id, opcode, ms) {
  try {
    return await io.expect(id, (b) => b[0] === opcode, ms)
  } catch (e) {
    if (isStopped(e)) throw e
    return null
  }
}

/**
 * Round 1 uses key A, round 2 key B. Neither depends on the sensor, so this
 * runs before connecting and the sensor does not wait on the curve maths.
 */
export function prepareKeys() {
  const a = keyPair()
  const b = keyPair()
  return { a: a, b: b, r1: round12(a, PARTY_CLIENT), r2: round12(b, PARTY_CLIENT) }
}

async function pakeRound(io, phase, outgoing) {
  io.clear()
  io.write('3535', pakeCommand(phase), false)
  const incoming = parsePacket(await io.collect('3538', 160, 15000))
  if (!incoming || !validateRound12(incoming, PARTY_SENSOR)) {
    throw flowError('pake', 'round ' + (phase + 1) + ' rejected')
  }
  await writeChunks(io, outgoing)
  await io.sleep(80)
  return incoming
}

/** Three J-PAKE rounds. Returns the 16-byte key. */
export async function pakeRounds(io, keys, password) {
  const s1 = await pakeRound(io, 0, keys.r1.bytes)
  const s2 = await pakeRound(io, 1, keys.r2.bytes)
  // Ours depends only on rounds 1 and 2, so build it before asking for round 3.
  const mine = round3(keys.a.pub, keys.b.priv, s1.pub, s2.pub, password, PARTY_CLIENT)
  io.clear()
  io.write('3535', pakeCommand(2), false)
  const s3 = parsePacket(await io.collect('3538', 160, 15000))
  if (!s3 || !validateRound3(keys.a.pub, keys.b.pub, s1.pub, s3, PARTY_SENSOR)) {
    throw flowError('pake', 'round 3 rejected')
  }
  await writeChunks(io, mine.bytes)
  await io.sleep(80)
  const key = shortSharedKey(s3.pub, s2.pub, keys.b.priv, password)
  if (!key) throw flowError('pake', 'no key')
  return key
}

/**
 * 02 token 02 → 03 echo challenge → 04 reply → 05 auth bond.
 * Returns { authenticated, bonded, bond }.
 */
export async function challengeAuth(io, key) {
  const token = randomBytes(8)
  io.clear()
  io.write('3535', authRequest(token), false)
  const parsed = parseAuthChallenge(await io.expect('3535', (b) => b[0] === 0x03, 8000))
  if (!parsed) throw flowError('proto', 'bad challenge')
  const echo = authHash(key, token)
  for (let i = 0; i < 8; i++) {
    if (echo[i] !== parsed.echo[i]) throw flowError('key', 'key rejected')
  }
  io.write('3535', authReply(authHash(key, parsed.challenge)), false)
  const status = parseAuthStatus(await io.expect('3535', (b) => b[0] === 0x05, 8000))
  if (!status) throw flowError('proto', 'bad auth status')
  io.log('auth ' + (status.authenticated ? 1 : 0) + ' bond ' + status.bond)
  if (status.bond === 3) throw flowError('unbond', 'sensor dropped the bond')
  if (!status.authenticated) throw flowError('unauth', 'not authenticated')
  return status
}

/**
 * First contact: J-PAKE, then the challenge with the new key, then the
 * certificate exchange when the sensor is not bonded yet. onKey runs as soon
 * as the sensor accepts the key, so a later failure does not lose it.
 */
export async function pair(io, password, keys, onKey) {
  const key = await pakeRounds(io, keys, password)
  let status
  try {
    status = await challengeAuth(io, key)
  } catch (e) {
    if (e && (e.code === 'key' || e.code === 'unauth')) {
      throw flowError('code', 'pairing code rejected')
    }
    throw e
  }
  if (onKey) onKey(key)
  if (!status.bonded) await certificates(io)
  return { key: key, status: status }
}

/** Certificates 0 and 1, proof of possession, then the bond request. */
export async function certificates(io) {
  const certs = appCertificates()
  for (let i = 0; i < 2; i++) {
    io.clear()
    io.write('3535', certRequest(i, certs[i].length), false)
    const info = parseCertInfo(await io.expect('3535', (b) => b[0] === 0x0b, 8000))
    const size = info && info.size > 0 ? info.size : 0
    if (size > 0) {
      try {
        await io.collect('3538', size, 12000)
      } catch (e) {
        if (isStopped(e)) throw e
        io.log('sensor cert ' + i + ' short')
      }
    }
    await writeChunks(io, certs[i])
    await io.sleep(80)
  }
  io.clear()
  io.write('3535', signRequest(randomBytes(16)), false)
  const challenge = await io.expect('3535', (b) => b[0] === 0x0c && b.length >= 18, 8000)
  await writeChunks(io, signChallenge(fromBytes(appPrivateKey()), challenge))
  io.write('3535', challengeOut(), false)
  const out = await soft(io, '3535', 0x0d, 4000)
  if (!out) io.log('no 0D reply')
  io.write('3535', keepAlive(), false)
  const alive = await soft(io, '3535', 0x06, 4000)
  io.log(alive ? 'keep-alive ' + bytesToHex(alive) : 'no keep-alive reply')
  let paired = false
  try {
    paired = io.bond ? !!io.bond() : false
  } catch (e) {
    paired = false
  }
  io.log('mstPair ' + paired)
  io.write('3535', bondRequest(), false)
  const bonded = await soft(io, '3535', 0x08, 8000)
  io.log(bonded ? 'bond reply ' + bytesToHex(bonded) : 'no bond reply')
  return { bonded: !!(bonded && bonded[1] === 1) }
}

export async function readEgv(io) {
  io.clear()
  io.write('3534', glucoseRequest(), false)
  const egv = parseEgv(await io.expect('3534', (b) => b[0] === 0x4e && b.length >= 16, 8000))
  if (!egv) throw flowError('proto', 'bad glucose')
  return egv
}

/**
 * Backfill window in sensor seconds, or null. Only when the sequence jumped
 * forward since the last stored reading.
 */
export function backfillWindow(state, egv) {
  if (!state || !egv) return null
  const last = Number(state.lastSequence) || 0
  const lastTx = Number(state.lastTxTime) || 0
  if (!last || !lastTx) return null
  if (!(egv.sequence > last + 1)) return null
  if (!(egv.txTime > lastTx)) return null
  const start = Math.max(lastTx + 1, egv.txTime - BACKFILL_MAX_SEC)
  const end = egv.txTime - 1
  if (end <= start) return null
  return { start: start, end: end }
}

/** Ask for backfill and wait for the 59 reply that ends it. */
export async function readBackfill(io, start, end) {
  io.clear()
  io.write('3534', backfillRequest(start, end), false)
  const done = await soft(io, '3534', 0x59, 10000)
  if (!done) io.log('backfill end missing')
  await io.sleep(100)
  return parseBackfillPackets(io.drain('3536'))
}

/** Backfill records to history points. at is wall-clock ms. */
export function backfillPoints(records, egv, nowMs, mgdlPerMmol) {
  const out = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.glucose == null || rec.glucose <= 0) continue
    if (rec.txTime > egv.txTime) continue
    const at = nowMs - (egv.txTime - rec.txTime) * 1000
    const mmol = rec.glucose / mgdlPerMmol
    out.push({ mmol: mmol, rawMmol: mmol, at: at, minutesAgo: Math.max(0, (nowMs - at) / 60000) })
  }
  return out
}
