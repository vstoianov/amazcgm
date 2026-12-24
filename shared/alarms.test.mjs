/**
 * The real shared/alarms.js with a fake media player (test-mocks/zos.mjs)
 * and mocked timers. User report: a 10–15 s alarm sounded for 1–2 s, because
 * the 1.65 s tone was looped through COMPLETE, which did not always come.
 */

import { register } from 'node:module'
import { mock } from 'node:test'

register('./dexcom/test-mocks/hooks.mjs', import.meta.url)
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000_000_000 })

const zos = await import('./dexcom/test-mocks/zos.mjs')
const alarms = await import('./alarms.js')
const { media } = zos

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}
function tick(ms) {
  for (let t = 0; t < ms; t += 50) mock.timers.tick(50)
}
/** Every sound started, over all players. */
function plays() {
  return media.players.reduce((all, p) => all.concat(p.plays), [])
}
/** Milliseconds of the alarm during which some player was playing. */
function soundCover(from, to) {
  let covered = 0
  for (let t = from; t < to; t += 100) {
    if (plays().some((x) => x.from <= t && (!x.to || x.to > t))) covered += 100
  }
  return covered
}
function reset(behaviour) {
  // The process keeps its player: only the record of what it played is new.
  media.players.forEach((p) => (p.plays = []))
  media.players.splice(0, media.players.length - 1)
  media.behaviour = behaviour
}

// 1. The long file plays once and is stopped at the chosen duration.
reset({ prepare: true, complete: null })
let t0 = Date.now()
alarms.playTestAlert(15)
tick(3000)
check('long file used', media.players.length === 1 && media.players[0].file === 'alarm_long.mp3')
check('playing while the alarm runs', alarms.isAlertPlaying())
tick(13000)
check('one player for 15 s', media.players.length === 1)
check('stopped at about 15 s', Math.abs(media.players[0].stoppedAt - t0 - 15000) <= 500)
check('not playing after the end', !alarms.isAlertPlaying())

// 2. Playback stopped by something else (e.g. a notification): restarted.
reset({ prepare: true, complete: null })
t0 = Date.now()
alarms.playTestAlert(10)
tick(3000)
media.players[0].stop()
tick(8000)
check('restarted after an outside stop', plays().length === 2)
check('the same player is used for every alarm', media.players.length === 1 && media.creates === 1)
check('sound covers most of 10 s', soundCover(t0, t0 + 10000) >= 7500)

// 3. Durations up to 30 s.
reset({ prepare: true, complete: null })
t0 = Date.now()
alarms.playTestAlert(30)
tick(31000)
check('30 s alarm stops at about 30 s', Math.abs(media.players[0].stoppedAt - t0 - 30000) <= 500)
alarms.playTestAlert(99)
tick(31000)
check('over 30 s is clamped to 30 s', !alarms.isAlertPlaying())

// 4. The long file will not prepare: fall back to the short loop, and the
//    loop keeps going even when COMPLETE never comes (the reported bug).
reset({ prepare: (p) => p.file !== 'alarm_long.mp3', complete: null })
t0 = Date.now()
alarms.playTestAlert(15)
tick(16000)
const short = plays().filter((x) => x.file === 'alarm.mp3')
check('fell back to the short file', short.length >= 1)
check('short loop restarted without COMPLETE', short.length >= 4)
check('short loop covers most of 15 s', soundCover(t0, t0 + 15000) >= 11000)
check('stopped after 15 s', !alarms.isAlertPlaying() && media.players.every((p) => p.status !== 2))

// 5. Short loop with COMPLETE: restarts on COMPLETE, as before.
reset({ prepare: true, complete: 1650 })
t0 = Date.now()
alarms.playTestAlert(10)
tick(11000)
check('short loop with COMPLETE covers 10 s', soundCover(t0, t0 + 10000) >= 9000)

// 6. Back stops it at once.
reset({ prepare: true, complete: null })
alarms.playTestAlert(20)
tick(2000)
alarms.stopAlertAudio()
const count = media.players.length
tick(5000)
check('stop ends the sound and the watchdog', !alarms.isAlertPlaying() && media.players.length === count && media.players.every((p) => p.status !== 2))

// 6b. Bip Max, 22 Dec (21:18): no player could be created and the alarm was
// silent. A broken player is replaced; a refused one is asked for again.
reset({ prepare: true, complete: null })
media.players[0].setSource = () => {
  throw new Error('player gone')
}
media.behaviour.refuse = 2
t0 = Date.now()
alarms.playTestAlert(15)
tick(16000)
check('no player at first: asked again, then it sounds', media.players.length === 2 && soundCover(t0, t0 + 15000) >= 11000)

// 7. A player that never prepares: limited retries, then silence.
reset({ prepare: 'never', complete: null })
alarms.playTestAlert(30)
tick(31000)
check('stalled prepare retried a limited number of times', media.players.length > 1 && media.players.length <= 10)
check('nothing left running', !alarms.isAlertPlaying())

// 8. A lasting low: the repeat time survives Zepp OS closing and reopening the
// app (a fresh copy of the modules on the same files).
reset({ prepare: true, complete: null })
const { setAlarms } = await import('./settings.js')
setAlarms({ low: { repeat: 15, duration: 2 } })
const low = () => zos.notes.filter((x) => x.content.indexOf('Low glucose') === 0).length
alarms.postGlucoseAlarm('hypo', 3.4)
tick(5 * 60000)
alarms.postGlucoseAlarm('hypo', 3.3)
check('one alarm for the first 5 minutes', low() === 1)
check('state is on file', JSON.parse(zos.files.get('alarmState.json')).zone === 'hypo')
const reopened = await import('./alarms.js?reopened')
reopened.postGlucoseAlarm('hypo', 3.3)
check('reopened: no early alarm', low() === 1)
tick(10 * 60000)
reopened.postGlucoseAlarm('hypo', 3.2)
check('reopened: the repeat comes on time', low() === 2)

mock.timers.reset()
console.log(n + ' alarm checks passed')
