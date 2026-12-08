/**
 * Fixed-size unsigned integers for the P-256 maths, without BigInt.
 * The watch's QuickJS has no BigInt, so everything here uses plain numbers.
 *
 * A value is 11 limbs of 24 bits (264 bits), least significant first, in a
 * Float64Array. A limb product is below 2^48 and a column of 22 of them stays
 * below 2^53, so every intermediate is an exact double.
 *
 * modulus() gives Montgomery arithmetic with R = 2^264. No general division
 * exists here: reduce() subtracts the modulus once, which is enough for any
 * 256-bit input because both P-256 moduli are above 2^255.
 */

export const LIMBS = 11
const BASE = 16777216
const MASK = 0xffffff

export function zero() {
  return new Float64Array(LIMBS)
}

export function small(n) {
  const out = zero()
  out[0] = n % BASE
  out[1] = Math.floor(n / BASE) % BASE
  return out
}

/** Big-endian bytes to a value. Bytes above 264 bits are dropped. */
export function fromBytes(bytes) {
  const out = zero()
  const len = bytes.length
  for (let i = 0; i < len && i < LIMBS * 3; i++) {
    const limb = (i / 3) | 0
    out[limb] += bytes[len - 1 - i] * (1 << (8 * (i % 3)))
  }
  return out
}

export function fromHex(hex) {
  let text = String(hex)
  if (text.indexOf('0x') === 0) text = text.slice(2)
  if (text.length % 2) text = '0' + text
  const bytes = new Uint8Array(text.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(text.substr(i * 2, 2), 16)
  return fromBytes(bytes)
}

/** Low 256 bits as 32 big-endian bytes. */
export function to32(a) {
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i++) {
    const limb = (i / 3) | 0
    out[31 - i] = (a[limb] >> (8 * (i % 3))) & 0xff
  }
  return out
}

export function isZero(a) {
  for (let i = 0; i < LIMBS; i++) if (a[i] !== 0) return false
  return true
}

export function equal(a, b) {
  for (let i = 0; i < LIMBS; i++) if (a[i] !== b[i]) return false
  return true
}

export function cmp(a, b) {
  for (let i = LIMBS - 1; i >= 0; i--) {
    if (a[i] > b[i]) return 1
    if (a[i] < b[i]) return -1
  }
  return 0
}

export function testBit(a, i) {
  return (a[(i / 24) | 0] >> (i % 24)) & 1
}

export function bitLength(a) {
  for (let i = LIMBS - 1; i >= 0; i--) {
    if (a[i] !== 0) {
      let bits = 0
      let v = a[i]
      while (v > 0) {
        v = v >> 1
        bits++
      }
      return i * 24 + bits
    }
  }
  return 0
}

/** a + b without reduction. Returns the carry out of the top limb. */
function addInto(out, a, b) {
  let carry = 0
  for (let i = 0; i < LIMBS; i++) {
    const v = a[i] + b[i] + carry
    if (v >= BASE) {
      out[i] = v - BASE
      carry = 1
    } else {
      out[i] = v
      carry = 0
    }
  }
  return carry
}

/** a - b. Returns 1 if it borrowed (a < b); out is then a - b + 2^264. */
function subInto(out, a, b) {
  let borrow = 0
  for (let i = 0; i < LIMBS; i++) {
    const v = a[i] - b[i] - borrow
    if (v < 0) {
      out[i] = v + BASE
      borrow = 1
    } else {
      out[i] = v
      borrow = 0
    }
  }
  return borrow
}

/** -m^-1 mod 2^24 for an odd m, by Newton iteration. */
function montgomeryConstant(m0) {
  let x = 1
  for (let i = 0; i < 5; i++) {
    // x = x * (2 - m0 * x) mod 2^24; both products are below 2^48.
    const t = (m0 * x) % BASE
    const u = (2 + BASE - t) % BASE
    x = (x * u) % BASE
  }
  return (BASE - x) % BASE
}

/**
 * Arithmetic modulo an odd `hex` modulus between 2^255 and 2^256.
 * add, sub, neg, reduce and inv/mul work on ordinary values below m.
 * mmul, msqr and minv work on Montgomery forms (toMont / fromMont).
 *
 * The ...To forms write into `out` instead of allocating; `out` may be one
 * of the inputs. The curve maths uses them in its inner loops, because a
 * new array per operation is slow on the watch.
 */
