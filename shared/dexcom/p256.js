/**
 * NIST P-256 (secp256r1) field and point arithmetic.
 *
 * Used by the Dexcom ONE+ / G7 J-PAKE exchange. The watch runtime is QuickJS;
 * this file does not call BigInt until a function runs, so a Libre-only session
 * still loads. Derived from the J-PAKE steps in xDrip+ libkeks
 * (GPL-3.0-or-later, JamOrHam).
 *
 * Public points are affine { x, y }; infinity is null. Scalar multiplication
 * runs in Jacobian coordinates and converts back once, so one multiply costs
 * one modular inverse instead of one per add and double.
 */

export function bigIntAvailable() {
  return typeof BigInt === 'function'
}

function bi(value) {
  if (!bigIntAvailable()) throw new Error('BigInt missing')
  return BigInt(value)
}

// Constants are parsed on first use and kept. Parsing a 64-digit hex string
// on every field operation used to dominate the cost of a multiply.
let C = null

function consts() {
  if (C) return C
  C = {
    zero: bi(0),
    one: bi(1),
    two: bi(2),
    three: bi(3),
    four: bi(4),
    eight: bi(8),
    p: bi('0xffffffff00000001000000000000000000000000ffffffffffffffffffffffff'),
    n: bi('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
    b: bi('0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b'),
    gx: bi('0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
    gy: bi('0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'),
    two256: bi('0x10000000000000000000000000000000000000000000000000000000000000000')
  }
  return C
}

export function prime() {
  return consts().p
}

export function order() {
  return consts().n
}

export function curveB() {
  return consts().b
}

export function generator() {
  const c = consts()
  return { x: c.gx, y: c.gy }
}

export function mod(a, m) {
  const r = a % m
  return r >= consts().zero ? r : r + m
}

export function modInverse(a, m) {
  const c = consts()
  if (a === c.zero) throw new Error('no inverse')
  let oldR = mod(a, m)
  let r = m
  let oldS = c.one
  let s = c.zero
  while (r !== c.zero) {
    const q = oldR / r
    const nextR = oldR - q * r
    oldR = r
    r = nextR
    const nextS = oldS - q * s
    oldS = s
    s = nextS
  }
  return mod(oldS, m)
}

export function to32(n) {
  let hex = mod(n, consts().two256).toString(16)
  if (hex.length > 64) hex = hex.slice(hex.length - 64)
  hex = hex.padStart(64, '0')
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

export function fromBytes(bytes) {
  let hex = '0x'
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
  if (hex === '0x') return consts().zero
  return bi(hex)
}

function fm(a) {
  return mod(a, consts().p)
}

/** Jacobian (X, Y, Z) as an array; null is infinity. */
function toJacobian(p) {
  if (!p) return null
  return [p.x, p.y, consts().one]
}

function toAffine(J) {
  if (!J) return null
  const c = consts()
  if (J[2] === c.zero) return null
  const zInv = modInverse(J[2], c.p)
  const zInv2 = fm(zInv * zInv)
  return { x: fm(J[0] * zInv2), y: fm(J[1] * zInv2 * zInv) }
}

/** dbl-2001-b, a = -3. */
function jDouble(J) {
  if (!J) return null
  const c = consts()
  const X1 = J[0]
  const Y1 = J[1]
  const Z1 = J[2]
  if (Y1 === c.zero || Z1 === c.zero) return null
  const delta = fm(Z1 * Z1)
  const gamma = fm(Y1 * Y1)
  const beta = fm(X1 * gamma)
  const alpha = fm(c.three * (X1 - delta) * (X1 + delta))
  const X3 = fm(alpha * alpha - c.eight * beta)
  const Z3 = fm((Y1 + Z1) * (Y1 + Z1) - gamma - delta)
  const Y3 = fm(alpha * (c.four * beta - X3) - c.eight * gamma * gamma)
  return [X3, Y3, Z3]
}

/** Jacobian + affine (madd-2007-bl without the Z2 terms). */
function jAddAffine(J, q) {
  if (!q) return J
  if (!J) return toJacobian(q)
  const c = consts()
  const X1 = J[0]
  const Y1 = J[1]
  const Z1 = J[2]
  const Z1Z1 = fm(Z1 * Z1)
  const U2 = fm(q.x * Z1Z1)
  const S2 = fm(q.y * Z1 * Z1Z1)
  const H = fm(U2 - X1)
  const r = fm(S2 - Y1)
  if (H === c.zero) {
    if (r === c.zero) return jDouble(J)
    return null
  }
  const HH = fm(H * H)
  const HHH = fm(H * HH)
  const V = fm(X1 * HH)
  const X3 = fm(r * r - HHH - c.two * V)
  const Y3 = fm(r * (V - X3) - Y1 * HHH)
  const Z3 = fm(Z1 * H)
  return [X3, Y3, Z3]
}

export function add(p, q) {
  if (!p) return q
  if (!q) return p
  return toAffine(jAddAffine(toJacobian(p), q))
}

export function negate(p) {
  if (!p) return null
  return { x: p.x, y: fm(-p.y) }
}

export function subtract(p, q) {
  return add(p, negate(q))
}

/** Scalar multiply. k is a BigInt. Returns null at infinity. */
export function multiply(point, k) {
  if (!point) return null
  const c = consts()
  const scalar = mod(k, c.n)
  if (scalar === c.zero) return null
  const bits = scalar.toString(2)
  let R = null
  for (let i = 0; i < bits.length; i++) {
    R = jDouble(R)
    if (bits.charCodeAt(i) === 49) R = jAddAffine(R, point)
  }
  return toAffine(R)
}

/** a*P + b*Q in one pass (Shamir's trick). Used to check proofs. */
export function multiplyAdd(P, a, Q, b) {
  const c = consts()
  const ka = P ? mod(a, c.n) : c.zero
  const kb = Q ? mod(b, c.n) : c.zero
  if (ka === c.zero) return multiply(Q, kb)
  if (kb === c.zero) return multiply(P, ka)
  const PQ = add(P, Q)
  let sa = ka.toString(2)
  let sb = kb.toString(2)
  const len = Math.max(sa.length, sb.length)
  sa = sa.padStart(len, '0')
  sb = sb.padStart(len, '0')
  let R = null
  for (let i = 0; i < len; i++) {
    R = jDouble(R)
    const x = sa.charCodeAt(i) === 49
    const y = sb.charCodeAt(i) === 49
    if (x && y) {
      // P + Q is infinity only when Q = -P; then the pair adds nothing.
      if (PQ) R = jAddAffine(R, PQ)
    } else if (x) R = jAddAffine(R, P)
    else if (y) R = jAddAffine(R, Q)
  }
  return toAffine(R)
}

export function multiplyGenerator(k) {
  return multiply(generator(), k)
}

export function isOnCurve(p) {
  if (!p) return false
  const c = consts()
  if (p.x < c.zero || p.x >= c.p || p.y < c.zero || p.y >= c.p) return false
  const y2 = fm(p.y * p.y)
  const x3 = fm(p.x * p.x * p.x)
  const right = fm(x3 - c.three * p.x + c.b)
  return y2 === right
}

export function uncompressed(p) {
  const out = new Uint8Array(65)
  out[0] = 0x04
  out.set(to32(p.x), 1)
  out.set(to32(p.y), 33)
  return out
}

export function pointFrom32(xBytes, yBytes) {
  const p = { x: fromBytes(xBytes), y: fromBytes(yBytes) }
  if (!isOnCurve(p)) return null
  return p
}

/** One scalar multiplication, for the on-watch timing spike. */
export function timeScalarMul() {
  const started = Date.now()
  const p = multiplyGenerator(bi('0x54fd40eafbe36079e92056a79b7b69c672fb35452179a3f3a30c00402c4a71c3'))
  return { ms: Date.now() - started, ok: !!(p && isOnCurve(p)) }
}
