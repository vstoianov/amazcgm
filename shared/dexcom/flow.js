/**
 * Dexcom ONE+ / G7 protocol steps, independent of the BLE stack.
 *
 * Every step talks to the sensor through `io`:
 *   write(id, bytes, noResponse)  id is '3534' | '3535' | '3536' | '3538'
 *   expect(id, pred, ms)          next notification on id matching pred;
 *                                 throws an error with code 'timeout' or 'stopped'
 *   collect(id, total, ms, stopOn) `total` bytes from id, joined. stopOn
 *                                 { id, pred, error(b) }: a notification on
 *                                 stopOn.id matching pred throws error(b)
 *   dropped()                     optional, writes the stack refused since
 *                                 the last call
 *   drain(id)                     every queued notification on id
 *   clear()                       drop every queued notification
 *   sleep(ms)
 *   log(text)
 *   bond()                        optional, asks the OS to bond; returns a boolean
 *
 * Errors carry `code`:
 *   timeout  no reply in time
 *   stopped  the session was cancelled
 *   proto    a reply did not parse
 *   pake     a J-PAKE proof from the sensor did not verify
 *   code     a fresh J-PAKE key was rejected: the pairing code is wrong
 *   key      the sensor did not accept the key (05 with authenticated 0)
 *   slot     05 with authenticated 0, but the sensor has the same key (its
 *            token echo matched): the slot is refused, e.g. taken by the
 *            Dexcom app. Pairing again does not help.
 *   unbond   the sensor asks for the keys to be thrown away (bond byte 3)
 *   cert     the sensor refused a certificate step (status byte not 00)
 *   pakeref  the sensor refused the J-PAKE packet we had just written:
 *            0A 03 to the next round command, or the link dropped right
 *            after our round 3. A packet with a lost chunk looks like that.
 */

import { fromBytes, fromHex, pauseStats, pointFrom32, to32, uncompressed } from './p256.js'
import {
  PARTY_CLIENT,
  PARTY_SENSOR,
  SHORT_SECRET_BITS,
  authHash,
  keyPair,
  parsePacket,
  randomScalar,
  round12,
  round3,
  shortSharedKey,
  validateRound12,
  validateRound3
} from './jpake.js'
import { signChallenge } from './ecdsa.js'
import { appCertificates, appPrivateKey } from './certs.js'
import {
  authReply,
  authRequest,
  backfillRequest,
  bondRequest,
  bytesToHex,
  certRequest,
  challengeOut,
  glucoseRequest,
  hexToBytes,
  keepAlive,
  parseAuthChallenge,
  parseAuthStatus,
  parseBackfillPackets,
  parseCertInfo,
  parseEgv,
  pakeCommand,
  signRequest,
  splitPackets
} from './frames.js'

export const BACKFILL_MAX_SEC = 24 * 3600

export function flowError(code, message) {
  const e = new Error(message || code)
  e.code = code
  return e
}

function isStopped(e) {
  return !!(e && e.code === 'stopped')
}

export function randomBytes(n) {
  const out = new Uint8Array(n)
  const c = typeof crypto !== 'undefined' && crypto && crypto.getRandomValues ? crypto : null
  if (c) c.getRandomValues(out)
  else for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256)
  return out
}

/**
 * A long payload on 3538 in 20-byte chunks, written without response: the
 * sensor refuses writes with response there (22:29, `write status 3538 -1`
 * on every chunk, round refused). One lost chunk breaks the packet: the
 * sensor answers 0A 03 or hangs up.
 *
 * Zepp OS fires a write-complete callback for each chunk that goes out, and
 * a missing one is a lost chunk (22:48–22:52: completes 8 → accepted, 7 →
 * refused, 5 of 5). So with io.writeChunk each chunk waits for its callback
 * (CHUNK_CONFIRM_MS) before the next, as Android paces writes; a chunk
 * without one is sent again, CHUNK_TRIES in all, and then the packet is
 * given up (pakeref: the sensor would refuse it). Without io.writeChunk the
 * chunks go CHUNK_GAP_MS apart. One line per packet:
 *   <label> out <chunks>, completes <N>, resent <N>, refused <N>
 */
