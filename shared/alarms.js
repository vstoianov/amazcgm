import { notify } from '@zos/notification'
import { Vibrator, VIBRATOR_SCENE_CALL, VIBRATOR_SCENE_TIMER } from '@zos/sensor'
import { create as createMedia, id as mediaId } from '@zos/media'
import {
  getAlarms,
  getGlucoseUnit,
  clampAlarmDuration,
  loadAlarmState,
  saveAlarmState
} from './session'
import { alarmDue, isAlarmZone } from './alarm-repeat'
import { fmtGlucose, unitLabel } from './units'
import { trace, flushTrace } from './trace'

const MIN_ALARM_VOLUME = 85
// 30 s of the alarm tone (mono, 32 kbps): one play covers any duration, so
// the sound no longer depends on COMPLETE re-creating the player, which on
// some watches never happened (only the first 1.65 s cycle was heard).
const ALARM_FILE_LONG = 'alarm_long.mp3'
const ALARM_LONG_MS = 30000
// The short tone, looped on COMPLETE: fallback if the long file won't play.
const ALARM_FILE = 'alarm.mp3'
const ALARM_SHORT_MS = 1650
// Watchdog: checks a running alarm sound and restarts it if it stopped early.
const WATCHDOG_MS = 1000
// A prepare that has not started playback after this is retried.
const PREPARE_STALL_MS = 3000
const WATCHDOG_RESTART_MAX = 6
// A COMPLETE this soon after the start belongs to the sound before it.
const COMPLETE_MIN_MS = 500

let vibrator = null
let vibrateTimer = 0
let player = null
// The one player of this process, reused for every sound: the media API has
// no release, and creating one per sound ended in "audio player unavailable"
// with a silent alarm (Bip Max, 22 Dec).
let keptPlayer = null
let cycleRetried = false
let audioStopTimer = 0
let audioEndAt = 0
let watchdogTimer = 0
let watchdogRestarts = 0
// The long file failed to play in this process: use the short loop.
let useShortFile = false
let cycleN = 0
let cycleCreatedAt = 0
let cycleStartedAt = 0
let cycleLenMs = 0
let notStartedTicks = 0
let savedVolume = -1

function safeTrace(msg) {
  try {
    trace(msg)
  } catch (e) {}
}

function getVibrator() {
  if (!vibrator) {
    try {
      vibrator = new Vibrator()
    } catch (e) {}
  }
  return vibrator
}

function stopVibrate() {
  if (vibrateTimer) {
    try {
      if (typeof clearTimeout === 'function') clearTimeout(vibrateTimer)
    } catch (e) {}
    vibrateTimer = 0
  }
  if (!vibrator) return
  try {
    vibrator.stop()
  } catch (e) {}
}

function releaseCurrentPlayer(restoreVol) {
  const p = player
  player = null
  if (!p) return
  try {
    p.stop()
  } catch (e) {}
  if (restoreVol && savedVolume >= 0) {
    try {
      p.setVolume(savedVolume)
    } catch (e) {}
    savedVolume = -1
  }
}

/** True while an alarm sound is meant to be playing. */
export function isAlertPlaying() {
  return !!audioEndAt && Date.now() < audioEndAt
}

function stopWatchdog() {
  if (!watchdogTimer) return
  try {
    if (typeof clearInterval === 'function') clearInterval(watchdogTimer)
  } catch (e) {}
  watchdogTimer = 0
}

/** The player's state says it is playing (null when unknown). */
function playerStarted(p) {
  try {
    if (!p || typeof p.getStatus !== 'function' || !p.state || p.state.STARTED == null) return null
    return p.getStatus() === p.state.STARTED
  } catch (e) {
    return null
  }
}

function watchdogTick() {
  if (!audioEndAt) {
    stopWatchdog()
    return
  }
  const now = Date.now()
  const left = audioEndAt - now
  if (left <= 300) return
  let why = ''
  if (!player) {
    why = 'no player'
  } else if (!cycleStartedAt) {
    if (now - cycleCreatedAt > PREPARE_STALL_MS) why = 'prepare stalled'
  } else if (now - cycleStartedAt > cycleLenMs + 1000) {
    why = 'no complete'
  } else {
    const on = playerStarted(player)
    notStartedTicks = on === false ? notStartedTicks + 1 : 0
    if (notStartedTicks >= 2) why = 'stopped'
  }
  if (!why) return
  if (why === 'prepare stalled') keptPlayer = null
  // A cycle that played to its end without COMPLETE is the short loop's
  // normal case on some watches: no limit. Failures are limited.
  if (why !== 'no complete') {
    if (watchdogRestarts >= WATCHDOG_RESTART_MAX) {
      safeTrace('audio watchdog gave up (' + why + ')')
      stopAlertAudio()
      return
    }
    watchdogRestarts++
  }
  notStartedTicks = 0
  safeTrace('audio watchdog restart (' + why + ') left=' + left + 'ms')
  startOneCycle(false)
}

