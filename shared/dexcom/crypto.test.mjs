// Known-answer vectors and party ids from xDrip+ (libkeks, KeksCryptoTest;
// GPL-3.0-or-later, JamOrHam): https://github.com/NightscoutFoundation/xDrip
import { createECDH, createHash, createCipheriv, createVerify, createSign, generateKeyPairSync, randomBytes } from 'node:crypto'

// The watch has no BigInt. Remove it so any leftover use fails here.
delete globalThis.BigInt

const { equal, generator, isOnCurve, multiplyGenerator, order, pointsEqual, prime, setPause, small, timeScalarMul, to32, uncompressed } = await import('./p256.js')
const { sha256 } = await import('./sha256.js')
const { challengeMac, encryptBlock } = await import('./aes128.js')
const {
  PARTY_CLIENT,
  PARTY_SENSOR,
  SHORT_SECRET_BITS,
  authHash,
  encodePacket,
  keyPair,
  parsePacket,
  passwordInt,
  randomScalar,
  round12,
  round3,
  shortSharedKey,
  validateRound12,
  validateRound3,
  zeroKnowledgeHash
} = await import('./jpake.js')
const { fromBytes } = await import('./p256.js')
const { appCertificates, appKeyDer, appPrivateKey, embeddedPublicPoint } = await import('./certs.js')
const { prepareSign, sign, signNonceFromHex, signNonceToHex, signPrepared } = await import('./ecdsa.js')
const {
  authReply,
  authRequest,
  backfillRequest,
  joinPackets,
  parseAuthChallenge,
  parseAuthStatus,
  parseBackfillRecord,
  parseEgv,
  readingFromEgv,
  splitPackets
} = await import('./frames.js')

function hex(s) {
  return Uint8Array.from(s.match(/../g).map((b) => parseInt(b, 16)))
}
function hexs(b) {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
}
function eq(a, b, msg) {
  if (hexs(a) !== hexs(b)) throw new Error(msg + '\n ' + hexs(a) + '\n ' + hexs(b))
}
let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

check('BigInt is gone for this run', typeof BigInt === 'undefined')
check('prime is p-256', hexs(to32(prime())).startsWith('ffffffff00000001'))
const G = generator()
check('generator on curve', isOnCurve(G))
const twoG = await multiplyGenerator(small(2))
check(
  '2G',
  hexs(to32(twoG.x)) === '7cf27b188d034f7e8a52380304b51ac3c08969e277f21b35a60b48fc47669978'
)
check('nG is infinity', await multiplyGenerator(order()) === null)
for (let i = 0; i < 8; i++) {
  const ecdh = createECDH('prime256v1')
  const priv = i === 0 ? Buffer.from('00'.repeat(31) + '01', 'hex') : randomBytes(32)
  priv[0] &= 0x7f
  ecdh.setPrivateKey(priv)
  eq(uncompressed(await multiplyGenerator(fromBytes(priv))), ecdh.getPublicKey(), 'public key matches node ' + i)
}
check('public keys match node', true)

const abc = sha256(new TextEncoder().encode('abc'))
eq(abc, hex('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'), 'sha abc')
check('sha matches node', hexs(sha256(Uint8Array.from([1, 2, 3, 4]))) === createHash('sha256').update(Buffer.from([1, 2, 3, 4])).digest('hex'))

const key = hex('000102030405060708090a0b0c0d0e0f')
const block = hex('00112233445566778899aabbccddeeff')
const enc = encryptBlock(key, block)
eq(enc, Uint8Array.from(createCipheriv('aes-128-ecb', key, null).update(block)), 'aes nist-ish')

const macKey = hex('33e4b5478bf3727d3a676fd6adb75f44')
const token = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])
eq(challengeMac(macKey, token), hex('76fdaee906c3110d'), 'recorded challenge mac')
eq(authHash(macKey, token), hex('76fdaee906c3110d'), 'authHash alias')

