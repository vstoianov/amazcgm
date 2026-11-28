/**
 * Session flow against the scripted sensor in fake-sensor.mjs.
 */

import { joinPackets, algorithmStateText, parseBackfillPackets } from './frames.js'
import { fakeSensor, hexs, makeEgv, makeRecord } from './fake-sensor.mjs'
import {
  backfillPoints,
  backfillWindow,
  certificates,
  challengeAuth,
  pair,
  prepareKeys,
  readBackfill,
  readEgv
} from './flow.js'

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

/** io over the fake with a virtual clock, so timeouts cost no real time. */
function makeIo(sensor) {
  let clock = 0
  const logs = []
  const err = (code, msg) => Object.assign(new Error(msg), { code })
  const io = {
    logs,
    bonds: 0,
    write(id, bytes) {
      sensor.onWrite(id, bytes)
    },
    async expect(id, pred, ms) {
      const until = clock + ms
      while (clock < until) {
        const q = sensor.queues[id]
        while (q.length) {
          const b = q.shift()
          if (!pred || pred(b)) return b
        }
        clock += 10
        await null
      }
      throw err('timeout', 'no reply on ' + id)
    },
    async collect(id, total, ms) {
      const until = clock + ms
      const parts = []
      let got = 0
      while (got < total && clock < until) {
        const b = sensor.queues[id].shift()
        if (b) {
          parts.push(b)
          got += b.length
        } else {
          clock += 10
          await null
        }
      }
      if (got < total) throw err('timeout', 'short ' + id)
      return joinPackets(parts).subarray(0, total)
    },
    drain(id) {
      return sensor.queues[id].splice(0)
    },
    clear() {
      for (const k of Object.keys(sensor.queues)) sensor.queues[k].length = 0
    },
    async sleep(ms) {
      clock += ms
    },
    log(text) {
      logs.push(text)
    },
    bond() {
      io.bonds++
      return true
    }
  }
  return io
}

async function rejects(fn, code) {
  try {
    await fn()
  } catch (e) {
    return e.code === code
  }
  return false
}

// 1. First contact: J-PAKE, auth, certificates, bond.
{
  const sensor = fakeSensor({ code: '1234' })
  const io = makeIo(sensor)
  let saved = null
  const res = await pair(io, '1234', prepareKeys(), (k) => (saved = k))
  check('pairing proofs verify on the sensor', sensor.proofsOk)
  check('both sides share the key', hexs(res.key) === hexs(sensor.key))
  check('key handed over before certificates', saved && hexs(saved) === hexs(res.key))
  check('sensor verified our signature', sensor.signatureOk)
  check('bond requested', sensor.bonded && io.bonds === 1)
  check('bond reply logged', io.logs.some((l) => l === 'bond reply 0801'))
  check('no 01 00 written', !sensor.log.some((l) => l === '3535 0100'))
}

// 2. Reconnect with a stored key: no J-PAKE, no certificates.
{
  const key = Uint8Array.from({ length: 16 }, (_, i) => i)
  const sensor = fakeSensor({ key, bonded: true })
  const io = makeIo(sensor)
  const st = await challengeAuth(io, key)
  check('stored key authenticates', st.authenticated && st.bonded)
  check('no pake on reconnect', !sensor.log.some((l) => l.startsWith('3535 0a')))
}

// 3. Wrong pairing code: rounds pass, the key does not.
{
  const sensor = fakeSensor({ code: '1234' })
  const io = makeIo(sensor)
  check('wrong code is reported as code', await rejects(() => pair(io, '4321', prepareKeys()), 'code'))
}

// 4. Stored key the sensor no longer has.
{
  const sensor = fakeSensor({ key: new Uint8Array(16).fill(1), bonded: true })
  const io = makeIo(sensor)
  check('stale key rejected', await rejects(() => challengeAuth(io, new Uint8Array(16).fill(2)), 'key'))
}

// 5. Sensor says not authenticated, or wants the bond dropped.
{
  const key = new Uint8Array(16).fill(3)
  const io = makeIo(fakeSensor({ key, authenticated: false }))
  check('unauthenticated status', await rejects(() => challengeAuth(io, key), 'unauth'))
  const io2 = makeIo(fakeSensor({ key, bondByte: 3 }))
  check('bond 3 asks for a new pairing', await rejects(() => challengeAuth(io2, key), 'unbond'))
}

// 6. Silent sensor times out instead of hanging.
{
  const io = makeIo(fakeSensor({ key: new Uint8Array(16), silent: true }))
  check('silent sensor times out', await rejects(() => challengeAuth(io, new Uint8Array(16)), 'timeout'))
}

// 7. Stored key but not bonded: certificates alone.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = fakeSensor({ key, bonded: false })
  const io = makeIo(sensor)
  const st = await challengeAuth(io, key)
  check('authenticated but not bonded', st.authenticated && !st.bonded)
  const res = await certificates(io)
  check('certificates bond the sensor', res.bonded && sensor.bonded && sensor.signatureOk)
}

// 8. Glucose and backfill.
{
  const now = 10_000_000
  const sensor = fakeSensor({
    key: new Uint8Array(16),
    bonded: true,
    egv: makeEgv({ txTime: 3000, seq: 12, age: 10, glucose: 120 }),
    backfill: [joinPackets([makeRecord(2400, 110), makeRecord(2700, 115)]), makeRecord(2100, 0xffff)]
  })
  const io = makeIo(sensor)
  const egv = await readEgv(io)
  check('egv read', egv.glucose === 120 && egv.sequence === 12 && egv.txTime === 3000)
  const win = backfillWindow({ lastSequence: 9, lastTxTime: 2100 }, egv)
  check('backfill window', win && win.start === 2101 && win.end === 2999)
  check('no backfill without a gap', backfillWindow({ lastSequence: 11, lastTxTime: 2700 }, egv) === null)
  check('no backfill on first read', backfillWindow({ lastSequence: 0, lastTxTime: 0 }, egv) === null)
  check('no backfill after a restart', backfillWindow({ lastSequence: 400, lastTxTime: 90000 }, egv) === null)
  const recs = await readBackfill(io, win.start, win.end)
  check('backfill records per packet', recs.length === 3)
  const pts = backfillPoints(recs, egv, now, 18.016)
  check('backfill skips empty values', pts.length === 2)
  check('backfill timestamps', pts[0].at === now - 600 * 1000 && pts[1].at === now - 300 * 1000)
}

// 9. Parsers.
check('partial packet keeps the good records', parseBackfillPackets([makeRecord(1, 100), Uint8Array.from([1, 2, 3])]).length === 1)
check('warm-up text', algorithmStateText(2) === 'Sensor warming up')
check('ok state has no text', algorithmStateText(6) === '')
check('failed state text', algorithmStateText(25) === 'Sensor failed')

console.log(n, 'flow checks')
