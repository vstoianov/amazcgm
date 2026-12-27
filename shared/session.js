import { LocalStorage } from '@zos/storage'
import { writeFileSync, readFileSync } from '@zos/fs'
import {
  DEFAULT_SENSOR,
  parseScanJson,
  asScanText,
  isDexcomSensor,
  sensorLabel,
  sensorIdentity,
  dexcomPauseIn,
  autoPairAllowed
} from './sensor-config'
import { addKnot, applyCalAt, normalizeKnots } from './cal-fit'
import {
  appendRawPoints,
  loadRawRange,
  pruneExpiredSegments,
  hourIndexForMs,
  importLegacyHistory,
  readLegacyBinPoints,
  historyFileInfo,
  LEGACY_BIN_FILE,
  HISTORY_MS,
  HISTORY_INITIAL_MS,
  HISTORY_MAX
} from './history-log'
import { trace } from './trace'
import {
  HYPO_MMOL,
  HYPER_MMOL,
  ALARM_DURATION_MAX_S,
  clampAlarmDuration,
  stepAlarmDurationSec,
  getAlarms,
  setAlarms,
  getChartWindow,
  setChartWindow,
  getGlucoseUnit,
  setGlucoseUnit
} from './settings'
import { emptyAlarmState, isAlarmZone } from './alarm-repeat'

export {
  HYPO_MMOL,
  HYPER_MMOL,
  ALARM_DURATION_MAX_S,
  clampAlarmDuration,
  stepAlarmDurationSec,
  getAlarms,
  setAlarms,
  getChartWindow,
  setChartWindow,
  getGlucoseUnit,
  setGlucoseUnit
}

const store = new LocalStorage()
const COUNT_FILE = 'libreUnlockCount.txt'
const SCAN_FILE = 'libreScan.json'
const DEXCOM_FILE = 'dexcomState.json'
const DEXCOM_FILE_COPY = 'dexcomState.bak'
// The watch's Bluetooth bond with the sensor (see getWatchBond).
const DEXCOM_BOND_FILE = 'dexcomBond.json'
const LIVE_FILE = 'libreLive.json'
const SVC_FILE = 'libreSvc.json'
const SVC_SIGNAL_FILE = 'svcSignal.txt'
const ALARM_STATE_FILE = 'alarmState.json'
const SVC_ALARM_FILE = 'svcAlarm.json'
const DEX_RELAUNCH_FILE = 'dexRelaunch.json'
const HISTORY_FILE = 'libreHistory.json'
const CAL_FILE = 'libreCal.json'
const COUNT_KEY = 'libreUnlockCount'
const LAST_KEY = 'libreLastReading'
const HISTORY_KEY = 'libreHistory'
const SENSOR_KEY = 'libreSensor'
const SCAN_KEY = 'libreScanJson'
const WANTED_KEY = 'libreSessionWanted'
const RELAUNCH_ID_KEY = 'libreRelaunchId'
const RELAUNCH_ALARM_KEY = 'libreRelaunchAlarm'
const RELAUNCH_IDS_KEY = 'libreRelaunchIds'
const RELAUNCH_ALARMS_KEY = 'libreRelaunchAlarms'
const RELAUNCH_LIST_MAX = 24
const UI_ALIVE_KEY = 'libreUiAliveAt'
const FORCE_RESUME_KEY = 'libreForceResume'
const LIVE_MAC_KEY = 'libreLiveMac'
const CAL_KEY = 'libreCal'
const BLE_CONNECT_ID_KEY = 'libreBleConnectId'
const BLE_STUCK_RUNS_KEY = 'libreBleStuckRuns'
const BLE_PIDS_KEY = 'libreBlePids'
const NOTICE_KEY = 'libreNoticeOk'
const USER_STOPPED_KEY = 'libreUserStopped'
const BLE_PIDS_MAX = 8
const SENSOR_START_KEY = 'libreSensorStart'

export function getHypoMmol() {
  return getAlarms().low.mmol
}

export function getHyperMmol() {
  return getAlarms().high.mmol
}

function bufToStr(buf) {
  if (buf == null) return ''
  if (typeof buf === 'string') return buf
  try {
    const u8 =
      buf instanceof ArrayBuffer
        ? new Uint8Array(buf)
        : ArrayBuffer.isView(buf)
          ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
          : new Uint8Array(buf)
    let s = ''
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i])
    return s
  } catch (e) {
    return ''
  }
}

function readTextFile(path) {
  try {
    const buf = readFileSync({ path: path, options: { encoding: 'utf8' } })
    const text = bufToStr(buf).replace(/^\uFEFF/, '').trim()
    return text || ''
  } catch (e) {
    try {
      const buf = readFileSync({ path: path })
      return bufToStr(buf).replace(/^\uFEFF/, '').trim()
    } catch (e2) {
      return ''
    }
  }
}

function writeTextFile(path, text) {
  try {
    writeFileSync({
      path: path,
      data: String(text),
      options: { encoding: 'utf8' }
    })
  } catch (e) {
    try {
      const s = String(text)
      const out = new Uint8Array(s.length)
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff
      writeFileSync({ path: path, data: out.buffer })
    } catch (e2) {}
  }
}

function readFileCount() {
  const n = Number(readTextFile(COUNT_FILE))
  return Number.isFinite(n) && n >= 1 ? n : 0
}

function writeFileCount(count) {
  writeTextFile(COUNT_FILE, String(count))
}

function writeFileScan(raw) {
  if (raw && String(raw).trim()) writeTextFile(SCAN_FILE, String(raw).trim())
}

let filesRestored = false

function restoreFromFiles() {
  if (filesRestored) return
  filesRestored = true
  if (store.getItem(SCAN_KEY)) return
  const raw = readTextFile(SCAN_FILE)
  if (!raw) return
  try {
    const incoming = parseScanJson(raw)
    store.setItem(SENSOR_KEY, JSON.stringify({ ...DEFAULT_SENSOR, ...incoming }))
    store.setItem(SCAN_KEY, raw)
  } catch (e) {}
}

export function getSensor() {
  restoreFromFiles()
  const saved = store.getItem(SENSOR_KEY)
  if (!saved) return { ...DEFAULT_SENSOR }
  try {
    return { ...DEFAULT_SENSOR, ...JSON.parse(saved) }
  } catch (e) {
    return { ...DEFAULT_SENSOR }
  }
}

export function saveSensor(sensor) {
  store.setItem(SENSOR_KEY, JSON.stringify(sensor))
}

/** True once a scan has been applied, so the phone need not be asked again. */
export function hasStoredScan() {
  restoreFromFiles()
  const raw = store.getItem(SCAN_KEY)
  return !!(raw && String(raw).trim())
}

export function getStoredScanText() {
  restoreFromFiles()
  const raw = store.getItem(SCAN_KEY)
  return raw ? String(raw).trim() : ''
}

function withAppliedAt(sensor) {
  return { ...sensor, appliedAt: Date.now() }
}

function sameSensor(prev, incoming) {
  if (!prev || !incoming) return false
  const prevDex = isDexcomSensor(prev)
  const nextDex = isDexcomSensor(incoming)
  if (prevDex || nextDex) {
    if (prevDex !== nextDex) return false
    // As the Dexcom client: trimmed, any case, and an empty serial on either
    // side is unknown, not different. A strict match retired the current
    // sensor's address when a second Sync added its serial.
    const pa = String(prev.serial || '').trim().toUpperCase()
    const pb = String(incoming.serial || '').trim().toUpperCase()
    return (
      String(prev.code || '').trim() === String(incoming.code || '').trim() &&
      (!pa || !pb || pa === pb) &&
      Number(prev.sensorType) === Number(incoming.sensorType)
    )
  }
  return !!(prev.uidHex && incoming.uidHex === prev.uidHex)
}

