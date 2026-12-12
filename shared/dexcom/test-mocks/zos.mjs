export class Time {
  onPerMinute(cb) {
    Time.cb = cb
  }
  offPerMinute() {
    Time.cb = null
  }
}
// In-memory storage and files, for tests that load the real shared/session.js.
const items = new Map()
export class LocalStorage {
  getItem(key, fallback) {
    return items.has(key) ? items.get(key) : fallback
  }
  setItem(key, value) {
    items.set(key, value)
  }
  removeItem(key) {
    items.delete(key)
  }
  clear() {
    items.clear()
  }
}
export const files = new Map()
export function readFileSync(opts) {
  const path = opts && opts.path
  if (!files.has(path)) throw new Error('no file ' + path)
  return files.get(path)
}
export function writeFileSync(opts) {
  const data = opts.data
  files.set(opts.path, typeof data === 'string' ? data : String.fromCharCode(...new Uint8Array(data)))
}
export function rmSync(opts) {
  files.delete(opts && opts.path)
}
export function queryPermission() {
  return [2]
}
export function requestPermission(opts) {
  opts.callback([2])
}
