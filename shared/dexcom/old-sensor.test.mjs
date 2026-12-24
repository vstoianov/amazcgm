/**
 * Two ONE+ sensors in range (23 Dec, Active 3 Premium): the expired one must
 * never disturb the new one. dexcom-client.js with BLE, storage and timers
 * mocked, as in client.test.mjs (timers run 50x faster).
 */

import { register } from 'node:module'

register('./test-mocks/hooks.mjs', import.meta.url)

// The watch has no BigInt. Remove it so any leftover use fails here.
delete globalThis.BigInt

const { createDexcomClient } = await import('../dexcom-client.js')
const { instances, BLEMaster } = await import('./test-mocks/ble-master.mjs')
const { mock } = await import('./test-mocks/session.mjs')
const { fakeSensor, hexs, makeEgv } = await import('./fake-sensor.mjs')
const { lines: traceLines } = await import('./test-mocks/trace.mjs')

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

async function until(cond, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('timed out waiting')
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

const ADVERT = { dev_addr: 'aabbccddeeff', dev_name: 'DX02AB' }

async function setup(code, opts, onStatus, extraHooks) {
  const events = { glucose: [], status: [], awake: [], connected: 0, disconnected: 0 }
  const hooks = {
    onGlucose: (r) => events.glucose.push(r),
    onStatus: (t) => {
      events.status.push(t)
      if (onStatus) onStatus(t)
    },
    onKeepAwake: (on) => events.awake.push(on),
    onConnected: () => events.connected++,
    onDisconnected: () => events.disconnected++,
    // Waiting for the sensor to hang up has its own checks (lingerLink).
    lingerMs: 0,
    ...(extraHooks || {})
  }
  mock.sensor = { sensorType: 769, code: code, serial: '' }
  // A preset stored key comes with its bond record (as after 08 01); a test
  // of a key without one clears mock.bond after setup.
  mock.bond = null
  mock.retiredMacs = []
  mock.bondedMacs = []
  if (mock.state && mock.state.keyHex) bondStoredKey()
  BLEMaster.nextFresh = true
  const client = createDexcomClient(hooks)
  const first = instances[instances.length - 1]
  const sensor = await fakeSensor({ deliver: first.deliver, ...opts })
  first.sensor = sensor
  return {
    client,
    sensor,
    events,
    first,
    // The client's current object: a rebuild (rebuildBle) replaces it.
    get ble() {
      return first.current()
    }
  }
}

/** A preset stored key that the watch has a bond for (as after 08 01). */
function bondStoredKey() {
  mock.bond = { mac: 'aa:bb:cc:dd:ee:ff', serial: '', keyHex: mock.state.keyHex, at: 1 }
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
}

async function advertiseAndSettle(t) {
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
}


const OLD = { dev_addr: '1cc089c5033b', dev_name: 'DX02EA' }
const OLD_MAC = '1c:c0:89:c5:03:3b'
const OWN_MAC = 'aa:bb:cc:dd:ee:ff'
const egv = (glucose) => makeEgv({ txTime: 3000, seq: 10, age: 5, glucose })
const key = new Uint8Array(16).fill(31)
const paired = (extra) => ({ code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2, ...(extra || {}) })
const logged = (from, re) => traceLines.slice(from).some((l) => re.test(l))
const scanning = (t) => until(() => t.ble.scanning)
const idle = (t) => until(() => !t.client.isBusy())
let t
let from

// Paired: the old sensor advertises first. No connect; the own one is read.
mock.phase = -1
mock.state = paired({ mac: OLD_MAC })
t = await setup('1234', { code: '1234', key, bonded: true, egv: egv(111) })
from = traceLines.length
t.client.connect()
await scanning(t)
t.ble.advertise(OLD)
t.ble.advertise(OLD)
t.ble.advertise({ dev_addr: '1cc089c5033c', uuid: 'FEBC' })
await wait(30)
check('paired: another sensor is not connected', t.ble.count('connect') === 0 && t.ble.scanning)
check('paired: ignored, logged once', traceLines.slice(from).filter((l) => l === 'dex other sensor ignored ' + OLD_MAC + ' DX02EA').length === 1)
t.ble.advertise(ADVERT)
await until(() => t.events.glucose.length === 1)
await idle(t)
check('paired: own sensor read in the same scan, key kept', t.ble.count('startScan') === 1 && mock.state.keyHex === hexs(key))
check('paired: a wrong address from an older build is replaced', String(mock.state.mac).toLowerCase() === OWN_MAC && mock.state.macOk && mock.state.advName === 'DX02AB')
// Its address changed, the name did not.
t.client.kick()
await scanning(t)
t.ble.advertise({ dev_addr: 'aabbccddee77', dev_name: 'DX02AB' })
await until(() => t.ble.count('connect') === 2)
check('paired: same name, new address accepted', true)
await idle(t)
t.client.stop()

// Own sensor unseen for 30 minutes, another one near: the user is told.
mock.phase = 1000
mock.state = paired({ otherSince: Date.now() - 31 * 60000 })
t = await setup('1234', { code: '1234', key, bonded: true, egv: egv(111) })
t.client.connect()
await scanning(t)
t.ble.advertise(OLD)
await idle(t)
check('another sensor near for long: told', t.events.status.some((x) => x.startsWith('Another Dexcom sensor is near\nNew sensor?')))
check('another sensor near: key kept, no connect', mock.state.keyHex === hexs(key) && t.ble.count('connect') === 0)
t.client.stop()

// The key is gone, the sensor is known: only that one is paired.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3, pairGen: 2, mac: OWN_MAC, macOk: true, advName: 'DX02AB' }
t = await setup('1234', { code: '1234', egv: egv(112) })
t.client.connect()
await scanning(t)
t.ble.advertise(OLD)
await wait(30)
check('key gone: another sensor is not paired', t.ble.count('connect') === 0)
t.ble.advertise(ADVERT)
await until(() => t.events.glucose.length === 1)
check('key gone: own sensor paired again', !!mock.state.keyHex)
await idle(t)
t.client.stop()

// Not paired yet: the old sensor is found first and refuses the new code.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '7777' })
{
  const old = t.sensor
  const fresh = await fakeSensor({ deliver: t.first.deliver, code: '1234', egv: egv(113) })
  from = traceLines.length
  t.client.connect()
  await scanning(t)
  t.ble.advertise(OLD)
  await idle(t)
  check('refused: noted for that sensor, address not stored', logged(from, /^dex code refused by 1c:c0:89:c5:03:3b 1\/3$/) && !mock.state.mac && !mock.state.rejectedCode)
  check('refused: its broadcast time is forgotten', mock.phase === -1)
  check('refused: told', t.events.status.some((x) => x.startsWith('DX02EA refused the code\nLooking for the new sensor')))
  await scanning(t)
  t.ble.advertise(OLD)
  await wait(30)
  check('refused: skipped in the next scan', t.ble.count('connect') === 1 && t.ble.scanning && logged(from, /^dex sensor skipped 1c:c0:89:c5:03:3b DX02EA$/))
  t.ble.sensor = fresh
  t.ble.advertise(ADVERT)
  await until(() => t.events.glucose.length === 1)
  check('refused: the new sensor pairs, no code pause', old !== fresh && !mock.state.rejectedCode && String(mock.state.mac).toLowerCase() === OWN_MAC && !mock.state.pairTries.length)
  await idle(t)
  t.client.stop()
}

// Only one sensor, wrong code: one full scan for another one, then its next
// tries follow at its own broadcasts, and the third refusal pauses.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('9999', { code: '1234' })
from = traceLines.length
t.client.connect()
await advertiseAndSettle(t)
await scanning(t)
t.ble.advertise(ADVERT)
await until(() => logged(from, /^dex no other sensor in range$/), 15000)
await idle(t)
check('alone: waits for its next broadcast', mock.phase >= 0 && t.client.retryDueAt() > Date.now() && t.ble.count('connect') === 1)
for (let i = 2; i <= 3; i++) {
  t.client.kick()
  await advertiseAndSettle(t)
  check('alone: tried again ' + i, t.ble.count('connect') === i)
}
check('alone: code rejected after three', mock.state.rejectedCode === '9999' && t.client.retryDueAt() === 0 && t.events.status.some((x) => /^Pairing code rejected/.test(x)))
t.client.stop()

// Three refusals of the old one do not pause while another sensor is there.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3, pairGen: 2, pairAloneAt: Date.now(), pairTries: [{ mac: OLD_MAC, name: 'DX02EA', n: 2, miss: 0 }, { mac: OWN_MAC, name: 'DX02AB', n: 0, miss: 1 }] }
t = await setup('1234', { code: '7777' })
t.client.connect()
await scanning(t)
t.ble.advertise(OLD)
await idle(t)
check('two sensors: the third refusal does not pause', !mock.state.rejectedCode && t.client.retryDueAt() > 0)
await scanning(t)
t.ble.advertise(OLD)
await wait(30)
check('two sensors: the refused one stays skipped', t.ble.count('connect') === 1)
t.client.stop()

// An expired sensor that never answers: after two pairings it is skipped.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: egv(114) })
{
  const fresh = t.sensor
  t.ble.sensor = { onWrite: () => true }
  from = traceLines.length
  t.client.connect()
  for (let i = 1; i <= 2; i++) {
    await scanning(t)
    t.ble.advertise(OLD)
    await until(() => t.ble.count('write 3535 0a00') === i)
    t.ble.dropLink()
    await idle(t)
    if (i === 1) check('no answer once: not skipped', mock.state.pairTries[0].miss === 1)
    t.client.kick()
  }
  check('no answer twice: logged', logged(from, /^dex no answer from 1c:c0:89:c5:03:3b 2 times/))
  await scanning(t)
  t.ble.advertise(OLD)
  await wait(30)
  check('no answer twice: skipped', t.ble.count('connect') === 2 && t.ble.scanning)
  t.ble.sensor = fresh
  t.ble.advertise(ADVERT)
  await until(() => t.events.glucose.length === 1)
  check('no answer: the new sensor pairs', String(mock.state.mac).toLowerCase() === OWN_MAC)
  await idle(t)
  t.client.stop()
}

// A sensor that had accepted an earlier code is never probed.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3, pairGen: 2, oldOnly: OLD_MAC, oldOnlyAt: Date.now() - 5 * 60000 }
t = await setup('1234', { code: '1234' })
mock.retiredMacs = [OLD_MAC]
mock.provenOld = [OLD_MAC]
t.client.connect()
await scanning(t)
t.ble.advertise(OLD)
await wait(30)
check('proven old sensor: never probed', t.ble.count('connect') === 0 && t.ble.scanning)
t.client.stop()
mock.provenOld = []

console.log(n + ' old sensor checks')
process.exit(0)
