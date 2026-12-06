/**
 * J-PAKE (EC P-256) for Dexcom ONE+ / G7.
 *
 * Derived from xDrip+ libkeks (https://github.com/NightscoutFoundation/xDrip,
 * GPL-3.0-or-later, JamOrHam): the round layout, the Schnorr proofs, the
 * password encoding, the party ids and the key derivation.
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
  fromBytes,
  generator,
  isZero,
  multiply,
  multiplyAdd,
  multiplyGenerator,
  negate,
  pointFrom32,
  pointsEqual,
  scalar,
  small,
  sum,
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
  return scalar().reduce(fromBytes(digest))
}

async function proof(g, pub, priv, exponent, party) {
  const gv = await multiply(g, exponent)
  const h = zkHash(g, gv, pub, party)
  const Fn = scalar()
  const r = Fn.sub(Fn.reduce(exponent), Fn.mul(h, Fn.reduce(priv)))
  return { gv, hash: r }
}

export async function validateProof(g, pub, gv, hash, party) {
  if (!g || !pub || !gv) return false
  const c = zkHash(g, gv, pub, party)
  const left = await multiplyAdd(g, hash, pub, c)
  if (!left) return false
  return pointsEqual(left, gv)
}

/**
 * Bits of key pair B's secret (x2). Round 3 and the key multiply by x2 and
 * by x2·code while the sensor waits, so a 128-bit x2 makes those about 40%
 * cheaper. Recovering x2 from its public point then takes about 2^64 curve
 * operations instead of 2^128. Proof nonces stay full length: a short nonce
 * next to a short secret would let a listener test the 4-digit code offline.
 */
export const SHORT_SECRET_BITS = 128

/** Random scalar of `bits` bits (default 256, reduced modulo the order). */
export function randomScalar(bits) {
  const bytes = new Uint8Array(Math.ceil((bits || 256) / 8))
  const cryptoObj = typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : null
  if (cryptoObj) cryptoObj.getRandomValues(bytes)
  else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  const k = scalar().reduce(fromBytes(bytes))
  return isZero(k) ? small(1) : k
}

export async function keyPair(scalar) {
  const d = scalar == null ? randomScalar() : scalar
  return { priv: d, pub: await multiplyGenerator(d) }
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
export async function round12(keys, party, exponent) {
  const v = exponent == null ? randomScalar() : exponent
  const z = await proof(generator(), keys.pub, keys.priv, v, party)
  return {
    pub: keys.pub,
    gv: z.gv,
    hash: z.hash,
    bytes: encodePacket(keys.pub, z.gv, z.hash)
  }
}

export async function validateRound12(packet, party) {
  return await validateProof(generator(), packet.pub, packet.gv, packet.hash, party)
}

/**
 * Round 3. x1 is our keyA public, x2 is our keyB private,
 * x3 is the sensor round-1 public, x4 is the sensor round-2 public.
 */
export async function round3(x1, x2priv, x3, x4, password, party, exponent) {
  const s = passwordInt(password)
  const x2s = scalar().mul(scalar().reduce(x2priv), s)
  const x134 = await sum([x1, x3, x4])
  const A = await multiply(x134, x2s)
  const v = exponent == null ? randomScalar() : exponent
  const z = await proof(x134, A, x2s, v, party)
  return {
    pub: A,
    gv: z.gv,
    hash: z.hash,
    bytes: encodePacket(A, z.gv, z.hash),
    base: x134
  }
}

export async function validateRound3(x1, x2pub, x3, packet, party) {
  const g = await sum([x1, x2pub, x3])
  return await validateProof(g, packet.pub, packet.gv, packet.hash, party)
}

/**
 * First 16 bytes of SHA-256(x-coordinate of the shared point).
 * The point is x2·(B − x2s·X4) = x2·B + (x2·x2s)·(−X4), done as one
 * multiplyAdd pass instead of two multiplications: seconds less while the
 * sensor waits.
 */
export async function shortSharedKey(sensorRound3Pub, sensorRound2Pub, x2priv, password) {
  const Fn = scalar()
  const s = passwordInt(password)
  const x2 = Fn.reduce(x2priv)
  const x2s = Fn.mul(x2, s)
  const key = await multiplyAdd(sensorRound3Pub, x2, negate(sensorRound2Pub), Fn.mul(x2, x2s))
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
