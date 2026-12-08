/**
 * NIST P-256 (secp256r1) point arithmetic.
 *
 * Used by the Dexcom ONE+ / G7 J-PAKE exchange. The watch's QuickJS has no
 * BigInt, so numbers are the limb arrays of bn.js. Derived from the J-PAKE
 * steps in xDrip+ libkeks (GPL-3.0-or-later, JamOrHam).
 *
 * Public points are affine { x, y } of ordinary values; infinity is null.
 * Scalars are ordinary values too; use scalar() for arithmetic modulo the
 * group order. Inside a scalar multiplication the coordinates are Jacobian
 * and in Montgomery form, and they are converted back once at the end.
 *
 * Time slicing: one multiplication runs for seconds on the watch, and a
 * synchronous loop that long freezes the UI. setPause(fn, ms) makes every
 * long loop await fn() once `ms` have passed since the last pause, so the
 * UI gets a turn. fn may throw to abort the maths (a stopped session).
 * Without a hook the maths runs straight through, as in the tests.
 */

import { bitLength, cmp, equal, fromBytes, fromHex, isZero, modulus, testBit, to32, zero } from './bn.js'

export { fromBytes, fromHex, to32, isZero, equal, small } from './bn.js'

let pauseFn = null
let sliceMs = 25
let sliceStart = 0

export function setPause(fn, ms) {
  pauseFn = fn || null
  sliceMs = ms == null ? 25 : ms
  sliceStart = Date.now()
}

export function getPause() {
  return pauseFn
}

/** Current slice length in ms, for tests. */
export function pauseSlice() {
  return sliceMs
}

/** True when the current slice is used up and a hook is set. */
function due() {
  return pauseFn !== null && Date.now() - sliceStart >= sliceMs
}

let pauseCount = 0
let pauseTotalMs = 0

async function pause() {
  const fn = pauseFn
  const at = Date.now()
  await fn()
  sliceStart = Date.now()
  pauseCount++
  pauseTotalMs += sliceStart - at
}

/**
 * Pauses so far and the time spent in them, cumulative. Take the difference
 * of two readings to see how much of a stage was spent waiting rather than
 * computing.
 */
export function pauseStats() {
  return { n: pauseCount, ms: pauseTotalMs }
}

// Built on first use, so a Libre-only session pays nothing for them.
let C = null

