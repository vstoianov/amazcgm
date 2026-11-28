/**
 * dexcom-client.js lifecycle against the scripted sensor, with the BLE
 * library, storage and timers mocked (test-mocks/). Timers run 50x faster.
 */

import { register } from 'node:module'

register('./test-mocks/hooks.mjs', import.meta.url)

const { createDexcomClient } = await import('../dexcom-client.js')
const { instances } = await import('./test-mocks/ble-master.mjs')
const { mock } = await import('./test-mocks/session.mjs')
const { fakeSensor, hexs, makeEgv, makeRecord } = await import('./fake-sensor.mjs')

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

function setup(code, opts) {
  const events = { glucose: [], status: [], awake: [], connected: 0, disconnected: 0 }
  const hooks = {
    onGlucose: (r) => events.glucose.push(r),
    onStatus: (t) => events.status.push(t),
    onKeepAwake: (on) => events.awake.push(on),
    onConnected: () => events.connected++,
    onDisconnected: () => events.disconnected++
  }
  mock.sensor = { sensorType: 769, code: code, serial: '' }
  const client = createDexcomClient(hooks)
  const ble = instances[instances.length - 1]
  const sensor = fakeSensor({ deliver: ble.deliver, ...opts })
  ble.sensor = sensor
  return { client, ble, sensor, events }
}

async function advertiseAndSettle(t) {
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
}

// 1. First contact: pair, read, tear down, sleep to the next advert.
let t = setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 108 }) })
t.client.connect()
await advertiseAndSettle(t)
check('first reading delivered', t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 108)
check('key stored', mock.state.keyHex === hexs(t.sensor.key))
check('sensor bonded', t.sensor.bonded && t.sensor.signatureOk)
check('3535 uses indications', t.ble.calls.includes('cccd 3535 0200'))
check('3534 uses indications', t.ble.calls.includes('cccd 3534 0200') && !t.ble.calls.includes('cccd 3534 0100'))
check('profile declares 3534 cccd', t.ble.services[Object.keys(t.ble.services)[0]]['f8083534-849e-531c-c594-30f1f86a4ea5'].length === 1)
check('write-complete listener registered', typeof t.ble.writeComplete === 'function')
check('no 01 00 written', !t.ble.calls.includes('write 3535 0100'))
check('link torn down', !t.ble.connected && t.ble.calls.includes('destroyProfile'))
check('screen released', t.events.awake[t.events.awake.length - 1] === false)
check('advert phase stored', mock.phase >= 0)
check('next wake planned', t.client.retryDueAt() > Date.now() + 60000)
check('linked after reading', t.client.isLinked())

// 2. Same sequence again: stored key, no J-PAKE, no second delivery.
const pakeBefore = t.ble.calls.filter((c) => c.startsWith('write 3535 0a')).length
t.client.kick()
await advertiseAndSettle(t)
check('reconnect skips pake', t.ble.calls.filter((c) => c.startsWith('write 3535 0a')).length === pakeBefore)
check('repeat sequence not delivered twice', t.events.glucose.length === 1)

// 3. Sequence jumped: backfill fills the gap.
t.sensor.set({
  egv: makeEgv({ txTime: 3900, seq: 13, age: 5, glucose: 130 }),
  backfill: [joinRecords([makeRecord(3300, 115), makeRecord(3600, 122)])]
})
t.client.kick()
await advertiseAndSettle(t)
check('new reading delivered', t.events.glucose.length === 2 && t.events.glucose[1].mgdl === 130)
check('backfill stored', mock.backfilled.length === 2 && mock.backfilled[0].rawMmol > 6)

// 3b. No 4E with the 3534 indication: one retry with a notification.
t.sensor.set({ egv: makeEgv({ txTime: 4200, seq: 14, age: 5, glucose: 133 }), ignoreEgv: 1 })
t.client.kick()
await until(() => t.ble.scanning)
t.ble.advertise(ADVERT)
await until(() => !t.client.isBusy() && !t.ble.scanning, 15000)
check('3534 falls back to notifications', t.ble.calls.includes('cccd 3534 0100'))
check('reading after the fallback', t.events.glucose.length === 3 && t.events.glucose[2].mgdl === 133)

// 4. kick while busy does not start a second session; park mid-scan frees the radio.
t.client.kick()
await until(() => t.ble.scanning)
const scansBefore = t.ble.count('startScan')
t.client.kick()
t.client.rearmWatchdog()
check('kick while busy is ignored', t.ble.count('startScan') === scansBefore && t.client.isBusy())
t.client.park()
check('park stops the scan', !t.ble.scanning && !t.client.isBusy())
const stopsAfterPark = t.ble.count('stopScan')
await wait(2000)
check('old scan timer does not fire after park', t.ble.count('stopScan') === stopsAfterPark)
check('park clears the plan', t.client.retryDueAt() === 0)

// 5. Stored key the sensor no longer accepts: key dropped, quick retry, link freed.
mock.phase = -1
mock.state = { ...mock.state, keyHex: '00'.repeat(16) }
t = setup('1234', { code: '1234', key: new Uint8Array(16).fill(9), bonded: true })
t.client.connect()
await advertiseAndSettle(t)
check('rejected key cleared', mock.state.keyHex === '')
check('failure tears the link down', !t.ble.connected && t.events.awake[t.events.awake.length - 1] === false)
check('quick retry planned', t.client.retryDueAt() > Date.now() && t.client.retryDueAt() < Date.now() + 20000)
t.client.stop()

// 6. Wrong pairing code three times: pairing pauses until a new scan.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = setup('9999', { code: '1234', egv: makeEgv({ txTime: 100, seq: 1, age: 1, glucose: 90 }) })
t.client.connect()
for (let i = 0; i < 3; i++) await advertiseAndSettle(t)
check('wrong code paused', mock.state.rejectedCode === '9999' && t.client.retryDueAt() === 0)
check('wrong code told to the user', t.events.status.some((s) => /Pairing code rejected/.test(s)))
await wait(600)
check('no scan while paused', !t.ble.scanning)
mock.sensor = { sensorType: 769, code: '1234', serial: '' }
t.client.rescanApplied()
await advertiseAndSettle(t)
check('new code pairs after rescan', t.events.glucose.length === 1 && mock.state.rejectedCode === '')
t.client.stop()
check('stop clears wanted', mock.wanted === false && !t.client.isWanted())

function joinRecords(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

console.log(n, 'client checks')
process.exit(0)