/**
 * A read-only rescan of the same uid keeps the stored lock count.
 * A scan that enabled streaming (command A1 1E, or a new streaming code)
 * starts the unlock count at 1.
 */
function keepCalibration(prev, incoming) {
  if (incoming && incoming.calibration) return incoming.calibration
  if (sameSensor(prev, incoming) && prev && prev.calibration) return prev.calibration
  return null
}

export function calibrationKey(cal) {
  if (!cal) return ''
  return [cal.i1, cal.i2, cal.i3, cal.i4, cal.i5, cal.i6].join('|')
}

/** Merge factory calibration onto the stored sensor without resetting count/MAC. */
export function updateCalibration(cal) {
  if (!cal) return false
  const prev = getSensor()
  if (calibrationKey(cal) === calibrationKey(prev.calibration)) return false
  saveSensor({ ...prev, calibration: cal })
  return true
}

/** At most this many calibration epochs are kept (see pruneEpochs). */
const CAL_EPOCHS_MAX = 64

function emptyUserCal() {
  return { v: 2, epochs: [] }
}

function parseEpoch(e) {
  const from = Number(e && e.from)
  return {
    from: Number.isFinite(from) && from > 0 ? from : 0,
    uid: String((e && e.uid) || ''),
    pts: normalizeKnots(e && e.pts)
  }
}

/**
 * v2: { v: 2, epochs: [{ from, uid, pts }] }, see epochAt in cal-fit.
 * v1 ({ uid, points }) becomes one epoch from time 0, so the history already
 * stored keeps about the values it showed before the update.
 */
function parseUserCal(raw) {
  if (!raw) return emptyUserCal()
  try {
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (o && Array.isArray(o.epochs)) {
      const epochs = o.epochs.map(parseEpoch)
      epochs.sort((a, b) => a.from - b.from)
      return { v: 2, epochs: epochs }
    }
    const uid = String((o && o.uid) || '')
    const pts = normalizeKnots(o && o.points)
    if (!uid && !pts.length) return emptyUserCal()
    return { v: 2, epochs: [{ from: 0, uid: uid, pts: pts }] }
  } catch (e) {
    return emptyUserCal()
  }
}

let userCalCache = null

function readUserCal() {
  if (userCalCache) return userCalCache
  const fromFile = readTextFile(CAL_FILE)
  if (fromFile) {
    userCalCache = parseUserCal(fromFile)
    return userCalCache
  }
  const migrated = parseUserCal(store.getItem(CAL_KEY))
  if (migrated.epochs.length) writeTextFile(CAL_FILE, JSON.stringify(migrated))
  userCalCache = migrated
  return migrated
}

function writeUserCal(data) {
  userCalCache = data || emptyUserCal()
  writeTextFile(CAL_FILE, JSON.stringify(userCalCache))
}

/** Drop epochs no stored reading can use; keep the one in force at the window start. */
function pruneEpochs(epochs, now) {
  const cutoff = now - HISTORY_MS
  let first = 0
  while (first + 1 < epochs.length && epochs[first + 1].from <= cutoff) first++
  const out = epochs.slice(first)
  return out.length > CAL_EPOCHS_MAX ? out.slice(out.length - CAL_EPOCHS_MAX) : out
}

/**
 * Start a new epoch at `from` (never before the last one) and save it.
 * History keeps times in whole seconds, rounded: a reading taken just before
 * `from` can come back up to 0.5 s later. The epoch starts after that.
 */
function appendEpoch(uid, pts, from) {
  const epochs = readUserCal().epochs.slice()
  const last = epochs.length ? epochs[epochs.length - 1] : null
  const start = Math.round(from / 1000) * 1000 + 1
  epochs.push({ from: last && last.from > start ? last.from : start, uid: uid, pts: pts })
  writeUserCal({ v: 2, epochs: pruneEpochs(epochs, Date.now()) })
}

/**
 * A previous sensor's calibration does not carry over: the first time the
 * current sensor is seen, an empty epoch starts at its apply time. The old
 * sensor's readings keep their calibration.
 */
function calEpochs() {
  const epochs = readUserCal().epochs
  if (!epochs.length) return epochs
  const sensor = getSensor()
  const uid = sensorIdentity(sensor)
  if (epochs[epochs.length - 1].uid === uid) return epochs
  const now = Date.now()
  const applied = Number(sensor.appliedAt)
  appendEpoch(uid, [], Number.isFinite(applied) && applied > 0 && applied <= now ? applied : now)
  return readUserCal().epochs
}

/** Knots for new readings of the current sensor: the latest epoch. */
export function getCalPoints() {
  const epochs = calEpochs()
  return epochs.length ? epochs[epochs.length - 1].pts : []
}

/**
 * Add a fingerstick. It applies to readings from now on; readings already
 * taken keep the calibration they were shown with.
 */
export function addCalPoint(sensorMmol, refMmol) {
  const s = Number(sensorMmol)
  const r = Number(refMmol)
  if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(r) || r <= 0) return getCalFit()
  const now = Date.now()
  const pts = addKnot(getCalPoints(), s, r, now)
  appendEpoch(sensorIdentity(getSensor()), pts, now)
  return getCalFit()
}

/** No calibration from now on. Earlier readings are not changed. */
export function clearCalPoints() {
  calEpochs()
  appendEpoch(sensorIdentity(getSensor()), [], Date.now())
  return getCalFit()
}

/** { pts, n }: the knots in force now and how many. */
export function getCalFit() {
  const pts = getCalPoints()
  return { pts: pts, n: pts.length }
}

export function exportUserCalJson() {
  return JSON.stringify(readUserCal())
}

/**
 * Phone backup restore, onto a watch with no calibration at all. Like a new
 * point, the restored calibration applies from now on, and only when it
 * belongs to the current sensor.
 */
export function importUserCalJson(json) {
  const incoming = parseUserCal(json).epochs
  if (!incoming.length || readUserCal().epochs.length) return getCalPoints().length
  const last = incoming[incoming.length - 1]
  const uid = sensorIdentity(getSensor())
  if (last.uid !== uid || !last.pts.length) return 0
  appendEpoch(uid, last.pts, Date.now())
  return getCalPoints().length
}

function applyDexcomScan(incoming, raw) {
  const prev = getSensor()
  const same = sameSensor(prev, incoming)
  saveSensor({ ...incoming, calibration: null })
  store.setItem(SCAN_KEY, raw)
  writeFileScan(raw)
  if (!same) {
    // A new sensor: the watch's bond record (which belongs to the old sensor)
    // no longer applies. The old address is retired only on a new code: with
    // the same code it is the same sensor with a corrected serial, and
    // retiring it locked the watch out of the sensor it was meant to pair.
    // An address that had accepted the old code can't be the new sensor's: it
    // is never probed either (provenOld).
    const code = String(incoming.code || '').trim()
    const oldCode = String((prev && prev.code) || '').trim()
    if (!prev || oldCode !== code) {
      let st = {}
      try {
        st = getDexcomState()
      } catch (e) {}
      const bond = getWatchBond()
      const sameCode = bond && (!String(bond.code || '') || String(bond.code).trim() === oldCode)
      retireMac(st.mac, st.macOk ? oldCode : '')
      if (bond) retireMac(bond.mac, sameCode ? oldCode : String(bond.code).trim())
      // Back to an earlier code: that sensor is the current one again.
      readBondFile()
        .provenOld.filter((x) => x.code === code)
        .forEach((x) => unretireMac(x.mac))
    }
    clearWatchBond()
    clearDexcomState()
    // A Libre phase is a 60 s slot, a Dexcom one a 5 min slot.
    saveAdvertPhase(-1)
  }
  return getSensor()
}