export async function writeChunks(io, bytes, label) {
  const name = label || '3538'
  const parts = splitPackets(bytes, 20)
  if (io.completes) io.completes()
  let resent = 0
  for (let i = 0; i < parts.length; i++) {
    if (!io.writeChunk) {
      io.write('3538', parts[i], true)
      await io.sleep(CHUNK_GAP_MS)
      continue
    }
    let ok = await io.writeChunk('3538', parts[i], CHUNK_CONFIRM_MS)
    for (let t = 1; !ok && t < CHUNK_TRIES; t++) {
      resent++
      ok = await io.writeChunk('3538', parts[i], CHUNK_CONFIRM_MS)
    }
    if (!ok) {
      io.log(name + ' chunk ' + (i + 1) + ' not sent')
      throw flowError('pakeref', name + ' chunk ' + (i + 1) + ' not sent')
    }
    await io.sleep(CHUNK_SETTLE_MS)
  }
  if (!io.writeChunk) await io.sleep(80)
  const done = io.completes ? io.completes() : '?'
  const refused = io.dropped ? io.dropped() : 0
  io.log(name + ' out ' + parts.length + ', completes ' + done + ', resent ' + resent + ', refused ' + refused)
}

/** Gap between 3538 chunks when completions cannot be awaited. */
export const CHUNK_GAP_MS = 70
/** Wait for one chunk's write-complete callback before sending it again. */
export const CHUNK_CONFIRM_MS = 400
/** Sends of one chunk before the packet is given up. */
export const CHUNK_TRIES = 3
/** Gap after a confirmed chunk. */
const CHUNK_SETTLE_MS = 10

/** The sensor refused the packet we wrote before this round command. */
function refusedRound(io, round, why) {
  io.log('pake round ' + round + ' refused ' + why)
  const e = flowError('pakeref', 'round ' + round + ' refused')
  e.round = round
  return e
}

/** A link drop this soon after our round 3 is the sensor refusing it. */
const R3_HANGUP_MS = 2000

/** Wait for a reply that is nice to have. A timeout returns null. */
async function soft(io, id, opcode, ms) {
  try {
    return await io.expect(id, (b) => b[0] === opcode, ms)
  } catch (e) {
    if (isFatal(e)) throw e
    return null
  }
}

/** A stopped session or a dropped link ends every step at once. */
function isFatal(e) {
  return !!(e && (e.code === 'stopped' || e.code === 'link'))
}

/** Stages of prepareKeys(), for progress text. */
export const KEY_STAGES = 4
/** Format of stored stages. Older ones (full-length key pair B) are rebuilt. */
const KEYS_VERSION = 2

export function pointHex(p) {
  return bytesToHex(uncompressed(p))
}

export function pointFromHex(hex) {
  const b = hexToBytes(String(hex || ''))
  if (b.length !== 65 || b[0] !== 0x04) return null
  return pointFrom32(b.subarray(1, 33), b.subarray(33, 65))
}

function pairFrom(privHex, pubHex) {
  if (!privHex || String(privHex).length !== 64) return null
  const pub = pointFromHex(pubHex)
  return pub ? { priv: fromHex(privHex), pub: pub } : null
}

function roundFrom(hex) {
  const bytes = hexToBytes(String(hex || ''))
  const p = parsePacket(bytes)
  return p ? { pub: p.pub, gv: p.gv, hash: p.hash, bytes: bytes } : null
}

/**
 * Round 1 uses key A, round 2 key B. Neither depends on the sensor, so this
 * runs before connecting and the sensor does not wait on the curve maths.
 *
 * Each of the four stages takes one scalar multiplication, seconds on the
 * watch, and the page can be closed between them (screen off). `saved` is
 * what an earlier onStage(saved, done) handed out; finished stages are
 * taken from it instead of being computed again.
 *
 * rand(bits) gives each secret scalar; the phone passes one that mixes in
 * the watch's random bytes (assist.js).
 */
export async function prepareKeys(saved, onStage, rand) {
  const pick = rand || randomScalar
  const st = saved && saved.v === KEYS_VERSION ? Object.assign({}, saved) : { v: KEYS_VERSION }
  // onStage runs only for a stage computed now, with the number finished.
  const step = (done) => {
    if (onStage) onStage(Object.assign({}, st), done)
  }
  let a = pairFrom(st.aPriv, st.aPub)
  if (!a) {
    a = await keyPair(pick(256))
    st.aPriv = bytesToHex(to32(a.priv))
    st.aPub = pointHex(a.pub)
    st.r1 = ''
    step(1)
  }
  let b = pairFrom(st.bPriv, st.bPub)
  if (!b) {
    // Short x2: round 3 and the key multiply by it while the sensor waits.
    b = await keyPair(pick(SHORT_SECRET_BITS))
    st.bPriv = bytesToHex(to32(b.priv))
    st.bPub = pointHex(b.pub)
    st.r2 = ''
    step(2)
  }
  let r1 = roundFrom(st.r1)
  if (!r1) {
    r1 = await round12(a, PARTY_CLIENT, pick(256))
    st.r1 = bytesToHex(r1.bytes)
    step(3)
  }
  let r2 = roundFrom(st.r2)
  if (!r2) {
    r2 = await round12(b, PARTY_CLIENT, pick(256))
    st.r2 = bytesToHex(r2.bytes)
    step(4)
  }
  return { a: a, b: b, r1: r1, r2: r2 }
}

