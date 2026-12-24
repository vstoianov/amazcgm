import {
  SENSOR_TYPE,
  dexcomFormJson,
  dexcomFormOf,
  mirrorDecision,
  scanFingerprintFromText,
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
import { APP_VERSION, APP_CODE } from './version.js'
import { readFileSync } from 'fs'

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

// Zepp settings form
const form = dexcomFormJson({ code: ' 1234 ', serial: ' ab12cd ', mode: 'Primary' }, 1700000000000)
check('form ok', !form.error && typeof form.json === 'string')
check('form is a scan', looksLikeScan(form.json))
const fp = parseScanJson(form.json)
check('form code', fp.code === '1234')
check('form serial upper', fp.serial === 'AB12CD')
check('form mode primary', fp.mode === 'primary')
check('form type', fp.sensorType === SENSOR_TYPE.DEXCOM_ONE_PLUS)
check('form savedAt', JSON.parse(form.json).savedAt === 1700000000000 && JSON.parse(form.json).source === 'zepp')
check('form bad code letters', !!dexcomFormJson({ code: '12a4' }).error)
check('form short code', !!dexcomFormJson({ code: '123' }).error)
check('form empty code', !!dexcomFormJson({}).error && !!dexcomFormJson(null).error)
check('form unknown mode coexist', JSON.parse(dexcomFormJson({ code: '0001', mode: 'x' }).json).mode === 'coexist')
check('form empty serial', JSON.parse(dexcomFormJson({ code: '0001' }).json).serial === '')
const back = dexcomFormOf(form.json)
check('form round trip', back && back.code === '1234' && back.serial === 'AB12CD' && back.mode === 'primary' && back.source === 'zepp' && back.savedAt === 1700000000000)
check('form of libre null', dexcomFormOf(JSON.stringify(libre)) === null)
check('form of junk null', dexcomFormOf('nope') === null && dexcomFormOf('') === null)
check('form of android scan', dexcomFormOf('{"sensorType":769,"code":"4321"}').source === '')
const dexA = '{"sensorType":769,"code":"1234"}'
const dexB = '{"sensorType":769,"code":"5678"}'
const fpA = scanFingerprintFromText(dexA)
const fpB = scanFingerprintFromText(dexB)
const fpL = scanFingerprintFromText(JSON.stringify(libre))
check('mirror fps set', !!fpA && !!fpB && !!fpL)
check('mirror empty phone', mirrorDecision('', fpL, '') === 'mirror')
check('mirror same sensor', mirrorDecision(dexA, fpA, '') === 'mirror')
check('mirror phone was last mirror', mirrorDecision(dexA, fpL, fpA) === 'mirror')
check('mirror user edited', mirrorDecision(dexB, fpL, fpA) === 'phoneNewer')
check('mirror first report untimed paste', mirrorDecision(dexB, fpL, '') === 'mirror')
const formOld = dexcomFormJson({ code: '5678' }, 1000).json
const formNew = dexcomFormJson({ code: '5678' }, 3000).json
check('mirror old form loses', mirrorDecision(formOld, fpL, '', 2000) === 'mirror')
check('mirror new form wins', mirrorDecision(formNew, fpL, '', 2000) === 'phoneNewer')
check('mirror old form loses after mirror', mirrorDecision(formOld, fpL, fpA, 2000) === 'mirror')
check('mirror no watch fp', mirrorDecision(dexB, '', fpA) === 'mirror')
const appJson = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8'))
check('version.js matches app.json name', APP_VERSION === appJson.app.version.name)
check('version.js matches app.json code', APP_CODE === appJson.app.version.code)
console.log('sensor-config checks passed')