function applyParsedScan(incoming, raw) {
  if (isDexcomSensor(incoming)) return applyDexcomScan(incoming, raw)
  const prev = getSensor()
  if (isDexcomSensor(prev)) saveAdvertPhase(-1)
  const calibration = keepCalibration(prev, incoming)
  const freshEnable =
    !!incoming.streamingEnabled ||
    (sameSensor(prev, incoming) && incoming.unlockCode !== prev.unlockCode)
  if (sameSensor(prev, incoming) && !freshEnable) {
    const kept = getUnlockCount()
    saveSensor({
      ...prev,
      ...incoming,
      calibration
    })
    store.setItem(SCAN_KEY, raw)
    writeFileScan(raw)
    if (kept >= 1) setUnlockCount(kept)
    return getSensor()
  }
  saveSensor({ ...incoming, calibration })
  store.setItem(SCAN_KEY, raw)
  writeFileScan(raw)
  setUnlockCount(incoming.firstUnlockCount)
  clearLiveMac()
  clearBleHandles()
  return getSensor()
}

export function applyScanJson(text) {
  const raw = asScanText(text)
  return applyParsedScan(withAppliedAt(parseScanJson(raw)), raw)
}

/**
 * Companion paste: unlock code and next count are whatever the JSON says,
 * even if this is the same sensor the watch already knows.
 */
export function applyCompanionScanJson(text) {
  const raw = asScanText(text)
  if (!raw) return getSensor()
  const incoming = withAppliedAt(parseScanJson(raw))
  if (isDexcomSensor(incoming)) return applyDexcomScan(incoming, raw)
  const prev = getSensor()
  if (isDexcomSensor(prev)) saveAdvertPhase(-1)
  const sameCode = sameSensor(prev, incoming) && incoming.unlockCode === prev.unlockCode
  const freshEnable = !!incoming.streamingEnabled || !sameCode
  // Phone JSON is the source of truth. Do not keep an older code/patch
  // from the previous apply of the same uid. Keep last FRAM calibration
  // when this paste omitted it (failed FRAM read).
  saveSensor({ ...incoming, calibration: keepCalibration(prev, incoming) })
  store.setItem(SCAN_KEY, raw)
  writeFileScan(raw)
  if (freshEnable) {
    setUnlockCount(incoming.firstUnlockCount)
    clearLiveMac()
    clearBleHandles()
  } else {
    setUnlockCount(Math.max(getUnlockCount(), incoming.firstUnlockCount || 1))
  }
  return getSensor()
}

/** Apply a scan. Identical JSON of the same uid is a no-op. */
export function applyScanJsonIfNew(text) {
  const raw = asScanText(text)
  if (!raw) return getSensor()
  const incoming = withAppliedAt(parseScanJson(raw))
  const prev = getSensor()
  const storedScan = store.getItem(SCAN_KEY)
  if (storedScan && String(storedScan).trim() === raw && sameSensor(prev, incoming)) {
    return prev
  }
  return applyParsedScan(incoming, raw)
}

function appliedAge(ts) {
  if (!ts) return ''
  const sec = Math.floor((Date.now() - Number(ts)) / 1000)
  if (sec < 15) return 'just now'
  if (sec < 60) return sec + 's ago'
  if (sec < 3600) return Math.floor(sec / 60) + 'm ago'
  return Math.floor(sec / 3600) + 'h ago'
}

/** What the watch actually stored after a paste/sync. */
export function scanReceipt(sensor) {
  const s = sensor || getSensor()
  const age = appliedAge(s.appliedAt)
  if (isDexcomSensor(s)) {
    return (
      sensorLabel(s) +
      '\ncode ' +
      s.code +
      (s.serial ? '\n' + s.serial : '') +
      (age ? '\ngot ' + age : '')
    )
  }
  return (
    s.serial +
    '\ncode ' +
    s.unlockCode +
    '\npatch ' +
    s.patchInfoHex +
    '\n' +
    String(s.bleAddress || '').toUpperCase() +
    '\ncount ' +
    getUnlockCount() +
    (age ? '\ngot ' + age : '')
  )
}

export function getUnlockCount() {
  restoreFromFiles()
  const stored = Number(store.getItem(COUNT_KEY))
  const fromStore = Number.isFinite(stored) && stored >= 1 ? stored : 0
  const fromFile = readFileCount()
  const n = Math.max(fromStore, fromFile)
  if (n >= 1) {
    if (fromStore !== n) store.setItem(COUNT_KEY, String(n))
    if (fromFile !== n) writeFileCount(n)
    return n
  }
  return getSensor().firstUnlockCount || 1
}

export function setUnlockCount(count) {
  const n = Number(count)
  if (!Number.isFinite(n) || n < 1) return
  store.setItem(COUNT_KEY, String(n))
  writeFileCount(n)
}

export function bumpUnlockCount() {
  const next = getUnlockCount() + 1
  setUnlockCount(next)
  return next
}

export function resetUnlockCount() {
  setUnlockCount(getSensor().firstUnlockCount)
}

/** Longest advert phase kept: one Dexcom period. Libre phases are < 60 s. */
const ADVERT_PHASE_MAX = 5 * 60 * 1000

function emptyLive() {
  return {
    wanted: false,
    at: 0,
    mmol: 0,
    rawMmol: 0,
    hasError: false,
    uiAliveAt: 0,
    appClosedAt: 0,
    pageClosedAt: 0,
    unlockRejectedAt: 0,
    bleStuckAt: 0,
    popupAt: 0,
    advertPhase: -1,
    stopped: false
  }
}

function parseLive(raw) {
  if (!raw) return emptyLive()
  try {
    const o = JSON.parse(raw)
    const at = Number(o && o.at)
    const mmol = Number(o && o.mmol)
    const rawMmol = Number(o && o.rawMmol)
    const ui = Number(o && o.uiAliveAt)
    const closed = Number(o && o.appClosedAt)
    const pageClosed = Number(o && o.pageClosedAt)
    const rejected = Number(o && o.unlockRejectedAt)
    const stuck = Number(o && o.bleStuckAt)
    const popup = Number(o && o.popupAt)
    const phase = Number(o && o.advertPhase)
    return {
      parsed: !!(o && typeof o === 'object'),
      wanted: !!(o && o.wanted),
      stopped: !!(o && o.stopped),
      at: Number.isFinite(at) && at > 0 ? at : 0,
      mmol: Number.isFinite(mmol) && mmol > 0 ? mmol : 0,
      rawMmol: Number.isFinite(rawMmol) && rawMmol > 0 ? rawMmol : 0,
      hasError: !!(o && o.hasError),
      uiAliveAt: Number.isFinite(ui) && ui > 0 ? ui : 0,
      appClosedAt: Number.isFinite(closed) && closed > 0 ? closed : 0,
      pageClosedAt: Number.isFinite(pageClosed) && pageClosed > 0 ? pageClosed : 0,
      unlockRejectedAt: Number.isFinite(rejected) && rejected > 0 ? rejected : 0,
      bleStuckAt: Number.isFinite(stuck) && stuck > 0 ? stuck : 0,
      // A Dexcom "pair?" popup after a link drop froze the page (21 Dec).
      popupAt: Number.isFinite(popup) && popup > 0 ? popup : 0,
      // Up to a Dexcom period (5 min). The old 60 s Libre limit dropped every
      // ONE+ phase from 60 s on, so the watch scanned ~290 s of every 300 s.
      // Libre stores and accepts only phases below 60 s (sensor-client.js).
      advertPhase: Number.isFinite(phase) && phase >= 0 && phase < ADVERT_PHASE_MAX ? Math.round(phase) : -1
    }
  } catch (e) {
    return emptyLive()
  }
}

function readLiveFile() {
  return parseLive(readTextFile(LIVE_FILE))
}

let liveState = null

