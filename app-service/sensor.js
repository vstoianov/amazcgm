import { exit } from '@zos/app-service'
import { notify } from '@zos/notification'
import { Time } from '@zos/sensor'
import { set as alarmSet } from '@zos/alarm'
import {
  loadLiveState,
  saveSvcAliveAt,
  getAlarms,
  getGlucoseUnit,
  getSensor,
  loadSvcSignalAt,
  saveSvcSignalAt,
  loadDexRelaunchAt,
  loadDexRelaunchUntil,
  loadAlarmState,
  loadSvcAlarm,
  saveSvcAlarm,
  dexcomPauseOf
} from '../shared/session'
import { isDexcomSensor, readingIntervalMs, staleAfterMs } from '../shared/sensor-config'
import {
  DEX_PERIOD_MS,
  SIGNAL_QUIET_BEFORE_MS,
  nextBroadcastIn,
  relaunchPending,
  serviceRelaunchDelayS,
  signalDue,
  dexSignalDue,
  DEX_SIGNAL_COOLDOWN_MS
} from '../shared/relaunch-timing'
import { serviceAlarmDue } from '../shared/alarm-repeat'
import { trace } from '../shared/trace'
import { fmtGlucose, unitLabel } from '../shared/units'

let alarmsMod = null

function alarmApi() {
  if (alarmsMod) return alarmsMod
  try {
    if (typeof require === 'function') {
      alarmsMod = require('../shared/alarms')
      try {
        trace('svc alarms lazy=require')
      } catch (e) {}
      return alarmsMod
    }
  } catch (e) {
    try {
      trace('svc alarms lazy err ' + (e && e.message ? e.message : e))
    } catch (e2) {}
  }
  try {
    trace('svc alarms lazy=notify-only')
  } catch (e) {}
  alarmsMod = { notifyOnly: true }
  return alarmsMod
}

/**
 * An alarm sound (up to 30 s) is still playing: exit() would cut it off.
 * The OS can still destroy the service on its own (~60 s after start).
 */
function alarmPlaying() {
  try {
    return !!(alarmsMod && alarmsMod.isAlertPlaying && alarmsMod.isAlertPlaying())
  } catch (e) {
    return false
  }
}

function zoneForMmol(mmol) {
  const n = Number(mmol)
  if (!Number.isFinite(n) || n <= 0) return 'ok'
  try {
    const a = getAlarms()
    if (n <= a.low.mmol) return 'hypo'
    if (n >= a.high.mmol) return 'hyper'
  } catch (e) {}
  return 'ok'
}

function postGlucose(zone, mmol) {
  const m = alarmApi()
  if (m && m.postGlucoseAlarm) {
    m.postGlucoseAlarm(zone, mmol)
    return
  }
  const unit = getGlucoseUnit()
  const text = fmtGlucose(mmol, unit) + ' ' + unitLabel(unit)
  post('AmazCGM', zone === 'hypo' ? 'Low glucose ' + text : 'High glucose ' + text, 5)
}

/** A low or high the page has not alarmed for (see serviceAlarmDue). */
function glucoseNoticeDue(zone, now, intervalMs) {
  if (zone === 'ok') return false
  const a = getAlarms()
  const cfg = zone === 'hypo' ? a.low : a.high
  return serviceAlarmDue(loadAlarmState(), loadSvcAlarm(), zone, cfg.repeat, now, intervalMs)
}

function postSignal(content) {
  const m = alarmApi()
  if (m && m.postSignalAlarm) {
    m.postSignalAlarm(content)
    return
  }
  post('AmazCGM', content, 5)
}

const RELAUNCH_EVERY_MS = 10 * 60 * 1000
const POPUP_NOTICE_TEXT = 'Close the pairing popup on the watch - readings are paused'

function serviceTiming() {
  let sensor = null
  try {
    sensor = getSensor()
  } catch (e) {}
  const dex = isDexcomSensor(sensor)
  const stale = staleAfterMs(sensor)
  const interval = readingIntervalMs(sensor)
  return {
    dex: dex,
    stale: stale,
    relaunch: dex ? interval * 2 : 120000,
    interval: interval,
    signal: Math.max(20 * 60 * 1000, stale + interval)
  }
}

/**
 * Dexcom only. 11 Dec: "No glucose" went out on every minute tick (this
 * service cannot load the cooldown in shared/alarms.js), and each one paused
 * the page 2.5-5 s later, also every page opened to read the next advert.
 * Now at most every 10 minutes, never in a relaunch tick and never in the
 * 90 s before an advert or a planned relaunch.
 */
