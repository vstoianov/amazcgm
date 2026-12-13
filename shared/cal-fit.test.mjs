// Run with: node shared/cal-fit.test.mjs
import assert from 'node:assert/strict'
import {
  CAL_MAX,
  addKnot,
  applyCal,
  applyCalAt,
  epochAt,
  normalizeKnots
} from './cal-fit.js'

let n = 0
function check(name, fn) {
  fn()
  n++
  console.log('ok', name)
}

const T = 1_700_000_000_000
const H = 60 * 60 * 1000

check('no knots: the sensor value', () => {
  assert.equal(applyCal(6.5, []), 6.5)
  assert.equal(applyCal(6.5, null), 6.5)
})

check('one knot: a plain offset', () => {
  const k = [{ s: 6.5, r: 7.8 }]
  assert.equal(applyCal(6.5, k), 7.8)
  assert.equal(applyCal(4.0, k), 5.3)
  assert.equal(applyCal(12.0, k), 13.3)
})

check('two knots: interpolation between, end offsets outside', () => {
  const k = normalizeKnots([
    { s: 10, r: 12 },
    { s: 4, r: 4.5 }
  ])
  assert.equal(applyCal(4, k), 4.5)
  assert.equal(applyCal(10, k), 12)
  assert.equal(applyCal(7, k), 8.3) // halfway: (4.5 + 12) / 2 = 8.25
  assert.equal(applyCal(3, k), 3.5) // below: +0.5
  assert.equal(applyCal(14, k), 16) // above: +2
})

check('three knots: each segment on its own', () => {
  const k = normalizeKnots([
    { s: 4, r: 4 },
    { s: 8, r: 9 },
    { s: 12, r: 12 }
  ])
  assert.equal(applyCal(6, k), 6.5)
  assert.equal(applyCal(10, k), 10.5)
})

check('result rounded to 0.1 and never negative', () => {
  assert.equal(applyCal(2.0, [{ s: 5, r: 1 }]), 0)
  assert.equal(applyCal(5.04, [{ s: 5, r: 5 }]), 5)
  assert.equal(applyCal(0, [{ s: 5, r: 6 }]), 0)
})

check('a point close to a knot replaces it', () => {
  let k = addKnot([], 6.0, 7.0, T)
  k = addKnot(k, 6.3, 6.6, T + H)
  assert.equal(k.length, 1)
  assert.deepEqual(k[0], { s: 6.3, r: 6.6, at: T + H })
})

check('points far apart are kept, sorted', () => {
  let k = addKnot([], 10, 11, T)
  k = addKnot(k, 4, 4.5, T + H)
  assert.deepEqual(
    k.map((p) => p.s),
    [4, 10]
  )
})

check('a too steep segment drops the older knot, never the new one', () => {
  let k = addKnot([], 5, 5, T)
  k = addKnot(k, 6, 9, T + H) // slope 4
  assert.equal(k.length, 1)
  assert.equal(k[0].s, 6)
  k = addKnot([{ s: 5, r: 5, at: T }], 8, 5.5, T + H) // slope 0.17
  assert.equal(k.length, 1)
  assert.equal(k[0].s, 8)
})

check('at most CAL_MAX knots; the oldest goes', () => {
  let k = []
  for (let i = 0; i < CAL_MAX + 2; i++) k = addKnot(k, 3 + i, 3 + i, T + i * H)
  assert.equal(k.length, CAL_MAX)
  assert.equal(k[0].s, 5)
  assert.equal(k[k.length - 1].s, 3 + CAL_MAX + 1)
})

check('invalid points are ignored', () => {
  assert.deepEqual(addKnot([{ s: 5, r: 6, at: T }], 0, 6, T + H), [{ s: 5, r: 6, at: T }])
  assert.deepEqual(normalizeKnots([{ s: 'x', r: 2 }, null, { s: 4, r: -1 }]), [])
})

check('epochs: a reading uses the calibration in force at its own time', () => {
  const epochs = [
    { from: 0, uid: 'a', pts: [{ s: 6, r: 7 }] },
    { from: T, uid: 'a', pts: [{ s: 6, r: 5 }] },
    { from: T + 2 * H, uid: 'b', pts: [] }
  ]
  assert.equal(epochAt(epochs, T - 1).from, 0)
  assert.equal(epochAt(epochs, T).from, T)
  assert.equal(applyCalAt(6, epochs, T - 1), 7)
  assert.equal(applyCalAt(6, epochs, T + H), 5)
  assert.equal(applyCalAt(6, epochs, T + 3 * H), 6)
  assert.equal(applyCalAt(6, [], T), 6)
  assert.equal(epochAt([{ from: T, uid: 'a', pts: [] }], T - 1), null)
})

console.log(n + ' cal-fit checks passed')
