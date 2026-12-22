/**
 * dexcom-client.js lifecycle against the scripted sensor, with the BLE
 * library, storage and timers mocked (test-mocks/). Timers run 50x faster.
 */

import { register } from 'node:module'

register('./test-mocks/hooks.mjs', import.meta.url)

// The watch has no BigInt. Remove it so any leftover use fails here.
delete globalThis.BigInt

const { createDexcomClient } = await import('../dexcom-client.js')
const { instances, BLEMaster } = await import('./test-mocks/ble-master.mjs')
const { mock, clearDexcomPauses, releaseWatchBond } = await import('./test-mocks/session.mjs')
const { fakeSensor, hexs, makeEgv, makeRecord } = await import('./fake-sensor.mjs')
const { pauseSlice } = await import('./p256.js')
const { handleAssist } = await import('./assist.js')
const { lines: traceLines } = await import('./test-mocks/trace.mjs')
const { Time } = await import('@zos/sensor')
const { SCALE } = await import('./test-mocks/defer.mjs')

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

// 1. First contact: pair, read, tear down, sleep to the next advert.
let t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 108 }) })
const traceStart = traceLines.length
t.client.connect()
await advertiseAndSettle(t)
{
  const lines = traceLines.slice(traceStart)
  const at = (text) => lines.indexOf('dex ' + text)
  check(
    'pairing traffic logged in order',
    at('tx 3535 0a00') >= 0 && at('rx 3538 160b') > at('tx 3535 0a00') && at('tx 3535 0a01') > at('rx 3538 160b') && at('tx 3535 0a02') > at('tx 3535 0a01')
  )
  check('auth replies logged', lines.some((l) => /^dex rx 3535 05/.test(l)))
  // A clean watch (19:45, 12:47): 07 right after mstPair, no 3534 write in
  // between (12:01: one there brought up the popup and no bond came).
  check(
    'clean watch: 07 right after mstPair, then 08 01',
    at('mstPair true before 07') >= 0 && at('tx 3535 07') === at('mstPair true before 07') + 1 && at('bond reply 0801') > at('tx 3535 07') && !lines.some((l) => /3534 probe/.test(l))
  )
}
check('first reading delivered', t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 108)
check('key stored', mock.state.keyHex === hexs(t.sensor.key))
check('sensor bonded', t.sensor.bonded && t.sensor.signatureOk)
check('3535 uses indications', t.ble.calls.includes('cccd 3535 0200'))
check('coexist pairs on slot 03', t.sensor.slot === 3 && mock.state.slot === 3)
check('3534 uses indications', t.ble.calls.includes('cccd 3534 0200') && !t.ble.calls.includes('cccd 3534 0100'))
check('profile declares 3534 cccd', t.ble.services[Object.keys(t.ble.services)[0]]['f8083534-849e-531c-c594-30f1f86a4ea5'].length === 1)
check('write-complete listener registered', typeof t.ble.writeComplete === 'function')
check('no 01 00 written', !t.ble.calls.includes('write 3535 0100'))
check('link torn down', !t.ble.connected && t.ble.calls.includes('destroyProfile'))
check('screen released', t.events.awake[t.events.awake.length - 1] === false)
check('advert phase stored', mock.phase >= 0)
check('next wake planned', t.client.retryDueAt() > Date.now() + 60000)
// 11 Dec: a lost phase meant a new scan 15 s after each reading. With the
// phase, the next scan starts ~10 s before the next advert, ~290 s later.
{
  const left = t.client.retryDueAt() - Date.now()
  check('next scan waits for the next advert', left > 240000 && left <= 290000)
  check('next scan logged with the phase', traceLines.some((l) => /^dex next scan in \d+s \(phase \d+s\)$/.test(l)))
}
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

// 3b. No 4E in time: no second bond request, the key stays, the miss counts;
// the next reading resets the count.
const pairsBefore3b = t.ble.count('pair')
t.sensor.set({ egv: makeEgv({ txTime: 4200, seq: 14, age: 5, glucose: 133 }), ignoreEgv: 1 })
t.client.kick()
await until(() => t.ble.scanning)
t.ble.advertise(ADVERT)
// The 8 s glucose wait runs on real time here.
await until(() => !t.client.isBusy() && !t.ble.scanning, 15000)
check('no 4E: no extra bond request, key kept', t.ble.count('pair') === pairsBefore3b && mock.state.keyHex.length === 32 && mock.state.noData === 1)
t.client.kick()
await advertiseAndSettle(t)
check('next reading resets the miss count', t.events.glucose.length === 3 && t.events.glucose[2].mgdl === 133 && mock.state.noData === 0)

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
t = await setup('1234', { code: '1234', key: new Uint8Array(16).fill(9), bonded: true })
t.client.connect()
await advertiseAndSettle(t)
check('rejected key cleared', mock.state.keyHex === '')
check('failure tears the link down', !t.ble.connected && t.events.awake[t.events.awake.length - 1] === false)
check('quick retry planned', t.client.retryDueAt() > Date.now() && t.client.retryDueAt() < Date.now() + 20000)
t.client.stop()

// 6. Wrong pairing code three times: pairing pauses until a new scan.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('9999', { code: '1234', egv: makeEgv({ txTime: 100, seq: 1, age: 1, glucose: 90 }) })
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

// 7. Primary mode: the stored key from slot 03 is dropped and slot 02 is paired.
// The watch's bond with this sensor (from the slot 03 pairing) still
// encrypts the link: the 3534 probe finds it on and no 07 is sent.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3, keyHex: '11'.repeat(16), pairGen: 2 }
t = await setup('1234', { code: '1234', sharedBond: true, egv: makeEgv({ txTime: 100, seq: 1, age: 1, glucose: 95 }) })
mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
{
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('mode change pairs again on slot 02', t.sensor.slot === 2 && mock.state.slot === 2 && mock.state.keyHex === hexs(t.sensor.key))
  check('primary reading delivered', t.events.glucose.length === 1)
  check('mode change keeps the watch bond: probe on, no 07', tail.includes('dex 3534 probe st 0') && tail.includes('dex bond kept') && !tail.some((l) => /^dex tx 3535 07/.test(l)) && !t.sensor.bondDropped)
  check('kept bond is not marked old', mock.bond && mock.bond.overOld === false)
}
t.client.stop()

// 8. Primary mode with a key the sensor rejects: pause, no automatic re-pair.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 2, keyHex: '00'.repeat(16), pairGen: 2 }
t = await setup('1234', { code: '1234', key: new Uint8Array(16).fill(9), bonded: true })
mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
t.client.connect()
await advertiseAndSettle(t)
check('primary pauses on a rejected key', mock.state.keyRejected === '1234' && t.client.retryDueAt() === 0)
check('primary pause told to the user', t.events.status.some((s) => /Key rejected/.test(s)))
check('key pause names Coexistence', t.events.status.some((s) => /Key rejected[\s\S]*Use Coexistence/.test(s)))
const pakeWrites = t.ble.calls.filter((c) => c.startsWith('write 3535 0a')).length
await wait(600)
check('no re-pair while paused', t.ble.calls.filter((c) => c.startsWith('write 3535 0a')).length === pakeWrites && !t.ble.scanning)
t.client.stop()

// 9. park() while the keys are being built: the maths stops at its next pause.
mock.phase = -1
mock.state = { code: '', serial: '' }
let parkClient = null
t = await setup('1234', { code: '1234' }, (text) => {
  if (text === 'Preparing keys…' && parkClient) parkClient.park()
})
parkClient = t.client
const scansBeforeKeys = t.ble.count('startScan')
t.client.connect()
await until(() => t.events.status.includes('Preparing keys…'))
await wait(500)
check('park during key building stops the session', !t.client.isBusy())
check('no scan after park during key building', t.ble.count('startScan') === scansBeforeKeys)
t.client.stop()

// 10. CCCDs: 3538 confirmed before 3535; 3534 after auth; 3536 only for backfill.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 101 }) })
t.client.connect()
await advertiseAndSettle(t)
{
  const order = t.ble.calls.filter((c) => c.startsWith('cccd '))
  const i38 = order.indexOf('cccd 3538 0100')
  const i35 = order.indexOf('cccd 3535 0200')
  const i34 = order.indexOf('cccd 3534 0200')
  check('cccd order 3538, 3535, 3534', i38 === 0 && i35 === 1 && i34 > i35)
  check('3534 turned on after auth', t.ble.calls.indexOf('cccd 3534 0200') > t.ble.calls.findIndex((c) => c.startsWith('write 3535 04')))
  check('no 3536 without a backfill', !order.includes('cccd 3536 0100'))
  check('keys used once', mock.state.pendingKeys === null)
}

// 11. bond 1 but 3534 refused (link not encrypted yet): one mstPair, 3534
// again, glucose on the same connection; the key stays.
t.ble.cccdStatus['3534 0200'] = [15, 0]
const pairsBefore = t.ble.count('pair')
t.sensor.set({ egv: makeEgv({ txTime: 3300, seq: 11, age: 5, glucose: 104 }) })
{
  const from = traceLines.length
  t.client.kick()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('bond 1, 3534 refused: one mstPair', t.ble.count('pair') === pairsBefore + 1 && tail.includes('dex mstPair true (3534 refused)'))
  check('3534 retried, glucose read, key kept', t.events.glucose.length === 2 && mock.state.keyHex.length === 32 && mock.state.noData === 0)
}
t.client.stop()