/** " (pauses n, m ms)" since an earlier pauseStats() reading. */
export function pauseNote(before) {
  const now = pauseStats()
  return ' (pauses ' + (now.n - before.n) + ', ' + (now.ms - before.ms) + ' ms)'
}

/**
 * Run one maths stage and log how long it took and how much of that was
 * pauses. A stage cut short (link lost, session stopped) is logged as "cut".
 */
async function timed(io, name, fn) {
  const started = Date.now()
  const before = pauseStats()
  let done = false
  try {
    const out = await fn()
    done = true
    return out
  } finally {
    io.log(name + (done ? ' ' : ' cut ') + (Date.now() - started) + ' ms' + pauseNote(before))
  }
}

/**
 * checkProofs: verify the sensor's Schnorr proofs. Each check costs about one
 * scalar multiplication while the sensor waits, which on the watch is
 * seconds. The key does not depend on them; they only guard against a fake
 * sensor. On-curve checks of every point always run (parsePacket).
 */
async function pakeRound(io, phase, outgoing, checkProofs) {
  io.clear()
  io.write('3535', pakeCommand(phase), false)
  const incoming = parsePacket(await collectRound(io, phase))
  let ok = !!incoming
  if (ok && checkProofs) ok = await timed(io, 'check r' + (phase + 1), () => validateRound12(incoming, PARTY_SENSOR))
  if (!ok) {
    throw flowError('pake', 'round ' + (phase + 1) + ' rejected')
  }
  await writeChunks(io, outgoing, 'r' + (phase + 1))
  return incoming
}

/**
 * The sensor's 160 bytes for round command `phase`. A 0A with a status
 * other than 00 instead means it refused our packet from the round before
 * (0a03 after 0a01: our round 1). Stop at once: it sends nothing more and
 * hangs up about 5 s later.
 */
function collectRound(io, phase) {
  return io.collect('3538', 160, 15000, {
    id: '3535',
    pred: (b) => b[0] === 0x0a && b.length >= 2 && b[1] !== 0,
    error: (b) => refusedRound(io, phase, bytesToHex(b.subarray(0, 2)))
  })
}

/** First 4 bytes of a sensor round, to see whether rounds repeat. */
function fingerprint(p) {
  return bytesToHex(to32(p.pub.x).subarray(0, 4))
}

/**
 * Ask options.solve (the phone, see assist.js) for our round 3 and the key.
 * Returns { r3, key } or null when there is no helper or it failed; the
 * caller then computes them here.
 */
async function solveElsewhere(io, solve, keys, password, s1, s2, s3) {
  if (!solve) return null
  const started = Date.now()
  try {
    const out = await solve({
      aPub: pointHex(keys.a.pub),
      bPriv: bytesToHex(to32(keys.b.priv)),
      x3: pointHex(s1.pub),
      x4: pointHex(s2.pub),
      b3: pointHex(s3.pub),
      code: String(password)
    })
    const r3 = hexToBytes(String((out && out.r3) || ''))
    const key = hexToBytes(String((out && out.key) || ''))
    if (r3.length !== 160 || !parsePacket(r3) || key.length !== 16) {
      throw new Error((out && out.error) || 'bad reply')
    }
    io.log('solve phone ' + (Date.now() - started) + ' ms')
    return { r3: r3, key: key }
  } catch (e) {
    if (isStopped(e)) throw e
    io.log('solve phone failed ' + (Date.now() - started) + ' ms: ' + String((e && e.message) || e).slice(0, 60))
    return null
  }
}

/**
 * Three J-PAKE rounds. Returns the 16-byte key.
 *
 * After round 2 the sensor's round 3 is asked for at once. The sensor drops the link about 5 s after its last packet, and on
 * the watch round 3 alone takes about 20 s, so options.solve (the phone)
 * computes it when available. options.onCommit runs just before our round
 * 3 is written: until then the prepared keys have revealed nothing that
 * forbids using them again.
 */
