/**
 * Scripted Dexcom sensor for the flow and client tests. It plays the sensor
 * side of J-PAKE with the party id "server", checks our proofs as "client",
 * checks the challenge MACs and the ECDSA signature, and serves EGV and
 * backfill. Replies go to opts.deliver(id, bytes), or to s.queues.
 */

import { fromBytes, modInverse, mod, multiplyAdd, multiplyGenerator, order, generator } from './p256.js'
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
function ecdsaVerify(pub, message, sig) {
  const N = order()
  const r = fromBytes(sig.subarray(0, 32))
  const s = fromBytes(sig.subarray(32, 64))
  const z = mod(fromBytes(sha256(message)), N)
  const w = modInverse(s, N)
  const R = multiplyAdd(generator(), mod(z * w, N), pub, mod(r * w, N))
  return !!R && mod(R.x, N) === r
}

export function fakeSensor(opts) {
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
    ...opts
  }
  const appPub = multiplyGenerator(fromBytes(appPrivateKey()))
  const sa = keyPair()
  const sb = keyPair()
  const sR1 = round12(sa, PARTY_SENSOR)
  const sR2 = round12(sb, PARTY_SENSOR)
  const queues = { '3534': [], '3535': [], '3536': [], '3538': [] }
  let phase = -1
  let inbound = []
  let inboundWant = 0
  let w1 = null
  let w2 = null
  let challenge = null
  let popChallenge = null
  const log = []
  const s = {
    queues,
    log,
    signatureOk: false,
    proofsOk: true,
    get key() {
      return o.key
    },
    get bonded() {
      return o.bonded
    },
    set(patch) {
      Object.assign(o, patch)
    },
    onWrite(id, bytes) {
      log.push(id + ' ' + hexs(bytes))
      if (o.silent) return
      if (id === '3538') return inboundBytes(bytes)
      if (id === '3534') return control(bytes)
      if (id === '3535') return auth(bytes)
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
  function inboundBytes(bytes) {
    inbound.push(Uint8Array.from(bytes))
    const all = joinPackets(inbound)
    if (all.length < inboundWant) return
    const got = all.subarray(0, inboundWant)
    inbound = []
    inboundWant = 0
    if (phase === 0 || phase === 1) {
      const pkt = parsePacket(got)
      if (!pkt || !validateRound12(pkt, PARTY_CLIENT)) s.proofsOk = false
      if (phase === 0) w1 = pkt
      else w2 = pkt
    } else if (phase === 2) {
      const w3 = parsePacket(got)
      if (!w3 || !validateRound3(sa.pub, sb.pub, w1.pub, w3, PARTY_CLIENT)) s.proofsOk = false
      o.key = shortSharedKey(w3.pub, w2.pub, sb.priv, o.code)
    } else if (phase === 'pop') {
      s.signatureOk = ecdsaVerify(appPub, popChallenge, got)
    }
  }
  function auth(bytes) {
    const op = bytes[0]
    if (op === 0x0a) {
      phase = bytes[1]
      inboundWant = 160
      let pkt
      if (phase === 0) pkt = sR1.bytes
      else if (phase === 1) pkt = sR2.bytes
      else pkt = round3(sa.pub, sb.priv, w1.pub, w2.pub, o.code, PARTY_SENSOR).bytes
      // The real sensor interleaves the 0A ack between its packets.
      pushChunks('3538', pkt.subarray(0, 120))
      push('3535', [0x0a, 0x00, phase])
      pushChunks('3538', pkt.subarray(120))
      return
    }
    if (op === 0x02) {
      if (!o.key) return
      const token = bytes.subarray(1, 9)
      challenge = Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2])
      push('3535', [0x03, ...authHash(o.key, token), ...challenge])
      return
    }
    if (op === 0x04) {
      const ok = hexs(bytes.subarray(1, 9)) === hexs(authHash(o.key, challenge))
      const bond = o.bondByte != null ? o.bondByte : o.bonded ? 1 : 2
      push('3535', [0x05, ok && o.authenticated ? 1 : 0, bond])
      return
    }
    if (op === 0x0b) {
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
    if (op === 0x06) return push('3535', [0x06, 0x00])
    if (op === 0x07) {
      push('3535', [0x07, 0x00])
      o.bonded = true
      push('3535', [0x08, 0x01])
    }
  }
  function control(bytes) {
    if (bytes[0] === 0x4e && o.ignoreEgv > 0) {
      o.ignoreEgv--
      return
    }
    if (bytes[0] === 0x4e && o.egv) return push('3534', o.egv)
    if (bytes[0] === 0x59) {
      for (const r of o.backfill) push('3536', r)
      push('3534', [0x59, 0x00])
    }
  }
  return s
}