// 12. Key stages persist and holdMaths parks the maths before connecting.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234' })
t.client.holdMaths(true)
t.client.connect()
await until(() => t.events.status.includes('Preparing keys…'))
await wait(400)
const heldStages = t.events.status.filter((s) => /^Preparing keys \d/.test(s)).length
await wait(400)
check('held maths makes no progress', t.events.status.filter((s) => /^Preparing keys \d/.test(s)).length === heldStages && !t.ble.scanning)
check('screen kept on while preparing keys', t.events.awake[t.events.awake.length - 1] === true)
t.client.holdMaths(false)
await until(() => t.ble.scanning)
check('keys stored for a restart', mock.state.pendingKeys && mock.state.pendingKeys.r2.length === 320)
const storedKeys = mock.state.pendingKeys
t.client.stop()
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 100, seq: 1, age: 1, glucose: 99 }) })
t.client.connect()
await until(() => t.ble.scanning)
check('restart reuses stored keys at once', t.events.status.filter((s) => /^Preparing keys \d/.test(s)).length === 0)
t.ble.advertise(ADVERT)
await until(() => !t.client.isBusy() && !t.ble.scanning)
check('stored keys pair', t.events.glucose.length === 1 && mock.state.pendingKeys === null && storedKeys.r1.length === 320)
t.client.stop()

// 13. Linked maths runs at full speed; a sensor that hangs up ends the session.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  let linkedSlice = 0
  let dropBle = null
  t = await setup('1234', { code: '1234' }, (text) => {
    if (text === 'Pairing…' && dropBle) {
      linkedSlice = pauseSlice()
      setTimeout(() => dropBle.dropLink(), 0)
    }
  })
  dropBle = t.ble
  t.client.connect()
  await until(() => t.ble.scanning)
  check('prep maths uses short slices', pauseSlice() === 50)
  const traceFrom = traceLines.length
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
  const tail = traceLines.slice(traceFrom)
  check('linked maths uses long slices', linkedSlice === 1000)
  check('key building logs its pauses', traceLines.some((l) => /^dex keys \d+ ms \(pauses \d+, \d+ ms\)$/.test(l)))
  check('link down logged with its age', tail.some((l) => /^dex link down \+\d+s$/.test(l)))
  check('dropped link ends the session', tail.includes('dex link lost') && !tail.includes('dex key stored'))
  t.client.stop()
}

// 14. Phone help: keys, signing nonce, round 3 and the key from the phone.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  const asked = []
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 111 }) }, null, {
    onAssist: (method, params) => {
      asked.push(method)
      return handleAssist(method, params)
    }
  })
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('keys from the phone', asked.includes('DEX_KEYS') && tail.some((l) => /^dex keys phone \d+ ms$/.test(l)) && !t.events.status.some((s) => /^Preparing keys \d/.test(s)))
  check('round 3 and key from the phone', asked.includes('DEX_SOLVE') && tail.some((l) => /^dex solve phone \d+ ms$/.test(l)) && t.events.glucose.length === 1)
  check('signing nonce from the phone, kept for reuse', asked.includes('DEX_SIGN') && tail.some((l) => /^dex sign prepared /.test(l)) && !!mock.state.signNonce)
  check('phone pairing bonds the sensor', t.sensor.bonded && t.sensor.signatureOk && mock.state.keyHex === hexs(t.sensor.key))
  t.client.stop()
}

// 15. Phone not reachable: a pairing does not even scan; the user is told.
// Once the phone answers, the next try pairs.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  let phoneUp = false
  const askedDown = []
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 112 }) }, null, {
    onAssist: async (method, params) => {
      if (!phoneUp) askedDown.push(method)
      if (!phoneUp) throw new Error('shake timeout')
      return handleAssist(method, params)
    }
  })
  t.client.connect()
  await until(() => t.events.status.includes('Open the Zepp app on the phone to pair'))
  await wait(200)
  check('phone down: no scan, no connection', t.ble.count('startScan') === 0 && t.ble.count('connect') === 0 && !t.client.isBusy())
  check('phone down: no keys built or asked for', !t.events.status.some((x) => x.indexOf('Preparing keys') === 0) && !askedDown.includes('DEX_KEYS'))
  phoneUp = true
  // The retry runs 30 s later (0.6 s in the test clock).
  await until(() => t.ble.scanning, 5000)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
  check('phone back: the next try pairs', t.events.glucose.length === 1 && mock.state.keyHex.length === 32)
  t.client.stop()
}

// 15b. Phone answered before the scan but is silent by the time the sensor
// is found: that advert is skipped.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  let phoneUp = true
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 112 }) }, null, {
    onAssist: async (method, params) => {
      if (!phoneUp) throw new Error('shake timeout')
      return handleAssist(method, params)
    }
  })
  t.client.connect()
  await until(() => t.ble.scanning)
  phoneUp = false
  const realNow = Date.now
  Date.now = () => realNow() + 31000
  const from = traceLines.length
  try {
    t.ble.advertise(ADVERT)
    await until(() => !t.client.isBusy() && !t.ble.scanning)
  } finally {
    Date.now = realNow
  }
  check('silent phone at found: advert skipped, no connection', t.ble.count('connect') === 0 && traceLines.slice(from).some((l) => /^dex phone silent \d+s, advert skipped$/.test(l)))
  t.client.stop()
}

// 15c. A stored key needs no phone: reconnect runs with the phone down.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(5)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 114 }) }, null, {
    onAssist: async () => {
      throw new Error('shake timeout')
    }
  })
  t.client.connect()
  await advertiseAndSettle(t)
  check('stored key reconnects with the phone down', t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 114)
  t.client.stop()
}

// 16. Stored key, sensor not bonded and not owned: still no certificates on
// a reconnect (the sensor refuses them after a stored-key login), so no
// signing nonce either.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(6)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 113 }) })
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('no signing nonce for a reconnect', !tail.some((l) => /^dex sign nonce/.test(l)))
  check('no certificates on a reconnect', !t.ble.calls.some((c) => c.startsWith('write 3535 0b')) && t.events.glucose.length === 1)
  t.client.stop()
}

// 17. Real ONE+ after pairing: bond 2 on every reconnect. Login, one mstPair
// (encrypts the link with the stored bond), then glucose. No certificates,
// no 07, no J-PAKE, no signing nonce.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 96 }) })
  const pairFrom = t.ble.calls.length
  const pairTrace = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const pairing = t.ble.calls.slice(pairFrom)
  check('first pairing: one mstPair, before 07 (19:45)', pairing.filter((c) => c === 'pair').length === 1 && pairing.indexOf('pair') >= 0 && pairing.indexOf('pair') < pairing.indexOf('write 3535 07') && !t.sensor.lateBond)
  check('first pairing bonds and reads', t.sensor.bonded && mock.state.owned === true && t.events.glucose.length === 1 && mock.state.pairGen === 2)
  check('bond saved with the key', mock.bond && mock.bond.keyHex === mock.state.keyHex && mock.bond.mac.toUpperCase() === 'AA:BB:CC:DD:EE:FF' && traceLines.slice(pairTrace).includes('dex bond saved'))
  const keyAfterPairing = mock.state.keyHex
  t.sensor.set({ bondByte: 2, egvNeedsBond: true, egv: makeEgv({ txTime: 3300, seq: 11, age: 5, glucose: 97 }) })
  const callsFrom = t.ble.calls.length
  const from = traceLines.length
  t.client.kick()
  await advertiseAndSettle(t)
  const calls = t.ble.calls.slice(callsFrom)
  const tail = traceLines.slice(from)
  const login = calls.findIndex((c) => c.startsWith('write 3535 04'))
  check('reconnect: one mstPair after login, before 3534', calls.filter((c) => c === 'pair').length === 1 && calls.indexOf('pair') > login && calls.indexOf('cccd 3534 0200') > calls.indexOf('pair'))
  check('reconnect: no certificates, no 07', !calls.some((c) => c.startsWith('write 3535 0b') || c === 'write 3535 07'))
  check('reconnect reads glucose with the stored key', mock.state.keyHex === keyAfterPairing && t.events.glucose.length === 2)
  check('reconnect logged', tail.includes('dex mstPair true (reconnect)'))
  check('no J-PAKE and no signing nonce on reconnect', !tail.some((l) => /^dex tx 3535 0a/.test(l) || /^dex sign nonce/.test(l)))
  t.client.stop()
}

// 18. 20:41–21:07: the stored key logs in (auth 1 bond 2), mstPair, but
// 3534 never switches on: the watch's bond no longer encrypts the link.
// After two such logins the watch stops (no more mstPair, no late popups)
// with "Bluetooth bond lost"; the key is kept until Connect.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(8)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 99 }) })
  t.ble.cccdStatus['3534 0200'] = 5
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  check('first bond miss: retried, not paused', mock.state.noData === 1 && !mock.state.bondLost && t.client.retryDueAt() > 0)
  t.client.kick()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('two misses keep the key', mock.state.keyHex === hexs(key) && mock.state.noData === 2)
  check('no J-PAKE after misses', !tail.some((l) => /^dex tx 3535 0a/.test(l)))
  check('bond mismatch logged, paused once', tail.includes('dex bond mismatch: 3534 never on after mstPair') && tail.filter((l) => l === 'dex paused: Bluetooth bond lost').length === 1)
  check('bond-lost pause stored, no retry planned', mock.state.bondLost === '1234:3' && t.client.retryDueAt() === 0)
  check('told: tap Connect', t.events.status.some((x) => x === 'Bluetooth bond lost\nTap Connect to pair again'))
  check('no popup hint any more', !t.events.status.some((x) => /when it appears/.test(x)))
  const connects = t.ble.count('connect')
  const pairs = t.ble.count('pair')
  t.client.kick()
  await wait(600)
  check('paused: no third connection, no third mstPair', t.ble.count('connect') === connects && connects === 2 && t.ble.count('pair') === pairs && pairs === 2 && !t.ble.scanning)

  // 18c. Connect (clearDexcomPauses) drops the key and the bond record; the
  // next broadcast pairs from scratch and reads glucose.
  t.ble.cccdStatus['3534 0200'] = 0
  t.sensor.set({ bondByte: 1 })
  const from2 = traceLines.length
  clearDexcomPauses()
  check('Connect drops the lost key and bond record', !mock.state.keyHex && !mock.state.bondLost && mock.bond === null)
  t.client.kick()
  await advertiseAndSettle(t)
  const tail2 = traceLines.slice(from2)
  check('then pairs again and reads', tail2.includes('dex tx 3535 0a00') && t.events.glucose.length === 1 && mock.state.keyHex.length === 32 && mock.state.keyHex !== hexs(key))
  check('new bond over the old one is marked', mock.bond && mock.bond.overOld === true)
  t.client.stop()
}

