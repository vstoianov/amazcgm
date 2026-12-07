/**
 * Scripted Dexcom sensor for the flow and client tests. It plays the sensor
 * side of J-PAKE with the party id "server", checks our proofs as "client",
 * checks the challenge MACs and the ECDSA signature, and serves EGV and
 * backfill. Replies go to opts.deliver(id, bytes), or to s.queues.
 * The curve maths is async, so writes are handled in order on one promise
 * chain; s.idle() resolves once every write so far is handled.
 *
 * Pairings are kept per slot (last byte of the 02 request). opts.key and
 * opts.bonded preset slot opts.keySlot, or every slot when it is not given.
 * opts.finish is the reply to 06 19: '00' (default, then 07 / 08 01) or '01'.
 * opts.egvNeedsBond serves 4E only after a bond request since the last login.
 * opts.refuseCert = N answers certificate N with 0b0f; opts.refuse07 answers
 * 07 with 07 0f.
 * opts.bondDelay / opts.secondBondAborts model a bond that takes time and is
 * cancelled by a second request.
 * opts.bondAfter07 sends 08 01 only when the OS bond is asked for after 07.
 * opts.needBondFirst is the live ONE+ (19:45 vs 11:22): 08 01 only when the
 * OS bond was asked for before 07; a request after 07 00 never bonds
 * (s.lateBond). opts.staleBond: with the bond asked for before 07, 07 gets
 * no reply (the watch encrypts with a key the sensor dropped).
 * opts.sharedBond: the watch and the sensor still share a bond, so mstPair
 * encrypts the link at once (3534 on before 07) and a 07 drops it
 * (s.bondDropped).
 * opts.bondByte forces the bond byte of 05 (a real ONE+ says 2 even after
 * bonding); opts.noBondReply leaves out 08 01; opts.ignoreEgv drops that many
 * 4E requests.
 */

import { equal, fromBytes, isZero, multiplyAdd, multiplyGenerator, scalar, generator } from './p256.js'
import { sha256 } from './sha256.js'
import {
  PARTY_CLIENT,
  PARTY_SENSOR,
  authHash,
  keyPair,
  parsePacket,
  round12,
  round3,
  shortSharedKey,
  validateRound12,
  validateRound3
} from './jpake.js'
import { appPrivateKey } from './certs.js'
import { joinPackets, splitPackets } from './frames.js'

export function hexs(b) {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}

function u16(out, o, v) {
  out[o] = v & 0xff
  out[o + 1] = (v >> 8) & 0xff
}

function u32(out, o, v) {
  out[o] = v & 0xff
  out[o + 1] = (v >>> 8) & 0xff
  out[o + 2] = (v >>> 16) & 0xff
  out[o + 3] = (v >>> 24) & 0xff
}

export function makeEgv({ txTime, seq, age, glucose, state = 6, rate = 0 }) {
  const out = new Uint8Array(19)
  out[0] = 0x4e
  u32(out, 2, txTime)
  u16(out, 6, seq)
  u16(out, 10, age)
  u16(out, 12, glucose == null ? 0xffff : glucose)
  out[14] = state
  out[15] = rate == null ? 0x7f : rate & 0xff
  return out
}

export function makeRecord(txTime, glucose) {
  const out = new Uint8Array(9)
  out[0] = txTime & 0xff
  out[1] = (txTime >> 8) & 0xff
  out[2] = (txTime >> 16) & 0xff
  u16(out, 4, glucose)
  out[6] = 6
  out[8] = 0
  return out
}

/** ECDSA verify with our own curve code, so the test needs no DER. */
async function ecdsaVerify(pub, message, sig) {
  const Fn = scalar()
  const r = fromBytes(sig.subarray(0, 32))
  const s = fromBytes(sig.subarray(32, 64))
  if (isZero(r) || isZero(s) || !equal(Fn.reduce(r), r) || !equal(Fn.reduce(s), s)) return false
  const z = Fn.reduce(fromBytes(sha256(message)))
  const w = Fn.inv(s)
  const R = await multiplyAdd(generator(), Fn.mul(z, w), pub, Fn.mul(r, w))
  return !!R && equal(Fn.reduce(R.x), r)
}

