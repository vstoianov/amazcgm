// Glucose units. Everything is stored in mmol/L; these helpers only format
// for display and convert user input. Pure: no Zepp OS imports, so it runs
// in the unit tests too.

export const MGDL_PER_MMOL = 18.0182
export const UNIT_MMOL = 'mmol'
export const UNIT_MGDL = 'mgdl'

export function normalizeUnit(unit) {
  return unit === UNIT_MGDL ? UNIT_MGDL : UNIT_MMOL
}

export function isMgdl(unit) {
  return unit === UNIT_MGDL
}

export function unitLabel(unit) {
  return isMgdl(unit) ? 'mg/dL' : 'mmol/L'
}

export function toMgdl(mmol) {
  return Math.round(Number(mmol) * MGDL_PER_MMOL)
}

/** A value typed in `unit` as mmol/L (mg/dL keeps 2 decimals so it round-trips). */
export function toMmol(value, unit) {
  const v = Number(value)
  if (isMgdl(unit)) return Math.round((v / MGDL_PER_MMOL) * 100) / 100
  return Math.round(v * 10) / 10
}

/** Glucose for display: "5.6" or "101"; '—' when there is no reading. */
export function fmtGlucose(mmol, unit) {
  const v = Number(mmol)
  if (!v || !Number.isFinite(v)) return '—'
  return isMgdl(unit) ? String(toMgdl(v)) : v.toFixed(1)
}

/** Signed change: "+0.2" / "-0.3" / "+0.0", or "+4" / "-5" / "+0". */
export function fmtDelta(dMmol, unit) {
  const d = Number(dMmol) || 0
  if (isMgdl(unit)) {
    const n = Math.round(d * MGDL_PER_MMOL)
    return (n < 0 ? '' : '+') + n
  }
  const r = Math.round(d * 10) / 10
  return r === 0 ? '+0.0' : (r > 0 ? '+' : '') + r.toFixed(1)
}

/** Stepper deltas (in `unit`) for alarm and calibration values. */
export function stepDeltas(unit) {
  return isMgdl(unit) ? [-10, -1, 1, 10] : [-1, -0.1, 0.1, 1]
}

export function fmtStep(delta) {
  return (delta > 0 ? '+' : '') + delta
}

/** `mmol` moved by `delta` given in `unit`, rounded to that unit's resolution. */
export function stepGlucose(mmol, delta, unit) {
  if (isMgdl(unit)) return toMmol(toMgdl(mmol) + Number(delta), unit)
  return Math.round((Number(mmol) + Number(delta)) * 10) / 10
}

const MMOL_TICKS = [2, 4, 6, 8, 10, 12]
const MMOL_TICKS_TALL = [2, 5, 10, 15, 20]
const MGDL_TICKS = [50, 100, 150, 200]
const MGDL_TICKS_TALL = [50, 100, 200, 300]

/**
 * Chart Y ticks: `values` are mmol positions (for the plot), `labels` the
 * matching text in `unit`.
 */
export function chartTicks(unit, tall) {
  if (isMgdl(unit)) {
    const t = tall ? MGDL_TICKS_TALL : MGDL_TICKS
    return { values: t.map((v) => v / MGDL_PER_MMOL), labels: t.map(String) }
  }
  const t = tall ? MMOL_TICKS_TALL : MMOL_TICKS
  return { values: t.slice(), labels: t.map(String) }
}