// 18d. The same mismatch on a key paired over an earlier watch bond (as
// after Connect at 20:26): pairing again cannot help, factory reset.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(13)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 99 }) })
  mock.bond.overOld = true
  t.ble.cccdStatus['3534 0200'] = 5
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  t.client.kick()
  await advertiseAndSettle(t)
  check('stale watch bond: status named', t.events.status.some((x) => x === 'Sensor dropped the watch Bluetooth bond\nNext sensor pairs normally'))
  check('stale pause logged', traceLines.slice(from).includes('dex paused: Sensor dropped the watch Bluetooth bond'))
  t.client.stop()
}

// 18e. Zepp OS's popup after the sensor hung up (link down, then the page
// pauses 40–100 ms later) is logged as late, not taken for a bond step.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(14)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 99 }) })
  t.ble.cccdStatus['3534 0200'] = 'none'
  let pausedAs = null
  t.ble.onPair = () =>
    setTimeout(() => {
      t.ble.dropLink()
      pausedAs = t.client.uiPaused(true)
      setTimeout(() => t.client.uiPaused(false), 2)
    }, 5)
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('late popup logged', tail.some((l) => /^dex popup after link down \+\d+ms$/.test(l)))
  check('late popup reported to the page', pausedAs === 'late')
  check('late popup not waited on', !tail.includes('dex popup shown'))
  check('counted as a bond miss', mock.state.noData === 1)
  t.ble.onPair = null
  t.client.stop()
}

// 18f. A page closed while paused (popup up) never resumes; the adopting
// page's client must not think a popup is still open, or the next
// reconnect writes nothing while the sensor hangs up.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(15)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 104 }) })
  t.client.connect()
  await advertiseAndSettle(t)
  check('reconnect reads before the page close', t.events.glucose.length === 1)
  t.client.uiPaused(true)
  t.client.detach()
  t.client.rearmWatchdog()
  t.sensor.set({ egv: makeEgv({ txTime: 3300, seq: 11, age: 5, glucose: 106 }) })
  const from = traceLines.length
  t.client.kick()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('adopted client: no stale popup wait', !tail.includes('dex popup shown') && t.events.glucose.length === 2)
  t.client.stop()
}

// 18g. 23:21–00:16: a client kept from a closed page stalled every queued
// write for 5 s, so 3535 came on late and 3534 never in time. Such a
// connection is logged as stalled and is no bond miss: two of them do not
// pause with "Bluetooth bond lost".
mock.phase = -1
{
  const key = new Uint8Array(16).fill(8)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 99 }) })
  t.ble.cccdStatus['3534 0200'] = 5
  // The mock's delay is real time; client timers run SCALE times faster.
  // 3.3 s on the watch: after the 3 s CCCD wait, as at 23:21.
  t.ble.cccdDelay['3535 0200'] = [3300 / SCALE, 3300 / SCALE]
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  t.client.kick()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('3535 confirmed late', tail.filter((l) => l === 'dex cccd 3535 late st 0').length === 2)
  check('stall logged per connection', tail.filter((l) => l === 'dex ble queue stalled (late completions 1)').length === 2)
  check('stalled logins: no bond miss, no pause', mock.state.noData === 2 && !mock.state.bondLost && !tail.includes('dex paused: Bluetooth bond lost'))
  check('stalled logins: key kept, retry planned', mock.state.keyHex === hexs(key) && t.client.retryDueAt() > 0)
  t.client.stop()
}

// 18b. bond 2 reconnect: mstPair, alert, and 3534 retried until the bond
// (popup accepted) lets it through; glucose in the same connection.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(12)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  let attention = 0
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 103 }) }, null, {
    onAttention: () => attention++
  })
  t.ble.cccdStatus['3534 0200'] = [15, 15, 0]
  t.client.connect()
  await advertiseAndSettle(t)
  check('reconnect bond 2: one mstPair and an alert', t.ble.count('pair') === 1 && attention === 1)
  check('3534 retried until it is confirmed, glucose read', t.ble.count('cccd 3534 0200') === 3 && t.events.glucose.length === 1)
  check('bond proven after 3534 came on', mock.state.bondOk === 'aa:bb:cc:dd:ee:ff')
  // 21 Dec: the watch buzzed at every reading. A proven bond reconnects
  // silently: mstPair still, no alert, no "Accept" text.
  t.sensor.set({ egv: makeEgv({ txTime: 3300, seq: 11, age: 5, glucose: 105 }) })
  const from = traceLines.length
  const statusFrom = t.events.status.length
  t.client.kick()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('proven bond: mstPair without an alert', t.ble.count('pair') === 2 && attention === 1 && t.events.glucose.length === 2)
  check('proven bond logged', tail.includes('dex mstPair true (reconnect, proven)'))
  check('proven bond: no Accept text', !t.events.status.slice(statusFrom).some((x) => /Accept the pairing/.test(x)))
  t.client.stop()
}

// 18i. A proven bond on another address (new sensor) still alerts; the
// proven mark moves to the new address.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(13)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2, bondOk: '11:22:33:44:55:66' }
  let attention = 0
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 103 }) }, null, {
    onAttention: () => attention++
  })
  t.client.connect()
  await advertiseAndSettle(t)
  check('other address: alert as before', attention === 1 && t.events.glucose.length === 1 && mock.state.bondOk === 'aa:bb:cc:dd:ee:ff')
  t.client.stop()
}

// 19. A key from an older build is dropped once; the watch pairs again.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(9)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true }
  t = await setup('1234', { code: '1234', key, bonded: false, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 100 }) })
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('old key dropped', tail.includes('dex key dropped: old gen'))
  check('pairs again with the current generation', tail.includes('dex tx 3535 0a00') && mock.state.pairGen === 2 && mock.state.keyHex !== hexs(key))
  t.client.stop()
}

// 20. The sensor hangs up while a pairing waits for 08 01: nothing more is
// written on the dead link, and the new key is kept.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  let dropBle = null
  t = await setup('1234', { code: '1234', noBondReply: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 101 }) }, null, {
    onAttention: () => setTimeout(() => dropBle.dropLink(), 0)
  })
  dropBle = t.ble
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning, 20000)
  const calls = t.ble.calls.slice(t.ble.calls.indexOf('drop'))
  check('nothing written after the link dropped', t.ble.calls.includes('drop') && !calls.some((c) => c.startsWith('cccd ') || c === 'pair' || c.startsWith('write ')))
  check('key from the pairing kept', mock.state.keyHex.length === 32)
  t.client.stop()
}

// 21. The link drops while the GATT profile is prepared: the session ends at
// once with link lost instead of waiting for the GATT timeout.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(11)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 102 }) })
  t.ble.profileHook = () => setTimeout(() => t.ble.dropLink(), 0)
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('link down during profile: link lost, no GATT timeout', tail.includes('dex link lost') && !tail.includes('dex GATT timeout'))
  t.ble.profileHook = null
  t.client.kick()
  await advertiseAndSettle(t)
  check('next connection reads', t.events.glucose.length === 1)
  t.client.stop()
}

// 22. Certificates refused during a pairing: the new key is not stored (the
// sensor would refuse it next time), and the next connection pairs again
// with fresh keys from the phone.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  const asked = []
  t = await setup('1234', { code: '1234', refuseCert: 1, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 105 }) }, null, {
    onAssist: (method, params) => {
      asked.push(method)
      return handleAssist(method, params)
    }
  })
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('refused certificates: key accepted but not stored', tail.includes('dex key accepted, not yet owned') && mock.state.keyHex === '' && !tail.includes('dex key stored'))
  check('pairing keys and round 3 came from the phone', asked.includes('DEX_KEYS') && asked.includes('DEX_SOLVE') && !t.events.status.some((x) => /^Preparing keys \d/.test(x)))
  t.sensor.set({ refuseCert: null })
  const keysAsked = asked.filter((m) => m === 'DEX_KEYS').length
  const from2 = traceLines.length
  t.client.kick()
  await advertiseAndSettle(t)
  check('next connection pairs again with fresh phone keys', asked.filter((m) => m === 'DEX_KEYS').length === keysAsked + 1 && traceLines.slice(from2).includes('dex tx 3535 0a00'))
  check('clean certificates store the key', mock.state.keyHex.length === 32 && mock.state.owned === true && t.events.glucose.length === 1)
  t.client.stop()
}

// 23. A Primary key pause is lifted by clearDexcomPauses (Connect / Sync).
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 2, keyHex: '', keyRejected: '1234' }
  mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 106 }) })
  mock.sensor = { ...mock.sensor, mode: 'primary' }
  t.client.connect()
  await wait(200)
  check('Primary key pause holds', t.ble.count('startScan') === 0)
  clearDexcomPauses()
  t.client.kick()
  await until(() => t.ble.scanning)
  check('cleared pause lets the watch scan again', mock.state.keyRejected === '')
  t.client.stop()
}

// 24. A popup after the mstPair (19:45 order) that the user accepts; the
// bond needs 2.5 s. No second mstPair (at 23:55 one cancelled the bond);
// 08 01 arrives and glucose follows.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  t = await setup('1234', { code: '1234', needBondFirst: true, bondDelay: 2500, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 107 }) })
  let popups = 0
  t.ble.onPair = () => {
    if (popups++) return
    setTimeout(() => t.client.uiPaused(true), 20)
    setTimeout(() => t.client.uiPaused(false), 320)
  }
  const callsFrom = t.ble.calls.length
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning, 25000)
  const calls = t.ble.calls.slice(callsFrom)
  const tail = traceLines.slice(from)
  check('popup accepted: one mstPair, before 07', calls.filter((c) => c === 'pair').length === 1 && calls.indexOf('pair') < calls.indexOf('write 3535 07') && !t.sensor.lateBond)
  check('popup logged, then 08 01 and glucose', tail.some((l) => /^dex popup shown/.test(l)) && tail.includes('dex bond reply 0801') && t.events.glucose.length === 1)
  t.client.stop()
}

