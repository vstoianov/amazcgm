import { createWidget, deleteWidget, widget, prop, event, align, setStatusBarVisible, getTextLayout } from '@zos/ui'
import { clearLaunchAppTimeout } from '@zos/router'
import { showToast, onGesture, GESTURE_RIGHT } from '@zos/interaction'
import { cancel as alarmCancel, getAllAlarms, set as alarmSet } from '@zos/alarm'
import {
  setWakeUpRelaunch,
  pauseDropWristScreenOff,
  pausePalmScreenOff,
  resetDropWristScreenOff,
  resetPalmScreenOff,
  setPageBrightTime,
  resetPageBrightTime
} from '@zos/display'
import { Battery } from '@zos/sensor'
import { getSystemInfo } from '@zos/settings'
import { BasePage } from '@zeppos/zml/base-page'
import {
  GEAR_IMG,
  GEAR_TAP,
  CLOCK,
  STATUS_DOT_HALO,
  STATUS_DOT,
  STATUS_DOT_FALLBACK,
  BATTERY_BODY,
  BATTERY_CAVITY,
  BATTERY_FILL,
  BATTERY_FILL_MAX,
  BATTERY_NUB,
  BATTERY_PCT,
  GLUCOSE,
  TREND_IMG,
  UNIT_FALLBACK,
  trendColorKey,
  trendSrc,
  DELTA,
  STATUS,
  CHART,
  CHART_PAD_T,
  CHART_PAD_B,
  CHART_MIN,
  CHART_MAX,
  CHART_TOP_MAX,
  CHART_TICKS,
  CHART_TICKS_TALL,
  CHART_HOURS,
  CHART_WINDOWS,
  CHART_SCALE_SIZE,
  CHART_SCALE_LABEL_H,
  CHART_SCALE_PAD_R,
  CHART_SCALE_MIN_GAP,
  CHART_GUTTER,
  CHART_AXIS,
  CHART_AXIS_INSET,
  CHART_AXIS_LABEL_W,
  CHART_PAD_L,
  CHART_LINE_W,
  CHART_DOT_R,
  CHART_DOT_HALO_R,
  GLANCE_TAP,
  CHART_TAP,
  COLORS,
  glucoseColor,
  sp,
  W,
  H
} from './index.s.layout.js'
import {
  TITLE as SETTINGS_TITLE,
  buildMenuItems,
  nearbyItems,
  MENU_LIST,
  menuRow,
  menuContentH,
  TAP_SLOP,
  CONFIRM_TITLE,
  CONFIRM_TEXT,
  CONFIRM_OK_BTN,
  CONFIRM_CANCEL_BTN,
  TF_TITLE,
  TF_CHIPS,
  TF_BACK_BTN,
  CHIP_ON,
  CHIP_OFF,
  INFO_TITLE,
  INFO_ROWS,
  INFO_BACK_BTN,
  LOG_TITLE,
  LOG_VIEW,
  LOG_TEXT,
  LOG_BACK_BTN,
  CAL_TITLE,
  CAL_HINT,
  CAL_SENSOR,
  CAL_REF,
  CAL_STEPS,
  CAL_SAVE_BTN,
  CAL_CLEAR_BTN,
  CAL_BACK_BTN,
  ALARM_TITLE,
  ALARM_LOW,
  ALARM_HIGH,
  ALARM_TEST_BTN,
  ALARM_BACK_BTN,
  ALARM_CONTENT_H,
  NOTICE_TITLE,
  NOTICE_TEXT,
  NOTICE_OK_BTN
} from './settings.s.layout.js'
import { push } from '@zos/router'
import { createSensorClient, getHeldClient, holdClient, clearHeldClient } from '../shared/sensor-client'
import { createDexcomClient } from '../shared/dexcom-client'
import { dexcomMode, isDexcomSensor, sensorLabel, staleAfterMs, readingIntervalMs, sensorIdentity } from '../shared/sensor-config'
import { sensorLife, libreStartFromReading } from '../shared/sensor-life.js'
import {
  applyCompanionScanJson,
  applyScanJsonIfNew,
  updateCalibration,
  getSensor,
  getUnlockCount,
  loadLastReading,
  saveLastReading,
  loadSensorStart,
  saveSensorStart,
  getDexcomState,
  loadHistory,
  pushHistory,
  backfillHistory,
  getHistoryDiag,
  getSessionWanted,
  hasStoredScan,
  getRelaunchAlarmIds,
  getRelaunchIds,
  setRelaunchAlarmId,
  setRelaunchAlarmIds,
  setSessionWanted,
  setNeedsForceResume,
  getNeedsForceResume,
  saveUiAliveAt,
  loadSvcAliveAt,
  loadLiveState,
  markAppOpen,
  markPageClosed,
  markPopupPause,
  getChartWindow,
  setChartWindow,
  addCalPoint,
  clearCalPoints,
  getCalFit,
  getCalPoints,
  exportUserCalJson,
  importUserCalJson,
  getStoredScanText,
  saveUnlockRejectedAt,
  saveBleStuckAt,
  getAlarms,
  stepAlarmDurationSec,
  setAlarms,
  getGlucoseUnit,
  setGlucoseUnit,
  getNoticeAccepted,
  setNoticeAccepted,
  getUserStopped,
  setUserStopped,
  clearDexcomPauses,
  releaseWatchBond,
  loadAdvertPhase,
  loadDexRelaunchAt,
  saveDexRelaunchAt
} from '../shared/session'
import { relaunchChainS, svcSeenAlive, svcBlankRestart } from '../shared/relaunch-timing'
import {
  zoneForMmol,
  postGlucoseAlarm,
  postSignalAlarm,
  playTestAlert,
  stopAlertAudio,
  buzz
} from '../shared/alarms'
import { stepAlarmRepeatMin } from '../shared/alarm-repeat'
import { applyCal } from '../shared/cal-fit'
import {
  MGDL_PER_MMOL,
  UNIT_MGDL,
  UNIT_MMOL,
  fmtGlucose,
  fmtDelta,
  fmtStep,
  isMgdl,
  stepDeltas,
  stepGlucose,
  toMgdl,
  chartTicks,
  unitLabel
} from '../shared/units'
import { fitScaleTicks } from '../shared/chart-ticks'
import {
  startSensorService,
  stopSensorService,
  isSensorServiceRunning
} from '../shared/bg-service'
import { every, cancelEvery } from '../shared/defer'
import { dexcomFormOf, parseScanJson, scanFingerprint, scanFingerprintFromText } from '../shared/sensor-config'
import { flushTrace, readTraceTail, resetTraceSession, trace } from '../shared/trace'
import { APP_CODE, APP_VERSION } from '../shared/version'
import { pullScanOverBle } from '../shared/phone-link'
import { crc32, utf8Bytes } from '../shared/crypto'
import {
  FACE_DATE,
  FACE_TIME,
  FACE_GLUCOSE,
  FACE_GLU_SIZE,
  FACE_TREND,
  FACE_TREND_SIZE,
  FACE_TREND_GAP,
  FACE_SUB,
  FACE_SUB_SIZE,
  FACE_SUB_MIN_SIZE,
  FACE_BAT_BODY,
  FACE_BAT_CAVITY,
  FACE_BAT_FILL,
  FACE_BAT_FILL_MAX,
  FACE_BAT_NUB,
  FACE_BAT_PCT,
  FACE_LIFE_TEXT,
  FACE_LIFE_ROUND,
  FACE_LIFE_START,
  FACE_LIFE_ARC_TRACK,
  FACE_LIFE_ARC,
  FACE_LIFE_BAR_TRACK,
  FACE_LIFE_BAR,
  FACE_LIFE_BAR_MAX,
  FACE_TAP,
  textWidth,
  fmtFaceDate
} from './face.layout.js'

/** Glucose in the user's unit ("5.6" or "101"). */
/** Which build and firmware a log comes from. */
function traceVersions() {
  let sys = ''
  try {
    const i = getSystemInfo() || {}
    sys = ' fw=' + (i.firmwareVersion || '?') + ' os=' + (i.osVersion || '?') + ' api=' + (i.minAPI || '?')
  } catch (e) {}
  trace('app ' + APP_VERSION + ' (' + APP_CODE + ')' + sys)
}

function alarmDurationText(sec) {
  return 'Duration\n' + sec + ' s'
}

function alarmRepeatText(min) {
  return 'Repeat\n' + (min ? min + ' min' : 'Off')
}

function fmtGlu(mmol) {
  return fmtGlucose(mmol, getGlucoseUnit())
}

function fmtAge(minutes) {
  if (!minutes) return ''
  const h = Math.floor(minutes / 60)
  const d = Math.floor(h / 24)
  if (d > 0) return d + 'd ' + (h % 24) + 'h on body'
  return h + 'h ' + (minutes % 60) + 'm on body'
}

const HANDSHAKE_AWAKE_MS = 10000
/** A sync older than this is treated as stuck and may be restarted. */
const SYNC_STALE_S = 90
/** How long the last sync result stays as the menu subtitle. */
const SYNC_STATE_KEEP_MS = 2 * 60 * 1000
/** Bluetooth (max ~60 s: carousel, GATT try, carousel) plus part of the Zepp fallback. */
const SYNC_WATCHDOG_MS = 80000
/** How long Sync waits for the Zepp settings before the Bluetooth search. */
const ZEPP_FIRST_MS = 4000
/** pullScanOverBle error codes, as watch toasts. */
const BLE_SYNC_ERROR_TEXT = {
  'ble-off': 'Bluetooth unavailable',
  'not-found': 'Phone not visible. Open AmazCGM for Android',
  connect: 'Could not connect to phone',
  transfer: 'Transfer from phone failed',
  crc: 'Transfer damaged, try again'
}
/** GET_SCAN_JSON error codes from app-side, as watch toasts. */
const SYNC_ERROR_TEXT = {
  'no-scan': 'No scan in Zepp · paste JSON first'
}
const UI_ALIVE_MS = 60 * 1000
const SVC_ALIVE_TRACE_MS = 5 * 60 * 1000
const SVC_SILENT_MS = 70 * 1000
const SVC_START_EVERY_MS = 2 * 60 * 1000
const SVC_DEAD_RESTART_MS = 10 * 60 * 1000
const SVC_RESTART_EVERY_MS = 15 * 60 * 1000
const SELF_RELAUNCH_DELAY_S = 180
const BLE_STUCK_NAG_MS = 10 * 60 * 1000
/** Short sensor line for toasts: the Libre patch, or the Dexcom type and code. */
function sensorTag(sensor) {
  if (isDexcomSensor(sensor)) return sensorLabel(sensor) + ' · code ' + sensor.code + ' · ' + dexcomMode(sensor)
  return 'patch ' + sensor.patchInfoHex
}

const DEXCOM_INFO_LABELS = ['Serial', 'Pairing code', 'Sensor']

function readingStaleMs() {
  return staleAfterMs(getSensor())
}

function stallRebuildMs() {
  const sensor = getSensor()
  return staleAfterMs(sensor) + Math.min(readingIntervalMs(sensor), 60 * 1000)
}

function keepPageAwake() {
  try {
    setWakeUpRelaunch({ relaunch: true })
  } catch (e) {}
}

function keepHandshakeAwake() {
  keepPageAwake()
  try {
    pauseDropWristScreenOff({ duration: HANDSHAKE_AWAKE_MS })
  } catch (e) {}
  try {
    pausePalmScreenOff({ duration: HANDSHAKE_AWAKE_MS })
  } catch (e) {}
}

function relaxPageAwake() {
  try {
    resetDropWristScreenOff()
  } catch (e) {}
  try {
    resetPalmScreenOff()
  } catch (e) {}
}

/**
 * Dexcom key building and pairing run for tens of seconds, and the page
 * (with the maths) closes when the screen goes off. Keep it on meanwhile.
 */
const DEXCOM_AWAKE_MS = 3 * 60 * 1000
let screenHeld = false

function holdScreen(on) {
  if (on === screenHeld) return
  screenHeld = on
  if (on) {
    try {
      setPageBrightTime({ brightTime: DEXCOM_AWAKE_MS })
    } catch (e) {}
    try {
      pauseDropWristScreenOff({ duration: DEXCOM_AWAKE_MS })
    } catch (e) {}
    try {
      pausePalmScreenOff({ duration: DEXCOM_AWAKE_MS })
    } catch (e) {}
  } else {
    try {
      resetPageBrightTime()
    } catch (e) {}
  }
}

const DELTA_MIN_MS = 4.5 * 60 * 1000
const DELTA_MAX_MS = 20 * 60 * 1000

function roundTenth(n) {
  return Math.round(Number(n) * 10) / 10
}

function findDeltaRef(current, at) {
  if (!current) return null
  const hist = loadHistory()
  if (!hist.length) return null
  const now = at || Date.now()
  let ref = null
  for (let i = hist.length - 1; i >= 0; i--) {
    const p = hist[i]
    if (p && p.mmol && p.at && now - p.at >= DELTA_MIN_MS) {
      ref = p
      break
    }
  }
  if (!ref) return null
  if (now - ref.at > DELTA_MAX_MS) return null
  return ref
}

/** Calibration knots for the trace: "n=2 5.1:5.6 9.8:9.2". */
function calPtsText(fit) {
  const pts = (fit && fit.pts) || []
  let text = 'n=' + pts.length
  for (let i = 0; i < pts.length; i++) text += ' ' + pts[i].s + ':' + pts[i].r
  return text
}

function trendFor(mmol, at, rate) {
  const hist = trendFromHistory(mmol, at)
  if (rate == null || !Number.isFinite(Number(rate))) return hist
  const arrow = slopeArrow(Number(rate) / MGDL_PER_MMOL, 0, 1)
  return { arrow: arrow || hist.arrow, delta: hist.delta }
}

function slopeArrow(cur, prev, minutes) {
  if (!minutes) return ''
  const slope = ((cur - prev) * MGDL_PER_MMOL) / minutes
  if (slope <= -3.5) return 'down2'
  if (slope <= -2) return 'down'
  if (slope <= -1) return 'down_r'
  if (slope <= 1) return 'flat'
  if (slope <= 2) return 'up_r'
  if (slope <= 3.5) return 'up'
  return 'up2'
}

function trendFromHistory(current, at) {
  const ref = findDeltaRef(current, at)
  if (!ref) return { arrow: '', delta: '' }
  const now = at || Date.now()
  const cur = roundTenth(current)
  const prev = roundTenth(ref.mmol)
  const minutes = Math.max(0.1, (now - ref.at) / 60000)
  const unit = getGlucoseUnit()
  // Difference of the shown values, so the delta matches what the user sees.
  const d = isMgdl(unit) ? (toMgdl(current) - toMgdl(ref.mmol)) / MGDL_PER_MMOL : cur - prev
  const delta = fmtDelta(d, unit) + ' ' + unitLabel(unit) + ' / 5m'
  return { arrow: slopeArrow(cur, prev, minutes), delta: delta }
}

function setText(w, text, color) {
  if (!w) return
  try {
    w.setProperty(prop.MORE, color != null ? { text: text, color: color } : { text: text })
  } catch (e) {}
  try {
    w.setProperty(prop.TEXT, text)
    if (color != null) w.setProperty(prop.COLOR, color)
  } catch (e) {}
}

// Every widget of the detail view (chart screen) is created through
// mkDetail so showFace() can delete the whole view at once.
let detailSink = []

function mkDetail(type, props) {
  const w = createWidget(type, props)
  if (w) detailSink.push(w)
  return w
}

function delDetail(w) {
  if (!w) return
  const i = detailSink.indexOf(w)
  if (i >= 0) detailSink.splice(i, 1)
  try {
    deleteWidget(w)
  } catch (e) {}
}

function replaceTextWidget(oldW, layout, text, color) {
  delDetail(oldW)
  return mkDetail(widget.TEXT, {
    ...layout,
    text: text,
    color: color != null ? color : layout.color
  })
}

function replaceTrendImg(oldW, src) {
  delDetail(oldW)
  if (!src) return null
  return mkDetail(widget.IMG, {
    ...TREND_IMG,
    src: src
  })
}

function staleGrayMs() {
  return staleAfterMs(getSensor())
}
// The chart screen falls back to the watch face after this long untouched.
const FACE_IDLE_MS = 30000

function liveAgeText(at) {
  if (!at) return 'Live'
  const sec = Math.floor((Date.now() - at) / 1000)
  if (sec < 20) return 'Live'
  if (sec < 60) return 'Live · ' + sec + 's ago'
  return 'Live · ' + Math.floor(sec / 60) + 'm ago'
}

function seedHistory(last) {
  if (!last || !last.mmol || last.hasError) return loadHistory()
  const hist = loadHistory()
  if (hist.length) return hist
  return pushHistory(last)
}

const CHART_DRAW_MAX = 240

function pad2(n) {
  return (n < 10 ? '0' : '') + n
}

function fmtClock(at) {
  const d = new Date(at)
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
}

function consumeFreshLaunch() {
  try {
    const app = typeof getApp === 'function' ? getApp() : null
    const g = app && (app.globalData || (app._options && app._options.globalData))
    if (!g) return true
    const fresh = g.freshLaunch !== false
    g.freshLaunch = false
    return fresh
  } catch (e) {
    return true
  }
}

function visibleWindow(points, backMs, windowMs) {
  const tEnd = Date.now() - (backMs || 0)
  const tStart = tEnd - (windowMs || CHART_WINDOWS[0] * 60 * 1000)
  const list = points || []
  const out = []
  for (let i = 0; i < list.length; i++) {
    const p = list[i]
    if (!p || !p.mmol || !p.at) continue
    if (p.at >= tStart && p.at <= tEnd) out.push(p)
  }
  return { list: out, tStart, tEnd }
}

function downsample(list, maxN) {
  if (!list || list.length <= maxN) return list || []
  const out = []
  const last = list.length - 1
  let prev = -1
  for (let i = 0; i < maxN; i++) {
    const idx = Math.round((i * last) / (maxN - 1))
    if (idx === prev) continue
    out.push(list[idx])
    prev = idx
  }
  return out
}

