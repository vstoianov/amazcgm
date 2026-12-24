export const mock = {
  sensor: null,
  state: null,
  phase: -1,
  wanted: false,
  backfilled: [],
  bond: null,
  retiredMacs: [],
  bondedMacs: []
}

function empty() {
  return { code: '', serial: '', keyHex: '', mac: '', macOk: false, advName: '', pairTries: [], pairAloneAt: 0, otherSince: 0, activationMs: 0, lastSequence: 0, lastTxTime: 0, rejectedCode: '', keyRejected: '', slotRefused: '', bondLost: '', bondStale: '', staleTry: '', slot: 0, pendingKeys: null, signNonce: null, owned: false, pairGen: 0, noData: 0, autoPairMac: '', replaceMac: '', replaceAt: 0, replaceTried: '', keepTest: false, keyRefusedN: 0, refusedN: 0 }
}
mock.state = empty()

export function getBlePids() {
  return mock.pids || []
}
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
export function clearDexcomPauses(byConnect) {
  if (!mock.state) return
  mock.state = { ...mock.state, pairTries: [], pairAloneAt: 0, otherSince: 0 }
  if (byConnect && (mock.state.bondStale || mock.state.bondLost)) {
    mock.state = { ...mock.state, replaceMac: String(mock.state.bondStale || mock.state.mac || '').toLowerCase(), replaceAt: Date.now() }
  }
  if (mock.state.bondStale) mock.state = { ...mock.state, bondStale: '', staleTry: mock.state.bondStale }
  if (mock.state.bondLost) {
    mock.state = { ...mock.state, rejectedCode: '', keyRejected: '', slotRefused: '', bondLost: '', keyHex: '', owned: false, noData: 0, staleTry: String(mock.state.mac || '').toLowerCase() }
    mock.bond = null
    return
  }
  mock.state = { ...mock.state, rejectedCode: '', keyRejected: '', slotRefused: '' }
}
export function getWatchBond() {
  return mock.bond && mock.bond.mac ? { ...mock.bond } : null
}
export function saveWatchBond(bond) {
  if (!(bond && bond.mac)) {
    mock.bond = null
    return
  }
  const mac = String(bond.mac).toLowerCase()
  const prev = mock.bond
  const same = prev && String(prev.mac).toLowerCase() === mac && prev.keyHex === bond.keyHex
  const overOld = bond.overOld === false ? false : same ? !!prev.overOld : mock.bondedMacs.includes(mac)
  mock.bondedMacs = mock.bondedMacs.filter((x) => x !== mac).concat([mac])
  mock.bond = { ...bond, overOld: overOld }
}
export function getBondedMacs() {
  return mock.bondedMacs.slice()
}
export function markBondedMac(mac) {
  const m = String(mac || '').toLowerCase()
  if (m && !mock.bondedMacs.includes(m)) mock.bondedMacs = mock.bondedMacs.concat([m])
}
/** The real one is checked in session.test.mjs. */
export function repairRefusedBondMark() {
  return false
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
export function getProvenOldMacs() {
  return (mock.provenOld || []).slice()
}
export function unretireMac(mac) {
  const m = String(mac || '').toLowerCase()
  mock.retiredMacs = mock.retiredMacs.filter((x) => String(x).toLowerCase() !== m)
}