// 25. bond 2 reconnect with a popup: nothing is written while it is open.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(13)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 108 }) })
  let openAt = -1
  let closeAt = -1
  t.ble.onPair = () => {
    setTimeout(() => {
      openAt = t.ble.calls.length
      t.client.uiPaused(true)
    }, 20)
    setTimeout(() => {
      closeAt = t.ble.calls.length
      t.client.uiPaused(false)
    }, 400)
  }
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const during = t.ble.calls.slice(openAt, closeAt)
  check('reconnect popup: no writes while it is open', openAt >= 0 && closeAt >= openAt && !during.some((c) => c.startsWith('cccd ') || c.startsWith('write ') || c === 'pair'))
  check('reconnect popup: glucose after it closed', traceLines.slice(from).includes('dex popup closed') && t.events.glucose.length === 1)
  t.client.stop()
}

// 26. The 11:22 trap: a key stored at 0D 00 whose bond step failed. It is
// not used for a reconnect (bond 2 + mstPair without 07 never bonds); the
// watch pairs again in the 19:45 order and saves the bond.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(14)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 109 }) })
  // The bond step failed: the watch never bonded this address.
  mock.bond = null
  mock.bondedMacs = []
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('unbonded key dropped', tail.includes('dex key dropped: no bond yet') && !t.ble.calls.some((c) => c.startsWith('write 3535 02') && c.includes(hexs(key))))
  check('paired again, bonded, glucose', tail.includes('dex tx 3535 0a00') && tail.includes('dex bond reply 0801') && t.events.glucose.length === 1)
  check('new key and its bond saved', mock.state.keyHex !== hexs(key) && mock.bond && mock.bond.keyHex === mock.state.keyHex)
  t.client.stop()
}

// 27. A bond record without its key: no J-PAKE on a broadcast (it would make
// the sensor drop the bond, 19:52 → 19:56). Connect (releaseWatchBond) pairs.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 110 }) })
  mock.bond = { mac: 'aa:bb:cc:dd:ee:ff', serial: '', keyHex: '22'.repeat(16), at: 1 }
  t.client.connect()
  await wait(200)
  check('rebond: no scan, told to the user', t.ble.count('startScan') === 0 && t.events.status.some((x) => /break the Bluetooth bond/.test(x)))
  releaseWatchBond()
  t.client.connect()
  await advertiseAndSettle(t)
  check('after Connect: pairs and bonds', t.events.glucose.length === 1 && mock.bond && mock.bond.keyHex === mock.state.keyHex)
  t.client.stop()
}

// 28. An empty serial in the scan keeps the key (and its bond).
mock.phase = -1
{
  const key = new Uint8Array(16).fill(15)
  mock.state = { code: '1234', serial: 'ABC123', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 111 }) })
  mock.bond = { mac: 'aa:bb:cc:dd:ee:ff', serial: 'abc123', keyHex: hexs(key), at: 1 }
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('empty serial keeps the key', mock.state.keyHex === hexs(key) && !tail.some((l) => /key dropped/.test(l)))
  check('reconnect with it reads glucose', !tail.includes('dex tx 3535 0a00') && t.events.glucose.length === 1)
  t.client.stop()
}

// 29. New sensor, no serial in either scan: the old sensor's bond record
// (other code) does not apply. No rebond pause; it pairs and saves a record
// with the new code.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 112 }) })
  mock.bond = { mac: '11:22:33:44:55:66', serial: '', code: '5678', keyHex: '33'.repeat(16), at: 1 }
  t.client.connect()
  await advertiseAndSettle(t)
  check('new sensor: no rebond pause', !t.events.status.some((x) => /break the Bluetooth bond/.test(x)))
  check('new sensor pairs, record has the new code', t.events.glucose.length === 1 && mock.bond.code === '1234' && mock.bond.keyHex === mock.state.keyHex)
  t.client.stop()
}

// 30. The old sensor still advertises after the change: its address is
// retired and skipped; the new sensor is paired.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 113 }) })
  mock.retiredMacs = ['11:22:33:44:55:66']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise({ dev_addr: '112233445566', dev_name: 'DX02OL' })
  await wait(50)
  check('old sensor not connected', t.ble.count('connect') === 0 && t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
  const tail = traceLines.slice(from)
  check('old sensor ignored, logged once', tail.filter((l) => /^dex old sensor ignored/.test(l)).length === 1)
  check('new sensor next to an old one: no probe', !tail.some((l) => /retired sensor probed/.test(l)) && mock.retiredMacs.length === 1)
  check('new sensor paired', t.events.glucose.length === 1 && mock.state.mac.toLowerCase() === 'aa:bb:cc:dd:ee:ff')
  t.client.stop()
}

// 31. The page closes during a session and the next page adopts the held
// client (the Libre path): the dead session is restarted at once, the
// minute tick rebuilt, and the next advert reads glucose.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(16)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 115 }) })
  let profiles = 0
  t.ble.profileHook = () => profiles++
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => profiles === 1)
  t.client.detach()
  Time.cb = null
  const scans = t.ble.count('startScan')
  t.ble.profileHook = null
  const acted = t.client.rearmWatchdog()
  const tail = traceLines.slice(from)
  check('page close mid-session logged', tail.includes('dex page closed during session'))
  check('held dead session restarted at once', acted && tail.includes('dex held session cut by page close, restarting'))
  check('minute tick rebuilt', typeof Time.cb === 'function')
  await until(() => t.ble.scanning && t.ble.count('startScan') === scans + 1)
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
  check('next advert reads glucose', t.events.glucose.length === 1)

  // 32. The page closes while idle: the sleep timer is re-armed for the
  // same time, no extra scan.
  const due = t.client.retryDueAt()
  const scans2 = t.ble.count('startScan')
  const from2 = traceLines.length
  t.client.detach()
  Time.cb = null
  const acted2 = t.client.rearmWatchdog()
  await wait(100)
  check('idle re-adopt: timer re-armed, nothing started', !acted2 && traceLines.slice(from2).includes('dex held timer rearmed') && t.ble.count('startScan') === scans2)
  check('idle re-adopt keeps the plan and the tick', Math.abs(t.client.retryDueAt() - due) < 50 && typeof Time.cb === 'function')
  t.client.stop()
}

// 33. A session stuck after connecting (no page close): the minute tick
// restarts it after LINKED_MAX_MS.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(17)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 116 }) })
  let profiles = 0
  t.ble.profileHook = () => profiles++
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => profiles === 1)
  const realNow = Date.now
  const scans = t.ble.count('startScan')
  Date.now = () => realNow() + 200000
  try {
    Time.cb()
  } finally {
    Date.now = realNow
  }
  const tail = traceLines.slice(from)
  check('stuck after connect logged', tail.includes('dex session stuck after connect'))
  check('stuck session torn down, new scan', t.ble.calls.includes('disconnect') && t.ble.count('startScan') === scans + 1)
  t.ble.profileHook = null
  t.client.stop()
}

// 34. 14:18 log: after a page close the held object's startScan fails at
// once ("scan failed" for hours). The adopting page rebuilds it first.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(18)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 117 }) })
  t.client.connect()
  await advertiseAndSettle(t)
  check('reading before the page close', t.events.glucose.length === 1)
  const old = t.ble
  old.scanMode = 'throw'
  const from = traceLines.length
  const objects = instances.length
  t.client.detach()
  t.client.rearmWatchdog()
  check('adopt rebuilds the BLE object', instances.length === objects + 1 && t.ble !== old && traceLines.slice(from).includes('dex BLE rebuilt (adopt)'))
  t.sensor.set({ egv: makeEgv({ txTime: 3300, seq: 11, age: 5, glucose: 119 }) })
  t.client.kick()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('held client reads on the new object', t.events.glucose.length === 2 && t.events.glucose[1].mgdl === 119)
  check('no scan failure after adopt', !tail.some((l) => /scan (failed|threw|refused)/.test(l)))
  t.client.stop()
}

// 35. startScan throws during a session (no page close): one rebuild and
// one more scan in the same session, then glucose.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(19)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 118 }) })
  const old = t.ble
  old.scanMode = 'throw'
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  const at = (text) => tail.indexOf('dex ' + text)
  check('scan exception logged, then rebuild', at('scan threw: cannot read private field') >= 0 && at('BLE rebuilt (scan)') > at('scan threw: cannot read private field'))
  check('dead object stopped natively', old.calls.includes('stopScanNative'))
  check('retry in the same session reads glucose', t.ble !== old && t.events.glucose.length === 1 && !tail.includes('dex scan failed'))
  t.client.stop()
}

// 36. Every object refuses to scan: retries go on, and after 3 sessions the
// user is told once.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(20)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  let stuck = 0
  t = await setup('1234', { code: '1234', key, bonded: true }, null, { onBleStuck: () => stuck++ })
  BLEMaster.scanModeAll = 'refuse'
  t.ble.scanMode = 'refuse'
  const from = traceLines.length
  try {
    t.client.connect()
    for (let i = 0; i < 4; i++) {
      await until(() => !t.client.isBusy() && t.client.retryDueAt() > 0)
      if (i < 3) t.client.kick()
      await until(() => traceLines.slice(from).filter((l) => l === 'dex scan failed').length >= i + 1)
    }
    await until(() => !t.client.isBusy())
  } finally {
    BLEMaster.scanModeAll = ''
  }
  const tail = traceLines.slice(from)
  check('refusal logged', tail.includes('dex scan refused'))
  check('one rebuild per session', tail.filter((l) => l === 'dex BLE rebuilt (scan)').length === tail.filter((l) => l === 'dex scan failed').length)
  check('told once after 3 failed sessions', stuck === 1 && t.events.status.some((x) => /Bluetooth scan unavailable/.test(x)))
  check('retries still planned', t.client.retryDueAt() > Date.now())
  t.client.stop()
}

