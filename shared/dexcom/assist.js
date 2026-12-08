/**
 * Dexcom pairing maths done on the phone, in the Zepp side service.
 *
 * A ONE+ drops the link about 5 s after its last packet when no answer
 * comes. On the watch one P-256 multiplication takes about 13 s, so round 3
 * and the key (about 3 multiplications, after the sensor's round 3 has
 * arrived) cannot be done there in time. The phone runs this same code
 * hundreds of times faster. Pairing happens once per sensor; readings after
 * that use only the stored key and never need the phone.
 *
 * Methods (the watch's `request` method name, params → reply):
 *   DEX_PING                                   → { ok: true }
 *   DEX_KEYS  { seed }                         → { keys }  prepareKeys() stages
 *   DEX_SIGN  { seed }                         → { sign }  prepared ECDSA nonce
 *   DEX_SOLVE { aPub, bPriv, x3, x4, b3, code } → { r3, key }
 * Failures reply { error }.
 *
 * `seed` is random bytes from the watch. Each secret here is the phone's
 * random bytes XOR the next slice of the seed, so the secrets are no weaker
 * than the watch's own when the phone's random source is poor.
 */

import { fromBytes, isZero, scalar, small } from './p256.js'
import { PARTY_CLIENT, parsePacket, round3, shortSharedKey } from './jpake.js'
import { prepareSign, signNonceToHex } from './ecdsa.js'
import { bytesToHex, hexToBytes } from './frames.js'
import { pointFromHex, prepareKeys, randomBytes } from './flow.js'

/** Seed bytes the watch sends: one 32-byte slice per secret, with spare. */
export const SEED_BYTES = 6 * 32

function mixer(seedHex) {
  const seed = hexToBytes(String(seedHex || ''))
  let off = 0
  return (bits) => {
    const n = Math.ceil((bits || 256) / 8)
    const out = randomBytes(n)
    for (let i = 0; i < n; i++) out[i] ^= seed[off + i] || 0
    off += n
    const k = scalar().reduce(fromBytes(out))
    return isZero(k) ? small(1) : k
  }
}

function scalarFromHex(hex) {
  const b = hexToBytes(String(hex || ''))
  if (b.length !== 32) return null
  const k = fromBytes(b)
  return isZero(k) ? null : k
}

async function solve(p) {
  const x1 = pointFromHex(p.aPub)
  const x3 = pointFromHex(p.x3)
  const x4 = pointFromHex(p.x4)
  const b3 = pointFromHex(p.b3)
  const x2 = scalarFromHex(p.bPriv)
  const code = String(p.code || '')
  if (!x1 || !x3 || !x4 || !b3 || !x2 || !code) throw new Error('bad params')
  const mine = await round3(x1, x2, x3, x4, code, PARTY_CLIENT)
  if (!parsePacket(mine.bytes)) throw new Error('bad round 3')
  const key = await shortSharedKey(b3, x4, x2, code)
  if (!key) throw new Error('no key')
  return { r3: bytesToHex(mine.bytes), key: bytesToHex(key) }
}

/** Handle one DEX_* request. Never throws; failures reply { error }. */
export async function handleAssist(method, params) {
  const p = params || {}
  try {
    if (method === 'DEX_PING') return { ok: true }
    if (method === 'DEX_KEYS') {
      let keys = null
      await prepareKeys(null, (saved) => (keys = saved), mixer(p.seed))
      return { keys: keys }
    }
    if (method === 'DEX_SIGN') {
      return { sign: signNonceToHex(await prepareSign(mixer(p.seed)(256))) }
    }
    if (method === 'DEX_SOLVE') return await solve(p)
    return { error: 'unknown method' }
  } catch (e) {
    return { error: String((e && e.message) || e || 'failed') }
  }
}

/** True for methods handleAssist answers. */
export function isAssistMethod(method) {
  return String(method || '').indexOf('DEX_') === 0
}

