/**
 * User calibration on the real shared/session.js (in-memory storage and files,
 * test-mocks/zos.mjs): a new, cleared or restored calibration applies to new
 * readings only; stored readings keep their values, also after a cold reload
 * and across a sensor change.
 */
import { register } from 'node:module'

register('./dexcom/test-mocks/hooks.mjs', import.meta.url)

const { files } = await import('@zos/fs')

const MIN = 60 * 1000
let clock = Date.now()
Date.now = () => clock

let n = 0
function check(name, cond, info) {
  if (!cond) throw new Error(name + (info === undefined ? '' : ' ' + JSON.stringify(info)))
  n++
  console.log('ok', name)
}

let loads = 0
async function freshSession() {
  // A new module instance: an app restart, history read back from the files.
  return import('./session.js?load=' + ++loads)
}

function shownAt(session, at) {
  const list = session.loadHistory(at - MIN)
  for (let i = 0; i < list.length; i++) {
    if (Math.abs(list[i].at - at) < 1000) return list[i].mmol
  }
  return null
}

let session = await freshSession()
session.saveSensor({ uidHex: 'A1A1A1A1A1A1A1A1', appliedAt: clock - 60 * MIN })

const t1 = clock - 10 * MIN
session.pushHistory({ at: t1, mmol: 6.0, rawMmol: 6.0 })
check('no calibration yet', session.getCalFit().n === 0 && shownAt(session, t1) === 6.0)

// Fingerstick says 7.0 while the sensor reads 6.0.
session.addCalPoint(6.0, 7.0)
check('the point is stored', session.getCalFit().n === 1)
check('a reading taken before the point keeps its value', shownAt(session, t1) === 6.0)

clock += 5 * MIN
const t2 = clock
session.backfillHistory([{ at: t2, rawMmol: 6.0 }])
check('a reading after the point is calibrated', shownAt(session, t2) === 7.0)

session = await freshSession()
check('cold reload: the old reading is unchanged', shownAt(session, t1) === 6.0)
check('cold reload: the new reading stays calibrated', shownAt(session, t2) === 7.0)

// A second point far away: piecewise between the two.
clock += 5 * MIN
session.addCalPoint(10.0, 11.0)
clock += 5 * MIN
const t3 = clock
session.backfillHistory([{ at: t3, rawMmol: 8.0 }])
check('between two knots: interpolated', shownAt(session, t3) === 9.0)
check('the earlier calibrated reading is unchanged', shownAt(session, t2) === 7.0)

// Clear: only later readings go back to the sensor value.
clock += 5 * MIN
session.clearCalPoints()
clock += 5 * MIN
const t4 = clock
session.backfillHistory([{ at: t4, rawMmol: 8.0 }])
check('after clearing: uncalibrated', session.getCalFit().n === 0 && shownAt(session, t4) === 8.0)
check('before clearing: unchanged', shownAt(session, t3) === 9.0 && shownAt(session, t2) === 7.0)

// Calibrate again, then a new sensor.
clock += 5 * MIN
session.addCalPoint(6.0, 5.0)
clock += 5 * MIN
const t5 = clock
session.backfillHistory([{ at: t5, rawMmol: 6.0 }])
check('recalibrated', shownAt(session, t5) === 5.0)

clock += 5 * MIN
session.saveSensor({ uidHex: 'B2B2B2B2B2B2B2B2', appliedAt: clock })
clock += 5 * MIN
const t6 = clock
session.backfillHistory([{ at: t6, rawMmol: 6.0 }])
check('a new sensor starts uncalibrated', session.getCalFit().n === 0 && shownAt(session, t6) === 6.0)
check('the old sensor keeps its calibration', shownAt(session, t5) === 5.0 && shownAt(session, t2) === 7.0)

session = await freshSession()
check(
  'cold reload after the sensor change',
  shownAt(session, t2) === 7.0 &&
    shownAt(session, t3) === 9.0 &&
    shownAt(session, t4) === 8.0 &&
    shownAt(session, t5) === 5.0 &&
    shownAt(session, t6) === 6.0
)

// v1 file ({ uid, points }) from before the update: one epoch from time 0.
files.set(
  'libreCal.json',
  JSON.stringify({ uid: 'B2B2B2B2B2B2B2B2', points: [{ s: 6.0, r: 6.5, at: clock - MIN }] })
)
session = await freshSession()
check('v1 calibration is migrated', session.getCalFit().n === 1)
check('v1 applies to the history stored before the update', shownAt(session, t6) === 6.5)
// v1 of another sensor: kept for that sensor's readings, not for the current one.
files.set('libreCal.json', JSON.stringify({ uid: 'OTHER', points: [{ s: 6.0, r: 9.0 }] }))
session = await freshSession()
check('v1 of another sensor: no calibration now', session.getCalFit().n === 0)
check('v1 of another sensor: readings before this sensor keep it', shownAt(session, t1) === 9.0)
check('v1 of another sensor: this sensor readings are uncalibrated', shownAt(session, t6) === 6.0)

// Phone restore onto a watch with no calibration: from now on, current sensor only.
files.delete('libreCal.json')
session = await freshSession()
const backup = JSON.stringify({
  v: 2,
  epochs: [{ from: 1, uid: 'B2B2B2B2B2B2B2B2', pts: [{ s: 6.0, r: 7.5, at: 1 }] }]
})
check('restore imports the current sensor calibration', session.importUserCalJson(backup) === 1)
check('restore does not touch earlier readings', shownAt(session, t6) === 6.0)
clock += 5 * MIN
const t7 = clock
session.backfillHistory([{ at: t7, rawMmol: 6.0 }])
check('restore applies to new readings', shownAt(session, t7) === 7.5)
check('restore is refused over an existing calibration', session.importUserCalJson(backup) === 1)

console.log(n + ' calibration timeline checks passed')