// Known answers from xDrip+ KeksCryptoTest, recorded on Bouncy Castle 1.68.
const CLIENT_PARTY = new TextEncoder().encode('client-party')
const SENSOR_PARTY = new TextEncoder().encode('sensor-party')
const keyA = await keyPair(fromBytes(hex('11'.repeat(32))))
const keyB = await keyPair(fromBytes(hex('22'.repeat(32))))
const sensor1 = parsePacket(hex(
  '51a7580833898ea1b183cbd7350a4099078c6ef1c1e18e970cd7683035f25e7d0110522712b0b5a7cff081685486984a' +
  '94e6831edac46e7360fa9d834a7a81a1edeab6fc45c97110bc9f7cef0becace85bfc768d33d409ff64c4c7e0c922e1ff' +
  'f22661f15220c6294475d1060c6c573297143bbe23e4466fbc7ccb764d6d867e0bded280eb4c38df57795f236029eaa4' +
  '4c65306dca427ada187c4c631e31a3ef'
))
const sensor2 = parsePacket(hex(
  '5b36890dacbd7c9a96bb74a1ee28b3d2d75b72e09a20ef25cf8e6fd8a9f0350d0e14bed8d4682a34d83538bdff5b96e8' +
  '9a6666ec0db5745d02fa1210072df75a4381f3f4115793ae6704c02a35a13f47b36269c9609c90d7efe6aceb6c89fcc0' +
  '0fa195ae7040ad6a6c3d58d07fd10a4d706e3231ce5b5d9876d1855a8d62297f73122abbb136ee834f784ef64745b2f9' +
  'c53bbf18362450f668bf0940e492e6c8'
))
const sensor3 = parsePacket(hex(
  'e2d02560c3a02f7bbcf5fafd0d7c702d9038bbb6b59ae7d3df3c2ed7c3ce9f1ae2ba70cf25ce4236ca2fccf771354b0f' +
  '49ea2b5f8717145319f9c5588fc10482964d8b4dc86e7d4f066e87eb7ed898c400c0a3dc9ce50024764fc1364a4767fe' +
  '966e0a75e8a8b8c59e59b032469ed58c82bf164915bf2928ef575054703c9a5c7248adfce990688c7b989191413733f6' +
  '8fc35957ba44994c07b441a70aa18d86'
))
check('recorded round1', await validateRound12(sensor1, SENSOR_PARTY))
check('recorded round2', await validateRound12(sensor2, SENSOR_PARTY))
const ours = await round3(keyA.pub, keyB.priv, sensor1.pub, sensor2.pub, '123456', CLIENT_PARTY)
eq(
  ours.bytes.subarray(0, 64),
  hex('869c88768b238d9a0032b4b7fa3f27720ead967bbb7c63c4d9106d25e3c791e2592843004e57e21abee19a77d43c88cb1769bd5ab7c51ab6a5eb6f35f6222eca'),
  'recorded round3 points'
)
check('recorded round3', await validateRound3(keyA.pub, keyB.pub, sensor1.pub, sensor3, SENSOR_PARTY))
eq(
  await shortSharedKey(sensor3.pub, sensor2.pub, keyB.priv, '123456'),
  hex('33e4b5478bf3727d3a676fd6adb75f44'),
  'recorded short key'
)
const zk = zeroKnowledgeHash(G, (await keyPair(fromBytes(hex('05')))).pub, (await keyPair(fromBytes(hex('07')))).pub, CLIENT_PARTY)
check('zk hash', hexs(to32(zk)) === '2086b293f8edf0eedd87ac1e22d1413c343619eb1614aaedce04848f052ef2c7')

// Both sides, same 4-digit code, agree. Wrong code does not.
const a1 = await keyPair()
const a2 = await keyPair()
const b1 = await keyPair()
const b2 = await keyPair()
const aR1 = await round12(a1, PARTY_CLIENT)
const aR2 = await round12(a2, PARTY_CLIENT)
const bR1 = await round12(b1, PARTY_SENSOR)
const bR2 = await round12(b2, PARTY_SENSOR)
check('live r1', await validateRound12(parsePacket(bR1.bytes), PARTY_SENSOR))
check('live r2', await validateRound12(parsePacket(bR2.bytes), PARTY_SENSOR))
const aR3 = await round3(a1.pub, a2.priv, parsePacket(bR1.bytes).pub, parsePacket(bR2.bytes).pub, '1155', PARTY_CLIENT)
const bR3 = await round3(b1.pub, b2.priv, parsePacket(aR1.bytes).pub, parsePacket(aR2.bytes).pub, '1155', PARTY_SENSOR)
check('live r3 a', await validateRound3(a1.pub, a2.pub, parsePacket(bR1.bytes).pub, parsePacket(bR3.bytes), PARTY_SENSOR))
const ka = await shortSharedKey(parsePacket(bR3.bytes).pub, parsePacket(bR2.bytes).pub, a2.priv, '1155')
const kb = await shortSharedKey(parsePacket(aR3.bytes).pub, parsePacket(aR2.bytes).pub, b2.priv, '1155')
eq(ka, kb, 'both sides agree')
const wrong = await shortSharedKey(parsePacket(bR3.bytes).pub, parsePacket(bR2.bytes).pub, a2.priv, '1156')
check('wrong code differs', hexs(wrong) !== hexs(ka))

