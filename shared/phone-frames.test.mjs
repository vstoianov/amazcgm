/**
 * Phone hand-off: advert-carousel parsing (wire v2) and pullScanOverBle reading
 * it while scanning, with the BLE library and trace mocked. The golden vector
 * is shared with AmazCGM for Android (BleFramingTest.kt).
 */

import { register } from 'node:module'

const HOOKS = `
const MOCKS = {
  '../lib/ble-master': 'export const BLEMaster = globalThis.__PhoneBle',
  './trace': 'export function trace(t) { globalThis.__trace.push(t) }'
}
export async function resolve(spec, ctx, next) {
  if (ctx.parentURL && ctx.parentURL.endsWith('/shared/phone-link.js') && MOCKS[spec]) {
    return { url: 'data:text/javascript,' + encodeURIComponent(MOCKS[spec]), shortCircuit: true }
  }
  if ((spec.startsWith('./') || spec.startsWith('../')) && !/\\.[mc]?js$/.test(spec)) {
    return next(spec + '.js', ctx)
  }
  return next(spec, ctx)
}
`
register('data:text/javascript,' + encodeURIComponent(HOOKS), import.meta.url)

globalThis.__trace = []
const scans = []
globalThis.__PhoneBle = class {
  constructor() {
    this.connects = []
    this.scanCb = null
    scans.push(this)
  }
  startScan(cb) {
    this.scanCb = cb
    this.starts = (this.starts || 0) + 1
    // Watch firmware that reports an address once per scan session: hand over
    // the phone's frame of the moment, once, shortly after each start.
    const air = globalThis.__onceAir
    if (air) {
      setTimeout(() => {
        if (this.scanCb === cb) cb(air())
      }, 40)
    }
    return true
  }
  stopScan() {
    this.scanCb = null
  }
  connect(mac, cb) {
    this.connects.push(mac)
    this.linkCb = cb
    return true
  }
  // --- GATT, for the setup checks below ---
  generateProfileObject() {
    return { profile: 'AMZCGM', id: 1, pair: false }
  }
  startListener(profile, cb) {
    this.builds = (this.builds || 0) + 1
    this.prepCb = cb
    cb({ success: false, code: this.buildFalse ? 'BUILD_FALSE' : 'BUILD_OK' })
  }
  trackInstance() {
    this.tracked = true
  }
  destroyTracked() {
    const had = !!this.tracked
    this.tracked = false
    if (had) this.freed = (this.freed || 0) + 1
    return had
  }
}

const { parseCarouselFrame, createFrameAssembler, isPhoneAdvert } = await import('./phone-frames.js')
const { pullScanOverBle } = await import('./phone-link.js')
const { crc32, utf8Bytes } = await import('./crypto.js')

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

const DEXCOM_JSON = '{"schema":"1","sensorType":"769","code":"1234","serial":"8AB12CD3","mode":"coexistence"}'
const GOLDEN = [
  '415a02ac93baab00057b22736368656d61223a2231222c2273656e',
  '415a02ac93baab0105736f7254797065223a22373639222c22636f',
  '415a02ac93baab02056465223a2231323334222c2273657269616c',
  '415a02ac93baab0305223a223841423132434433222c226d6f6465',
  '415a02ac93baab0405223a22636f6578697374656e6365227d'
]
const GOLDEN_CRC = 0xabba93ac

/** Carousel frames as the phone builds them (ScanFrames.carouselFrames). */
function carousel(json) {
  const bytes = utf8Bytes(json)
  const crc = crc32(bytes)
  const total = Math.max(1, Math.ceil(bytes.length / 18))
  const hdr = '415a02' + [0, 8, 16, 24].map((s) => ((crc >>> s) & 0xff).toString(16).padStart(2, '0')).join('')
  const out = []
  for (let i = 0; i < total; i++) {
    let hex = hdr + i.toString(16).padStart(2, '0') + total.toString(16).padStart(2, '0')
    for (const b of bytes.slice(i * 18, i * 18 + 18)) hex += b.toString(16).padStart(2, '0')
    out.push(hex)
  }
  return out
}

