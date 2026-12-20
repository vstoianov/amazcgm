/**
 * sensorType values shared with AmazCGM for Android. A missing field is Libre
 * 2+ EU, which is what phone builds before 1.10 always sent.
 */
export const SENSOR_TYPE = {
  LIBRE2_EU: 257,
  DEXCOM_ONE_PLUS: 769,
  DEXCOM_G7: 770
}

export function sensorTypeOf(data) {
  if (!data || data.sensorType == null || data.sensorType === '') return SENSOR_TYPE.LIBRE2_EU
  const n = Number(String(data.sensorType).trim())
  return Number.isFinite(n) ? n : SENSOR_TYPE.LIBRE2_EU
}

/**
 * Types this build pairs. G7 shares the ONE+ exchange and the parser knows
 * it, but it is not offered until it has been tried on a live sensor.
 */
export function isSupportedType(type) {
  return type === SENSOR_TYPE.LIBRE2_EU || type === SENSOR_TYPE.DEXCOM_ONE_PLUS
}

export function isDexcomType(type) {
  return type === SENSOR_TYPE.DEXCOM_ONE_PLUS || type === SENSOR_TYPE.DEXCOM_G7
}

export function isDexcomSensor(sensor) {
  return isDexcomType(sensorTypeOf(sensor))
}

/**
 * Dexcom connection mode, from the companion app's `mode` field.
 *   coexist  the watch pairs on the sensor's smart-watch slot (03), next to
 *            the Dexcom app, which keeps the phone slot. The default.
 *   primary  the watch pairs on the phone slot (02) and takes the Dexcom
 *            app's place.
 */
export const DEXCOM_MODE = { COEXIST: 'coexist', PRIMARY: 'primary' }

export function dexcomMode(data) {
  const text = String((data && data.mode) || '').trim().toLowerCase()
  return text === DEXCOM_MODE.PRIMARY ? DEXCOM_MODE.PRIMARY : DEXCOM_MODE.COEXIST
}

/** Last byte of the 02 auth request. */
export function dexcomSlot(sensor) {
  return dexcomMode(sensor) === DEXCOM_MODE.PRIMARY ? 0x02 : 0x03
}

/** How often a fresh reading is expected. Libre streams every minute; ONE+/G7 every 5. */
export function readingIntervalMs(sensor) {
  return isDexcomSensor(sensor) ? 5 * 60 * 1000 : 60 * 1000
}

/**
 * A reading older than this is stale. Libre: 3 minutes. Dexcom: about 11
 * minutes, two missed 5-minute adverts plus a minute of slack.
 */
export function staleAfterMs(sensor) {
  return isDexcomSensor(sensor) ? 11 * 60 * 1000 : 3 * 60 * 1000
}

export function sensorLabel(sensor) {
  const type = sensorTypeOf(sensor)
  if (type === SENSOR_TYPE.DEXCOM_ONE_PLUS) return 'Dexcom ONE+'
  if (type === SENSOR_TYPE.DEXCOM_G7) return 'Dexcom G7'
  if (type === SENSOR_TYPE.LIBRE2_EU) return 'Libre 2+'
  return 'Sensor'
}

/** Stable id for calibration points. Libre uses the uid; Dexcom uses type, code and serial. */
export function sensorIdentity(sensor) {
  if (!sensor) return ''
  if (isDexcomSensor(sensor)) {
    return sensorTypeOf(sensor) + '|' + String(sensor.code || '') + '|' + String(sensor.serial || '')
  }
  return String(sensor.uidHex || '')
}

/**
 * Fallback used only until a scan JSON is saved on the watch. The identity
 * fields are well-formed placeholders that match no real sensor.
 */
export const DEFAULT_SENSOR = {
  sensorType: SENSOR_TYPE.LIBRE2_EU,
  serial: '0000000000',
  bleAddress: '00:00:00:00:00:00',
  uidHex: '0000000000000000',
  patchInfoHex: '7F0E31017C0C',
  unlockCode: 42,
  firstUnlockCount: 1,
  service: 'FDE3',
  writeChar: 'F001',
  notifyChar: 'F002'
}

function parsePositiveInt(value, fallback) {
  const n = Number(String(value == null ? '' : value).trim())
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function parseCalibration(data) {
  const c = data && data.calibration
  if (!c || typeof c !== 'object') return null
  const i1 = Number(c.i1)
  const i2 = Number(c.i2)
  const i3 = Number(c.i3)
  const i4 = Number(c.i4)
  const i5 = Number(c.i5)
  const i6 = Number(c.i6)
  if (![i1, i2, i3, i4, i5, i6].every((n) => Number.isFinite(n))) return null
  if (i2 < 1 || i2 > 1023) return null
  if (i4 === i3) return null
  return { i1: i1, i2: i2, i3: i3, i4: i4, i5: i5, i6: i6 }
}

/** Accept a JSON string or the object Zepp settingsStorage sometimes hands over. */
export function asScanText(value) {
  if (value == null || value === '') return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch (e) {
      return ''
    }
  }
  return String(value).trim()
}

