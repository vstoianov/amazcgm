/**
 * Probe for Dexcom ONE+ on Zepp OS. Open it from the menu (Dexcom check).
 *
 * 1. Times plain number maths and one P-256 multiplication. The
 *    multiplication pauses every 25 ms so the page stays responsive.
 * 2. Scans for a DX02 / DXCM advert and connects.
 * 3. Turns on 3538 notifications and 3535 indications (0200), writes 0A 00
 *    (start of J-PAKE round 1), and counts what comes back on each.
 * 4. If 3535 stayed silent, retries with 3535 notifications (0100).
 * 5. Calls mstPair and logs the result, then disconnects.
 *
 * Step 3 asks the sensor for its first J-PAKE packet only. The watch sends
 * nothing back, so the sensor drops the half-done exchange when the link
 * closes. The trace is what "Send log" copies.
 */

import { createWidget, widget, align, prop } from '@zos/ui'
import { BLEMaster } from '../lib/ble-master'
import { trace } from '../shared/trace'
import { deviceName, ensureBlePermission, formatMac, toBytes, uuidTail } from '../shared/ble-util'
import { getPause, setPause, timeScalarMul } from '../shared/dexcom/p256'
import { bytesToHex, pakeCommand } from '../shared/dexcom/frames'

const SERVICE = 'f8083532-849e-531c-c594-30f1f86a4ea5'
const AUTH = 'f8083535-849e-531c-c594-30f1f86a4ea5'
const PAYLOAD = 'f8083538-849e-531c-c594-30f1f86a4ea5'
const SCAN_MS = 6 * 60 * 1000
const LISTEN_MS = 5000

let ble = null
let scanTimer = null
let destroyed = false

/**
 * 20,000 multiply-adds on doubles (what bn.js does) and on 32-bit integers.
 * If doubles are much slower, the watch does them in software.
 */
function numberBench() {
  let t = Date.now()
  let a = 0
  for (let i = 0; i < 20000; i++) a = (a + 12345678 * (i & 0xffffff)) % 16777216
  const dbl = Date.now() - t
  t = Date.now()
  let b = 0
  for (let i = 0; i < 20000; i++) b = (b + Math.imul(i, 4093)) | 0
  return { dbl: dbl, int: Date.now() - t, sink: a + b }
}

async function timedMultiply() {
  const hook = () =>
    new Promise((resolve, reject) => {
      setTimeout(() => (destroyed ? reject(new Error('page closed')) : resolve()), 10)
    })
  setPause(hook, 25)
  try {
    return await timeScalarMul()
  } finally {
    if (getPause() === hook) setPause(null)
  }
}

function charId(uuid) {
  const text = String(uuid || '').replace(/-/g, '').toLowerCase()
  const at = text.indexOf('f808')
  return at >= 0 ? text.substr(at + 4, 4) : uuidTail(uuid).toLowerCase()
}