export async function pakeRounds(io, keys, password, options) {
  const opts = options || {}
  const checkProofs = opts.checkProofs !== false
  const started = Date.now()
  const s1 = await pakeRound(io, 0, keys.r1.bytes, checkProofs)
  const s2 = await pakeRound(io, 1, keys.r2.bytes, checkProofs)
  io.log('rounds 1-2 ' + (Date.now() - started) + ' ms')
  io.clear()
  io.write('3535', pakeCommand(2), false)
  const s3 = parsePacket(await collectRound(io, 2))
  if (!s3) throw flowError('pake', 'round 3 rejected')
  io.log('sensor rounds ' + fingerprint(s1) + ' ' + fingerprint(s2) + ' ' + fingerprint(s3))
  const solved = await solveElsewhere(io, opts.solve, keys, password, s1, s2, s3)
  let mine
  let key = null
  if (solved) {
    mine = solved.r3
    key = solved.key
  } else {
    if (checkProofs) {
      const ok3 = await timed(io, 'check r3', () => validateRound3(keys.a.pub, keys.b.pub, s1.pub, s3, PARTY_SENSOR))
      if (!ok3) throw flowError('pake', 'round 3 rejected')
    }
    mine = (await timed(io, 'r3', () => round3(keys.a.pub, keys.b.priv, s1.pub, s2.pub, password, PARTY_CLIENT))).bytes
  }
  if (opts.onCommit) opts.onCommit()
  await writeChunks(io, mine, 'r3')
  if (!key) key = await timed(io, 'key', () => shortSharedKey(s3.pub, s2.pub, keys.b.priv, password))
  if (!key) throw flowError('pake', 'no key')
  return key
}

/**
 * 02 token 02 → 03 echo challenge → 04 reply → 05 auth bond.
 * Returns { authenticated, bonded, bond }.
 */
export async function challengeAuth(io, key, slot) {
  const token = randomBytes(8)
  io.clear()
  io.write('3535', authRequest(token, slot), false)
  const parsed = parseAuthChallenge(await io.expect('3535', (b) => b[0] === 0x03, 8000))
  if (!parsed) throw flowError('proto', 'bad challenge')
  // A token echo that does not match is only logged: some firmware
  // differs here. The 05 status below decides whether the key is good.
  const echo = authHash(key, token)
  let echoOk = true
  for (let i = 0; i < 8; i++) {
    if (echo[i] !== parsed.echo[i]) {
      io.log('token echo differs')
      echoOk = false
      break
    }
  }
  io.write('3535', authReply(authHash(key, parsed.challenge)), false)
  const reply = await io.expect('3535', (b) => b[0] === 0x05, 8000)
  const status = parseAuthStatus(reply)
  if (!status) throw flowError('proto', 'bad auth status')
  let line = 'auth ' + (status.authenticated ? 1 : 0) + ' bond ' + status.bond
  // A refusal in full, and whether the sensor hashed our token with our key.
  if (!status.authenticated) line += ' (' + bytesToHex(reply) + ', key ' + (echoOk ? 'matches' : 'differs') + ')'
  io.log(line)
  if (status.bond === 3) throw flowError('unbond', 'sensor dropped the bond')
  if (!status.authenticated) {
    // The sensor holds the same key (its token echo matched) and still says
    // no: the slot is refused, not the key (18:56–19:31: the Dexcom app had
    // taken slot 02 back). Pairing again cannot help.
    if (echoOk) throw flowError('slot', 'slot refused')
    throw flowError('key', 'key rejected')
  }
  return status
}

/**
 * First contact: J-PAKE, then the challenge with the new key, then the
 * certificate exchange when the sensor is not bonded yet. onKey runs as soon
 * as the sensor accepts the key, so a later failure does not lose it.
 * options.onOwned runs when the sensor accepts our proof (or bonds).
 */