function parseDexcom(data, sensorType) {
  const code = String(data.code == null ? '' : data.code).trim()
  if (!/^[0-9]{4}$/.test(code)) throw new Error('code must be 4 digits')
  return {
    sensorType: sensorType,
    code: code,
    serial: String(data.serial || ''),
    mode: dexcomMode(data),
    bleAddress: '',
    uidHex: '',
    patchInfoHex: '',
    unlockCode: 0,
    firstUnlockCount: 1,
    streamingEnabled: false,
    service: '',
    writeChar: '',
    notifyChar: '',
    calibration: null
  }
}

export function parseScanJson(text) {
  const raw = asScanText(text)
  if (!raw) throw new Error('Empty scan JSON')
  const data = JSON.parse(raw)
  const sensorType = sensorTypeOf(data)
  if (!isSupportedType(sensorType)) throw new Error('sensor not supported')
  if (isDexcomType(sensorType)) return parseDexcom(data, sensorType)
  const uidHex = String(data.uid || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase()
  const patchInfoHex = String(data.patchInfo || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase()
  const bleAddress = String(data.bleAddress || '').toLowerCase()
  if (uidHex.length !== 16) throw new Error('uid must be 8 bytes hex')
  if (patchInfoHex.length !== 12) throw new Error('patchInfo must be 6 bytes hex')
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(bleAddress)) {
    throw new Error('bleAddress must look like AA:BB:CC:DD:EE:FF')
  }
  return {
    serial: String(data.serial || ''),
    bleAddress,
    uidHex,
    patchInfoHex,
    unlockCode: parsePositiveInt(data.unlockCode != null ? data.unlockCode : data.enableTime, 42),
    firstUnlockCount: parsePositiveInt(data.nextUnlockCount, 1),
    streamingEnabled: data.streamingEnabled === true || data.streamingEnabled === 1 ||
      data.streamingEnabled === '1' || data.streamingEnabled === 'true',
    service: String(data.bleService || 'FDE3'),
    writeChar: String(data.bleWriteCharacteristic || 'F001'),
    notifyChar: String(data.bleNotifyCharacteristic || 'F002'),
    calibration: parseCalibration(data),
    // Minutes from activation until the sensor stops (grace included), read
    // from the sensor by AmazCGM for Android. 0 = unknown (Libre 2+ assumed).
    maxLifeMinutes: parsePositiveInt(data.maxLifeMinutes, 0),
    sensorType: SENSOR_TYPE.LIBRE2_EU
  }
}

/**
 * Libre: uid + patch + code. Count is omitted so a later Sync does not rewind
 * the unlock count. Dexcom: type + code + serial + mode.
 */
export function scanFingerprint(sensor) {
  if (!sensor) return ''
  if (isDexcomSensor(sensor)) {
    const code = String(sensor.code || '')
    if (!/^[0-9]{4}$/.test(code)) return ''
    return sensorTypeOf(sensor) + '|' + code + '|' + String(sensor.serial || '') + '|' + dexcomMode(sensor)
  }
  const uid = String(sensor.uidHex || sensor.uid || '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toUpperCase()
  const patch = String(sensor.patchInfoHex || sensor.patchInfo || '')
    .replace(/[^0-9a-fA-F]/g, '')
    .toUpperCase()
  const code = parsePositiveInt(
    sensor.unlockCode != null ? sensor.unlockCode : sensor.enableTime,
    0
  )
  if (!uid || !patch || !code) return ''
  return uid + '|' + patch + '|' + code
}

export function scanFingerprintFromText(text) {
  try {
    return scanFingerprint(parseScanJson(text))
  } catch (e) {
    return ''
  }
}

/** Libre identity fields, or a Dexcom pairing-code payload the watch understands. */
export function looksLikeScan(text) {
  try {
    const raw = asScanText(text)
    if (!raw) return false
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object') return false
    const type = sensorTypeOf(data)
    if (!isSupportedType(type)) return false
    if (isDexcomType(type)) return /^[0-9]{4}$/.test(String(data.code == null ? '' : data.code).trim())
    if (type !== SENSOR_TYPE.LIBRE2_EU) return false
    return !!(data.uid && data.patchInfo && data.bleAddress)
  } catch (e) {
    return false
  }
}