// --- parser ---
check('crc of golden json', crc32(utf8Bytes(DEXCOM_JSON)) === GOLDEN_CRC)
check('js frames equal the Kotlin golden vector', carousel(DEXCOM_JSON).join() === GOLDEN.join())
{
  const p = parseCarouselFrame(GOLDEN[0])
  check('parse crc', p && p.crc === GOLDEN_CRC)
  check('parse seq/total', p.frame[0] === 0 && p.frame[1] === 5 && p.frame.length === 20)
  const withCompany = parseCarouselFrame('ffff' + GOLDEN[1])
  check('parse after company id', withCompany && withCompany.frame[0] === 1)
  check('parse upper case', parseCarouselFrame(GOLDEN[2].toUpperCase()).frame[0] === 2)
  check('v1 advert is no carousel', parseCarouselFrame('414d5a43474d01ac93baab') === null)
  check('empty is no carousel', parseCarouselFrame('') === null && parseCarouselFrame(null) === null)
  check('bad seq rejected', parseCarouselFrame('415a02ac93baab0505aa') === null)
  check('magic deep inside rejected', parseCarouselFrame('0011223344556677' + GOLDEN[0]) === null)
}
{
  const asm = createFrameAssembler()
  const frames = GOLDEN.map((h) => parseCarouselFrame(h).frame)
  let out = null
  for (const f of [frames[4], frames[2], frames[2], frames[0], frames[3], frames[1]]) out = asm.add(f) || out
  check('reassembles out of order', out && new TextDecoder().decode(out) === DEXCOM_JSON)
}

// --- pullScanOverBle over the carousel ---
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Feed an advert unless the sync already finished (finish() stops the scan). */
function feed(ble, device) {
  if (ble.scanCb) ble.scanCb(device)
}
function advert(hex, extra) {
  return Object.assign(
    { dev_addr: '62:17:d2:80:eb:50', dev_name: 'AMZCGM', rssi: -70, service_uuid_array: ['AC10'], vendor_data: hex },
    extra || {}
  )
}
async function run(opts, feed) {
  const promise = pullScanOverBle(opts || {})
  const ble = scans[scans.length - 1]
  await feed(ble)
  return { result: await promise, ble }
}

{
  const { result, ble } = await run({}, async (ble) => {
    // Primary advert alone first (no vendor data), then frames out of order with repeats.
    ble.scanCb(advert('', { vendor_data: undefined }))
    for (const i of [3, 1, 1, 4, 0, 3, 2]) ble.scanCb(advert(GOLDEN[i]))
  })
  check('carousel delivers the json', result.json === DEXCOM_JSON && result.crc === GOLDEN_CRC)
  check('carousel never connects', ble.connects.length === 0)
  check('carousel traced', globalThis.__trace.some((l) => l.indexOf('carousel crc ok 5') >= 0))
}
{
  const { result, ble } = await run({ storedCrc: GOLDEN_CRC }, async (ble) => {
    ble.scanCb(advert(GOLDEN[2]))
  })
  check('carousel up to date', result.upToDate === true && ble.connects.length === 0)
}
{
  const other = carousel('{"schema":"1","sensorType":"769","code":"9876","mode":"primary"}')
  const { result } = await run({}, async (ble) => {
    // Phone switches scans mid-stream: the old frames must not leak in.
    ble.scanCb(advert(GOLDEN[0]))
    ble.scanCb(advert(GOLDEN[1]))
    for (const h of other) ble.scanCb(advert(h))
  })
  check('new scan restarts the carousel', result.json && result.json.indexOf('9876') > 0)
}
{
  // The phone briefly airs the stored scan and a new one (two advertising
  // sets): the new one must win, not "up to date".
  const libre = carousel(
    '{"serial":"3MH000TEST0","uid":"73382A0D78007AE0","patchInfo":"7F0E31017C0C",' +
      '"bleAddress":"C0:49:BD:56:FF:F9","unlockCode":"42","nextUnlockCount":"1"}'
  )
  const { result, ble } = await run({ storedCrc: GOLDEN_CRC }, async (ble) => {
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < libre.length; i++) {
        feed(ble, advert(GOLDEN[i % GOLDEN.length], { dev_addr: '11:11:11:11:11:11' }))
        feed(ble, advert(libre[i], { dev_addr: '22:22:22:22:22:22' }))
      }
    }
  })
  check('newer scan beats stored one', result.json && result.json.indexOf('3MH000TEST0') > 0)
  check('newer scan never connects', ble.connects.length === 0)
  check('newer traced', globalThis.__trace.some((l) => l.indexOf('over stored') >= 0))
  // The sensor client must not take this advert for the Libre (its MAC is in the text).
  const frameWithMac = libre.find((h) => Buffer.from(h, 'hex').toString('latin1').indexOf('C0:49') >= 0)
  check('frame carries the sensor mac', !!frameWithMac)
  check('carousel advert is a phone advert', isPhoneAdvert({ vendor_data: frameWithMac }))
  check('named phone advert is a phone advert', isPhoneAdvert({ dev_name: 'AMZCGM' }))
  check('Libre advert is not a phone advert', !isPhoneAdvert({ dev_name: 'ABBOTT3MH000TEST0', uuid: 'FDE3' }))
}
{
  // Two different new scans interleaved: one valid JSON comes out.
  const a = carousel('{"schema":"1","sensorType":"769","code":"1111","mode":"primary"}')
  const b = carousel('{"schema":"1","sensorType":"769","code":"2222","mode":"primary"}')
  const { result } = await run({}, async (ble) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i]) feed(ble, advert(a[i]))
      if (b[i]) feed(ble, advert(b[i]))
    }
  })
  check('two new scans give one valid json', !!result.json && JSON.parse(result.json).code.length === 4)
}
{
  // Once-per-session firmware, rotating phone (250 ms): scan pulses collect all 5 frames.
  const t0 = Date.now()
  globalThis.__onceAir = () => advert(GOLDEN[Math.floor((Date.now() - t0) / 250) % GOLDEN.length])
  const { result, ble } = await run({}, async () => {})
  globalThis.__onceAir = null
  check('pulses complete a once-per-session carousel', result.json === DEXCOM_JSON)
  check('pulses need no connect', ble.connects.length === 0 && ble.starts > 1)
  check('seq traced', globalThis.__trace.some((l) => l.indexOf('carousel seq') >= 0))
}
{
  // Once-per-session firmware and a phone stuck on one frame: GATT after the stall.
  const libre16 = carousel('x'.repeat(16 * 18))
  globalThis.__onceAir = () => advert(libre16[0], { dev_addr: '62:17:d2:80:eb:50' })
  pullScanOverBle({})
  const ble = scans[scans.length - 1]
  await sleep(2500)
  check('no gatt before the stall', ble.connects.length === 0)
  await sleep(1500)
  globalThis.__onceAir = null
  check('stalled carousel falls back to GATT', ble.connects[0] === '62:17:d2:80:eb:50')
  check('gatt hand-over traced', globalThis.__trace.some((l) => l.indexOf('→ gatt') >= 0))
}
{
  // v1 phone app: name and AC10, no carousel. Connects only after the wait.
  // The mock link never answers, so the result is not awaited (exit below).
  pullScanOverBle({})
  const ble = scans[scans.length - 1]
  ble.scanCb(advert('414d5a43474d01ac93baab'))
  await sleep(1000)
  check('no early connect without carousel', ble.connects.length === 0)
  await sleep(3500)
  check('falls back to GATT connect', ble.connects.length === 1)
}