export async function pair(io, password, keys, onKey, slot, options) {
  const key = await pakeRounds(io, keys, password, options)
  const r3At = Date.now()
  let status
  try {
    status = await challengeAuth(io, key, slot)
  } catch (e) {
    if (e && e.code === 'key') {
      throw flowError('code', 'pairing code rejected')
    }
    // 20:01, 21:38: the link dropped about 150 ms after the 02 that follows
    // our round 3. The sensor checks round 3 and hangs up on a bad one.
    if (e && e.code === 'link' && Date.now() - r3At < R3_HANGUP_MS) {
      throw refusedRound(io, 3, '(link down after r3)')
    }
    throw e
  }
  if (onKey) onKey(key)
  // onOwned once: at 0D 00 (so a later bond failure keeps the key), or at
  // 06 01 / 08 01 when there was no 0D 00.
  let ownedSent = false
  const owned = () => {
    if (ownedSent) return
    ownedSent = true
    if (options && options.onOwned) options.onOwned()
  }
  // 08 01 (or 06 01) in this connection: the OS bond exists on both sides.
  let bonded = false
  let done = null
  if (status.bonded) {
    owned()
  } else {
    done = await certificates(io, options && options.takeSign, {
      onAsk: options && options.onAsk,
      onAttention: options && options.onAttention,
      onBondAccepted: options && options.onBondAccepted,
      onProof: owned,
      bondFirst: options && options.bondFirst,
      probe: options && options.probe,
      replace: options && options.replace,
      popup: options && options.popup
    })
    if (done.proof || done.bonded) owned()
    bonded = !!done.bonded
  }
  // kept: the watch's existing bond encrypted the link (no 07). stale: no
  // bond could be made (07 unanswered, or no 07 over a known watch bond).
  // reply07: the sensor's answer to 07, if one was sent.
  return {
    key: key,
    status: status,
    bonded: bonded,
    kept: !!(done && done.kept),
    stale: !!(done && done.stale),
    reply07: (done && done.reply07) || null
  }
}

/**
 * Certificate phases 0, 1 and 2, proof of possession, then the finish:
 * 06 19, and the reply decides.
 *   06 01  done
 *   06 00  older firmware: 07, then 07 00 and 08 01
 * No 06 reply at all falls back to the 07 request.
 *
 * takeSign() returns a prepared signing nonce (ecdsa.js prepareSign) or
 * null; without one the signature costs a multiplication here, while the
 * sensor waits.
 */
export async function certificates(io, takeSign, options) {
  const opts = options || {}
  // On reconnects, certificates sent 2 s after connecting were refused
  // about half the time (0b0f); every exchange that started 5 s or more
  // after connecting went through.
  const wait = opts.notBefore ? opts.notBefore - Date.now() : 0
  if (wait > 0) {
    io.log('cert wait ' + wait + ' ms')
    await io.sleep(wait)
  }
  const certs = appCertificates()
  for (let i = 0; i < 2; i++) {
    io.clear()
    io.write('3535', certRequest(i, certs[i].length), false)
    const reply = await io.expect('3535', (b) => b[0] === 0x0b, 8000)
    refusedIf(reply, 'cert ' + i)
    const info = parseCertInfo(reply)
    const size = info && info.size > 0 ? info.size : 0
    if (size > 0) {
      try {
        await io.collect('3538', size, 12000)
      } catch (e) {
        if (isFatal(e)) throw e
        io.log('sensor cert ' + i + ' short')
      }
    }
    await writeChunks(io, certs[i], 'cert ' + i)
  }
  // Phase 2 has no payload. It closes the exchange before the proof.
  io.clear()
  io.write('3535', certRequest(2, 0), false)
  const closing = await soft(io, '3535', 0x0b, 4000)
  if (!closing) io.log('no cert 2 reply')
  else refusedIf(closing, 'cert 2')
  io.clear()
  io.write('3535', signRequest(randomBytes(16)), false)
  const challenge = await io.expect('3535', (b) => b[0] === 0x0c && b.length >= 2, 8000)
  refusedIf(challenge, 'sign request')
  if (challenge.length < 18) throw flowError('proto', 'short 0C')
  const pre = takeSign ? takeSign() : null
  const signature = await timed(io, pre ? 'sign prepared' : 'sign', () => signChallenge(fromBytes(appPrivateKey()), challenge, pre))
  await writeChunks(io, signature, 'sig')
  io.write('3535', challengeOut(), false)
  const out = await soft(io, '3535', 0x0d, 4000)
  if (!out) io.log('no 0D reply')
  // 0D 00: the sensor accepted our proof of possession for this slot. The
  // key is owned from here, even if the bond step below fails.
  const proof = !!(out && out.length >= 2 && out[1] === 0x00)
  if (proof && opts.onProof) opts.onProof()
  const b = await bondLink(io, opts)
  return {
    bonded: b.bonded,
    proof: proof || b.bonded,
    refused: b.refused,
    kept: !!b.kept,
    stale: !!b.stale,
    reply07: b.reply07 || null
  }
}

