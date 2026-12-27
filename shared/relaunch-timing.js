/**
 * Timing for reopening the app around a Dexcom ONE+ advert, and for the
 * service's "No glucose" notification. Pure functions, tested in
 * relaunch-timing.test.mjs.
 *
 * 11 Dec log: the ONE+ advertises once every 5 minutes (hh:m1:03, hh:m6:03).
 * A page opened by an alarm runs about 25 s when nothing keeps it, so it can
 * read only when it is open at an advert. The service reopened it every
 * 3 minutes at hh:mm:04 and missed every advert.
 */

export const DEX_PERIOD_MS = 5 * 60 * 1000
/** Open the page this long before the advert: the alarm takes ~3.5 s, the scan starts ~1 s later. */
export const RELAUNCH_LEAD_MS = 15000
/** Shortest alarm delay used. */
export const MIN_ALARM_S = 2
/** Below this, opening at once is too late for the advert: use the next one. */
const MIN_LAUNCH_MS = MIN_ALARM_S * 1000 + 5000
/** The page's own alarm when the advert phase is unknown. */
export const UNKNOWN_PHASE_RELAUNCH_S = 60
/** The service ticks once a minute; this window holds exactly one tick per advert. */
export const SERVICE_WINDOW_MIN_MS = RELAUNCH_LEAD_MS + 3000
export const SERVICE_WINDOW_MAX_MS = SERVICE_WINDOW_MIN_MS + 62000
/** "No glucose" at most this often (the page's postSignalAlarm uses the same). */
export const SIGNAL_COOLDOWN_MS = 10 * 60 * 1000
/** No notification this close before an advert: it pauses the page opened for it. */
export const SIGNAL_QUIET_BEFORE_MS = 90000

function validPhase(phase, period) {
  const p = Number(phase)
  return Number.isFinite(p) && p >= 0 && p < period
}

/** ms until the next advert at this phase, in (0, period]; -1 when the phase is unknown. */
export function nextBroadcastIn(now, phase, period = DEX_PERIOD_MS) {
  if (!validPhase(phase, period)) return -1
  const mod = ((Number(now) % period) + period) % period
  let d = Number(phase) - mod
  if (d <= 0) d += period
  return d
}

/**
 * Alarm delay in seconds so the page opens leadMs before the next advert.
 * An advert too close to reach is skipped for the one after it.
 * -1 when the phase is unknown.
 */
export function relaunchDelayS(now, phase, period = DEX_PERIOD_MS, leadMs = RELAUNCH_LEAD_MS) {
  const d = nextBroadcastIn(now, phase, period)
  if (d < 0) return -1
  let ms = d - leadMs
  if (ms < MIN_ALARM_S * 1000) {
    if (d >= MIN_LAUNCH_MS) return MIN_ALARM_S
    ms += period
  }
  return Math.round(ms / 1000)
}

/** Alarms set when the page closes: one before each advert of the next hour. */
export const RELAUNCH_CHAIN_N = 12

/**
 * Alarm delays in seconds for the next `count` adverts. One alarm was not
 * enough: Zepp OS ignored about 1 in 4 (26 Dec: due 18:12:40 and 18:42:42,
 * the app stayed closed for 20 and 6 minutes). Unknown phase: after a
 * minute, then once per period.
 */
export function relaunchChainS(now, phase, count = RELAUNCH_CHAIN_N, period = DEX_PERIOD_MS) {
  const known = relaunchDelayS(now, phase, period)
  const first = known >= 0 ? known : UNKNOWN_PHASE_RELAUNCH_S
  // A first alarm cut short opens late; the others are timed from its advert.
  const advert = known >= 0 ? Number(now) + first * 1000 + nextBroadcastIn(Number(now) + first * 1000, phase, period) : 0
  const base = known >= 0 ? (advert - RELAUNCH_LEAD_MS - Number(now)) / 1000 : first
  const out = [first]
  for (let i = 1; i < count; i++) out.push(Math.round(base + (i * period) / 1000))
  return out
}

/**
 * The service's relaunch delay in seconds, only from the one per-minute tick
 * that falls 18–80 s before the advert; -1 on every other tick or when the
 * phase is unknown.
 */
export function serviceRelaunchDelayS(now, phase, period = DEX_PERIOD_MS) {
  const d = nextBroadcastIn(now, phase, period)
  if (d < SERVICE_WINDOW_MIN_MS || d > SERVICE_WINDOW_MAX_MS) return -1
  return Math.max(MIN_ALARM_S, Math.round((d - RELAUNCH_LEAD_MS) / 1000))
}

