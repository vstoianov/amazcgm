export const mock = {
  sensor: null,
  state: null,
  phase: -1,
  wanted: false,
  backfilled: [],
  bond: null,
  retiredMacs: []
}

function empty() {
  return { code: '', serial: '', keyHex: '', mac: '', activationMs: 0, lastSequence: 0, lastTxTime: 0, rejectedCode: '', keyRejected: '', slot: 0, pendingKeys: null, signNonce: null, owned: false, pairGen: 0, noData: 0 }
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
export function clearDexcomPauses() {
  if (mock.state) mock.state = { ...mock.state, rejectedCode: '', keyRejected: '' }
}
export function getWatchBond() {
  return mock.bond && mock.bond.mac ? { ...mock.bond } : null
}
export function saveWatchBond(bond) {
  mock.bond = bond ? { ...bond } : null
}
export function clearWatchBond() {
  mock.bond = null
}
export function releaseWatchBond() {
  if (mock.bond && !(mock.state && mock.state.keyHex && mock.state.keyHex === mock.bond.keyHex)) mock.bond = null
}
export function getRetiredMacs() {
  return mock.retiredMacs.slice()
}