function dexSignalAllowed(now, live, relaunchedNow, lastAt) {
  if (relaunchedNow) return false
  if (!dexSignalDue(now, lastAt, live && live.advertPhase)) return false
  return !dexQuietNow(now, live)
}

/** Dexcom: an advert or a planned relaunch within 90 s; a notification now would pause that page. */
function dexQuietNow(now, live) {
  const toAdvert = nextBroadcastIn(now, live && live.advertPhase, DEX_PERIOD_MS)
  if (toAdvert >= 0 && toAdvert <= SIGNAL_QUIET_BEFORE_MS) return true
  return relaunchPending(now, loadDexRelaunchAt(), SIGNAL_QUIET_BEFORE_MS)
}
// The page writes uiAliveAt once a minute (Time.onPerMinute, also with the
// screen off). 90s tolerates one late write; the two-tick confirmation below
// covers a blank read. The old 120s put the relaunch at kill + 4-5 min.
const CLOSED_RELAUNCH_MS = 90000
// Libre: two missed 1-minute packets. Dexcom uses serviceTiming().relaunch.
const STALE_NAG_MS = 10 * 60 * 1000
const TICK_TRACE_MS = 5 * 60 * 1000
const SVC_GRACE_MS = 30000

function post(title, content, vibrate) {
  try {
    notify({
      title: title,
      content: content,
      vibrate: vibrate || 0,
      actions: [{ text: 'Open', file: 'page/index' }]
    })
  } catch (e) {}
}