/**
 * The page's minute tick may start the scan when the advert is no more than
 * this beyond one minute away: the next tick would come less than this
 * before it. Ticks fire at hh:mm:00.2–01.0, the scan starts ~0.1 s after.
 * It was 1 s: with a phase stored 4 s late the scan began after the advert
 * (26 Dec, 19:03:00).
 */
export const TICK_MIN_LEAD_MS = 10000
/** A planned wake this far past the advert is still for that advert. */
const TICK_DUE_SLACK_MS = 5000

/**
 * True when this minute tick should start the scan: it is the last tick
 * before the next advert (at least TICK_MIN_LEAD_MS before it), and the
 * planned wake (dueAt) is for that advert or earlier, so a longer wait (the
 * phone retry) is not cut short.
 *
 * 11 Dec evening log: with the screen off the page's timers fired 17 s to
 * over 3 minutes late, the scan started after the ~6.5 s advert, and half the
 * readings were missed. The minute tick came on time.
 */
export function tickStartDue(now, phase, dueAt, period = DEX_PERIOD_MS) {
  const d = nextBroadcastIn(now, phase, period)
  if (d <= 0 || d > 60000 + TICK_MIN_LEAD_MS) return false
  const due = Number(dueAt)
  if (!Number.isFinite(due) || due <= 0) return false
  return due - Number(now) <= d + TICK_DUE_SLACK_MS
}

/** A broadcast heard this much late is still the same broadcast (weak signal). */
const PHASE_LATE_MS = 8000
/** ... and moves the stored phase by no more than this, for a slow clock drift. */
const PHASE_CREEP_MS = 1000

/**
 * The phase to store for an advert heard at `at`. Under a weak signal the
 * first packet heard can be seconds into the ~6.5 s broadcast (26 Dec: 4.4 s),
 * and the next scan would start too late. An earlier one is taken as it is.
 */
export function heardPhase(at, stored, period = DEX_PERIOD_MS) {
  const heard = ((Number(at) % period) + period) % period
  if (!validPhase(stored, period)) return heard
  const late = (heard - Number(stored) + period) % period
  if (late <= PHASE_CREEP_MS || late > PHASE_LATE_MS) return heard
  return (Number(stored) + PHASE_CREEP_MS) % period
}

/** The service writes its time once a minute; seen this recently it is alive. */
export const SVC_ALIVE_MS = 5 * 60 * 1000

/** True when the service was seen in the last 5 minutes. */
export function svcSeenAlive(now, seenAt) {
  const seen = Number(seenAt)
  return seen > 0 && Number(now) - seen < SVC_ALIVE_MS
}

/**
 * The service's file read back empty: restart it? A read during its once a
 * minute write is empty too, so not while it was seen a moment ago (26 Dec:
 * a healthy service was restarted in the middle of a sensor connection).
 * Not seen lately: one empty read is ignored while Zepp OS says it runs.
 */
export function svcBlankRestart(now, seenAt, running, blankAgain) {
  if (svcSeenAlive(now, seenAt)) return false
  return !running || !!blankAgain
}

/** True when a relaunch alarm is due within the next ms (or fired in the last 60 s). */
export function relaunchPending(now, dueAt, withinMs) {
  const due = Number(dueAt)
  if (!Number.isFinite(due) || due <= 0) return false
  const left = due - Number(now)
  return left > -60000 && left <= withinMs
}

/** Dexcom: one "No glucose" per missed reading (the ONE+ sends every 5 min). */
export const DEX_SIGNAL_COOLDOWN_MS = DEX_PERIOD_MS - 30000
/** Dexcom "No glucose" goes out this long after the advert, once its try ended. */
export const DEX_SIGNAL_AFTER_MIN_MS = 15000
export const DEX_SIGNAL_AFTER_MAX_MS = 120000

/**
 * Dexcom "No glucose": at most once per period, and only in the 2 minutes
 * after an advert, when that reading has been missed. Unknown phase: the
 * 10-minute cooldown.
 */
export function dexSignalDue(now, lastAt, phase) {
  const toNext = nextBroadcastIn(now, phase, DEX_PERIOD_MS)
  if (toNext < 0) return signalDue(now, lastAt)
  if (!signalDue(now, lastAt, DEX_SIGNAL_COOLDOWN_MS)) return false
  const since = DEX_PERIOD_MS - toNext
  return since >= DEX_SIGNAL_AFTER_MIN_MS && since <= DEX_SIGNAL_AFTER_MAX_MS
}

/** True when the cooldown since the last "No glucose" notification has passed. */
export function signalDue(now, lastAt, cooldownMs = SIGNAL_COOLDOWN_MS) {
  const last = Number(lastAt)
  if (!Number.isFinite(last) || last <= 0) return true
  // A clock moved back: do not stay silent until it catches up.
  if (last > Number(now)) return true
  return Number(now) - last >= cooldownMs
}
