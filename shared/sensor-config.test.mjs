import {
  SENSOR_TYPE,
  dexcomMode,
  dexcomSlot,
  isDexcomSensor,
  looksLikeScan,
  parseScanJson,
  readingIntervalMs,
  scanFingerprint,
  sensorTypeOf,
  staleAfterMs
} from './sensor-config.js'

function check(name, cond) {
  if (!cond) throw new Error(name)
  console.log('ok', name)
}

const libre = {
  schema: '2',
  serial: '3MH001A2B3C4',
  uid: '2FE7B10000A407E0',
  patchInfo: '9D083001712B',
  bleAddress: 'AA:BB:CC:DD:EE:FF',
  unlockCode: '42',
  nextUnlockCount: '3'
}

const withType = parseScanJson(JSON.stringify({ ...libre, sensorType: '257' }))
const withoutType = parseScanJson(JSON.stringify(libre))
check('missing type is Libre', withoutType.sensorType === SENSOR_TYPE.LIBRE2_EU)
check('explicit 257 is Libre', withType.sensorType === SENSOR_TYPE.LIBRE2_EU)
for (const key of ['serial', 'bleAddress', 'uidHex', 'patchInfoHex', 'unlockCode', 'firstUnlockCount']) {
  check('libre ' + key, withType[key] === withoutType[key])
}
check('libre fingerprint ignores type field', scanFingerprint(withType) === scanFingerprint(withoutType))
check('libre looks like scan', looksLikeScan(JSON.stringify(libre)))
check('libre interval 60s', readingIntervalMs(withoutType) === 60000)
check('libre stale 3 min', staleAfterMs(withoutType) === 3 * 60 * 1000)

const one = parseScanJson(JSON.stringify({ schema: '2', sensorType: '769', code: '1234', serial: 'DX1' }))
check('one+ type', one.sensorType === 769 && one.code === '1234' && one.serial === 'DX1')
check('one+ fingerprint', scanFingerprint(one) === '769|1234|DX1|coexist')
check('mode defaults to coexist on slot 03', one.mode === 'coexist' && dexcomSlot(one) === 3)
const primary = parseScanJson(JSON.stringify({ sensorType: '769', code: '1234', mode: 'PRIMARY' }))
check('primary mode uses slot 02', primary.mode === 'primary' && dexcomSlot(primary) === 2)
check('unknown mode is coexist', dexcomMode({ mode: 'other' }) === 'coexist')
check('mode change is a new setup', scanFingerprint(primary) !== scanFingerprint({ ...primary, mode: 'coexist' }))
check('one+ looks like scan', looksLikeScan('{"sensorType":"769","code":"1234"}'))
check('one+ interval 5 min', readingIntervalMs(one) === 300000)
check('one+ stale 11 min', staleAfterMs(one) === 11 * 60 * 1000)
check('one+ is dexcom', isDexcomSensor(one))
let g7Threw = false
try {
  parseScanJson('{"sensorType":"770","code":"0042"}')
} catch (e) {
  g7Threw = /not supported/.test(e.message)
}
check('g7 not offered yet', g7Threw && !looksLikeScan('{"sensorType":"770","code":"0042"}'))
check('g7 still a Dexcom type', isDexcomSensor({ sensorType: SENSOR_TYPE.DEXCOM_G7 }))

let threw = false
try {
  parseScanJson('{"sensorType":"769","code":"12"}')
} catch (e) {
  threw = /4 digits/.test(e.message)
}
check('short code rejected', threw)

threw = false
try {
  parseScanJson('{"sensorType":"513","code":"ABCD"}')
} catch (e) {
  threw = /not supported/.test(e.message)
}
check('unknown type rejected', threw)
check('sibionics is not a scan', !looksLikeScan('{"sensorType":"513","code":"ABCD"}'))
check('empty is not a scan', !looksLikeScan(''))
check('sensorTypeOf missing', sensorTypeOf({}) === 257)
console.log('sensor-config checks passed')
