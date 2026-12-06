/**
 * P-256 SHA-256-with-ECDSA, raw r || s (32 + 32).
 * The proof-of-possession step signs the 16 bytes at offset 2 of the sensor's
 * 0x0C challenge. Derived from xDrip+ libkeks (GPL-3.0-or-later, JamOrHam),
 * which passes the same slice to SHA256withECDSA.
 */

import { sha256 } from './sha256.js'
import { fromBytes, fromHex, isZero, multiplyGenerator, scalar, scalarInverse, to32 } from './p256.js'
import { randomScalar } from './jpake.js'

/**
 * The expensive half of a signature: R = k·G (one multiplication) and 1/k.
 * Done before connecting, so the sensor does not wait seconds for it. A
 * prepared nonce must be used for one signature only.
 */
export async function prepareSign(kIn) {
  const Fn = scalar()
  const k = Fn.reduce(kIn == null ? randomScalar() : kIn)
  if (isZero(k)) throw new Error('bad nonce')
  const R = await multiplyGenerator(k)
  if (!R) throw new Error('bad nonce')
  const r = Fn.reduce(R.x)
  if (isZero(r)) throw new Error('bad nonce')
  return { r: r, kInv: await scalarInverse(k) }
}

/** The cheap half: two modular products. Returns 64 bytes, r || s. */
export function signPrepared(privateKey, message, pre) {
  const Fn = scalar()
  const z = Fn.reduce(fromBytes(sha256(message)))
  const s = Fn.mul(pre.kInv, Fn.add(z, Fn.mul(pre.r, Fn.reduce(privateKey))))
  if (isZero(s)) throw new Error('bad nonce')
  return concat32(pre.r, s)
}

/** Prepared nonce as stored hex, and back (null when malformed). */
export function signNonceToHex(pre) {
  return { r: bytesToHexLocal(to32(pre.r)), kInv: bytesToHexLocal(to32(pre.kInv)) }
}

export function signNonceFromHex(o) {
  if (!o || String(o.r || '').length !== 64 || String(o.kInv || '').length !== 64) return null
  const r = fromHex(o.r)
  const kInv = fromHex(o.kInv)
  if (isZero(r) || isZero(kInv)) return null
  return { r: r, kInv: kInv }
}

function bytesToHexLocal(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16)
  return out
}

/**
 * Sign `message` with SHA-256-with-ECDSA. k is optional (tests pin it).
 * Returns 64 bytes, r || s.
 */
export async function sign(privateKey, message, kIn) {
  return signPrepared(privateKey, message, await prepareSign(kIn))
}

function concat32(r, s) {
  const out = new Uint8Array(64)
  out.set(to32(r), 0)
  out.set(to32(s), 32)
  return out
}

/** Sign challenge[2..18). `pre` is a prepared nonce, else one is made now. */
export async function signChallenge(privateKey, challenge, pre) {
  const slice = challenge.subarray(2, 18)
  if (pre) return signPrepared(privateKey, slice, pre)
  return await sign(privateKey, slice)
}

export function privateKeyFromBytes(bytes) {
  return fromBytes(bytes)
}
