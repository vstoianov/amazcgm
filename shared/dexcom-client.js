/**
 * Dexcom ONE+ / G7 session. The sensor advertises about every 5 minutes.
 * The watch scans for that advert, connects, authenticates, reads one value,
 * optionally backfills, and disconnects. The first contact runs J-PAKE with
 * the 4-digit code; later contacts use the stored 16-byte key.
 *
 * The protocol steps live in ./dexcom/flow.js and are tested against a
 * scripted sensor. This file owns the radio: scan, connect, GATT profile,
 * timers, retry policy and the page hooks.
 *
 * Every session has a generation number. stop(), park() and a kick of a
 * stuck session bump it; any await in an older session then throws
 * 'stopped', so two sessions never share the link.
 *
 * The object matches the surface createSensorClient exposes, so the page
 * can hold either client.
 */

import { BLEMaster } from '../lib/ble-master'
import { Time } from '@zos/sensor'
import { later, cancelLater } from './defer'
import { trace } from './trace'
import { deviceName, ensureBlePermission, formatMac, macMatches, toBytes, uuidTail } from './ble-util'
import {
  getDexcomState,
  getSensor,
  loadAdvertPhase,
  saveAdvertPhase,
  saveDexcomState,
  setSessionWanted,
  backfillHistory
} from './session'
import { isDexcomSensor, SENSOR_TYPE, staleAfterMs } from './sensor-config'
import { bigIntAvailable, timeScalarMul } from './dexcom/p256.js'
import {
  algorithmStateText,
  bytesToHex,
  hexToBytes,
  joinPackets,
  MGDL_PER_MMOL,
  readingFromEgv
} from './dexcom/frames.js'
import {
  backfillPoints,
  backfillWindow,
  certificates,
  challengeAuth,
  flowError,
  pair,
  prepareKeys,
  readBackfill,
  readEgv
} from './dexcom/flow.js'

const SERVICE = 'f8083532-849e-531c-c594-30f1f86a4ea5'
const CONTROL = 'f8083534-849e-531c-c594-30f1f86a4ea5'
const AUTH = 'f8083535-849e-531c-c594-30f1f86a4ea5'
const BACKFILL = 'f8083536-849e-531c-c594-30f1f86a4ea5'
const PAYLOAD = 'f8083538-849e-531c-c594-30f1f86a4ea5'
const UUIDS = { '3534': CONTROL, '3535': AUTH, '3536': BACKFILL, '3538': PAYLOAD }

/** xDrip+ sets an indication on Authentication (3535) and on Control (3534). */
const AUTH_CCCD = '0200'
const CONTROL_CCCD = '0200'
const NOTIFY_CCCD = '0100'

const PERIOD_MS = 5 * 60 * 1000
const WAKE_EARLY_MS = 10000
/** Scan window when the advert phase is known, and when it is not. */
const SCAN_KNOWN_MS = 75000
const SCAN_UNKNOWN_MS = PERIOD_MS + 30000
/** Known-phase misses before the phase is dropped and a full window is used. */
const PHASE_MISS_LIMIT = 3
/** No-advert backoff when the phase is unknown: 1, 2, 3 … up to 10 minutes. */
const MISS_BACKOFF_MS = 60000
const MISS_BACKOFF_MAX_MS = 10 * 60 * 1000
/** First retry after a failure on the link, and after the sensor asks for pairing. */
const QUICK_RETRY_MS = 15000
/** A wrong code this many times in a row stops pairing until a new scan. */
const CODE_REJECT_LIMIT = 3
/** A session busy longer than this (full scan window plus pairing) is stuck. */
const BUSY_LIMIT_MS = SCAN_UNKNOWN_MS + 3 * 60 * 1000
/** A sleep timer this late is treated as lost and the minute tick takes over. */
const OVERDUE_MS = 15000

function charId(uuid) {
  const text = String(uuid || '').replace(/-/g, '').toLowerCase()
  const at = text.indexOf('f808')
  if (at >= 0 && text.length >= at + 8) return text.substr(at + 4, 4)
  return uuidTail(uuid).toLowerCase()
}

function delay(ms) {
  return new Promise((resolve) => {
    later(ms, resolve)
  })
}

function hasService(device, tail) {
  if (uuidTail(device && device.uuid) === tail) return true
  const list = device && device.service_uuid_array
  if (list) {
    for (let i = 0; i < list.length; i++) {
      if (uuidTail(list[i]) === tail) return true
    }
  }
  return false
}