export function stopAlertAudio() {
  audioEndAt = 0
  stopWatchdog()
  cycleCreatedAt = 0
  cycleStartedAt = 0
  if (audioStopTimer) {
    try {
      if (typeof clearTimeout === 'function') clearTimeout(audioStopTimer)
    } catch (e) {}
    audioStopTimer = 0
  }
  releaseCurrentPlayer(true)
}

/** The kept player, or a new one with its listeners. Null if none comes. */
function obtainPlayer() {
  if (keptPlayer) return keptPlayer
  let p = null
  try {
    if (typeof createMedia === 'function' && mediaId && mediaId.PLAYER != null) {
      p = createMedia(mediaId.PLAYER)
    }
  } catch (e) {
    safeTrace('audio create err ' + ((e && e.message) || e))
    p = null
  }
  if (!p) return null
  listenPlayer(p)
  keptPlayer = p
  return p
}

/** Once per player; the events belong to the cycle that runs now. */
function listenPlayer(p) {
  try {
    p.addEventListener(p.event.PREPARE, (result) => {
      // cycleStartedAt: this cycle plays already, the event is an old one's.
      if (p !== player || cycleStartedAt) return
      if (!audioEndAt || Date.now() >= audioEndAt) {
        stopAlertAudio()
        return
      }
      if (!result) {
        let st = -1
        try {
          if (typeof p.getStatus === 'function') st = p.getStatus()
        } catch (e) {}
        safeTrace('audio prepare fail status=' + st + ' retry=' + (cycleRetried ? 1 : 0))
        prepareFailed(cycleRetried)
        return
      }
      try {
        p.start()
        cycleStartedAt = Date.now()
      } catch (e) {
        safeTrace('audio start err ' + ((e && e.message) || e))
        prepareFailed(true)
      }
    })
  } catch (e) {}

  try {
    if (p.event && p.event.PLAY != null) {
      p.addEventListener(p.event.PLAY, (result) => {
        if (p !== player) return
        safeTrace('audio play result=' + (result ? 1 : 0))
        if (result === false) {
          prepareFailed(true)
        }
      })
    }
  } catch (e) {}

  try {
    p.addEventListener(p.event.COMPLETE, () => {
      if (p !== player) return
      // The stop before a restart may report the old sound as complete.
      if (!cycleStartedAt || Date.now() - cycleStartedAt < COMPLETE_MIN_MS) return
      if (audioEndAt && Date.now() + 250 < audioEndAt) {
        startOneCycle(false)
        return
      }
      stopAlertAudio()
    })
  } catch (e) {}
}

function startOneCycle(retried) {
  if (!audioEndAt || Date.now() >= audioEndAt) {
    stopAlertAudio()
    return
  }
  releaseCurrentPlayer(false)
  const reused = !!keptPlayer
  const p = obtainPlayer()
  if (!p) {
    safeTrace('audio player unavailable')
    try {
      flushTrace()
    } catch (e) {}
    // The watchdog tries again while the alarm lasts.
    if (!watchdogTimer) stopAlertAudio()
    return
  }
  player = p
  cycleRetried = !!retried
  cycleN++
  cycleCreatedAt = Date.now()
  cycleStartedAt = 0
  notStartedTicks = 0
  const file = useShortFile ? ALARM_FILE : ALARM_FILE_LONG
  cycleLenMs = useShortFile ? ALARM_SHORT_MS : ALARM_LONG_MS
  if (cycleN <= 2 || !useShortFile) {
    safeTrace('audio cycle n=' + cycleN + ' ' + file + ' left=' + (audioEndAt - Date.now()) + 'ms' + (reused ? ' reused' : ''))
  }

  try {
    if (typeof p.getVolume === 'function' && typeof p.setVolume === 'function') {
      const cur = Number(p.getVolume())
      if (Number.isFinite(cur) && cur >= 0 && cur < MIN_ALARM_VOLUME) {
        if (savedVolume < 0) savedVolume = cur
        const ok = p.setVolume(MIN_ALARM_VOLUME)
        safeTrace('audio vol cur=' + cur + ' set=' + MIN_ALARM_VOLUME + ' ok=' + (ok ? 1 : 0))
      } else {
        safeTrace('audio vol cur=' + cur)
      }
    }
  } catch (e) {}

  try {
    p.setSource(p.source.FILE, { file: file })
    p.prepare()
  } catch (e) {
    safeTrace('audio prepare throw ' + ((e && e.message) || e))
    prepareFailed(retried)
  }
}

/** Retry once; then fall back from the long file to the short loop. */
function prepareFailed(retried) {
  // Reuse failed: the next cycle gets a new player.
  keptPlayer = null
  if (!retried) {
    startOneCycle(true)
  } else if (!useShortFile) {
    useShortFile = true
    safeTrace('audio long file failed: short loop')
    startOneCycle(false)
  } else {
    stopAlertAudio()
  }
}

