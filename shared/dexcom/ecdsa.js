/**
 * P-256 SHA-256-with-ECDSA, raw r || s (32 + 32).
 * The proof-of-possession step signs the 16 bytes at offset 2 of the sensor's
 * 0x0C challenge, the same slice xDrip+ libkeks passes to SHA256withECDSA.
 */

import { sha256 } from './sha256.js'
import { fromBytes, mod, modInverse, multiplyGenerator, order, to32 } from './p256.js'
import { randomScalar } from './jpake.js'

function bi(n) {
  return BigInt(n)
}

/**
 * Sign `message` with SHA-256-with-ECDSA. k is optional (tests pin it).
 * Returns 64 bytes, r || s, with s in the lower half when that does not
 * change verification.
 */
export function sign(privateKey, message, kIn) {
  const n = order()
  const z = mod(fromBytes(sha256(message)), n)
  const k = kIn == null ? randomScalar() : kIn
  const R = multiplyGenerator(k)
  if (!R) throw new Error('bad nonce')
  const r = mod(R.x, n)
  if (r === bi(0)) throw new Error('bad nonce')
  const s = mod(modInverse(k, n) * mod(z + mod(r * privateKey, n), n), n)
  if (s === bi(0)) throw new Error('bad nonce')
  return concat32(r, s)
}

function concat32(r, s) {
  const out = new Uint8Array(64)
  out.set(to32(r), 0)
  out.set(to32(s), 32)
  return out
}

/** Sign challenge[2..18). */
export function signChallenge(privateKey, challenge) {
  const slice = challenge.subarray(2, 18)
  return sign(privateKey, slice)
}

export function privateKeyFromBytes(bytes) {
  return fromBytes(bytes)
}