function looksDexcom(device) {
  const name = deviceName(device).toUpperCase()
  if (name.indexOf('DX02') === 0 || name.indexOf('DXCM') === 0) return true
  if (name) return false
  if (uuidTail(device && device.uuid) === 'FEBC') return true
  const list = device && device.service_uuid_array
  if (list) {
    for (let i = 0; i < list.length; i++) {
      if (uuidTail(list[i]) === 'FEBC') return true
    }
  }
  return false
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function cleanup() {
  if (scanTimer) {
    clearTimeout(scanTimer)
    scanTimer = null
  }
  if (!ble) return
  try {
    ble.stopScan()
  } catch (e) {}
  try {
    if (ble.destroyProfile) ble.destroyProfile()
  } catch (e) {}
  try {
    ble.disconnect()
  } catch (e) {}
}

Page({
  build() {
    const label = createWidget(widget.TEXT, {
      x: 16,
      y: 48,
      w: 400,
      h: 420,
      color: 0xffffff,
      text_size: 22,
      align_h: align.LEFT,
      text: 'Dexcom check\nstarting'
    })
    const lines = []
    const say = (line) => {
      try {
        trace('spike ' + line.replace(/\n/g, ' | '))
      } catch (e) {}
      lines.push(line)
      while (lines.length > 6) lines.shift()
      try {
        label.setProperty(prop.TEXT, lines.join('\n'))
      } catch (e) {}
    }
    destroyed = false
    const bench = numberBench()
    say('20k mul-add: double ' + bench.dbl + ' ms, int ' + bench.int + ' ms')
    say('timing P-256 mul…')
    this.start(say).catch((e) => {
      say('stopped: ' + ((e && e.message) || e))
      cleanup()
    })
  },

  async start(say) {
    const timed = await timedMultiply()
    say('P-256 mul ' + timed.ms + ' ms ' + (timed.ok ? 'ok' : 'BAD'))
    if (destroyed) return
    say('scanning (up to 6 min)…')
    ble = new BLEMaster()
    await this.run(say)
  },

  async run(say) {
    await ensureBlePermission()
    const device = await new Promise((resolve, reject) => {
      let found = false
      ble.startScan(
        (d) => {
          if (found || !looksDexcom(d)) return
          found = true
          try {
            ble.stopScan()
          } catch (e) {}
          clearTimeout(scanTimer)
          scanTimer = null
          resolve(d)
        },
        { allow_duplicates: true, throttle_interval: 1000 }
      )
      scanTimer = setTimeout(() => {
        scanTimer = null
        if (found) return
        found = true
        reject(new Error('no Dexcom advert'))
      }, SCAN_MS)
    })
    const mac = formatMac(device && device.dev_addr)
    say('found ' + (deviceName(device) || mac))
    await new Promise((resolve, reject) => {
      let done = false
      ble.connect(mac, (result) => {
        if (done) return
        if (result && result.connected) {
          done = true
          resolve()
        } else if (!(result && result.status === 'disconnected')) {
          done = true
          reject(new Error('connect ' + ((result && result.status) || 'failed')))
        }
      })
      setTimeout(() => {
        if (done) return
        done = true
        reject(new Error('connect timeout'))
      }, 20000)
    })
    say('connected')

    const got = { '3535': [], '3538': 0 }
    const onNote = (uuid, data, len) => {
      const id = charId(uuid)
      const bytes = toBytes(data, len)
      if (id === '3538') got['3538'] += bytes.length
      else if (id === '3535') got['3535'].push(bytesToHex(bytes))
    }
    if (ble.attachNotify) ble.attachNotify(onNote)
    const profile = ble.generateProfileObject({ [SERVICE]: { [AUTH]: ['2902'], [PAYLOAD]: ['2902'] } })
    if (!profile || profile.success === false) throw new Error('profile ' + ((profile && profile.error) || 'failed'))
    await new Promise((resolve, reject) => {
      let done = false
      ble.startListener(profile, (r) => {
        if (done) return
        if (r.success) {
          done = true
          resolve()
        } else if (r.code === 'ONPREPARE_FALSE' || r.code === 'BUILD_THREW') {
          done = true
          reject(new Error('prepare ' + r.code))
        }
      })
      setTimeout(() => {
        if (done) return
        done = true
        reject(new Error('GATT timeout'))
      }, 20000)
    })
    try {
      ble.on.charaNotification(onNote)
    } catch (e) {}
    try {
      ble.on.charaWriteComplete((uuid, st) => {
        if (st != 0 && st != null) say('write ' + charId(uuid) + ' status ' + st)
      })
    } catch (e) {}

    const probe = async (cccd) => {
      got['3535'] = []
      got['3538'] = 0
      ble.write.descriptor(AUTH, '2902', cccd)
      await wait(400)
      ble.write.characteristic(AUTH, bytesToHex(pakeCommand(0)), false)
      await wait(LISTEN_MS)
      say('3535 ' + cccd + ': 3538 ' + got['3538'] + ' B, 3535 ' + (got['3535'].join(' ') || 'none'))
      return got['3535'].length > 0
    }

    ble.write.enableCharaNotifications(PAYLOAD, true)
    await wait(400)
    const indicated = await probe('0200')
    if (!indicated) await probe('0100')

    let paired = false
    try {
      paired = !!(ble.pair && ble.pair())
    } catch (e) {
      say('mstPair threw')
    }
    say('mstPair ' + paired)
    await wait(1500)
    cleanup()
    say('done · see Send log')
  },

  onDestroy() {
    destroyed = true
    cleanup()
    ble = null
  }
})