/** A reply whose status byte is not 00 ends the exchange (code 'cert'). */
function refusedIf(reply, what) {
  if (reply && reply.length >= 2 && reply[1] !== 0x00) {
    throw flowError('cert', what + ' refused ' + bytesToHex(reply.subarray(1, 2)))
  }
}

/** Ask the OS to bond (mstPair); logs the result with the time since 07. */
function askBond(io, what, since) {
  const t = io.now ? io.now() : Date.now()
  let ok = false
  try {
    ok = io.bond ? !!io.bond() : false
  } catch (e) {
    ok = false
  }
  io.log('mstPair ' + ok + (what ? ' ' + what : '') + (since != null ? ' +' + (t - since) + 'ms' : ''))
  return ok
}

/**
 * The bond step. The sensor answers 07 with 07 00 only after a clean
 * certificate exchange in the same connection (07 0f otherwise), then
 * 08 01 once the link is bonded. The glucose characteristic (3534) refuses
 * an unencrypted link.
 *
 * options.bondFirst (what the client uses) is the order of the only bond
 * that worked (19:45), on a watch without a bond for the sensor:
 *
 *   06 19 → 06 01  done (with mstPair)
 *   06 00          mstPair, then 07 at once; 07 00, 08 01 about 1.3 s later.
 *                  With options.probe = { delayMs, ms } (only for an address
 *                  the watch has bonded): after delayMs the 3534 CCCD
 *                  (io.probeControl), never a 07. On → { bonded, kept };
 *                  off → { stale }
 *   no 07 reply    the watch holds an old bond (logged); Zepp OS cannot drop it
 *                  With options.replace too (Connect on a dropped bond):
 *                  bring up the "pair?" popup first, 07 once it closes
 *                  (popupFirst). No popup: the probe above, no 07
 *   popup shown    (options.popup, from the page pausing) no writes; after
 *                  it closes 15 s more for 08 01. Never a second mstPair.
 *   08 01          otherwise waited for until the link drops or 20 s
 *   07 0f          refused: return at once
 *
 * Without bondFirst: 07 first, mstPair after 07 00, a second mstPair after
 * 2 s without a popup. On a clean watch this killed the link 70 ms after
 * mstPair (11:22); kept only for the tests of the popup handling.
 * options.onAsk runs at the first mstPair, options.onBondAccepted once 07
 * was not refused. Returns { bonded, refused, reply07 }.
 */
