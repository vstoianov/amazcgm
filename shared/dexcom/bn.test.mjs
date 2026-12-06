/**
 * bn.js against Node's BigInt, which is used here only as the reference.
 */

import { randomBytes } from 'node:crypto'
import { bitLength, cmp, equal, fromBytes, fromHex, isZero, modulus, small, testBit, to32 } from './bn.js'

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

function toBig(a) {
  let v = 0n
  for (let i = a.length - 1; i >= 0; i--) v = (v << 24n) + BigInt(a[i])
  return v
}

function fromBig(v) {
  return fromHex(v.toString(16))
}

function modPow(b, e, m) {
  let r = 1n
  b %= m
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m
    b = (b * b) % m
    e >>= 1n
  }
  return r
}

const bytes = randomBytes(32)
check('bytes round trip', Buffer.from(to32(fromBytes(bytes))).equals(bytes))
check('hex parse', toBig(fromHex('0x0123456789abcdef')) === 0x0123456789abcdefn)
check('small', toBig(small(0x1234567)) === 0x1234567n && isZero(small(0)))
check('compare', cmp(small(5), small(7)) === -1 && cmp(small(7), small(5)) === 1 && equal(small(9), small(9)))
check('bits', bitLength(small(0)) === 0 && bitLength(fromHex('01' + '00'.repeat(31))) === 249 && testBit(small(4), 2) === 1)

const MODULI = {
  p: 'ffffffff00000001000000000000000000000000ffffffffffffffffffffffff',
  n: 'ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'
}

for (const name of Object.keys(MODULI)) {
  const F = modulus(MODULI[name])
  const m = BigInt('0x' + MODULI[name])
  const edge = [0n, 1n, 2n, m - 1n, m - 2n, (1n << 255n) % m, (1n << 24n) - 1n]
  const values = edge.slice()
  for (let i = 0; i < 60; i++) values.push(BigInt('0x' + randomBytes(32).toString('hex')) % m)
  let ok = true
  for (let i = 0; i < values.length; i++) {
    const a = values[i]
    const b = values[(i * 7 + 3) % values.length]
    const A = fromBig(a)
    const B = fromBig(b)
    ok = ok && toBig(F.add(A, B)) === (a + b) % m
    ok = ok && toBig(F.sub(A, B)) === (a - b + m) % m
    ok = ok && toBig(F.neg(A)) === (m - a) % m
    ok = ok && toBig(F.mul(A, B)) === (a * b) % m
    ok = ok && toBig(F.fromMont(F.toMont(A))) === a
    ok = ok && toBig(F.fromMont(F.mmul(F.toMont(A), F.toMont(B)))) === (a * b) % m
    if (a !== 0n) ok = ok && toBig(F.inv(A)) === modPow(a, m - 2n, m)
    // In-place forms, also with the output aliasing an input.
    const AM = F.toMont(A)
    const BM = F.toMont(B)
    ok = ok && equal(F.msqr(AM), F.mmul(AM, AM))
    const sq = Float64Array.from(AM)
    F.msqrTo(sq, sq)
    ok = ok && equal(sq, F.mmul(AM, AM))
    const pr = Float64Array.from(AM)
    F.mmulTo(pr, pr, BM)
    ok = ok && equal(pr, F.mmul(AM, BM))
    const sm = Float64Array.from(A)
    F.addTo(sm, sm, B)
    ok = ok && toBig(sm) === (a + b) % m
    const df = Float64Array.from(B)
    F.subTo(df, A, df)
    ok = ok && toBig(df) === (a - b + m) % m
    if (!ok) throw new Error('mod ' + name + ' failed at ' + i + ' a=' + a.toString(16) + ' b=' + b.toString(16))
  }
  check('mod ' + name + ' add, sub, neg, mul, inv, in-place forms', ok)
  check('mod ' + name + ' reduce', toBig(F.reduce(fromBig(m + 5n))) === 5n && toBig(F.reduce(fromBig(m - 1n))) === m - 1n && isZero(F.reduce(fromBig(m))))
  let threw = false
  try {
    F.inv(small(0))
  } catch (e) {
    threw = true
  }
  check('mod ' + name + ' zero has no inverse', threw)
}

console.log(n, 'bn checks')