function playAlertAudio(durationMs) {
  stopAlertAudio()
  audioEndAt = Date.now() + durationMs
  if (typeof setTimeout === 'function') {
    audioStopTimer = setTimeout(() => {
      audioStopTimer = 0
      stopAlertAudio()
    }, durationMs + 400)
  }
  watchdogRestarts = 0
  cycleN = 0
  if (typeof setInterval === 'function') {
    try {
      watchdogTimer = setInterval(watchdogTick, WATCHDOG_MS)
    } catch (e) {
      watchdogTimer = 0
    }
  }
  startOneCycle(false)
}

function startAlertVibrate(durationMs) {
  try {
    const v = getVibrator()
    if (!v) return
    stopVibrate()
    const scene = VIBRATOR_SCENE_CALL != null ? VIBRATOR_SCENE_CALL : VIBRATOR_SCENE_TIMER
    try {
      v.setMode({ mode: scene })
    } catch (e) {
      try {
        v.setMode(scene)
      } catch (e2) {}
    }
    try {
      v.start({ mode: scene })
    } catch (e) {
      try {
        v.start()
      } catch (e2) {}
    }
    if (typeof setTimeout === 'function') {
      vibrateTimer = setTimeout(() => {
        vibrateTimer = 0
        try {
          v.stop()
        } catch (e3) {}
      }, durationMs)
    }
  } catch (e) {}
}

/** One short vibration, e.g. to draw attention to a system prompt. */
export function buzz(durationMs) {
  startAlertVibrate(durationMs || 400)
}

export function playTestAlert(durationSec) {
  const sec = clampAlarmDuration(durationSec, 2)
  const ms = sec * 1000
  safeTrace('alarm test dur=' + sec + 's')
  startAlertVibrate(ms)
  playAlertAudio(ms)
}

const SIGNAL_ALARM_COOLDOWN_MS = 10 * 60 * 1000
let lastSignalAlarmAt = 0

/** Loud alert when no glucose can be read (BLE stuck, signal lost). */
export function postSignalAlarm(content, durationSec) {
  const now = Date.now()
  if (lastSignalAlarmAt && now - lastSignalAlarmAt < SIGNAL_ALARM_COOLDOWN_MS) return false
  lastSignalAlarmAt = now
  const sec = clampAlarmDuration(durationSec, 3)
  safeTrace('alarm signal ' + content)
  try {
    flushTrace()
  } catch (e) {}
  try {
    notify({
      title: 'AmazCGM',
      content: content,
      vibrate: 5,
      actions: [{ text: 'Open', file: 'page/index' }]
    })
  } catch (e) {}
  startAlertVibrate(sec * 1000)
  playAlertAudio(sec * 1000)
  return true
}

export function zoneForMmol(mmol) {
  const n = Number(mmol)
  if (!Number.isFinite(n) || n <= 0) return 'ok'
  const a = getAlarms()
  if (n <= a.low.mmol) return 'hypo'
  if (n >= a.high.mmol) return 'hyper'
  return 'ok'
}

/**
 * Call for every new reading, also one in range: alarms when glucose gets low
 * or high, and again every `repeat` minutes while it stays there.
 */
export function postGlucoseAlarm(zone, mmol) {
  const prev = loadAlarmState()
  if (!isAlarmZone(zone)) {
    if (prev.zone !== 'ok') saveAlarmState(alarmDue(prev, zone, 0, Date.now()).state)
    return
  }
  const a = getAlarms()
  const cfg = zone === 'hypo' ? a.low : a.high
  const next = alarmDue(prev, zone, cfg.repeat, Date.now())
  saveAlarmState(next.state)
  if (!next.due) return

  const durationSec = clampAlarmDuration(cfg.duration, 3)
  const durationMs = durationSec * 1000
  const unit = getGlucoseUnit()
  const text = fmtGlucose(mmol, unit) + ' ' + unitLabel(unit)
  const sound = !!cfg.sound
  safeTrace(
    'alarm ' +
      zone +
      ' ' +
      Number(mmol).toFixed(1) +
      ' sound=' +
      (sound ? 1 : 0) +
      ' dur=' +
      durationSec +
      's repeat=' +
      (cfg.repeat ? cfg.repeat + 'm' : 'off') +
      ' n=' +
      next.state.n
  )
  try {
    flushTrace()
  } catch (e) {}

  try {
    notify({
      title: 'AmazCGM',
      content: zone === 'hypo' ? 'Low glucose ' + text : 'High glucose ' + text,
      vibrate: sound ? 5 : 1,
      actions: [{ text: 'Open', file: 'page/index' }]
    })
  } catch (e) {}

  startAlertVibrate(durationMs)
  if (sound) {
    playAlertAudio(durationMs)
  }
}
