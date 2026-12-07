/**
 * Session flow against the scripted sensor in fake-sensor.mjs.
 */

import { joinPackets, algorithmStateText, parseBackfillPackets } from './frames.js'
import { fakeSensor, hexs, makeEgv, makeRecord } from './fake-sensor.mjs'
import { setPause } from './p256.js'
import { handleAssist, SEED_BYTES } from './assist.js'
import { prepareSign } from './ecdsa.js'
import {
  backfillPoints,
  backfillWindow,
  bondLink,
  certificates,
  challengeAuth,
  CHUNK_GAP_MS,
  KEY_STAGES,
  pair,
  prepareKeys,
  readBackfill,
  readEgv
} from './flow.js'

// The watch has no BigInt. Remove it so any leftover use fails here.
delete globalThis.BigInt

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
    write(id, bytes, noResponse) {
      if (id === '3538') io.chunks.push(noResponse ? 'fast' : 'acked')
      sensor.onWrite(id, bytes, !!noResponse)
    },
    chunks: [],
    async expect(id, pred, ms) {
      await sensor.idle()
      const until = clock + ms
      while (clock < until) {
        if (sensor.hungUp) throw err('link', 'link lost')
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
    async collect(id, total, ms, stopOn) {
      await sensor.idle()
      const until = clock + ms
      const parts = []
      let got = 0
      while (got < total && clock < until) {
        if (sensor.hungUp) throw err('link', 'link lost')
        if (stopOn) {
          const q = sensor.queues[stopOn.id]
          for (let i = 0; i < q.length; i++) {
            if (stopOn.pred(q[i])) throw stopOn.error(q.splice(i, 1)[0])
          }
        }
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
    now() {
      return clock
    },
    log(text) {
      logs.push(text)
    },
    bond() {
      io.bonds++
      if (sensor.onBond) sensor.onBond()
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
  const sensor = await fakeSensor({ code: '1234' })
  const io = makeIo(sensor)
  let saved = null
  const res = await pair(io, '1234', await prepareKeys(), (k) => (saved = k))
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
  const sensor = await fakeSensor({ key, bonded: true })
  const io = makeIo(sensor)
  const st = await challengeAuth(io, key)
  check('stored key authenticates', st.authenticated && st.bonded)
  check('no pake on reconnect', !sensor.log.some((l) => l.startsWith('3535 0a')))
}

// 3. Wrong pairing code: rounds pass, the key does not.
{
  const sensor = await fakeSensor({ code: '1234' })
  const io = makeIo(sensor)
  check('wrong code is reported as code', await rejects(async () => pair(io, '4321', await prepareKeys()), 'code'))
}

// 4. Stored key the sensor no longer has.
{
  const sensor = await fakeSensor({ key: new Uint8Array(16).fill(1), bonded: true })
  const io = makeIo(sensor)
  check('stale key rejected', await rejects(() => challengeAuth(io, new Uint8Array(16).fill(2)), 'key'))
}

// 5. Sensor says not authenticated, or wants the bond dropped.
{
  const key = new Uint8Array(16).fill(3)
  // The sensor has our key (the token echo matches) and still says no: the
  // slot is refused (18:56–19:31), not the key.
  const io = makeIo(await fakeSensor({ key, authenticated: false }))
  check('refusal with a matching key is a refused slot', await rejects(() => challengeAuth(io, key), 'slot'))
  check('refusal logged in full', io.logs.some((l) => /^auth 0 bond 2 \(050002, key matches\)$/.test(l)))
  const ioWrong = makeIo(await fakeSensor({ key, authenticated: false }))
  check('refusal with another key stays a rejected key', await rejects(() => challengeAuth(ioWrong, new Uint8Array(16).fill(9)), 'key'))
  check('wrong key logged as differs', ioWrong.logs.some((l) => /key differs\)$/.test(l)))
  const io2 = makeIo(await fakeSensor({ key, bondByte: 3 }))
  check('bond 3 asks for a new pairing', await rejects(() => challengeAuth(io2, key), 'unbond'))
}

// 5b. A chunk of our round packet is lost (write without response): the
// sensor answers the next round command with 0A 03 (19:44, 21:39). The
// pairing stops at once with pakeref instead of waiting for the hang-up.
{
  for (const [lose, round] of [
    [3, 1],
    [12, 2]
  ]) {
    const sensor = await fakeSensor({ code: '1234', loseFast: lose })
    const io = makeIo(sensor)
    const start = io.now()
    let err = null
    try {
      await pair(io, '1234', await prepareKeys())
    } catch (e) {
      err = e
    }
    check('lost chunk in round ' + round + ': pakeref round ' + round, err && err.code === 'pakeref' && err.round === round && sensor.lostChunks === 1)
    check('round ' + round + ' refusal logged and quick', io.logs.includes('pake round ' + round + ' refused 0a03') && io.now() - start < 3000)
  }
  // Round 3: the sensor hangs up on the 02 after it (20:01, 21:38).
  const sensor = await fakeSensor({ code: '1234', loseFast: 20 })
  const io = makeIo(sensor)
  let err = null
  try {
    await pair(io, '1234', await prepareKeys())
  } catch (e) {
    err = e
  }
  check('lost chunk in round 3: hang-up read as pakeref round 3', err && err.code === 'pakeref' && err.round === 3 && sensor.hungUp)
  check('round 3 refusal logged', io.logs.includes('pake round 3 refused (link down after r3)'))
  // 3538 refuses writes with response (22:29: write status -1 on every
  // chunk): every chunk goes without response, CHUNK_GAP_MS apart.
  const sensorD = await fakeSensor({ code: '1234' })
  const ioD = makeIo(sensorD)
  const at = []
  const write = ioD.write
  ioD.write = (id, bytes, nr) => {
    if (id === '3538') at.push(ioD.now())
    return write(id, bytes, nr)
  }
  let drops = 2
  ioD.dropped = () => {
    const d = drops
    drops = 0
    return d
  }
  let completes = 0
  ioD.completes = () => {
    const c = completes
    completes = 0
    return c
  }
  await pair(ioD, '1234', await prepareKeys())
  check('every chunk without response', ioD.chunks.length > 24 && ioD.chunks.every((c) => c === 'fast'))
  check('chunks ' + CHUNK_GAP_MS + ' ms apart', CHUNK_GAP_MS === 70 && at[1] - at[0] === CHUNK_GAP_MS && at[7] - at[0] === 7 * CHUNK_GAP_MS)
  check('one line per packet with completes and refused', ioD.logs.includes('r1 out 8, completes 0, resent 0, refused 2') && ioD.logs.includes('r2 out 8, completes 0, resent 0, refused 0') && ioD.logs.includes('r3 out 8, completes 0, resent 0, refused 0'))
  check('without a completes counter the line says ?', io.logs.some((l) => /^r1 out 8, completes \?, resent 0, refused 0$/.test(l)))

  // With io.writeChunk (the watch): each chunk waits for its write-complete
  // callback; a chunk without one (lost) is sent again in the same packet.
  const sensorW = await fakeSensor({ code: '1234', loseFast: 5 })
  const ioW = makeIo(sensorW)
  ioW.writeChunk = async (id, bytes) => sensorW.onWrite(id, bytes, true) !== false
  const resW = await pair(ioW, '1234', await prepareKeys())
  check('writeChunk: lost chunk resent, pairing completes', sensorW.lostChunks === 1 && sensorW.proofsOk && hexs(resW.key) === hexs(sensorW.key))
  check('writeChunk: resent counted', ioW.logs.includes('r1 out 8, completes ?, resent 1, refused 0') && ioW.logs.includes('r2 out 8, completes ?, resent 0, refused 0'))
  // A chunk that never goes out: the packet is given up as pakeref.
  const sensorX = await fakeSensor({ code: '1234', loseFast: 2, loseAlways: true })
  const ioX = makeIo(sensorX)
  ioX.writeChunk = async (id, bytes) => sensorX.onWrite(id, bytes, true) !== false
  let errX = null
  try {
    await pair(ioX, '1234', await prepareKeys())
  } catch (e) {
    errX = e
  }
  check('writeChunk: unsent chunk is pakeref after 3 tries', errX && errX.code === 'pakeref' && sensorX.lostChunks === 3 && ioX.logs.includes('r1 chunk 2 not sent'))
}

// 6. Silent sensor times out instead of hanging.
{
  const io = makeIo(await fakeSensor({ key: new Uint8Array(16), silent: true }))
  check('silent sensor times out', await rejects(() => challengeAuth(io, new Uint8Array(16)), 'timeout'))
}

// 7. Stored key but not bonded: certificates alone.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = await fakeSensor({ key, bonded: false })
  const io = makeIo(sensor)
  const st = await challengeAuth(io, key)
  check('authenticated but not bonded', st.authenticated && !st.bonded)
  const res = await certificates(io)
  check('certificates bond the sensor', res.bonded && sensor.bonded && sensor.signatureOk)
}

// 8. Glucose and backfill.
{
  const now = 10_000_000
  const sensor = await fakeSensor({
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

// 9. Slots: pairing on the smart-watch slot leaves the phone slot alone.
{
  const phoneKey = new Uint8Array(16).fill(7)
  const sensor = await fakeSensor({ code: '1234', key: phoneKey, bonded: true, keySlot: 2, finish: '01' })
  const io = makeIo(sensor)
  const res = await pair(io, '1234', await prepareKeys(), null, 3)
  check('auth request carries slot 03', sensor.log.some((l) => /^3535 02[0-9a-f]{16}03$/.test(l)))
  check('slot 03 paired with the new key', hexs(sensor.keyFor(3)) === hexs(res.key) && sensor.bonded)
  check('slot 02 key untouched', hexs(sensor.keyFor(2)) === hexs(phoneKey))
  check('certificate phase 2 sent', sensor.certPhase2)
  check('06 01 finishes without 07', !sensor.log.some((l) => l === '3535 07'))
  check('06 01 logged', io.logs.includes('keep-alive 0601'))
}

// 10. Older finish: 06 00, then 07 and 08 01.
{
  const sensor = await fakeSensor({ code: '1234', finish: '00' })
  const io = makeIo(sensor)
  await pair(io, '1234', await prepareKeys(), null, 3)
  check('06 00 sends 07', sensor.log.some((l) => l === '3535 07') && sensor.bonded)
}

// 11. A token echo that differs is logged; the 05 status decides.
{
  const key = new Uint8Array(16).fill(5)
  const io = makeIo(await fakeSensor({ key, bonded: true, badEcho: true }))
  const st = await challengeAuth(io, key, 3)
  check('echo mismatch with a good 05 passes', st.authenticated && io.logs.includes('token echo differs'))
}

// 11b. Key stages survive a restart: a resumed run reuses what was stored.
{
  const stages = []
  const full = await prepareKeys(null, (saved, done) => stages.push({ saved, done }))
  check('four key stages reported', stages.length === KEY_STAGES && stages[3].done === KEY_STAGES)
  const afterTwo = stages[1].saved
  check('stage 2 stores both key pairs, no rounds', afterTwo.aPriv && afterTwo.bPub && !afterTwo.r1 && !afterTwo.r2)
  const resumed = await prepareKeys(afterTwo)
  check('resume keeps key pair A', hexs(resumed.r1.bytes.subarray(0, 64)) === hexs(full.r1.bytes.subarray(0, 64)))
  check('resume keeps key pair B', hexs(resumed.r2.bytes.subarray(0, 64)) === hexs(full.r2.bytes.subarray(0, 64)))
  const again = await prepareKeys(stages[3].saved)
  check('complete stages are reused as they are', hexs(again.r1.bytes) === hexs(full.r1.bytes) && hexs(again.r2.bytes) === hexs(full.r2.bytes))
  const sensor = await fakeSensor({ code: '1234' })
  const res = await pair(makeIo(sensor), '1234', resumed, null, 3)
  check('resumed keys pair', hexs(res.key) === hexs(sensor.key) && sensor.proofsOk)
  check('key pair B secret is 128 bits', /^0{32}[0-9a-f]{32}$/.test(full ? stages[3].saved.bPriv : ''))
  const old = Object.assign({}, stages[3].saved)
  delete old.v
  const rebuilt = []
  await prepareKeys(old, (s, done) => rebuilt.push(done))
  check('stored keys from an older build are rebuilt', rebuilt.length === KEY_STAGES)
}

// 11d. Stage timings name their pauses; a stage cut short still logs.
{
  const io = makeIo(await fakeSensor({ code: '1234' }))
  await pair(io, '1234', await prepareKeys(), null, 3)
  check('round 1-2 time logged', io.logs.some((l) => /^rounds 1-2 \d+ ms$/.test(l)))
  check('r3 time with pauses', io.logs.some((l) => /^r3 \d+ ms \(pauses \d+, \d+ ms\)$/.test(l)))
  const io2 = makeIo(await fakeSensor({ code: '1234' }))
  const write = io2.write
  let r3Writes = 0
  io2.write = (id, bytes, nr) => {
    // Drop the link when the watch asks for round 3.
    if (id === '3535' && bytes[0] === 0x0a && bytes[1] === 0x02 && ++r3Writes) throw Object.assign(new Error('link lost'), { code: 'link' })
    return write(id, bytes, nr)
  }
  await rejects(async () => pair(io2, '1234', await prepareKeys(), null, 3), 'link')
  check('round 3 asked for before ours is computed', !io2.logs.some((l) => /^r3 /.test(l)) && r3Writes === 1)
  // The link drops during the round 3 maths: the pause hook ends it.
  const io3 = makeIo(await fakeSensor({ code: '1234' }))
  const keys3 = await prepareKeys()
  let armed = false
  const log3 = io3.log
  io3.log = (text) => {
    if (/^sensor rounds/.test(text)) armed = true
    log3(text)
  }
  setPause(async () => {
    if (armed) throw Object.assign(new Error('link lost'), { code: 'link' })
  }, 0)
  const cut = await rejects(() => pair(io3, '1234', keys3, null, 3, { checkProofs: false }), 'link')
  setPause(null)
  check('r3 cut short is logged', cut && io3.logs.some((l) => /^r3 cut \d+ ms/.test(l)))
}

// 11c. Without the sensor proof checks pairing still derives the key.
{
  const sensor = await fakeSensor({ code: '1234' })
  const io = makeIo(sensor)
  const res = await pair(io, '1234', await prepareKeys(), null, 3, { checkProofs: false })
  check('pairing without proof checks', hexs(res.key) === hexs(sensor.key) && sensor.bonded)
  check('no proof check timings logged', !io.logs.some((l) => /^check r/.test(l)))
}

// 11e. Phone help (assist.js): keys, round 3 and the key from the side service.
{
  const seed = hexs(Uint8Array.from({ length: SEED_BYTES }, (_, i) => i))
  const fromPhone = await handleAssist('DEX_KEYS', { seed: seed })
  check('phone builds complete keys', fromPhone.keys && fromPhone.keys.r2 && fromPhone.keys.v === 2)
  const rebuilt = []
  const keys = await prepareKeys(fromPhone.keys, (st, done) => rebuilt.push(done))
  check('phone keys need no stage on the watch', rebuilt.length === 0)
  check('phone key pair B is short', /^0{32}/.test(fromPhone.keys.bPriv))
  const again = await handleAssist('DEX_KEYS', { seed: seed })
  check('same seed, different keys (phone randomness mixed in)', again.keys.aPriv !== fromPhone.keys.aPriv)

  const sensor = await fakeSensor({ code: '1234' })
  const io = makeIo(sensor)
  let committed = 0
  const calls = []
  const res = await pair(io, '1234', keys, null, 3, {
    checkProofs: false,
    solve: (p) => {
      calls.push(p)
      return handleAssist('DEX_SOLVE', p)
    },
    onCommit: () => committed++
  })
  check('phone solve pairs with the sensor', hexs(res.key) === hexs(sensor.key) && sensor.bonded)
  check('phone solve logged, no local r3', io.logs.some((l) => /^solve phone \d+ ms$/.test(l)) && !io.logs.some((l) => /^r3 \d+ ms/.test(l)))
  check('solve asked once, commit once', calls.length === 1 && committed === 1)
  check('sensor round fingerprints logged', io.logs.some((l) => /^sensor rounds [0-9a-f]{8} [0-9a-f]{8} [0-9a-f]{8}$/.test(l)))
  check('phone gets no pairing secret beyond key pair B', Object.keys(calls[0]).sort().join() === 'aPub,b3,bPriv,code,x3,x4')

  const sensor2 = await fakeSensor({ code: '1234' })
  const io2 = makeIo(sensor2)
  const res2 = await pair(io2, '1234', await prepareKeys(), null, 3, {
    checkProofs: false,
    solve: async () => ({ error: 'shake timeout' })
  })
  check('failed solve falls back to the watch', hexs(res2.key) === hexs(sensor2.key) && io2.logs.some((l) => /^solve phone failed \d+ ms: shake timeout$/.test(l)))

  const io3 = makeIo(await fakeSensor({ code: '1234' }))
  const w3 = io3.write
  io3.write = (id, bytes, nr) => {
    if (id === '3535' && bytes[0] === 0x0a && bytes[1] === 0x02) throw Object.assign(new Error('link lost'), { code: 'link' })
    return w3(id, bytes, nr)
  }
  let committed3 = 0
  await rejects(async () => pair(io3, '1234', keys, null, 3, { checkProofs: false, onCommit: () => committed3++ }), 'link')
  check('a link lost before round 3 keeps the keys', committed3 === 0)

  const bad = await handleAssist('DEX_SOLVE', { aPub: 'zz' })
  check('bad solve params reply an error', typeof bad.error === 'string' && !bad.r3)
  check('ping answers', (await handleAssist('DEX_PING')).ok === true)
  const signed = await handleAssist('DEX_SIGN', { seed: seed })
  check('phone prepares a signing nonce', signed.sign && signed.sign.r.length === 64 && signed.sign.kInv.length === 64)
}

// 11f. Certificates sign with a prepared nonce, taken once.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = await fakeSensor({ key, bonded: false })
  const io = makeIo(sensor)
  await challengeAuth(io, key)
  let taken = 0
  const pre = await prepareSign()
  const res = await certificates(io, () => {
    taken++
    return pre
  })
  check('prepared nonce signs the certificate step', res.bonded && sensor.signatureOk && taken === 1 && io.logs.some((l) => /^sign prepared /.test(l)))
}

// 11g. No 08 01 (sensor already bonded): proof accepted, not bonded; onOwned fires.
{
  const key = new Uint8Array(16).fill(4)
  const io = makeIo(await fakeSensor({ key, bonded: false, noBondReply: true }))
  await challengeAuth(io, key)
  const res = await certificates(io)
  check('no 08 01: proof without bond', res.proof === true && res.bonded === false && io.logs.includes('no bond reply'))
  const sensor = await fakeSensor({ code: '1234', noBondReply: true })
  let owned = 0
  await pair(makeIo(sensor), '1234', await prepareKeys(), null, 3, { checkProofs: false, onOwned: () => owned++ })
  check('pairing reports ownership on an accepted proof', owned === 1)
}

// 11h. bondLink: 07 first, then the OS bond, then 08 01.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = await fakeSensor({ key, bonded: false, bondAfter07: true })
  const io = makeIo(sensor)
  await challengeAuth(io, key)
  let asked = 0
  const res = await bondLink(io, { onAsk: () => asked++ })
  check('bond asked after 07 is answered with 08 01', res.bonded && sensor.bondCalls.join() === 'after 07' && sensor.bonded)
  check('07 reply logged', io.logs.includes('bond 07 → 0700') && io.logs.some((l) => /^mstPair true \+\d+ms$/.test(l)))
  check('user prompt hook runs once', asked === 1)
  const io2 = makeIo(await fakeSensor({ key, bonded: false, noBondReply: true }))
  const res2 = await bondLink(io2)
  check('no 08 01 is not bonded', res2.bonded === false && io2.logs.includes('no bond reply'))
  const s3 = await fakeSensor({ key, bonded: false, finish: '01' })
  const io3 = makeIo(s3)
  await challengeAuth(io3, key)
  const res3 = await bondLink(io3)
  check('06 01 needs no 07 and still asks for the OS bond', res3.bonded && !s3.log.includes('3535 07') && io3.bonds === 1)
}

// 11i. Certificate timing and refusals; the second bond request.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = await fakeSensor({ key, bonded: false })
  const io = makeIo(sensor)
  await challengeAuth(io, key)
  await certificates(io, null, { notBefore: Date.now() + 5000 })
  check('certificates wait for notBefore', io.logs.some((l) => /^cert wait \d+ ms$/.test(l)))

  const s2 = await fakeSensor({ key, bonded: false, refuseCert: 1 })
  const io2 = makeIo(s2)
  await challengeAuth(io2, key)
  let err = null
  try {
    await certificates(io2)
  } catch (e) {
    err = e
  }
  check('0b0f stops the exchange with code cert', err && err.code === 'cert' && err.message === 'cert 1 refused 0f')
  check('no 07 after a refused certificate', !s2.log.includes('3535 07'))

  const s3 = await fakeSensor({ key, bonded: false, refuse07: true })
  const io3 = makeIo(s3)
  await challengeAuth(io3, key)
  const r3 = await bondLink(io3)
  check('07 0f returns refused without asking for a bond', r3.refused && !r3.bonded && io3.bonds === 0)

  const s4 = await fakeSensor({ key, bonded: false, bondAfter07: true, bondOnCall: 2 })
  const io4 = makeIo(s4)
  await challengeAuth(io4, key)
  let attention = 0
  const r4 = await bondLink(io4, { onAttention: () => attention++ })
  check('second request inside the window bonds', r4.bonded && s4.bondCalls.join() === 'after 07,after 07' && attention === 1)
  check('second request logged', io4.logs.some((l) => /^mstPair true again \+\d+ms$/.test(l)))

  const s5 = await fakeSensor({ key, bonded: false, bondAfter07: true })
  const io5 = makeIo(s5)
  await challengeAuth(io5, key)
  const r5 = await bondLink(io5, { bondFirst: true })
  check('bondFirst asks before 07', s5.bondCalls[0] === 'before 07' && io5.logs.includes('mstPair true before 07'))
  check('bondFirst never asks a second time', !r5.bonded && s5.bondCalls.length === 1)

  // The live ONE+: bonds only when mstPair came before 07 (19:45); asked
  // after 07 00 it never bonds (11:22, on a watch without any bond).
  const s6 = await fakeSensor({ key, bonded: false, needBondFirst: true })
  const io6 = makeIo(s6)
  await challengeAuth(io6, key)
  const r6 = await bondLink(io6, { bondFirst: true })
  check('19:45 order bonds with one request', r6.bonded && s6.bondCalls.join() === 'before 07' && !s6.lateBond)
  const order = io6.logs.indexOf('mstPair true before 07') < io6.logs.findIndex((l) => l.startsWith('bond 07 → 0700'))
  check('mstPair logged before the 07 reply', order)

  const s7 = await fakeSensor({ key, bonded: false, needBondFirst: true })
  const io7 = makeIo(s7)
  await challengeAuth(io7, key)
  const r7 = await bondLink(io7)
  check('07 first never bonds on the live sensor', !r7.bonded && s7.lateBond)

  const s8 = await fakeSensor({ key, bonded: false, needBondFirst: true, staleBond: true })
  const io8 = makeIo(s8)
  await challengeAuth(io8, key)
  const r8 = await bondLink(io8, { bondFirst: true })
  check('stale bond: 07 stall logged', !r8.bonded && io8.logs.includes('07 stalled after mstPair: watch holds an old bond'))
  check('stale bond: reported as stale', r8.stale === true)

  // The 3534 probe, only for an address the watch has bonded: after the
  // reconnect's delay, never a 07 (10:26: a 07 made the sensor drop a
  // shared bond; 12:01: a 3534 write right after mstPair broke a clean one).
  const probeIo = async (sts) => {
    const s = await fakeSensor({ key, bonded: false, needBondFirst: true })
    const io = makeIo(s)
    await challengeAuth(io, key)
    const asked = []
    const list = sts.slice()
    io.probeControl = async (ms) => {
      asked.push({ at: io.now(), ms })
      return list.length ? list.shift() : 5
    }
    return { s, io, asked }
  }
  const sentBond = (x) => x.s.log.some((l) => /^3535 07/.test(l))
  const p1 = await probeIo([0])
  const t1 = p1.io.now()
  const rp1 = await bondLink(p1.io, { bondFirst: true, probe: { delayMs: 2000, ms: 2500 } })
  check('probe on: bonded and kept, no 07', rp1.bonded && rp1.kept && !sentBond(p1) && p1.io.logs.includes('3534 probe st 0'))
  check('probe waits the delay before the write', p1.asked.length === 1 && p1.asked[0].at - t1 >= 2000)
  const p2 = await probeIo([5, 0])
  const rp2 = await bondLink(p2.io, { bondFirst: true, probe: { delayMs: 2000, ms: 2500 } })
  check('a quick refusal is tried once more', rp2.kept && p2.asked.length === 2 && !sentBond(p2))
  const p3 = await probeIo([5, 5])
  const rp3 = await bondLink(p3.io, { bondFirst: true, probe: { delayMs: 2000, ms: 2500 } })
  check('refused twice: stale, no 07', !rp3.bonded && rp3.stale && p3.asked.length === 2 && !sentBond(p3))
  const p4 = await probeIo([-1])
  const rp4 = await bondLink(p4.io, { bondFirst: true, probe: { delayMs: 2000, ms: 2500 } })
  check('unanswered: stale at once, no retry, no 07', rp4.stale && p4.asked.length === 1 && !sentBond(p4))
  const p5 = await probeIo([0])
  const rp5 = await bondLink(p5.io, { bondFirst: true })
  check('no probe option: probe not asked, 07 right after mstPair', rp5.bonded && p5.asked.length === 0 && p5.io.logs.indexOf('mstPair true before 07') + 1 === p5.io.logs.findIndex((l) => l.startsWith('bond 07 → 0700')))
}

// 11j. Bond step: alert at the first mstPair; without a popup a second
// mstPair after 2 s; 08 01 waited for up to about 20 s after 07.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = await fakeSensor({ key, bonded: false, noBondReply: true })
  const io = makeIo(sensor)
  await challengeAuth(io, key)
  const waits08 = []
  const expect = io.expect
  io.expect = (id, pred, ms) => {
    if (pred && pred(Uint8Array.from([0x08, 0x01]))) waits08.push(ms)
    return expect(id, pred, ms)
  }
  let attention = 0
  let attentionAtBonds = -1
  await bondLink(io, {
    onAttention: () => {
      attention++
      attentionAtBonds = io.bonds
    }
  })
  check('alert at the first mstPair, after 07', attention === 1 && attentionAtBonds === 1 && sensor.log.indexOf('3535 07') >= 0)
  check('no popup: second mstPair after 2 s of 250 ms steps', io.bonds === 2 && waits08.slice(0, 8).every((ms) => ms === 250))
  const total = waits08.reduce((a, b) => a + b, 0)
  check('08 01 waited for about 20 s in all', total >= 19000 && total <= 21000)

  const io2 = makeIo(await fakeSensor({ key, bonded: false, noBondReply: true }))
  await challengeAuth(io2, key)
  const expect2 = io2.expect
  io2.expect = (id, pred, ms) => {
    if (pred && pred(Uint8Array.from([0x08, 0x01]))) return Promise.reject(Object.assign(new Error('link lost'), { code: 'link' }))
    return expect2(id, pred, ms)
  }
  check('link drop while waiting for 08 ends the step', await rejects(() => bondLink(io2), 'link'))
  check('link drop logged', io2.logs.includes('link down while waiting for 08 01'))
}

// 11k. The race from 23:55: the popup comes up after the first mstPair and
// the user accepts it. No second mstPair; the wait goes on after the popup.
{
  const key = new Uint8Array(16).fill(4)
  const sensor = await fakeSensor({ key, bonded: false, noBondReply: true })
  const io = makeIo(sensor)
  await challengeAuth(io, key)
  // The popup opens 200 ms after the first mstPair and closes 1.4 s later.
  let shownAt = 0
  const bond = io.bond
  io.bond = () => {
    if (!shownAt) shownAt = io.now() + 200
    return bond()
  }
  const popup = {
    isOpen: () => shownAt > 0 && io.now() >= shownAt && io.now() < shownAt + 1400,
    shownAt: () => (shownAt && io.now() >= shownAt ? shownAt : 0)
  }
  const waits08 = []
  const expect = io.expect
  io.expect = (id, pred, ms) => {
    if (pred && pred(Uint8Array.from([0x08, 0x01]))) waits08.push(ms)
    return expect(id, pred, ms)
  }
  await bondLink(io, { popup })
  check('popup up: exactly one mstPair', io.bonds === 1)
  check('popup shown and closed are logged', io.logs.some((l) => /^popup shown \+\d+ms$/.test(l)) && io.logs.some((l) => /^popup closed \+\d+ms$/.test(l)))
  const total = waits08.reduce((a, b) => a + b, 0)
  check('after the popup closes, 15 s more for 08 01', total >= 16000)
}

// 12. Parsers.
check('partial packet keeps the good records', parseBackfillPackets([makeRecord(1, 100), Uint8Array.from([1, 2, 3])]).length === 1)
check('warm-up text', algorithmStateText(2) === 'Sensor warming up')
check('ok state has no text', algorithmStateText(6) === '')
check('failed state text', algorithmStateText(25) === 'Sensor failed')

console.log(n, 'flow checks')
