import {
  sensorLife,
  sensorLifeMinutes,
  fmtLeft,
  lifeLevel,
  libreStartFromReading,
  DEXCOM_LIFE_MIN,
  LIBRE2_PLUS_LIFE_MIN,
  LIBRE2_LIFE_MIN,
  HOUR_MS,
  MIN_MS,
  DAY_MS
} from './sensor-life.js'
import { SENSOR_TYPE } from './sensor-config.js'

let failed = 0
let passed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log('ok ' + name)
  } else {
    failed++
    console.log('FAIL ' + name)
  }
}

const libre = { sensorType: SENSOR_TYPE.LIBRE2_EU, uidHex: 'AABBCCDDEEFF0011' }
const libre2 = { ...libre, maxLifeMinutes: LIBRE2_LIFE_MIN }
const dex = { sensorType: SENSOR_TYPE.DEXCOM_ONE_PLUS, code: '1234', serial: 'X' }
const now = Date.UTC(2026, 11, 16, 12, 0, 0)

check('Libre default is 15d 12h', sensorLifeMinutes(libre) === (15 * 24 + 12) * 60)
check('Libre 2 from phone is 14d', sensorLifeMinutes(libre2) === 14 * 24 * 60)
check('implausible max life ignored', sensorLifeMinutes({ ...libre, maxLifeMinutes: 60 }) === LIBRE2_PLUS_LIFE_MIN)
check('Dexcom is 10d 12h', sensorLifeMinutes(dex) === DEXCOM_LIFE_MIN && DEXCOM_LIFE_MIN === 15120)

check('format days', fmtLeft(12 * DAY_MS + 5 * HOUR_MS + 30 * MIN_MS) === '12d 5h')
check('format hours', fmtLeft(7 * HOUR_MS + 20 * MIN_MS) === '7h 20m')
check('format minutes', fmtLeft(45 * MIN_MS + 10000) === '45m')
check('format ended', fmtLeft(0) === 'Ended' && fmtLeft(-5) === 'Ended')

check('level ok above 48h', lifeLevel(48 * HOUR_MS + MIN_MS) === 'ok')
check('level warn at 48h', lifeLevel(48 * HOUR_MS) === 'warn')
check('level warn above 12h', lifeLevel(12 * HOUR_MS + MIN_MS) === 'warn')
check('level bad at 12h', lifeLevel(12 * HOUR_MS) === 'bad')
check('level bad ended', lifeLevel(0) === 'bad')

const start = now - 3 * DAY_MS
const rec = { id: libre.uidHex, startMs: start }
const l = sensorLife(now, libre, libre.uidHex, rec, null)
check('Libre 2+ left after 3 days', l.known && l.text === '12d 12h' && l.level === 'ok')
check('Libre pct', Math.abs(l.pct - Math.round((12.5 / 15.5) * 1000) / 10) < 0.11)
const l2 = sensorLife(now, libre2, libre.uidHex, rec, null)
check('Libre 2 left after 3 days', l2.text === '11d 0h')
check('other sensor record ignored', !sensorLife(now, libre, 'OTHER', rec, null).known)
check('no record hidden', sensorLife(now, libre, libre.uidHex, null, null).text === '--')
const ended = sensorLife(now, libre, libre.uidHex, { id: libre.uidHex, startMs: now - 16 * DAY_MS }, null)
check('Libre ended', ended.known && ended.text === 'Ended' && ended.pct === 0 && ended.level === 'bad')

const d = sensorLife(now, dex, 'x', null, { activationMs: now - 10 * DAY_MS })
check('Dexcom 12h left is bad', d.known && d.text === '12h 0m' && d.level === 'bad')
check('Dexcom unknown', !sensorLife(now, dex, 'x', null, { activationMs: 0 }).known)

check('start from wear minutes', libreStartFromReading(now, 60) === now - HOUR_MS)
check('no start without wear', libreStartFromReading(now, 0) === 0)

console.log(passed + ' checks passed' + (failed ? ', ' + failed + ' failed' : ''))
if (failed) process.exit(1)