// 37. 18:56–19:31: a new pairing on slot 02 in Primary, the sensor ends up
// with our key (its token echo matches) and still answers 05 00. The slot
// is taken (the Dexcom app): one try, a clear pause, not "code rejected".
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 2, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', authenticated: false, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 121 }) })
  mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('refused slot logged with the full reply', tail.includes('dex auth 0 bond 2 (050002, key matches)') && tail.includes('dex slot taken: auth 0 with a matching key'))
  check('slot pause stored, not a code pause', mock.state.slotRefused === '1234:2' && !mock.state.rejectedCode && t.client.retryDueAt() === 0)
  check('told: phone slot taken, use Coexistence', t.events.status.some((s) => /^Phone slot taken \(Dexcom app\?\)\nUse Coexistence, then Sync$/.test(s)) && !t.events.status.some((s) => /Pairing code rejected/.test(s)))
  check('pause logged once', tail.filter((l) => l === 'dex paused: Phone slot taken (Dexcom app?)').length === 1)
  const pakes = t.ble.calls.filter((c) => c === 'write 3535 0a00').length
  await wait(600)
  check('no second pairing while paused', pakes === 1 && t.ble.calls.filter((c) => c === 'write 3535 0a00').length === 1 && !t.ble.scanning)

  // 38. Connect (clearDexcomPauses) lifts it; once the slot is free the
  // pairing reads glucose.
  t.sensor.set({ authenticated: true })
  clearDexcomPauses()
  t.client.kick()
  await advertiseAndSettle(t)
  check('Connect lifts the slot pause and pairs', mock.state.slotRefused === '' && t.events.glucose.length === 1)
  t.client.stop()
}

// 39. A stored key the sensor still holds but refuses on its slot: the key
// is kept (it is right) and the watch pauses instead of pairing again.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(21)
  mock.state = { code: '1234', serial: '', slot: 2, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, authenticated: false })
  mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
  t.client.connect()
  await advertiseAndSettle(t)
  check('refused slot keeps the right key', mock.state.keyHex === hexs(key) && mock.state.slotRefused === '1234:2' && !mock.state.keyRejected)
  check('no pairing after a refused slot', !t.ble.calls.some((c) => c.startsWith('write 3535 0a')))
  t.client.stop()
}

// 40. 22:48–22:52: a chunk of round 1 never goes out (no write-complete
// callback; the sensor would answer 0A 03). The watch sees the missing
// callback, sends that chunk again in the same connection, and pairs.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', loseFast: 3, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 122 }) })
  t.ble.dropped = 1
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('lost chunk resent: per-packet line', tail.includes('dex r1 out 8, completes 8, resent 1, refused 1') && t.sensor.lostChunks === 1)
  check('no refusal, first attempt pairs and reads', !tail.some((l) => /refused 0a03/.test(l)) && t.events.glucose.length === 1 && mock.state.keyHex.length === 32)
  check('other packets confirmed chunk by chunk', tail.includes('dex r2 out 8, completes 8, resent 0, refused 0') && tail.includes('dex r3 out 8, completes 8, resent 0, refused 0'))
  check('never a chunk with response', t.ble.calls.includes('chunk fast') && !t.ble.calls.includes('chunk acked'))
  t.client.stop()
}

// 40b. A chunk that never goes out in 3 tries: the packet is given up
// (the sensor would refuse it) and a retry is planned.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', loseFast: 3, loseAlways: true })
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('unsent chunk gives the packet up', tail.includes('dex r1 chunk 3 not sent') && t.sensor.lostChunks === 3)
  check('nothing more written, retry planned', !t.ble.calls.includes('write 3535 0a01') && !mock.state.rejectedCode && t.client.retryDueAt() > 0)
  t.client.stop()
}

// 41. The watch already bonded with this sensor (bondedMacs), has no key,
// and the sensor dropped its copy (stale). The pairing runs; the 3534 probe
// after mstPair stays shut, so no 07 is sent (it could only go unanswered),
// and the watch pauses: only a factory reset clears the watch's old key.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2, mac: 'AA:BB:CC:DD:EE:FF' }
  let attention = 0
  t = await setup('1234', { code: '1234', staleBond: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 123 }) }, null, { onAttention: () => attention++ })
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('old watch bond: the pairing runs', tail.includes('dex tx 3535 0a00') && tail.includes('dex mstPair true before 07'))
  check('stale bond: probe shut, no 07', tail.includes('dex 3534 probe st 5') && !t.ble.calls.some((c) => c.startsWith('write 3535 07')))
  check('stale bond: paused after the try', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && tail.includes('dex old watch bond for aa:bb:cc:dd:ee:ff: pairing could not bond'))
  check('told: sensor dropped the bond', t.events.status.some((x) => x === 'Sensor dropped the watch Bluetooth bond\nNext sensor pairs normally') && t.client.retryDueAt() === 0)
  check('no vibration or accept-now over the old bond', attention === 0 && !t.events.status.includes('Accept the pairing request now'))

  // 41b. Connect allows one more try; it ends the same way.
  clearDexcomPauses()
  check('Connect allows one try', !mock.state.bondStale && mock.state.staleTry === 'aa:bb:cc:dd:ee:ff')
  t.client.kick()
  await advertiseAndSettle(t)
  check('failed try: pause back', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && !mock.state.staleTry)
  t.client.stop()
}

// 41c. After a factory reset (12:01): empty store, a clean watch. No 3534
// probe: mstPair, 07 at once, 07 00, 08 01, glucose. Nothing is marked.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 101 }) })
  mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('factory reset: no probe, 07 after mstPair, bonded', !tail.some((l) => /3534 probe/.test(l)) && tail.indexOf('dex tx 3535 07') === tail.indexOf('dex mstPair true before 07') + 1 && tail.includes('dex bond reply 0801'))
  check('factory reset: glucose, bond is new', t.events.glucose.length === 1 && mock.bond && mock.bond.overOld === false && !mock.state.bondStale)
  t.client.stop()
}

// 41d. Empty store and a pairing that cannot bond (07 unanswered). On an
// address with no record that is no proof of an old bond (12:01 was right
// after a factory reset): no pause, nothing marked, the next broadcast tries.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 2 }
  t = await setup('1234', { code: '1234', staleBond: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 99 }) })
  mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
  t.ble.cccdStatus['3534 0200'] = [5, 5, 5, 5, 5, 5, 5, 5, 5, 5]
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  // The wait for 08 01 runs its full length here.
  await until(() => !t.client.isBusy() && !t.ble.scanning, 40000)
  const tail = traceLines.slice(from)
  check('unknown address: 07 unanswered logged', tail.includes('dex 07 stalled after mstPair: watch holds an old bond'))
  check('unknown address: no pause, not marked, retry planned', !mock.state.bondStale && !mock.bondedMacs.includes('aa:bb:cc:dd:ee:ff') && t.client.retryDueAt() > 0)
  t.client.stop()
}

// 41. 11 Dec evening: with the screen off the sleep timer fired 17 s to over
// 3 minutes late and the scan began after the ~6.5 s advert. The minute tick
// (on time) starts the scan just before the advert; an overdue scan window is
// ended by the tick; a scan that finds the sensor at once does not move the
// phase (20:11: 62 s became 69 s).
mock.phase = -1
{
  const { nextBroadcastIn } = await import('../relaunch-timing.js')
  const key = new Uint8Array(16).fill(22)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 123 }) })
  t.client.connect()
  await advertiseAndSettle(t)
  check('tick: first reading learns the phase', t.events.glucose.length === 1 && mock.phase >= 0)
  const phase = mock.phase
  const realNow = Date.now
  const advertAt = realNow() + nextBroadcastIn(realNow(), phase)
  const shiftTo = (at) => {
    const off = at - realNow()
    Date.now = () => realNow() + off
  }
  const from = traceLines.length
  const scans = t.ble.count('startScan')
  try {
    // The tick 61.5 s before the advert leaves it to the next tick.
    shiftTo(advertAt - 61500)
    Time.cb()
    check('tick 61.5 s before the advert: no scan yet', !t.client.isBusy() && t.ble.count('startScan') === scans)
    // The next tick, 1.5 s before the advert, starts the scan.
    shiftTo(advertAt - 1500)
    Time.cb()
    await until(() => t.ble.scanning)
    // 1500 ms rounds to 2 s, or to 1 s once a millisecond has passed since shiftTo.
    check('tick 1.5 s before the advert starts the scan', traceLines.slice(from).some((l) => /^dex minute start, advert in [12]s$/.test(l)))
    // Found at once: the sensor was already advertising; the phase stays.
    t.sensor.set({ egv: makeEgv({ txTime: 3300, seq: 11, age: 5, glucose: 125 }) })
    t.ble.advertise(ADVERT)
    await until(() => !t.client.isBusy() && !t.ble.scanning)
    check('tick start reads glucose', t.events.glucose.length === 2 && t.events.glucose[1].mgdl === 125)
    check('found at once: phase not moved', mock.phase === phase)

    // A scan whose window timer is late: the tick ends it.
    const stops = traceLines.length
    t.client.kick()
    await until(() => t.ble.scanning)
    shiftTo(Date.now() + 2 * 60000)
    Time.cb()
    await until(() => !t.client.isBusy() && !t.ble.scanning)
    check('late scan window ended by the tick', traceLines.slice(stops).includes('dex scan timer late, stopping'))
    check('after the stop the next advert is planned', t.client.retryDueAt() > 0 && t.ble.count('startScan') === scans + 2)

    // A scan that runs before the sensor is found still dates the advert.
    t.client.kick()
    await until(() => t.ble.scanning)
    shiftTo(Date.now() + 7000)
    t.sensor.set({ egv: makeEgv({ txTime: 3600, seq: 12, age: 5, glucose: 127 }) })
    t.ble.advertise(ADVERT)
    await until(() => !t.client.isBusy() && !t.ble.scanning)
    check('found after a running scan: phase learned again', t.events.glucose.length === 3 && mock.phase !== phase)
  } finally {
    Date.now = realNow
  }
  t.client.stop()
}

