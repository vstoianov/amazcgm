/**
 * User calibration: a piecewise-linear map from the sensor value to the
 * fingerstick value, through the calibration points ("knots").
 *
 *  - no knots: the sensor value as is;
 *  - one knot: a plain offset (r - s);
 *  - between two knots: linear interpolation;
 *  - below the first / above the last knot: that knot's offset.
 *
 * All values are mmol/L. Knots: { s: sensor, r: reference, at: ms }.
 */

/** At most this many knots per calibration. The oldest goes first. */
export const CAL_MAX = 8

/** A new point this close (sensor value) to a knot replaces it. ~11 mg/dL. */
export const CAL_MERGE_MMOL = 0.6

/** Segment slopes outside this range come from noise, not the sensor. */
export const CAL_SLOPE_MIN = 0.5
export const CAL_SLOPE_MAX = 2.0

function validKnot(p) {
  const s = Number(p && p.s)
  const r = Number(p && p.r)
  return Number.isFinite(s) && s > 0 && Number.isFinite(r) && r > 0
}

/** Valid knots, copied and sorted by sensor value. */
export function normalizeKnots(points) {
  const src = points || []
  const out = []
  for (let i = 0; i < src.length; i++) {
    const p = src[i]
    if (!validKnot(p)) continue
    const at = Number(p.at)
    out.push({ s: Number(p.s), r: Number(p.r), at: Number.isFinite(at) && at > 0 ? at : 0 })
  }
  out.sort((a, b) => a.s - b.s)
  return out
}

function slopeOk(a, b) {
  const ds = b.s - a.s
  if (ds <= 0) return false
  const k = (b.r - a.r) / ds
  return k >= CAL_SLOPE_MIN && k <= CAL_SLOPE_MAX
}

/**
 * The knots after adding a fingerstick. The new point always stays: it
 * replaces any knot within CAL_MERGE_MMOL, and an older knot that would make
 * a segment too steep or too flat is dropped.
 */
export function addKnot(points, s, r, at) {
  const fresh = { s: Number(s), r: Number(r), at: Number(at) || Date.now() }
  if (!validKnot(fresh)) return normalizeKnots(points)
  const list = normalizeKnots(points).filter(
    (p) => Math.abs(p.s - fresh.s) >= CAL_MERGE_MMOL
  )
  list.push(fresh)
  list.sort((a, b) => a.s - b.s)
  for (;;) {
    let bad = -1
    for (let i = 0; i + 1 < list.length; i++) {
      if (!slopeOk(list[i], list[i + 1])) {
        // Drop the older end of the segment; never the new point.
        const a = list[i]
        const b = list[i + 1]
        if (a === fresh) bad = i + 1
        else if (b === fresh) bad = i
        else bad = a.at <= b.at ? i : i + 1
        break
      }
    }
    if (bad < 0) break
    list.splice(bad, 1)
  }
  while (list.length > CAL_MAX) {
    let oldest = -1
    for (let i = 0; i < list.length; i++) {
      if (list[i] === fresh) continue
      if (oldest < 0 || list[i].at < list[oldest].at) oldest = i
    }
    list.splice(oldest, 1)
  }
  return list
}

/** Calibrated value for `mmol` through `knots` (sorted, see normalizeKnots). */
export function applyCal(mmol, knots) {
  const x = Number(mmol)
  if (!Number.isFinite(x) || x <= 0) return 0
  const k = knots || []
  const n = k.length
  let v = x
  if (n === 1) {
    v = x + (k[0].r - k[0].s)
  } else if (n > 1) {
    if (x <= k[0].s) {
      v = x + (k[0].r - k[0].s)
    } else if (x >= k[n - 1].s) {
      v = x + (k[n - 1].r - k[n - 1].s)
    } else {
      for (let i = 0; i + 1 < n; i++) {
        const a = k[i]
        const b = k[i + 1]
        if (x >= a.s && x <= b.s) {
          v = a.r + ((x - a.s) * (b.r - a.r)) / (b.s - a.s)
          break
        }
      }
    }
  }
  const rounded = Math.round(v * 10) / 10
  return rounded > 0 ? rounded : 0
}

/**
 * Calibration timeline. Each epoch is { from: ms, uid, pts }: the knots used
 * for readings taken at or after `from`, until the next epoch. A new or
 * cleared calibration starts a new epoch, so older readings keep their values.
 */
export function epochAt(epochs, t) {
  const list = epochs || []
  const at = Number(t) || 0
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].from <= at) return list[i]
  }
  return null
}

/** Calibrated value of a reading taken at `t`. */
export function applyCalAt(mmol, epochs, t) {
  const e = epochAt(epochs, t)
  return applyCal(mmol, e ? e.pts : null)
}
