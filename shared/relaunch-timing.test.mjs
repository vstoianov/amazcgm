import {
  DEX_PERIOD_MS,
  SIGNAL_COOLDOWN_MS,
  nextBroadcastIn,
  relaunchDelayS,
  serviceRelaunchDelayS,
  relaunchPending,
  signalDue,
  dexSignalDue,
  tickStartDue
} from './relaunch-timing.js'

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

// 11 Dec: adverts at hh:m1:03 and hh:m6:03, a phase of 63 s in the 5-minute period.
const PHASE = 63000
const base = Date.UTC(2026, 11, 11, 12, 0, 0) // 12:00:00, a period start
const at = (m, s) => base + m * 60000 + s * 1000

check('next advert from 12:00:00 is 12:01:03', nextBroadcastIn(at(0, 0), PHASE) === 63000)
check('just after an advert the next is a period later', nextBroadcastIn(at(1, 4), PHASE) === DEX_PERIOD_MS - 1000)
check('at the advert itself the next is a period later', nextBroadcastIn(at(1, 3), PHASE) === DEX_PERIOD_MS)
check('unknown phase', nextBroadcastIn(at(0, 0), -1) === -1 && nextBroadcastIn(at(0, 0), DEX_PERIOD_MS) === -1)

// The page closes at 12:08:30: its alarm opens it 15 s before 12:11:03.
check('page alarm opens 15 s before the advert', relaunchDelayS(at(8, 30), PHASE) === 138)
// Closed 10 s before the advert: opening at once still reaches it.
check('close to the advert: open at once', relaunchDelayS(at(10, 53), PHASE) === 2)
// Closed 3 s before the advert: too late, the next one.
check('too close: the advert after it', relaunchDelayS(at(11, 0), PHASE) === 288)
check('page alarm needs a phase', relaunchDelayS(at(0, 0), -1) === -1)

// The service ticks at hh:mm:00. 12:10:00 is 63 s before 12:11:03: open at 12:10:48.
check('service tick 63 s before: alarm in 48 s', serviceRelaunchDelayS(at(10, 0), PHASE) === 48)
// The 12:11:04 relaunch of the log: 1 s after the advert, no relaunch now.
check('service tick after the advert: wait', serviceRelaunchDelayS(at(11, 0), PHASE) === -1)
check('service tick 3 min before: wait', serviceRelaunchDelayS(at(8, 0), PHASE) === -1)
{
  // Exactly one per-minute tick per period acts, whatever the seconds offset.
  for (let off = 0; off < 60; off += 7) {
    let hits = 0
    for (let m = 0; m < 5; m++) if (serviceRelaunchDelayS(at(m, off), PHASE) >= 0) hits++
    if (hits !== 1) throw new Error('ticks at +' + off + 's: ' + hits + ' hits')
  }
  check('exactly one service tick per advert acts', true)
}
check('service relaunch needs a phase', serviceRelaunchDelayS(at(10, 0), -1) === -1)

check('alarm due in 50 s is pending within 90 s', relaunchPending(at(0, 0), at(0, 50), 90000))
check('alarm due in 3 min is not pending within 90 s', !relaunchPending(at(0, 0), at(3, 0), 90000))
check('alarm fired 20 s ago still counts', relaunchPending(at(0, 20), at(0, 0), 90000))
check('alarm fired 2 min ago is over', !relaunchPending(at(2, 0), at(0, 0), 90000))
check('no alarm', !relaunchPending(at(0, 0), 0, 90000))

check('first notification is due', signalDue(at(0, 0), 0))
check('not again within 10 minutes', !signalDue(at(9, 59), at(0, 0)))
check('again after 10 minutes', signalDue(at(0, 0) + SIGNAL_COOLDOWN_MS, at(0, 0)))
check('a clock moved back does not silence it', signalDue(at(0, 0), at(30, 0)))

// 11 Dec evening: adverts at hh:m1:02 / hh:m6:02 (phase 62 s). After a reading
// at 12:01:07 the timer is due at 12:05:52; with the screen off it fires late.
{
  const P = 62000
  const due = at(5, 52)
  check('tick at 12:05:00 (62 s before): wait for the next tick', !tickStartDue(at(5, 0), P, due))
  check('tick at 12:06:00.9 (1.1 s before): start', tickStartDue(at(6, 0) + 900, P, due))
  check('tick at 12:06:00.0 (2 s before): start', tickStartDue(at(6, 0), P, due))
  check('tick after the advert: no start', !tickStartDue(at(7, 0), P, due))
  check('tick 3 min before: no start', !tickStartDue(at(3, 0), P, due))
  // A phase of 30 s: the last tick 1 s or more before is hh:m0:00.
  check('phase 30 s starts at hh:m0:00', tickStartDue(at(5, 0), 30000, at(5, 20)))
  // The phone retry is due after the advert: leave it.
  check('a wait past the advert is not cut short', !tickStartDue(at(6, 0), P, at(6, 40)))
  check('no planned wake: no start', !tickStartDue(at(6, 0), P, 0))
  check('unknown phase: no start', !tickStartDue(at(6, 0), -1, due))
  // Whatever the ticks' offset, the first tick that starts (the session is
  // busy after it) is 1–61 s before the advert at 12:06:02.
  for (let off = 0; off < 60; off += 0.3) {
    let lead = -1
    for (let m = 2; m <= 6 && lead < 0; m++) {
      const now = at(m, 0) + Math.round(off * 1000)
      if (now >= at(6, 2)) break
      if (tickStartDue(now, P, now + 1000)) lead = at(6, 2) - now
    }
    if (!(lead >= 1000 && lead <= 61000)) throw new Error('ticks at +' + off + 's: lead ' + lead)
  }
  check('the first starting tick is 1–61 s before the advert', true)
}

// 22 Dec: "No glucose" came every minute. Dexcom: once per missed reading
// (every 5 min), in the 2 minutes after the advert (phase 176 s: hh:m2:56).
{
  const P = 176000
  check('dex signal: first, 64 s after the advert', dexSignalDue(at(4, 0), 0, P))
  check('dex signal: not 4 s after the advert (its try still runs)', !dexSignalDue(at(3, 0), 0, P))
  check('dex signal: not between adverts', !dexSignalDue(at(6, 0), 0, P))
  check('dex signal: not twice for one reading', !dexSignalDue(at(4, 0) + 60000, at(4, 0), P))
  check('dex signal: again for the next missed reading', dexSignalDue(at(9, 0), at(4, 0), P))
  check('dex signal: unknown phase keeps 10 minutes', !dexSignalDue(at(9, 0), at(4, 0), -1) && dexSignalDue(at(14, 0), at(4, 0), -1))
}

console.log(n + ' relaunch timing checks passed')
