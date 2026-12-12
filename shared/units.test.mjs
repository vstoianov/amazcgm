// Run with: node shared/units.test.mjs
import assert from 'node:assert/strict'
import { register } from 'node:module'
import {
  MGDL_PER_MMOL,
  UNIT_MMOL,
  UNIT_MGDL,
  normalizeUnit,
  unitLabel,
  toMgdl,
  toMmol,
  fmtGlucose,
  fmtDelta,
  stepDeltas,
  fmtStep,
  stepGlucose,
  chartTicks
} from './units.js'

register('./dexcom/test-mocks/hooks.mjs', import.meta.url)
const settings = await import('./settings.js')

let n = 0
function test(name, fn) {
  fn()
  n++
  console.log('ok', name)
}

test('unknown units fall back to mmol', () => {
  assert.equal(normalizeUnit(undefined), UNIT_MMOL)
  assert.equal(normalizeUnit('mg'), UNIT_MMOL)
  assert.equal(normalizeUnit('mgdl'), UNIT_MGDL)
})

test('labels', () => {
  assert.equal(unitLabel(UNIT_MMOL), 'mmol/L')
  assert.equal(unitLabel(UNIT_MGDL), 'mg/dL')
})

test('glucose formatting', () => {
  assert.equal(fmtGlucose(5.6, UNIT_MMOL), '5.6')
  assert.equal(fmtGlucose(5.6, UNIT_MGDL), '101')
  assert.equal(fmtGlucose(10, UNIT_MMOL), '10.0')
  assert.equal(fmtGlucose(0, UNIT_MGDL), '—')
  assert.equal(fmtGlucose(null, UNIT_MMOL), '—')
})

test('delta formatting keeps a sign', () => {
  assert.equal(fmtDelta(0.2, UNIT_MMOL), '+0.2')
  assert.equal(fmtDelta(-0.3, UNIT_MMOL), '-0.3')
  assert.equal(fmtDelta(0, UNIT_MMOL), '+0.0')
  assert.equal(fmtDelta(0.2, UNIT_MGDL), '+4')
  assert.equal(fmtDelta(-0.3, UNIT_MGDL), '-5')
  assert.equal(fmtDelta(0.01, UNIT_MGDL), '+0')
})

test('every mg/dL value round-trips through stored mmol', () => {
  for (let mg = 40; mg <= 400; mg++) {
    assert.equal(toMgdl(toMmol(mg, UNIT_MGDL)), mg, String(mg))
  }
  assert.equal(toMmol(5.66, UNIT_MMOL), 5.7)
})

test('steppers', () => {
  assert.deepEqual(stepDeltas(UNIT_MMOL), [-1, -0.1, 0.1, 1])
  assert.deepEqual(stepDeltas(UNIT_MGDL), [-10, -1, 1, 10])
  assert.deepEqual(stepDeltas(UNIT_MGDL).map(fmtStep), ['-10', '-1', '+1', '+10'])
  assert.deepEqual(stepDeltas(UNIT_MMOL).map(fmtStep), ['-1', '-0.1', '+0.1', '+1'])
  assert.equal(stepGlucose(3.9, 0.1, UNIT_MMOL), 4)
  assert.equal(toMgdl(stepGlucose(3.9, 1, UNIT_MGDL)), 71)
  assert.equal(toMgdl(stepGlucose(3.9, -10, UNIT_MGDL)), 60)
})

test('chart ticks', () => {
  const mm = chartTicks(UNIT_MMOL, false)
  assert.deepEqual(mm.values, [2, 4, 6, 8, 10, 12])
  assert.deepEqual(mm.labels, ['2', '4', '6', '8', '10', '12'])
  const mg = chartTicks(UNIT_MGDL, true)
  assert.deepEqual(mg.labels, ['50', '100', '200', '300'])
  assert.ok(Math.abs(mg.values[3] * MGDL_PER_MMOL - 300) < 1e-9)
  // Every tick lies inside the chart's 2..20 mmol range.
  for (const t of [chartTicks(UNIT_MGDL, false), mg]) {
    for (const v of t.values) assert.ok(v >= 2 && v <= 20, String(v))
  }
})

test('settings: unit defaults to mmol and persists', () => {
  assert.equal(settings.getGlucoseUnit(), UNIT_MMOL)
  assert.equal(settings.setGlucoseUnit('mgdl'), UNIT_MGDL)
  assert.equal(settings.getGlucoseUnit(), UNIT_MGDL)
  assert.equal(settings.setGlucoseUnit('bogus'), UNIT_MMOL)
})

test('settings: an alarm set in mg/dL keeps its exact value', () => {
  const a = settings.setAlarms({ low: { mmol: toMmol(70, UNIT_MGDL) } })
  assert.equal(toMgdl(a.low.mmol), 70)
  assert.equal(fmtGlucose(a.low.mmol, UNIT_MMOL), '3.9')
})

console.log(n + ' units tests passed')