export async function bondLink(io, options) {
  const opts = options || {}
  // The io's clock where it has one (the tests run on a virtual clock).
  const now = () => (io.now ? io.now() : Date.now())
  io.write('3535', keepAlive(), false)
  const alive = await soft(io, '3535', 0x06, 4000)
  io.log(alive ? 'keep-alive ' + bytesToHex(alive) : 'no keep-alive reply')
  if (alive && alive.length >= 2 && alive[1] === 0x01) {
    // Ownership is done; the link still needs the OS bond to be encrypted.
    askBond(io)
    return { bonded: true, refused: false, reply07: null }
  }
  const firstAsk = () => {
    if (opts.onAsk) opts.onAsk()
    if (opts.onAttention) opts.onAttention()
  }
  if (opts.bondFirst) {
    askBond(io, 'before 07')
    firstAsk()
    // Only on an address the watch is known to have bonded (the client
    // decides). 07 asks the sensor for a new bond; the watch's old key
    // keeps it from ever being made (19:51, 10:26: 07 00, no 08 01, the
    // sensor dropped the bond). So never a 07 here: 3534 on means the
    // bond is shared and kept, off means the sensor dropped it.
    // The timing is the working reconnect's (12:51, 23:16): mstPair, about
    // 2 s, then 3534. Written 146 ms after mstPair on a clean watch, 3534
    // brought up the pairing popup and ruined the bond step (12:01).
    const probe = opts.probe
    const replacing = !!(opts.replace && probe)
    const accepted = replacing ? await popupFirst(io, opts.popup, now) : false
    if (accepted) io.log('07 after popup')
    if (!accepted && probe && io.probeControl) {
      // popupFirst has already waited longer than the probe's delay.
      if (!replacing) await io.sleep(probe.delayMs || 0)
      const end = now() + (probe.ms || 0)
      let st = await io.probeControl(probe.ms)
      io.log('3534 probe st ' + st)
      if (st > 0 && end - now() > PROBE_RETRY_MS) {
        await io.sleep(PROBE_RETRY_MS)
        st = await io.probeControl(Math.max(1, end - now()))
        io.log('3534 probe st ' + st)
      }
      if (st === 0) {
        io.log("link encrypted by the watch's existing bond: no 07")
        return { bonded: true, kept: true, refused: false, reply07: null }
      }
      io.log('no 07: it cannot bond over the watch bond')
      return { bonded: false, stale: true, refused: false, reply07: null }
    }
  }
  const sent = now()
  io.write('3535', bondRequest(), false)
  const r7 = await soft(io, '3535', 0x07, 2000)
  io.log('bond 07 → ' + (r7 ? bytesToHex(r7) : 'none'))
  // With mstPair already under way, a missing 07 reply is how a stale bond
  // on the watch showed (19:56 – 23:17): the link stalls on the old key.
  const stalled07 = !r7 && !!opts.bondFirst
  if (stalled07) io.log('07 stalled after mstPair: watch holds an old bond')
  if (r7 && r7.length >= 2 && r7[1] !== 0x00) {
    io.log('bond refused')
    return { bonded: false, refused: true, reply07: r7 }
  }
  if (opts.onBondAccepted) opts.onBondAccepted()
  const asked = now()
  if (!opts.bondFirst) {
    askBond(io, '', sent)
    firstAsk()
  }
  const pop = opts.popup || null
  const popupSince = (t) => {
    const at = pop ? pop.shownAt() : 0
    return at > 0 && at >= t
  }
  let bonded = null
  try {
    // Up to 2 s: 08 01, or the "pair?" popup. Never ask again while the
    // popup is (or was) up: a second mstPair right after the user accepted
    // cancelled that pairing (23:55).
    // With bondFirst the pairing has been under way since before 07 (19:45:
    // 08 01 1.3 s after 07 00, one mstPair): never ask a second time.
    if (!opts.bondFirst) {
      for (let i = 0; i < BOND_SECOND_ASK_MS / BOND_STEP_MS && !bonded && !popupSince(asked); i++) {
        bonded = await soft(io, '3535', 0x08, BOND_STEP_MS)
      }
      if (!bonded && !popupSince(asked)) askBond(io, 'again', sent)
    }
    // Then wait for 08 01. While the popup is open nothing is written and
    // the wait does not run down; after it closes, BOND_AFTER_POPUP_MS more.
    let left = Math.max(1, Math.round((BOND_WAIT_MS - (opts.bondFirst ? 0 : BOND_SECOND_ASK_MS)) / BOND_STEP_MS))
    let cap = Math.round(BOND_POPUP_MAX_MS / BOND_STEP_MS)
    let shown = false
    let closed = false
    while (!bonded && left > 0 && cap-- > 0) {
      if (pop && pop.isOpen()) {
        if (!shown) {
          shown = true
          io.log('popup shown +' + (pop.shownAt() - sent) + 'ms')
        }
      } else {
        if (popupSince(asked) && !closed) {
          shown = true
          closed = true
          io.log('popup closed +' + (now() - sent) + 'ms')
          left = Math.round(BOND_AFTER_POPUP_MS / BOND_STEP_MS)
        }
        left--
      }
      bonded = await soft(io, '3535', 0x08, BOND_STEP_MS)
    }
  } catch (e) {
    if (e && e.code === 'link') io.log('link down while waiting for 08 01')
    throw e
  }
  io.log(bonded ? 'bond reply ' + bytesToHex(bonded) : 'no bond reply')
  io.log((bonded ? 'bond 08 after ' : 'bond wait ') + (now() - sent) + ' ms')
  const ok = !!(bonded && bonded.length >= 2 && bonded[1] === 1)
  return { bonded: ok, stale: stalled07 && !ok, refused: false, reply07: r7 }
}

/**
 * Replace the watch's old bond (experimental, not proven on a watch). Zepp
 * OS cannot delete a bond, but it asks "pair?" when mstPair is called while
 * one is pending. Accepting that makes a new key, if the sensor is still
 * connected. Runs after the first mstPair; true once a popup was shown and
 * closed. The app cannot see whether the user accepted. Nothing is written
 * and mstPair is never called while the popup is, or was, up (23:55).
 */