function yAt(mmol, min, max, top, height) {
  const v = Math.max(min, Math.min(max, mmol))
  return top + ((max - v) / (max - min)) * height
}

Page(
  BasePage({
    onInit(params) {
      this.launchParams = params == null ? '' : String(params)
      this.pageClient = null
      this.poll = null
      this.lastAt = 0
      this.lastMmol = 0
      this.lastRawMmol = 0
      this.lastGlucoseText = ''
      this.lastTrendSrc = ''
      this.lastDeltaText = ''
      this.lastClockText = ''
      this.lastHasError = false
      this.lastPaintAt = 0
      this.lastPaintMmol = 0
      this.lastPaintErr = false
      this.lastPaintStale = false
      this.connected = false
      this.prevMmol = 0
      this.lastLog = ''
      this.windowIdx = getChartWindow()
      this.clockW = null
      this.dotW = null
      this.dotHaloW = null
      this.dotColor = 0
      this.unitW = null
      this.deltaW = null
      this.lastDeltaColor = 0
      this.chartBg = null
      this.lastStatusAt = 0
      this.lastClientStatusAt = 0
      this.lastStallRebuildAt = 0
      this.relaunchTimeoutId = 0
      this.relaunchAlarmId = 0
      this.relaunchArmedAt = 0
      this.lastUiAliveWriteAt = 0
      this.uiPaused = false
      this.lastSvcAliveTraceAt = 0
      this.lastSvcRestartAt = 0
      this.lastSvcSeenAt = 0
      this.settingsOpen = false
      this.infoOpen = false
      this.calOpen = false
      this.tfOpen = false
      this.alarmOpen = false
      this.overlayW = []
      this.infoW = []
      this.calW = []
      this.tfW = []
      this.tfChipW = []
      this.alarmW = []
      this.alarmContainer = null
      this.alarmValW = {}
      this.alarmDurW = {}
      this.alarmRepW = {}
      this.alarmSoundW = {}
      this.menuListW = null
      this.settingsPollN = 0
      this.sendingLog = false
      this.chartDirty = false
      this.bleStuckNotedAt = 0
      this.bootUiAt = 0
      this.bootClosedAt = 0
      try {
        const bootLive = loadLiveState()
        this.bootUiAt = (bootLive && bootLive.uiAliveAt) || 0
        this.bootClosedAt = Math.max(
          (bootLive && bootLive.pageClosedAt) || 0,
          (bootLive && bootLive.appClosedAt) || 0
        )
      } catch (e) {}
      // Alarms of the last close that did not open the app: traced in build().
      this.bootAlarmNote = ''
      try {
        const late = loadDexRelaunchAt() ? Math.round((Date.now() - loadDexRelaunchAt()) / 1000) : 0
        if (late > 20) {
          const left = getAllAlarms()
          this.bootAlarmNote = 'relaunch alarm missed: due ' + late + 's ago, ' + ((left && left.length) || 0) + ' left'
        }
      } catch (e) {}
      this.clearRelaunchTimer()
      // The page is open: a Dexcom relaunch alarm from the last close is
      // cancelled above, so the service no longer waits for it.
      try {
        if (loadDexRelaunchAt()) saveDexRelaunchAt(0)
      } catch (e) {}
      this.touchUiAlive()
      try {
        markAppOpen()
      } catch (e) {}
      this.reconcileWithPhone()
      this.restoreCalFromPhone()
      try {
        onGesture({
          callback: (event) => {
            if (event === GESTURE_RIGHT) {
              // The first-start notice must be accepted with its button.
              if (this.noticeOpen) return true
              if (this.tfOpen) {
                this.closeTimeframe()
                return true
              }
              if (this.alarmOpen) {
                this.closeAlarms()
                return true
              }
              if (this.calOpen) {
                this.closeCalibrate()
                return true
              }
              if (this.infoOpen) {
                this.closeInfo()
                return true
              }
              if (this.nearbyOpen) {
                this.closeNearby()
                return true
              }
              if (this.confirmOpen) {
                this.closeConfirm()
                return true
              }
              if (this.settingsOpen) {
                this.closeSettings()
                return true
              }
              if (this.view === 'detail') {
                this.showFace()
                return true
              }
              return false
            }
            return false
          }
        })
      } catch (e) {}
    },

    build() {
      try {
        setStatusBarVisible(false)
      } catch (e) {}
      // Opens on the watch face; a tap on the glucose builds the detail view.
      this.view = 'face'
      this.buildFace()
      try {
        this.battery = new Battery()
        this.onBatteryChange = () => this.paintBattery()
        this.battery.onChange(this.onBatteryChange)
      } catch (e) {
        this.battery = null
      }
      this.paintBattery()
      this.paintLife()
      this.chartBackMs = 0

      const last = loadLastReading()
      const hist = seedHistory(last)
      if (hist.length >= 2) this.prevMmol = hist[hist.length - 2].mmol
      if (last && last.mmol) {
        this.showGlucose(last, false)
        this.setStatus(
          getSessionWanted()
            ? 'Reconnecting…'
            : 'Last reading stored.'
        )
      } else {
        this.drawChart([])
      }
      this.chartDirty = true
      this.ensurePoll()
      const fresh = consumeFreshLaunch()
      const lp = String(this.launchParams || '')
      const fromSvc = lp.indexOf('svc') >= 0
      const fromSelf = lp.indexOf('self') >= 0
      const fromDex = lp.indexOf('dex') >= 0
      try {
        resetTraceSession()
        trace(
          (fresh ? 'launch fresh' : 'launch relaunch') +
            (fromSvc ? ' svc' : fromSelf ? ' self' : fromDex ? ' dex' : '')
        )
        if (this.bootAlarmNote) trace(this.bootAlarmNote)
        if (fresh) traceVersions()
        if (fresh) {
          const now = Date.now()
          const uiAt = this.bootUiAt || 0
          const closedAt = this.bootClosedAt || 0
          const svcAt = loadSvcAliveAt()
          const uiAge = uiAt ? Math.round((now - uiAt) / 1000) : -1
          const closedAge = closedAt ? Math.round((now - closedAt) / 1000) : -1
          const svcAge = svcAt ? Math.round((now - svcAt) / 1000) : -1
          trace(
            'boot gap ui=' +
              uiAge +
              's closed=' +
              closedAge +
              's svc=' +
              svcAge +
              's'
          )
        }
      } catch (e) {}
      if (fresh) this.sweepRelaunchAlarms()
      if (getSessionWanted()) {
        this.resumeSession()
      } else if (getUserStopped()) {
        // Disconnected in Settings: stay off until Connect.
        this.setRelaunch(false)
        this.setStatus('Disconnected · Settings → Connect')
      } else if (fresh && hasStoredScan()) {
        setSessionWanted(true)
        this.resumeSession()
      }
      let accepted = true
      try {
        accepted = getNoticeAccepted()
      } catch (e) {}
      this.paintFace()
      if (!accepted) this.showNotice()
    },

    showNotice() {
      if (this.noticeOpen) return
      this.noticeOpen = true
      // Every tap handler on the main screen ignores taps while this is set.
      this.settingsOpen = true
      this.noticeW = []
      const add = (type, opts) => {
        try {
          const w = createWidget(type, opts)
          if (w) this.noticeW.push(w)
        } catch (e) {}
      }
      add(widget.FILL_RECT, { x: 0, y: 0, w: W, h: H, color: COLORS.bg })
      add(widget.TEXT, NOTICE_TITLE)
      add(widget.TEXT, NOTICE_TEXT)
      add(widget.BUTTON, {
        ...NOTICE_OK_BTN,
        click_func: () => this.closeNotice()
      })
    },

    closeNotice() {
      try {
        setNoticeAccepted(true)
      } catch (e) {}
      const list = this.noticeW || []
      this.noticeW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      this.noticeOpen = false
      this.settingsOpen = false
    },

    /** Face widgets: created once, updated in place, hidden in detail view. */
    buildFace() {
      const now = Date.now()
      const mk = (type, props) => {
        try {
          return createWidget(type, props)
        } catch (e) {
          return null
        }
      }
      this.faceDateW = mk(widget.TEXT, { ...FACE_DATE, text: fmtFaceDate(now) })
      this.faceTimeW = mk(widget.TEXT, { ...FACE_TIME, text: fmtClock(now) })
      this.faceGluW = mk(widget.TEXT, FACE_GLUCOSE)
      this.faceTrendW = mk(widget.IMG, FACE_TREND)
      try {
        if (this.faceTrendW) this.faceTrendW.setProperty(prop.VISIBLE, false)
      } catch (e) {}
      this.faceSubW = mk(widget.TEXT, FACE_SUB)
      this.faceBatBodyW = mk(widget.FILL_RECT, FACE_BAT_BODY)
      this.faceBatCavityW = mk(widget.FILL_RECT, FACE_BAT_CAVITY)
      this.faceBatFillW = mk(widget.FILL_RECT, FACE_BAT_FILL)
      this.faceBatNubW = mk(widget.FILL_RECT, FACE_BAT_NUB)
      this.faceBatPctW = mk(widget.TEXT, FACE_BAT_PCT)
      this.faceLifeW = mk(widget.TEXT, FACE_LIFE_TEXT)
      if (FACE_LIFE_ROUND) {
        this.faceLifeTrackW = mk(widget.ARC, FACE_LIFE_ARC_TRACK)
        this.faceLifeGaugeW = mk(widget.ARC, FACE_LIFE_ARC)
      } else {
        this.faceLifeTrackW = mk(widget.FILL_RECT, FACE_LIFE_BAR_TRACK)
        this.faceLifeGaugeW = mk(widget.FILL_RECT, FACE_LIFE_BAR)
      }
      this.lastLifeKey = ''
      // Created last so it sits on top of the glucose and the arrow.
      const tap = () => {
        if (this.settingsOpen || this.view !== 'face') return
        this.showDetail()
      }
      this.faceTapW = mk(widget.TEXT, { ...FACE_TAP, click_func: tap })
      try {
        if (this.faceTapW && event && this.faceTapW.addEventListener) {
          this.faceTapW.addEventListener(event.CLICK_UP, tap)
        }
      } catch (e) {}
      this.faceW = [
        this.faceDateW,
        this.faceTimeW,
        this.faceGluW,
        this.faceSubW,
        this.faceBatBodyW,
        this.faceBatCavityW,
        this.faceBatFillW,
        this.faceBatNubW,
        this.faceBatPctW,
        this.faceLifeW,
        this.faceLifeTrackW,
        this.faceLifeGaugeW,
        this.faceTapW
      ].filter((w) => !!w)
      this.lastFaceClock = ''
      this.lastFaceArrow = null
    },

    setFaceVisible(on) {
      const list = this.faceW || []
      for (let i = 0; i < list.length; i++) {
        try {
          list[i].setProperty(prop.VISIBLE, !!on)
        } catch (e) {}
      }
      // The arrow has its own visibility (hidden without a trend).
      this.lastFaceArrow = null
      this.lastFaceKey = null
      this.lastLifeKey = ''
      if (!on && this.faceTrendW) {
        try {
          this.faceTrendW.setProperty(prop.VISIBLE, false)
        } catch (e) {}
      }
    },

    /** Text and colours for the current reading, shared by both views. */
    readingView() {
      const mmol = this.lastMmol || 0
      const err = !!this.lastHasError
      const stale = this.isStale()
      const ageMin =
        this.lastAt ? Math.max(0, Math.floor((Date.now() - this.lastAt) / 60000)) : 0
      const zoneColor = err ? COLORS.bad : glucoseColor(mmol)
      const color = stale ? COLORS.muted : zoneColor
      const text = err ? 'err' : fmtGlu(mmol)
      const trend = err || !mmol ? { arrow: '', delta: '' } : trendFor(mmol, this.lastAt, this.lastRate)
      const arrowSrc = trend.arrow ? trendSrc(trend.arrow, trendColorKey(zoneColor)) : ''
      return { mmol, err, stale, ageMin, zoneColor, color, text, trend, arrowSrc }
    },

    paintFace() {
      if (this.view !== 'face' || this.uiPaused) return
      this.paintFaceClock()
      // The 10s poll repaints too; skip when nothing visible changed.
      const ageMin = this.lastAt ? Math.floor((Date.now() - this.lastAt) / 60000) : -1
      const key = [
        this.lastMmol,
        this.lastAt,
        this.lastHasError ? 1 : 0,
        ageMin,
        this.lastLog,
        getSessionWanted() ? 1 : 0,
        getUserStopped() ? 1 : 0
      ].join('|')
      if (key === this.lastFaceKey) return
      this.lastFaceKey = key
      const v = this.readingView()
      // Same zone colours as the chart view: green in range.
      const gluColor = v.color
      const arrow = v.stale ? '' : v.arrowSrc
      const textW = textWidth(v.text, FACE_GLU_SIZE)
      const groupW = textW + (arrow ? FACE_TREND_GAP + FACE_TREND_SIZE : 0)
      const x0 = Math.round((W - groupW) / 2)
      const pad = sp(16)
      try {
        this.faceGluW.setProperty(prop.MORE, {
          x: Math.max(0, x0 - pad),
          y: FACE_GLUCOSE.y,
          w: Math.min(W, textW + pad * 2),
          h: FACE_GLUCOSE.h,
          text: v.text,
          color: gluColor
        })
      } catch (e) {
        setText(this.faceGluW, v.text, gluColor)
      }
      const arrowKey = arrow ? arrow + '@' + (x0 + textW) : ''
      if (this.faceTrendW && arrowKey !== this.lastFaceArrow) {
        this.lastFaceArrow = arrowKey
        const tw = this.faceTrendW
        if (arrow) {
          try {
            tw.setProperty(prop.MORE, {
              x: x0 + textW + FACE_TREND_GAP,
              y: FACE_TREND.y,
              w: FACE_TREND_SIZE,
              h: FACE_TREND_SIZE,
              src: arrow
            })
          } catch (e) {}
          try {
            if (prop.SRC != null) tw.setProperty(prop.SRC, arrow)
          } catch (e) {}
        }
        try {
          tw.setProperty(prop.VISIBLE, !!arrow)
        } catch (e) {}
      }
      const sub = this.faceSubText(v)
      this.paintFaceSub(sub.text, sub.color)
    },

    /** Delta line at full size; long status text shrinks until it fits. */
    paintFaceSub(text, color) {
      let size = FACE_SUB_SIZE
      while (size > FACE_SUB_MIN_SIZE && textWidth(text, size) > FACE_SUB.w) size -= sp(2)
      if (this.faceSubW && size !== this.lastFaceSubSize) {
        try {
          this.faceSubW.setProperty(prop.MORE, { text_size: size })
          this.lastFaceSubSize = size
        } catch (e) {}
      }
      setText(this.faceSubW, text, color)
    },

    faceSubText(v) {
      const status = String(this.lastLog || '').split('\n')[0]
      if (!getSessionWanted()) {
        if (getUserStopped()) return { text: 'Disconnected', color: COLORS.muted }
        if (!v.mmol) return { text: status || 'Not connected', color: COLORS.muted }
      }
      if (v.err) return { text: 'Sensor error', color: COLORS.warn }
      if (!v.mmol) return { text: status || 'Connecting…', color: COLORS.muted }
      if (v.stale) {
        const age = v.ageMin + 'm ago'
        const why = status && status.indexOf('Live') !== 0 ? '  ·  ' + status : ''
        return { text: age + why, color: COLORS.warn }
      }
      const delta = String((v.trend && v.trend.delta) || '').split(' ')[0]
      const age = v.ageMin < 1 ? 'now' : v.ageMin + ' min'
      return { text: delta ? delta + '  ·  ' + age : age, color: COLORS.muted }
    },

    paintFaceClock() {
      const now = Date.now()
      const text = fmtClock(now)
      if (text === this.lastFaceClock) return
      this.lastFaceClock = text
      setText(this.faceTimeW, text)
      setText(this.faceDateW, fmtFaceDate(now))
    },

    /** Face → detail: build the chart screen on top of the hidden face. */
    showDetail() {
      if (this.view === 'detail') return
      try {
        trace('view detail')
      } catch (e) {}
      this.view = 'detail'
      this.setFaceVisible(false)
      this.buildDetail()
      this.lastBatteryKey = ''
      this.paintBattery()
      this.refreshGlance()
      this.updateStatusDot()
      if (!this.lastMmol) {
        try {
          this.statusW.setProperty(prop.VISIBLE, true)
        } catch (e) {}
        setText(this.statusW, this.lastLog || STATUS.text)
      }
      this.armFaceTimer()
    },

    /** Detail → face: delete the whole detail view and show the face. */
    showFace() {
      if (this.view === 'face') return
      try {
        trace('view face')
      } catch (e) {}
      this.view = 'face'
      this.clearFaceTimer()
      this.destroyDetail()
      this.setFaceVisible(true)
      this.lastFaceClock = ''
      this.lastBatteryKey = ''
      this.paintBattery()
      this.paintLife()
      this.paintFace()
    },

    buildDetail() {
      detailSink = []
      this.clockW = mkDetail(widget.TEXT, { ...CLOCK, text: fmtClock(Date.now()) })
      this.lastClockText = fmtClock(Date.now())
      this.batteryBodyW = mkDetail(widget.FILL_RECT, BATTERY_BODY)
      this.batteryCavityW = mkDetail(widget.FILL_RECT, BATTERY_CAVITY)
      this.batteryLevelW = mkDetail(widget.FILL_RECT, BATTERY_FILL)
      this.batteryNubW = mkDetail(widget.FILL_RECT, BATTERY_NUB)
      this.batteryPctW = mkDetail(widget.TEXT, BATTERY_PCT)
      this.glucoseW = mkDetail(widget.TEXT, GLUCOSE)
      this.trendW = null
      this.unitW = mkDetail(widget.TEXT, {
        ...UNIT_FALLBACK,
        text: isMgdl(getGlucoseUnit()) ? 'mg/dL' : UNIT_FALLBACK.text
      })
      this.deltaW = mkDetail(widget.TEXT, DELTA)
      this.initChart()
      this.statusW = mkDetail(widget.TEXT, STATUS)
      this.glanceTap = null
      this.raiseGlanceTap()
      const tapGear = () => {
        if (this.settingsOpen || this.view !== 'detail') return
        this.openSettings()
      }
      this.gearTap = mkDetail(widget.TEXT, { ...GEAR_TAP, click_func: tapGear })
      try {
        if (this.gearTap && event && this.gearTap.addEventListener) {
          this.gearTap.addEventListener(event.CLICK_UP, tapGear)
        }
      } catch (e) {}
      this.gearBtn = mkDetail(widget.IMG, { ...GEAR_IMG, click_func: tapGear })
      try {
        if (this.gearBtn && event && this.gearBtn.addEventListener) {
          this.gearBtn.addEventListener(event.CLICK_UP, tapGear)
        }
      } catch (e) {}
      // Force a full repaint into the new widgets.
      this.lastPaintAt = 0
      this.lastPaintMmol = null
      this.lastGlucoseText = null
      this.lastTrendSrc = null
      this.lastDeltaText = null
      this.lastDeltaColor = null
      this.dotColor = 0
      this.chartDirty = false
    },

    /** Tapping the glucose on the chart screen returns to the watch face. */
    onGlanceTap() {
      if (this.settingsOpen || this.view !== 'detail') return
      this.showFace()
    },

    /**
     * (Re)creates the transparent glucose tap layer as the top-most widget.
     * The glucose, arrow and delta widgets are recreated on repaint and
     * would otherwise sit above it and swallow the tap.
     */
    raiseGlanceTap() {
      if (this.view !== 'detail') return
      delDetail(this.glanceTap)
      const back = () => this.onGlanceTap()
      this.glanceTap = mkDetail(widget.TEXT, { ...GLANCE_TAP, click_func: back })
      try {
        if (this.glanceTap && event && this.glanceTap.addEventListener) {
          this.glanceTap.addEventListener(event.CLICK_UP, back)
        }
      } catch (e) {}
    },

    armFaceTimer() {
      this.clearFaceTimer()
      if (this.view !== 'detail') return
      this.faceTimer = setTimeout(() => {
        this.faceTimer = null
        if (this.view !== 'detail' || this.settingsOpen || this.noticeOpen || this.uiPaused) return
        try {
          trace('face idle')
        } catch (e) {}
        this.showFace()
      }, FACE_IDLE_MS)
    },

    clearFaceTimer() {
      if (this.faceTimer) {
        try {
          clearTimeout(this.faceTimer)
        } catch (e) {}
        this.faceTimer = null
      }
    },

    destroyDetail() {
      const list = detailSink
      detailSink = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      this.clockW = null
      this.batteryBodyW = null
      this.batteryCavityW = null
      this.batteryLevelW = null
      this.batteryNubW = null
      this.batteryPctW = null
      this.glucoseW = null
      this.trendW = null
      this.unitW = null
      this.deltaW = null
      this.statusW = null
      this.glanceTap = null
      this.gearTap = null
      this.gearBtn = null
      this.dotW = null
      this.dotHaloW = null
      this.chartC = null
      this.chartBg = null
      this.chartBorderW = null
      this.chartBars = []
      this.scaleLabels = []
      this.axisLabels = []
    },

    ensurePoll() {
      if (this.poll) return
      this.poll = every(10000, () => this.syncFromStore())
    },

    onResume() {
      this.uiPaused = false
      try {
        trace('ui resume')
      } catch (e) {}
      // A Dexcom bond step waits for the user while a pairing popup is up.
      try {
        if (this.pageClient && this.pageClient.uiPaused) this.pageClient.uiPaused(false)
      } catch (e) {}
      try {
        markPopupPause(false)
      } catch (e) {}
      this.touchUiAlive()
      this.ensurePoll()
      // The screen was off: always come back on the watch face. The
      // first-start notice stays until it is accepted.
      if (this.faceOnResume && !this.noticeOpen) {
        this.faceOnResume = false
        if (this.settingsOpen) this.closeSettings()
        this.showFace()
      }
      // setTimeout may freeze with the screen off; restart the idle countdown.
      if (this.view === 'detail' && !this.settingsOpen) this.armFaceTimer()
      this.updateClock()
      this.updateStatusDot()
      this.refreshGlance()
      // Not while Sync has the sensor link parked for the phone hand-off.
      if (getSessionWanted() && !this.pageClient && !this.syncing) this.resumeSession()
      // A popup froze the client's timers: the planned scan is overdue, so
      // start it now instead of waiting for a late timer or a relaunch.
      try {
        const c = this.pageClient
        const due = c && c.kind === 'dexcom' && c.retryDueAt ? c.retryDueAt() : 0
        if (due && Date.now() > due && !this.syncing && c.kick) {
          trace('resume: scan overdue ' + Math.round((Date.now() - due) / 1000) + 's, kick')
          c.kick()
        }
      } catch (e) {}
    },

    onPause() {
      this.uiPaused = true
      let late = false
      try {
        if (this.pageClient && this.pageClient.uiPaused) late = !!this.pageClient.uiPaused(true)
      } catch (e) {}
      // A pairing popup (after the sensor hung up, or while connecting or
      // linked) freezes this page until it is closed; the service then asks the user to close it.
      if (late) {
        try {
          markPopupPause(true)
        } catch (e) {}
      }
      this.clearFaceTimer()
      if (this.view !== 'face' || this.settingsOpen) this.faceOnResume = true
      try {
        trace('ui pause view=' + (this.view || '?') + (this.settingsOpen ? ' settings' : ''))
      } catch (e) {}
      this.touchUiAlive()
      cancelEvery(this.poll)
      this.poll = null
      try {
        flushTrace()
      } catch (e) {}
    },

    onDestroy() {
      holdScreen(false)
      if (this.syncWatchdog) {
        clearTimeout(this.syncWatchdog)
        this.syncWatchdog = null
      }
      if (this.syncRefreshTimer) {
        clearTimeout(this.syncRefreshTimer)
        this.syncRefreshTimer = null
      }
      this.clearFaceTimer()
      try {
        if (this.battery && this.onBatteryChange) this.battery.offChange(this.onBatteryChange)
      } catch (e) {}
      try {
        const c = this.pageClient
        const linked = !!(c && c.isLinked && c.isLinked())
        const at = c && c.lastPacketAt ? c.lastPacketAt() : 0
        trace(
          'page destroy linked=' +
            (linked ? 1 : 0) +
            ' age=' +
            (at ? Math.round((Date.now() - at) / 1000) : -1) +
            's'
        )
      } catch (e) {}
      // Dexcom only (Libre keeps its held client, as in 1.8.6). Not while a
      // pause waits for Connect or a Sync: the client then plans nothing.
      try {
        const c = this.pageClient
        if (
          c &&
          c.kind === 'dexcom' &&
          getSessionWanted() &&
          ((c.isBusy && c.isBusy()) || (c.retryDueAt && c.retryDueAt() > 0))
        ) {
          this.armDexRelaunchAlarm()
        }
      } catch (e) {}
      try {
        flushTrace()
      } catch (e) {}
      if (getSessionWanted()) {
        try {
          markPageClosed()
        } catch (e) {}
      }
      cancelEvery(this.poll)
      this.poll = null
      let live = false
      if (this.pageClient) {
        try {
          live =
            (this.pageClient.isLinked && this.pageClient.isLinked()) ||
            (this.pageClient.hadLive && this.pageClient.hadLive())
        } catch (e) {}
      }
      if (!this.pageClient) return
      // A Dexcom client is never kept for the next page. One created by a
      // closed page stalls every queued Bluetooth write for the 5 s queue
      // timeout (23:21–00:16: 3535 on after 5 s, 02 → 03 in 7 s, the 04 sent
      // after the sensor hung up). A fresh client from the new page reads
      // normally; the key, bond and advert phase live in files.
      const dexcom = this.pageClient.kind === 'dexcom'
      if (getSessionWanted()) {
        this.pageClient.setHooks({})
        this.pageClient.detach()
        if (live && !dexcom) {
          holdClient(this.pageClient)
        } else {
          try {
            if (this.pageClient.park) this.pageClient.park()
          } catch (e) {}
          clearHeldClient()
          setNeedsForceResume(true)
        }
      } else {
        this.pageClient.release()
        clearHeldClient()
      }
      this.pageClient = null
    },

    onCall(req) {
      if (req && req.method === 'REPORT_SCAN') {
        // Load from watch, tapped in the Zepp settings.
        trace('phone asks for watch scan')
        this.pushScanToPhone(true)
        return
      }
      if (req && req.method === 'APPLY_SCAN' && req.params && req.params.json) {
        // A Dexcom entry saved in the Zepp settings is an explicit retry.
        if (dexcomFormOf(req.params.json)) {
          trace('zepp form applied')
          clearDexcomPauses()
        }
        if (this.settingsOpen) {
          this.applySettingsIncoming(req.params.json, 'Zepp paste', false)
        } else {
          this.applyIncomingJson(req.params.json, true)
        }
      }
    },

    /**
     * Phone messaging shares the one BLE radio with the sensor link, and the
     * side service may block on its localhost fetch. Never do this around a
     * connect: a scan already on the watch is pulled by the settings button.
     */
    pullScanFromPhone() {
      if (!this.request) return
      if (getSessionWanted()) return
      this.request({ method: 'GET_SCAN_JSON' })
        .then((reply) => {
          const json = reply && reply.json
          if (json) this.applyIncomingJson(json, true)
        })
        .catch(() => {})
    },

    /**
     * One request to the side service with a deadline. Rejects on timeout,
     * on a messaging error, or when there is no phone link at all.
     */
    askSideService(method, params, ms) {
      return new Promise((resolve, reject) => {
        if (!this.request) {
          reject(new Error('no phone link'))
          return
        }
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          reject(new Error('timeout'))
        }, ms || 5000)
        try {
          this.request({ method: method, params: params || {} })
            .then((reply) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              resolve(reply)
            })
            .catch((e) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              reject(e instanceof Error ? e : new Error(String((e && (e.message || e.code)) || e)))
            })
        } catch (e) {
          if (settled) return
          settled = true
          clearTimeout(timer)
          reject(e)
        }
      })
    },

    /**
     * Tell the phone which sensor the watch uses, so Zepp settings show it
     * (a scan from AmazCGM for Android over Bluetooth never passes there).
     * Resolves with the side service's reply, or null. The phone side often
     * does not answer (iOS), so this is tried again on every Sync, Send log
     * and phone request until one report got a reply on this page.
     */
    pushScanToPhone(force) {
      if (!this.request) return Promise.resolve(null)
      if (this.scanReportBusy) return Promise.resolve(null)
      let json = ''
      let fingerprint = ''
      let appliedAt = 0
      try {
        json = getStoredScanText()
        const sensor = getSensor()
        fingerprint = scanFingerprint(sensor)
        appliedAt = Number(sensor && sensor.appliedAt) || 0
      } catch (e) {}
      if (!json || !fingerprint) return Promise.resolve(null)
      if (!force && this.scanReportedFp === fingerprint) return Promise.resolve({ skipped: true })
      this.scanReportBusy = true
      return this.askSideService('PUT_WATCH_SCAN', { json, fingerprint, appliedAt }, 10000)
        .then((reply) => {
          this.scanReportBusy = false
          if (!reply) {
            trace('watch scan to phone failed no reply')
            return null
          }
          this.scanReportedFp = fingerprint
          trace('watch scan to phone ' + (reply.phoneNewer ? 'phone newer' : reply.mirrored ? 'mirrored' : 'kept'))
          return reply
        })
        .catch((e) => {
          this.scanReportBusy = false
          trace('watch scan to phone failed ' + ((e && e.message) || '?'))
          return null
        })
    },

    /**
     * On open: report the watch's sensor first. The phone's scan is pulled
     * only when the user entered it after the watch got its sensor, so an
     * older phone scan never replaces one that came over Bluetooth.
     */
    reconcileWithPhone() {
      if (!this.request) return
      if (!getStoredScanText()) {
        this.pullScanFromPhone()
        return
      }
      this.pushScanToPhone().then((reply) => {
        if (!reply || reply.phoneNewer) this.pullScanFromPhone()
      })
    },

    pushCalToPhone() {
      if (!this.request) return
      try {
        this.request({
          method: 'PUT_CAL',
          params: { json: exportUserCalJson() }
        }).catch(() => {})
      } catch (e) {}
    },

    restoreCalFromPhone() {
      if (!this.request) return
      if (getCalPoints().length) return
      this.request({ method: 'GET_CAL' })
        .then((reply) => {
          const json = reply && reply.json
          if (!json) return
          const n = importUserCalJson(json)
          if (n <= 0) return
          showToast({ text: 'Calibration restored' })
        })
        .catch(() => {})
    },

    applyIncomingJson(text, fromCompanion) {
      try {
        if (fromCompanion) {
          const phoneFp = scanFingerprintFromText(text)
          if (phoneFp && phoneFp === scanFingerprint(getSensor())) {
            try {
              if (updateCalibration(parseScanJson(text).calibration)) {
                this.setStatus('Calibration applied')
              }
            } catch (e) {}
            return
          }
        }
        const sensor = fromCompanion
          ? applyCompanionScanJson(text)
          : applyScanJsonIfNew(text)
        this.pushScanToPhone()
        this.setStatus(
          isDexcomSensor(sensor)
            ? 'Applied ' + sensorTag(sensor)
            : 'Applied code ' +
                sensor.unlockCode +
                ' · count ' +
                getUnlockCount() +
                '\n' +
                sensor.patchInfoHex
        )
      } catch (e) {
        this.setStatus((e && e.message) || 'Invalid scan JSON')
      }
    },

    /** Dexcom curve maths waits while the user is in the menu (taps stay quick). */
    holdSensorMaths(on) {
      try {
        if (this.pageClient && this.pageClient.holdMaths) this.pageClient.holdMaths(!!on)
      } catch (e) {}
    },

    openSettings() {
      if (this.settingsOpen) return
      this.settingsOpen = true
      this.holdSensorMaths(true)
      this.clearFaceTimer()
      this.overlayW = []
      const add = (w) => {
        if (w) this.overlayW.push(w)
        return w
      }
      try {
        add(
          createWidget(widget.FILL_RECT, {
            x: 0,
            y: 0,
            w: W,
            h: H,
            color: COLORS.bg
          })
        )
      } catch (e) {}
      add(createWidget(widget.TEXT, SETTINGS_TITLE))
      this.menuListW = null
      this.showSettingsMenu()
    },

    /**
     * A scrolling list of rows that light up while pressed. SCROLL_LIST has
     * no pressed state, so each row is a FILL_RECT + two TEXTs with a
     * transparent TEXT on top that takes the touch.
     */
    buildRowList(items, onClick) {
      const list = { container: null, rows: [], ids: [] }
      try {
        list.container = createWidget(widget.VIEW_CONTAINER, {
          x: MENU_LIST.x,
          y: MENU_LIST.y,
          w: MENU_LIST.w,
          h: MENU_LIST.h,
          scroll_enable: true,
          scroll_frame_func: (info) => {
            // A real scroll (offset moved) after the finger went down makes
            // it a drag. Without yoffset the move distance check decides.
            const off = info && info.yoffset != null ? Number(info.yoffset) : NaN
            if (!Number.isFinite(off)) return
            if (list.lastOffset != null && Math.abs(off - list.lastOffset) > 2) {
              list.scrolledAt = Date.now()
            }
            list.lastOffset = off
          }
        })
      } catch (e) {
        list.container = null
      }
      const c = list.container
      const make = (type, props) =>
        c && c.createWidget ? c.createWidget(type, props) : createWidget(type, props)
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        const g = menuRow(i, item.tone)
        const row = {
          bg: null,
          label: null,
          sub: null,
          geom: g.bg,
          normalColor: g.normalColor,
          pressColor: g.pressColor
        }
        try {
          row.bg = make(widget.FILL_RECT, g.bg)
          if (item.single) {
            row.label = make(widget.TEXT, { ...g.single, text: item.label })
          } else {
            row.label = make(widget.TEXT, { ...g.label, text: item.label })
            row.sub = make(widget.TEXT, { ...g.sub, text: item.sub || '' })
          }
          const hit = make(widget.TEXT, g.hit)
          this.bindRowPress(list, row, hit, () => onClick(item, i))
        } catch (e) {}
        list.rows.push(row)
        list.ids.push(item.id || '')
      }
      try {
        // Sets the scroll height and keeps the last row clear of a round edge.
        make(widget.FILL_RECT, {
          x: 0,
          y: menuContentH(items.length) - 1,
          w: 1,
          h: 1,
          color: COLORS.bg
        })
      } catch (e) {}
      return list
    },

    paintRow(row, color) {
      if (!row || !row.bg) return
      try {
        row.bg.setProperty(prop.MORE, { ...row.geom, color: color })
      } catch (e) {}
    },

    bindRowPress(list, row, hit, action) {
      if (!hit || !hit.addEventListener || !event) return
      let downAt = 0
      let downX = 0
      let downY = 0
      // CLICK_DOWN also starts every scroll drag, so nothing is painted
      // here: the row lights up only once a release proves it was a tap.
      hit.addEventListener(event.CLICK_DOWN, (info) => {
        downAt = Date.now()
        downX = info && info.x != null ? Number(info.x) : 0
        downY = info && info.y != null ? Number(info.y) : 0
      })
      if (event.MOVE_OUT != null) {
        hit.addEventListener(event.MOVE_OUT, () => {
          downAt = 0
        })
      }
      hit.addEventListener(event.CLICK_UP, (info) => {
        const at = downAt
        downAt = 0
        const x = info && info.x != null ? Number(info.x) : downX
        const y = info && info.y != null ? Number(info.y) : downY
        const moved = Math.abs(x - downX) > TAP_SLOP || Math.abs(y - downY) > TAP_SLOP
        const dragged = !at || moved || (list.scrolledAt || 0) >= at
        if (dragged || this.rowTapTimer) return
        // A tap: flash the press colour, then act. The delay also keeps the
        // list from being deleted inside its own touch callback.
        this.paintRow(row, row.pressColor)
        this.rowTapTimer = setTimeout(() => {
          this.rowTapTimer = null
          this.paintRow(row, row.normalColor)
          action()
        }, 150)
      })
    },

    deleteRowList(list) {
      if (!list || !list.container) return
      const w = list.container
      list.container = null
      const all = this.overlayW || []
      const idx = all.indexOf(w)
      if (idx >= 0) all.splice(idx, 1)
      try {
        deleteWidget(w)
      } catch (e) {}
    },

    hideSettingsMenu() {
      const list = this.menuListW
      if (!list) return
      this.menuListW = null
      this.deleteRowList(list)
    },

    menuItemsData() {
      const sensor = getSensor()
      const serial = String((sensor && sensor.serial) || '').trim()
      const winH = Math.round(this.chartWindowMin() / 60)
      const alarms = getAlarms()
      const fit = getCalFit()
      const sessionOn = getSessionWanted()
      const linkState = this.syncing
        ? 'Paused for sync'
        : this.connected
          ? this.lastMmol && !this.isStale()
            ? 'Live'
            : 'Linked'
          : 'Connecting'
      return buildMenuItems({
        sessionOn: sessionOn,
        linkSub: linkState + (serial ? ' · ' + serial : ''),
        connectSub: hasStoredScan()
          ? (serial || 'Stored sensor') + ' · tap to connect'
          : 'No sensor · sync first',
        syncSub:
          this.syncState && (this.syncing || Date.now() - (this.syncStateAt || 0) < SYNC_STATE_KEEP_MS)
            ? this.syncState
            : serial
              ? serial
              : 'Bluetooth from AmazCGM for Android',
        rangeSub: winH + ' hours',
        alarmsSub:
          fmtGlu(alarms.low.mmol) + ' – ' + fmtGlu(alarms.high.mmol) + ' ' + unitLabel(getGlucoseUnit()),
        unitLabel: 'Units - ' + unitLabel(getGlucoseUnit()),
        calSub: fit && fit.n > 0 ? 'Active · n=' + fit.n : 'Blood glucose ref',
        infoSub: serial ? serial + ' · #' + getUnlockCount() : 'Sensor & status',
        logSub:
          this.logState && (this.sendingLog || Date.now() - (this.logStateAt || 0) < SYNC_STATE_KEEP_MS)
            ? this.logState
            : '',
        nearbySub: this.lastSyncStats
          ? this.lastSyncStats.adverts + ' seen by the last sync'
          : 'Seen by the last sync'
      })
    },

    showSettingsMenu() {
      if (!this.settingsOpen || this.menuListW) return
      if (
        this.tfOpen ||
        this.alarmOpen ||
        this.infoOpen ||
        this.calOpen ||
        this.nearbyOpen ||
        this.logOpen ||
        this.confirmOpen
      ) {
        return
      }
      try {
        const list = this.buildRowList(this.menuItemsData(), (item) => this.onMenuClick(item.id))
        this.menuListW = list
        if (list.container && this.overlayW) this.overlayW.push(list.container)
      } catch (e) {}
    },

    /** Show sync progress as the "Sync from phone" subtitle. */
    setSyncState(text) {
      this.syncState = text || ''
      this.syncStateAt = Date.now()
      this.refreshMenu()
    },

    /**
     * Update the menu subtitles in place (keeps the scroll position). The
     * list is rebuilt only when its rows change (Connect ↔ Disconnect).
     */
    refreshMenu() {
      if (this.syncRefreshTimer) return
      const wait = Math.max(0, 1000 - (Date.now() - (this.syncRefreshAt || 0)))
      // Never rebuild the list inside its own touch callback.
      this.syncRefreshTimer = setTimeout(() => {
        this.syncRefreshTimer = null
        this.syncRefreshAt = Date.now()
        const list = this.menuListW
        if (!this.settingsOpen || !list) return
        try {
          const items = this.menuItemsData()
          const same =
            items.length === list.ids.length &&
            items.every((it, i) => (it.id || '') === list.ids[i])
          if (!same) {
            this.hideSettingsMenu()
            this.showSettingsMenu()
            return
          }
          for (let i = 0; i < items.length; i++) {
            const row = list.rows[i]
            if (row && row.label) row.label.setProperty(prop.TEXT, items[i].label || '')
            if (row && row.sub) row.sub.setProperty(prop.TEXT, items[i].sub || '')
          }
        } catch (e) {}
      }, Math.max(50, wait))
    },

    onMenuClick(id) {
      try {
        trace('menu ' + id + ' tap')
      } catch (e) {}
      if (id === 'disconnect') this.openConfirm()
      else if (id === 'connect') this.connectSensor()
      else if (id === 'sync') this.syncFromScanner()
      else if (id === 'range') this.openTimeframe()
      else if (id === 'alarms') this.openAlarms()
      else if (id === 'units') this.toggleUnit()
      else if (id === 'cal') this.openCalibrate()
      else if (id === 'info') this.openInfo()
      else if (id === 'log') this.sendLog()
      else if (id === 'viewlog') this.openLogView()
      else if (id === 'dexcom-spike') {
        try {
          push({ url: 'page/dexcom-spike' })
        } catch (e) {}
      }
      else if (id === 'nearby') this.openNearby()
      else if (id === 'back') this.closeSettings()
    },

    /** mmol/L <-> mg/dL. Values stay stored in mmol; only the display changes. */
    toggleUnit() {
      const next = setGlucoseUnit(isMgdl(getGlucoseUnit()) ? UNIT_MMOL : UNIT_MGDL)
      showToast({ text: 'Units: ' + unitLabel(next) })
      // Force both views to repaint their text in the new unit.
      this.lastFaceKey = null
      this.lastPaintAt = null
      this.lastPaintMmol = null
      this.lastGlucoseText = null
      this.lastDeltaText = null
      this.chartDirty = true
      this.refreshMenu()
    },

    /** Devices the last sync saw, for diagnosing "Not found" without a log. */
    openNearby() {
      if (this.nearbyOpen) return
      this.hideSettingsMenu()
      this.nearbyOpen = true
      try {
        const sample = (this.lastSyncStats && this.lastSyncStats.sample) || []
        this.nearbyW = this.buildRowList(nearbyItems(sample), () => this.closeNearby())
        if (this.nearbyW.container && this.overlayW) this.overlayW.push(this.nearbyW.container)
      } catch (e) {
        this.nearbyOpen = false
        this.showSettingsMenu()
      }
    },

    closeNearby() {
      if (!this.nearbyOpen) return
      this.nearbyOpen = false
      const list = this.nearbyW
      this.nearbyW = null
      this.deleteRowList(list)
      this.showSettingsMenu()
    },

    /** "Disconnect?" screen: the stop is sticky, so ask first. */
    openConfirm() {
      if (this.confirmOpen) return
      this.hideSettingsMenu()
      this.confirmOpen = true
      this.confirmW = []
      const add = (type, opts) => {
        try {
          const w = createWidget(type, opts)
          if (w) this.confirmW.push(w)
        } catch (e) {}
      }
      add(widget.FILL_RECT, { x: 0, y: 0, w: W, h: H, color: COLORS.bg })
      add(widget.TEXT, CONFIRM_TITLE)
      add(widget.TEXT, CONFIRM_TEXT)
      add(widget.BUTTON, {
        ...CONFIRM_OK_BTN,
        click_func: () => {
          // Let the press colour show, then tear the screen down.
          setTimeout(() => {
            this.closeConfirm(false)
            this.disconnectSensor()
            this.showSettingsMenu()
          }, 80)
        }
      })
      add(widget.BUTTON, {
        ...CONFIRM_CANCEL_BTN,
        click_func: () => setTimeout(() => this.closeConfirm(), 80)
      })
    },

    closeConfirm(restoreMenu) {
      if (!this.confirmOpen) return
      this.confirmOpen = false
      const list = this.confirmW || []
      this.confirmW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      if (restoreMenu !== false) this.showSettingsMenu()
    },

    /**
     * Stop the sensor session for good: BLE link, watchdog, relaunch alarms,
     * wake relaunch and the background service. Stays off until Connect.
     */
    disconnectSensor() {
      try {
        trace('user disconnect')
      } catch (e) {}
      if (this.syncing) {
        this.syncResume = false
        this.endSync()
      }
      setUserStopped(true)
      setSessionWanted(false)
      const client = this.pageClient || getHeldClient()
      this.pageClient = null
      clearHeldClient()
      if (client) {
        try {
          if (client.stop) client.stop()
          else client.disconnect()
        } catch (e) {
          try {
            trace('stop threw ' + ((e && e.message) || ''))
          } catch (e2) {}
        }
      }
      setNeedsForceResume(false)
      this.setRelaunch(false)
      relaxPageAwake()
      this.clearRelaunchTimer()
      this.sweepRelaunchAlarms()
      stopSensorService().then(
        () => {
          try {
            trace('svc stopped by user')
          } catch (e) {}
        },
        () => {}
      )
      this.setConnected(false)
      this.setStatus('Disconnected')
      showToast({ text: 'Disconnected' })
      try {
        flushTrace()
      } catch (e) {}
    },

    /** Start the session with the stored sensor (current or newly synced). */
    connectSensor() {
      if (!hasStoredScan()) {
        showToast({ text: 'No sensor · Sync from phone first' })
        return
      }
      if (this.syncing) {
        showToast({ text: 'Sync running · wait' })
        return
      }
      try {
        trace('user connect')
      } catch (e) {}
      setUserStopped(false)
      // Connect is an explicit retry: lift a rejected-code / rejected-key pause,
      // and allow pairing again when the bonded key is gone (rebond).
      clearDexcomPauses(true)
      releaseWatchBond()
      const old = this.pageClient || getHeldClient()
      this.pageClient = null
      clearHeldClient()
      if (old) {
        try {
          if (old.park) old.park()
        } catch (e) {}
      }
      showToast({ text: 'Connecting…' })
      this.resumeSession()
      this.refreshMenu()
    },


    openAlarms() {
      if (this.alarmOpen) return
      this.hideSettingsMenu()
      this.alarmOpen = true
      this.alarmW = []
      this.alarmValW = {}
      this.alarmDurW = {}
      this.alarmRepW = {}
      this.alarmSoundW = {}
      this.alarmContainer = null
      const add = (w) => {
        if (w) this.alarmW.push(w)
        return w
      }
      try {
        add(
          createWidget(widget.FILL_RECT, {
            x: 0,
            y: 0,
            w: W,
            h: H,
            color: COLORS.bg
          })
        )
      } catch (e) {}
      try {
        this.alarmContainer = add(
          createWidget(widget.VIEW_CONTAINER, {
            x: 0,
            y: 0,
            w: W,
            h: H,
            scroll_enable: true
          })
        )
      } catch (e) {}
      const make = (type, props) => {
        if (this.alarmContainer && this.alarmContainer.createWidget) {
          return this.alarmContainer.createWidget(type, props)
        }
        return createWidget(type, props)
      }
      make(widget.TEXT, ALARM_TITLE)
      this.buildAlarmSection(make, 'low', ALARM_LOW)
      this.buildAlarmSection(make, 'high', ALARM_HIGH)
      make(widget.BUTTON, {
        ...ALARM_TEST_BTN,
        click_func: () => {
          // The longer of the two alarm durations, so the user hears their setting.
          const a = getAlarms()
          const sec = Math.max(Number(a.low.duration) || 0, Number(a.high.duration) || 0) || 2
          showToast({ text: 'Playing test sound ' + sec + 's' })
          playTestAlert(sec)
        }
      })
      make(widget.BUTTON, {
        ...ALARM_BACK_BTN,
        click_func: () => {
          stopAlertAudio()
          this.closeAlarms()
        }
      })
      try {
        make(widget.FILL_RECT, {
          x: 0,
          y: ALARM_CONTENT_H - 1,
          w: 1,
          h: 1,
          color: COLORS.bg
        })
      } catch (e) {}
    },

    buildAlarmSection(make, key, layout) {
      const a = getAlarms()[key]
      make(widget.TEXT, layout.label)
      this.alarmValW[key] = make(widget.TEXT, {
        ...layout.value,
        text: fmtGlu(a.mmol)
      })
      const deltas = stepDeltas(getGlucoseUnit())
      for (let i = 0; i < layout.steps.length; i++) {
        const delta = deltas[i]
        make(widget.BUTTON, {
          ...layout.steps[i],
          text: fmtStep(delta),
          delta: delta,
          click_func: () => this.stepAlarmMmol(key, delta)
        })
      }
      this.alarmSoundW[key] = this.createAlarmSoundBtn(make, key, layout.sound, !!a.sound)
      make(widget.BUTTON, {
        ...layout.durMinus,
        click_func: () => this.stepAlarmDuration(key, -1)
      })
      this.alarmDurW[key] = make(widget.TEXT, {
        ...layout.durText,
        text: alarmDurationText(a.duration)
      })
      make(widget.BUTTON, {
        ...layout.durPlus,
        click_func: () => this.stepAlarmDuration(key, 1)
      })
      make(widget.BUTTON, {
        ...layout.repMinus,
        click_func: () => this.stepAlarmRepeat(key, -1)
      })
      this.alarmRepW[key] = make(widget.TEXT, {
        ...layout.repText,
        text: alarmRepeatText(a.repeat)
      })
      make(widget.BUTTON, {
        ...layout.repPlus,
        click_func: () => this.stepAlarmRepeat(key, 1)
      })
    },

    createAlarmSoundBtn(make, key, layout, soundOn) {
      return make(widget.BUTTON, {
        ...layout,
        ...(soundOn ? CHIP_ON : CHIP_OFF),
        text: soundOn ? 'Sound On' : 'Sound Off',
        click_func: () => this.toggleAlarmSound(key)
      })
    },

    alarmMake() {
      if (this.alarmContainer && this.alarmContainer.createWidget) {
        return (type, props) => this.alarmContainer.createWidget(type, props)
      }
      return createWidget
    },

    stepAlarmMmol(key, delta) {
      const cur = getAlarms()[key]
      const next = {}
      next[key] = { mmol: stepGlucose(cur.mmol, delta, getGlucoseUnit()) }
      const alarms = setAlarms(next)
      if (alarms[key].mmol === cur.mmol) showToast({ text: 'Limit reached' })
      const keys = ['low', 'high']
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]
        try {
          if (this.alarmValW && this.alarmValW[k]) {
            this.alarmValW[k].setProperty(prop.TEXT, fmtGlu(alarms[k].mmol))
          }
        } catch (e) {}
      }
    },

    toggleAlarmSound(key) {
      if (this.soundToggleTimer) return
      const cur = getAlarms()[key]
      const next = {}
      next[key] = { sound: !cur.sound }
      const a = setAlarms(next)[key]
      const layout = key === 'high' ? ALARM_HIGH.sound : ALARM_LOW.sound
      // BUTTON colours cannot be changed with setProperty, so the button is
      // recreated. Wait so the press colour shows and the callback returns.
      this.soundToggleTimer = setTimeout(() => {
        this.soundToggleTimer = null
        if (!this.alarmOpen) return
        try {
          if (this.alarmSoundW && this.alarmSoundW[key]) deleteWidget(this.alarmSoundW[key])
        } catch (e) {}
        this.alarmSoundW[key] = this.createAlarmSoundBtn(this.alarmMake(), key, layout, !!a.sound)
      }, 120)
    },

    stepAlarmDuration(key, delta) {
      const cur = getAlarms()[key]
      const next = {}
      next[key] = { duration: stepAlarmDurationSec(cur.duration, delta) }
      const a = setAlarms(next)[key]
      if (a.duration === cur.duration) showToast({ text: 'Limit reached' })
      try {
        if (this.alarmDurW && this.alarmDurW[key]) {
          this.alarmDurW[key].setProperty(prop.TEXT, alarmDurationText(a.duration))
        }
      } catch (e) {}
    },

    stepAlarmRepeat(key, delta) {
      const cur = getAlarms()[key]
      const next = {}
      next[key] = { repeat: stepAlarmRepeatMin(cur.repeat, delta) }
      const a = setAlarms(next)[key]
      if (a.repeat === cur.repeat) showToast({ text: 'Limit reached' })
      try {
        if (this.alarmRepW && this.alarmRepW[key]) {
          this.alarmRepW[key].setProperty(prop.TEXT, alarmRepeatText(a.repeat))
        }
      } catch (e) {}
    },

    closeAlarms(restoreMenu) {
      if (!this.alarmOpen) return
      this.alarmOpen = false
      this.alarmContainer = null
      this.alarmValW = {}
      this.alarmDurW = {}
      this.alarmRepW = {}
      this.alarmSoundW = {}
      const list = this.alarmW || []
      this.alarmW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      if (restoreMenu !== false) this.showSettingsMenu()
    },

    openTimeframe() {
      if (this.tfOpen) return
      this.hideSettingsMenu()
      this.tfOpen = true
      this.tfW = []
      this.tfChipW = []
      const add = (w) => {
        if (w) this.tfW.push(w)
        return w
      }
      try {
        add(
          createWidget(widget.FILL_RECT, {
            x: 0,
            y: 0,
            w: W,
            h: H,
            color: COLORS.bg
          })
        )
      } catch (e) {}
      add(createWidget(widget.TEXT, TF_TITLE))
      this.tfChipW = this.createTfChips()
      add(
        createWidget(widget.BUTTON, {
          ...TF_BACK_BTN,
          click_func: () => this.closeTimeframe()
        })
      )
    },

    createTfChips() {
      const list = []
      for (let i = 0; i < TF_CHIPS.length; i++) {
        const idx = i
        const style = i === this.windowIdx ? CHIP_ON : CHIP_OFF
        try {
          const w = createWidget(widget.BUTTON, {
            ...TF_CHIPS[i],
            ...style,
            click_func: () => this.selectWindow(idx)
          })
          list.push(w)
          if (this.tfW) this.tfW.push(w)
        } catch (e) {}
      }
      return list
    },

    styleTfChips() {
      if (!this.tfOpen || this.tfStyleTimer) return
      // Recreated (colours are creation-only); wait so the press shows and
      // the chip's own callback has returned.
      this.tfStyleTimer = setTimeout(() => {
        this.tfStyleTimer = null
        if (!this.tfOpen) return
        const old = this.tfChipW || []
        for (let i = 0; i < old.length; i++) {
          try {
            deleteWidget(old[i])
          } catch (e) {}
          const idx = this.tfW.indexOf(old[i])
          if (idx >= 0) this.tfW.splice(idx, 1)
        }
        this.tfChipW = this.createTfChips()
      }, 120)
    },

    closeTimeframe() {
      if (!this.tfOpen) return
      this.tfOpen = false
      this.tfChipW = []
      const list = this.tfW || []
      this.tfW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      this.showSettingsMenu()
    },

    openInfo() {
      if (this.infoOpen) return
      this.hideSettingsMenu()
      this.infoOpen = true
      this.infoW = []
      const add = (w) => {
        if (w) this.infoW.push(w)
        return w
      }
      try {
        add(
          createWidget(widget.FILL_RECT, {
            x: 0,
            y: 0,
            w: W,
            h: H,
            color: COLORS.bg
          })
        )
      } catch (e) {}
      add(createWidget(widget.TEXT, INFO_TITLE))
      const sensor = getSensor()
      const cal = sensor.calibration
      const fit = getCalFit()
      const hDiag = getHistoryDiag()
      const sizeText =
        hDiag.fileBytes >= 1024
          ? (hDiag.fileBytes / 1024).toFixed(1) + ' KB'
          : hDiag.fileBytes + ' B'
      const histText =
        hDiag.records +
        ' pts / ' +
        sizeText +
        ' / ' +
        (hDiag.segments || 0) +
        ' segs' +
        (hDiag.legacyPresent ? ' · legacy' : '')
      const dex = isDexcomSensor(sensor)
      const values = [
        String(sensor.serial || 'Not set'),
        dex
          ? String(sensor.code || '—')
          : String(sensor.unlockCode != null ? sensor.unlockCode : '') + ' · #' + getUnlockCount(),
        dex ? sensorLabel(sensor) + ' · ' + dexcomMode(sensor) : String(sensor.patchInfoHex || '—'),
        (cal ? cal.i2 + '/' + cal.i3 + '/' + cal.i4 + '/' + cal.i6 : 'none') +
          ' · n=' +
          fit.n,
        histText
      ]
      for (let i = 0; i < INFO_ROWS.length; i++) {
        const row = INFO_ROWS[i]
        const label = dex && DEXCOM_INFO_LABELS[i] ? { ...row.label, text: DEXCOM_INFO_LABELS[i] } : row.label
        add(createWidget(widget.TEXT, label))
        add(
          createWidget(widget.TEXT, {
            ...row.value,
            text: values[i]
          })
        )
      }
      add(
        createWidget(widget.BUTTON, {
          ...INFO_BACK_BTN,
          click_func: () => this.closeInfo()
        })
      )
    },

    closeInfo() {
      if (!this.infoOpen) return
      this.infoOpen = false
      const list = this.infoW || []
      this.infoW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      this.showSettingsMenu()
    },

    openCalibrate() {
      if (this.calOpen) return
      const last = loadLastReading()
      const shown = this.lastMmol || (last && last.mmol) || 0
      const rawMmol = this.lastRawMmol || (last && last.rawMmol) || shown
      const at = this.lastAt || (last && last.at) || 0
      if (!rawMmol || !shown || !at || Date.now() - at > 10 * 60 * 1000) {
        showToast({ text: 'No recent reading' })
        return
      }
      this.hideSettingsMenu()
      this.calOpen = true
      this.calRef = shown
      this.calRaw = rawMmol
      this.calW = []
      const add = (w) => {
        if (w) this.calW.push(w)
        return w
      }
      try {
        add(
          createWidget(widget.FILL_RECT, {
            x: 0,
            y: 0,
            w: W,
            h: H,
            color: COLORS.bg
          })
        )
      } catch (e) {}
      add(createWidget(widget.TEXT, CAL_TITLE))
      add(createWidget(widget.TEXT, CAL_HINT))
      add(
        createWidget(widget.TEXT, {
          ...CAL_SENSOR,
          text: 'Sensor ' + fmtGlu(rawMmol)
        })
      )
      this.calRefW = add(
        createWidget(widget.TEXT, {
          ...CAL_REF,
          text: fmtGlu(this.calRef)
        })
      )
      const deltas = stepDeltas(getGlucoseUnit())
      for (let i = 0; i < CAL_STEPS.length; i++) {
        const delta = deltas[i]
        add(
          createWidget(widget.BUTTON, {
            ...CAL_STEPS[i],
            text: fmtStep(delta),
            delta: delta,
            click_func: () => this.stepCalRef(delta)
          })
        )
      }
      add(
        createWidget(widget.BUTTON, {
          ...CAL_SAVE_BTN,
          click_func: () => this.saveCalPoint()
        })
      )
      add(
        createWidget(widget.BUTTON, {
          ...CAL_CLEAR_BTN,
          click_func: () => this.clearUserCal()
        })
      )
      add(
        createWidget(widget.BUTTON, {
          ...CAL_BACK_BTN,
          click_func: () => this.closeCalibrate()
        })
      )
    },

    stepCalRef(delta) {
      if (!this.calOpen) return
      let next = stepGlucose(this.calRef, delta, getGlucoseUnit())
      if (next < 1) next = 1
      if (next > 30) next = 30
      if (next === this.calRef) {
        showToast({ text: 'Limit reached' })
        return
      }
      this.calRef = next
      try {
        if (this.calRefW) {
          this.calRefW.setProperty(prop.TEXT, fmtGlu(this.calRef))
          return
        }
      } catch (e) {}
      this.calRefW = createWidget(widget.TEXT, {
        ...CAL_REF,
        text: fmtGlu(this.calRef)
      })
      if (this.calW) this.calW.push(this.calRefW)
    },

    // A saved or cleared calibration applies from the next reading on. The
    // value on screen and the history keep the calibration they were taken with.
    saveCalPoint() {
      const raw = this.calRaw
      const ref = this.calRef
      const fit = addCalPoint(raw, ref)
      this.pushCalToPhone()
      try {
        trace('cal add s=' + raw + ' r=' + ref + ' -> ' + calPtsText(fit))
      } catch (e) {}
      showToast({ text: 'Cal n=' + fit.n + ' · from next reading' })
      this.closeCalibrate()
    },

    clearUserCal() {
      clearCalPoints()
      this.pushCalToPhone()
      try {
        trace('cal clear')
      } catch (e) {}
      showToast({ text: 'Cleared · from next reading' })
      this.closeCalibrate()
    },

    closeCalibrate() {
      if (!this.calOpen) return
      this.calOpen = false
      this.calRefW = null
      const list = this.calW || []
      this.calW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      this.showSettingsMenu()
    },

    closeSettings() {
      if (!this.settingsOpen) return
      this.settingsOpen = false
      this.holdSensorMaths(false)
      this.closeLogView(false)
      this.closeTimeframe()
      this.closeAlarms(false)
      this.closeCalibrate()
      this.closeInfo()
      this.closeConfirm(false)
      // The Nearby list lives in overlayW; only the flag needs resetting.
      this.nearbyOpen = false
      this.nearbyW = null
      if (this.rowTapTimer) {
        clearTimeout(this.rowTapTimer)
        this.rowTapTimer = null
      }
      const list = this.overlayW || []
      this.overlayW = []
      this.menuListW = null
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      this.lastPaintAt = 0
      this.refreshGlance()
      this.drawChart()
      this.armFaceTimer()
    },

    /** Send log progress, shown as the menu row's subtitle (toasts can hide behind the menu). */
    setLogState(text) {
      this.logState = text || ''
      this.logStateAt = Date.now()
      this.refreshMenu()
    },

    sendLog() {
      if (this.sendingLog) {
        this.setLogState(this.logState || 'Already sending')
        return
      }
      if (!this.request) {
        this.setLogState('Phone not connected')
        showToast({ text: 'Phone not connected' })
        return
      }
      try {
        flushTrace()
      } catch (e) {}
      const text = readTraceTail(24000)
      if (!text) {
        this.setLogState('No log yet')
        return
      }
      const CHUNK = 3500
      const PART_TIMEOUT_MS = 15000
      const total = Math.ceil(text.length / CHUNK) || 1
      const kb = (text.length / 1024).toFixed(1) + ' kB'
      this.sendingLog = true
      this.holdSensorMaths(true)
      this.setLogState('Sending 1/' + total + '…')
      const finish = (msg, ok, why) => {
        this.sendingLog = false
        // Still in the menu: keep holding; closeSettings releases it.
        if (!this.settingsOpen) this.holdSensorMaths(false)
        this.setLogState(msg)
        showToast({ text: ok ? 'Log sent · ' + kb : msg })
        try {
          trace('log send ' + (ok ? 'ok ' : 'failed ') + text.length + 'b ' + msg + (why ? ' · ' + why : ''))
        } catch (e) {}
      }
      const send = (part) => {
        const start = part * CHUNK
        let settled = false
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          finish('Phone not reachable · try again', false)
        }, PART_TIMEOUT_MS)
        this.request({
          method: 'PUT_LOG',
          params: { part: part, total: total, text: text.slice(start, start + CHUNK) }
        })
          .then(() => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (part + 1 < total) {
              this.setLogState('Sending ' + (part + 2) + '/' + total + '…')
              send(part + 1)
              return
            }
            finish('Sent ' + kb + ' · Zepp app → AmazCGM', true)
            // The phone link works right now: a good moment to report the sensor.
            this.pushScanToPhone()
          })
          .catch((e) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            // What the Zepp messaging layer said, for the log.
            let why = ''
            try {
              why = 'part ' + (part + 1) + '/' + total + ': ' + String((e && (e.message || e.code)) || e).slice(0, 80)
            } catch (err) {}
            finish('Send failed · try again', false, why)
          })
      }
      send(0)
    },

    /** The latest trace lines on the watch itself, newest first. */
    openLogView() {
      if (this.logOpen) return
      this.hideSettingsMenu()
      this.logOpen = true
      this.logW = []
      const add = (w) => {
        if (w) this.logW.push(w)
        return w
      }
      let body = ''
      try {
        flushTrace()
        const raw = String(readTraceTail(12000) || '').split('\n--- svc ---\n')[0]
        const lines = raw.split('\n').filter((l) => l)
        body = lines
          .slice(-80)
          .reverse()
          .map((l) => l.replace(/^(\d\d:\d\d:\d\d)\.\d{3}/, '$1'))
          .join('\n')
      } catch (e) {}
      if (!body) body = 'No log yet'
      try {
        add(createWidget(widget.FILL_RECT, { x: 0, y: 0, w: W, h: H, color: 0x000000 }))
      } catch (e) {}
      add(createWidget(widget.TEXT, LOG_TITLE))
      let textH = 0
      try {
        const size = getTextLayout(body, { text_size: LOG_TEXT.text_size, text_width: LOG_TEXT.w, wrapped: 1 })
        textH = size && size.height ? size.height : 0
      } catch (e) {}
      if (!textH) {
        // Rough fallback: characters per line from the font size.
        const perLine = Math.max(10, Math.floor(LOG_TEXT.w / (LOG_TEXT.text_size * 0.55)))
        let rows = 0
        body.split('\n').forEach((l) => (rows += Math.max(1, Math.ceil(l.length / perLine))))
        textH = rows * Math.round(LOG_TEXT.text_size * 1.3)
      }
      try {
        const view = add(
          createWidget(widget.VIEW_CONTAINER, {
            ...LOG_VIEW,
            scroll_enable: true
          })
        )
        if (view) {
          view.createWidget(widget.TEXT, { ...LOG_TEXT, h: Math.max(LOG_VIEW.h, textH + 20), text: body })
        }
      } catch (e) {}
      add(
        createWidget(widget.BUTTON, {
          ...LOG_BACK_BTN,
          click_func: () => this.closeLogView(true)
        })
      )
    },

    closeLogView(showMenu) {
      if (!this.logOpen) return
      this.logOpen = false
      const list = this.logW || []
      this.logW = []
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (e) {}
      }
      if (showMenu) this.showSettingsMenu()
    },

    applySettingsIncoming(text, source, force) {
      try {
        const phoneFp = scanFingerprintFromText(text)
        const watch = getSensor()
        if (phoneFp && phoneFp === scanFingerprint(watch)) {
          this.pushScanToPhone()
          let changed = false
          try {
            changed = updateCalibration(parseScanJson(text).calibration)
          } catch (e) {}
          if (force) {
            showToast({
              text: changed
                ? 'Calibration updated'
                : 'Up to date · ' + (watch.serial || 'sensor') + ' · ' + sensorTag(watch)
            })
          }
          return
        }
        const sensor = applyCompanionScanJson(text)
        this.pushScanToPhone()
        showToast({
          text:
            'Got ' +
            (sensor.serial || 'sensor') +
            ' · ' +
            sensorTag(sensor) +
            (source ? ' · ' + source : '') +
            (getUserStopped() ? ' · tap Connect' : '')
        })
        if (this.settingsOpen) this.refreshMenu()
      } catch (e) {
        if (force) showToast({ text: (e && e.message) || 'Invalid JSON' })
      }
    },

    pullQuiet() {
      if (!this.request || getSessionWanted()) return
      this.request({
        method: 'GET_SCAN_JSON',
        params: { settingsOnly: true }
      })
        .then((reply) => {
          const json = reply && reply.json
          if (json) {
            this.applySettingsIncoming(
              json,
              'Zepp',
              false
            )
          }
        })
        .catch(() => {})
    },

    recoverFromRejectedUnlock() {
      const now = Date.now()
      if (now - (this.lastRejectRecoverAt || 0) < 180000) return
      this.lastRejectRecoverAt = now
      this.setStatus('Sensor ignores unlock\nRe-scan, then Sync')
      const giveUp = () => {
        this.setStatus('Sensor ignores unlock\nRe-scan with phone, then Sync')
        try {
          saveUnlockRejectedAt()
        } catch (e) {}
      }
      if (!this.request) {
        giveUp()
        return
      }
      this.request({ method: 'GET_SCAN_JSON' })
        .then((reply) => {
          const json = reply && reply.json ? String(reply.json).trim() : ''
          if (!json || json === getStoredScanText()) {
            giveUp()
            return
          }
          const sensor = applyCompanionScanJson(json)
          this.pushScanToPhone()
          showToast({
            text:
              'New scan · code ' +
              sensor.unlockCode +
              ' · count ' +
              getUnlockCount()
          })
          if (this.pageClient && this.pageClient.rescanApplied) this.pageClient.rescanApplied()
        })
        .catch(() => giveUp())
    },

    /**
     * "Sync from phone": Bluetooth straight from AmazCGM for Android first, then the
     * scan pasted in Zepp settings.
     */
    syncFromScanner() {
      const now = Date.now()
      if (this.syncing) {
        const age = Math.round((now - (this.syncStartedAt || now)) / 1000)
        if (age < SYNC_STALE_S) {
          trace('sync busy ' + age + 's')
          showToast({ text: 'Sync running · ' + age + ' s' })
          return
        }
        trace('sync stale reset ' + age + 's')
        this.endSync()
      }
      this.syncing = true
      this.syncStartedAt = now
      this.bleEvidence = ''
      // This Sync: the Zepp side service did not answer, and the link was
      // already restarted after the Bluetooth phone search.
      this.zeppSilent = false
      this.syncRestarted = false
      showToast({ text: 'Looking for phone…' })
      this.setSyncState('Looking for phone…')
      this.syncResume = getSessionWanted() || !!this.pageClient
      this.syncWatchdog = setTimeout(() => {
        this.syncWatchdog = null
        if (!this.syncing) return
        trace('sync watchdog')
        showToast({ text: 'Sync timed out' })
        this.setSyncState('Failed: timed out')
        this.endSync()
        this.restartAfterSync()
      }, SYNC_WATCHDOG_MS)
      // Let the toast and menu draw before the radio is reconfigured.
      setTimeout(() => this.syncZeppFirst(), 300)
    },

    /**
     * A Dexcom sensor typed in the Zepp settings (no AmazCGM for Android) and
     * saved after the sensor on the watch was applied: use it at once, with
     * no Bluetooth search for the phone. Anything else, or no answer within
     * a few seconds, goes on to the normal Bluetooth sync.
     */
    syncZeppFirst() {
      if (!this.syncing) return
      if (!this.request) {
        this.runBluetoothSync()
        return
      }
      this.setSyncState('Checking Zepp settings…')
      this.askSideService('GET_SCAN_JSON', {}, ZEPP_FIRST_MS)
        .then((reply) => {
          if (!this.syncing) return
          const json = reply && reply.json ? String(reply.json) : ''
          const form = dexcomFormOf(json)
          const watch = getSensor()
          const newer =
            form &&
            form.source === 'zepp' &&
            scanFingerprintFromText(json) &&
            scanFingerprintFromText(json) !== scanFingerprint(watch) &&
            form.savedAt > (Number(watch && watch.appliedAt) || 0)
          if (!newer) {
            this.runBluetoothSync()
            return
          }
          trace('sync done zepp-first')
          // Restart the sensor link on the new details, as a Bluetooth sync does.
          this.parkForSync()
          clearDexcomPauses()
          this.applySettingsIncoming(json, 'Zepp', true)
          this.setSyncState('Got ' + (form.serial || 'sensor') + ' · Zepp')
          this.endSync()
          this.restartAfterSync(true)
        })
        .catch((e) => {
          if (!this.syncing) return
          trace('sync zepp-first skipped ' + ((e && e.message) || ''))
          this.zeppSilent = true
          this.runBluetoothSync()
        })
    },

    /** Park the sensor link; restartAfterSync brings it back. */
    parkForSync() {
      try {
        if (this.pageClient && this.pageClient.park) this.pageClient.park()
      } catch (e) {
        trace('sync park threw ' + ((e && e.message) || ''))
      }
      this.pageClient = null
      clearHeldClient()
    },

    /** Clear the in-progress flag and its watchdog. */
    endSync() {
      this.syncing = false
      if (this.syncWatchdog) {
        clearTimeout(this.syncWatchdog)
        this.syncWatchdog = null
      }
      try {
        flushTrace()
      } catch (e) {}
    },

    /** Bring the sensor link back after the phone hand-off. */
    restartAfterSync(gotSensor) {
      if (this.pageClient) return
      if (!this.syncResume) {
        // First sync (fresh install): nothing was running, so start the
        // sensor link now instead of waiting for Connect or the next launch.
        // A user Disconnect still wins.
        if (!gotSensor || getUserStopped() || !hasStoredScan()) return
        try {
          trace('sync start session')
          setSessionWanted(true)
          this.resumeSession()
        } catch (e) {
          trace('sync start threw ' + ((e && e.message) || ''))
        }
        return
      }
      try {
        trace('sync restart')
        this.startPageClient()
      } catch (e) {
        trace('sync restart threw ' + ((e && e.message) || ''))
      }
    },

    runBluetoothSync() {
      if (!this.syncing) return
      const failed = (e) => {
        const msg = (e && e.message) || String(e || 'error')
        trace('sync threw ' + msg)
        showToast({ text: 'Sync error: ' + msg })
        this.setSyncState('Failed: ' + msg)
        this.endSync()
        if (!this.syncRestarted) this.restartAfterSync()
      }
      try {
        // One GATT client at a time: park the sensor link for the hand-off.
        this.parkForSync()
        trace('sync ble start resume=' + (this.syncResume ? 1 : 0))
        let storedCrc = null
        try {
          const stored = getStoredScanText()
          if (stored) storedCrc = crc32(utf8Bytes(stored))
        } catch (e) {}
        const started = Date.now()
        pullScanOverBle({
          storedCrc,
          onStatus: (text) => {
            const sec = Math.round((Date.now() - started) / 1000)
            this.setSyncState(text + (sec >= 2 ? ' ' + sec + ' s' : ''))
          }
        })
          .then((result) => {
            if (!this.syncing) return
            this.lastSyncStats = result.stats || null
            if (result.json) {
              trace('sync done ble')
              clearDexcomPauses()
              this.applySettingsIncoming(result.json, 'Bluetooth', true)
              let serial = ''
              try {
                serial = String(JSON.parse(result.json).serial || '')
              } catch (e) {}
              this.setSyncState('Got ' + (serial || 'sensor') + ' · Bluetooth')
              this.endSync()
              this.restartAfterSync(true)
              return
            }
            if (result.upToDate) {
              trace('sync done up-to-date')
              this.pushScanToPhone()
              // A Sync is an explicit retry, even when nothing changed.
              clearDexcomPauses()
              const watch = getSensor()
              showToast({ text: 'Up to date · ' + (watch.serial || 'sensor') + ' · Bluetooth' })
              this.setSyncState('Up to date · Bluetooth')
              this.endSync()
              this.restartAfterSync(true)
              return
            }
            // Linked but no GATT prepare: the phone app predates the advert carousel.
            const text =
              result.error === 'transfer' && result.detail === 'no prepare'
                ? 'Update AmazCGM for Android'
                : BLE_SYNC_ERROR_TEXT[result.error] || 'Bluetooth sync failed'
            const st = result.stats || {}
            const evidence =
              result.error === 'not-found'
                ? 'Not found · ' +
                  (st.adverts || 0) + ' adv · svc ' + (st.withService || 0) + ' · vnd ' + (st.withVendor || 0)
                : 'Failed: ' + text + (result.detail ? ' (' + result.detail + ')' : '')
            trace(
              'sync ble fail ' + result.error + ' ' + (result.detail || '') +
                ' adv=' + (st.adverts || 0) + ' svc=' + (st.withService || 0) + ' vnd=' + (st.withVendor || 0) +
                (st.sample && st.sample.length ? ' [' + st.sample.map((d) => d.text).join(', ') + ']' : '')
            )
            showToast({ text })
            this.bleEvidence = evidence
            this.setSyncState(evidence)
            this.restartAfterSync()
            this.syncRestarted = true
            this.syncViaZepp()
          })
          .catch(failed)
      } catch (e) {
        failed(e)
      }
    },

    /** Fallback: the scan pasted in Zepp settings, via the Zepp side service. */
    syncViaZepp() {
      // The Zepp app did not answer this Sync already: asking again only fails.
      if (this.zeppSilent) {
        trace('sync zepp skipped: not reachable')
        this.zeppUnreachable()
        return
      }
      if (!this.request) {
        trace('sync zepp unavailable')
        showToast({ text: 'Phone not found · Zepp not connected' })
        this.setSyncState((this.bleEvidence || 'Failed: phone not found') + ' · Zepp offline')
        this.endSync()
        return
      }
      let asked
      try {
        asked = this.request({ method: 'GET_SCAN_JSON' })
      } catch (e) {
        // Zepp messaging refuses to send at all ("send message error").
        trace('sync zepp threw ' + ((e && e.message) || ''))
        this.zeppUnreachable()
        return
      }
      asked
        .then((reply) => {
          if (!this.syncing) return
          const json = reply && reply.json
          const error = (reply && reply.error) || ''
          if (!json) {
            trace('sync failed err=' + (error || '?') + ' ' + ((reply && reply.detail) || ''))
            const text = SYNC_ERROR_TEXT[error] || 'Sync failed'
            showToast({ text })
            this.setSyncState('Failed: ' + text)
            this.endSync()
            return
          }
          trace('sync done zepp')
          // A Sync is an explicit retry, as on the Bluetooth path.
          clearDexcomPauses()
          this.applySettingsIncoming(json, 'Zepp', true)
          this.setSyncState('Used scan pasted in Zepp')
          this.endSync()
          this.restartAfterSync(true)
        })
        .catch((e) => {
          if (!this.syncing) return
          trace('sync zepp threw ' + ((e && e.message) || ''))
          this.zeppUnreachable()
        })
    },

    /** Sync could not reach the AmazCGM side of the Zepp app. */
    zeppUnreachable() {
      if (!this.syncing) return
      showToast({ text: 'Zepp app not reachable · restart the Zepp app' })
      // Keep the Bluetooth evidence in view next to it.
      this.setSyncState((this.bleEvidence ? this.bleEvidence + ' · ' : '') + 'Zepp app not reachable')
      this.endSync()
    },

    hideStatus() {
      if (!this.statusW) return
      try {
        this.statusW.setProperty(prop.VISIBLE, false)
      } catch (e) {}
    },

    setStatus(text) {
      this.lastStatusAt = Date.now()
      this.lastLog = text || ''
      if (this.view === 'face') {
        this.paintFace()
        return
      }
      if (this.uiPaused || !this.statusW) return
      this.updateStatusDot()
      if (this.lastMmol) {
        this.hideStatus()
        if (this.isStale()) {
          this.lastPaintAt = 0
          this.paintReading({
            mmol: this.lastMmol,
            rawMmol: this.lastRawMmol || this.lastMmol,
            hasError: this.lastHasError,
            at: this.lastAt,
            wearMinutes: this.lastWearMinutes
          })
        }
        return
      }
      try {
        this.statusW.setProperty(prop.VISIBLE, true)
      } catch (e) {}
      this.statusW.setProperty(prop.TEXT, this.lastLog)
    },

    setConnected(on) {
      const changed = this.connected !== on
      this.connected = on
      if (on && this.clearRelaunchTimer) this.clearRelaunchTimer()
      if (!this.uiPaused) this.updateStatusDot()
      if (changed && this.settingsOpen && this.menuListW) this.refreshMenu()
    },

    updateClock() {
      if (this.view === 'face') {
        if (!this.uiPaused) this.paintFaceClock()
        this.paintBattery()
        if (!this.uiPaused) this.paintLife()
        return
      }
      const text = fmtClock(Date.now())
      if (text !== this.lastClockText) {
        this.lastClockText = text
        setText(this.clockW, text)
      }
      this.paintBattery()
    },

    /** Sensor time left: text beside the battery and the bezel arc / bar. */
    paintLife() {
      if (this.view === 'detail' || !this.faceLifeW) return
      let life = { known: false, text: '--', level: 'ok', pct: 0 }
      try {
        const sensor = getSensor()
        life = sensorLife(
          Date.now(),
          sensor,
          sensorIdentity(sensor),
          loadSensorStart(),
          isDexcomSensor(sensor) ? getDexcomState() : null
        )
      } catch (e) {}
      const color = !life.known
        ? COLORS.muted
        : life.level === 'bad'
          ? COLORS.bad
          : life.level === 'warn'
            ? COLORS.warn
            : COLORS.ok
      const pct = life.known ? life.pct : 0
      const key = life.text + '|' + color + '|' + Math.round(pct * 2)
      if (key === this.lastLifeKey) return
      this.lastLifeKey = key
      setText(this.faceLifeW, life.text, color)
      try {
        if (!this.faceLifeGaugeW) return
        if (FACE_LIFE_ROUND) {
          const sweep = Math.round((pct / 100) * 360)
          this.faceLifeGaugeW.setProperty(prop.MORE, {
            ...FACE_LIFE_ARC,
            end_angle: FACE_LIFE_START + Math.max(0, sweep),
            color: color
          })
        } else {
          this.faceLifeGaugeW.setProperty(prop.MORE, {
            ...FACE_LIFE_BAR,
            w: Math.round((pct / 100) * FACE_LIFE_BAR_MAX),
            color: color
          })
        }
        this.faceLifeGaugeW.setProperty(prop.VISIBLE, pct > 0)
        if (this.faceLifeTrackW) this.faceLifeTrackW.setProperty(prop.VISIBLE, life.known)
      } catch (e) {}
    },

    /** Libre: keep the activation time (reading time minus wear minutes) per sensor. */
    noteSensorStart(at, wearMinutes) {
      try {
        const sensor = getSensor()
        if (isDexcomSensor(sensor)) return
        const start = libreStartFromReading(at, wearMinutes)
        if (!start) return
        const id = sensorIdentity(sensor)
        const saved = loadSensorStart()
        // Wear minutes are whole minutes: re-save only on a real change.
        if (saved && saved.id === id && Math.abs(Number(saved.startMs) - start) < 3 * 60 * 1000) return
        saveSensorStart(id, start)
        this.lastLifeKey = ''
      } catch (e) {}
    },

    paintBattery() {
      let n = 0
      try {
        n = this.battery ? Number(this.battery.getCurrent()) : 0
      } catch (e) {}
      if (!Number.isFinite(n)) n = 0
      n = Math.max(0, Math.min(100, Math.round(n)))
      // lastBattery is also used in traces; the key decides the repaint.
      this.lastBattery = n
      const key = (this.view || 'face') + ':' + n
      if (key === this.lastBatteryKey) return
      this.lastBatteryKey = key
      const color = n < 10 ? COLORS.bad : n <= 20 ? COLORS.warn : COLORS.ok
      if (this.view !== 'detail') {
        const fw = n > 0 ? Math.max(1, Math.round((n / 100) * FACE_BAT_FILL_MAX)) : 0
        try {
          if (this.faceBatFillW) {
            this.faceBatFillW.setProperty(prop.MORE, {
              x: FACE_BAT_FILL.x,
              y: FACE_BAT_FILL.y,
              w: fw,
              h: FACE_BAT_FILL.h,
              color: color
            })
          }
        } catch (e) {}
        setText(this.faceBatPctW, n + '%', n <= 20 ? color : COLORS.muted)
        return
      }
      const w = n > 0 ? Math.max(1, Math.round((n / 100) * BATTERY_FILL_MAX)) : 0
      try {
        if (this.batteryLevelW) {
          this.batteryLevelW.setProperty(prop.MORE, {
            x: BATTERY_FILL.x,
            y: BATTERY_FILL.y,
            w: w,
            h: BATTERY_FILL.h,
            color: color
          })
        }
      } catch (e) {}
      setText(this.batteryPctW, n + '%', color)
    },

    dotHaloFor(color) {
      if (color === COLORS.ok) return 0x153626
      if (color === COLORS.accent) return 0x163848
      if (color === COLORS.bad) return 0x421c1c
      return 0x1e282d
    },

    dotColorFor() {
      if (this.lastHasError) return COLORS.bad
      const log = String(this.lastLog || '')
      if (
        log.indexOf('Bluetooth stuck') >= 0 ||
        log.indexOf('Sensor ignores') >= 0
      ) {
        return COLORS.bad
      }
      if (!getSessionWanted()) return COLORS.muted
      if (this.connected && this.lastMmol && !this.lastHasError && !this.isStale()) {
        return COLORS.ok
      }
      if (
        this.connected ||
        log.indexOf('Scan') === 0 ||
        log.indexOf('Connect') === 0 ||
        log.indexOf('Next') === 0 ||
        log.indexOf('Discover') === 0 ||
        log.indexOf('Stream') === 0 ||
        log.indexOf('Reconnect') === 0 ||
        log.indexOf('Looking') === 0
      ) {
        return COLORS.accent
      }
      return COLORS.muted
    },

    createStatusDot(color) {
      this.dotHaloW = null
      this.dotW = null
      const haloColor = this.dotHaloFor(color)
      try {
        if (widget.CIRCLE) {
          this.dotHaloW = mkDetail(widget.CIRCLE, {
            ...STATUS_DOT_HALO,
            color: haloColor
          })
          this.dotW = mkDetail(widget.CIRCLE, {
            ...STATUS_DOT,
            color: color
          })
        }
      } catch (e) {
        this.dotW = null
      }
      if (!this.dotW) {
        try {
          this.dotW = mkDetail(widget.FILL_RECT, {
            ...STATUS_DOT_FALLBACK,
            color: color
          })
        } catch (e) {}
      }
    },

    updateStatusDot() {
      // The dot belongs to the detail view; the face shows state as text.
      if (this.view !== 'detail') return
      const color = this.dotColorFor()
      if (this.dotW && color === this.dotColor) return
      this.dotColor = color
      delDetail(this.dotHaloW)
      this.dotHaloW = null
      delDetail(this.dotW)
      this.dotW = null
      this.createStatusDot(color)
    },

    sweepRelaunchAlarms() {
      try {
        const ids = getAllAlarms()
        if (!ids || !ids.length) return
        for (let i = 0; i < ids.length; i++) {
          try {
            alarmCancel(ids[i])
          } catch (e) {}
        }
      } catch (e) {}
      setRelaunchAlarmId(0)
      setRelaunchAlarmIds([])
    },

    setRelaunch(on) {
      try {
        setWakeUpRelaunch({ relaunch: !!on })
      } catch (e) {}
    },

    touchUiAlive() {
      this.lastUiAliveWriteAt = Date.now()
      try {
        saveUiAliveAt()
      } catch (e) {}
    },

    clearRelaunchTimer() {
      const timeoutIds = []
      const alarmIds = []
      const memTimeout = this.relaunchTimeoutId || 0
      const memAlarm = this.relaunchAlarmId || 0
      const storedTimeouts = getRelaunchIds()
      const storedAlarms = getRelaunchAlarmIds()
      if (memTimeout) timeoutIds.push(memTimeout)
      for (let i = 0; i < storedTimeouts.length; i++) {
        if (storedTimeouts[i] && storedTimeouts[i] !== memTimeout) timeoutIds.push(storedTimeouts[i])
      }
      if (memAlarm) alarmIds.push(memAlarm)
      for (let i = 0; i < storedAlarms.length; i++) {
        if (storedAlarms[i] && storedAlarms[i] !== memAlarm) alarmIds.push(storedAlarms[i])
      }
      this.relaunchTimeoutId = 0
      this.relaunchAlarmId = 0
      this.relaunchArmedAt = 0
      for (let i = 0; i < timeoutIds.length; i++) {
        try {
          clearLaunchAppTimeout({ timeoutId: timeoutIds[i] })
        } catch (e) {
          try {
            clearLaunchAppTimeout(timeoutIds[i])
          } catch (e2) {}
        }
      }
      for (let i = 0; i < alarmIds.length; i++) {
        try {
          alarmCancel(alarmIds[i])
        } catch (e) {}
      }
      setRelaunchAlarmId(0)
      setRelaunchAlarmIds([])
    },

    /**
     * Dexcom: the page closes (Zepp OS closed it, or the screen went back to
     * the watch face). Bluetooth runs only in the page, and the ONE+ can be
     * read only at its advert, once every 5 minutes. 11 Dec: the service had
     * been closed too (06:38, 08:06), nothing reopened the app, and no
     * reading came for 48 minutes and 3 h 39 min. The page's own alarm opens
     * it 15 s before the next advert, whatever happened to the service. Zepp
     * OS ignores some alarms, so one is set for each advert of the next hour.
     * Opening the app cancels them (onInit), and so does Disconnect.
     */
    armDexRelaunchAlarm() {
      if (!getSessionWanted()) return
      this.clearRelaunchTimer()
      const now = Date.now()
      let phase = -1
      try {
        phase = loadAdvertPhase()
      } catch (e) {}
      const delays = relaunchChainS(now, phase)
      const ids = []
      let last = 0
      let why = ''
      for (let i = 0; i < delays.length; i++) {
        let n = 0
        try {
          n = Number(alarmSet({ url: 'page/index', delay: delays[i], param: 'dex' }))
        } catch (e) {
          why = ' ' + (e && e.message ? e.message : e)
        }
        // Refused: keep the ones already set.
        if (!(n > 0)) break
        ids.push(n)
        last = delays[i]
      }
      try {
        if (!ids.length) {
          trace('dex relaunch alarm failed' + why)
          return
        }
        this.relaunchAlarmId = ids[0]
        this.relaunchArmedAt = now
        setRelaunchAlarmId(ids[0])
        setRelaunchAlarmIds(ids)
        saveDexRelaunchAt(now + delays[0] * 1000, now + last * 1000)
        trace(
          'dex relaunch alarms in ' + delays[0] + 's, then every 5 min (' + ids.length + ')' +
            (phase >= 0 ? '' : ' (phase unknown)')
        )
      } catch (e) {}
    },

    armSelfRelaunchAlarm() {
      if (!getSessionWanted()) return
      this.clearRelaunchTimer()
      try {
        const id = alarmSet({
          url: 'page/index',
          delay: SELF_RELAUNCH_DELAY_S,
          param: 'self'
        })
        if (id && Number(id) > 0) {
          const n = Number(id)
          this.relaunchAlarmId = n
          this.relaunchArmedAt = Date.now()
          setRelaunchAlarmId(n)
          const list = getRelaunchAlarmIds()
          if (list.indexOf(n) < 0) list.push(n)
          setRelaunchAlarmIds(list)
        }
      } catch (e) {}
    },

    refreshGlance() {
      const last = loadLastReading()
      if (last && last.mmol) this.showGlucose(last, false)
      else this.drawChart()
    },

    syncFromStore() {
      if (this.chartDirty) {
        this.chartDirty = false
        this.drawChart()
      }
      this.settingsPollN = (this.settingsPollN || 0) + 1
      if (this.settingsOpen && !getSessionWanted() && this.settingsPollN % 4 === 0) {
        this.pullQuiet()
      }
      const last = loadLastReading()
      if (last && last.mmol) {
        const changed = last.at !== this.lastAt || last.mmol !== this.lastMmol
        if (changed) this.refreshGlance()
        else this.paintReading(last)
      }
      const client = this.pageClient
      const packetAt = client && client.lastPacketAt ? client.lastPacketAt() : 0
      if (this.connected && packetAt && Date.now() - (this.lastClientStatusAt || 0) >= 35000) {
        this.setStatus(liveAgeText(packetAt))
      }
      this.rebuildIfStalled()
      this.maybeAlertStoredStuck()
      if (Date.now() - (this.lastUiAliveWriteAt || 0) >= UI_ALIVE_MS) {
        this.touchUiAlive()
      }
      this.updateClock()
      this.updateStatusDot()
    },

    /**
     * Zepp OS often closes the service within a second of an app start, and
     * it stayed off for 10 minutes and more (26 Dec). It writes its time once
     * a minute; silent for longer and not running: start it again.
     */
    restartDeadService(now, seenAt) {
      if (!getSessionWanted()) return
      if (seenAt && now - seenAt < SVC_SILENT_MS) return
      if (now - (this.lastSvcStartAt || 0) < SVC_START_EVERY_MS) return
      if (isSensorServiceRunning()) return
      this.lastSvcStartAt = now
      try {
        trace('svc not running, start (silent ' + (seenAt ? Math.round((now - seenAt) / 1000) : -1) + 's)')
      } catch (e) {}
      startSensorService().catch(() => {})
    },

    checkServiceAlive() {
      try {
        const now = Date.now()
        const svcAt = loadSvcAliveAt()
        let g = null
        try {
          const app = typeof getApp === 'function' ? getApp() : null
          g = app && (app.globalData || (app._options && app._options.globalData))
        } catch (e2) {}
        if (svcAt) {
          this.lastSvcSeenAt = svcAt
          this.lastSvcBlank = false
          if (g) g.svcSeenAt = svcAt
        }
        const seenAt = svcAt || this.lastSvcSeenAt || (g && g.svcSeenAt) || 0
        const dead = !svcSeenAlive(now, seenAt)
        this.restartDeadService(now, seenAt)
        if (dead) {
          this.armSelfRelaunchAlarm()
        } else if (this.relaunchAlarmId) {
          this.clearRelaunchTimer()
        }
        if (now - (this.lastSvcAliveTraceAt || 0) < SVC_ALIVE_TRACE_MS) return
        this.lastSvcAliveTraceAt = now
        const age = seenAt ? Math.round((now - seenAt) / 1000) : -1
        let running = false
        try {
          running = isSensorServiceRunning()
        } catch (e3) {}
        const flag = running ? '1' : '0'
        if (!svcAt) {
          trace('svc alive? (blank file)')
          const blankAgain = !!this.lastSvcBlank
          this.lastSvcBlank = true
          if (!svcBlankRestart(now, seenAt, running, blankAgain)) {
            try {
              trace('svc blank (run=' + flag + ') ignored')
            } catch (e4) {}
          } else if (
            getSessionWanted() &&
            now - (this.lastSvcRestartAt || 0) >= SVC_RESTART_EVERY_MS
          ) {
            this.lastSvcRestartAt = now
            try {
              trace('svc restart blank')
            } catch (e4) {}
            stopSensorService()
              .then(() => startSensorService())
              .then(
                (r) => {
                  try {
                    trace('svc start ' + r)
                  } catch (e5) {}
                },
                (e) => {
                  try {
                    trace('svc start fail ' + (e && e.message))
                  } catch (e5) {}
                }
              )
          }
        } else {
          let scanText = ''
          try {
            const stats =
              this.pageClient && this.pageClient.scanStats ? this.pageClient.scanStats() : null
            if (stats) scanText = ' scans=' + stats.n + ' scanS=' + stats.sec
          } catch (e4) {}
          if (!dead) {
            trace(
              'svc alive ' + age + 's run=' + flag + ' bat=' + this.lastBattery + '%' + scanText
            )
          } else {
            trace(
              'svc dead ' + age + 's run=' + flag + ' bat=' + this.lastBattery + '%' + scanText
            )
            if (
              getSessionWanted() &&
              seenAt &&
              now - seenAt > SVC_DEAD_RESTART_MS &&
              now - (this.lastSvcRestartAt || 0) >= SVC_RESTART_EVERY_MS
            ) {
              this.lastSvcRestartAt = now
              try {
                trace('svc restart')
              } catch (e4) {}
              stopSensorService()
                .then(() => startSensorService())
                .then(
                  (r) => {
                    try {
                      trace('svc start ' + r)
                    } catch (e5) {}
                  },
                  (e) => {
                    try {
                      trace('svc start fail ' + (e && e.message))
                    } catch (e5) {}
                  }
                )
            }
          }
        }
      } catch (e) {}
    },

    noteBleStuck() {
      try {
        saveBleStuckAt()
      } catch (e) {}
      this.setStatus('Watch Bluetooth stuck\nReboot the watch')
      const now = Date.now()
      if (now - (this.bleStuckNotedAt || 0) < BLE_STUCK_NAG_MS) return
      let sent = false
      try {
        sent = postSignalAlarm('No glucose: watch Bluetooth stuck. Reboot the watch') !== false
      } catch (e) {}
      if (sent) this.bleStuckNotedAt = now
    },

    maybeAlertStoredStuck() {
      let live = null
      try {
        live = loadLiveState()
      } catch (e) {}
      if (!live || !live.bleStuckAt) return
      const now = Date.now()
      const readingAge = live.at ? now - live.at : Infinity
      const client = this.pageClient
      const packetAt = client && client.lastPacketAt ? client.lastPacketAt() : 0
      const quiet = packetAt ? now - packetAt : Infinity
      if (readingAge > readingStaleMs() && quiet > BLE_STUCK_NAG_MS) {
        this.noteBleStuck()
      }
    },

    rebuildIfStalled() {
      this.maybeAlertStoredStuck()
      const client = this.pageClient
      const due = client && client.retryDueAt ? client.retryDueAt() : 0
      if (due && due > Date.now()) return
      const packetAt = client && client.lastPacketAt ? client.lastPacketAt() : 0
      if (
        getSessionWanted() &&
        packetAt &&
        !(client.isBusy && client.isBusy()) &&
        // Last resort: the client's own 75s quiet check (minute watchdog)
        // gets the first try with the light rebootBle(true) path.
        Date.now() - packetAt > stallRebuildMs() &&
        Date.now() - (this.lastClientStatusAt || 0) > 90000 &&
        Date.now() - (this.lastStallRebuildAt || 0) >= 5 * 60 * 1000
      ) {
        this.lastStallRebuildAt = Date.now()
        try {
          if (client && client.park) client.park()
        } catch (e) {}
        this.pageClient = null
        clearHeldClient()
        this.startPageClient()
      }
    },

    resumeSession() {
      this.setRelaunch(true)
      this.lastSvcStartAt = Date.now()
      this.startPageClient()
      startSensorService().catch(() => {})
    },

    startPageClient() {
      this.lastClientStatusAt = Date.now()
      const hooks = {
        onStatus: (text) => {
          this.lastClientStatusAt = Date.now()
          this.setStatus(text)
        },
        onGlucose: (sample) => this.showGlucose(sample),
        onMinute: () => {
          this.touchUiAlive()
          this.rebuildIfStalled()
          this.checkServiceAlive()
        },
        onConnected: () => {
          this.setRelaunch(true)
          this.setConnected(true)
        },
        onDisconnected: () => {
          relaxPageAwake()
          this.setConnected(false)
        },
        onKeepAwake: (on, opts) => {
          if (on) {
            keepHandshakeAwake()
            if (opts && opts.screen) holdScreen(true)
          } else {
            holdScreen(false)
            keepPageAwake()
            relaxPageAwake()
          }
        },
        onUnlockRejected: (n) => this.recoverFromRejectedUnlock(n),
        // Dexcom pairing maths on the phone (shared/dexcom/assist.js).
        onAssist: (method, params, ms) => this.askSideService(method, params, ms),
        // The watch is about to show a pairing request the user must accept.
        onAttention: () => buzz(400),
        onBleStuck: () => {
          this.noteBleStuck()
        }
      }
      const force = getNeedsForceResume()
      setNeedsForceResume(false)
      let held = getHeldClient()
      const wantKind = isDexcomSensor(getSensor()) ? 'dexcom' : 'libre'
      if (held && (held.kind || 'libre') !== wantKind) {
        try {
          if (held.stop) held.stop()
          else if (held.park) held.park()
        } catch (e) {}
        clearHeldClient()
        held = null
      }
      // A held Dexcom client (see onDestroy) is retired, never reused. park()
      // keeps the session wanted; the fresh client below connects.
      if (held && held.kind === 'dexcom') {
        try {
          if (held.park) held.park()
        } catch (e) {}
        clearHeldClient()
        held = null
      }
      if (held) {
        try {
          const linked = held.isLinked && held.isLinked()
          const at = held.lastPacketAt ? held.lastPacketAt() : 0
          const age = at ? Date.now() - at : Infinity
          if (linked) {
            this.pageClient = held
            held.setHooks(hooks)
            // A quiet held link is rebuilt by rearmWatchdog() at once; a
            // recent one gets its 75s quiet check on the next minute tick.
            const acted = !!(held.rearmWatchdog && held.rearmWatchdog())
            this.setConnected(true)
            if (acted) {
              this.setStatus('Reconnecting…')
              try {
                trace('held stale-reuse ' + Math.round(age / 1000) + 's')
              } catch (e) {}
              return
            }
            const sec = Math.floor(age / 1000)
            this.setStatus(
              sec < 20
                ? 'Live'
                : sec < 60
                  ? 'Live · ' + sec + 's ago'
                  : 'Live · ' + Math.floor(sec / 60) + 'm ago'
            )
            return
          }
        } catch (e) {}
        const wanted = held.isWanted && held.isWanted()
        if (wanted && !force) {
          this.pageClient = held
          if (held.setHooks) held.setHooks(hooks)
          if (held.rearmWatchdog) held.rearmWatchdog()
          const busy = held.isBusy && held.isBusy()
          if (!busy && held.kick) held.kick()
          else if (busy) {
            try {
              trace('held busy-reuse')
            } catch (e) {}
          }
          this.setStatus(busy ? 'Scanning…' : 'Reconnecting…')
          return
        }
        try {
          if (held.park) held.park()
          else if (held.disconnect) held.disconnect()
        } catch (e) {}
        clearHeldClient()
      }
      this.setStatus(force || held ? 'Reconnecting…' : 'Connecting…')
      this.pageClient = isDexcomSensor(getSensor()) ? createDexcomClient(hooks) : createSensorClient(hooks)
      holdClient(this.pageClient)
      this.pageClient.connect()
    },

    chartWindowMin() {
      return CHART_WINDOWS[this.windowIdx] || CHART_WINDOWS[0]
    },

    chartWindowMs() {
      return this.chartWindowMin() * 60 * 1000
    },

    chartStepMs() {
      return (this.chartWindowMin() / 2) * 60 * 1000
    },

    chartMaxBackMs() {
      return (CHART_HOURS * 60 - this.chartWindowMin()) * 60 * 1000
    },

    /** Earliest timestamp the current chart window needs loaded. */
    chartNeedFromMs() {
      return Date.now() - (this.chartBackMs || 0) - this.chartWindowMs()
    },

    chartRange(list) {
      const alarms = getAlarms()
      const highAlarm = (alarms && alarms.high && alarms.high.mmol) || 10
      let tall = highAlarm > 12.0
      const pts = list || []
      if (!tall) {
        for (let i = 0; i < pts.length; i++) {
          const p = pts[i]
          if (p && p.mmol > 12.05) {
            tall = true
            break
          }
        }
      }
      return {
        min: CHART_MIN,
        max: tall ? CHART_TOP_MAX : CHART_MAX,
        ticks: chartTicks(getGlucoseUnit(), tall).values
      }
    },

    axisHourStep() {
      const win = this.chartWindowMin()
      if (win >= 720) return 3
      if (win >= 360) return 2
      return 1
    },

    axisTicks(tStart, tEnd) {
      const stepH = this.axisHourStep()
      const start = new Date(tStart)
      start.setMinutes(0, 0, 0)
      let t = start.getTime()
      if (t < tStart) t += 60 * 60 * 1000
      const out = []
      while (t <= tEnd) {
        const h = new Date(t).getHours()
        if (h % stepH === 0) out.push(t)
        t += 60 * 60 * 1000
      }
      return out
    },

    bindChartTap(w) {
      if (!w || !event || !w.addEventListener) return false
      try {
        w.addEventListener(event.CLICK_UP, (info) => {
          if (this.settingsOpen) return
          this.onChartTap(info)
        })
        return true
      } catch (e) {
        return false
      }
    },

    onChartTap(info) {
      let x = info && info.x != null ? Number(info.x) : NaN
      if (!Number.isFinite(x)) return
      this.armFaceTimer()
      if (x >= CHART.x) x = x - CHART.x
      const third = CHART.w / 3
      if (x < third) this.stepChart(1)
      else if (x > third * 2) this.stepChart(-1)
      else {
        this.chartBackMs = 0
        this.drawChart()
      }
    },

    selectWindow(i) {
      const idx = Math.max(0, Math.min(CHART_WINDOWS.length - 1, i))
      if (idx === this.windowIdx) return
      this.windowIdx = idx
      try {
        setChartWindow(idx)
      } catch (e) {}
      this.chartBackMs = this.clampChartBack(this.chartBackMs || 0)
      this.chartDirty = true
      this.drawChart()
      if (this.tfOpen) this.styleTfChips()
    },

    initChart() {
      this.chartC = null
      this.chartBars = []
      this.scaleLabels = []
      this.chartBackMs = 0
      this.axisLabels = []
      this.chartBg = null
      try {
        this.chartBorderW = mkDetail(widget.FILL_RECT, {
          x: CHART.x,
          y: CHART.y,
          w: CHART.w,
          h: CHART.h,
          radius: CHART.radius || 18,
          color: COLORS.grid
        })
      } catch (e) {}
      try {
        this.chartBg = mkDetail(widget.FILL_RECT, {
          x: CHART.x + 1,
          y: CHART.y + 1,
          w: CHART.w - 2,
          h: CHART.h - 2,
          radius: Math.max(4, (CHART.radius || 18) - 1),
          color: COLORS.chartBg
        })
      } catch (e) {
        this.chartBg = null
      }
      try {
        if (widget.CANVAS) {
          this.chartC = mkDetail(widget.CANVAS, {
            x: CHART.x,
            y: CHART.y,
            w: CHART.w,
            h: CHART.h
          })
          if (this.chartC && typeof this.chartC.drawLine !== 'function') {
            this.chartC = null
          }
        }
      } catch (e) {
        this.chartC = null
      }
      let tapped = this.bindChartTap(this.chartC)
      if (!tapped) tapped = this.bindChartTap(this.chartBg)
      if (!tapped) {
        try {
          mkDetail(widget.TEXT, {
            ...CHART_TAP,
            click_func: (info) => {
              if (this.settingsOpen) return
              this.onChartTap(info)
            }
          })
        } catch (e) {}
      }
      const padT = CHART_PAD_T
      const innerH = CHART.h - CHART_PAD_T - CHART_PAD_B
      const labelH = CHART_SCALE_LABEL_H
      const scaleN = Math.max(CHART_TICKS.length, CHART_TICKS_TALL.length)
      for (let i = 0; i < scaleN; i++) {
        try {
          this.scaleLabels.push(
            mkDetail(widget.TEXT, {
              x: CHART.x + CHART.w - CHART_GUTTER,
              y: CHART.y,
              w: CHART_GUTTER - CHART_SCALE_PAD_R,
              h: labelH,
              color: COLORS.axisText,
              text_size: CHART_SCALE_SIZE,
              align_h: align.RIGHT,
              align_v: align.CENTER_V,
              text: ''
            })
          )
        } catch (e) {}
      }
      this.updateScaleLabels(CHART_MIN, CHART_MAX, padT, innerH, chartTicks(getGlucoseUnit(), false).values)
      const axisW = CHART_AXIS_LABEL_W
      for (let i = 0; i < 6; i++) {
        try {
          this.axisLabels.push(
            mkDetail(widget.TEXT, {
              ...CHART_AXIS,
              x: CHART.x + CHART_PAD_L,
              w: axisW,
              align_h: align.CENTER_H,
              text: ''
            })
          )
        } catch (e) {}
      }
    },

    clampChartBack(ms) {
      return Math.max(0, Math.min(this.chartMaxBackMs(), ms))
    },

    stepChart(dir) {
      this.chartBackMs = this.clampChartBack((this.chartBackMs || 0) + dir * this.chartStepMs())
      this.drawChart()
    },

    updateScaleLabels(min, max, padT, innerH, ticks) {
      if (!this.scaleLabels || !this.scaleLabels.length) return
      const labelH = CHART_SCALE_LABEL_H
      // Only as many labels as fit without overlapping; grid lines still
      // use every tick.
      const mgdl = isMgdl(getGlucoseUnit())
      const visible = fitScaleTicks(
        ticks || CHART_TICKS,
        min,
        max,
        padT,
        innerH,
        labelH,
        CHART_AXIS.y - CHART.y,
        CHART_SCALE_MIN_GAP
      )
      for (let i = 0; i < this.scaleLabels.length; i++) {
        const w = this.scaleLabels[i]
        if (!w) continue
        const mmol = visible[i]
        if (mmol == null) {
          try {
            w.setProperty(prop.MORE, {
              x: CHART.x + CHART.w - CHART_GUTTER,
              y: CHART.y,
              w: CHART_GUTTER - CHART_SCALE_PAD_R,
              h: labelH,
              text: ''
            })
          } catch (e) {
            setText(w, '', COLORS.axis)
          }
          continue
        }
        const cy = CHART.y + yAt(mmol, min, max, padT, innerH)
        const text = mgdl ? String(toMgdl(mmol)) : String(mmol)
        let y = Math.round(cy - labelH / 2)
        let alignV = align.CENTER_V
        if (y < CHART.y) {
          y = CHART.y
          alignV = align.TOP
        } else if (y + labelH > CHART_AXIS.y) {
          y = CHART_AXIS.y - labelH
          alignV = align.BOTTOM
        }
        try {
          w.setProperty(prop.MORE, {
            x: CHART.x + CHART.w - CHART_GUTTER,
            y: y,
            w: CHART_GUTTER - CHART_SCALE_PAD_R,
            h: labelH,
            text: text,
            align_v: alignV
          })
        } catch (e) {
          setText(w, text, COLORS.axis)
        }
      }
    },

    updateChartAxis(tStart, tEnd, xAtTime) {
      if (!this.axisLabels || !this.axisLabels.length) return
      const padL = CHART_PAD_L
      const innerW = CHART.w - CHART_PAD_L - CHART_GUTTER
      const span = Math.max(1, tEnd - tStart)
      const atX = (at) =>
        xAtTime ? xAtTime(at) : padL + ((at - tStart) / span) * innerW
      const labelW = CHART_AXIS_LABEL_W
      const ticks = this.axisTicks(tStart, tEnd)
      const left = CHART.x + CHART_AXIS_INSET
      const right = CHART.x + CHART.w - CHART_GUTTER
      const slots = []
      for (let i = 0; i < ticks.length; i++) {
        let x = Math.round(CHART.x + atX(ticks[i]) - labelW / 2)
        let alignH = align.CENTER_H
        if (x < left) {
          x = left
          alignH = align.LEFT
        } else if (x + labelW > right) {
          x = right - labelW
          alignH = align.RIGHT
        }
        slots.push({ x: x, alignH: alignH, text: fmtClock(ticks[i]), skip: false })
      }
      let lastShown = -1
      for (let i = 0; i < slots.length; i++) {
        if (lastShown >= 0 && slots[i].x < slots[lastShown].x + labelW) {
          slots[lastShown].skip = true
        }
        lastShown = i
      }
      for (let i = 0; i < this.axisLabels.length; i++) {
        const w = this.axisLabels[i]
        if (!w) continue
        const slot = slots[i] && !slots[i].skip ? slots[i] : null
        if (!slot) {
          try {
            w.setProperty(prop.MORE, {
              x: left,
              y: CHART_AXIS.y,
              w: labelW,
              h: CHART_AXIS.h,
              text: ''
            })
          } catch (e) {
            setText(w, '', COLORS.axis)
          }
          continue
        }
        try {
          w.setProperty(prop.MORE, {
            x: slot.x,
            y: CHART_AXIS.y,
            w: labelW,
            h: CHART_AXIS.h,
            text: slot.text,
            align_h: slot.alignH
          })
        } catch (e) {
          setText(w, slot.text, COLORS.axis)
        }
      }
    },

    drawChart(points) {
      if (this.view !== 'detail') {
        // No chart on the face; it is drawn when the detail view opens.
        this.chartDirty = true
        return
      }
      const list = points || loadHistory(this.chartNeedFromMs())
      if (this.chartC) {
        this.drawCanvasChart(list)
        return
      }
      this.drawBarChart(list)
    },

    drawCanvasChart(points) {
      const c = this.chartC
      const win = visibleWindow(points, this.chartBackMs, this.chartWindowMs())
      const list = downsample(win.list, CHART_DRAW_MAX)
      const tStart = win.tStart
      const tEnd = win.tEnd
      const windowMs = this.chartWindowMs()
      const gapMs = Math.max(8 * 60000, (2 * windowMs) / CHART_DRAW_MAX)
      const w = CHART.w
      const h = CHART.h
      const range = this.chartRange(win.list)
      const min = range.min
      const max = range.max
      const padL = CHART_PAD_L
      const padR = CHART_GUTTER
      const padT = CHART_PAD_T
      const innerW = w - padL - padR
      const innerH = h - CHART_PAD_T - CHART_PAD_B
      const span = Math.max(1, tEnd - tStart)
      this.updateScaleLabels(min, max, padT, innerH, range.ticks)
      try {
        if (typeof c.clear === 'function') {
          c.clear({ x: 0, y: 0, w: w, h: h })
        }
      } catch (e) {}
      try {
        c.drawRect({
          x1: 0,
          y1: 0,
          x2: w - 1,
          y2: h - 1,
          color: COLORS.chartBg
        })
      } catch (e) {}

      const paintLine = (x1, y1, x2, y2, color, width) => {
        try {
          if (typeof c.setPaint === 'function') {
            c.setPaint({ color, line_width: width || 2 })
          }
          c.drawLine({ x1, y1, x2, y2, color })
        } catch (e) {}
      }

      const alarms = getAlarms()
      const lowAlarm = (alarms && alarms.low && alarms.low.mmol) || 3.9
      const highAlarm = (alarms && alarms.high && alarms.high.mmol) || 10.0

      if (highAlarm >= min && lowAlarm <= max) {
        const yHi = yAt(highAlarm, min, max, padT, innerH)
        const yLo = yAt(lowAlarm, min, max, padT, innerH)
        const y1 = Math.max(padT, Math.min(yHi, yLo))
        const y2 = Math.min(padT + innerH, Math.max(yHi, yLo))
        try {
          c.drawRect({
            x1: padL,
            y1: y1,
            x2: padL + innerW,
            y2: y2,
            color: COLORS.band
          })
        } catch (e) {}
      }
      for (let i = 0; i < range.ticks.length; i++) {
        const y = yAt(range.ticks[i], min, max, padT, innerH)
        paintLine(padL, y, padL + innerW, y, COLORS.grid, 1)
      }
      const paintThreshold = (mmol, color) => {
        if (mmol < min || mmol > max) return
        const y = yAt(mmol, min, max, padT, innerH)
        paintLine(padL, y, padL + innerW, y, color, 2)
      }
      paintThreshold(lowAlarm, COLORS.bad)
      paintThreshold(highAlarm, COLORS.warn)

      const xAtTime = (at) => padL + ((at - tStart) / span) * innerW
      const ticks = this.axisTicks(tStart, tEnd)
      for (let i = 0; i < ticks.length; i++) {
        const x = xAtTime(ticks[i])
        if (x < padL || x > padL + innerW) continue
        paintLine(x, padT, x, padT + innerH, COLORS.grid, 1)
      }
      if (!this.chartBackMs) {
        paintLine(padL + innerW, padT, padL + innerW, padT + innerH, COLORS.nowLine, 2)
      }

      this.updateChartAxis(tStart, tEnd, xAtTime)
      if (!list.length) return

      const n = list.length
      for (let i = 1; i < n; i++) {
        const dt = (list[i].at || 0) - (list[i - 1].at || 0)
        if (dt > gapMs) continue
        paintLine(
          xAtTime(list[i - 1].at),
          yAt(list[i - 1].mmol, min, max, padT, innerH),
          xAtTime(list[i].at),
          yAt(list[i].mmol, min, max, padT, innerH),
          glucoseColor(list[i].mmol),
          CHART_LINE_W
        )
      }

      const last = list[n - 1]
      const lx = xAtTime(last.at)
      const ly = yAt(last.mmol, min, max, padT, innerH)
      const dot = glucoseColor(last.mmol)
      try {
        if (typeof c.drawCircle === 'function') {
          c.drawCircle({
            center_x: lx,
            center_y: ly,
            radius: CHART_DOT_HALO_R,
            color: COLORS.chartBg
          })
          c.drawCircle({
            center_x: lx,
            center_y: ly,
            radius: CHART_DOT_R,
            color: dot
          })
        } else {
          c.drawRect({
            x1: lx - CHART_DOT_R,
            y1: ly - CHART_DOT_R,
            x2: lx + CHART_DOT_R,
            y2: ly + CHART_DOT_R,
            color: dot
          })
        }
      } catch (e) {}
    },

    drawBarChart(points) {
      const win = visibleWindow(points, this.chartBackMs, this.chartWindowMs())
      const bars = downsample(win.list, 36)
      if (!this.chartBars) this.chartBars = []
      const maxBars = 36
      while (this.chartBars.length < maxBars) {
        try {
          this.chartBars.push(
            mkDetail(widget.FILL_RECT, {
              x: CHART.x,
              y: CHART.y + CHART.h,
              w: 1,
              h: 1,
              color: COLORS.chartLine
            })
          )
        } catch (e) {
          break
        }
      }
      const range = this.chartRange(win.list)
      const min = range.min
      const max = range.max
      const plotW = CHART.w - CHART_GUTTER - CHART_PAD_L - 8
      const barW = Math.max(3, Math.floor((plotW - (maxBars - 1) * 2) / maxBars))
      const startX = CHART.x + CHART_PAD_L
      const innerH = CHART.h - CHART_PAD_T - CHART_PAD_B
      const baseY = CHART.y + CHART_PAD_T + innerH
      const span = Math.max(1, win.tEnd - win.tStart)
      const padL = CHART_PAD_L
      const innerW = CHART.w - CHART_PAD_L - CHART_GUTTER
      const xAtTime = (at) => padL + ((at - win.tStart) / span) * innerW
      this.updateScaleLabels(min, max, CHART_PAD_T, innerH, range.ticks)
      this.updateChartAxis(win.tStart, win.tEnd, xAtTime)
      for (let i = 0; i < this.chartBars.length; i++) {
        const bar = this.chartBars[i]
        const point = bars[i]
        if (!point) {
          try {
            bar.setProperty(prop.MORE, {
              x: startX,
              y: baseY,
              w: 1,
              h: 1
            })
          } catch (e) {}
          continue
        }
        const v = Math.max(min, Math.min(max, point.mmol))
        const bh = Math.max(3, Math.round(((v - min) / (max - min)) * innerH))
        const x = startX + ((point.at - win.tStart) / span) * (plotW - barW)
        try {
          bar.setProperty(prop.MORE, {
            x: Math.round(x),
            y: baseY - bh,
            w: barW,
            h: bh
          })
          bar.setProperty(prop.COLOR, glucoseColor(point.mmol))
        } catch (e) {}
      }
    },

    isStale() {
      return !!(this.lastAt && Date.now() - this.lastAt > staleGrayMs())
    },

    paintReading(sample) {
      const mmol = sample.mmol || 0
      const at = sample.at || 0
      const err = !!sample.hasError
      this.lastHasError = err
      this.lastMmol = mmol
      if (sample.rawMmol) this.lastRawMmol = sample.rawMmol
      if (sample.at) this.lastAt = sample.at
      if (sample.wearMinutes != null && sample.wearMinutes !== '') {
        this.lastWearMinutes = sample.wearMinutes
      }
      this.lastRate =
        sample.rate != null && Number.isFinite(Number(sample.rate)) ? Number(sample.rate) : null
      if (this.uiPaused) {
        this.chartDirty = true
        return
      }
      if (this.view !== 'detail') {
        this.chartDirty = true
        this.paintFace()
        return
      }
      const stale = this.isStale()
      const ageMin = stale && this.lastAt ? Math.max(1, Math.floor((Date.now() - this.lastAt) / 60000)) : 0
      if (
        at === this.lastPaintAt &&
        mmol === this.lastPaintMmol &&
        err === this.lastPaintErr &&
        stale === this.lastPaintStale &&
        (!stale || ageMin === this.lastPaintAgeMin)
      ) {
        if (this.lastMmol) this.hideStatus()
        return
      }
      const zoneColor = sample.hasError ? COLORS.bad : glucoseColor(mmol)
      const color = stale ? COLORS.muted : zoneColor
      const glucoseText = sample.hasError ? 'err' : fmtGlu(mmol)
      const trend = sample.hasError
        ? { arrow: '', delta: '' }
        : trendFor(mmol, sample.at || this.lastAt, this.lastRate)
      const trendSrcPath = trend.arrow ? trendSrc(trend.arrow, trendColorKey(zoneColor)) : ''
      let deltaText = trend.delta
      let deltaColor = COLORS.muted
      if (sample.hasError) {
        deltaText = this.lastLog || 'Sensor reading error'
        deltaColor = COLORS.warn
      } else if (stale) {
        deltaColor = COLORS.warn
        if (trend.delta) {
          deltaText = trend.delta + '  •  ' + ageMin + 'm ago'
        } else if (this.lastLog && this.lastLog.indexOf('Live') !== 0) {
          deltaText = ageMin + 'm ago  •  ' + this.lastLog.split('\n')[0]
        } else {
          deltaText = ageMin + 'm ago'
        }
      } else if (!deltaText) {
        deltaText = unitLabel(getGlucoseUnit())
      }
      // Recreated widgets land on top of the glucose tap layer; raise it after.
      let recreated = false
      if (glucoseText !== this.lastGlucoseText) {
        this.glucoseW = replaceTextWidget(this.glucoseW, GLUCOSE, glucoseText, color)
        this.lastGlucoseText = glucoseText
        recreated = true
      } else {
        setText(this.glucoseW, glucoseText, color)
      }
      if (trendSrcPath !== this.lastTrendSrc) {
        this.trendW = replaceTrendImg(this.trendW, trendSrcPath)
        this.lastTrendSrc = trendSrcPath
        recreated = true
      }
      if (this.unitW) {
        try {
          this.unitW.setProperty(prop.VISIBLE, !trendSrcPath)
        } catch (e) {}
      }
      if (deltaText !== this.lastDeltaText || deltaColor !== this.lastDeltaColor) {
        this.deltaW = replaceTextWidget(this.deltaW, DELTA, deltaText, deltaColor)
        this.lastDeltaText = deltaText
        this.lastDeltaColor = deltaColor
        recreated = true
      } else {
        setText(this.deltaW, deltaText, deltaColor)
      }
      if (recreated) this.raiseGlanceTap()
      this.lastPaintAt = at
      this.lastPaintMmol = mmol
      this.lastPaintErr = err
      this.lastPaintStale = stale
      this.lastPaintAgeMin = ageMin
      this.updateStatusDot()
      if (this.lastMmol) this.hideStatus()
    },

    noteCalFit(fit) {
      const key = calPtsText(fit)
      if (key === this.lastCalFitKey) return
      this.lastCalFitKey = key
      try {
        trace('cal fit ' + key)
      } catch (e) {}
    },

    calibrateTrend(trend, fit) {
      const out = []
      for (let i = 0; i < trend.length; i++) {
        const p = trend[i]
        if (!p || !p.mmol) continue
        const mmol = applyCal(p.mmol, fit.pts)
        out.push({
          mmol: mmol,
          minutesAgo: p.minutesAgo,
          rawMmol: p.mmol,
          mgdl: Math.round(mmol * MGDL_PER_MMOL)
        })
      }
      return out
    },

    showGlucose(sample, persist = true) {
      let mmol = sample.mmol || 0
      let rawMmol = sample.rawMmol || 0
      let mgdl = sample.mgdl
      if (persist && !sample.hasError) {
        const raw = rawMmol || mmol
        if (raw) {
          rawMmol = raw
          const fit = getCalFit()
          mmol = applyCal(raw, fit.pts)
          mgdl = Math.round(mmol * MGDL_PER_MMOL)
          this.noteCalFit(fit)
          if (sample.trend && sample.trend.length) {
            try {
              backfillHistory(this.calibrateTrend(sample.trend, fit))
            } catch (e) {}
          }
        }
      }
      if (sample.at) this.lastAt = sample.at
      if (persist) {
        const at = sample.at || Date.now()
        this.lastAt = at
        if (sample.hasError) {
          this.setStatus('Sensor sent an error frame')
        }
        keepPageAwake()
        saveLastReading({
          mmol,
          rawMmol: rawMmol || this.lastRawMmol || mmol,
          mgdl,
          wearMinutes: sample.wearMinutes,
          hasError: sample.hasError,
          at
        })
        if (!sample.hasError) this.noteSensorStart(at, sample.wearMinutes)
        // A Dexcom reading updates activationMs; repaint on the next call.
        this.lastLifeKey = ''
        if (this.view !== 'detail' && !this.uiPaused) this.paintLife()
        if (!sample.hasError && mmol) {
          this.bleStuckNotedAt = 0
          // Every reading, also in range: alarms.js decides on first and repeat.
          postGlucoseAlarm(zoneForMmol(mmol), mmol)
        }
        this.clearRelaunchTimer()
        this.checkServiceAlive()
      }
      if (mmol && !sample.hasError) {
        pushHistory({
          mmol,
          rawMmol: rawMmol || sample.rawMmol || this.lastRawMmol || mmol,
          wearMinutes: sample.wearMinutes,
          at: this.lastAt || sample.at || Date.now(),
          hasError: false
        })
      }
      this.paintReading({
        mmol,
        rawMmol: rawMmol || sample.rawMmol || this.lastRawMmol || mmol,
        hasError: sample.hasError,
        at: this.lastAt || sample.at,
        rate: sample.rate,
        wearMinutes:
          sample.wearMinutes != null ? sample.wearMinutes : this.lastWearMinutes
      })
      if (this.uiPaused) this.chartDirty = true
      else this.drawChart()
    }
  })
)