// The watch's short key pair B: proofs still verify and both sides agree.
{
  const s2 = await keyPair(randomScalar(SHORT_SECRET_BITS))
  check('short secret is short', s2.priv.slice(6).every((limb) => limb === 0))
  const sR2 = await round12(s2, PARTY_CLIENT)
  check('short r2 proof verifies', await validateRound12(parsePacket(sR2.bytes), PARTY_CLIENT))
  const sR3 = await round3(a1.pub, s2.priv, parsePacket(bR1.bytes).pub, parsePacket(bR2.bytes).pub, '1155', PARTY_CLIENT)
  const tR3 = await round3(b1.pub, b2.priv, parsePacket(aR1.bytes).pub, parsePacket(sR2.bytes).pub, '1155', PARTY_SENSOR)
  check('short r3 proof verifies', await validateRound3(b1.pub, b2.pub, parsePacket(aR1.bytes).pub, parsePacket(sR3.bytes), PARTY_CLIENT))
  const k1 = await shortSharedKey(parsePacket(tR3.bytes).pub, parsePacket(bR2.bytes).pub, s2.priv, '1155')
  const k2 = await shortSharedKey(parsePacket(sR3.bytes).pub, parsePacket(sR2.bytes).pub, b2.priv, '1155')
  eq(k1, k2, 'short secret: both sides agree')
}
check(
  '6 digit gains 00 prefix',
  equal(passwordInt('123456'), fromBytes(Uint8Array.from([0x30, 0x30, 0x31, 0x32, 0x33, 0x34, 0x35, 0x36])))
)
check('4 digit is ascii', equal(passwordInt('1155'), fromBytes(new TextEncoder().encode('1155'))))

const pub = await multiplyGenerator(fromBytes(appPrivateKey()))
check(
  'app key matches cert point',
  hexs(to32(pub.x)).startsWith('5118c35e9e41e7e0654fee801c52a9')
)

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const msg = hex('000102030405060708090a0b0c0d0e0f')
const raw = await sign(fromBytes(Buffer.from(privateKey.export({ type: 'sec1', format: 'der' })).subarray(7, 39)), msg)
// The scalar sits in the SEC1 encoding; pull it from JWK instead.
const jwk = privateKey.export({ format: 'jwk' })
const d = fromBytes(Buffer.from(jwk.d, 'base64url'))
const sig = await sign(d, msg)
const der = createSign('SHA256').update(msg).sign({ key: privateKey, dsaEncoding: 'der' })
const verify = createVerify('SHA256')
verify.update(msg)
// Our signature is raw r||s. Convert to DER for node.
function rawToDer(rawSig) {
  function trim(off) {
    let i = off
    while (i < off + 31 && rawSig[i] === 0) i++
    const body = rawSig.subarray(i, off + 32)
    const pad = body[0] & 0x80 ? 1 : 0
    const out = Buffer.alloc(2 + pad + body.length)
    out[0] = 0x02
    out[1] = pad + body.length
    if (pad) out[2] = 0
    Buffer.from(body).copy(out, 2 + pad)
    return out
  }
  const r = trim(0)
  const s = trim(32)
  const seq = Buffer.alloc(2 + r.length + s.length)
  seq[0] = 0x30
  seq[1] = r.length + s.length
  r.copy(seq, 2)
  s.copy(seq, 2 + r.length)
  return seq
}
check('ecdsa verifies', verify.verify(publicKey, rawToDer(sig)))

