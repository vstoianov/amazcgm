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
// alarms.js: notification, vibrator and a media player the test can drive.
export const notes = []
export function notify(opts) {
  notes.push(opts)
}
export const VIBRATOR_SCENE_CALL = 1
export const VIBRATOR_SCENE_TIMER = 2
export class Vibrator {
  setMode() {}
  start() {}
  stop() {}
}
export const id = { PLAYER: 1 }
// media.players: every player created; media.behaviour decides what it does.
// behaviour: { prepare: true|false|'never', complete: ms after start or null }
export const media = { players: [], behaviour: { prepare: true, complete: null } }
class Player {
  constructor() {
    this.event = { PREPARE: 'prepare', PLAY: 'play', COMPLETE: 'complete' }
    this.source = { FILE: 'file' }
    this.state = { IDLE: 0, PREPARED: 1, STARTED: 2, STOPPED: 3 }
    this.status = 0
    this.listeners = {}
    this.file = ''
    this.startedAt = 0
    this.stoppedAt = 0
    // Every start of this player: { file, from, to }.
    this.plays = []
    this.prepares = 0
    this.volume = 50
  }
  addEventListener(ev, cb) {
    this.listeners[ev] = cb
  }
  setSource(kind, opts) {
    this.file = opts.file
  }
  prepare() {
    this.prepares++
    const b = media.behaviour
    if (b.prepare === 'never') return
    setTimeout(() => {
      const ok = typeof b.prepare === 'function' ? b.prepare(this) : !!b.prepare
      if (ok) this.status = 1
      if (this.listeners.prepare) this.listeners.prepare(ok)
    }, 50)
  }
  start() {
    this.status = 2
    this.startedAt = Date.now()
    this.stoppedAt = 0
    const play = { file: this.file, from: this.startedAt, to: 0 }
    this.plays.push(play)
    const ms = media.behaviour.complete
    if (ms != null) {
      setTimeout(() => {
        if (this.status !== 2 || play.to) return
        this.status = 3
        play.to = Date.now()
        if (this.listeners.complete) this.listeners.complete()
      }, ms)
    }
  }
  stop() {
    if (this.status === 2) this.stoppedAt = Date.now()
    const last = this.plays[this.plays.length - 1]
    if (last && !last.to) last.to = Date.now()
    this.status = 3
  }
  getStatus() {
    return this.status
  }
  getVolume() {
    return this.volume
  }
  setVolume(v) {
    this.volume = v
    return true
  }
}
export function create() {
  media.creates = (media.creates || 0) + 1
  if (media.behaviour.refuse > 0) {
    media.behaviour.refuse--
    return null
  }
  const p = new Player()
  media.players.push(p)
  return p
}
// app-service/sensor.js: exit and the system alarm.
export const service = { exits: 0, alarms: [] }
export function exit() {
  service.exits++
}
export function set(opts) {
  service.alarms.push(opts)
  return service.alarms.length
}
export function cancel() {}