function joinRecords(parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

// Orphaned native profile: build false until it is freed by name/id, then
// the same link builds again, prepares and reads (Active 3 Premium, Dec 2026:
// every try ended "link down +10s" with no cccd line).
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 117 }) })
{
  const from = traceLines.length
  t.client.connect()
  // Planted after the connect-time sweep, so the build-false path frees it.
  t.first.buildFalse = 99
  t.first.orphans = [1350528224]
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('orphan: build false traced', lines.includes('dex build false'))
  check('orphan: freed on the same link', lines.includes('dex orphan build-false api=1 n=1 p=1350528224'))
  check('orphan: profile built twice on one link', t.ble.count('profile pair false') === 2 && t.ble.count('connect') === 1)
  check('orphan: prepare then reading', lines.some((l) => /^dex prepare-ok \d+ms$/.test(l)) && t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 117)
  check('orphan: profile name stored', Array.isArray(mock.state.profileNames) && mock.state.profileNames.includes('DX02AB'))
  t.client.stop()
}

// Build false with nothing to free: no rebuild; the sensor hangs up, the wait
// ends at once, and teardown looks for the orphan again.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 117 }) })
{
  const from = traceLines.length
  t.client.connect()
  t.first.buildFalse = 99
  t.first.orphans = []
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => t.ble.calls.includes('build false'))
  const frees = t.ble.calls.filter((c) => c.indexOf('freeProfiles') === 0).length
  t.ble.dropLink()
  await until(() => !t.client.isBusy())
  const lines = traceLines.slice(from)
  check('no orphan: traced as not found', lines.includes('dex orphan build-false api=1 n=0'))
  check('no orphan: built once only', t.ble.count('profile pair false') === 1)
  check('no orphan: drop ends the wait', lines.some((l) => /^dex prepare none \+\d+s$/.test(l)))
  check('no orphan: teardown looks again', t.ble.calls.filter((c) => c.indexOf('freeProfiles') === 0).length === frees + 1)
  check('no orphan: no reading', t.events.glucose.length === 0)
  t.client.stop()
}

// Active 3 Premium: a page closed mid-session left its prepared profile in
// the stack, so every build failed until Connect. A new client frees it at
// once; a failed setup frees it before the next try.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 121 }) })
{
  const from = traceLines.length
  mock.pids = [1350528224]
  t.client.connect()
  const lines = traceLines.slice(from)
  check('boot: native reset with freeAll', t.ble.calls.includes('resetNative true') && lines.includes('dex resetNative boot pids=1'))
  mock.pids = []
  // The slot gets held again (as by a page closed mid-session).
  t.first.heldSlot = true
  t.first.buildFalse = 99
  t.first.orphans = []
  await until(() => t.ble.scanning)
  check('boot: reset before the first scan', t.ble.calls.indexOf('resetNative true') < t.ble.calls.indexOf('startScan'))
  t.ble.advertise(ADVERT)
  await until(() => t.ble.calls.includes('build false'))
  t.ble.dropLink()
  await until(() => !t.client.isBusy())
  const l2 = traceLines.slice(from)
  check('failed setup: connect id traced', l2.some((x) => /^dex connected( id=\d+)?$/.test(x)))
  check('failed setup: stack freed after teardown', l2.includes('dex resetNative setup-failed pids=0') && !t.ble.current().heldSlot)
  const resets = t.ble.calls.filter((c) => c.indexOf('resetNative') === 0).length
  t.client.kick()
  await advertiseAndSettle(t)
  check('next session reads', t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 121)
  check('good session: no extra reset', t.ble.calls.filter((c) => c.indexOf('resetNative') === 0).length === resets)
  t.client.stop()
}

// A page adopts a held client: free the stack, but never with a link up.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 99 }) })
{
  t.client.connect()
  await until(() => t.ble.scanning)
  const before = traceLines.length
  t.client.detach()
  t.client.rearmWatchdog()
  check('adopt: native reset', traceLines.slice(before).includes('dex resetNative adopt pids=0'))
  t.client.stop()
}

// A link Zepp still holds for the sensor (a dead page's): freed before connect.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 104 }) })
{
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.first.heldId = 3
  t.ble.advertise(ADVERT)
  await until(() => !t.client.isBusy() && !t.ble.scanning)
  const lines = traceLines.slice(from)
  check('stale link: freed before connect', lines.some((l) => /^dex stale conn connect id=3 n=0 dc=true$/.test(l)))
  check('stale link: disconnect before connect', t.ble.calls.indexOf('disconnectId 3') >= 0 && t.ble.calls.indexOf('disconnectId 3') < t.ble.calls.indexOf('connect'))
  check('stale link: reading', t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 104)
  t.client.stop()
}

// Build false, nothing to free, no prepare: one more build after a wait.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 112 }) })
{
  const from = traceLines.length
  t.client.connect()
  t.first.buildFalse = 1
  t.first.orphans = []
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('rebuild: built twice on one link', t.ble.count('profile pair false') + t.ble.count('profile pair true') === 2 && t.ble.count('connect') === 1)
  check('rebuild: traced ok', lines.includes('dex rebuild pair=1 ok'))
  check('rebuild: reading', t.events.glucose.length === 1 && t.events.glucose[0].mgdl === 112)
  t.client.stop()
}

// Pairing over an old watch bond whose setup is refused (Active 3 Premium,
// 19 Dec: build false, no prepare, every try): the rebuild asks Zepp OS to
// pair; after 3 refused sessions the stale-bond status replaces retries.
mock.phase = -1
mock.state = { code: '1234', serial: '', mac: 'aa:bb:cc:dd:ee:ff' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 126 }) })
{
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  const from = traceLines.length
  t.client.connect()
  t.first.buildFalse = 1
  t.first.orphans = []
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('pairing: bond state traced', lines.includes('dex bond key=0 oldBond=1'))
  check('pairing: rebuild asks the OS to pair', t.ble.calls.includes('profile pair true') && lines.includes('dex rebuild pair=1 ok'))
  check('pairing: goes on after the rebuild', lines.some((l) => /^dex prepare-ok \d+ms$/.test(l)))
  t.client.stop()
}

mock.phase = -1
mock.state = { code: '1234', serial: '', mac: 'aa:bb:cc:dd:ee:ff' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 126 }) })
{
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  const from = traceLines.length
  t.client.connect()
  for (let i = 0; i < 3; i++) {
    t.ble.current().buildFalse = 99
    t.ble.current().orphans = []
    if (i) t.client.kick()
    await until(() => t.ble.scanning)
    t.ble.advertise(ADVERT)
    await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2 * (i + 1))
    t.ble.dropLink()
    await until(() => !t.client.isBusy())
  }
  const lines = traceLines.slice(from)
  check('refused: counted per session', lines.includes('dex setup refused 1/3 (old bond)') && lines.includes('dex setup refused 2/3 (old bond)'))
  check('refused: stale bond after 3', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && lines.includes('dex old watch bond for aa:bb:cc:dd:ee:ff: setup refused'))
  check('refused: status shown, no retry', t.events.status.some((x) => x.indexOf('Sensor dropped the watch Bluetooth bond') === 0) && !t.ble.scanning)
  t.client.stop()
  mock.bondedMacs = []
}

// A refused pairing on an address the bond file does not know (an uninstall
// wiped the file, Zepp OS kept the bond: Active 3 Premium, 21 Dec) is
// counted as well; after 3 the address is marked bonded and retries stop.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 126 }) })
{
  mock.bondedMacs = []
  const from = traceLines.length
  t.client.connect()
  for (let i = 0; i < 3; i++) {
    t.ble.current().buildFalse = 99
    t.ble.current().orphans = []
    if (i) t.client.kick()
    await until(() => t.ble.scanning)
    t.ble.advertise(ADVERT)
    await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2 * (i + 1))
    t.ble.dropLink()
    await until(() => !t.client.isBusy())
  }
  const lines = traceLines.slice(from)
  check('unknown bond: bond state traced', lines.includes('dex bond key=0 oldBond=0'))
  check('unknown bond: counted per session', ['1/3', '2/3', '3/3'].every((k) => lines.includes('dex setup refused ' + k + ' (unknown bond)')))
  check('unknown bond: stale after 3', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && lines.includes('dex old watch bond for aa:bb:cc:dd:ee:ff: setup refused (unknown bond)'))
  check('unknown bond: address marked bonded', mock.bondedMacs.includes('aa:bb:cc:dd:ee:ff'))
  check('unknown bond: status shown, no retry', t.events.status.some((x) => x.indexOf('Sensor dropped the watch Bluetooth bond') === 0) && !t.ble.scanning)
  t.client.stop()
  mock.bondedMacs = []
}

// Bip Max, 21 Dec: after an uninstall the profile builds, then the sensor
// hangs up at once (link down +0s, no prepare). Three such pairings pause.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 126 }) })
{
  mock.bondedMacs = []
  t.ble.profileHook = () => setTimeout(() => t.ble.dropLink(), 0)
  const from = traceLines.length
  t.client.connect()
  for (let i = 0; i < 3; i++) {
    if (i) t.client.kick()
    await until(() => t.ble.scanning)
    t.ble.advertise(ADVERT)
    await until(() => traceLines.slice(from).filter((l) => l.indexOf('dex setup refused ') === 0).length >= i + 1)
    await until(() => !t.client.isBusy())
  }
  t.ble.profileHook = null
  const lines = traceLines.slice(from)
  check('instant drop: counted per session', ['1/3', '2/3', '3/3'].every((k) => lines.includes('dex setup refused ' + k + ' (instant drop)')))
  check('instant drop: stale after 3', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && lines.includes('dex old watch bond for aa:bb:cc:dd:ee:ff: setup refused (instant drop)'))
  check('instant drop: address marked bonded', mock.bondedMacs.includes('aa:bb:cc:dd:ee:ff'))
  check('instant drop: status shown, no retry', t.events.status.some((x) => x.indexOf('Sensor dropped the watch Bluetooth bond') === 0) && !t.ble.scanning)
  t.client.stop()
  mock.bondedMacs = []
}