async function popupFirst(io, pop, now) {
  if (!pop) return false
  const from = now()
  const shown = () => pop.isOpen() || pop.shownAt() >= from
  await io.sleep(REPLACE_GAP_MS)
  if (!shown()) askBond(io, 'again (replace)', from)
  for (let t = 0; t < REPLACE_POPUP_MS && !shown(); t += REPLACE_STEP_MS) await io.sleep(REPLACE_STEP_MS)
  if (!shown()) {
    io.log('bond replace: no popup')
    return false
  }
  io.log('bond replace: popup +' + Math.max(0, pop.shownAt() - from) + 'ms')
  for (let t = 0; t < BOND_POPUP_MAX_MS && pop.isOpen(); t += REPLACE_STEP_MS) await io.sleep(REPLACE_STEP_MS)
  if (pop.isOpen()) return false
  io.log('bond replace: popup closed +' + (now() - from) + 'ms')
  return true
}

/** Between the two mstPair calls that bring up the popup. */
export const REPLACE_GAP_MS = 300
/** The popup must show this soon after the second one. */
export const REPLACE_POPUP_MS = 2000
/** Short: 07 must follow the popup's closing at once. */
const REPLACE_STEP_MS = 50

/**
 * Without a popup and without 08 01 this long after the first mstPair, ask
 * once more (in earlier logs the popup came on the second call).
 */
export const BOND_SECOND_ASK_MS = 2000
/** A 3534 probe refused at once is tried once more after this long. */
export const PROBE_RETRY_MS = 500
/** Poll step while waiting for 08 01 or the popup. */
export const BOND_STEP_MS = 250
/** After the popup closes (the user decided), this long for 08 01. */
export const BOND_AFTER_POPUP_MS = 15000
/** The longest a popup may stay open before the watch stops waiting. */
export const BOND_POPUP_MAX_MS = 60000
/** How long after 07 the watch waits for 08 01 (the user may accept late). */
export const BOND_WAIT_MS = 20000

/** No 4E this long after the request: ask once more (22 Dec, 21:33: no reply in 8 s). */
export const EGV_RETRY_MS = 3000

export async function readEgv(io, ms) {
  const total = ms || 8000
  const isEgv = (b) => b[0] === 0x4e && b.length >= 16
  io.clear()
  io.write('3534', glucoseRequest(), false)
  let frame = null
  try {
    frame = await io.expect('3534', isEgv, Math.min(EGV_RETRY_MS, total))
  } catch (e) {
    if (isFatal(e) || total <= EGV_RETRY_MS) throw e
    io.log('glucose request again')
    io.write('3534', glucoseRequest(), false)
    frame = await io.expect('3534', isEgv, total - EGV_RETRY_MS)
  }
  const egv = parseEgv(frame)
  if (!egv) throw flowError('proto', 'bad glucose')
  return egv
}

/**
 * Backfill window in sensor seconds, or null. Only when the sequence jumped
 * forward since the last stored reading.
 */
export function backfillWindow(state, egv) {
  if (!state || !egv) return null
  const last = Number(state.lastSequence) || 0
  const lastTx = Number(state.lastTxTime) || 0
  if (!last || !lastTx) return null
  if (!(egv.sequence > last + 1)) return null
  if (!(egv.txTime > lastTx)) return null
  const start = Math.max(lastTx + 1, egv.txTime - BACKFILL_MAX_SEC)
  const end = egv.txTime - 1
  if (end <= start) return null
  return { start: start, end: end }
}

/** Ask for backfill and wait for the 59 reply that ends it. */
export async function readBackfill(io, start, end) {
  io.clear()
  io.write('3534', backfillRequest(start, end), false)
  const done = await soft(io, '3534', 0x59, 10000)
  if (!done) io.log('backfill end missing')
  await io.sleep(100)
  return parseBackfillPackets(io.drain('3536'))
}

/** Backfill records to history points. at is wall-clock ms. */
export function backfillPoints(records, egv, nowMs, mgdlPerMmol) {
  const out = []
  for (let i = 0; i < records.length; i++) {
    const rec = records[i]
    if (rec.glucose == null || rec.glucose <= 0) continue
    if (rec.txTime > egv.txTime) continue
    const at = nowMs - (egv.txTime - rec.txTime) * 1000
    const mmol = rec.glucose / mgdlPerMmol
    out.push({ mmol: mmol, rawMmol: mmol, at: at, minutesAgo: Math.max(0, (nowMs - at) / 60000) })
  }
  return out
}
