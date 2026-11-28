# Dexcom ONE+ / G7 protocol notes

Checked against xDrip+ `libkeks`, `Ob1G5StateMachine` and `EGlucoseRxMessage` (GPL-3.0-or-later, JamOrHam), and DiaBLE `DexcomG7.swift` (MIT, Guido Soranzio). The J-PAKE known answers are the vectors in xDrip+ `KeksCryptoTest`.

ONE+ and G7 use the same exchange. The watch treats `sensorType` 769 as ONE+ and 770 as G7. This release pairs ONE+ only: `parseScanJson` rejects 770 as not supported. To turn G7 on, add it to `isSupportedType` in `shared/sensor-config.js`. The client already picks the `DXCM` prefix for it.

## Advertising and GATT

| Item | Value |
|---|---|
| Advertised 16-bit service | `FEBC` (`0000FEBC-0000-1000-8000-00805F9B34FB`) |
| GATT service | `F8083532-849E-531C-C594-30F1F86A4EA5` |
| Control (write) | `…3534…` |
| Authentication (write + notify) | `…3535…` |
| Backfill (notify) | `…3536…` |
| J-PAKE / certificate payload (write + notify), 20-byte packets | `…3538…` |
| ONE+ name prefix | `DX02` |
| G7 name prefix | `DXCM` |

The full 128-bit characteristic UUIDs share the suffix `849E-531C-C594-30F1F86A4EA5`. They are not Bluetooth-base UUIDs, so a 16-bit tail of the whole UUID is `4EA5` for every one of them. Code must match the `3534` / `3535` / `3536` / `3538` short id inside the UUID.

Client characteristic configuration, as xDrip+ `Ob1G5StateMachine` sets it (`setupNotification(ExtraData)`, then `setupIndication(Authentication)`; `setupIndication(Control)` before data). DiaBLE's capture shows 3534 and 3536 turned on only after the auth status.

| Characteristic | CCCD | When |
|---|---|---|
| 3538 | `0100` notifications | right after the GATT profile is built |
| 3535 | `0200` **indications** | right after 3538 |
| 3534 | `0200` indications | after the `05` auth status. If no `4E` reply comes, the watch writes `0100` and asks once more |
| 3536 | `0100` | after the `05` auth status |

Every characteristic, 3534 included, is declared with its `2902` descriptor in the Zepp profile, or the CCCD write has no target.

The BLE library's write queue waits for a write-complete flag after each write with response. That flag is set only while a `charaWriteComplete` listener is registered, so the client registers one after every profile build. Without it, each write stalls for the 5-second queue timeout.

xDrip+ asks Android to bond when the sensor answers the keep-alive (`Plugin.bondNow` in libkeks). Whether Zepp OS `mstPair` completes that bond is not known until **Dexcom check** is run on a watch. The client logs the boolean `mstPair` returns and continues either way.

A ONE+ typically has a single connection slot. The watch connects, reads, and disconnects, so the official app can use the sensor between readings. Whether the official app is displaced during those few seconds has not been measured on a live sensor.

## Pairing code and party ids

The J-PAKE password is the unsigned big-endian integer of the code's ASCII bytes. A 4-digit ONE+ code `"1234"` is the bytes `31 32 33 34`. xDrip+ prefixes a 6-digit code with `30 30` (`"00"` + digits). ONE+ codes are 4 digits, so the prefix is not used.

Proofs the watch creates are bound to the party id `client` (`63 6c 69 65 6e 74`). Proofs the sensor sends are checked against `server` (`73 65 72 76 65 72`).

xDrip+ stores those ids as the hex strings `36C69656E647` and `375627675627` (`ALICE` and `BOB` in libkeks `Config`). Its `Util.hexStringToByteArray` puts the second digit of each pair in the high nibble, so they decode to `client` and `server`. `crypto.test.mjs` pins that decoding.

## J-PAKE

Curve is NIST P-256. A round packet is 160 bytes: X1, Y1, X2, Y2, Schnorr proof, 32 bytes each, big-endian, no `04` prefix. The zero-knowledge hash is SHA-256 of four length-prefixed items (4-byte big-endian length, then the bytes):

1. generator, uncompressed (`04 || X || Y`, 65 bytes)
2. `g * v` (the commitment), uncompressed
3. the public point being proved, uncompressed
4. the party id

