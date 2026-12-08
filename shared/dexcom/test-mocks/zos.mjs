export class Time {
  onPerMinute(cb) {
    Time.cb = cb
  }
  offPerMinute() {
    Time.cb = null
  }
}
export function queryPermission() {
  return [2]
}
export function requestPermission(opts) {
  opts.callback([2])
}