function consts() {
  if (C) return C
  const Fp = modulus('ffffffff00000001000000000000000000000000ffffffffffffffffffffffff')
  const Fn = modulus('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
  C = {
    Fp: Fp,
    Fn: Fn,
    bM: Fp.toMont(fromHex('5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b')),
    g: {
      x: fromHex('6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'),
      y: fromHex('4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5')
    },
    // Scratch values for the in-place point operations.
    s: []
  }
  for (let i = 0; i < 12; i++) C.s.push(zero())
  return C
}

/** Arithmetic modulo the group order: add, sub, mul, inv, reduce. */
export function scalar() {
  return consts().Fn
}

export function prime() {
  return consts().Fp.m
}

export function order() {
  return consts().Fn.m
}

export function generator() {
  const g = consts().g
  return { x: g.x, y: g.y }
}

export function pointsEqual(p, q) {
  if (!p || !q) return !p && !q
  return equal(p.x, q.x) && equal(p.y, q.y)
}

/** Affine point with Montgomery coordinates. */
function toMontPoint(p) {
  const Fp = consts().Fp
  return { x: Fp.toMont(p.x), y: Fp.toMont(p.y) }
}

/** Montgomery inverse (Fermat), with pauses. */
async function minvSliced(F, a) {
  const out = Float64Array.from(F.oneM)
  for (let i = F.exponentBits - 1; i >= 0; i--) {
    F.msqrTo(out, out)
    if (testBit(F.exponent, i)) F.mmulTo(out, out, a)
    if (due()) await pause()
  }
  return out
}

/** Inverse modulo the group order, with pauses. Used by ECDSA. */
export async function scalarInverse(a) {
  const Fn = consts().Fn
  if (isZero(a)) throw new Error('no inverse')
  return Fn.fromMont(await minvSliced(Fn, Fn.toMont(Fn.reduce(a))))
}

/**
 * Jacobian accumulator { X, Y, Z, inf }, Montgomery form. The point
 * operations below change it in place and use the shared scratch values,
 * so no arrays are allocated per step. They never await, so two
 * multiplications interleaved at their pauses cannot clash over scratch.
 */
function newAcc(pm) {
  if (!pm) return { X: zero(), Y: zero(), Z: zero(), inf: true }
  return { X: Float64Array.from(pm.x), Y: Float64Array.from(pm.y), Z: Float64Array.from(consts().Fp.oneM), inf: false }
}

async function toAffine(R) {
  if (R.inf) return null
  const Fp = consts().Fp
  if (isZero(R.Z)) return null
  const zInv = await minvSliced(Fp, R.Z)
  const zInv2 = Fp.msqr(zInv)
  return {
    x: Fp.fromMont(Fp.mmul(R.X, zInv2)),
    y: Fp.fromMont(Fp.mmul(Fp.mmul(R.Y, zInv2), zInv))
  }
}

/** R = 2R, dbl-2001-b, a = -3. */
function dblTo(R) {
  if (R.inf) return
  const c = consts()
  const F = c.Fp
  const X = R.X
  const Y = R.Y
  const Z = R.Z
  if (isZero(Y) || isZero(Z)) {
    R.inf = true
    return
  }
  const s = c.s
  const delta = s[0]
  const gamma = s[1]
  const beta = s[2]
  const t = s[3]
  const alpha = s[4]
  const u = s[5]
  F.msqrTo(delta, Z)
  F.msqrTo(gamma, Y)
  F.mmulTo(beta, X, gamma)
  F.subTo(t, X, delta)
  F.addTo(u, X, delta)
  F.mmulTo(t, t, u)
  F.addTo(alpha, t, t)
  F.addTo(alpha, alpha, t)
  // Z3 = (Y1 + Z1)^2 - gamma - delta, before Y is overwritten.
  F.addTo(u, Y, Z)
  F.msqrTo(u, u)
  F.subTo(u, u, gamma)
  F.subTo(Z, u, delta)
  // beta = 4 beta; X3 = alpha^2 - 8 beta.
  F.addTo(beta, beta, beta)
  F.addTo(beta, beta, beta)
  F.msqrTo(X, alpha)
  F.subTo(X, X, beta)
  F.subTo(X, X, beta)
  // Y3 = alpha (4 beta - X3) - 8 gamma^2.
  F.msqrTo(gamma, gamma)
  F.addTo(gamma, gamma, gamma)
  F.addTo(gamma, gamma, gamma)
  F.addTo(gamma, gamma, gamma)
  F.subTo(u, beta, X)
  F.mmulTo(Y, alpha, u)
  F.subTo(Y, Y, gamma)
}

/** R = R + q, q affine Montgomery (madd-2007-bl without the Z2 terms). */
function addAffineTo(R, q) {
  if (!q) return
  const c = consts()
  const F = c.Fp
  if (R.inf) {
    R.X.set(q.x)
    R.Y.set(q.y)
    R.Z.set(F.oneM)
    R.inf = false
    return
  }
  const X = R.X
  const Y = R.Y
  const Z = R.Z
  const s = c.s
  const z1z1 = s[6]
  const H = s[7]
  const r = s[8]
  const HH = s[9]
  const HHH = s[10]
  const V = s[11]
  F.msqrTo(z1z1, Z)
  F.mmulTo(H, q.x, z1z1)
  F.subTo(H, H, X)
  F.mmulTo(r, q.y, Z)
  F.mmulTo(r, r, z1z1)
  F.subTo(r, r, Y)
  if (isZero(H)) {
    if (isZero(r)) dblTo(R)
    else R.inf = true
    return
  }
  F.msqrTo(HH, H)
  F.mmulTo(HHH, H, HH)
  F.mmulTo(V, X, HH)
  // Y1 * HHH before Y is overwritten; z1z1 is free again.
  F.mmulTo(z1z1, Y, HHH)
  F.msqrTo(X, r)
  F.subTo(X, X, HHH)
  F.subTo(X, X, V)
  F.subTo(X, X, V)
  F.subTo(V, V, X)
  F.mmulTo(Y, r, V)
  F.subTo(Y, Y, z1z1)
  F.mmulTo(Z, Z, H)
}

export async function add(p, q) {
  if (!p) return q
  if (!q) return p
  return await sum([p, q])
}

/** Sum of affine points with one inversion at the end. */
export async function sum(points) {
  const R = newAcc(null)
  for (let i = 0; i < points.length; i++) {
    if (points[i]) addAffineTo(R, toMontPoint(points[i]))
  }
  return await toAffine(R)
}

export function negate(p) {
  if (!p) return null
  return { x: p.x, y: consts().Fp.neg(p.y) }
}

export async function subtract(p, q) {
  return await add(p, negate(q))
}

/** Scalar multiply. k is a value below 2^256. Returns null at infinity. */
export async function multiply(point, k) {
  if (!point) return null
  const s = consts().Fn.reduce(k)
  if (isZero(s)) return null
  const pm = toMontPoint(point)
  const R = newAcc(null)
  for (let i = bitLength(s) - 1; i >= 0; i--) {
    dblTo(R)
    if (testBit(s, i)) addAffineTo(R, pm)
    if (due()) await pause()
  }
  return await toAffine(R)
}

/** a*P + b*Q in one pass (Shamir's trick). Used to check proofs. */
export async function multiplyAdd(P, a, Q, b) {
  const Fn = consts().Fn
  const ka = P ? Fn.reduce(a) : null
  const kb = Q ? Fn.reduce(b) : null
  if (!ka || isZero(ka)) return kb ? await multiply(Q, kb) : null
  if (!kb || isZero(kb)) return await multiply(P, ka)
  const both = await add(P, Q)
  const pm = toMontPoint(P)
  const qm = toMontPoint(Q)
  // P + Q is infinity only when Q = -P; then the pair adds nothing.
  const pqm = both ? toMontPoint(both) : null
  const R = newAcc(null)
  for (let i = Math.max(bitLength(ka), bitLength(kb)) - 1; i >= 0; i--) {
    dblTo(R)
    const x = testBit(ka, i)
    const y = testBit(kb, i)
    if (x && y) addAffineTo(R, pqm)
    else if (x) addAffineTo(R, pm)
    else if (y) addAffineTo(R, qm)
    if (due()) await pause()
  }
  return await toAffine(R)
}

export async function multiplyGenerator(k) {
  return await multiply(consts().g, k)
}

export function isOnCurve(p) {
  if (!p) return false
  const c = consts()
  const Fp = c.Fp
  if (cmp(p.x, Fp.m) >= 0 || cmp(p.y, Fp.m) >= 0) return false
  const x = Fp.toMont(p.x)
  const y = Fp.toMont(p.y)
  const x3 = Fp.mmul(Fp.mmul(x, x), x)
  const threeX = Fp.add(Fp.add(x, x), x)
  const right = Fp.add(Fp.sub(x3, threeX), c.bM)
  return equal(Fp.mmul(y, y), right)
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

/** One scalar multiplication, timed. Used by the Dexcom check page. */
export async function timeScalarMul() {
  const started = Date.now()
  const p = await multiplyGenerator(fromHex('54fd40eafbe36079e92056a79b7b69c672fb35452179a3f3a30c00402c4a71c3'))
  return { ms: Date.now() - started, ok: !!(p && isOnCurve(p)) }
}
