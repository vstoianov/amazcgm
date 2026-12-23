/**
 * Pull the activation scan straight from AmazCGM for Android on an Android phone over
 * Bluetooth LE. No Zepp app, iPhone or Wi-Fi in the path.
 *
 * Preferred path (phone app 1.12+): the phone cycles the JSON through its scan
 * response as advert-carousel frames, and the watch reads them while scanning,
 * with no connection. Some watches (Active 3 Premium) connect to their own Zepp
 * phone but never finish GATT discovery (build false: a leftover that blocks
 * every setup until a restart), so the connect path below stays only for phone
 * apps that send no carousel, and for a carousel that stalls.
 *
 * Only run this while the sensor client is parked: ble-master keeps its
 * callbacks in statics and the watch has one GATT client at a time.
 * Never calls quit()/abortConnect(): mstOffAllCb latches the next
 * mstConnect, and the sensor client must be able to reconnect afterwards.
 */
import { BLEMaster } from '../lib/ble-master'
import { crc32, utf8Text } from './crypto'
import {
  PHONE_SERVICE,
  PHONE_CONTROL,
  PHONE_DATA,
  matchPhoneAdvert,
  describeAdvert,
  advertName,
  uuidTail,
  frameBytes,
  createFrameAssembler,
  parseCarouselFrame
} from './phone-frames'
import { trace } from './trace'

/** Scan phases: unfiltered, then native name filter, then native service filter. */
const SCAN_PHASES = [
  { filter: null, ms: 6000 },
  { filter: { device_name: 'AMZCGM', fuzzy_mode: '1' }, ms: 6000 },
  { filter: { service_uuid: 'AC10' }, ms: 6000 }
]
const SCAN_MS = SCAN_PHASES.reduce((a, p) => a + p.ms, 0)
// Carousel, then a GATT try (up to PREPARE_MS), then more carousel if GATT never prepares.
const TOTAL_MS = SCAN_MS + 42000
const GET_RETRY_MS = 3000
const MAX_GET = 4
const CCCD_FALLBACK_MS = 800
const ACK_SETTLE_MS = 400
/** Phone seen but no carousel frame yet: wait this long before the GATT fallback. */
const CAROUSEL_WAIT_MS = 4000
/** Carousel started but no new frame for this long (GATT already tried): give up. */
const CAROUSEL_STALL_MS = 10000
/**
 * Some watches report an address once per scan session, so only the first
 * carousel frame ever arrives. No new frame for PULSE_MS: restart the scan to be
 * handed the phone's current frame again. No new frame for GATT_AFTER_MS: try the
 * GATT transfer, which works on those watches (not on Active 3 Premium).
 */
const PULSE_MS = 700
const MAX_PULSES = 80
const CAROUSEL_GATT_AFTER_MS = 3000
const CAROUSEL_TICK_MS = 250
/**
 * Build only on a link that holds: 23 Dec (Active 3 Premium) the phone link was
 * gone after 102 and 205 ms. A profile built on such a link can stay in Zepp OS
 * and block every later setup, the sensor's too, until a watch restart.
 */
const LINK_SETTLE_MS = 300
/** build false: a prepare can still come within about 1 s; after this, adverts again. */
const BUILD_FALSE_WAIT_MS = 1500
/** Linked but mstOnPrepare never fired: give up instead of waiting for TOTAL_MS. */
const PREPARE_MS = 12000
/** Stored scan seen: wait this long for a different (newer) scan before "up to date". */
const UP_TO_DATE_SETTLE_MS = 2000

function ble128(id) {
  return '0000' + String(id).toLowerCase() + '-0000-1000-8000-00805f9b34fb'
}

function ascii(text) {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0x7f
  return out
}

function log(text) {
  try {
    trace('phone ' + text)
  } catch (e) {}
}

/**
 * Resolves (never rejects) with one of:
 *   { json, crc }            new scan received and verified
 *   { upToDate: true, crc }  phone advertises the scan the watch already has
 *   { error, detail }        'ble-off' | 'not-found' | 'connect' | 'transfer' | 'crc'
 * Every result also carries `stats`: what the scan saw, for the sync subtitle
 * when no log can leave the watch.
 */
