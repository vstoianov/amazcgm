/** BLEMaster stand-in that routes writes to a fake sensor. */
export const instances = []

const BASE = 'f808XXXX-849e-531c-c594-30f1f86a4ea5'

function tail(uuid) {
  return String(uuid).slice(4, 8)
}

function fromHex(hex) {
  return Uint8Array.from(hex.match(/../g).map((b) => parseInt(b, 16)))
}

export class BLEMaster {
  constructor() {
    this.calls = []
    this.scanCb = null
    this.scanning = false
    this.connected = false
    this.notify = null
    this.writeComplete = null
    this.sensor = null
    this.descSink = null
    this.cccdStatus = {}
    // Confirmation delay in ms per characteristic and value (a list is used
    // up one by one), as a stalled write queue delivers it.
    this.cccdDelay = {}
    this.forward = null
    // 'throw' or 'refuse' makes startScan fail as a dead object's would.
    this.scanMode = BLEMaster.scanModeAll || ''
    // A client's first object is fresh; a later one (rebuildBle) takes over
    // the fake sensor and the call log, so counts run on across a rebuild.
    const prev = instances[instances.length - 1]
    if (!BLEMaster.nextFresh && prev) {
      this.calls = prev.calls
      this.sensor = prev.sensor
      this.cccdStatus = prev.cccdStatus
      this.cccdDelay = prev.cccdDelay
      prev.forward = this
    }
    BLEMaster.nextFresh = false
    this.deliver = (id, bytes) => {
      setTimeout(() => {
        const b = this.current()
        if (b.connected && b.notify) b.notify(BASE.replace('XXXX', id), bytes, bytes.length)
      }, 0)
    }
    this.on = {
      charaNotification: (cb) => {
        this.notify = cb
      },
      charaWriteComplete: (cb) => {
        this.writeComplete = cb
      }
    }
    this.write = {
      characteristic: (uuid, hex, noResponse) => {
        this.calls.push('write ' + tail(uuid) + ' ' + hex)
        if (tail(uuid) === '3538') this.calls.push(noResponse ? 'chunk fast' : 'chunk acked')
        let got = true
        if (this.connected && this.sensor) got = this.sensor.onWrite(tail(uuid), fromHex(hex), !!noResponse) !== false
        // Zepp OS confirms a 3538 chunk that went out; a lost one gets nothing.
        if (tail(uuid) === '3538' && noResponse && got && this.connected) {
          setTimeout(() => {
            if (this.writeComplete) this.writeComplete(uuid, 0)
          }, 1)
        }
      },
      descriptor: (chara, desc, value) => {
        this.calls.push('cccd ' + tail(chara) + ' ' + value)
        // ATT status per characteristic and value; a list is used up one by one.
        let st = this.cccdStatus[tail(chara) + ' ' + value]
        if (Array.isArray(st)) st = st.length ? st.shift() : 0
        // No status set by the test: the fake sensor decides 3534 in a pairing.
        if (st === undefined && tail(chara) === '3534' && this.sensor && this.sensor.controlCccd) st = this.sensor.controlCccd()
        if (st === 'none') return
        let ms = this.cccdDelay[tail(chara) + ' ' + value]
        if (Array.isArray(ms)) ms = ms.length ? ms.shift() : 0
        setTimeout(() => {
          if (this.connected && this.descSink) this.descSink(chara, desc, st || 0)
        }, ms || 1)
      },
      enableCharaNotifications: (chara, on) => {
        this.calls.push('cccd ' + tail(chara) + ' ' + (on ? '0100' : '0000'))
      }
    }
    instances.push(this)
  }
  /** The object that replaced this one, if the client rebuilt it. */
  current() {
    let b = this
    while (b.forward) b = b.forward
    return b
  }
  count(name) {
    return this.calls.filter((c) => c === name).length
  }
  static StopScanNative() {
    const b = instances[instances.length - 1]
    if (b) b.calls.push('stopScanNative')
    return true
  }
  static SetDebugLevel() {}
  startScan(cb) {
    this.calls.push('startScan')
    if (this.scanMode === 'throw') throw new TypeError('cannot read private field')
    if (this.scanMode === 'refuse') return false
    this.scanCb = cb
    this.scanning = true
    return true
  }
  stopScan() {
    this.calls.push('stopScan')
    if (this.scanMode === 'throw') throw new TypeError('cannot read private field')
    this.scanning = false
    this.scanCb = null
  }
  advertise(device) {
    if (this.scanCb) this.scanCb(device)
  }
  connect(mac, cb) {
    this.calls.push('connect')
    this.connectCb = cb
    // A connect that never answers (a list of misses is used up one by one).
    if (this.connectMiss > 0) {
      this.connectMiss--
      this.lateConnect = () => cb({ connected: true, status: 'connected', connect_id: 0 })
      return true
    }
    setTimeout(() => {
      this.connected = true
      cb({ connected: true, status: 'connected' })
      // Never established: the link drops at once, before any profile.
      if (this.earlyDrops > 0) {
        this.earlyDrops--
        setTimeout(() => this.dropLink(), 0)
      }
    }, 1)
    return true
  }
  /** The sensor hangs up: the connect callback reports the link down. */
  dropLink() {
    this.calls.push('drop')
    this.connected = false
    if (this.connectCb) this.connectCb({ connected: false, status: 'disconnected' })
  }
  disconnect() {
    this.calls.push('disconnect')
    const was = this.connected
    this.connected = false
    return was
  }
  destroyProfile() {
    this.calls.push('destroyProfile')
  }
  attachNotify(cb) {
    this.notify = cb
  }
  attachDescComplete(cb) {
    this.descSink = cb
  }
  generateProfileObject(services) {
    this.services = services
    return { pair: false, profile: 'DX02AB', id: 1 }
  }
  /** Orphaned native profiles a test planted; freeProfileInstances finds them. */
  freeProfileInstances(names, ids) {
    this.calls.push('freeProfiles ' + (names || []).join(',') + ' ' + (ids || []).join(','))
    const found = (this.orphans || []).splice(0)
    if (found.length) this.buildFalse = 0
    return { api: true, found: found }
  }
  /** The connect id Zepp still holds for an address (heldId), or -1. */
  connIdFor(mac) {
    this.calls.push('connIdFor')
    return typeof this.heldId === 'number' ? this.heldId : -1
  }
  disconnectId(id) {
    this.calls.push('disconnectId ' + id)
    if (id === this.heldId) this.heldId = -1
    return true
  }
  /** Zepp-side cleanup (BLEMaster.resetNative): frees a held slot. */
  resetNative(opts) {
    this.calls.push('resetNative ' + !!(opts && opts.freeAll))
    if (this.heldSlot) {
      this.heldSlot = false
      this.buildFalse = 0
    }
  }
  trackInstance(name, id) {
    this.calls.push('track ' + name + ' ' + id)
    this.tracked = this.noInstance ? null : 777
    return this.tracked
  }
  destroyTracked() {
    const had = this.tracked != null
    this.tracked = null
    if (had) this.calls.push('destroyTracked')
    return had
  }
  abortConnect() {
    this.calls.push('abortConnect')
  }
  startListener(profile, cb) {
    this.calls.push('build ' + (profile && profile.profile))
    this.calls.push('profile pair ' + !!(profile && profile.pair))
    // An orphaned profile holds the slot: the build fails and no prepare comes.
    if (this.buildFalse > 0) {
      this.buildFalse--
      this.calls.push('build false')
      cb({ success: false, code: 'BUILD_FALSE' })
      return
    }
    cb({ success: false, code: 'BUILD_OK' })
    // A test can make the profile never finish (e.g. drop the link instead).
    if (this.profileHook) {
      this.profileHook()
      return
    }
    setTimeout(() => cb({ success: true }), 1)
  }
  takeDroppedWrites() {
    const n = this.dropped || 0
    this.dropped = 0
    return n
  }
  pair() {
    this.calls.push('pair')
    if (this.onPair) this.onPair()
    // At once, as on the watch: mstPair returns before the next write (07).
    if (this.connected && this.sensor && this.sensor.onBond) this.sensor.onBond()
    return true
  }
}