export function modulus(hex) {
  const m = fromHex(hex)
  const nPrime = montgomeryConstant(m[0])
  // P-256's field prime ends in 24 one bits, so its constant is 1.
  const nOne = nPrime === 1
  const T = new Float64Array(2 * LIMBS + 1)

  function reduce(a) {
    if (cmp(a, m) < 0) return a
    const out = zero()
    subInto(out, a, m)
    return out
  }

  function addTo(out, a, b) {
    const carry = addInto(out, a, b)
    if (carry || cmp(out, m) >= 0) subInto(out, out, m)
    return out
  }

  function subTo(out, a, b) {
    if (subInto(out, a, b)) addInto(out, out, m)
    return out
  }

  function add(a, b) {
    return addTo(zero(), a, b)
  }

  function sub(a, b) {
    return subTo(zero(), a, b)
  }

  function neg(a) {
    if (isZero(a)) return zero()
    const out = zero()
    subInto(out, m, a)
    return out
  }

  /** Montgomery reduction of the product in T into out. */
  function redc(out) {
    for (let i = 0; i < LIMBS; i++) {
      const t = T[i]
      const lo = t - Math.floor(t / BASE) * BASE
      const q = nOne ? lo : (lo * nPrime) % BASE
      if (q !== 0) {
        for (let j = 0; j < LIMBS; j++) {
          const mj = m[j]
          if (mj !== 0) T[i + j] += q * mj
        }
      }
      // T[i] is now an exact multiple of 2^24; pass it up.
      T[i + 1] += T[i] / BASE
    }
    let carry = 0
    for (let i = 0; i < LIMBS; i++) {
      const v = T[LIMBS + i] + carry
      carry = Math.floor(v / BASE)
      out[i] = v - carry * BASE
    }
    if (carry || cmp(out, m) >= 0) subInto(out, out, m)
    return out
  }

  /** out = a * b / R mod m. */
  function mmulTo(out, a, b) {
    T.fill(0)
    for (let i = 0; i < LIMBS; i++) {
      const ai = a[i]
      if (ai === 0) continue
      for (let j = 0; j < LIMBS; j++) T[i + j] += ai * b[j]
    }
    return redc(out)
  }

  /**
   * out = a * a / R mod m. Each cross product is counted once and doubled,
   * so a column still sums at most 11 products below 2^48.
   */
  function msqrTo(out, a) {
    T.fill(0)
    for (let i = 0; i < LIMBS; i++) {
      const ai = a[i]
      if (ai === 0) continue
      T[i + i] += ai * ai
      const d = ai + ai
      for (let j = i + 1; j < LIMBS; j++) T[i + j] += d * a[j]
    }
    return redc(out)
  }

  /** a * b / R mod m. */
  function mmul(a, b) {
    return mmulTo(zero(), a, b)
  }

  function msqr(a) {
    return msqrTo(zero(), a)
  }

  // R mod m and R^2 mod m, by doubling 1.
  let acc = small(1)
  let rModM = null
  for (let i = 0; i < 2 * LIMBS * 24; i++) {
    acc = add(acc, acc)
    if (i === LIMBS * 24 - 1) rModM = acc
  }
  const r2 = acc
  const one = small(1)

  function toMont(a) {
    return mmul(a, r2)
  }

  function fromMont(a) {
    return mmul(a, one)
  }

  // m - 2, the Fermat exponent for the inverse.
  const exponent = zero()
  subInto(exponent, m, small(2))
  const exponentBits = bitLength(exponent)

  /** Inverse of a Montgomery form, as a Montgomery form. */
  function minv(a) {
    const out = Float64Array.from(rModM)
    for (let i = exponentBits - 1; i >= 0; i--) {
      msqrTo(out, out)
      if (testBit(exponent, i)) mmulTo(out, out, a)
    }
    return out
  }

  function mul(a, b) {
    return mmul(mmul(a, b), r2)
  }

  function inv(a) {
    if (isZero(a)) throw new Error('no inverse')
    return fromMont(minv(toMont(a)))
  }

  return {
    m: m,
    oneM: rModM,
    exponent: exponent,
    exponentBits: exponentBits,
    reduce: reduce,
    add: add,
    sub: sub,
    addTo: addTo,
    subTo: subTo,
    neg: neg,
    mul: mul,
    inv: inv,
    mmul: mmul,
    msqr: msqr,
    mmulTo: mmulTo,
    msqrTo: msqrTo,
    minv: minv,
    toMont: toMont,
    fromMont: fromMont
  }
}
