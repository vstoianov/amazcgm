export const mock = {
  sensor: null,
  state: null,
  phase: -1,
  wanted: false,
  backfilled: []
}

function empty() {
  return { code: '', serial: '', keyHex: '', mac: '', activationMs: 0, lastSequence: 0, lastTxTime: 0, rejectedCode: '' }
}
mock.state = empty()

export function getSensor() {
  return mock.sensor
}
export function getDexcomState() {
  return { ...empty(), ...mock.state }
}
export function saveDexcomState(next) {
  mock.state = { ...empty(), ...(next || {}) }
  return { ...mock.state }
}
export function loadAdvertPhase() {
  return mock.phase
}
export function saveAdvertPhase(ms) {
  mock.phase = ms
}
export function setSessionWanted(on) {
  mock.wanted = on
}
export function backfillHistory(points) {
  mock.backfilled.push(...points)
}
