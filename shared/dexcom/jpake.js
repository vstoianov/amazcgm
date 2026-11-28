/**
 * J-PAKE (EC P-256) as Dexcom ONE+ / G7 and xDrip+ libkeks run it.
 *
 * A round packet is 160 bytes: X1 || Y1 || X2 || Y2 || Schnorr proof, 32 each.
 * The 4-digit pairing code is the unsigned integer of its ASCII bytes.
 * A 6-digit code is prefixed with 0x30 0x30, matching libkeks.
 * Proofs the watch sends use the party id "client". Proofs the sensor sends
 * are checked against "server".
 */

import { sha256 } from './sha256.js'
import { challengeMac } from './aes128.js'
import {
  add,
  fromBytes,
  generator,
  mod,
  multiply,
  multiplyAdd,
  multiplyGenerator,
  order,
  pointFrom32,
  subtract,
  to32,
  uncompressed
} from './p256.js'

export const PARTY_CLIENT = Uint8Array.from([0x63, 0x6c, 0x69, 0x65, 0x6e, 0x74])
/**
 * Sensor party id. xDrip+ libkeks stores it as BOB = "375627675627" and
 * reads it with a nibble-swapping hex parser, which gives the ASCII "server".
 * ALICE = "36C69656E647" gives "client" the same way.
 */
export const PARTY_SENSOR = Uint8Array.from([0x73, 0x65, 0x72, 0x76, 0x65, 0x72])

function bi(value) {
  return BigInt(value)
}

function u32be(n) {
  const out = new Uint8Array(4)
  const v = n >>> 0
  out[0] = (v >>> 24) & 0xff
  out[1] = (v >>> 16) & 0xff
  out[2] = (v >>> 8) & 0xff
  out[3] = v & 0xff
  return out
}

function concat(parts) {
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

/** Password integer. 6 ASCII digits gain the libkeks 0x30 0x30 prefix. */
export function passwordInt(password) {
  const text = String(password)
  const raw = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) raw[i] = text.charCodeAt(i) & 0xff
  const bytes = text.length === 6 ? concat([Uint8Array.from([0x30, 0x30]), raw]) : raw
  return fromBytes(bytes)
}

function zkHash(g, gv, gx, party) {
  const digest = sha256(
    concat([
      u32be(65),
      uncompressed(g),
      u32be(65),
      uncompressed(gv),
      u32be(65),
      uncompressed(gx),
      u32be(party.length),
      party
    ])
  )
  return mod(fromBytes(digest), order())
}

function proof(g, pub, priv, exponent, party) {
  const gv = multiply(g, exponent)
  const h = zkHash(g, gv, pub, party)
  const n = order()
  const r = mod(exponent - mod(h * priv, n), n)
  return { gv, hash: r }
}

export function validateProof(g, pub, gv, hash, party) {
  if (!g || !pub || !gv) return false
  const c = zkHash(g, gv, pub, party)
  const left = multiplyAdd(g, hash, pub, c)
  if (!left) return false
  return left.x === gv.x && left.y === gv.y
}

export function randomScalar() {
  const bytes = new Uint8Array(32)
  const cryptoObj = typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : null
  if (cryptoObj) cryptoObj.getRandomValues(bytes)
  else {
    for (let i = 0; i < 32; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  const n = order()
  let k = mod(fromBytes(bytes), n - bi(1)) + bi(1)
  if (k <= bi(0) || k >= n) k = bi(1)
  return k
}

export function keyPair(scalar) {
  const d = scalar == null ? randomScalar() : scalar
  return { priv: d, pub: multiplyGenerator(d) }
}

/** 160-byte wire form: point1 || point2 || proof. */
export function encodePacket(point1, point2, hash) {
  const out = new Uint8Array(160)
  out.set(to32(point1.x), 0)
  out.set(to32(point1.y), 32)
  out.set(to32(point2.x), 64)
  out.set(to32(point2.y), 96)
  out.set(to32(hash), 128)
  return out
}

export function parsePacket(bytes) {
  if (!bytes || bytes.length < 160) return null
  const p1 = pointFrom32(bytes.subarray(0, 32), bytes.subarray(32, 64))
  const p2 = pointFrom32(bytes.subarray(64, 96), bytes.subarray(96, 128))
  if (!p1 || !p2) return null
  return { pub: p1, gv: p2, hash: fromBytes(bytes.subarray(128, 160)) }
}

/**
 * Round 1 uses keyA, round 2 uses keyB. Both are independent of the sensor,
 * so the watch can build them before connecting.
 * exponent is optional and fixed in tests.
 */
export function round12(keys, party, exponent) {
  const v = exponent == null ? randomScalar() : exponent
  const z = proof(generator(), keys.pub, keys.priv, v, party)
  return {
    pub: keys.pub,
    gv: z.gv,
    hash: z.hash,
    bytes: encodePacket(keys.pub, z.gv, z.hash)
  }
}

export function validateRound12(packet, party) {
  return validateProof(generator(), packet.pub, packet.gv, packet.hash, party)
}

/**
 * Round 3. x1 is our keyA public, x2 is our keyB private,
 * x3 is the sensor round-1 public, x4 is the sensor round-2 public.
 */
export function round3(x1, x2priv, x3, x4, password, party, exponent) {
  const n = order()
  const s = passwordInt(password)
  const x2s = mod(x2priv * s, n)
  const x134 = add(add(x1, x3), x4)
  const A = multiply(x134, x2s)
  const v = exponent == null ? randomScalar() : exponent
  const z = proof(x134, A, x2s, v, party)
  return {
    pub: A,
    gv: z.gv,
    hash: z.hash,
    bytes: encodePacket(A, z.gv, z.hash),
    base: x134
  }
}

export function validateRound3(x1, x2pub, x3, packet, party) {
  const g = add(add(x1, x2pub), x3)
  return validateProof(g, packet.pub, packet.gv, packet.hash, party)
}

/** First 16 bytes of SHA-256(x-coordinate of the shared point). */
export function shortSharedKey(sensorRound3Pub, sensorRound2Pub, x2priv, password) {
  const n = order()
  const s = passwordInt(password)
  const x2s = mod(x2priv * s, n)
  const subtracted = subtract(sensorRound3Pub, multiply(sensorRound2Pub, x2s))
  const key = multiply(subtracted, x2priv)
  if (!key) return null
  return sha256(to32(key.x)).subarray(0, 16)
}

/** 8-byte reply to the sensor's 8-byte challenge. */
export function authHash(key16, challenge8) {
  return challengeMac(key16, challenge8)
}

export function zeroKnowledgeHash(g, gv, gx, party) {
  return zkHash(g, gv, gx, party)
}
