/**
 * BLE helpers shared by the Libre and Dexcom clients.
 */

import { queryPermission, requestPermission } from '@zos/app'

export function toBytes(data, length) {
  if (data == null) return new Uint8Array(0)
  if (typeof data === 'string') {
    const hex = data.replace(/[^0-9a-fA-F]/g, '')
    if (hex.length >= 2) {
      const even = hex.length % 2 === 0 ? hex : hex.slice(0, hex.length - 1)
      const out = new Uint8Array(even.length / 2)
      for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(even.substr(i * 2, 2), 16)
      }
      const n = length > 0 ? Math.min(length, out.length, 64) : Math.min(out.length, 64)
      return out.slice(0, n)
    }
    const raw = new Uint8Array(Math.min(data.length, 64))
    for (let i = 0; i < raw.length; i++) raw[i] = data.charCodeAt(i) & 0xff
    return raw
  }
  try {
    const view =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data)
    const n = length > 0 ? Math.min(length, view.length, 64) : Math.min(view.length, 64)
    return view.slice(0, n)
  } catch (e) {
    return new Uint8Array(0)
  }
}

export function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

const BLE_BASE = '00001000800000805F9B34FB'

export function uuidTail(value) {
  if (typeof value === 'number') {
    return (value & 0xffff).toString(16).toUpperCase().padStart(4, '0')
  }
  const text = String(value || '')
    .replace(/-/g, '')
    .toUpperCase()
  if (!text) return ''
  // 0000FDE3-0000-1000-8000-00805F9B34FB → FDE3, not the base UUID tail 34FB
  if (text.length >= 32 && text.slice(text.length - 24) === BLE_BASE) {
    return text.slice(text.length - 28, text.length - 24)
  }
  if (text.length === 8 && text.slice(0, 4) === '0000') return text.slice(4, 8)
  if (text.length <= 4) return text.padStart(4, '0')
  return text.slice(-4)
}

/** 128-bit UUID, lowercase, using the Bluetooth base UUID. */
export function ble128(id) {
  const t = String(id || '')
    .replace(/-/g, '')
    .toLowerCase()
  if (t.length === 4) return '0000' + t + '-0000-1000-8000-00805f9b34fb'
  if (t.length === 32) {
    return (
      t.slice(0, 8) +
      '-' +
      t.slice(8, 12) +
      '-' +
      t.slice(12, 16) +
      '-' +
      t.slice(16, 20) +
      '-' +
      t.slice(20)
    )
  }
  return String(id || '').toLowerCase()
}

export function sameUuid(a, b) {
  const left = uuidTail(a)
  const right = uuidTail(b)
  if (!left || !right) return true
  return left === right
}


export function macKey(mac) {
  return String(mac || '')
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '')
}

export function reverseMac(mac) {
  const hex = macKey(mac)
  if (hex.length !== 12) return ''
  return hex.match(/.{2}/g).reverse().join(':')
}

export function formatMac(hex12) {
  const hex = macKey(hex12)
  if (hex.length !== 12) return String(hex12 || '')
  return hex.match(/.{2}/g).join(':')
}

export function macMatches(seen, expected) {
  const a = macKey(seen)
  const b = macKey(expected)
  if (a.length !== 12 || b.length !== 12) return false
  return a === b || a === macKey(reverseMac(expected))
}

/** 2EU+ often advertises the MAC as the device name (no ABBOTT prefix). */
export function asMac(value) {
  const hex = macKey(value)
  if (hex.length !== 12) return ''
  return formatMac(hex)
}

export function deviceName(device) {
  const raw = device && (device.dev_name || device.name)
  if (raw == null || raw === '') return ''
  if (typeof raw === 'string') return raw
  try {
    const view =
      raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : ArrayBuffer.isView(raw)
          ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
          : null
    if (!view) return String(raw)
    let out = ''
    for (let i = 0; i < view.length; i++) {
      const c = view[i]
      if (c === 0) break
      if (c >= 32 && c < 127) out += String.fromCharCode(c)
    }
    return out
  } catch (e) {
    return ''
  }
}

export function ensureBlePermission() {
  return new Promise((resolve, reject) => {
    const perms = ['device:os.ble']
    const status = queryPermission({ permissions: perms })
    if (status && status[0] === 2) {
      resolve()
      return
    }
    requestPermission({
      permissions: perms,
      callback: (result) => {
        if (result && result[0] === 2) resolve()
        else reject(new Error('Bluetooth permission denied'))
      }
    })
  })
}

export function radioIsUp(ble) {
  try {
    return !!(ble.get && ble.get.isConnected && ble.get.isConnected())
  } catch (e) {
    return false
  }
}

let heldClient = null

export function getHeldClient() {
  if (heldClient) return heldClient
  try {
    const app = typeof getApp === 'function' ? getApp() : null
    const g = app && (app.globalData || (app._options && app._options.globalData))
    if (g && g.sensorClient) heldClient = g.sensorClient
  } catch (e) {}
  return heldClient
}

export function holdClient(client) {
  heldClient = client
  try {
    const app = typeof getApp === 'function' ? getApp() : null
    const g = app && (app.globalData || (app._options && app._options.globalData))
    if (g) g.sensorClient = client
  } catch (e) {}
}

export function clearHeldClient() {
  heldClient = null
  try {
    const app = typeof getApp === 'function' ? getApp() : null
    const g = app && (app.globalData || (app._options && app._options.globalData))
    if (g) g.sensorClient = null
  } catch (e) {}
}