The hash is reduced mod the curve order. The proof is `(v - hash * private) mod n`.

Round 1 uses key A, round 2 uses key B. Neither depends on the sensor, so both packets are built before the connection. Round 3 and the shared key wait until the sensor's packets arrive.

Shared secret: `K = (B3 - X4 * (x2 * password)) * x2`, where `B3` is the sensor's round-3 point, `X4` its round-2 point, and `x2` is our key B. The AES key is the first 16 bytes of SHA-256 of the 32-byte X coordinate of `K`.

Reconnect: AES-128-ECB of `(token || token)` , first 8 bytes. The watch checks those 8 bytes against the sensor's `03` message, then returns the same function of the 8-byte challenge that follows them.

`shared/dexcom/crypto.test.mjs` pins this to the xDrip+ recorded packets (short key `33e4b5478bf3727d3a676fd6adb75f44`, challenge mac `76fdaee906c3110d` for token `0102030405060708`) .

## Auth sequence

On `3535`, commands. On `3538`, the long payloads, split into 20-byte writes.

1. `02` + 8 random bytes + `02`
2. Notify `03` + 8-byte echo + 8-byte challenge
3. `04` + 8-byte AES of that challenge
4. Notify `05 <auth> <bond>`. `auth == 1` is authenticated. `bond == 1` is bonded. `bond == 3` means the sensor wants the keys thrown away.

The `01 00` in DiaBLE's capture notes is the CCCD write, not a command. Opcode `01` is `txIdChallenge`. xDrip+ does not send it, and the watch does not either.

First contact, before step 2, three J-PAKE rounds. Each round is `0A <phase>` (`00`, `01`, `02`), then 160 bytes from the sensor, then 160 bytes from the watch.

If step 5 says authenticated but not bonded:

1. `0B <which> <length uint32 LE>` for certificates 0 and 1. The sensor answers a 7-byte `0B` whose uint16 at offset 3 is how many bytes it sends on `3538` (some of them can arrive before the `0B`). The watch then sends its own certificate the same way.
2. `0C` + 16 random bytes. The sensor sends 64 bytes on `3538`, then notifies `0C 00` + 16 bytes. The watch signs bytes `[2, 18)` of that notification with SHA-256-with-ECDSA and the app private key, and sends the raw `r || s` (64 bytes) on `3538`.
3. `0D 00 02` (reply `0D …`), keep-alive `06 19` (reply `06 00`), `mstPair`, then bond `07`. A bonded sensor notifies `07 00` and `08 01`. The watch waits for each reply for a few seconds and logs what it got. A missing reply is logged, not fatal.

The two certificates and the P-256 private key are DiaBLE's `keks_p1`, `keks_p2` and `keks_p3` (the key as PKCS#8), copied verbatim into `shared/dexcom/certs.js`. xDrip+ libkeks carries the same certificates. They identify this style of client. They are not per-sensor. `crypto.test.mjs` checks that the private key's public point is the point inside `keks_p3` and inside the second certificate.

The derived 16-byte key is stored on the watch (`dexcomState.json`) together with the code, serial, MAC, activation time and last sequence. It is saved as soon as the sensor accepts it in the `05` status, before certificates and glucose, so a later failure does not force another pairing. A new code or serial wipes it.

### Wrong code, stale key

The J-PAKE proofs do not depend on the code, so a wrong code passes all three rounds. It shows up as an echo mismatch (or `auth == 0`) in the first challenge with the new key. The client reports that as a rejected pairing code. After 3 in a row it stops, shows **Pairing code rejected**, and stores the code as `rejectedCode`. It tries again when a scan JSON with a different code arrives (which wipes the state) or when `rescanApplied()` runs.

A stored key the sensor no longer accepts (echo mismatch, `auth == 0`, or `bond == 3`) is deleted, and the next advert pairs again with keys built before connecting. A timeout keeps the key. The key is a function of the pairing code and the ephemeral keys of that handshake, not of the phone, so a key made on the watch is the one later connections use.

## Glucose and backfill

Write `4E` on `3534`. The reply (little-endian), from DiaBLE and xDrip+ `EGlucoseRxMessage`:

| Offset | Field |
|---|---|
| 0 | `4E` |
| 1 | status |
| 2 | `txTime` uint32, seconds since activation |
| 6 | sequence uint16 |
| 8 | ignored uint16 |
| 10 | age uint16, seconds |
| 12 | glucose uint16. Low 12 bits are mg/dL. `0xFFFF` means no value |
| 14 | algorithm state |
| 15 | trend int8, mg/dL per minute times 10. `0x7F` means no trend |

The watch reports `mmol = mg/dL / 18.016` and `at = now - age`. The trend byte, when present, drives the arrow. History slope is the fallback.

A reading whose sequence equals the stored one is not delivered again.

Byte 14, the algorithm state, follows G7SensorKit `AlgorithmState`. When there is no glucose the watch shows it: 2 is warm-up, 1/15/24/26 session ended, 11/12/16/17/19–22/25 sensor failed, 18 temporary issue.

Backfill, when the sequence jumped: write `59` + start uint32 + end uint32 (seconds since activation, capped at 24 hours) on `3534`. Records arrive on `3536`, 9 bytes each: timestamp uint24, skipped byte, glucose uint16, state, skipped byte, rate int8. Same glucose and rate encoding as the live frame. The sensor ends the stream with a `59` notification on `3534`. The watch waits up to 10 s for it and parses each notification separately, so one short packet does not shift the records after it.

## Timing and retries

The advert phase (time of the last advert, modulo 5 minutes) is stored. With a known phase the watch wakes 10 s before the next advert and scans for up to 75 s. Without one it scans a full 5½-minute window.

| Outcome | Next attempt |
|---|---|
| Reading, or a frame with no glucose | the next advert |
| No advert, phase known | the next advert. After 3 misses the phase is dropped |
| No advert, phase unknown | 1, 2, 3 … minutes, up to 10 |
| Error on the link | 15 s once, then the next advert |
| Sensor asks for pairing, or wrong code (below the limit) | 15 s |

Each session has a generation number. `park()`, `stop()` and a restart of a stuck session (one busy longer than a full scan window plus 3 minutes) bump it, and every await in the older session then throws, so two sessions never share the link. Every session ends with one teardown: stop the scan, destroy the GATT profile, disconnect, release the screen. The per-minute tick restarts a sleep timer that is more than 15 s late.

Elliptic-curve points are kept in Jacobian coordinates through each scalar multiplication, and proofs are checked with one combined multiply (Shamir's trick). One multiply takes about 1 ms on a desktop, down from 12 ms.

## What a live sensor still has to answer

- Does the sensor answer on 3535 with indications (`0200`), as xDrip+ sets it? **Dexcom check** writes `0A 00` with `0200` and, if nothing arrives on 3535, again with `0100`, and logs the byte counts. Change `AUTH_CCCD` in `shared/dexcom-client.js` if only `0100` works.
- Does Zepp OS deliver indications through `mstOnCharaNotification`? The same check answers it.
- Does 3534 take an indication (xDrip+) or a notification? The client tries `0200`, falls back to `0100` once, and logs which one answered.
- Does `mstPair` finish a bond the sensor accepts? **Dexcom check** logs the call. The full client logs it again during the certificate step, together with the `08` reply.
- How long one P-256 multiplication takes on the Bip Max. The same page times one multiplication. Rounds 1 and 2 are computed before the scan so the sensor is not waiting on them. Round 3, the key and the proof checks (about 8 multiplications) still run while it is connected.
- Whether `BigInt` exists in the watch's QuickJS. The page says so if it does not. The crypto modules do not call `BigInt` until a Dexcom session starts, so a Libre session still loads.
- Whether ONE+ drops the official app while the watch is connected. Not measured. The client disconnects after the reading and sleeps until about 10 seconds before the next expected advert.
- What the ONE+ advert name holds after `DX02`. The watch takes any `DX02…` name (or a stored MAC, or a nameless advert with service `FEBC`). A serial is used as a filter only when it is written as a full advert name (`DX02…`).

## Tests

`npm test` runs, besides the crypto known answers:

- `shared/dexcom/flow.test.mjs`: the protocol steps against a scripted sensor (`fake-sensor.mjs`). That sensor checks our J-PAKE proofs as `client`, the challenge MACs and the ECDSA signature.
- `shared/dexcom/client.test.mjs`: `dexcom-client.js` itself, with the BLE library, storage and timers replaced by the mocks in `test-mocks/`. It covers first pairing, reconnect, backfill, kick while busy, park mid-scan, a rejected stored key and the wrong-code pause.