function ensureLiveState() {
  // Every page load gets its own copy of this module, and the sensor client
  // held in globalData keeps the copy from the launch that created it. A
  // long-lived cache here would let one copy overwrite the file with the
  // other copy's stale timestamps, so re-read before every write and keep
  // the cache only as a fallback for a blank or unparseable read.
  const fromFile = readLiveFile()
  if (fromFile.parsed) {
    liveState = fromFile
    return liveState
  }
  if (liveState) return liveState
  liveState = fromFile
  if (!liveState.wanted && !liveState.at && !liveState.uiAliveAt) {
    liveState.wanted = store.getItem(WANTED_KEY) === '1'
    const raw = store.getItem(LAST_KEY)
    if (raw) {
      try {
        const last = JSON.parse(raw)
        if (last) {
          const at = Number(last.at)
          const mmol = Number(last.mmol)
          const rawMmol = Number(last.rawMmol)
          liveState.at = Number.isFinite(at) && at > 0 ? at : 0
          liveState.mmol = Number.isFinite(mmol) && mmol > 0 ? mmol : 0
          liveState.rawMmol = Number.isFinite(rawMmol) && rawMmol > 0 ? rawMmol : 0
          liveState.hasError = !!last.hasError
        }
      } catch (e) {}
    }
    const ui = Number(store.getItem(UI_ALIVE_KEY))
    liveState.uiAliveAt = Number.isFinite(ui) && ui > 0 ? ui : 0
  }
  return liveState
}

function writeLiveFile() {
  // Write the object the caller just mutated. ensureLiveState() would
  // re-read the file and drop that change.
  writeTextFile(LIVE_FILE, JSON.stringify(liveState || ensureLiveState()))
}

export function loadLiveState() {
  return readLiveFile()
}

export function markAppClosed() {
  ensureLiveState().appClosedAt = Date.now()
  writeLiveFile()
}

export function markPageClosed() {
  const s = ensureLiveState()
  s.pageClosedAt = Date.now()
  // The page is gone, not frozen by a popup.
  s.popupAt = 0
  writeLiveFile()
}

export function markAppOpen() {
  const s = ensureLiveState()
  s.appClosedAt = 0
  s.pageClosedAt = 0
  s.popupAt = 0
  writeLiveFile()
}

/** The page paused for a "pair?" popup that froze it; the service tells the user. */
export function markPopupPause(on) {
  const s = ensureLiveState()
  const next = on ? Date.now() : 0
  if (!on && !s.popupAt) return
  s.popupAt = next
  writeLiveFile()
}

export function saveLastReading(reading) {
  store.setItem(LAST_KEY, JSON.stringify(reading))
  const s = ensureLiveState()
  const at = reading && reading.at ? Number(reading.at) : 0
  const mmol = reading && reading.mmol ? Number(reading.mmol) : 0
  const rawMmol = reading && reading.rawMmol ? Number(reading.rawMmol) : 0
  s.at = Number.isFinite(at) && at > 0 ? at : 0
  s.mmol = Number.isFinite(mmol) && mmol > 0 ? mmol : 0
  s.rawMmol = Number.isFinite(rawMmol) && rawMmol > 0 ? rawMmol : 0
  s.hasError = !!(reading && reading.hasError)
  s.unlockRejectedAt = 0
  s.bleStuckAt = 0
  s.popupAt = 0
  writeLiveFile()
  clearBleStuckRuns()
}

export function bumpBleStuckRuns() {
  const n = Number(store.getItem(BLE_STUCK_RUNS_KEY)) || 0
  const next = (Number.isFinite(n) && n > 0 ? n : 0) + 1
  store.setItem(BLE_STUCK_RUNS_KEY, String(next))
  return next
}

export function clearBleStuckRuns() {
  store.setItem(BLE_STUCK_RUNS_KEY, '0')
}

export function saveBleStuckAt() {
  const s = ensureLiveState()
  s.bleStuckAt = Date.now()
  writeLiveFile()
}

export function saveUnlockRejectedAt() {
  const s = ensureLiveState()
  s.unlockRejectedAt = Date.now()
  writeLiveFile()
}

function unpackLegacyHistory(raw) {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out = []
    for (let i = 0; i < parsed.length; i++) {
      const row = parsed[i]
      if (Array.isArray(row) && row.length >= 2) {
        const at = Number(row[0]) * 1000
        const mmol = Number(row[1]) / 10
        if (at > 0 && mmol > 0) out.push({ at: at, mmol: mmol, rawMmol: mmol })
      } else if (row && row.at && (row.mmol || row.rawMmol)) {
        const at = Number(row.at)
        const mmol = Number(row.mmol || row.rawMmol)
        const rawMmol = Number(row.rawMmol > 0 ? row.rawMmol : mmol)
        if (at > 0 && mmol > 0) out.push({ at: at, mmol: mmol, rawMmol: rawMmol })
      }
    }
    return out
  } catch (e) {
    return []
  }
}

/** A stored raw point as shown: calibrated with the epoch in force at its own time. */
function toReading(rawPt, epochs) {
  const raw = Number(rawPt.rawMmol != null ? rawPt.rawMmol : rawPt.mmol) || 0
  const hasError = !!rawPt.hasError
  const at = Number(rawPt.at) || 0
  const mmol = hasError ? raw : applyCalAt(raw, epochs, at)
  return {
    at: at,
    mmol: mmol,
    rawMmol: raw,
    wearMinutes: Number(rawPt.wearMinutes) || 0,
    hasError: hasError
  }
}

let historyCache = null
/** Lowest hour index currently loaded into historyCache (contiguous up to now). */
let historyFromIdx = -1
let pendingWrites = []

function flushPendingWrites(extra) {
  const batch = pendingWrites.length
    ? pendingWrites.concat(extra || [])
    : extra || []
  if (!batch.length) return true
  if (appendRawPoints(batch)) {
    pendingWrites = []
    return true
  }
  pendingWrites = batch.slice(-120)
  return false
}

function trimHistory(list, cutoff) {
  const out = []
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    if (p && p.mmol > 0 && p.at >= cutoff) out.push(p)
  }
  out.sort((a, b) => (a.at || 0) - (b.at || 0))
  if (out.length > HISTORY_MAX) {
    return out.slice(out.length - HISTORY_MAX)
  }
  return out
}

/**
 * Return the in-memory history. With no argument only the last
 * HISTORY_INITIAL_MS (12h) is loaded on first call. Pass `fromMs` to make sure
 * readings back to that time are loaded; only the missing hour segments are
 * read from disk, never more than the 72h retention window.
 */
export function loadHistory(fromMs) {
  const now = Date.now()
  const minIdx = Math.max(1, hourIndexForMs(now - HISTORY_MS))
  const initIdx = Math.max(minIdx, hourIndexForMs(now - HISTORY_INITIAL_MS))
  const wantIdx =
    fromMs != null && Number.isFinite(Number(fromMs))
      ? Math.max(minIdx, hourIndexForMs(Number(fromMs)))
      : initIdx
  if (!historyCache) {
    coldLoadHistory(now, Math.min(wantIdx, initIdx), minIdx)
  } else if (wantIdx < historyFromIdx) {
    extendHistoryBack(wantIdx, now)
  }
  return historyCache
}

function rawToReadings(rawList, epochs, cutoff) {
  const list = []
  for (let i = 0; i < rawList.length; i++) {
    const r = toReading(rawList[i], epochs)
    if (r.mmol > 0 && r.at >= cutoff) list.push(r)
  }
  return list
}

function extendHistoryBack(fromIdx, now) {
  const toIdx = historyFromIdx - 1
  if (fromIdx > toIdx) return
  const cutoff = now - HISTORY_MS
  const older = rawToReadings(loadRawRange(fromIdx, toIdx), calEpochs(), cutoff)
  while (
    older.length &&
    historyCache.length &&
    Math.abs(historyCache[0].at - older[older.length - 1].at) < 30000
  ) {
    older.pop()
  }
  let next = older.concat(historyCache)
  if (next.length > HISTORY_MAX) {
    next = next.slice(next.length - HISTORY_MAX)
  }
  historyCache = next
  historyFromIdx = fromIdx
  try {
    trace('hist ext idx=' + fromIdx + '..' + toIdx + ' n=' + older.length)
  } catch (e) {}
}