export async function fakeSensor(opts) {
  const o = {
    code: '1234',
    key: null,
    bonded: false,
    authenticated: true,
    bondByte: null,
    silent: false,
    egv: null,
    ignoreEgv: 0,
    backfill: [],
    keySlot: null,
    finish: '00',
    ...opts
  }
  // slot -> { key, bonded }; 'any' is the preset when no keySlot is given.
  const slots = {}
  if (o.keySlot != null) slots[o.keySlot] = { key: o.key, bonded: o.bonded }
  else slots.any = { key: o.key, bonded: o.bonded }
  let slot = o.keySlot != null ? o.keySlot : 2
  let pendingKey = null
  const entry = (n) => slots[n] || slots.any || (slots[n] = { key: null, bonded: false })
  const appPub = await multiplyGenerator(fromBytes(appPrivateKey()))
  const sa = await keyPair()
  const sb = await keyPair()
  const sR1 = await round12(sa, PARTY_SENSOR)
  const sR2 = await round12(sb, PARTY_SENSOR)
  let chain = Promise.resolve()
  const queues = { '3534': [], '3535': [], '3536': [], '3538': [] }
  let phase = -1
  let inbound = []
  let inboundWant = 0
  let w1 = null
  let w2 = null
  let challenge = null
  let popChallenge = null
  let waiting07 = false
  // needBondFirst: 07 came without an earlier bond request; only late ones follow.
  let lateOnly = false
  let pendingBond = null
  // egvNeedsBond: 4E only after a bond request in this connection (login).
  let linkBonded = false
  // A J-PAKE pairing in this connection, and whether 07 came yet (3534 probe).
  let pairedNow = false
  let got07 = false
  const log = []
  const s = {
    queues,
    log,
    signatureOk: false,
    proofsOk: true,
    get key() {
      return entry(slot).key
    },
    get bonded() {
      return entry(slot).bonded
    },
    get slot() {
      return slot
    },
    keyFor(n) {
      return (slots[n] || slots.any || {}).key || null
    },
    set(patch) {
      Object.assign(o, patch)
    },
    idle() {
      return chain
    },
    /**
     * Status for a 3534 CCCD write in a pairing between mstPair and 07:
     * 0 when the link is encrypted by a bond both sides still share
     * (opts.sharedBond), 5 (insufficient authentication) otherwise.
     * undefined anywhere else: the BLE mock then uses its own status.
     */
    controlCccd() {
      if (pairedNow && linkBonded && !got07) return o.sharedBond ? 0 : 5
      return undefined
    },
    bondDropped: false,
    /** The watch asked the OS to bond (mstPair). Logged with its timing. */
    bondCalls: [],
    onBond() {
      linkBonded = true
      s.bondCalls.push(waiting07 || lateOnly ? 'after 07' : 'before 07')
      if (lateOnly) {
        s.lateBond = true
        return
      }
      if (!waiting07) return
      // bondDelay: the bond (08 01) completes that long after the request;
      // secondBondAborts: another request meanwhile cancels it (the race).
      if (o.bondDelay) {
        if (pendingBond) {
          if (o.secondBondAborts) {
            clearTimeout(pendingBond)
            pendingBond = null
            s.bondAborted = true
          }
          return
        }
        pendingBond = setTimeout(() => {
          pendingBond = null
          waiting07 = false
          entry(slot).bonded = true
          push('3535', [0x08, 0x01])
        }, o.bondDelay)
        return
      }
      // bondOnCall: N bonds only on the Nth request after 07 (a popup
      // the user accepts on the second request).
      const after = s.bondCalls.filter((c) => c === 'after 07').length
      if (after < (o.bondOnCall || 1)) return
      waiting07 = false
      entry(slot).bonded = true
      push('3535', [0x08, 0x01])
    },
    /** Chunks on 3538 written without response so far (loseFast counts them). */
    fastChunks: 0,
    onWrite(id, bytes, noResponse) {
      log.push(id + ' ' + hexs(bytes))
      if (o.silent || s.hungUp) return
      // loseFast = N: the Nth chunk written without response never arrives
      // (o.loseFast is cleared after, so one loss per setting).
      if (id === '3538' && noResponse) {
        s.fastChunks++
        if (o.loseFast && s.fastChunks === o.loseFast) {
          // loseAlways: every chunk from here is lost (a dead radio).
          if (!o.loseAlways) o.loseFast = 0
          else o.loseFast++
          s.lostChunks = (s.lostChunks || 0) + 1
          return false
        }
      }
      const copy = Uint8Array.from(bytes)
      chain = chain.then(() => {
        if (id === '3538') return inboundBytes(copy)
        if (id === '3534') return control(copy)
        if (id === '3535') return auth(copy)
      })
    }
  }
  function push(id, bytes) {
    const b = Uint8Array.from(bytes)
    if (o.deliver) o.deliver(id, b)
    else queues[id].push(b)
  }
  function pushChunks(id, bytes) {
    const parts = splitPackets(bytes, 20)
    for (const p of parts) push(id, p)
  }
  async function inboundBytes(bytes) {
    inbound.push(Uint8Array.from(bytes))
    const all = joinPackets(inbound)
    if (all.length < inboundWant) return
    const got = all.subarray(0, inboundWant)
    inbound = []
    inboundWant = 0
    if (phase === 0 || phase === 1) {
      const pkt = parsePacket(got)
      if (!pkt || !(await validateRound12(pkt, PARTY_CLIENT))) s.proofsOk = false
      if (phase === 0) w1 = pkt
      else w2 = pkt
    } else if (phase === 2) {
      const w3 = parsePacket(got)
      if (!w3 || !(await validateRound3(sa.pub, sb.pub, w1.pub, w3, PARTY_CLIENT))) s.proofsOk = false
      pendingKey = await shortSharedKey(w3.pub, w2.pub, sb.priv, o.code)
    } else if (phase === 'pop') {
      s.signatureOk = await ecdsaVerify(appPub, popChallenge, got)
    }
  }
  /** Our packet for the current phase is short (a lost chunk) or did not verify. */
  function packetBroken() {
    return (inboundWant > 0 && joinPackets(inbound).length < inboundWant) || !s.proofsOk
  }
  /** The live ONE+ hangs up on a bad round 3 (20:01, 21:38). */
  function hangUp() {
    s.hungUp = true
    if (o.onHangUp) o.onHangUp()
  }
  async function auth(bytes) {
    const op = bytes[0]
    // A refused round packet: the next round command gets 0A 03 and nothing
    // more (19:44, 21:39); after round 3 the 02 makes it hang up.
    if ((op === 0x0a && bytes[1] > 0) || (op === 0x02 && phase === 2)) {
      if (packetBroken()) {
        inbound = []
        inboundWant = 0
        if (op === 0x02) {
          phase = -1
          hangUp()
          return
        }
        push('3535', [0x0a, 0x03, bytes[1]])
        return
      }
      if (op === 0x02) phase = -1
    }
    if (op === 0x0a) {
      phase = bytes[1]
      inboundWant = 160
      let pkt
      if (phase === 0) pkt = sR1.bytes
      else if (phase === 1) pkt = sR2.bytes
      else pkt = (await round3(sa.pub, sb.priv, w1.pub, w2.pub, o.code, PARTY_SENSOR)).bytes
      // The real sensor interleaves the 0A ack between its packets.
      pushChunks('3538', pkt.subarray(0, 120))
      push('3535', [0x0a, 0x00, phase])
      pushChunks('3538', pkt.subarray(120))
      return
    }
    if (op === 0x02) {
      linkBonded = false
      got07 = false
      pairedNow = !!pendingKey
      slot = bytes.length >= 10 ? bytes[9] : 2
      // A fresh J-PAKE key belongs to the slot of the request that follows it.
      if (pendingKey) {
        slots[slot] = { key: pendingKey, bonded: false }
        pendingKey = null
      }
      const e = entry(slot)
      if (!e.key) return
      const token = bytes.subarray(1, 9)
      challenge = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2])
      const echo = Uint8Array.from(authHash(e.key, token))
      if (o.badEcho) echo[0] ^= 0xff
      push('3535', [0x03, ...echo, ...challenge])
      return
    }
    if (op === 0x04) {
      const e = entry(slot)
      const ok = hexs(bytes.subarray(1, 9)) === hexs(authHash(e.key, challenge))
      const bond = o.bondByte != null ? o.bondByte : e.bonded ? 1 : 2
      push('3535', [0x05, ok && o.authenticated ? 1 : 0, bond])
      return
    }
    if (op === 0x0b) {
      if (bytes[1] === 2) {
        s.certPhase2 = true
        push('3535', [0x0b, 0x00, 0x02, 0, 0, 0, 0])
        return
      }
      if (o.refuseCert === bytes[1]) return push('3535', [0x0b, 0x0f, bytes[1], 0, 0, 0, 0])
      phase = 'cert'
      inboundWant = bytes[2] | (bytes[3] << 8)
      const size = 100
      pushChunks('3538', new Uint8Array(size).fill(0xaa))
      push('3535', [0x0b, 0x00, bytes[1], size & 0xff, size >> 8, 0, 0])
      return
    }
    if (op === 0x0c) {
      phase = 'pop'
      inboundWant = 64
      popChallenge = Uint8Array.from({ length: 16 }, (_, i) => i + 1)
      pushChunks('3538', new Uint8Array(64).fill(0x55))
      push('3535', [0x0c, 0x00, ...popChallenge])
      return
    }
    if (op === 0x0d) return push('3535', [0x0d, 0x00])
    if (op === 0x06) {
      if (o.finish === '01') {
        entry(slot).bonded = true
        return push('3535', [0x06, 0x01])
      }
      return push('3535', [0x06, 0x00])
    }
    if (op === 0x07) {
      got07 = true
      // sharedBond: 07 asks for a new bond; the watch keeps encrypting with
      // the old key, so the sensor drops the one they shared (19:51, 10:26).
      if (o.sharedBond) {
        s.bondDropped = true
        return push('3535', [0x07, 0x00])
      }
      if (o.refuse07) return push('3535', [0x07, 0x0f])
      if (o.staleBond && linkBonded) return
      if (o.needBondFirst) {
        push('3535', [0x07, 0x00])
        if (!linkBonded) {
          lateOnly = true
          return
        }
        if (o.bondDelay) {
          // The bond finishes that long after 07 00 (a popup in between).
          pendingBond = setTimeout(() => {
            pendingBond = null
            entry(slot).bonded = true
            push('3535', [0x08, 0x01])
          }, o.bondDelay)
          return
        }
        entry(slot).bonded = true
        return push('3535', [0x08, 0x01])
      }
      push('3535', [0x07, 0x00])
      // A real ONE+ already bonded to this device sends no 08 01.
      if (o.noBondReply) return
      // bondAfter07: 08 01 only once the OS bond is asked for after 07.
      if (o.bondAfter07) {
        waiting07 = true
        return
      }
      entry(slot).bonded = true
      push('3535', [0x08, 0x01])
    }
  }
  function control(bytes) {
    if (bytes[0] === 0x4e && o.ignoreEgv > 0) {
      o.ignoreEgv--
      return
    }
    if (bytes[0] === 0x4e && o.egvNeedsBond && !linkBonded) return
    if (bytes[0] === 0x4e && o.egv) return push('3534', o.egv)
    if (bytes[0] === 0x59) {
      for (const r of o.backfill) push('3536', r)
      push('3534', [0x59, 0x00])
    }
  }
  return s
}