{
  // The setup on a stalled carousel (23 Dec, Active 3 Premium): four at once.
  const stalled = async (buildFalse) => {
    pullScanOverBle({})
    const ble = scans[scans.length - 1]
    ble.buildFalse = buildFalse
    ble.scanCb(advert(GOLDEN[0]))
    for (let i = 0; i < 100 && !ble.linkCb; i++) await sleep(100)
    ble.linkCb({ connected: true, status: 'connected' })
    return ble
  }
  await Promise.all([
    (async () => {
      const ble = await stalled(false)
      await sleep(100)
      ble.linkCb({ connected: false, status: 'disconnected' })
      check('phone early drop: scanning again at once', !!ble.scanCb)
      await sleep(500)
      check('phone early drop: nothing built', !ble.builds)
    })(),
    (async () => {
      const ble = await stalled(true)
      await sleep(1300)
      check('phone build false: waits for a late prepare', ble.builds === 1 && !ble.scanCb)
      await sleep(900)
      check('phone build false: adverts again after 1.5 s', !!ble.scanCb)
      ble.prepCb({ success: true })
      check('phone build false: a prepare after that is ignored', !!ble.scanCb && !globalThis.__trace.includes('phone prepare ok'))
    })(),
    (async () => {
      const ble = await stalled(false)
      await sleep(500)
      check('phone build ok: instance tracked', ble.builds === 1 && ble.tracked)
      await sleep(12000)
      check('phone no prepare: instance freed', ble.freed === 1 && !!ble.scanCb)
    })()
  ])
  const ble = await stalled(true)
  await sleep(1000)
  ble.prepCb({ success: true })
  await sleep(1500)
  check('phone build false, late prepare: the transfer goes on', globalThis.__trace.includes('phone prepare ok') && !ble.scanCb)
}

console.log(n + ' checks passed')
process.exit(0)
