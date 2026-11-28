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
    this.deliver = (id, bytes) => {
      setTimeout(() => {
        if (this.connected && this.notify) this.notify(BASE.replace('XXXX', id), bytes, bytes.length)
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
        if (this.connected && this.sensor) this.sensor.onWrite(tail(uuid), fromHex(hex))
      },
      descriptor: (chara, desc, value) => {
        this.calls.push('cccd ' + tail(chara) + ' ' + value)
      },
      enableCharaNotifications: (chara, on) => {
        this.calls.push('cccd ' + tail(chara) + ' ' + (on ? '0100' : '0000'))
      }
    }
    instances.push(this)
  }
  count(name) {
    return this.calls.filter((c) => c === name).length
  }
  startScan(cb) {
    this.calls.push('startScan')
    this.scanCb = cb
    this.scanning = true
    return true
  }
  stopScan() {
    this.calls.push('stopScan')
    this.scanning = false
    this.scanCb = null
  }
  advertise(device) {
    if (this.scanCb) this.scanCb(device)
  }
  connect(mac, cb) {
    this.calls.push('connect')
    setTimeout(() => {
      this.connected = true
      cb({ connected: true, status: 'connected' })
    }, 1)
    return true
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
  generateProfileObject(services) {
    this.services = services
    return { pair: false }
  }
  startListener(profile, cb) {
    setTimeout(() => cb({ success: true }), 1)
  }
  pair() {
    this.calls.push('pair')
    return true
  }
}
