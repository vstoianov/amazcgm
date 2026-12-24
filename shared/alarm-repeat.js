/**
 * When a low or high alarm goes off, and when it repeats. Pure: the page
 * (alarms.js) and the background service share it, and the service cannot
 * load alarms.js.
 *
 * Saved alarm state, written by the page on each reading:
 * { zone, last, at, seenAt, n }
 *   zone   'ok' | 'hypo' | 'hyper' at the last reading
 *   last   the zone of the last alarm
 *   at     time of the last alarm
 *   seenAt time of the last reading in the zone
 *   n      alarms so far in this low or high
 */

/** Repeat choices in minutes; 0: one alarm per low or high. */
export const ALARM_REPEAT_STEPS = [0, 5, 10, 15, 20, 30, 45, 60, 90, 120]

/** A reading a little early must not push the repeat to the next one (ONE+: 5 min). */
export const REPEAT_TOLERANCE_MS = 30000
/** No reading in the zone for this long: the next one is a new alarm. */
export const ALARM_GAP_MS = 30 * 60 * 1000
/** Glucose hovering at the limit: no second alarm for the same zone within this time. */
export const ALARM_COOLDOWN_MS = 60000

/** The nearest allowed repeat; `fallback` when `min` is not a number. */
export function clampAlarmRepeat(min, fallback) {
  const v = Number(min)
  const n = min != null && min !== '' && Number.isFinite(v) ? v : Number(fallback) || 0
  let best = ALARM_REPEAT_STEPS[0]
  for (let i = 1; i < ALARM_REPEAT_STEPS.length; i++) {
    if (Math.abs(ALARM_REPEAT_STEPS[i] - n) < Math.abs(best - n)) best = ALARM_REPEAT_STEPS[i]
  }
  return best
}

/** One stepper press; stops at Off and at the longest repeat. */
export function stepAlarmRepeatMin(cur, delta) {
  const i = ALARM_REPEAT_STEPS.indexOf(clampAlarmRepeat(cur, 0)) + (delta > 0 ? 1 : -1)
  return ALARM_REPEAT_STEPS[Math.max(0, Math.min(ALARM_REPEAT_STEPS.length - 1, i))]
}

export function isAlarmZone(zone) {
  return zone === 'hypo' || zone === 'hyper'
}

export function emptyAlarmState() {
  return { zone: 'ok', last: 'ok', at: 0, seenAt: 0, n: 0 }
}

/** `since` is within the last `ms`. A time in the future (clock set back) is not. */
function within(now, since, ms) {
  return since > 0 && now >= since && now - since < ms
}

/** The page has a reading in `zone`: alarm now? Returns the state to save as well. */
export function alarmDue(prev, zone, repeatMin, now) {
  const p = prev || emptyAlarmState()
  if (!isAlarmZone(zone)) {
    return { due: false, state: { zone: 'ok', last: p.last, at: p.at, seenAt: 0, n: 0 } }
  }
  const same = p.zone === zone && within(now, p.seenAt, ALARM_GAP_MS) && now >= p.at
  const due = same
    ? repeatMin > 0 && now - p.at >= repeatMin * 60000 - REPEAT_TOLERANCE_MS
    : !(p.last === zone && within(now, p.at, ALARM_COOLDOWN_MS))
  return {
    due: due,
    state: {
      zone: zone,
      last: due ? zone : p.last,
      at: due ? now : p.at,
      seenAt: now,
      n: (same ? p.n : 0) + (due ? 1 : 0)
    }
  }
}

/**
 * The service sees a current reading in `zone`. It only shows a notification,
 * without the alarm sound, so it speaks up only for an alarm the page missed:
 * no alarm for this low or high, or a repeat more than one reading late.
 * `svc` is the service's own last notice, { zone, at }.
 */
export function serviceAlarmDue(page, svc, zone, repeatMin, now, intervalMs) {
  if (!isAlarmZone(zone)) return false
  const p = page || emptyAlarmState()
  const repeatMs = repeatMin * 60000
  if (svc && svc.zone === zone && within(now, svc.at, repeatMs || ALARM_GAP_MS)) return false
  const handled = p.zone === zone && within(now, p.seenAt, ALARM_GAP_MS) && now >= p.at
  if (!handled) return true
  return repeatMs > 0 && now - p.at > repeatMs + intervalMs + REPEAT_TOLERANCE_MS
}