export function pullScanOverBle(options) {
  const opts = options || {}
  const storedCrc = opts.storedCrc == null ? null : opts.storedCrc >>> 0
  const status = (text) => {
    try {
      if (opts.onStatus) opts.onStatus(text)
    } catch (e) {}
  }

  return new Promise((resolve) => {
    let ble = null
    let done = false
    let linked = false
    let ready = false
    let advCrc = null
    let gets = 0
    let wroteGet = false
    let received = false
    let ids = { ctrl: PHONE_CONTROL, data: PHONE_DATA }
    // Advert carousel: frames of one JSON (by CRC), reassembled while scanning.
    // One assembler per CRC: a phone can briefly air an old and a new scan at
    // once, and interleaved frames must not reset each other.
    const carAsms = {}
    let carAsm = null // the assembler with most frames; truthy once a carousel is seen
    let carScans = 0
    let carMac = null // address the winning carousel came from, for the GATT fallback
    let carRaw = 0 // carousel callbacks of a new scan, repeats included
    let lastProgressAt = 0
    let pulses = 0
    let gattTried = false
    let gattGen = 0
    let ticking = false
    let newerSeen = false
    let upToDateArmed = false
    let linkedAt = 0
    const timers = []
    const assembler = createFrameAssembler()
    // sample: rows for the watch's "Nearby devices" screen (the log cannot leave the watch).
    const stats = { adverts: 0, withService: 0, withVendor: 0, sample: [], phase: 0 }

    const after = (ms, fn) => {
      const t = setTimeout(() => {
        if (!done) fn()
      }, ms)
      timers.push(t)
      return t
    }

    /** A profile that never prepared: free it while the link may still be up. */
    const freeProfile = () => {
      if (!ready) {
        try {
          if (ble.destroyTracked && ble.destroyTracked()) log('instance freed')
        } catch (e) {}
      }
      try {
        if (ble.destroyProfile) ble.destroyProfile()
      } catch (e) {}
    }

    const cleanup = () => {
      timers.forEach((t) => clearTimeout(t))
      if (!ble) return
      try {
        ble.stopScan()
      } catch (e) {}
      if (!linked) return
      freeProfile()
      try {
        if (ble.disconnect) ble.disconnect()
      } catch (e) {}
    }

    const finish = (result) => {
      if (done) return
      done = true
      if (carRaw) log('carousel raw n=' + carRaw + ' pulses=' + pulses + (gattTried ? ' gatt' : ''))
      log(
        result.json
          ? 'ok ' + result.json.length + 'b'
          : result.upToDate
            ? 'up-to-date'
            : 'fail ' + result.error + (result.detail ? ' ' + result.detail : '')
      )
      cleanup()
      result.stats = stats
      resolve(result)
    }

    const write = (text) => {
      try {
        if (ble.write.characteristicNow) return ble.write.characteristicNow(ids.ctrl, ascii(text), false)
        return ble.write.characteristic(ids.ctrl, ascii(text), false)
      } catch (e) {
        return 'throw'
      }
    }

    const onFrame = (uuid, data, length) => {
      if (done || received) return
      const frame = frameBytes(data, length)
      const out = assembler.add(frame)
      if (!out) {
        const n = assembler.received()
        if (n === 1 || n % 4 === 0) status('Receiving ' + n + '/' + assembler.expected())
        return
      }
      const crc = crc32(out)
      if (advCrc != null && crc !== advCrc) {
        finish({ error: 'crc', detail: crc.toString(16) + '!=' + advCrc.toString(16) })
        return
      }
      received = true
      const json = utf8Text(out)
      write('ACK')
      log('frames ' + assembler.expected() + ' crc ok')
      // Let the ACK leave before the link is dropped.
      after(ACK_SETTLE_MS, () => finish({ json, crc }))
    }

    const sendGet = () => {
      if (done || gets >= MAX_GET) return
      gets++
      wroteGet = true
      const r = write('GET')
      log('GET #' + gets + ' ' + r)
      status('Receiving from phone…')
      after(GET_RETRY_MS, () => {
        if (gets >= MAX_GET) {
          finish({
            error: 'transfer',
            detail: assembler.received() + '/' + Math.max(0, assembler.expected()) + ' frames'
          })
          return
        }
        sendGet()
      })
    }

    const onPrepared = () => {
      if (ready) return
      ready = true
      log('prepare ok')
      try {
        ble.on.charaNotification(onFrame)
      } catch (e) {}
      let cccd = '?'
      try {
        cccd = ble.write.notifyNow ? ble.write.notifyNow(ids.data, true) : '?'
      } catch (e) {
        cccd = 'throw'
      }
      log('cccd ' + cccd)
      // GET goes out on CCCD-complete, or after a short wait if Zepp never reports it.
      after(CCCD_FALLBACK_MS, () => {
        if (!wroteGet) sendGet()
      })
    }

    const buildProfile = () => {
      try {
        if (ble.destroyProfile) ble.destroyProfile()
      } catch (e) {}
      if (ble.attachNotify) ble.attachNotify(onFrame)
      if (ble.attachDescComplete) {
        ble.attachDescComplete((chara, desc, st) => {
          log('desc ' + st)
          if (ready && !wroteGet) sendGet()
        })
      }
      const short = ble.generateProfileObject({
        [PHONE_SERVICE]: { [PHONE_CONTROL]: [], [PHONE_DATA]: ['2902'] }
      })
      let profile = short
      if (!short || short.success === false) {
        profile = ble.generateProfileObject({
          [ble128(PHONE_SERVICE)]: { [ble128(PHONE_CONTROL)]: [], [ble128(PHONE_DATA)]: ['2902'] }
        })
        ids = { ctrl: ble128(PHONE_CONTROL), data: ble128(PHONE_DATA) }
      }
      if (!profile || profile.success === false) {
        finish({ error: 'connect', detail: 'profile ' + ((profile && profile.error) || '') })
        return
      }
      if (profile.pair !== undefined) profile.pair = false
      status('Connecting to phone…')
      const gen = gattGen
      after(PREPARE_MS, () => {
        if (ready || gen !== gattGen) return
        if (carAsm) backToCarousel('no prepare')
        else finish({ error: 'transfer', detail: 'no prepare' })
      })
      let prepareSeen = false
      ble.startListener(profile, (response) => {
        if (done || gen !== gattGen) return
        if (response && response.success) {
          onPrepared()
          return
        }
        const code = (response && response.code) || ''
        // mstBuildProfile often reports false and prepare still succeeds.
        if (code === 'PREPARE_SEEN' || code === 'BUILD_FALSE' || code === 'BUILD_OK') {
          log('build ' + code + (code === 'PREPARE_SEEN' ? ' ' + (response.message || '') : ''))
          if (code === 'PREPARE_SEEN') prepareSeen = true
          if (code === 'BUILD_OK' && ble.trackInstance) ble.trackInstance(profile.profile, profile.id)
          if (code === 'BUILD_FALSE') {
            after(BUILD_FALSE_WAIT_MS, () => {
              if (!ready && !prepareSeen && gen === gattGen && carAsm) backToCarousel('build false')
            })
          }
          return
        }
        if (code || (response && response.message)) {
          log('prepare ' + code + ' ' + ((response && response.status) != null ? 'st ' + response.status + ' ' : '') +
            ((response && response.message) || ''))
        }
        if (code === 'ONPREPARE_FALSE' || code === 'BUILD_THREW') {
          finish({ error: 'connect', detail: code })
        }
      })
    }

    const connect = (mac) => {
      log('connect ' + mac)
      status('Connecting to phone…')
      const gen = gattGen
      let settled = false
      let started
      try {
        // Keep the scan running until the ACL is up (see sensor-client connectMac).
        started = ble.connect(mac, (result) => {
          if (done || gen !== gattGen) return
          log(
            'link ' + ((result && (result.connected ? 'connected' : result.status)) || '?') +
              (linkedAt ? ' +' + (Date.now() - linkedAt) + 'ms' : '')
          )
          if (result && result.connected) {
            if (linked) return
            linked = true
            linkedAt = Date.now()
            try {
              ble.stopScan()
            } catch (e) {}
            after(LINK_SETTLE_MS, () => {
              if (gen !== gattGen || !linked) return
              settled = true
              buildProfile()
            })
            return
          }
          // Before the setup a drop is real: nothing was built, nothing to free.
          if (linked && !settled && !(result && result.status === 'in progress')) {
            linked = false
            if (carAsm) backToCarousel('early drop')
            else finish({ error: 'connect', detail: 'early drop' })
            return
          }
          // Zepp re-fires the connect callback as "disconnected" during prepare.
          if (linked || (result && result.status === 'in progress')) return
          if (carAsm) backToCarousel('connect ' + ((result && result.status) || 'failed'))
          else finish({ error: 'connect', detail: (result && result.status) || 'failed' })
        })
      } catch (e) {
        finish({ error: 'connect', detail: (e && e.message) || 'throw' })
        return
      }
      if (started === false && !linked) finish({ error: 'connect', detail: 'not started' })
    }

    try {
      ble = new BLEMaster()
    } catch (e) {
      finish({ error: 'ble-off', detail: (e && e.message) || '' })
      return
    }

    after(TOTAL_MS, () => {
      finish(
        linked
          ? {
              error: 'transfer',
              detail: ready ? assembler.received() + ' frames' : 'no prepare'
            }
          : carAsm
            ? { error: 'transfer', detail: 'carousel ' + carAsm.received() + '/' + carAsm.expected() }
            : { error: 'not-found' }
      )
    })
    after(SCAN_MS, () => {
      if (!linked && advCrc == null && !carAsm) finish({ error: 'not-found' })
    })

    /**
     * One advert-carousel frame. Any scan other than the stored one wins; the
     * stored one means "up to date" only if nothing else shows up meanwhile.
     */
    const onCarousel = (car, device) => {
      const hex = car.crc.toString(16)
      if (storedCrc != null && car.crc === storedCrc) {
        if (newerSeen || upToDateArmed) return
        upToDateArmed = true
        log('carousel stored crc ' + hex + ', settle')
        after(UP_TO_DATE_SETTLE_MS, () => {
          if (newerSeen) return
          log('carousel up-to-date')
          finish({ upToDate: true, crc: car.crc })
        })
        return
      }
      const key = String(car.crc)
      let asm = carAsms[key]
      if (!asm) {
        asm = carAsms[key] = createFrameAssembler()
        carScans++
        if (upToDateArmed && !newerSeen) log('carousel newer crc ' + hex + ' over stored')
        newerSeen = true
        advCrc = car.crc
        log('carousel crc ' + hex + ' n=' + car.frame[1] + (carScans > 1 ? ' scans=' + carScans : ''))
      }
      carRaw++
      const before = asm.received()
      const out = asm.add(car.frame)
      if (asm.received() === before && !out) return
      if (!carAsm || asm.received() >= carAsm.received()) {
        carAsm = asm
        carMac = device && device.dev_addr
      }
      lastProgressAt = Date.now()
      log('carousel seq ' + car.frame[0] + (pulses ? ' p' + pulses : ''))
      startTicking()
      const n = asm.received()
      status('Receiving ' + n + '/' + asm.expected())
      if (!out) {
        if (n === 1 || n % 4 === 0) log('carousel ' + n + '/' + asm.expected())
        return
      }
      const crc = crc32(out)
      if (crc !== car.crc) {
        log('carousel crc bad ' + crc.toString(16))
        carAsms[key] = createFrameAssembler()
        return
      }
      log('carousel crc ok ' + asm.expected())
      finish({ json: utf8Text(out), crc })
    }

    /** Restart the open scan so the firmware reports the phone's current frame again. */
    const pulseScan = () => {
      pulses++
      try {
        ble.stopScan()
      } catch (e) {}
      try {
        ble.startScan(onDevice, { allow_duplicates: true, throttle_interval: 100 })
      } catch (e) {
        log('pulse threw ' + ((e && e.message) || ''))
      }
    }

    /** Carousel watchdog: pulse the scan, hand over to GATT once, give up on a long stall. */
    const tick = () => {
      if (done) return
      if (!matched) {
        const idle = Date.now() - lastProgressAt
        if (!gattTried && carMac && idle >= CAROUSEL_GATT_AFTER_MS) {
          gattTried = true
          log('carousel ' + carAsm.received() + '/' + carAsm.expected() + ' → gatt')
          matched = true
          try {
            ble.stopScan()
          } catch (e) {}
          connect(carMac)
        } else if (gattTried && idle >= CAROUSEL_STALL_MS) {
          finish({ error: 'transfer', detail: 'carousel ' + carAsm.received() + '/' + carAsm.expected() })
          return
        } else if (idle >= PULSE_MS && pulses < MAX_PULSES && Date.now() - lastPulseAt >= PULSE_MS) {
          lastPulseAt = Date.now()
          pulseScan()
        }
      }
      after(CAROUSEL_TICK_MS, tick)
    }
    let lastPulseAt = 0
    const startTicking = () => {
      if (ticking) return
      ticking = true
      after(CAROUSEL_TICK_MS, tick)
    }

    /** GATT gave nothing (Active 3 Premium): drop the link and go on collecting adverts. */
    const backToCarousel = (why) => {
      log('gatt ' + why + ', back to carousel')
      gattGen++
      freeProfile()
      try {
        if (ble.disconnect) ble.disconnect()
      } catch (e) {}
      linked = false
      ready = false
      matched = false
      lastProgressAt = Date.now()
      lastPulseAt = Date.now()
      pulseScan()
    }

    // Phone matched without carousel frames: wait briefly for them, then connect.
    let fallbackMac = null

    status('Looking for phone…')
    let matched = false
    let phaseIdx = 0
    const seen = {}
    const onDevice = (device) => {
          if (done || matched || !device) return
          // Evidence for "phone not visible": count distinct devices and what
          // Zepp reports for them. The subtitle shows this when no log can.
          const key = String(device.dev_addr || '')
          if (!seen[key]) {
            seen[key] = true
            stats.adverts++
            const sd = device.service_data_array
            const hasSvc =
              !!uuidTail(device.uuid) ||
              !!(device.service_uuid_array && device.service_uuid_array.length) ||
              !!(sd && sd.length)
            if (hasSvc) stats.withService++
            if (device.vendor_data) stats.withVendor++
            if (stats.sample.length < 12) {
              stats.sample.push({
                text: describeAdvert(device),
                name: advertName(device),
                mac: String(device.dev_addr || ''),
                svc: (device.service_uuid_array || []).map(uuidTail).join(','),
                sdUuid: (sd || []).map((x) => uuidTail(x && x.uuid)).join(','),
                rssi: device.rssi,
                phase: phaseIdx
              })
            }
            if (stats.adverts <= 12) log('adv p' + phaseIdx + ' ' + describeAdvert(device) + ' rssi ' + device.rssi)
          }
          const car = parseCarouselFrame(device.vendor_data)
          if (car) {
            onCarousel(car, device)
            return
          }
          let adv = matchPhoneAdvert(device)
          // Under a native filter the firmware did the matching; accept a device
          // that carries no identifying fields at all (nothing else can match the filter).
          if (!adv && phaseIdx > 0) {
            const sd2 = device.service_data_array
            const bare =
              !advertName(device) &&
              !(device.service_uuid_array && device.service_uuid_array.length) &&
              !(sd2 && sd2.length) &&
              !uuidTail(device.uuid)
            if (bare) adv = { crc: null, via: 'filter-p' + phaseIdx }
          }
          if (!adv || fallbackMac) return
          fallbackMac = device.dev_addr
          if (adv.crc != null) advCrc = adv.crc
          log(
            'found ' + device.dev_addr + ' via ' + adv.via + ' rssi ' + device.rssi +
              ' crc ' + (adv.crc == null ? '?' : adv.crc.toString(16))
          )
          if (storedCrc != null && adv.crc != null && adv.crc === storedCrc) {
            finish({ upToDate: true, crc: adv.crc })
            return
          }
          status('Waiting for phone data…')
          after(CAROUSEL_WAIT_MS, () => {
            if (carAsm || matched) return
            // An older phone app sends no carousel: fall back to the GATT transfer.
            log('no carousel, connect')
            matched = true
            connect(fallbackMac)
          })
    }
    const startPhase = (idx) => {
      // Do not restart the scan while the phone is in view (carousel or fallback wait).
      if (done || matched || carAsm || fallbackMac) return
      phaseIdx = idx
      stats.phase = idx
      const phase = SCAN_PHASES[idx]
      if (idx > 0) {
        try {
          ble.stopScan()
        } catch (e) {}
      }
      // Short throttle: carousel frames change every 250 ms on the phone, and a
      // 500 ms throttle would only ever sample every other frame of an even count.
      const opts = { allow_duplicates: true, throttle_interval: 100 }
      if (phase.filter) opts.filter = phase.filter
      let ok
      try {
        ok = ble.startScan(onDevice, opts)
      } catch (e) {
        if (idx === 0) {
          finish({ error: 'ble-off', detail: (e && e.message) || 'scan threw' })
          return
        }
        ok = false
      }
      log('scan p' + idx + ' ' + (phase.filter ? JSON.stringify(phase.filter) : 'open') + ' ok=' + ok)
      if (ok === false && idx === 0) {
        finish({ error: 'ble-off', detail: 'scan not started' })
        return
      }
      if (idx + 1 < SCAN_PHASES.length) after(phase.ms, () => startPhase(idx + 1))
    }
    startPhase(0)
  })
}