function emptyNotes() {
  return { '3534': [], '3535': [], '3536': [], '3538': [] }
}

function patchState(patch) {
  return saveDexcomState({ ...getDexcomState(), ...patch })
}

function prefixFor(s) {
  return Number(s && s.sensorType) === SENSOR_TYPE.DEXCOM_G7 ? 'DXCM' : 'DX02'
}

/**
 * The advert name is the prefix plus a short suffix, not the printed serial.
 * A serial is used as a filter only when it is written as an advert name.
 */
export function advertMatches(device, s, storedMac) {
  if (storedMac && macMatches(device && device.dev_addr, storedMac)) return true
  const name = deviceName(device).toUpperCase()
  const prefix = prefixFor(s)
  if (name) {
    if (name.indexOf(prefix) !== 0) return false
    const serial = String((s && s.serial) || '').trim().toUpperCase()
    if (serial.indexOf('DX02') === 0 || serial.indexOf('DXCM') === 0) return name === serial
    return true
  }
  // Nameless advert: only the Dexcom service id to go on.
  return hasService(device, 'FEBC')
}

export function createDexcomClient(initialHooks) {
  let hooks = initialHooks || {}
  const ble = new BLEMaster()
  let wanted = false
  let stopping = false
  let busy = false
  let busySince = 0
  let generation = 0
  let linkGen = 0
  let droppedGen = 0
  let keepAwake = false
  let sleepTimer = null
  let nextDueAt = 0
  let waitNote = ''
  let paused = false
  let scanTimer = null
  let scanSettle = null
  let scanning = false
  let scanCount = 0
  let scanSeconds = 0
  let scanRadioAt = 0
  let notes = emptyNotes()
  let preparedKeys = null
  let timedMul = false
  let timeSensor = null
  let minuteCb = null
  let lastPacket = 0
  let lastContact = 0
  let failStreak = 0
  let missStreak = 0
  let codeRejects = 0

  function status(text) {
    if (hooks.onStatus) hooks.onStatus(text)
  }

  function log(text) {
    try {
      trace('dex ' + text)
    } catch (e) {}
    status(text)
  }

  function quiet(text) {
    try {
      trace('dex ' + text)
    } catch (e) {}
  }

  function alive(gen) {
    return wanted && !stopping && gen === generation
  }

  function stopped() {
    return flowError('stopped', 'stopped')
  }

  function setAwake(on) {
    if (keepAwake === on) return
    keepAwake = on
    if (hooks.onKeepAwake) hooks.onKeepAwake(on)
  }

  function codePaused(s) {
    const state = getDexcomState()
    return !!(state.rejectedCode && state.rejectedCode === String((s && s.code) || ''))
  }

  // ---- radio -------------------------------------------------------------

  function writeHex(uuid, bytes, withoutResponse) {
    try {
      ble.write.characteristic(uuid, bytesToHex(bytes), !!withoutResponse)
    } catch (e) {
      quiet('write failed ' + (e && e.message ? e.message : e))
    }
  }

  function onNotify(uuid, data, length) {
    const id = charId(uuid)
    if (!notes[id]) return
    const bytes = toBytes(data, length)
    if (bytes.length) notes[id].push(bytes)
  }

  function makeIo(gen) {
    const guard = () => {
      if (!alive(gen)) throw stopped()
      if (droppedGen === gen) throw flowError('link', 'link lost')
    }
    return {
      write(id, bytes, noResponse) {
        guard()
        writeHex(UUIDS[id], bytes, noResponse)
      },
      async expect(id, pred, ms) {
        const deadline = Date.now() + ms
        for (;;) {
          guard()
          const q = notes[id]
          while (q.length) {
            const b = q.shift()
            if (!pred || pred(b)) return b
          }
          if (Date.now() >= deadline) throw flowError('timeout', 'no reply on ' + id)
          await delay(40)
        }
      },
      async collect(id, total, ms) {
        const parts = []
        let got = 0
        const deadline = Date.now() + ms
        while (got < total) {
          guard()
          const b = notes[id].shift()
          if (b) {
            parts.push(b)
            got += b.length
          } else {
            if (Date.now() >= deadline) throw flowError('timeout', 'short ' + id + ' ' + got + '/' + total)
            await delay(30)
          }
        }
        return joinPackets(parts).subarray(0, total)
      },
      drain(id) {
        const q = notes[id]
        notes[id] = []
        return q
      },
      clear() {
        notes = emptyNotes()
      },
      async sleep(ms) {
        await delay(ms)
        guard()
      },
      log: log,
      bond() {
        return ble.pair ? !!ble.pair() : false
      }
    }
  }

  function endScan() {
    if (scanTimer) {
      cancelLater(scanTimer)
      scanTimer = null
    }
    if (scanning) {
      scanning = false
      try {
        ble.stopScan()
      } catch (e) {}
      if (scanRadioAt) scanSeconds += Math.round((Date.now() - scanRadioAt) / 1000)
      scanRadioAt = 0
    }
    if (scanSettle) {
      const settle = scanSettle
      scanSettle = null
      settle(stopped())
    }
  }

  function scanOnce(gen, s) {
    const known = loadAdvertPhase() >= 0
    const ms = known ? SCAN_KNOWN_MS : SCAN_UNKNOWN_MS
    const storedMac = getDexcomState().mac
    return new Promise((resolve, reject) => {
      let done = false
      const finish = (err, device) => {
        if (done) return
        done = true
        scanSettle = null
        endScan()
        if (err) reject(err)
        else resolve(device)
      }
      scanSettle = (err) => finish(err)
      scanning = true
      scanRadioAt = Date.now()
      scanCount++
      let started = false
      try {
        started = ble.startScan(
          (device) => {
            if (done || !alive(gen)) return
            if (advertMatches(device, s, storedMac)) finish(null, device)
          },
          { allow_duplicates: true, throttle_interval: 1000 }
        )
      } catch (e) {
        finish(flowError('scan', 'scan failed'))
        return
      }
      if (started === false) {
        finish(flowError('scan', 'scan failed'))
        return
      }
      scanTimer = later(ms, () => {
        scanTimer = null
        finish(flowError('noadvert', 'no advert'))
      })
    })
  }

  function connectMac(gen, mac) {
    return new Promise((resolve, reject) => {
      let done = false
      let timer = null
      const finish = (err) => {
        if (done) return
        done = true
        cancelLater(timer)
        if (err) reject(err)
        else resolve()
      }
      let started = false
      try {
        started = ble.connect(mac, (result) => {
          if (done) {
            // Later calls report the link going down.
            if (!(result && result.connected) && linkGen === gen) droppedGen = gen
            return
          }
          if (result && result.connected) {
            if (!alive(gen)) {
              // A cancelled session's connect landed late. Drop it unless a
              // newer session already holds the link.
              if (!linkGen) {
                try {
                  ble.disconnect()
                } catch (e) {}
              }
              finish(stopped())
              return
            }
            finish(null)
            return
          }
          if (result && result.status === 'disconnected') return
          finish(flowError('connect', (result && result.status) || 'connect failed'))
        })
      } catch (e) {
        finish(flowError('connect', 'connect failed'))
        return
      }
      if (started === false) {
        finish(flowError('connect', 'connect failed'))
        return
      }
      timer = later(20000, () => finish(flowError('connect', 'connect timeout')))
    })
  }

  async function prepareProfile(gen) {
    if (ble.destroyProfile) {
      try {
        ble.destroyProfile()
      } catch (e) {}
    }
    if (ble.attachNotify) ble.attachNotify((uuid, data, len) => onNotify(uuid, data, len))
    const profile = ble.generateProfileObject({
      [SERVICE]: {
        [CONTROL]: ['2902'],
        [AUTH]: ['2902'],
        [BACKFILL]: ['2902'],
        [PAYLOAD]: ['2902']
      }
    })
    if (!profile || profile.success === false) {
      throw flowError('gatt', (profile && profile.error) || 'Profile failed')
    }
    await new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      const finish = (err) => {
        if (settled) return
        settled = true
        cancelLater(timer)
        if (err) reject(err)
        else resolve()
      }
      ble.startListener(profile, (response) => {
        if (!response.success) {
          if (response.code === 'ONPREPARE_FALSE' || response.code === 'BUILD_THREW') {
            finish(flowError('gatt', 'Prepare ' + response.code))
          }
          return
        }
        finish(null)
      })
      timer = later(20000, () => finish(flowError('gatt', 'GATT timeout')))
    })
    if (!alive(gen)) throw stopped()
    try {
      ble.on.charaNotification((uuid, data, len) => onNotify(uuid, data, len))
    } catch (e) {}
    // The write queue waits for this flag after every write-with-response.
    // Without a listener each write stalls for the 5 s queue timeout.
    try {
      ble.on.charaWriteComplete((uuid, st) => {
        if (st != 0 && st != null) quiet('write status ' + charId(uuid) + ' ' + st)
      })
    } catch (e) {}
    try {
      ble.write.enableCharaNotifications(PAYLOAD, true)
      ble.write.descriptor(AUTH, '2902', AUTH_CCCD)
    } catch (e) {}
    await delay(400)
    if (!alive(gen)) throw stopped()
  }

  /** 3534 and 3536 after auth, as DiaBLE's capture and xDrip+ do. */
  async function enableData(gen) {
    try {
      ble.write.descriptor(CONTROL, '2902', CONTROL_CCCD)
      ble.write.descriptor(BACKFILL, '2902', NOTIFY_CCCD)
    } catch (e) {}
    await delay(300)
    if (!alive(gen)) throw stopped()
  }

  function teardown() {
    endScan()
    const held = linkGen
    // Cleared first so our own disconnect is not read as a dropped link.
    linkGen = 0
    if (held && ble.destroyProfile) {
      try {
        ble.destroyProfile()
      } catch (e) {}
    }
    try {
      ble.disconnect()
    } catch (e) {}
    notes = emptyNotes()
    setAwake(false)
  }

  // ---- timing ------------------------------------------------------------

  function rememberPhase(at) {
    const phase = ((Number(at) % PERIOD_MS) + PERIOD_MS) % PERIOD_MS
    try {
      saveAdvertPhase(phase)
    } catch (e) {}
  }

  /** Time until about 10 s before the next expected advert. */
  function nextAdvertDelay() {
    const phase = loadAdvertPhase()
    if (phase < 0 || phase >= PERIOD_MS) return QUICK_RETRY_MS
    const mod = ((Date.now() % PERIOD_MS) + PERIOD_MS) % PERIOD_MS
    let delta = phase - WAKE_EARLY_MS - mod
    while (delta < 8000) delta += PERIOD_MS
    return delta
  }

  function waitText() {
    const left = Math.max(0, nextDueAt - Date.now())
    const min = Math.round(left / 60000)
    const when = min < 1 ? 'Next reading in <1 min' : 'Next reading in ' + min + ' min'
    return waitNote ? waitNote + '\n' + when : when
  }

  function schedule(ms, note) {
    cancelLater(sleepTimer)
    waitNote = note || ''
    nextDueAt = Date.now() + ms
    sleepTimer = later(ms, () => {
      sleepTimer = null
      cycle()
    })
    status(waitText())
  }

  function cancelSchedule() {
    cancelLater(sleepTimer)
    sleepTimer = null
    nextDueAt = 0
  }

  function onMinuteTick() {
    if (hooks.onMinute) hooks.onMinute()
    if (!wanted || stopping) return
    const now = Date.now()
    if (busy) {
      if (now - busySince > BUSY_LIMIT_MS) {
        log('session stuck, restarting')
        abort()
        cycle()
      }
      return
    }
    if (paused) {
      if (!codePaused(getSensor())) {
        paused = false
        cycle()
      }
      return
    }
    if (nextDueAt && now > nextDueAt + OVERDUE_MS) {
      quiet('timer late, running now')
      cycle()
      return
    }
    if (sleepTimer) status(waitText())
  }

  function armMinute() {
    if (timeSensor) return
    try {
      timeSensor = new Time()
      minuteCb = () => onMinuteTick()
      timeSensor.onPerMinute(minuteCb)
    } catch (e) {}
  }

  function disarmMinute() {
    if (timeSensor && minuteCb) {
      try {
        timeSensor.offPerMinute(minuteCb)
      } catch (e) {}
    }
    timeSensor = null
    minuteCb = null
  }

  // ---- session -----------------------------------------------------------

  function keysForPairing() {
    if (preparedKeys) return preparedKeys
    if (!timedMul) {
      timedMul = true
      const timed = timeScalarMul()
      quiet('p256 mul ' + timed.ms + 'ms ' + (timed.ok ? 'ok' : 'bad'))
    }
    status('Preparing keys…')
    preparedKeys = prepareKeys()
    return preparedKeys
  }

  async function session(gen, s) {
    const io = makeIo(gen)
    let state = getDexcomState()
    if (state.code !== String(s.code || '') || String(state.serial || '') !== String(s.serial || '')) {
      state = saveDexcomState({ code: String(s.code || ''), serial: String(s.serial || '') })
    }
    let key = state.keyHex && state.keyHex.length === 32 ? hexToBytes(state.keyHex) : null
    // Rounds 1 and 2 are built before the scan so the sensor never waits on them.
    const keys = key ? null : keysForPairing()

    status('Scanning ' + prefixFor(s) + '…')
    const device = await scanOnce(gen, s)
    const mac = formatMac(device && device.dev_addr)
    rememberPhase(Date.now())
    missStreak = 0
    log('found ' + (deviceName(device) || mac))
    setAwake(true)
    await connectMac(gen, mac)
    linkGen = gen
    lastContact = Date.now()
    log('connected')
    await prepareProfile(gen)
    if (state.mac !== mac) state = patchState({ mac: mac })

    if (key) {
      try {
        const st = await challengeAuth(io, key)
        if (!st.bonded) await certificates(io)
      } catch (e) {
        if (e && (e.code === 'key' || e.code === 'unauth' || e.code === 'unbond')) {
          // Pair on the next advert, with keys built before connecting.
          patchState({ keyHex: '' })
          throw flowError(e.code, 'sensor wants pairing')
        }
        throw e
      }
    } else {
      log('Pairing…')
      preparedKeys = null
      await pair(io, String(s.code), keys, (k) => {
        key = k
        codeRejects = 0
        state = patchState({ keyHex: bytesToHex(k), rejectedCode: '' })
        quiet('key stored')
      })
    }

    await enableData(gen)
    let egv
    try {
      egv = await readEgv(io)
    } catch (e) {
      if (!e || e.code !== 'timeout') throw e
      // No 4E with an indication on 3534: try a notification once.
      quiet('no 4E with 3534 ' + CONTROL_CCCD + ', trying ' + NOTIFY_CCCD)
      try {
        ble.write.descriptor(CONTROL, '2902', NOTIFY_CCCD)
      } catch (err) {}
      await io.sleep(300)
      egv = await readEgv(io)
      quiet('4E answered with 3534 ' + NOTIFY_CCCD)
    }
    const now = Date.now()
    lastContact = now

    const win = backfillWindow(state, egv)
    if (win) {
      try {
        const records = await readBackfill(io, win.start, win.end)
        const points = backfillPoints(records, egv, now, MGDL_PER_MMOL)
        if (points.length) {
          try {
            backfillHistory(points)
          } catch (e) {}
        }
        quiet('backfill ' + points.length)
      } catch (e) {
        if (e && e.code === 'stopped') throw e
        quiet('backfill failed ' + (e && e.message))
      }
    }

    const reading = readingFromEgv(egv, now)
    const repeat = !!(reading && state.lastSequence && egv.sequence === Number(state.lastSequence))
    patchState({
      activationMs: now - egv.txTime * 1000,
      lastSequence: reading ? egv.sequence : state.lastSequence,
      lastTxTime: reading ? egv.txTime : state.lastTxTime
    })
    if (!reading) {
      const why = algorithmStateText(egv.state) || 'No glucose (state ' + egv.state + ')'
      log(why)
      return why
    }
    lastPacket = reading.at
    if (!repeat && hooks.onGlucose) hooks.onGlucose(reading)
    if (hooks.onConnected) hooks.onConnected()
    quiet('glucose ' + reading.mgdl + ' seq ' + egv.sequence + (repeat ? ' repeat' : ''))
    return ''
  }

  function onFailure(e, s) {
    const code = e && e.code
    const msg = (e && e.message) || 'Dexcom failed'
    log(msg)
    if (hooks.onDisconnected) hooks.onDisconnected()
    if (code === 'code') {
      codeRejects++
      if (codeRejects >= CODE_REJECT_LIMIT) {
        patchState({ rejectedCode: String(s.code || '') })
        paused = true
        cancelSchedule()
        status('Pairing code rejected\nCheck the code, then Sync')
        return
      }
      schedule(QUICK_RETRY_MS, 'Pairing code rejected')
      return
    }
    if (code === 'key' || code === 'unauth' || code === 'unbond') {
      schedule(QUICK_RETRY_MS, 'Pairing again')
      return
    }
    if (code === 'noadvert') {
      missStreak++
      if (loadAdvertPhase() >= 0) {
        if (missStreak >= PHASE_MISS_LIMIT) {
          saveAdvertPhase(-1)
          schedule(QUICK_RETRY_MS, 'Sensor not seen')
          return
        }
        schedule(nextAdvertDelay(), 'Sensor not seen')
        return
      }
      schedule(Math.min(MISS_BACKOFF_MAX_MS, MISS_BACKOFF_MS * missStreak), 'Sensor not seen')
      return
    }
    failStreak++
    schedule(failStreak <= 1 ? QUICK_RETRY_MS : nextAdvertDelay(), msg)
  }

  async function cycle() {
    if (!wanted || busy || stopping) return
    const s = getSensor()
    if (!isDexcomSensor(s)) {
      status('Not a Dexcom sensor')
      return
    }
    if (!bigIntAvailable()) {
      status('This watch cannot run Dexcom pairing (no BigInt)')
      return
    }
    if (codePaused(s)) {
      paused = true
      cancelSchedule()
      status('Pairing code rejected\nCheck the code, then Sync')
      return
    }
    paused = false
    cancelSchedule()
    busy = true
    busySince = Date.now()
    const gen = ++generation
    let err = null
    let note = ''
    try {
      note = await session(gen, s)
    } catch (e) {
      err = e
    }
    // A newer session, park() or stop() already tore this one down.
    if (gen !== generation) return
    teardown()
    busy = false
    if (!wanted || stopping) return
    if (err) {
      onFailure(err, s)
      return
    }
    failStreak = 0
    schedule(nextAdvertDelay(), note)
  }

  /** Cancel the running session, if any, and free the radio. */
  function abort() {
    generation++
    teardown()
    busy = false
  }

  function shutdown() {
    wanted = false
    abort()
    cancelSchedule()
  }

  return {
    kind: 'dexcom',
    connect() {
      stopping = false
      wanted = true
      setSessionWanted(true)
      armMinute()
      log('Requesting Bluetooth…')
      ensureBlePermission()
        .then(() => cycle())
        .catch((err) => {
          if (hooks.onBleUnavailable) hooks.onBleUnavailable(err)
          status(err && err.message ? err.message : 'Bluetooth permission denied')
        })
    },
    stop() {
      stopping = true
      setSessionWanted(false)
      shutdown()
      disarmMinute()
      hooks = {}
    },
    disconnect() {
      this.stop()
    },
    park() {
      shutdown()
      hooks = {}
    },
    release() {
      this.park()
      lastPacket = 0
    },
    detach() {},
    setHooks(next) {
      hooks = next || {}
    },
    /** Run now. A running session is left alone unless it is stuck. */
    kick() {
      if (!wanted || stopping) return
      if (busy) {
        if (Date.now() - busySince < BUSY_LIMIT_MS) return
        abort()
      }
      cycle()
    },
    forceReconnect() {
      if (!wanted || stopping) return
      if (busy) abort()
      cycle()
    },
    /** Returns true when it started a session. */
    rearmWatchdog() {
      if (!wanted || stopping || paused) return false
      if (busy) {
        if (Date.now() - busySince < BUSY_LIMIT_MS) return false
        abort()
        cycle()
        return true
      }
      if (!sleepTimer || (nextDueAt && Date.now() > nextDueAt + OVERDUE_MS)) {
        cycle()
        return true
      }
      return false
    },
    resumeStale() {
      this.kick()
    },
    rescanApplied() {
      try {
        patchState({ rejectedCode: '' })
        saveAdvertPhase(-1)
      } catch (e) {}
      codeRejects = 0
      paused = false
      this.forceReconnect()
    },
    isBusy() {
      return busy
    },
    isLinked() {
      return !!(lastPacket && Date.now() - lastPacket < staleAfterMs(getSensor()))
    },
    hadLive() {
      return lastPacket > 0
    },
    /** Last contact with the sensor, reading or not, for the page's stuck checks. */
    lastPacketAt() {
      return Math.max(lastPacket, lastContact)
    },
    /** When the next attempt is planned. The page holds off its own rebuild until then. */
    retryDueAt() {
      return nextDueAt
    },
    isWanted() {
      return wanted
    },
    scanStats() {
      const open = scanRadioAt ? Math.max(0, Math.round((Date.now() - scanRadioAt) / 1000)) : 0
      return { n: scanCount, sec: scanSeconds + open }
    },
    isUnlockRejected() {
      return false
    }
  }
}