// One instant drop, then a pairing that works: it reads and the count resets.
mock.phase = -1
mock.state = { code: '', serial: '' }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 127 }) })
{
  mock.bondedMacs = []
  t.ble.profileHook = () => setTimeout(() => t.ble.dropLink(), 0)
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => traceLines.slice(from).includes('dex link lost'))
  await until(() => !t.client.isBusy())
  t.ble.profileHook = null
  t.client.kick()
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('instant drop once: counted', lines.includes('dex setup refused 1/3 (instant drop)'))
  check('instant drop once: next pairing reads', t.events.glucose.length === 1 && !mock.state.bondStale)
  check('instant drop once: count reset', !mock.state.refusedN)
  t.client.stop()
  mock.bondedMacs = []
}

// A stored-key session's rebuild keeps pair false (no bond prompt).
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3, keyHex: '11'.repeat(16), pairGen: 2 }
t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 126 }) })
{
  const from = traceLines.length
  t.client.connect()
  t.first.buildFalse = 99
  t.first.orphans = []
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2)
  t.ble.dropLink()
  await until(() => !t.client.isBusy())
  const lines = traceLines.slice(from)
  check('stored key: bond state traced', lines.some((l) => /^dex bond key=1 oldBond=[01]$/.test(l)))
  check('stored key: rebuild without pair', lines.includes('dex rebuild false') && !t.ble.calls.includes('profile pair true'))
  check('stored key: not counted as stale', !lines.some((l) => /^dex setup refused \d\/\d/.test(l)) && !mock.state.bondStale)
  check('stored key: counted for the restart hint', lines.includes('dex setup refused with key 1'))
  t.client.stop()
}

// 19 Dec (Active Max): the current sensor's own address was retired by a
// Sync. Its first sighting saves a mark; a sighting 4+ minutes later tries
// it, the code is accepted, and the address is taken off the retired list.
const OLD = { dev_addr: '1cc089c5033b', dev_name: 'DX02EA' }
/** The mark as if saved 5 minutes ago (Date.now() is not scaled). */
function ageMark() {
  mock.state = { ...mock.state, oldOnlyAt: Date.now() - 5 * 60000 }
}
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 127 }) })
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await wait(20)
  check('retired only: ignored with its name', traceLines.slice(from).includes('dex old sensor ignored 1c:c0:89:c5:03:3b DX02EA (probe next)'))
  check('retired only: mark saved at the sighting', mock.state.oldOnly === '1c:c0:89:c5:03:3b' && t.ble.scanning && t.ble.count('connect') === 0)
  // The same burst again: too soon, still ignored.
  t.ble.advertise(OLD)
  await wait(20)
  check('retired only: a repeat of the burst does not probe', t.ble.count('connect') === 0 && t.ble.scanning)
  ageMark()
  t.ble.advertise(OLD)
  await until(() => t.events.glucose.length > 0)
  const lines = traceLines.slice(from)
  check('retired only: probed at the next advert, same scan', lines.includes('dex old sensor ignored 1c:c0:89:c5:03:3b DX02EA (probe now)') && lines.includes('dex retired sensor probed 1c:c0:89:c5:03:3b DX02EA') && t.ble.count('startScan') === 1)
  check('retired only: mark cleared once paired', !mock.state.oldOnly)
  check('retired only: unretired once the code is accepted', lines.includes('dex unretired 1c:c0:89:c5:03:3b') && mock.retiredMacs.length === 0)
  check('retired only: pairs and reads', t.events.glucose.length === 1 && mock.state.mac.toLowerCase() === '1c:c0:89:c5:03:3b')
  t.client.stop()
}

// The probed address refuses the code: it is the old sensor. No code pause,
// the address stays retired and unstored, and the user is told.
mock.phase = -1
{
  mock.state = { code: '9999', serial: '', slot: 3, keyHex: '', pairGen: 2, oldOnly: '1c:c0:89:c5:03:3b', oldOnlyAt: Date.now() - 5 * 60000 }
  t = await setup('9999', { code: '1234' })
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await until(() => traceLines.slice(from).some((l) => /old sensor refused the code/.test(l)))
  await until(() => !t.client.isBusy())
  check('old sensor probe: refused, no code pause', !mock.state.rejectedCode && t.client.retryDueAt() > Date.now())
  check('old sensor probe: stays retired, not stored', mock.retiredMacs.length === 1 && !mock.state.mac)
  check('old sensor probe: refusal kept in the state', (mock.state.oldRefused || []).includes('1c:c0:89:c5:03:3b') && !mock.state.oldOnly)
  check('old sensor probe: told to the user', t.events.status.some((x) => /^Only the old sensor in range/.test(x)))
  t.client.stop()
}

// 20 Dec, 01:17 → 01:21: Zepp OS closed the page before the scan ended.
// The mark saved at the sighting survives; the next client's sighting 5
// minutes later tries the address.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 128 }) })
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await wait(20)
  t.client.stop()
  await until(() => !t.client.isBusy())
  check('page closed: the mark is kept', mock.state.oldOnly === '1c:c0:89:c5:03:3b')
  const keep = mock.state
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 128 }) })
  mock.state = keep
  ageMark()
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await until(() => t.events.glucose.length > 0)
  const lines = traceLines.slice(from)
  check('page closed: new client probes at its first sighting', lines.includes('dex retired sensor probed 1c:c0:89:c5:03:3b DX02EA') && t.ble.count('startScan') === 1)
  check('page closed: unretired and reads', mock.retiredMacs.length === 0 && t.events.glucose.length === 1)
  t.client.stop()
}

// Primary, the Dexcom app holds slot 02: the probe ends in auth 0 with a
// matching key. The code was right, so this is the current sensor: off the
// retired list, address stored, and the slot pause.
mock.phase = -1
{
  mock.state = { code: '1234', serial: '', slot: 2, keyHex: '', pairGen: 2, oldOnly: '1c:c0:89:c5:03:3b', oldOnlyAt: Date.now() - 5 * 60000 }
  t = await setup('1234', { code: '1234', authenticated: false })
  mock.sensor = { sensorType: 769, code: '1234', serial: '', mode: 'primary' }
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await until(() => !t.client.isBusy() && t.client.retryDueAt() === 0)
  const lines = traceLines.slice(from)
  check('slot probe: unretired (slot)', lines.includes('dex unretired 1c:c0:89:c5:03:3b (slot)') && mock.retiredMacs.length === 0)
  check('slot probe: address stored, not refused', mock.state.mac === '1c:c0:89:c5:03:3b' && !(mock.state.oldRefused || []).length && !mock.state.oldOnly)
  check('slot probe: phone slot taken told', t.events.status.some((x) => /^Phone slot taken/.test(x)))
  t.client.stop()
}

// The advert name is the configured serial: no wait, unretired at once.
mock.phase = -1
{
  mock.state = { code: '1234', serial: 'DX02ea', slot: 3, keyHex: '', pairGen: 2 }
  t = await setup('1234', { code: '1234', needBondFirst: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 129 }) })
  mock.sensor.serial = 'DX02ea'
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await until(() => t.events.glucose.length > 0)
  const lines = traceLines.slice(from)
  check('name match: unretired in the first scan', lines.includes('dex unretired 1c:c0:89:c5:03:3b (name)') && t.ble.count('startScan') === 1)
  check('name match: pairs and reads', mock.retiredMacs.length === 0 && t.events.glucose.length === 1)
  t.client.stop()
}

// A refused old sensor is not probed again by a new client either.
mock.phase = -1
{
  mock.state = { code: '9999', serial: '', slot: 3, keyHex: '', pairGen: 2, oldRefused: ['1c:c0:89:c5:03:3b'], oldOnly: '1c:c0:89:c5:03:3b', oldOnlyAt: Date.now() - 5 * 60000 }
  t = await setup('9999', { code: '1234' })
  mock.retiredMacs = ['1c:c0:89:c5:03:3b']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  t.ble.advertise(OLD)
  await wait(100)
  const lines = traceLines.slice(from)
  check('refused before: not probed again', t.ble.count('connect') === 0 && !lines.some((l) => /retired sensor probed/.test(l)) && lines.includes('dex old sensor ignored 1c:c0:89:c5:03:3b DX02EA'))
  t.client.stop()
}

// 19 Dec: a second Sync added the serial. Same sensor: the key and its bond
// (saved with no serial) are kept, and the serial is stored.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(14)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2 }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 130 }) })
  mock.sensor.serial = 'DX02AB'
  mock.bond = { mac: 'aa:bb:cc:dd:ee:ff', serial: '', keyHex: hexs(key), at: 1 }
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from)
  check('serial added: key kept', mock.state.keyHex === hexs(key) && !tail.some((l) => /key dropped/.test(l)))
  check('serial added: stored, reconnect reads', mock.state.serial === 'DX02AB' && !tail.includes('dex tx 3535 0a00') && t.events.glucose.length === 1)
  t.client.stop()
}

// Phone key backup: the side service keeps the key (PUT_DEXKEY/GET_DEXKEY).
function phoneHooks(store, asked) {
  return {
    onAssist: async (method, params) => {
      if (asked) asked.push(method)
      if (method === 'PUT_DEXKEY') {
        store.json = String((params && params.json) || '')
        store.puts.push(store.json)
        return { ok: true }
      }
      if (method === 'GET_DEXKEY') return { json: store.json || '' }
      return handleAssist(method, params)
    }
  }
}