function coldLoadHistory(now, fromIdx, minIdx) {
  const cutoff = now - HISTORY_MS
  const endIdx = Math.max(fromIdx, hourIndexForMs(now) + 1)
  const epochs = calEpochs()
  pruneExpiredSegments(now)
  let rawList = loadRawRange(fromIdx, endIdx)
  const legacyBin = readLegacyBinPoints(cutoff)
  const legacyFile = unpackLegacyHistory(readTextFile(HISTORY_FILE))
  const legacyStore = unpackLegacyHistory(store.getItem(HISTORY_KEY))
  const legacy = legacyBin.concat(legacyFile).concat(legacyStore)
  if (legacy.length) {
    // One-time migration: legacy points may be older than the initial window,
    // so fall back to loading the full retention range this once.
    fromIdx = minIdx
    const legacyPaths = [HISTORY_FILE, LEGACY_BIN_FILE]
    const res = importLegacyHistory(legacy, legacyPaths)
    if (res && res.ok) {
      try {
        store.setItem(HISTORY_KEY, '')
      } catch (e) {}
    }
    rawList = loadRawRange(fromIdx, endIdx)
    if (!rawList.length) {
      rawList = legacy
    } else if (!res || !res.ok) {
      for (let i = 0; i < legacy.length; i++) {
        const lp = legacy[i]
        if (!lp || !lp.at || lp.at < cutoff) continue
        let found = false
        for (let j = 0; j < rawList.length; j++) {
          if (Math.abs(rawList[j].at - lp.at) < 30000) {
            found = true
            break
          }
        }
        if (!found) rawList.push(lp)
      }
    }
  }
  try {
    trace(
      'hist load n=' +
        rawList.length +
        ' idx=' +
        fromIdx +
        '..' +
        endIdx +
        ' legacy=' +
        legacy.length
    )
  } catch (e) {}
  const list = []
  for (let i = 0; i < rawList.length; i++) {
    list.push(toReading(rawList[i], epochs))
  }
  historyCache = trimHistory(list, cutoff)
  historyFromIdx = fromIdx
}

export function getHistoryDiag() {
  const list = loadHistory()
  const info = historyFileInfo()
  const hasFile = !!readTextFile(HISTORY_FILE)
  const hasStore = !!store.getItem(HISTORY_KEY)
  const hasBin = readLegacyBinPoints(0).length > 0
  return {
    records: list ? list.length : 0,
    fileBytes: info.bytes,
    fileRecords: info.records,
    segments: info.segments || 0,
    legacyPresent: hasFile || hasStore || hasBin
  }
}

export function backfillHistory(points) {
  if (!points || !points.length) return loadHistory()
  const list = loadHistory()
  const now = Date.now()
  const cutoff = now - HISTORY_MS
  const epochs = calEpochs()
  const toAppend = []
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    if (!p) continue
    const raw = Number(p.rawMmol > 0 ? p.rawMmol : p.mmol)
    if (!Number.isFinite(raw) || raw <= 0) continue
    const at = p.at ? Number(p.at) : now - (Number(p.minutesAgo) || 0) * 60000
    if (at < cutoff) continue
    let exists = false
    for (let j = 0; j < list.length; j++) {
      const e = list[j]
      if (e && e.at && Math.abs(e.at - at) < 30000) {
        exists = true
        break
      }
    }
    if (!exists) {
      const rawPt = {
        at: at,
        rawMmol: raw,
        wearMinutes: Number(p.wearMinutes) || 0,
        hasError: false
      }
      toAppend.push(rawPt)
      list.push(toReading(rawPt, epochs))
    }
  }
  if (toAppend.length || pendingWrites.length) {
    flushPendingWrites(toAppend)
  }
  historyCache = trimHistory(list, cutoff)
  return historyCache
}

export function pushHistory(reading) {
  if (!reading || reading.hasError) return loadHistory()
  const raw = Number(reading.rawMmol > 0 ? reading.rawMmol : reading.mmol)
  const mmol = Number(reading.mmol > 0 ? reading.mmol : raw)
  if (!Number.isFinite(raw) || raw <= 0 || !Number.isFinite(mmol) || mmol <= 0) {
    return loadHistory()
  }
  const at = Number(reading.at) || Date.now()
  const cutoff = at - HISTORY_MS
  const list = loadHistory()
  const last = list.length ? list[list.length - 1] : null
  if (last && last.at && at - last.at < 20000) {
    return list
  }
  const rawPt = {
    at: at,
    rawMmol: raw,
    wearMinutes: Number(reading.wearMinutes) || 0,
    hasError: false
  }
  flushPendingWrites([rawPt])
  pruneExpiredSegments(at)
  list.push({
    at: at,
    mmol: mmol,
    rawMmol: raw,
    wearMinutes: rawPt.wearMinutes,
    hasError: false
  })
  historyCache = trimHistory(list, cutoff)
  return historyCache
}

export function loadLastReading() {
  const raw = store.getItem(LAST_KEY)
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch (e) {
    return null
  }
}

/** Libre activation time saved as { id: sensor uid, startMs }, or null. */
export function loadSensorStart() {
  const raw = store.getItem(SENSOR_START_KEY)
  if (!raw) return null
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : null
  } catch (e) {
    return null
  }
}

export function saveSensorStart(id, startMs) {
  if (!id || !(Number(startMs) > 0)) return
  store.setItem(SENSOR_START_KEY, JSON.stringify({ id: String(id), startMs: Math.round(Number(startMs)) }))
}

export function getSessionWanted() {
  return store.getItem(WANTED_KEY) === '1'
}

export function setSessionWanted(on) {
  store.setItem(WANTED_KEY, on ? '1' : '0')
  ensureLiveState().wanted = !!on
  writeLiveFile()
}

/** The user pressed Disconnect: no auto-connect, relaunch or service until Connect. */
export function getUserStopped() {
  return store.getItem(USER_STOPPED_KEY) === '1'
}

export function setUserStopped(on) {
  store.setItem(USER_STOPPED_KEY, on ? '1' : '0')
  // The app-service reads the live file, not this store.
  ensureLiveState().stopped = !!on
  writeLiveFile()
  if (on) saveAlarmState(emptyAlarmState())
}

