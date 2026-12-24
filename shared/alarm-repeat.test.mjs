/** Low and high alarms: the first one, repeats, and what the service adds. */
import { register } from 'node:module'

register('./dexcom/test-mocks/hooks.mjs', import.meta.url)
const { alarmDue, serviceAlarmDue, clampAlarmRepeat, stepAlarmRepeatMin, ALARM_REPEAT_STEPS } = await import('./alarm-repeat.js')

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}
const MIN = 60000
const T0 = 1_000_000_000_000

/** Feeds [minute, zone] readings; returns the minutes that alarmed. */
function run(readings, repeat) {
  let state = null
  const out = []
  for (const [m, zone] of readings) {
    const r = alarmDue(state, zone, repeat, T0 + m * MIN)
    state = r.state
    if (r.due) out.push(m)
  }
  return out
}
const every = (step, to, zone, jitter = []) => {
  const out = []
  for (let m = 0, i = 0; m <= to; m += step, i++) out.push([m + (jitter[i % jitter.length] || 0), zone])
  return out
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

check('Libre, 15 min', same(run(every(1, 46, 'hypo'), 15), [0, 15, 30, 45]))
check('ONE+, 15 min', same(run(every(5, 45, 'hypo'), 15), [0, 15, 30, 45]))
check('ONE+, 5 min: every reading', run(every(5, 45, 'hypo'), 5).length === 10)
const early = run(every(5, 45, 'hypo', [0.1, -0.1, 0.05, -0.1]), 15)
check('ONE+ readings a few seconds early or late', same(early.map(Math.round), [0, 15, 30, 45]))
check('Libre, 5 min does not come a minute early', same(run(every(1, 11, 'hyper'), 5), [0, 5, 10]))
check('Off: one alarm in 4 hours', same(run(every(5, 240, 'hyper'), 0), [0]))
check('a missed broadcast delays the repeat to the next reading', same(run([[0, 'hypo'], [5, 'hypo'], [15, 'hypo']], 10), [0, 15]))
check('in range, then low again: at once', same(run([[0, 'hypo'], [5, 'ok'], [10, 'hypo'], [15, 'hypo']], 60), [0, 10]))
check('the same with Off', same(run([[0, 'hypo'], [5, 'ok'], [10, 'hypo'], [15, 'hypo']], 0), [0, 10]))
check('low straight to high: at once', same(run([[0, 'hypo'], [0.5, 'hyper'], [5, 'hyper']], 60), [0, 0.5]))
check('no second alarm within 60 s at the limit', same(run([[0, 'hypo'], [0.3, 'ok'], [0.6, 'hypo']], 15), [0]))
check('over 30 min without a reading: a new alarm, also with Off', same(run([[0, 'hypo'], [31, 'hypo']], 0), [0, 31]))
check('a clock set back does not silence the alarm', same(run([[0, 'hypo'], [-120, 'hypo'], [-115, 'hypo']], 60), [0, -120]))

check('stepper goes through all choices', (() => {
  const seen = [0]
  for (let r = 0; r < 120; ) seen.push((r = stepAlarmRepeatMin(r, 1)))
  return same(seen, ALARM_REPEAT_STEPS)
})())
check('stepper stops at both ends', stepAlarmRepeatMin(120, 1) === 120 && stepAlarmRepeatMin(0, -1) === 0)
check('missing repeat: the default', clampAlarmRepeat(undefined, 15) === 15 && clampAlarmRepeat(null, 60) === 60)
check('Off is kept, odd values go to the nearest', clampAlarmRepeat(0, 15) === 0 && clampAlarmRepeat(17, 15) === 15 && clampAlarmRepeat(999, 15) === 120)

const page = { zone: 'hypo', last: 'hypo', at: T0, seenAt: T0, n: 1 }
const none = { zone: 'ok', at: 0 }
const svc = (p, s, rep, m, zone = 'hypo') => serviceAlarmDue(p, s, zone, rep, T0 + m * MIN, 5 * MIN)
check('service: quiet while the app is on time', !svc(page, none, 5, 5) && !svc(page, none, 5, 10))
check('service: speaks when the app missed the repeat', svc(page, none, 5, 10.6))
check('service: quiet with Off', !svc(page, none, 0, 20))
check('service: speaks when the app never alarmed', svc(null, none, 15, 0) && svc(page, none, 15, 1, 'hyper'))
check('service: not again on every tick', !svc(null, { zone: 'hypo', at: T0 }, 15, 1) && !svc(null, { zone: 'hypo', at: T0 }, 0, 20))
check('service: in range is quiet', !svc(null, none, 15, 0, 'ok'))

console.log(n + ' alarm repeat checks passed')