// A first pairing backs the key up on the phone once the bond is saved.
mock.phase = -1
mock.state = { code: '', serial: '' }
{
  const store = { json: '', puts: [] }
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 131 }) }, null, phoneHooks(store))
  t.client.connect()
  await advertiseAndSettle(t)
  await until(() => store.puts.length > 0)
  const rec = JSON.parse(store.json)
  check('backup: key on the phone after pairing', rec.keyHex === mock.state.keyHex && rec.mac === 'aa:bb:cc:dd:ee:ff' && rec.code === '1234' && rec.slot === 3 && rec.pairGen === 2)
  t.client.stop()
}

// The watch lost its key (update, data loss) but is still bonded with the
// sensor: the phone's key is restored and the login keeps the bond. No
// J-PAKE, which would make the sensor drop it.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3 }
{
  const key = new Uint8Array(16).fill(13)
  const store = { json: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff', code: '1234', serial: '', slot: 3, keyHex: hexs(key), pairGen: 2, at: 1 }), puts: [] }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 132 }) }, null, phoneHooks(store))
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('restore: key restored from phone', lines.includes('dex key restored from phone for aa:bb:cc:dd:ee:ff') && lines.includes('dex bond key=1 oldBond=1'))
  check('restore: stored-key login, no J-PAKE', !lines.includes('dex tx 3535 0a00') && t.events.glucose.length === 1)
  check('restore: key and bond record back', mock.state.keyHex === hexs(key) && mock.bond && mock.bond.keyHex === hexs(key) && !mock.state.keyRestored)
  t.client.stop()
  mock.bondedMacs = []
}

// An uninstall wiped the bond file: the phone's key is still tried, and the
// login keeps the bond Zepp OS kept.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3 }
{
  const key = new Uint8Array(16).fill(14)
  const store = { json: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff', code: '1234', serial: '', slot: 3, keyHex: hexs(key), pairGen: 2, at: 1 }), puts: [] }
  t = await setup('1234', { code: '1234', key, bonded: true, egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 133 }) }, null, phoneHooks(store))
  mock.bondedMacs = []
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('wiped: key restored from phone', lines.includes('dex key restored from phone for aa:bb:cc:dd:ee:ff (store wiped)') && lines.includes('dex bond key=1 oldBond=1'))
  check('wiped: stored-key login, no J-PAKE', !lines.includes('dex tx 3535 0a00') && t.events.glucose.length === 1)
  check('wiped: address back in the bond file', mock.bondedMacs.includes('aa:bb:cc:dd:ee:ff'))
  t.client.stop()
  mock.bondedMacs = []
}

// A wiped store and a backup of another sensor: not used, the watch pairs.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3 }
{
  const store = { json: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff', code: '9999', serial: '', slot: 3, keyHex: '0e'.repeat(16), pairGen: 2, at: 1 }), puts: [] }
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 134 }) }, null, phoneHooks(store))
  mock.bondedMacs = []
  const from = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const lines = traceLines.slice(from)
  check('wiped other: not restored', lines.includes('dex no phone key (other sensor)') && lines.includes('dex bond key=0 oldBond=0'))
  check('wiped other: pairs', lines.includes('dex tx 3535 0a00') && t.events.glucose.length === 1)
  t.client.stop()
  mock.bondedMacs = []
}

// A backup of another sensor (other code) is not used: the watch pairs.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3 }
{
  const store = { json: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff', code: '5678', serial: '', slot: 3, keyHex: '11'.repeat(16), pairGen: 2, at: 1 }), puts: [] }
  const asked = []
  t = await setup('1234', { code: '1234', egv: makeEgv({ txTime: 3000, seq: 10, age: 5, glucose: 133 }) }, null, phoneHooks(store, asked))
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  const from = traceLines.length
  t.client.connect()
  await until(() => t.ble.scanning)
  const lines = traceLines.slice(from)
  check('restore: other sensor ignored', lines.includes('dex no phone key (other sensor)') && !mock.state.keyHex && asked.includes('DEX_KEYS'))
  t.client.stop()
  mock.bondedMacs = []
}

// A stored key the sensor refuses (auth 0) is cleared on the phone too.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3, keyHex: '00'.repeat(16), owned: true, pairGen: 2, bondOk: 'aa:bb:cc:dd:ee:ff' }
{
  const store = { json: 'x', puts: [] }
  t = await setup('1234', { code: '1234', key: new Uint8Array(16).fill(9), bonded: true }, null, phoneHooks(store))
  t.client.connect()
  await advertiseAndSettle(t)
  await until(() => store.puts.length > 0)
  check('refused key: phone backup cleared', store.puts.includes('') && store.json === '' && mock.state.keyHex === '')
  check('refused key: proven bond cleared', !mock.state.bondOk)
  t.client.stop()
}

// 20 Dec (Active 3 Premium): Zepp OS reopened the page between tries and
// the count never got past 2. It is kept in the state now: three refusals
// on three new clients pause, and a Connect gets one try only.
mock.phase = -1
mock.state = { code: '1234', serial: '', mac: 'aa:bb:cc:dd:ee:ff' }
{
  const from = traceLines.length
  for (let i = 0; i < 3; i++) {
    t = await setup('1234', { code: '1234' })
    mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
    t.client.connect()
    t.ble.current().buildFalse = 99
    t.ble.current().orphans = []
    await until(() => t.ble.scanning)
    t.ble.advertise(ADVERT)
    await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2)
    t.ble.dropLink()
    await until(() => !t.client.isBusy())
    t.client.stop()
  }
  const lines = traceLines.slice(from)
  check('relaunches: counted across clients', ['1/3', '2/3', '3/3'].every((k) => lines.includes('dex setup refused ' + k + ' (old bond)')))
  check('relaunches: paused with the new status', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && t.events.status.some((x) => x.indexOf('Sensor dropped the watch Bluetooth bond') === 0))
  // Connect: one more try, refused again → paused at once.
  clearDexcomPauses()
  t = await setup('1234', { code: '1234' })
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  t.client.connect()
  t.ble.current().buildFalse = 99
  t.ble.current().orphans = []
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2)
  t.ble.dropLink()
  await until(() => !t.client.isBusy())
  check('relaunches: Connect try refused, paused again at once', mock.state.bondStale === 'aa:bb:cc:dd:ee:ff' && !t.ble.scanning && t.client.retryDueAt() === 0)
  t.client.stop()
  mock.bondedMacs = []
}

// A restored key on a bond the sensor already dropped: still counted.
mock.phase = -1
mock.state = { code: '1234', serial: '', slot: 3 }
{
  const store = { json: JSON.stringify({ mac: 'aa:bb:cc:dd:ee:ff', code: '1234', serial: '', slot: 3, keyHex: '22'.repeat(16), pairGen: 2, at: 1 }), puts: [] }
  t = await setup('1234', { code: '1234' }, null, phoneHooks(store))
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  const from = traceLines.length
  t.client.connect()
  t.ble.current().buildFalse = 99
  t.ble.current().orphans = []
  await until(() => t.ble.scanning)
  t.ble.advertise(ADVERT)
  await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2)
  t.ble.dropLink()
  await until(() => !t.client.isBusy())
  const lines = traceLines.slice(from)
  check('restored key, dropped bond: counted', lines.includes('dex key restored from phone for aa:bb:cc:dd:ee:ff') && lines.includes('dex setup refused 1/3 (old bond)'))
  t.client.stop()
  mock.bondedMacs = []
}

// 22 Dec (Bip Max): with a stored key Zepp OS refused every setup (build
// false, nothing to free) for 6 hours, silently; a watch restart cleared it.
// Counted across clients now: the 1st says what happened, the 2nd asks for a
// restart (onBleStuck once); retries go on; a prepared setup resets it.
mock.phase = -1
{
  const key = new Uint8Array(16).fill(21)
  mock.state = { code: '1234', serial: '', slot: 3, keyHex: hexs(key), owned: true, pairGen: 2, mac: 'aa:bb:cc:dd:ee:ff' }
  mock.bondedMacs = ['aa:bb:cc:dd:ee:ff']
  let stuck = 0
  const from = traceLines.length
  const statuses = []
  for (let i = 0; i < 2; i++) {
    t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2 }, null, { onBleStuck: () => stuck++ })
    t.client.connect()
    t.ble.current().buildFalse = 99
    t.ble.current().orphans = []
    await until(() => t.ble.scanning)
    t.ble.advertise(ADVERT)
    await until(() => t.ble.calls.filter((c) => c === 'build false').length >= 2)
    t.ble.dropLink()
    await until(() => !t.client.isBusy())
    statuses.push(t.events.status.slice())
    if (i === 0) check('key refused 1: no restart hint yet', stuck === 0 && statuses[0].some((x) => x.indexOf('Sensor found · watch Bluetooth refused the link') >= 0))
    check('key refused: retry planned, no pause', t.client.retryDueAt() > 0 && !mock.state.bondStale)
    t.client.stop()
  }
  const lines = traceLines.slice(from)
  check('key refused: counted across clients', lines.includes('dex setup refused with key 1') && lines.includes('dex setup refused with key 2'))
  check('key refused 2: restart hint and onBleStuck once', stuck === 1 && statuses[1].some((x) => x.indexOf('Restart the watch') >= 0))
  // After the restart the setup prepares again: the count is reset.
  t = await setup('1234', { code: '1234', key, bonded: false, bondByte: 2, egv: makeEgv({ txTime: 3000, seq: 10, age: 290, glucose: 120 }) })
  const from2 = traceLines.length
  t.client.connect()
  await advertiseAndSettle(t)
  const tail = traceLines.slice(from2)
  check('prepared setup resets the count', !mock.state.keyRefusedN && t.events.glucose.length === 1)
  check('glucose trace has the age', tail.includes('dex glucose 120 seq 10 age 290s'))
  check('old reading flagged', tail.includes('dex egv old 290s: advert before the new reading'))
  t.client.stop()
  mock.bondedMacs = []
}

console.log(n, 'client checks')
process.exit(0)