// Prepared nonce: same signature as sign() with that nonce, and it verifies.
{
  const k = fromBytes(randomBytes(32))
  const pre = signNonceFromHex(signNonceToHex(await prepareSign(k)))
  const fast = signPrepared(d, msg, pre)
  check('prepared signature equals sign()', hexs(fast) === hexs(await sign(d, msg, k)))
  const v2 = createVerify('SHA256')
  v2.update(msg)
  check('prepared signature verifies', v2.verify(publicKey, rawToDer(fast)))
  check('malformed stored nonce rejected', signNonceFromHex({ r: '00', kInv: '' }) === null)
}

const egv = parseEgv(hex('4e00d507000009000001050061000601ffff0e'))
check('egv glucose', egv && egv.glucose === 97 && egv.sequence === 9 && egv.age === 5 && egv.txTime === 0x7d5 && egv.rate === 0.1)
const reading = readingFromEgv(egv, 1_000_000)
check('egv mmol', Math.abs(reading.mmol - 97 / 18.016) < 1e-9 && reading.at === 1_000_000 - 5000)
const none = parseEgv(hex('4e0000000000000000000000ffff067f'))
check('egv none', none && none.glucose === null && none.rate === null)
const rec = parseBackfillRecord(hex('45a100009600060ffc'))
check('backfill', rec.txTime === 0xa145 && rec.glucose === 150 && rec.state === 6 && rec.rate === -0.4)
const parts = splitPackets(hex('00'.repeat(45)), 20)
check('split', parts.length === 3 && parts[2].length === 5 && joinPackets(parts).length === 45)
const req = authRequest(hex('0011223344556677'))
check('auth req', hexs(req) === '02001122334455667702')
check('auth req slot 03', hexs(authRequest(hex('0011223344556677'), 3)) === '02001122334455667703')
check('auth reply', hexs(authReply(hex('0102030405060708'))) === '040102030405060708')
const ch = parseAuthChallenge(hex('03' + '11'.repeat(8) + '22'.repeat(8)))
eq(ch.echo, hex('11'.repeat(8)), 'echo')
eq(ch.challenge, hex('22'.repeat(8)), 'chal')
check('status', parseAuthStatus(hex('050101')).authenticated && parseAuthStatus(hex('050101')).bonded)
const bf = backfillRequest(0x10, 0x20)
check('backfill cmd', hexs(bf) === '591000000020000000')
check('packet roundtrip', equal(parsePacket(encodePacket(G, twoG, small(3))).hash, small(3)))

// Time slicing: with a 0 ms slice the hook runs on every loop step.
{
  const k = fromBytes(hex('54fd40eafbe36079e92056a79b7b69c672fb35452179a3f3a30c00402c4a71c3'))
  const plain = await multiplyGenerator(k)
  let pauses = 0
  setPause(async () => {
    pauses++
  }, 0)
  const sliced = await multiplyGenerator(k)
  check('sliced multiply gives the same point', pointsEqual(plain, sliced))
  check('sliced multiply pauses often', pauses > 100)
  setPause(async () => {
    throw Object.assign(new Error('stop'), { code: 'stopped' })
  }, 0)
  let code = ''
  try {
    await multiplyGenerator(k)
  } catch (e) {
    code = e.code
  }
  check('a throwing hook aborts the multiply', code === 'stopped')
  setPause(null)
}

const timed = await timeScalarMul()
check('scalar mul finishes', timed.ok && timed.ms >= 0)

// xDrip+ libkeks Config stores the party ids as hex read by Util.hexStringToByteArray,
// which puts the second digit of each pair in the high nibble.
function xdripHex(str) {
  const out = new Uint8Array(str.length / 2)
  for (let i = 0; i < str.length; i += 2) out[i / 2] = (parseInt(str[i + 1], 16) << 4) + parseInt(str[i], 16)
  return out
}
check('xDrip ALICE is client', hexs(xdripHex('36C69656E647')) === hexs(PARTY_CLIENT))
check('xDrip BOB is server', hexs(xdripHex('375627675627')) === hexs(PARTY_SENSOR))

const keyPoint = uncompressed(await multiplyGenerator(fromBytes(appPrivateKey())))
check('key matches the point in keks_p3', hexs(embeddedPublicPoint(appKeyDer())) === hexs(keyPoint))
check('key matches the point in keks_p2', hexs(embeddedPublicPoint(appCertificates()[1])) === hexs(keyPoint))

console.log('scalar ms', timed.ms)
console.log(n, 'checks')