AppService({
  state: {
    timeSensor: null,
    staleNoted: false,
    startedAt: 0,
    lastRelaunchAt: 0,
    lastTraceAt: 0,
    rejectNoted: false,
    stuckNoted: false,
    lastGoodLive: null,
    unwantedCount: 0,
    uiDeadTicks: 0,
    timer: 0
  },

  onInit(params) {
    try {
      saveSvcAliveAt()
    } catch (e) {}
    this.state.staleNoted = false
    this.state.rejectNoted = false
    this.state.stuckNoted = false
    this.state.startedAt = Date.now()
    this.state.lastRelaunchAt = 0
    this.state.lastTraceAt = 0
    this.state.lastGoodLive = null
    this.state.unwantedCount = 0
    this.state.uiDeadTicks = 0

    try {
      const live = loadLiveState()
      const parsed = !!(live && live.parsed)
      const wanted = !!(live && live.wanted)
      const ageS = live && live.at ? Math.round((Date.now() - live.at) / 1000) : -1
      trace(
        'svc onInit params=' +
          (params == null ? '' : String(params)) +
          ' parsed=' +
          (parsed ? 1 : 0) +
          ' wanted=' +
          (wanted ? 1 : 0) +
          ' age=' +
          ageS +
          's'
      )
      if (parsed && wanted) {
        this.state.lastGoodLive = live
      }
    } catch (e) {
      try {
        trace('svc onInit err ' + (e && e.message ? e.message : e))
      } catch (e2) {}
    }

    this.checkReading(true)

    try {
      this.state.timeSensor = new Time()
      this.state.timeSensor.onPerMinute(() => this.checkReading(false, 'time'))
    } catch (e) {
      try {
        trace('svc timeSensor err ' + (e && e.message ? e.message : e))
      } catch (e2) {}
    }
    try {
      if (typeof setInterval === 'function') {
        this.state.timer = setInterval(() => this.checkReading(false, 'timer'), 60000)
      } else {
        trace('svc no setInterval')
      }
    } catch (e) {
      try {
        trace('svc timer err ' + (e && e.message ? e.message : e))
      } catch (e2) {}
    }
  },

  checkReading(silent, source) {
    try {
      const now = Date.now()
      try {
        saveSvcAliveAt()
      } catch (e) {}

      let rawLive = null
      try {
        rawLive = loadLiveState()
      } catch (e) {}

      const parsed = !!(rawLive && rawLive.parsed)
      if (parsed && rawLive.stopped) {
        // Disconnect in Settings: no relaunch, no alerts, until Connect.
        if (alarmPlaying()) return
        try {
          trace('svc exit user-stopped')
        } catch (e) {}
        try {
          exit()
        } catch (e) {}
        return
      }
      let live = rawLive
      if (!parsed) {
        if (this.state.lastGoodLive) {
          live = this.state.lastGoodLive
        }
        try {
          trace('svc blank live reuse=' + (this.state.lastGoodLive ? 1 : 0))
        } catch (e) {}
      } else if (rawLive.wanted) {
        this.state.unwantedCount = 0
        this.state.lastGoodLive = rawLive
      } else {
        this.state.unwantedCount = (this.state.unwantedCount || 0) + 1
        if (this.state.unwantedCount >= 2 && !alarmPlaying()) {
          try {
            trace('svc exit unwanted n=' + this.state.unwantedCount)
          } catch (e) {}
          try {
            exit()
          } catch (e) {}
          return
        }
        if (this.state.lastGoodLive) {
          live = this.state.lastGoodLive
        } else {
          return
        }
      }

      if (!live || (!live.wanted && !this.state.lastGoodLive)) {
        return
      }

      const limits = serviceTiming()
      const age = live.at ? now - live.at : limits.stale + 1
      const mmol = live.mmol || 0
      const zone = zoneForMmol(mmol)
      const uiFresh = !!(live.uiAliveAt && now - live.uiAliveAt < 20000)
      if (
        !silent &&
        !uiFresh &&
        age < limits.stale &&
        glucoseNoticeDue(zone, now, limits.interval)
      ) {
        saveSvcAlarm(zone, now)
        try {
          trace('svc alarm ' + zone + ' (missed by the app)')
        } catch (e) {}
        postGlucose(zone, mmol)
      }
      // The OS destroys this service ~60s after start (svc onDestroy in traces),
      // so the first per-minute tick must be allowed to act.
      const grace = now - (this.state.startedAt || 0) < SVC_GRACE_MS
      const lastAlive = Math.max(
        live.uiAliveAt || 0,
        live.pageClosedAt || 0,
        live.appClosedAt || 0
      )
      const uiDead = lastAlive > 0 && now - lastAlive > CLOSED_RELAUNCH_MS
      // The live file is written by another process without atomic rename,
      // so one read can be blank or carry an old snapshot. Relaunch only when
      // the UI looks dead on two consecutive ticks.
      if (!silent) {
        this.state.uiDeadTicks = uiDead ? (this.state.uiDeadTicks || 0) + 1 : 0
      }
      const uiDeadConfirmed = uiDead && (this.state.uiDeadTicks || 0) >= 2

      if (!silent) {
        try {
          trace('svc tick(' + (source || '?') + ')')
        } catch (e) {}
      }
      if (!silent && now - (this.state.lastTraceAt || 0) >= TICK_TRACE_MS) {
        this.state.lastTraceAt = now
        try {
          trace(
            'svc tick age=' +
              Math.round(age / 1000) +
              's ui=' +
              (lastAlive ? Math.round((now - lastAlive) / 1000) : -1) +
              's dead=' +
              (uiDead ? 1 : 0) +
              ' src=' +
              (source || '?')
          )
        } catch (e) {}
      }

      let dexSignalWanted = false
      if (!silent && !grace && live.parsed && live.at && age > limits.signal) {
        if (limits.dex) {
          // Posted after the relaunch step below (dexSignalAllowed).
          dexSignalWanted = true
        } else {
          // Covers any cause (stuck BLE, sensor out of range, page frozen).
          try {
            postSignal('No glucose for ' + Math.round(age / 60000) + ' min')
          } catch (e) {}
        }
      }
      if (live.bleStuckAt && age > limits.stale) {
        if (!silent && !grace && !this.state.stuckNoted) {
          this.state.stuckNoted = true
          postSignal('No glucose: watch Bluetooth stuck. Reboot the watch')
        }
      } else if (live.unlockRejectedAt && age > limits.stale) {
        this.state.stuckNoted = false
        if (!silent && !grace && !this.state.rejectNoted) {
          this.state.rejectNoted = true
          post('AmazCGM', 'Sensor ignores unlock. Re-scan it with the phone, then Sync', 0)
        }
      } else {
        this.state.stuckNoted = false
        this.state.rejectNoted = false
        if (age > limits.stale && !silent && !grace && uiDead && now - lastAlive > STALE_NAG_MS) {
          if (!this.state.staleNoted && !(limits.dex && dexQuietNow(now, live))) {
            this.state.staleNoted = true
            post('AmazCGM', 'Open the app to reconnect the sensor', 0)
          }
        } else if (age <= limits.stale || !uiDead) {
          this.state.staleNoted = false
        }
      }
      // Dexcom with a known advert phase: open the page 15 s before the
      // advert, once per advert, unless the page's own alarm covers it.
      // Libre, or no phase yet: as before (2 s, at most every 10 minutes).
      const dexTimed = limits.dex && nextBroadcastIn(now, live.advertPhase, DEX_PERIOD_MS) >= 0
      // A paused Dexcom client waits for Connect or Sync: reopening the page
      // only stops it again (20 Dec: every 5-20 minutes, all afternoon).
      let paused = ''
      if (limits.dex) {
        try {
          paused = dexcomPauseOf(getSensor())
        } catch (e) {}
      }
      if (paused && uiDeadConfirmed && this.state.pauseNoted !== paused) {
        this.state.pauseNoted = paused
        try {
          trace('svc relaunch skipped: paused ' + paused)
        } catch (e) {}
      } else if (!paused) {
        this.state.pauseNoted = ''
      }
      let relaunchedNow = false
      // Dexcom: a closed page is reason enough. Waiting for a reading 10 min
      // old skipped the 18:17 broadcast, and the service was gone before the
      // next (26 Dec). While the page's own alarms run, they do it.
      const chained = limits.dex && relaunchPending(now, loadDexRelaunchUntil(), 24 * 60 * 60 * 1000)
      if (!uiDead || (!limits.dex && age <= limits.relaunch)) {
        this.state.lastRelaunchAt = 0
      } else if (
        !paused &&
        !chained &&
        !silent &&
        !grace &&
        uiDeadConfirmed &&
        live.wanted &&
        now - (this.state.lastRelaunchAt || 0) >= (dexTimed ? DEX_PERIOD_MS - 30000 : RELAUNCH_EVERY_MS)
      ) {
        let delay = 2
        if (dexTimed) {
          delay = serviceRelaunchDelayS(now, live.advertPhase, DEX_PERIOD_MS)
        }
        if (delay >= 0) {
          this.state.lastRelaunchAt = now
          relaunchedNow = true
          try {
            trace(
              'svc relaunch ui=' +
                Math.round((now - lastAlive) / 1000) +
                's age=' +
                Math.round(age / 1000) +
                's' +
                (dexTimed ? ' in ' + delay + 's (advert)' : '')
            )
          } catch (e) {}
          try {
            alarmSet({ url: 'page/index', delay: delay, param: 'svc' })
          } catch (e) {}
        }
      }
      // 21 Dec: a "pair?" popup after the sensor hung up froze the page for
      // 17 min; relaunch alarms wait behind it and no app can close it. Ask
      // the user as soon as the page is confirmed frozen, not at 20 min. The
      // page is frozen already, so the advert quiet time does not apply.
      let popupNoted = false
      if (
        limits.dex &&
        live.popupAt &&
        uiDeadConfirmed &&
        !paused &&
        !silent &&
        !grace &&
        // Its own cooldown: a "No glucose" just before must not delay it.
        signalDue(now, this.state.popupNotedAt || 0, DEX_SIGNAL_COOLDOWN_MS)
      ) {
        popupNoted = true
        this.state.popupNotedAt = now
        this.noteSignalAt(now)
        try {
          trace('svc popup notice posted (popup ' + Math.round((now - live.popupAt) / 1000) + 's)')
        } catch (e) {}
        post('AmazCGM', POPUP_NOTICE_TEXT, 5)
      }
      if (dexSignalWanted && !popupNoted && dexSignalAllowed(now, live, relaunchedNow, this.lastSignalAt())) {
        this.noteSignalAt(now)
        try {
          trace('svc signal posted (age ' + Math.round(age / 60000) + ' min)')
        } catch (e) {}
        try {
          // Paused for a rebond: only Connect in the app gets readings back.
          const hint = paused === 'rebond' ? ' · open AmazCGM and tap Connect' : ''
          postSignal('No glucose for ' + Math.round(age / 60000) + ' min' + hint)
        } catch (e) {}
      }
    } catch (e) {
      try {
        trace('svc tick err ' + (e && e.message ? e.message : e))
      } catch (e2) {}
    }
  },

  /**
   * Last "No glucose" time: the file, or this service's own memory when a
   * read of the file came back blank (22 Dec: posted every minute).
   */
  lastSignalAt() {
    let fromFile = 0
    try {
      fromFile = loadSvcSignalAt()
    } catch (e) {}
    return Math.max(fromFile || 0, this.state.signalAt || 0)
  },

  noteSignalAt(now) {
    this.state.signalAt = now
    try {
      saveSvcSignalAt(now)
    } catch (e) {}
  },

  onDestroy() {
    if (this.state.timer) {
      try {
        if (typeof clearInterval === 'function') clearInterval(this.state.timer)
      } catch (e) {}
      this.state.timer = 0
    }
    try {
      trace('svc onDestroy')
    } catch (e) {}
  }
})