export function getRelaunchId() {
  const n = Number(store.getItem(RELAUNCH_ID_KEY))
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function setRelaunchId(id) {
  const n = Number(id)
  if (!Number.isFinite(n) || n <= 0) {
    store.setItem(RELAUNCH_ID_KEY, '')
    return
  }
  store.setItem(RELAUNCH_ID_KEY, String(n))
}

export function getRelaunchAlarmId() {
  const n = Number(store.getItem(RELAUNCH_ALARM_KEY))
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function setRelaunchAlarmId(id) {
  const n = Number(id)
  if (!Number.isFinite(n) || n <= 0) {
    store.setItem(RELAUNCH_ALARM_KEY, '')
    return
  }
  store.setItem(RELAUNCH_ALARM_KEY, String(n))
}

function parseIdList(raw) {
  if (raw == null || raw === '') return []
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    const src = Array.isArray(parsed) ? parsed : [parsed]
    const out = []
    for (let i = 0; i < src.length; i++) {
      const n = Number(src[i])
      if (Number.isFinite(n) && n > 0 && out.indexOf(n) < 0) out.push(n)
    }
    return out
  } catch (e) {
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? [n] : []
  }
}

function writeIdList(key, ids) {
  const out = []
  const src = ids || []
  for (let i = 0; i < src.length; i++) {
    const n = Number(src[i])
    if (Number.isFinite(n) && n > 0 && out.indexOf(n) < 0) out.push(n)
  }
  while (out.length > RELAUNCH_LIST_MAX) out.shift()
  store.setItem(key, out.length ? JSON.stringify(out) : '')
}

export function getRelaunchIds() {
  const list = parseIdList(store.getItem(RELAUNCH_IDS_KEY))
  const legacy = getRelaunchId()
  if (legacy && list.indexOf(legacy) < 0) list.push(legacy)
  return list
}

export function setRelaunchIds(ids) {
  writeIdList(RELAUNCH_IDS_KEY, ids)
}

export function getRelaunchAlarmIds() {
  const list = parseIdList(store.getItem(RELAUNCH_ALARMS_KEY))
  const legacy = getRelaunchAlarmId()
  if (legacy && list.indexOf(legacy) < 0) list.push(legacy)
  return list
}

export function setRelaunchAlarmIds(ids) {
  writeIdList(RELAUNCH_ALARMS_KEY, ids)
}

export function clearRelaunchIdLists() {
  setRelaunchIds([])
  setRelaunchAlarmIds([])
  setRelaunchId(0)
  setRelaunchAlarmId(0)
}

export function saveUiAliveAt() {
  const now = Date.now()
  ensureLiveState().uiAliveAt = now
  writeLiveFile()
}


export function saveAdvertPhase(ms) {
  const n = Number(ms)
  ensureLiveState().advertPhase =
    Number.isFinite(n) && n >= 0 && n < ADVERT_PHASE_MAX ? Math.round(n) : -1
  writeLiveFile()
}

export function loadAdvertPhase() {
  const file = readLiveFile()
  const fromFile = Number(file && file.advertPhase)
  if (Number.isFinite(fromFile) && fromFile >= 0 && fromFile < ADVERT_PHASE_MAX) return Math.round(fromFile)
  const cached = Number(ensureLiveState().advertPhase)
  return Number.isFinite(cached) && cached >= 0 && cached < ADVERT_PHASE_MAX ? Math.round(cached) : -1
}

function emptyDexcomState() {
  return {
    code: '',
    serial: '',
    slot: 0,
    keyHex: '',
    mac: '',
    // mac accepted the code (its key), with its advert name: the client talks
    // only to this sensor. A mac without macOk is from an older build.
    macOk: false,
    advName: '',
    // While pairing: [{ mac, name, n: code refusals, miss: unanswered }], and
    // when a full scan last saw no other sensor.
    pairTries: [],
    pairAloneAt: 0,
    // Own sensor unseen while another Dexcom sensor was, since when.
    otherSince: 0,
    activationMs: 0,
    lastSequence: 0,
    lastTxTime: 0,
    rejectedCode: '',
    keyRejected: '',
    // '<code>:<slot>' the sensor refused although it had our key (05 00 with
    // a matching token echo): the slot is taken, e.g. by the Dexcom app.
    slotRefused: '',
    // '<code>:<slot>' whose stored key logs in but whose Bluetooth bond no
    // longer encrypts the link (the sensor dropped it; the watch kept its own).
    bondLost: '',
    // MAC of a sensor the watch already holds an old Bluetooth bond for:
    // a new pairing cannot bond (Zepp OS cannot remove the old one), so the
    // watch waits for a factory reset. staleTry: Connect allowed one try.
    bondStale: '',
    staleTry: '',
    // MAC whose stored-key reconnect has switched 3534 on after mstPair: the
    // OS encrypts silently there, so later reconnects do not buzz.
    bondOk: '',
    // Setups in a row Zepp OS refused (build false), pairing or stored key, on
    // any address; keyRefusedMac is the last one.
    keyRefusedN: 0,
    keyRefusedMac: '',
    // Pairings in a row the sensor dropped right after the build (an old bond?).
    refusedN: 0,
    refusedMac: '',
    refusedAt: 0,
    refusedWhy: '',
    // Broadcasts in a row missed because the sensor dropped the link at once
    // (early drop, DROP_HINT_LIMIT in dexcom-client.js).
    keyDropN: 0,
    // Dexcom check -> Keep-alive test: run once after the next reading.
    keepTest: false,
    // Proven bond: Zepp OS encrypted 3534 without mstPair ('yes'), or needed
    // it on ENC_SELF_FAIL_LIMIT reconnects in a row ('no'); encFails counts them.
    encSelf: '',
    encFails: 0,
    // Finished prepareKeys() stages (hex), kept across page restarts.
    pendingKeys: null,
    // Prepared ECDSA nonce { r, kInv } (hex) for the certificate step; used once.
    signNonce: null,
    // The sensor accepted our proof for this key (0D 00, 06 01 or 08 01).
    owned: false,
    // Build generation of the key (dexcom-client.js PAIR_GEN); older keys are dropped once.
    pairGen: 0,
    // Accepted logins in a row without glucose.
    noData: 0,
    // Why the key was dropped on purpose ('auth 0', 'new code', …); '' when it
    // was never set or was lost with the file, so the bond record's key may
    // be used again (keyFromBondRecord in dexcom-client.js).
    keyDropWhy: '',
    // auth 0 / bond 3 in a row for a key that has logged in (AUTH_REFUSED_LIMIT).
    authRefusedN: 0,
    // Bond address the watch has paired again for by itself (once, see
    // autoPairAllowed); cleared when a later reconnect reads glucose.
    autoPairMac: '',
    // Connect on a dropped bond: the next pairing (soon after replaceAt)
    // tries to replace the watch's bond through the "pair?" popup.
    replaceMac: '',
    replaceAt: 0,
    // Address of the last replacement try, until a reconnect reads glucose.
    replaceTried: ''
  }
}

/**
 * Why the Dexcom client is paused for this sensor until Connect or Sync, or
 * ''. Shared by the client and the background service, which must not
 * reopen the page for a paused sensor (20 Dec: every 5-20 minutes, each
 * time only to stop again). 'rebond': the bond record for this sensor is
 * kept but its key was dropped on purpose (keyDropWhy), the client's
 * REBOND_TEXT pause. A key lost without a reason is not a pause: the client
 * takes it back from the bond record. Nor is it one while the watch may still
 * pair again by itself (autoPairAllowed).
 */
export function dexcomPauseOf(sensor) {
  try {
    const st = getDexcomState()
    const why = dexcomPauseIn(st, sensor)
    if (why || !isDexcomSensor(sensor) || !st.keyDropWhy) return why
    const bond = getWatchBond()
    if (!bond || (st.keyHex && st.keyHex === bond.keyHex)) return ''
    const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
    const serial = String(sensor.serial || '').trim() ? sensor.serial : st.serial
    if (String(bond.serial || '').trim() && !same(bond.serial, serial)) return ''
    if (String(bond.code || '') !== '' && !same(bond.code, sensor.code)) return ''
    // The page pairs again by itself once: the service may reopen it.
    return autoPairAllowed(st, bond, sensor) ? '' : 'rebond'
  } catch (e) {
    return ''
  }
}

/**
 * Lift the Dexcom pauses (rejected pairing code, rejected key in Primary
 * mode, refused slot, lost Bluetooth bond). The user asked for another try
 * with Connect or Sync. A lost bond cannot be used again, so its key and
 * bond record go too and the next broadcast pairs from scratch.
 * byConnect: the user tapped Connect and is looking at the watch, so that
 * pairing may bring up the popup to replace a dropped bond. A Sync does not.
 */
export function clearDexcomPauses(byConnect) {
  try {
    let st = getDexcomState()
    if ((st.pairTries && st.pairTries.length) || st.pairAloneAt || st.otherSince) {
      st = saveDexcomState({ ...st, pairTries: [], pairAloneAt: 0, otherSince: 0 })
    }
    if (byConnect && (st.bondStale || st.bondLost)) {
      const m = String(st.bondStale || st.mac || '').trim().toLowerCase()
      if (m) st = saveDexcomState({ ...st, replaceMac: m, replaceAt: Date.now() })
    }
    if (st.bondStale) {
      // Connect: the user asked to try once anyway, over the old bond.
      st = saveDexcomState({ ...st, bondStale: '', staleTry: st.bondStale })
    }
    if (st.bondLost) {
      // The pairing that follows is the user's choice: allowed once even
      // over the watch's old bond (staleTry).
      const mac = String(st.mac || '').trim().toLowerCase()
      saveDexcomState({ ...st, rejectedCode: '', keyRejected: '', slotRefused: '', bondLost: '', keyHex: '', owned: false, noData: 0, staleTry: mac, bondOk: '', keyRefusedN: 0, keyRefusedMac: '', keyDropN: 0, keyDropWhy: 'bond lost', authRefusedN: 0 })
      clearWatchBond()
      try {
        trace('dex key dropped: bond lost')
      } catch (e) {}
      return
    }
    if (st.rejectedCode || st.keyRejected || st.slotRefused) {
      saveDexcomState({ ...st, rejectedCode: '', keyRejected: '', slotRefused: '' })
    }
  } catch (e) {}
}

function parseDexcomState(raw) {
  if (!raw) return null
  try {
    const o = JSON.parse(raw)
    return o && typeof o === 'object' ? o : null
  } catch (e) {
    return null
  }
}

/**
 * The state is written twice, the file and then its copy: a page killed
 * while writing (e.g. after a link loss) cuts short only one of them. Before
 * the copy, a cut-short file read as an empty state and the next write lost
 * the key while the bond record kept it ("Pairing again will break the
 * Bluetooth bond").
 */
export function getDexcomState() {
  const raw = readTextFile(DEXCOM_FILE)
  let o = parseDexcomState(raw)
  if (!o) {
    o = parseDexcomState(readTextFile(DEXCOM_FILE_COPY))
    if (o) {
      try {
        trace('dex state read from copy (' + (raw ? 'bad' : 'empty') + ' file)')
      } catch (e) {}
    }
  }
  return o ? { ...emptyDexcomState(), ...o } : emptyDexcomState()
}

export function saveDexcomState(next) {
  const cur = { ...emptyDexcomState(), ...(next || {}) }
  const text = JSON.stringify(cur)
  writeTextFile(DEXCOM_FILE, text)
  writeTextFile(DEXCOM_FILE_COPY, text)
  return cur
}

export function clearDexcomState() {
  saveDexcomState(emptyDexcomState())
}

/**
 * The OS bond (LTK) the watch shares with the sensor: { mac, keyHex, at },
 * saved on 08 01 or when 3534 switched on after mstPair. Kept apart from the
 * Dexcom state on purpose: a new scan wipes that state, but the watch keeps
 * its bond, and Zepp OS cannot remove it. A key without a bond record is not
 * used for reconnects; a bond record without a key means pairing again would
 * break the bond (the sensor drops its copy for a new J-PAKE owner).
 */
function readBondFile() {
  const raw = readTextFile(DEXCOM_BOND_FILE)
  if (!raw) return { bond: null, retiredMacs: [], bondedMacs: [], provenOld: [] }
  try {
    const o = JSON.parse(raw) || {}
    // An earlier layout held the record itself.
    const bond = o.bond !== undefined ? o.bond : o.mac ? o : null
    const good = bond && bond.mac ? bond : null
    const retiredMacs = Array.isArray(o.retiredMacs) ? o.retiredMacs.map(String) : []
    // Files from before bondedMacs: the record's own address was bonded.
    const bondedMacs = Array.isArray(o.bondedMacs) ? o.bondedMacs.map(String) : good ? [String(good.mac).toLowerCase()] : []
    // Retired addresses that had accepted a code: [{ mac, code }].
    const provenOld = Array.isArray(o.provenOld) ? o.provenOld.filter((x) => x && x.mac) : []
    return { bond: good, retiredMacs: retiredMacs, bondedMacs: bondedMacs, provenOld: provenOld }
  } catch (e) {
    return { bond: null, retiredMacs: [], bondedMacs: [], provenOld: [] }
  }
}

function writeBondFile(file) {
  writeTextFile(
    DEXCOM_BOND_FILE,
    JSON.stringify({ bond: file.bond || null, retiredMacs: file.retiredMacs || [], bondedMacs: file.bondedMacs || [], provenOld: file.provenOld || [] })
  )
}

export function getWatchBond() {
  return readBondFile().bond
}

/** Addresses the watch has made a Bluetooth bond with (lower case). */
export function getBondedMacs() {
  return readBondFile().bondedMacs
}

/**
 * Saves the bond record. The watch keeps every bond it ever made (Zepp OS
 * cannot remove one), so bondedMacs remembers the addresses. A record for
 * an address the watch had already bonded is marked overOld: the pairing
 * ran over an old watch bond, which (20:26 → 20:41) does not hold on later
 * connections. Only a factory reset clears it, and with it this file.
 */
export function saveWatchBond(bond) {
  const file = readBondFile()
  if (!(bond && bond.mac)) {
    writeBondFile({ ...file, bond: null })
    return
  }
  const mac = String(bond.mac).toLowerCase()
  const prev = file.bond
  const same = prev && String(prev.mac).toLowerCase() === mac && prev.keyHex === bond.keyHex
  // overOld: false from the caller: the watch's existing bond was just seen
  // encrypting the link, so it is shared with the sensor, not stale.
  const overOld = bond.overOld === false ? false : same ? !!prev.overOld : file.bondedMacs.indexOf(mac) >= 0
  const bondedMacs = file.bondedMacs.filter((x) => x !== mac)
  bondedMacs.push(mac)
  writeBondFile({ ...file, bond: { ...bond, overOld: overOld }, bondedMacs: bondedMacs.slice(-RETIRED_MAX) })
}

/**
 * An address the watch turned out to be bonded with although this file did
 * not know it (an uninstall wiped the file; Zepp OS kept the bond).
 */
export function markBondedMac(mac) {
  const m = String(mac || '').trim().toLowerCase()
  if (!m) return
  const file = readBondFile()
  if (file.bondedMacs.indexOf(m) >= 0) return
  const bondedMacs = file.bondedMacs.concat([m])
  writeBondFile({ ...file, bondedMacs: bondedMacs.slice(-RETIRED_MAX) })
}

/**
 * Builds up to 1.9.9 took a setup Zepp OS refused (build false) for an old
 * bond: after 3 the address went into bondedMacs and the client paused. A
 * later pairing with that sensor then left out the step that bonds (07).
 * Undo it once. Counts of the current builds carry refusedWhy.
 */
export function repairRefusedBondMark() {
  try {
    const st = getDexcomState()
    const m = String(st.refusedMac || '').trim().toLowerCase()
    if (!m || st.refusedWhy || !(Number(st.refusedN) >= 3)) return false
    const file = readBondFile()
    if (file.bond && String(file.bond.mac).toLowerCase() === m) return false
    writeBondFile({ ...file, bondedMacs: file.bondedMacs.filter((x) => x !== m) })
    const same = (v) => String(v || '').trim().toLowerCase() === m
    saveDexcomState({
      ...st,
      refusedMac: '',
      refusedN: 0,
      bondStale: same(st.bondStale) ? '' : st.bondStale,
      staleTry: same(st.staleTry) ? '' : st.staleTry,
      replaceMac: same(st.replaceMac) ? '' : st.replaceMac,
      replaceTried: same(st.replaceTried) ? '' : st.replaceTried
    })
    trace('dex bond mark removed (setup refused) ' + m)
    return true
  } catch (e) {
    return false
  }
}

export function clearWatchBond() {
  const file = readBondFile()
  writeBondFile({ ...file, bond: null })
}

/**
 * Addresses of earlier sensors (newest last, at most RETIRED_MAX). A ONE+
 * keeps advertising for a while after its session ends; pairing it with the
 * new sensor's code would end in auth 0 and a "Pairing code rejected" pause.
 */
export function getRetiredMacs() {
  return readBondFile().retiredMacs
}

/** Retired addresses that had accepted an earlier code: old sensors for sure. */
export function getProvenOldMacs() {
  return readBondFile().provenOld.map((x) => String(x.mac).toLowerCase())
}

/** code: the one this address had accepted, '' when that is not known. */
function retireMac(mac, code) {
  const m = String(mac || '').trim().toLowerCase()
  if (!m) return
  const file = readBondFile()
  const list = file.retiredMacs.filter((x) => String(x).toLowerCase() !== m)
  list.push(m)
  const proven = file.provenOld.filter((x) => code ? String(x.mac).toLowerCase() !== m : true)
  if (code) proven.push({ mac: m, code: String(code) })
  writeBondFile({ ...file, retiredMacs: list.slice(-RETIRED_MAX), provenOld: proven.slice(-RETIRED_MAX) })
}

const RETIRED_MAX = 6

/** The retired address turned out to be the current sensor (it paired). */
export function unretireMac(mac) {
  const m = String(mac || '').trim().toLowerCase()
  if (!m) return
  const file = readBondFile()
  const list = file.retiredMacs.filter((x) => String(x).toLowerCase() !== m)
  const proven = file.provenOld.filter((x) => String(x.mac).toLowerCase() !== m)
  if (list.length !== file.retiredMacs.length || proven.length !== file.provenOld.length) {
    writeBondFile({ ...file, retiredMacs: list, provenOld: proven })
  }
}

/**
 * Connect tap: when the key that goes with the bond is gone, the user asked
 * to pair again anyway. Drops the bond record so the next broadcast pairs
 * (the watch's own copy stays; a fresh J-PAKE makes the sensor drop its).
 */
export function releaseWatchBond() {
  try {
    const bond = getWatchBond()
    if (!bond) return
    const st = getDexcomState()
    if (!(st.keyHex && st.keyHex === bond.keyHex)) clearWatchBond()
  } catch (e) {}
}

function readSvcFile() {
  const raw = readTextFile(SVC_FILE)
  if (!raw) return {}
  try {
    const o = JSON.parse(raw)
    return o && typeof o === 'object' ? o : {}
  } catch (e) {
    return {}
  }
}

function positiveMs(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

/** Written by the service only (the page reads it). */
export function saveSvcAliveAt() {
  writeTextFile(SVC_FILE, JSON.stringify({ aliveAt: Date.now() }))
}

export function loadSvcAliveAt() {
  return positiveMs(readSvcFile().aliveAt)
}

/**
 * When the service last posted "No glucose" (Dexcom). In a file, not in the
 * service's state: Zepp OS restarts the service often, and each restart would
 * post again at once. Its own file since 22 Dec: kept in the alive file, it
 * was lost whenever one read of that file came back blank (the service
 * rewrites it every minute), and "No glucose" came every minute.
 */
export function saveSvcSignalAt(at) {
  writeTextFile(SVC_SIGNAL_FILE, String(positiveMs(at)))
}

export function loadSvcSignalAt() {
  return positiveMs(readTextFile(SVC_SIGNAL_FILE))
}

function readAlarmFile(path) {
  try {
    const o = JSON.parse(readTextFile(path))
    if (!o || typeof o !== 'object') return null
    return {
      zone: isAlarmZone(o.zone) ? o.zone : 'ok',
      last: isAlarmZone(o.last) ? o.last : 'ok',
      at: positiveMs(o.at),
      seenAt: positiveMs(o.seenAt),
      n: positiveMs(o.n)
    }
  } catch (e) {
    return null
  }
}

let alarmState = null

/**
 * The low or high alarm that is running (see alarm-repeat.js). In a file, so
 * a page that Zepp OS closes and reopens keeps the repeat time. Written by
 * the page only. The copy in memory covers a failed read or write.
 */
export function loadAlarmState() {
  return readAlarmFile(ALARM_STATE_FILE) || alarmState || emptyAlarmState()
}

export function saveAlarmState(state) {
  alarmState = state
  writeTextFile(ALARM_STATE_FILE, JSON.stringify(state))
}

/** The service's own last low or high notice. Written by the service only. */
export function saveSvcAlarm(zone, at) {
  writeTextFile(SVC_ALARM_FILE, JSON.stringify({ zone: zone, at: positiveMs(at) }))
}

export function loadSvcAlarm() {
  return readAlarmFile(SVC_ALARM_FILE) || { zone: 'ok', at: 0 }
}

/**
 * When the page's own Dexcom relaunch alarm is due (0: none). Written by the
 * page only, read by the service so the two do not open the app twice.
 */
export function saveDexRelaunchAt(at, until) {
  writeTextFile(DEX_RELAUNCH_FILE, JSON.stringify({ at: positiveMs(at), until: positiveMs(until) || positiveMs(at) }))
}

/** When the last alarm of the page's chain is due (0: none). */
export function loadDexRelaunchUntil() {
  try {
    const o = JSON.parse(readTextFile(DEX_RELAUNCH_FILE))
    return positiveMs(o && o.until) || positiveMs(o && o.at)
  } catch (e) {
    return 0
  }
}

export function loadDexRelaunchAt() {
  const raw = readTextFile(DEX_RELAUNCH_FILE)
  if (!raw) return 0
  try {
    const o = JSON.parse(raw)
    return positiveMs(o && o.at)
  } catch (e) {
    return 0
  }
}

export function setNeedsForceResume(on) {
  store.setItem(FORCE_RESUME_KEY, on ? '1' : '0')
}

export function getNeedsForceResume() {
  return store.getItem(FORCE_RESUME_KEY) === '1'
}

/** The one-time "not a medical device" notice was accepted. */
export function getNoticeAccepted() {
  return store.getItem(NOTICE_KEY) === '1'
}

export function setNoticeAccepted(on) {
  store.setItem(NOTICE_KEY, on ? '1' : '0')
}

/** MAC of the last ACL that reached Live. Used to reconnect without a JSON guess. */
export function getLiveMac() {
  const raw = store.getItem(LIVE_MAC_KEY)
  return raw ? String(raw).toLowerCase() : ''
}

export function setLiveMac(mac) {
  const hex = String(mac || '')
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
  if (hex.length !== 12) return
  store.setItem(
    LIVE_MAC_KEY,
    hex.match(/.{2}/g).join(':')
  )
}

export function clearLiveMac() {
  store.setItem(LIVE_MAC_KEY, '')
}

export function getBleConnectId() {
  const raw = store.getItem(BLE_CONNECT_ID_KEY)
  if (raw == null || raw === '') return -1
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : -1
}

export function setBleConnectId(id) {
  const n = Number(id)
  if (!Number.isFinite(n) || n < 0) return
  store.setItem(BLE_CONNECT_ID_KEY, String(n))
}

export function clearBleConnectId() {
  store.setItem(BLE_CONNECT_ID_KEY, '')
}

export function getBlePids() {
  const raw = store.getItem(BLE_PIDS_KEY)
  if (!raw) return []
  try {
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return []
    return list.filter((x) => x != null && x !== '')
  } catch (e) {
    return []
  }
}

export function rememberBlePid(pid) {
  if (pid == null || pid === '') return
  const key = String(pid)
  const next = getBlePids().filter((x) => String(x) !== key)
  next.push(typeof pid === 'number' ? pid : key)
  while (next.length > BLE_PIDS_MAX) next.shift()
  store.setItem(BLE_PIDS_KEY, JSON.stringify(next))
}

export function forgetBlePid(pid) {
  if (pid == null || pid === '') return
  const key = String(pid)
  store.setItem(BLE_PIDS_KEY, JSON.stringify(getBlePids().filter((x) => String(x) !== key)))
}

export function clearBlePids() {
  store.setItem(BLE_PIDS_KEY, '[]')
}

export function clearBleHandles() {
  clearBleConnectId()
  store.setItem(BLE_PIDS_KEY, '[]')
}
