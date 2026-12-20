// Sensor time left: start time and life per sensor type, and the text/colour
// level the watch face shows. Pure: no storage, no UI.

import { isDexcomSensor } from './sensor-config.js'

export const MIN_MS = 60 * 1000
export const HOUR_MS = 60 * MIN_MS
export const DAY_MS = 24 * HOUR_MS

/** Dexcom ONE+ / G7: 10 days plus the 12-hour grace period. */
export const DEXCOM_LIFE_MIN = (10 * 24 + 12) * 60
/** Libre 2+ EU: 15 days plus 12 hours. Used until the phone sends maxLifeMinutes. */
export const LIBRE2_PLUS_LIFE_MIN = (15 * 24 + 12) * 60
/** Libre 2: 14 days (sent by the phone as maxLifeMinutes). */
export const LIBRE2_LIFE_MIN = 14 * 24 * 60

const MAX_LIFE_MIN_LO = 7 * 24 * 60
const MAX_LIFE_MIN_HI = 20 * 24 * 60

const WARN_MS = 48 * HOUR_MS
const BAD_MS = 12 * HOUR_MS

/** A phone-sent max life (minutes), or 0 when missing or implausible. */
export function validLifeMinutes(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  const m = Math.round(n)
  return m >= MAX_LIFE_MIN_LO && m <= MAX_LIFE_MIN_HI ? m : 0
}

/** Total sensor life in minutes, from activation until the sensor stops. */
export function sensorLifeMinutes(sensor) {
  if (!sensor) return 0
  if (isDexcomSensor(sensor)) return DEXCOM_LIFE_MIN
  return validLifeMinutes(sensor.maxLifeMinutes) || LIBRE2_PLUS_LIFE_MIN
}

/** Libre activation time from one reading: its time minus the sensor's wear minutes. */
export function libreStartFromReading(at, wearMinutes) {
  const t = Number(at)
  const w = Number(wearMinutes)
  if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(w) || w <= 0) return 0
  return t - w * MIN_MS
}

/**
 * Activation time in ms, or 0 when unknown.
 * Libre: the saved { id, startMs } record, only when id is this sensor's id.
 * Dexcom: activationMs from the Dexcom state (reset when a new sensor syncs).
 */
export function sensorStartMs(sensor, id, startRecord, dexState) {
  if (!sensor) return 0
  if (isDexcomSensor(sensor)) {
    const a = Number(dexState && dexState.activationMs)
    return Number.isFinite(a) && a > 0 ? a : 0
  }
  if (!startRecord || !id || startRecord.id !== id) return 0
  const s = Number(startRecord.startMs)
  return Number.isFinite(s) && s > 0 ? s : 0
}

/** "12d 5h", "7h 20m", "45m" or "Ended". */
export function fmtLeft(leftMs) {
  if (!(leftMs > 0)) return 'Ended'
  const totalMin = Math.floor(leftMs / MIN_MS)
  const d = Math.floor(totalMin / (24 * 60))
  const h = Math.floor((totalMin % (24 * 60)) / 60)
  const m = totalMin % 60
  if (d > 0) return d + 'd ' + h + 'h'
  if (h > 0) return h + 'h ' + m + 'm'
  return m + 'm'
}

/** 'ok' above 48 h, 'warn' from 12 to 48 h, 'bad' under 12 h or ended. */
export function lifeLevel(leftMs) {
  if (!(leftMs > BAD_MS)) return 'bad'
  if (leftMs <= WARN_MS) return 'warn'
  return 'ok'
}

/**
 * What the face shows. known=false when the start time is not known yet
 * (no reading from this sensor so far).
 */
export function sensorLife(now, sensor, id, startRecord, dexState) {
  const lifeMin = sensorLifeMinutes(sensor)
  const start = sensorStartMs(sensor, id, startRecord, dexState)
  if (!lifeMin || !start) return { known: false, leftMs: 0, pct: 0, text: '--', level: 'ok' }
  const lifeMs = lifeMin * MIN_MS
  const leftMs = Math.max(0, start + lifeMs - now)
  const pct = Math.max(0, Math.min(100, Math.round((leftMs / lifeMs) * 1000) / 10))
  return { known: true, leftMs, pct, text: fmtLeft(leftMs), level: lifeLevel(leftMs) }
}
