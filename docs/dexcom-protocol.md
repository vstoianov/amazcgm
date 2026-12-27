# Dexcom ONE+ / G7 protocol notes

The pairing code is derived from xDrip+ `libkeks`, with `Ob1G5StateMachine` and `EGlucoseRxMessage` (GPL-3.0-or-later, JamOrHam). That covers the J-PAKE rounds and proofs, the password encoding, the party ids, the proof signature and the glucose frame layout. The certificates and frame notes are from DiaBLE `DexcomG7.swift` (MIT, Guido Soranzio). The J-PAKE known answers are the vectors in xDrip+ `KeksCryptoTest`. See `NOTICE`.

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
| 3535 | `0200` **indications** | after 3538 is confirmed. If the sensor refuses `0200`, the watch writes `0100` |
| 3534 | `0200` indications | after the `05` auth status. If no `4E` reply comes, the watch writes `0100` and asks once more |
| 3536 | `0100` | after the first `4E` reading, and only when there is a gap to backfill |

Each CCCD write waits for the sensor's confirmation (`mstOnDescWriteComplete`, up to 3 s) before the next one. The log shows `cccd 3535 0200 st 0`; a status of `-1` means no confirmation came. The order matters: a J-PAKE status on 3535 can be followed at once by 160 bytes on 3538, so 3538 must be on first.

iOS encrypts the link by itself when a protected characteristic needs it. The watch does not, so when the 3534 CCCD write comes back with status 5 (insufficient authentication) or 15 (insufficient encryption), it calls `mstPair` once (`bond ask` in the log), waits 1.5 s and writes the CCCD again.

Every characteristic, 3534 included, is declared with its `2902` descriptor in the Zepp profile, or the CCCD write has no target.

The BLE library's write queue waits for a write-complete flag after each write with response. That flag is set only while a `charaWriteComplete` listener is registered, so the client registers one after every profile build. Without it, each write stalls for the 5-second queue timeout.

xDrip+ asks Android to bond when the sensor answers the keep-alive (`Plugin.bondNow` in libkeks). Whether Zepp OS `mstPair` completes that bond is not known until **Dexcom check** is run on a watch. The client logs the boolean `mstPair` returns and continues either way.

## Slots and modes

A G7-family sensor keeps independent pairings, one per slot. The slot is the last byte of the `02` auth request: `02` phone app, `01` receiver or pump, `03` directly connected smart watch. A key is valid only for the slot it was paired on.

The companion app sends `mode` in the Dexcom JSON:

| Mode | Slot | Effect |
|---|---|---|
| `coexist` (default, also when the field is missing) | `03` | The watch pairs next to the Dexcom app, which keeps slot `02`. |
| `primary` | `02` | The watch takes the phone app's slot. The Dexcom app loses the sensor. |

A watch is a separate device and cannot share the link the Dexcom app holds on the phone, so AmazCGM's Coexistence pairs on its own slot. Whether ONE+ accepts slot `03` is still to be seen on a live sensor (slot `01` would be the next candidate).

The watch stores the slot with the key, and drops the key when the mode changes. The mode is part of the scan fingerprint, so changing it in the companion app is applied on the next Sync.

The watch connects, reads, and disconnects, so other clients can use the sensor between readings.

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

1. `02` + 8 random bytes + slot (`03` or `02`, see above)
2. Notify `03` + 8-byte echo + 8-byte challenge. The watch only logs an echo that does not match (`token echo differs`); some firmware differs here. Step 4 decides.
3. `04` + 8-byte AES of that challenge
4. Notify `05 <auth> <bond>`. `auth == 1` is authenticated. `bond == 1` is bonded. `bond == 3` means the sensor wants the keys thrown away. `bond == 2` is what a live ONE+ sent on every connection, before and after a pairing that ended in `08 01` and a reading, so the watch treats it as fine for a sensor it has a bond with.

The `01 00` in DiaBLE's capture notes is the CCCD write, not a command. Opcode `01` is `txIdChallenge`. xDrip+ does not send it, and the watch does not either.

First contact, before step 2, three J-PAKE rounds. Each round is `0A <phase>` (`00`, `01`, `02`), then 160 bytes from the sensor, then 160 bytes from the watch.

If step 5 says authenticated but not bonded:

1. `0B <which> <length uint32 LE>` for certificates 0 and 1, then `0B 02 00000000` (phase 2, no payload; reply `0B 00 02 …`). The sensor answers a 7-byte `0B` whose uint16 at offset 3 is how many bytes it sends on `3538` (some of them can arrive before the `0B`). The watch then sends its own certificate the same way.
2. `0C` + 16 random bytes. The sensor sends 64 bytes on `3538`, then notifies `0C 00` + 16 bytes. The watch signs bytes `[2, 18)` of that notification with SHA-256-with-ECDSA and the app private key, and sends the raw `r || s` (64 bytes) on `3538`.
3. `0D 00 02` (reply `0D …`), then `06 19` and `mstPair`. The `06` reply decides: `06 01` finishes the pairing. `06 00`, or no reply, is the older path: bond `07`, and the sensor notifies `07 00` and `08 01`. The watch waits for each reply for a few seconds and logs what it got.

**A refused round packet (`0a03`, or a hang-up after round 3).** About one pairing in five ended in `link lost` at the same two points:

| Log | What happened |
|---|---|
| `tx 0a01` → `rx 0a03` (19:44, 23:00, 10:56), `tx 0a02` → `rx 0a03` (21:39) | The sensor refused the round packet we had just written (round 1, round 2). It sent nothing more and hung up about 5 s later |
| our round 3 → `tx 02` → link down about 150 ms later (20:01, 21:38) | The sensor refused round 3 |

- **Not the timing:** the pairings that worked had the same timings (1.1–1.7 s from the sensor's last packet to our `02`).
- **Not the maths:** 300 random pairings, 900 packets, all verify with the same code.
- **The writes:** each packet goes as 8 chunks of 20 bytes on 3538, written without response. One lost chunk breaks the packet, and nothing reports it.

So:
- **`0a03` at once.** While waiting for a round, a `0A` with a status other than `00` ends the pairing at once: `pake round N refused 0a03`, code `pakeref`.
- **Round-3 hang-up.** A link drop within 2 s after our round 3 is logged as `pake round 3 refused (link down after r3)`, also `pakeref`.
- **Retry.** On `pakeref` the client pairs again 15 s later, then at the next broadcast.
- **3538 takes no writes with response.** An earlier build tried them after a refusal ("acked" mode). At 22:29, on a freshly reset watch, every chunk came back `write status 3538 -1` and the round was refused; 3535 accepts writes with response in the same connection. The mode is removed.
- **The packets are fine; chunks get lost.** At 22:28 the round-1 packet was refused, and at 22:30 the same packet, byte for byte (keys are kept until round 3 is written), was accepted. 150 phone-built and 300 watch-built key sets all verify.
- **Zepp OS confirms each chunk it sends.** A write without response gets a write-complete callback when it goes out, and a missing callback is a lost chunk:

| Time | Packet | completes | Sensor |
|---|---|---|---|
| 22:48 | r1, r2 | 8, 8 | accepted |
| 22:48 | r3 | 7 | hung up 170 ms after `02` |
| 22:50, 22:52 | r1 | 7 | `0a03` |

  - Every lost chunk still returned success (`refused 0`), and a 70 ms gap didn't prevent the losses.
  - The certificates (25 and 22 chunks) were refused the same way (22:42 `cert 2 refused 0f`, 22:46 `cert 1 refused 0f`).
- **Flow control, as Android paces writes.** `writeChunks` sends a chunk with `io.writeChunk`, which waits up to 400 ms (`CHUNK_CONFIRM_MS`) for its callback before the next chunk goes.
  - A chunk without a callback is sent again, 3 tries in all (`CHUNK_TRIES`).
  - After that the packet is given up (`<label> chunk N not sent`, `pakeref`) and the client retries 15 s later.
  - This applies to r1, r2, r3, both certificates and the signature.
- **One line per packet:** `r1 out 8, completes 8, resent N, refused M`.
- **Not new since 7c920c3.** That commit wrote chunks the same way (without response, 40 ms apart, unconfirmed), and the write code in `lib/ble-master.js` hasn't changed since. It lost fewer chunks before the factory reset only because the radio was quieter. A separate problem that did come with 7c920c3, the 5 s write stall on an adopted client, is under "A kept Dexcom client is no longer adopted".

**Pairing needs the phone.** Round 3 and the key come from the phone (`DEX_SOLVE`); without it the watch needs about 37 s and the sensor hangs up after about 5 s. A pairing therefore starts only when the phone answers: a `DEX_PING` before the scan (else no scan, status **Open the Zepp app on the phone to pair**, retry in 30 s, code `nophone`), and at `found` a phone reply within the last 30 s (else `phone silent Ns, advert skipped`). `shake timeout` in the log means the watch cannot reach the Zepp app at all (Send log fails the same way). Reconnects with a stored key do not need the phone.

**Reconnect** (stored key **with a bond record**, see below): login (`02`…`05`). `bond 1` → 3534; if refused, `mstPair` once (`mstPair true (3534 refused)`) and retry. `bond 2` → `mstPair` once (`mstPair true (reconnect)`), a vibration and **Accept the pairing request now**, up to 2 s for the popup; while it is open nothing is written (`popup shown`, `popup closed`), then 1.5 s for the pairing. Then the 3534 CCCD, retried every 3 s for about 20 s (never while a popup is open), then `4E`. No certificates and no `07`: after a stored-key login the sensor refused the certificates in 6 of 8 tries (`0b0f`), and without them it refuses `07` (`07 0f`). Only `auth 0` or `bond 3` deletes a key.

**3534 needs an encrypted link.** At the first pairing the 3534 switch-on was confirmed 0.1 s after `08 01`. Without the link encrypted it fails (`cccd 3534 0200 st -1` or an ATT error).

**What went wrong before (reading all logs).** The first pairing (19:45) made a bond and read glucose. The first reconnect called `mstPair`, then wrongly repeated certificates and `07`, waited for a new `08 01`, and deleted the key without ever trying 3534. The watch then paired from scratch several times. A new pairing very likely makes the sensor drop its old bond while the watch keeps its own; from then on `mstPair` hangs, 3534 fails, and a cut-off pairing brings up the popup. So the simple reconnect has not run yet on a bond both sides share.

**A new key counts only once the sensor owns it.** At 23:34 a J-PAKE key was accepted in its own session (`auth 1`), its certificates were refused (`cert 1 refused 0f`), and at the next login the sensor refused it (`auth 0 bond 1`, `token echo differs`) while the earlier key from 23:17 (clean certificates, `0D 00`) would still have worked. So `pair()` keeps a new key in memory (`key accepted, not yet owned`) and stores it only on `0D 00`, `06 01` or `08 01` (`key stored`). A pairing that fails before that stores nothing and the next broadcast pairs again. Keys are never dropped for missing glucose (`no data after login N`). Two logins in a row where `mstPair` never got 3534 switched on pause the watch with **Bluetooth bond lost** (see "A bond that holds for one session only" below). An earlier build told the user to accept the popup instead, but that popup comes after the sensor has hung up. (An earlier build re-paired after 3 misses; that replaced the good 23:17 key with one that never became valid.) Keys from builds before `PAIR_GEN = 2` are dropped once.

**Pauses.** A rejected pairing code, or a rejected key in Primary mode, pauses the watch. **Connect** and every finished **Sync** (also "up to date") lift the pause (`clearDexcomPauses` in `shared/session.js`).

**`07` needs the certificates.** The sensor answers `07` with `07 0f` unless the certificate exchange succeeded in the same connection. A status byte `0f` anywhere (`0b0f`, `0c0f`, `070f`) reads as "not allowed in this state". The exchange stops at the first status other than `00` (`cert 1 refused 0f`, code `cert`), and no `07` follows. The BLE library counts writes the stack refused (`refused N` in the per-packet line).

**The pairing popup.** Zepp OS asks "pair with DX02ZB?" when a pending pairing is cut off (the app paused 50 ms after each `link down` that followed `mstPair`), or on a second `mstPair` while one is pending.

**Bond order (decided by the 11:22 test on a factory-reset watch).**

| Watch bond | Order | Result |
|---|---|---|
| none (19:45) | `06 00` → `mstPair` → `07` | `07 00`, `08 01` 1.3 s later, glucose, no popup |
| shared (19:51) | `mstPair` → `07` | `07 00` at once (link encrypted); the old code then never tried 3534 |
| stale (19:56–23:17) | `mstPair` → `07` | `07` gets no reply |
| stale (23:55, 10:58) | `07` → `mstPair` | popup, accepted, no `08 01` |
| none (11:22, after a factory reset) | `07` → `mstPair` | link drops 70 ms after `mstPair` |

So the sensor needs the OS pairing already under way when it gets `07`. `bondLink` runs with `bondFirst`: `06 19` → `06 00` → `mstPair` (`mstPair true before 07`) → `07` at once → `07 00` → `08 01`, one `mstPair` only. The popup-aware wait stays (nothing written while a popup is open, 15 s more after it closes). No reply to `07` after `mstPair` logs `07 stalled after mstPair: watch holds an old bond`; only a factory reset of the watch clears that. On an address the watch has bonded, the client probes 3534 instead of sending `07` (below).

**Bond record** (`dexcomBond.json`, `getWatchBond` in `shared/session.js`): `{ mac, serial, keyHex, at }`, saved on `08 01` or when 3534 switched on (`bond saved`). It lives apart from the Dexcom state because the watch's bond outlives a new scan. Rules:
- A stored key without a bond record for this sensor is dropped (`key dropped: no bond yet`) and the watch pairs again. At 11:22 a key was stored at `0D 00` but the bond step failed. Logging in with it gives `bond 2`, and `mstPair` without `07` never bonds. No bond exists, so pairing again breaks nothing.
- A bond record whose key is gone pauses with **Sensor key lost · pairing again may break the bond / Tap Connect to pair anyway** (`rebond`). A new J-PAKE owner makes the sensor drop its bond (19:52 → 19:56) and the watch cannot drop its own. **Connect** calls `releaseWatchBond()` and allows the pairing. Before pausing, the watch tries to get the key back:
  - **Key lost without a reason** (`keyDropWhy` empty: the state file was cut short or lost): the bond record's key is used again (`key restored from bond record`), if the record's slot matches. The record stores the slot since this change. **Confirmed on a Bip Max (22 Dec, 17:09):** a watch paused on "Pairing again will break the Bluetooth bond" took its key back this way after the app update, logged in (`auth 1 bond 2`) and read glucose; the next 4 readings came with `3534 on without mstPair`.
  - **Key dropped on purpose** (`keyDropWhy` set): while paused, the phone backup is asked every 5 minutes (`GET_DEXKEY`). Only the exact key of the bond record is taken (`no phone key (bond key differs)` otherwise).
  - **No key anywhere** (the phone answered without the matching key): the watch pairs again by itself, once (`no key anywhere: pairing again by itself, once`). The address is in `bondedMacs`, so the bond step probes 3534 and sends no `07`. J-PAKE alone did not break the shared bond at 10:26; the `07` did. The try counts from the first `mstPair` (`autoPairMac`), so an earlier link loss doesn't use it up, and a later reconnect that reads glucose gives it back. Not in Primary after `auth 0` / `bond 3` (`autoPairAllowed`). **Not proven yet:** that the bond holds on later connections.
  - After that try the background service sees this pause (`dexcomPauseOf` → `rebond`): it does not reopen the page, and its **No glucose** notice adds "open AmazCGM and tap Connect".
- A key that has logged in (`owned` or `bondOk`) is not dropped on the first `auth 0` or `bond 3`: `auth refused 1/2: key kept`, retried at the next broadcast. The second refusal in a row drops it (`AUTH_REFUSED_LIMIT`). On the Bip Max (22 Dec), one refusal after a link loss had cost the key and left the watch on the rebond pause. A key that never logged in is still dropped at once.
- The Dexcom state is written twice, `dexcomState.json` and then `dexcomState.bak`. A page killed while writing cuts short only one of them, and a bad or empty file is read from the copy (`dex state read from copy`).
- Every dropped key logs why: `new code`, `new serial`, `slot`, `old gen`, `auth 0`, `bond 3`, `no bond yet`. An empty code or serial in a scan does not count as new.

**Stale bond on the watch.** Since the first pairing (19:45) the watch keeps a Bluetooth bond (LTK) for the sensor. Each later J-PAKE pairing made the sensor drop its copy. `mstPair` then makes the watch encrypt with the old key, the sensor has none, the link stalls and Zepp OS asks "pair?" to replace the key:

| Pairing | Watch already bonded? | `mstPair` before `07` → `07` reply | Result |
|---|---|---|---|
| 19:45 | no | `07 00` in 80 ms, `08 01` 1.3 s later | bonded, glucose |
| 19:56, 19:59, 21:08, 23:17 | yes | none | no bond |

A watch restart does not clear the bond, the watch has no paired-device list, and Zepp OS has no unpair call (only `mstPair`). Android apps can remove a bond and create a new one; Zepp OS cannot. So accepting the popup while the sensor still waits is the only possible way to replace the bond (untested, below).

**Replacing a stale bond (experimental, no log yet).** The current docs list 31 `@zos/ble` functions, and `mstPair` is the only one about pairing; the 3.5–5.0 release notes add none. So the bond can't be deleted, only perhaps replaced through the popup. Both accepted popups (23:55, 10:58) came after `07` → `mstPair`, an order that fails on a clean watch too. **Connect** on a `bondStale` / `bondLost` pause now tries the other order (`bondLink` option `replace`, `popupFirst`):
1. `mstPair`, 300 ms, `mstPair` again unless the popup is already up (a second call while one is pending brings it up).
2. While the popup is open nothing is written. `bond replace: popup +N`.
3. When it closes: `07 after popup`, then `08 01` is awaited. The app can't see whether the user accepted; after a decline `07` stays unanswered.
4. No popup within 2 s: `bond replace: no popup`, then the 3534 probe, no `07`. A bond that is still shared stays.

One try per tap, within 20 minutes (`replaceMac`, `replaceAt`); a Sync never asks for it. `bond replaced (not proven yet)` turns into `replaced bond holds` only when the next reconnect reads glucose, because 20:26 worked for one session only. Otherwise: **Watch keeps an old bond / Factory reset, or wait for next sensor** (`replaceTried`). If logs show it doesn't work, remove it.

**Dexcom check** logs every name in the firmware's `@zos/ble` (`spike ble api …`), in case an undocumented call exists. Nothing unknown is called.

**Why Android clients don't hit this.**
- xDrip+ removes the phone's old bond before every new bonding: `Ob1G5CollectionService.unBond()` calls `BluetoothDevice.removeBond` by reflection, and only then `createBond()`.
- The published Zepp OS BLE API (`@zos/ble`) has `mstPair` and no call to unpair, forget a device, read the pairing state or answer the pairing prompt.
- So on the watch, every pairing after the first runs over the old key.

| Pairing over an old watch bond | Result |
|---|---|
| 19:56, 19:59, 21:08, 23:17 | `07` unanswered |
| 23:55, 10:58 | popup accepted, no `08 01` |
| 20:26 (Connect) | one reading, then every reconnect refused |
| next day (Connect, popup accepted) | link lost |
| 19:45 (first ever), 12:47 (after a factory reset) | bonded, readings, and the reconnect (12:51) works |

**`07` breaks a bond the sensor still shares (10:26 log).** The app had been reinstalled: empty history, no key and no bond file. The watch still kept its bond with DX02ZB from the night before, so **Sync** + **Connect** paired from scratch over it:

| Pairing | Watch bond before | `mstPair` → `07` | `08 01` | 3534 in that session | Next connection |
|---|---|---|---|---|---|
| 19:45, 12:47 | none | `07 00` | 1.3 s later | on | works (12:51) |
| 19:51 (stored key, no J-PAKE) | shared | `07 00` | none | not tried | 19:56: `07` unanswered (stale) |
| 10:26 (after a reinstall) | shared | `07 00` | none | **on**, `glucose 101` | refused: `mstPair`, 3534 `st -1` ×2, `link down +12s`, popup |
| 19:56–23:17 | stale | none | none | off | stale |

- **The bond still worked at 10:26.** 3534 came on without `08 01`, so the link was encrypted with the bond both sides shared. The J-PAKE earlier in that connection hadn't broken it.
- **`07` broke it.** `07` asks the sensor for a new bond. The watch already holds one, so `mstPair` only encrypts with the old key, a new bond is never made, `08 01` never comes, and the sensor is left without a bond for the watch.
- **19:51 shows the same without any J-PAKE.** A stored-key login sent `07` (an old build), got `07 00` and no `08 01`, and the very next connection was already stale.
- The 20:26 row below ("one reading, then every reconnect refused") is the same pattern.

**A 3534 write right after `mstPair` breaks the clean path (12:01, after a factory reset).** One build probed 3534 between `mstPair` and `07` on every pairing:

| | 12:47 (clean watch, worked) | 12:01 (clean watch, probe) |
|---|---|---|
| after `mstPair true before 07` | `tx 07` 45 ms later | 3534 CCCD write |
| | `07 00` after 72 ms | `cccd 3534 st -1` after 146 ms (Zepp OS reported the write failed) |
| | `08 01` after 1.3 s, no popup | "pair?" popup after 206 ms (`ui pause`) |
| | `cccd 3534 st 0`, glucose | `tx 07` at 272 ms, during the popup: no reply, no `08 01` |

- **On a clean watch, `07` must follow `mstPair` at once,** with nothing in between.
- **"`07` unanswered" is no proof of an old bond.** That build marked the address as bonded and asked for a factory reset right after one.

**The 3534 probe now (`bondLink` option `probe = { delayMs, ms }`).** It runs only for an address in `bondedMacs`, the addresses the watch has bonded. That covers a mode change and a new Sync of the same sensor, because the bond file survives those.

| Address | Bond step |
|---|---|
| unknown: first pairing, new sensor, after a factory reset, after an uninstall | `mstPair` → `07` at once → `07 00` → `08 01` (19:45, 12:47). A pairing that doesn't bond only retries at the next broadcast; nothing is marked and nothing pauses. |
| in `bondedMacs` | `mstPair`, 2 s, then the 3534 CCCD (`3534 probe st N`), the timing of the working reconnect (12:51, 23:16). One retry after 500 ms on a quick refusal. Never a `07`. On: `link encrypted by the watch's existing bond: no 07`, `bond kept`, bond record saved with `overOld: false`. Off: `no 07: it cannot bond over the watch bond`, then `pairing could not bond` and **Sensor dropped the Bluetooth bond / Tap Connect, then accept the popup**. |

- **After an uninstall the store is empty,** exactly as after a factory reset, though the watch still holds its bond. The only test that tells them apart (the 3534 write) breaks the clean case. So that case takes the clean path: its `07` makes the sensor drop the bond, and a factory reset follows. Install updates over the app; never uninstall it first.
  - **Active 3 Premium, `build false` before `07` (19–23 Dec): not a bond.** It was read as an old bond until 23 Dec; see "Blocked Bluetooth on the Active 3 Premium" below.
  - **Seen on a Bip Max (21 Dec), same case:** `build ok`, then `link down +0s`, `prepare none +0s`. The stale bond encrypts the link at once and the sensor hangs up. A pairing link that drops within `INSTANT_DROP_MS` (1.5 s) of the profile start, with no prepare, counts the same way (`setup refused n/3 (instant drop)`). Stored-key sessions are not counted.
  - **The phone key backup (`GET_DEXKEY`) is also asked when `bondedMacs` is empty.** A matching key (same code, serial, slot, pairGen) logs in over the bond Zepp OS kept (`key restored from phone for … (store wiped)`).
- **No block before the scan any more.** Pairing over a bond the watch already has is allowed, because it works while the sensor still shares that bond. Connect from the old-bond pause allows one more try (`staleTry`).
- **Not proven yet:** that a J-PAKE pairing without `07` keeps the bond after the link closes.
- **Per address:** a new sensor has a new address with no bond on the watch, so it pairs on the clean path.

**A bond that holds for one session only (20:26 → 21:07).**
- At 13:56 the Dexcom app took slot 02 back and the sensor dropped the watch's bond.
- After the Dexcom app was removed, **Connect** paired again on the same watch, still holding its 12:47 bond. That session read glucose.
- Every reconnect after it failed the same way, 12 times:

```
auth 1 bond 2                 key accepted
mstPair true (reconnect)
cccd 3534 0200 st -1          +5 s and +8 s: the link is not encrypted
link down +12s
ui pause                      40–100 ms after link down: the "pair?" popup
```

- At 12:51, on a factory-reset watch, the same reconnect had 3534 on 2 s after `mstPair`, then glucose.
- So a pairing over an old watch bond encrypts its own session, but the bond doesn't hold: later connections use the watch's old key.
- The popup comes only after the sensor has hung up. Accepting it can't bond anything, and it can start a system pairing attempt that clashes with the next connect: `connect timeout` 44 s after one was accepted.
- No app can accept the popup: Zepp OS gives apps only `mstPair`, and the popup is a system dialog shown while the app is paused.

What the client does:
- **Bond miss.** A stored-key login (`auth 1`) where `mstPair` was asked (bond 2, or bond 1 after a refused 3534) and 3534 never switched on counts as a bond miss.
- **Pause after 2 in a row.** It logs `bond mismatch: 3534 never on after mstPair`, stores `bondLost = '<code>:<slot>'` and pauses: no more `mstPair` and no more late popups. The key is kept until Connect.
- **Status texts:**
  - **Bluetooth bond lost / Tap Connect to pair again**
  - **Sensor dropped the Bluetooth bond / Tap Connect, then accept the popup**, when the bond record is `overOld`
- **`overOld`.** The bond file keeps `bondedMacs`, the addresses the watch has ever bonded (Zepp OS keeps every bond). A new bond record for an address already in that list is marked `overOld`. A factory reset wipes the file. Files from before this change count their record's own address as bonded.
- **Connect from this pause.** `clearDexcomPauses` drops the key and the bond record (`key dropped: bond lost`), and the next broadcast pairs from scratch.
- **A pause less than 3 s after the link dropped** is logged as `popup after link down +Nms`. It isn't taken for a popup of a bond step.
- **Page closed while paused.** `detach()` and `rearmWatchdog()` clear the popup flag. A page closed while paused never sends its resume, and the adopted client used to wait up to 60 s for a "popup" without writing while the sensor hung up.

**A late popup freezes the app (21 Dec, Bip Max, coexist).** At a normal 5-minute reconnect (`mstPair (reconnect)`, 3534 `st -1` twice, `link down +13s`) the popup came up with the screen off and stayed for 17 minutes, until the user closed it. While it is open the page's JavaScript doesn't run at all: no minute tick, no scan timer, no `uiAliveAt`. The service saw the page as dead, but its relaunch alarms (`svc relaunch … (advert)`) were held back until the popup was closed, and its `No glucose for 20 min` came only at 20 minutes. What the watch does now:
- `uiPaused(true)` returns `'late'` for such a pause. The page stores `popupAt` in the live file (`markPopupPause`), and clears it on resume, on a reading and on app open.
- Once the page is confirmed dead (two ticks, about 2–3 minutes), the service posts a vibrating **Close the pairing popup on the watch - readings are paused** (`svc popup notice posted`), at most every 10 minutes. The advert quiet time doesn't apply, because the page is frozen already.
- On resume, a scan whose time has passed starts at once (`resume: scan overdue Ns, kick`).

**Stored-key `build false` that only a restart clears (22 Dec, Bip Max).** From about 03:58 every try for 6 hours was `found → connected → build false → orphan build-false n=0 → rebuild false → link down +10s → resetNative setup-failed pids=0`: Zepp OS refused the GATT profile before any login, and AmazCGM had nothing to free. A restart of the watch cleared it, and readings came back 8 minutes later. Stored-key refusals weren't counted, so the watch retried silently and showed "Scanning…". Now:
- every setup refused (build false and no prepare), pairing or stored key and on any address, counts `keyRefusedN` in the state (`setup refused with key N` / `setup refused in pairing N`), reset by the next prepared setup;
- from the 1st the screen shows **Sensor found · watch Bluetooth refused the link**, also under the scan text;
- at 3 (it was 2) **Watch Bluetooth is blocked / Restart the watch, again if needed**, and `onBleStuck` once (the page's "watch Bluetooth stuck" notice). Retries go on at every advert. What the watch tries before that is under "A leaked profile" below.

**A stored-key link that drops at once (22 Dec, Bip Max, 17:12–17:51).** 3 of 8 broadcasts were lost the same way: `connected` → `build ok` → `link down +0s` 182–198 ms after `connected`, no prepare, no login. The other 5 read glucose, without a restart in between. The retry came 15–61 s later, after the sensor's ~6.5 s window, and scanned about 2 minutes for nothing. Two in a row were counted as a refused setup and raised a false "watch Bluetooth stuck. Reboot the watch".
- **Likely cause, not proven:** the connection was never established. The controller reports it at once and gives up when the first packets go unanswered. The sensor should then still be advertising.
- **Retry in the same broadcast.** A new session starts at once, with no timer (they run late with the screen off): at most 8 retries (5 until 1.9.12), each within 8 s of the first `found` (at 19:08 the sensor was still advertising 5 s after `found`). Logged as `early drop +190ms (no profile), retry 1/8`, then `early drop recovered (retry 1)` or `early drop: broadcast missed (n in a row)`. A retry doesn't change the advert phase, and an empty retry scan doesn't count as "Sensor not seen". After a miss the watch waits for the next broadcast.
- **Counted apart** (`keyDropN`, reset by the next prepared setup). The status is **Sensor dropped the link**; from 6 in a row **Sensor keeps dropping the link / Move closer, or restart the watch**. Never `onBleStuck`.
- Pairings (no stored key) are retried this way too, by scan. Only a drop after the profile was built still counts as a possible stale bond (`setup refused n/3 (instant drop)`).
- **First log (18:53–19:18):** 5 broadcasts had early drops and a retry got a link in 2 of them. Neither gave a reading: one link answered no write, the other ran into the `mstPair` popup below. The `found` line now has the signal strength (`rssi=…`), to see whether a weak signal explains the drops.

**Second log (20:38–21:38, `rssi` −84 to −94).** Retries saved the 20:58 and 21:03 readings; 4 of the 6 broadcasts from 20:42 to 21:08 gave one. 7 of 12 connection attempts dropped after 182–221 ms, also at −84. Other BLE centrals report the same: "connected", then a drop after about 6 connection intervals (HCI 0x3E), fixed by connecting again ([moonleashed #46](https://github.com/eseiker/moonleashed/pull/46), [EmbeddedTestBench #234](https://github.com/dermot-murphy/EmbeddedTestBench/pull/234); below about −88 dBm: [esp-idf #8303](https://github.com/espressif/esp-idf/issues/8303)). The watch now:
- **waits 300 ms after `connected`** before it builds the GATT profile (`LINK_SETTLE_MS`). An early drop then leaves nothing in Zepp OS.
- **retries by address, without a scan,** with a stored key (`direct connect +Nms`, 6 s limit), so one packet from the sensor is enough instead of two. xDrip+ ("minimize scanning") and LoopKit's G7SensorKit connect to a known sensor this way. No answer: `direct connect timeout 1/1`, the connect is cancelled and the same retry scans. The rest of that broadcast only scans; the next one goes direct again. A connect that comes up after its timeout is closed (`late connect dropped`).

**A leaked profile (22 Dec, 21:07:58).** `build ok`, no prepare, link lost after 8 s. From the next broadcast every setup was `build false`, with nothing found to free (`n=0`), also after an app restart; only a reboot helps. For every session, a first pairing too:
- Right after `build ok` the pointer is looked up while the link is up (`instance p=…` or `instance none`) and kept with the known pids.
- No prepare after 5 s (good sessions: 1.2–2.7 s): `prepare none +5s, giving up`. The instance is destroyed first (`instance freed`), then the watch disconnects itself.
- Recovery from `build false`, **not proven:** a rebuild under a new profile name (`rebuild name=DX024q-2 ok|false`), at once with a stored key, after 1.5 s in a pairing; after the 2nd in a row `mstOffAllCb` and a new `BLEMaster` (`BLE rebuilt (build false)`); the alarm at the 3rd.

**Blocked Bluetooth on the Active 3 Premium (13–23 Dec).** Every setup in every log since 13 Dec was `build false` with no prepare. That included the user's phone (`phone build BUILD_FALSE`), two sensors with different addresses (DX02ea, DX02b2), and connect ids 0 and 1. A bond cannot explain that. After a couple of restarts of the watch on 23 Dec the sensor paired and gave readings. So it is the same block as on the Bip Max; what left it behind was not logged. Since then:
- `build false` never marks an address as bonded and never pauses. `repairRefusedBondMark()` removes such marks from older builds once: in `bondedMacs` they made a later pairing leave out `07`.
- **Sync from phone** waits 300 ms before its setup too. Its links dropped after 102 and 205 ms with a profile already asked for. After `BUILD_FALSE` it waits 1.5 s for a prepare, then goes on with the adverts.
- With no stored key, one missed broadcast clears the phase: DX02ea's phase hid DX02b2 from 10:44 to 10:59.
- A fresh launch logs `app <version> (<code>) fw=… os=… api=…`.

**Two sensors in range (23 Dec, Active 3 Premium).** An expired DX02ea next to the new DX02b2 kept the watch from working until it was thrown away. The advert name is not linked to the code or serial ([xDrip docs](https://navid200.github.io/xDrip/docs/Dexcom/G7.html): the last two characters can be anything), so only the pairing code tells which sensor is the right one. Before, any `DX02…` name was accepted even with a stored key: the old sensor refused that key, and two refusals dropped it, on the phone too. That fits the key lost that day, but the moment was not logged. Now:
- **Own sensor (`ownSensor()`):** the address in the bond record, or `mac` with `macOk`, set only when a sensor accepts the code (`rememberOwn`), with its name `advName`. Scans take only that address or that full name (LoopKit's G7SensorKit also connects to the known name only). Others: `other sensor ignored <mac> <name>`. After 30 minutes without the own sensor and another one seen: **Another Dexcom sensor is near / New sensor? Enter its code, then Sync**.
- **Pairing:** a refusal is noted per address (`pairTries`, `code refused by <mac> 1/3`), the phase is cleared, and the next full scan skips that address (`sensor skipped …`). Two pairings in a row without any 3538 data count the same way for one scan (`no answer from …`). If a full scan sees nobody else (`no other sensor in range`), the skipped one may be tried again for 15 minutes, at its own phase. **Pairing code rejected** needs 3 refusals and no other sensor on the list.
- A new code, Connect and Sync clear these notes.

**Keep-alive test (Dexcom check).** Can the ONE+ stay connected like a Libre 2+? No source shows an app keeping it connected between readings. **Keep-alive test** arms `keepTest`; after the next reading the client sends `06 19` once and holds the link up to 2 minutes: `keep-alive test: reply …`, `keep-alive test: link ended by sensor +Ns`. Without it the sensor hangs up after 2–3 s. It is disarmed before sending and normal readings never send it.

**"No glucose" once per missed reading.** The service kept the time of its last "No glucose" in `libreSvc.json`, together with `aliveAt`, and rewrote the file every minute. Reads of it often came back blank, so the time was lost and the notice came every minute (08:53, 08:54, 08:58, 08:59…). It has its own file now (`svcSignal.txt`), and the service also keeps it in memory. For Dexcom it goes out at most once per 5-minute period, only 15 s–2 min after an advert (that reading was missed); with no known phase every 10 minutes.

**Reading age.** The glucose trace includes the 4E `age` (`glucose 131 seq 657 age 4s`), and `egv old Ns: advert before the new reading` when it is over 120 s. A user saw the Dexcom app's values on the watch later; an age near 300 s would mean the watch's advert comes before the sensor's new measurement.

**Reading freshness (22 Dec).** A photo of the Bip Max showed **9 min** next to the newest reading, so the watch was behind the Dexcom app. The face shows `now - at`, where `at` is the measurement time (receipt − `age`).
- The ONE+/G7 wakes for a short Bluetooth window about every 5 minutes, answers one `4E` request per client, and isn't seen again until the next window. xDrip4iOS (`CGMG7Transmitter.swift`) works the same way: one `4E` per wake, `timeStamp = receivedAt - age`, nothing in between. So a reading is at most about 5 min old, and every missed window adds 5 min.
- On 21 Dec the Bip Max missed every other window (21:33 `no reply on 3534`, 21:43 `link down +0s`, 21:53 3534 `st -1`), so the face read 5–10 min.
- The session took about 9 s from `found` to glucose, 2 s of it a fixed popup wait after `mstPair`. On a proven bond (`bondOk`) that wait is gone: the 3534 CCCD write waits for the encrypted link itself, and the retry loop stays.
- A `4E` with no answer in 3 s is sent once more (`glucose request again`) within the same 8 s.
- The glucose trace shows the age and the time since `found`: `glucose 131 seq 657 age 4s +7s`.

**Why not one held link, as with Libre 2+?** A Libre 2+ streams a reading every minute over one connection. The ONE+ only answers requests and ends the link itself. A test build kept the link after each reading (22 Dec, Bip Max): in all 5 sessions the sensor hung up 2–3 s after the reading, 6–10 s after connecting, and sent nothing meanwhile. So the link can't be held, and the test is removed. The watch still lets the sensor end the link after a reading: it waits up to 6 s (`link ended by sensor +3s`, or `link released +6s`), then disconnects. With the hold test 4 of 11 broadcasts had an early drop; after it was removed the watch ended one good link itself, and all 5 later connections dropped early. That sample is too small to prove anything. If the next logs show no difference, remove the wait.

**3534 first on a proven bond (22 Dec).** The Libre 2+ keeps one link; the ONE+ ends its link after each 5-minute window, so what can be kept across connections is the encryption. Every bond-2 reconnect used to call `mstPair`. That cost time in the short window, sometimes stalled (3534 `st -1`, sensor hangs up), and a cut-off `mstPair` is what brings up the "pair?" popup. xDrip4iOS never pairs again: iOS encrypts the link with the stored bond when the protected characteristic is used. Now:
- On a proven bond (`bondOk`), the watch writes the 3534 CCCD without `mstPair` (`mstPair skipped (proven bond)`), waits up to 5 s, then tries it again on the same link.
- If it comes on: `3534 on without mstPair`, `encSelf = 'yes'`, no pairing request at all.
- **Never `mstPair` in that session.** The first version gave 3534 only 1.5 s and then called it. On the Bip Max (22 Dec, 19:18) a slow link got no answer in 1.5 s (usually 0.3–0.9 s), `mstPair` followed, the page paused 130 ms later and stood still for 20 minutes. The watch showed "Pairing with … failed. Please try again".
- After 3 sessions in a row with an accepted login and 3534 never on (`3534 stayed off without mstPair n/3`, `encFails`), `encSelf = 'no'` (`3534 needs mstPair on this watch: mstPair first again`) and the watch calls `mstPair` first again, silently (`mstPair true (reconnect, proven)`). A watch that really needs it misses up to 3 readings once. A new proof of the bond resets the learning.

**A popup during a connection (22 Dec, Bip Max).** Apart from 19:18, the page also paused 163 and 237 ms after `found` (18:42, 19:02), before `connected` and with no `mstPair`; not even the 20 s connect timeout ran after that. The cause is unknown; it fits a system pairing prompt. A pause while connecting or linked is now traced (`ui paused while connecting (found +163ms)`, `ui paused while linked (mstPair +130ms)`) and marked with `markPopupPause`, like the late popup above. The service posts **Close the pairing popup on the watch** once the page is confirmed dead, with its own cooldown. A closed page clears the mark (`markPageClosed`).

**Silent reconnects on a proven bond.** Every bond-2 reconnect used to vibrate and show **Accept the pairing request now**, so the watch buzzed at every reading. Once a stored-key reconnect has switched 3534 on after `mstPair`, the state keeps `bondOk = <mac>` (`bond proven for <mac>`). Later reconnects to that address call `mstPair` without the vibration or the text (`mstPair true (reconnect, proven)`). `bondOk` is cleared with the key, on `bondlost`/`bondstale`, on Connect and when a new scan is applied.

**Without `bondFirst`** (kept for the popup tests only; it fails on the live sensor, see the table above): `06 19`; on `06 01` done (with `mstPair`). Else `07` first (`07 0f` → `bond refused`, return at once). On `07 00`: `mstPair`, a vibration and **Accept the pairing request now**. Then, in 250 ms steps for up to 2 s, `08 01` or the popup. If the popup came up, no further `mstPair` and no writes: the wait for `08 01` pauses while it is open and runs 15 s more after it closes. Only without a popup is `mstPair` called a second time after 2 s. Otherwise `08 01` is waited for until the link drops or about 20 s after `07`. Logged: `bond 07 → 0700`, `mstPair true +Nms`, `popup shown +Nms`, `popup closed +Nms`, `mstPair true again +Nms`, `bond reply 0801` with `bond 08 after N ms`, `no bond reply`, or `link down while waiting for 08 01`.

**The race (23:55).** `07 00`, `mstPair` at +149 ms, the popup 210 ms later, the user accepted after 1.4 s, and 0.2 s after that the previous build called `mstPair` again on a fixed timer. That cancelled the pairing the user had just accepted: no `08 01`, no glucose. The popup pauses the app page (`onPause`) and its dismissal resumes it (`onResume`, logged `ui resume`); the page passes this to the client (`uiPaused`), and the bond steps wait for the user instead of racing them. The screen is held on during Dexcom work, so on this path a pause means the popup.

Removed after testing: certificates and `07` on reconnects, "pair first" (`mstPair` right after connecting killed the link and ended in `GATT timeout`), and the profile flag `pair: true` (no effect).

When the link drops, waiting CCCD writes and the GATT profile wait end at once (`link lost` instead of `GATT timeout` 20 s later) and nothing more is written; the watch no longer calls `mstPair` on a dead link.

The signing nonce is kept and reused: reusing an ECDSA nonce reveals the signing key, and this key is the public app key of every xDrip+ / DiaBLE style client.

The two certificates and the P-256 private key are DiaBLE's `keks_p1`, `keks_p2` and `keks_p3` (the key as PKCS#8), copied verbatim into `shared/dexcom/certs.js`. xDrip+ libkeks carries the same certificates. They identify this style of client. They are not per-sensor. `crypto.test.mjs` checks that the private key's public point is the point inside `keks_p3` and inside the second certificate.

The derived 16-byte key is stored on the watch (`dexcomState.json`) together with the code, serial, MAC, activation time and last sequence. It is saved as soon as the sensor accepts it in the `05` status, before certificates and glucose, so a later failure does not force another pairing. A new code or serial wipes it.

### Changing the sensor

A new scan with a different code or serial (`sameSensor` false in `applyDexcomScan`, `shared/session.js`) wipes the Dexcom state (key, MAC, pauses) and clears the bond record. On a new code the address in the bond record and the stored one go into `retiredMacs` (last 6, in `dexcomBond.json`). An address that had accepted the old code also goes into `provenOld` with that code: it is never probed. Going back to that code frees it.
- The new sensor has a new address with no bond on the watch, so the pairing takes the clean path: phone solve, `mstPair` before `07`, `08 01`, `bond saved`. No factory reset is needed. The old sensor's bond stays in the watch's store (Zepp OS cannot remove it) but belongs to another address.
- A ONE+ keeps advertising for a while after its session ends. `scanOnce` skips retired addresses (`old sensor ignored …`, once per scan).
- The bond record stores the code as well, and `bondFor()` needs serial and code to match. Scans without a serial therefore never tie an old record to a new sensor (which would wrongly pause with `rebond`).

### Wrong code, stale key

The J-PAKE proofs do not depend on the code, so a wrong code passes all three rounds. It shows up as `auth == 0` in the first challenge with the new key. The client reports that as a rejected pairing code. After 3 in a row it stops, shows **Pairing code rejected**, and stores the code as `rejectedCode`. It tries again when a scan JSON with a different code arrives (which wipes the state) or when `rescanApplied()` runs.

A stored key the sensor no longer accepts (`auth == 0`, or `bond == 3`) is deleted. In Coexistence the next advert pairs again with keys built before connecting. In Primary the watch stops instead and shows **Key rejected (Primary)**: in the phone slot this usually means the Dexcom app paired again, and pairing back would take the slot from it. A new Sync starts again. A timeout keeps the key.

**A refused slot is not a wrong key.** In the `03` challenge the sensor hashes our token with its own key, so a matching echo proves that both sides hold the same key. From 18:56 to 19:31 three new pairings on slot 02 (Primary) all got `05 00 02`, with a matching echo every time. The code and the J-PAKE maths were right (about 12 pairings before had got `auth 1`), and the sensor refused the slot. The Dexcom app on the iPhone was set up for the sensor and had taken slot 02 back around 13:56. Closing the app doesn't stop that, and turning its Bluetooth off afterwards didn't free the slot. The only earlier `token echo differs` (23:35 the day before) was a real wrong key.

So `challengeAuth` throws `slot` instead of `key` when the echo matched. It logs the refusal in full, e.g. `auth 0 bond 2 (050002, key matches)`. On `slot` the client:
- keeps the stored key (it is right)
- stores `slotRefused = '<code>:<slot>'` and pauses at once, with no 3 retries, because retrying only made the sensor hang up (`link down +0s`)
- shows **Phone slot taken (Dexcom app?) / Use Coexistence, then Sync** in Primary, or **Watch slot taken by another device** in Coexistence

Connect and Sync lift the pause (`clearDexcomPauses`). Each pause reason is logged once as `paused: <text>`. The key is a function of the pairing code and the ephemeral keys of that handshake, not of the phone, so a key made on the watch is the one later connections use.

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

The advert phase (time of the last advert, modulo 5 minutes) is stored. With a known phase the watch wakes 10 s before the next advert and scans for up to 90 s. Without one it scans a full 5½-minute window.

| Outcome | Next attempt |
|---|---|
| Reading, or a frame with no glucose | the next advert |
| No advert, phase known | the next advert. After 3 misses the phase is dropped |
| No advert, phase unknown | 1, 2, 3 … minutes, up to 10 |
| Error on the link | 15 s once, then the next advert |
| Sensor asks for pairing, or wrong code (below the limit) | 15 s |

Each session has a generation number. `park()`, `stop()` and a restart of a stuck session (one busy longer than a full scan window plus 3 minutes) bump it, and every await in the older session then throws, so two sessions never share the link. Every session ends with one teardown: stop the scan, destroy the GATT profile, disconnect, release the screen. The per-minute tick restarts a sleep timer that is more than 15 s late, and a session connected for more than 150 s (`LINKED_MAX_MS`, `session stuck after connect`).

**Page close: same path as Libre.** Bluetooth runs only in the page; the service only watches and relaunches it. On close the page keeps the client (`holdClient`) and calls `detach()`. On reopen it adopts the client and calls `rearmWatchdog()`. What the old page owned dies with it: timers, the minute tick, and a session in flight.

At 12:56 the page closed 0.5 s into a session. The adopted client stayed "busy" with no minute tick: no reading and no service restart for 26 min.

Now `detach()` marks the client orphaned (`page closed during session` if busy), and `rearmWatchdog()` does what the Libre client does:
- it always rebuilds the minute tick
- it restarts a session that was in flight (`held session cut by page close, restarting`)
- it re-arms the sleep timer for the same time (`held timer rearmed`, or `held timer late, running now`)
- it replaces the `BLEMaster` object (`BLE rebuilt (adopt)`)

**The held BLEMaster object goes bad.** From 14:18 every attempt ended 0.09 s after it started with `scan failed`, for 2.5 hours, after every relaunch of the held client. The radio never scanned. A fresh app start (16:57) scanned normally. The Libre client knows this ("The parked BLEMaster's startScan throws. Rebuild first, then scan.") and creates a new object in `rebootBle`. The Dexcom client now does the same:
- on adoption by a new page, as above
- when `startScan` throws or returns false: it logs `scan threw: <message>` or `scan refused`, logs `BLE rebuilt (scan)`, and scans once more in the same session. If the old object cannot stop its scan, `BLEMaster.StopScanNative()` stops it natively.
- after 3 sessions in a row whose scan could not start even on a new object, the status says **Bluetooth scan unavailable** and the page shows its Bluetooth-stuck notice once. Retries continue.

No link is up when the object is replaced. The bond lives in the watch's Bluetooth stack, so it survives.

**A kept Dexcom client is no longer adopted.** Rebuilding the `BLEMaster` inside the kept client made scans work, but every Bluetooth write then waited 5 s. The page now parks the Dexcom client when it closes (`park()`: link torn down, timers stopped, the session stays wanted) and never holds it. The new page creates a fresh client (`Requesting Bluetooth…`). The key, the bond record, the advert phase and the pauses are all in files, so nothing is lost. A Dexcom client still held from an older build is parked and replaced in `onInit`. Libre keeps its hold/adopt path. `rearmWatchdog()` stays in the client but the page no longer calls it for Dexcom.

The 23:16–00:16 log, after the page closed right after a reading (`page destroy linked=1`) and the next page adopted the client (`BLE rebuilt (adopt)`). In a normal login each step takes about 0.1 s (19:51, 20:00, 12:51, 23:16):

| 23:21 | Step |
|---|---|
| 06.604 | `cccd 3538 0100 st 0` |
| 09.616 | `cccd 3535 0200 st -1` (the 3 s wait ran out) |
| 09.725 | `tx 3535 02` queued |
| 11.696 | `cccd 3535 late st 0`: the 3535 write went out 5 s after the 3538 one |
| 16.800 | `rx 3535 03`: `02` went out 5 s after that |
| 16.856 | `tx 3535 04` queued |
| 21.901 | `link down`: the sensor hangs up 5 s after its last message, before our `04` (due at about 21.8) reached it |

- **The cause is `lib/ble-master.js` `QueueManager`.** It runs one write at a time. After each descriptor write or write with response, it polls a completion flag and gives up after `#queue_timeout = 5000`. On the adopted client the queue never saw the flag, so every queued write held it for the full 5 s. Our own completion callbacks still arrived; that's why we logged `late st 0`.
- **00:14 shows the same stall.** The `04` landed just in time (`05` came 4.99 s later). Then `cccd 3534` took 4.97 s after `mstPair`, and the glucose request came after the sensor had hung up (`no data after login 1`).
- **All 25 sessions from 23:21 to 00:16 ran on an adopted client.** Every session started by a fresh client in earlier logs was fast (`launch relaunch` → `Requesting Bluetooth…` at 18:55 and 21:48).
- **Readings first stopped after a reading.** The page holds a client only after it has had a reading (`hadLive`). So readings worked until the first page close after a reading.
- **Commits.** 7c920c3 started restarting sessions in the adopted client, and its scans failed (above). The `BLE rebuilt (adopt)` fix let it scan, but every write stalled. Both are the same problem: a client and `BLEMaster` created by a page that has closed. The earlier note that the write path was unchanged since 7c920c3 holds only for the write code. 7c920c3 began running that code from a closed page's client.

**A stalled connection is not a lost bond.** A 3538 or 3535 switch-on confirmed after its 3 s wait (`cccd … late`) means the write queue is stalling. These two go on before login and never wait on a bond. Such a connection logs `ble queue stalled (late completions N)`. Its missing 3534 doesn't count as a bond miss and can't trigger the old-bond check. Before this, two stalled logins would have paused with **Bluetooth bond lost**, and Connect from there leads to **Watch keeps an old Bluetooth bond**, though the bond was fine. A late 3534 confirmation still counts, because a bond that really is lost produces those (21:09: `cccd 3534 late st -1`).

### The 11 December log: battery and gaps

**The bond and login were fine.** 07:36–08:06 shows 7 readings in a row, one per advert, each about 4 s from `found` to glucose (`mstPair true (reconnect)`, ~2 s, `3534 st 0`). Every gap began when the page closed, and Bluetooth runs only in the page:

| When | What happened | Readings lost |
|---|---|---|
| 06:38:00 | Zepp OS closes the service (`svc onDestroy`). At 06:41 the page is paused and closed; nothing is left to reopen the app | 06:41 → 07:29 |
| 07:31:02 | `found`, page paused 0.2 s later, closed. The reopened page's connect times out | 1 |
| 08:06:00 | The service is closed again. At 08:10 the page closes. The page restarts a dead service only after 10 minutes and arms its own alarm only after 5, so neither happened | 08:10 → 11:49 |
| 11:51:03 | `found`, page paused, closed. The service reopens the page every 3 minutes (10 times, at hh:mm:04); each is paused 0.7 s after start and closed 25 s later, before the next advert | 11:51 → 13:25 |

**The phase was lost after every reading.** `parseLive` in `shared/session.js` kept `advertPhase` only below 60 000 ms, the Libre limit since 1.6.4. This sensor advertised at hh:m1:03 and hh:m6:03, a phase of 63 s, so every read of the live file turned it into -1. `nextAdvertDelay()` then returned 15 s, and the next scan used the 5½-minute window. The scan counter shows it: `scanS=17` at 07:32, `295` at 07:37, … `2037` at 08:10 with 9 scans. The radio scanned about 290 s of every 300 s. That was the battery drain. The tests used a mocked session, so they never saw the limit. `parseLive` now keeps phases up to 5 minutes. Libre stores only phases below 60 s and its client ignores anything larger, so Libre is unaffected. After each reading the client logs `next scan in Ns (phase Ns)`.

**The "No glucose" notification paused the page.** Once the last glucose was more than 20 minutes old, the service posted "No glucose for N min" on every minute tick. The 10-minute cooldown is in `postSignalAlarm` in `shared/alarms.js`, which the service can't load (`svc alarms lazy=notify-only`), so it called `notify()` directly with no cooldown. In every log where the service was alive and the glucose was over 20 minutes old, the page was paused 2.5–5 s after a service tick: 07:31:02, 11:51:03 and all 10 relaunches from 12:05 to 12:43 today, 15 cases on 5 December, 8 on 6 December. With fresh glucose (07:31–08:10) there was not a single pause. A paused page does nothing (11:51:03: no `connected` and no `connect timeout` in 33 s) and is then closed. So once readings were 20 minutes old, the notifications knocked out every page reopened to recover. The pauses at 06:41 and 08:10, with the service already gone, have another cause.

**Now, for ONE+ only (Libre is unchanged):**
- **"No glucose":** at most every 10 minutes. The time is stored in the service's file (`libreSvc.json`), because Zepp OS restarts the service often. It is never posted in a relaunch tick, or within 90 s before an advert or a planned relaunch. Each post logs `svc signal posted (age N min)`.
- **The page's own alarm:** when the page closes with the session wanted and a retry planned, it sets an alarm that opens it 15 s before the next advert, or after 60 s with no phase (`dex relaunch alarm in Ns`, launch logged `launch relaunch dex`). The due time goes to `dexRelaunch.json`. This works even when the service is gone.
- **The service's relaunch, with a known phase:** it comes from the one minute tick that falls 18–80 s before the advert, with a delay that opens the page 15 s before it (`svc relaunch … in Ns (advert)`). It is skipped while the page's alarm is pending.
- **The timing helpers** are in `shared/relaunch-timing.js`.

### The 11 December evening log: late timers

With the fixes above, the evening log (19:02–21:11) kept the phase (`next scan in 285s (phase 62s)` after every reading), the page never closed (uptime +671 s to +8418 s), and no "No glucose" alert was needed. Zepp OS still closed the service three times; the page restarted it. But only 13 of the 26 adverts were read when they came. The other 13 came from the backfill (`backfill 2`–`4`) 5–15 minutes later.

**With the screen off the page's timers fire late.** After a reading at hh:m6:07 the sleep timer is due at hh:m0:52, 10 s before the advert at hh:m1:02. It fired at 19:11:39, 19:21:58, 19:56:09 and 20:16:32 (17–66 s late), or not at all until the minute tick's `timer late, running now` at hh:m2:00 (8 times). Either way the scan began after the advert, which lasts about 6.5 s: the sensor was found at 20:11:08.5 but not from 19:56:09.6. The 75 s scan window's timer was late too: five scans ran about 4 minutes to the next advert, others ended 25–80 s late. `scanS` rose from 342 to 2794 between 19:06 and 21:09, about a third of the time. The minute tick (`Time.onPerMinute`) was on time throughout (hh:mm:00.2–01.0). Only the readings at 19:51 and 21:11, just after the watch was used, were on time.

A late scan also moved the phase: found at 20:11:08, at the scan's own start, it set the phase to 69 s until 20:26.

**Now:**
- **Minute-tick start:** the last minute tick at least 1 s before the advert starts the scan (`minute start, advert in Ns`), when the planned wake is for that advert or earlier (`tickStartDue`). For phase 62 s that is the hh:m1:00 tick, about 1–2 s before the advert; for any phase at most 61 s before. The 10 s-early timer stays; whichever comes first starts the session.
- **Overdue scan:** a minute tick that finds the scan running past its window plus 15 s ends it as a miss (`scan timer late, stopping`), and the next advert is planned as usual.
- **Phase only from a running scan:** a found less than 1 s after the scan started doesn't update the phase (the sensor was already advertising). Three misses in a row still drop the phase.

### The 26 December log: the app stays closed

Bip Max, 1.9.11, 17:48–19:10: 17 broadcasts, 6 read. Every link that was set up gave a reading. The 11 misses:

- **6 while the app was closed.** The page closed at 18:12:24 and 18:42:19 and set one alarm (16 s, 23 s). Zepp OS never opened the app; the user did, 20 and 6 minutes later. In all logs so far about 6 of 26 such alarms were ignored. The cause is not known.
  - The service skipped the 18:17 broadcast because the last reading was under 10 minutes old, then was closed itself.
  - Now the page sets 12 alarms, one 15 s before each broadcast of the next hour (`dex relaunch alarms in 16s, then every 5 min (12)`). Opening the app cancels them. If some passed unused, the next start logs `relaunch alarm missed: due Ns ago, N left`.
  - The service no longer looks at the age of the reading, and takes over when the alarms have run out.
  - The page starts a service that is not running after 70 s of silence (`svc not running, start`). Before, it waited 10 minutes.
- **4 on a weak link** (rssi −76, −91, −94, −88). A quick reconnect by address now waits 6 s instead of 2 s. A setup without an answer is tried once more in the same broadcast (`setup silent, retry once`).
- **1 because the scan began too late.** At 18:58:02 the sensor was heard 4.4 s into its broadcast, and that became the phase. The 19:02:00 tick was then 61.9 s ahead, over the 61 s limit, so the scan began at 19:03:01.
  - A broadcast heard up to 8 s late now moves the phase by 1 s at most (`heardPhase`).
  - The minute tick starts the scan up to 70 s ahead. This replaces the 61 s of 11 December.

**The first 1.9.12 log (26 December, 22:27–23:23).** 12 broadcasts, 7 read. The app was closed twice, and both times the alarm reopened it 13–14 s before the next broadcast. All 5 misses were weak or no signal: 3 scans heard nothing, and 2 broadcasts had links dropped at once (rssi −88 to −92). Two faults of ours:

- **Direct reconnect was off.** Two misses in a row switched it off until the app restarted, so retries scanned (0.6–1.7 s each, direct 0.6–0.9 s). Now a miss counts only for its own broadcast, and up to 8 retries fit in the 8 s window.
- **A healthy service was restarted.** At 22:29:01 and 23:13:01 its file read back empty while it was being written, the second time during a sensor connection. An empty file no longer counts when the service was seen in the last 5 minutes (`svcBlankRestart`).

`no advert` now logs what the scan heard: `no advert (heard 6, best -61)`. With other devices heard, the sensor is out of reach; `heard 0` points to the watch's scan.

Elliptic-curve points are kept in Jacobian coordinates through each scalar multiplication, and proofs are checked with one combined multiply (Shamir's trick). One multiply takes about 1 ms on a desktop, down from 12 ms.

## What a live sensor still has to answer

- Does the sensor answer on 3535 with indications (`0200`), as xDrip+ sets it? **Dexcom check** writes `0A 00` with `0200` and, if nothing arrives on 3535, again with `0100`, and logs the byte counts. Change `AUTH_CCCD` in `shared/dexcom-client.js` if only `0100` works.
- Does Zepp OS deliver indications through `mstOnCharaNotification`? The same check answers it.
- Does 3534 take an indication (xDrip+) or a notification? The client tries `0200`, falls back to `0100` once, and logs which one answered.
- Does `mstPair` finish a bond the sensor accepts? **Dexcom check** logs the call. The full client logs it again during the certificate step, together with the `08` reply.
- How long one P-256 multiplication takes on the Bip Max: about 3.4 s (**Dexcom check**: 6 multiplications in 20.4 s).

### Curve maths on the watch

- **The sensor's limit.** A ONE+ drops the link about **5 s after its last packet** when no answer comes. Logged three times within 0.1 s: rounds 1–2 done 1.6 s after `Pairing…`, then `link down +8s`, 5.3 s into the watch's round 3. Nothing found extends it: the `06` keep-alive works only after login. Phone apps never reach the limit because their maths is native code and takes milliseconds; the official app finishes J-PAKE, certificates and proof in about 3 s.
- **The watch is too slow.** One P-256 multiplication takes about **13 s** on a Bip Max (`keys 54051 ms (pauses 695, 9365 ms)` for 3.5 multiplications; **Dexcom check** shows `P-256 mul 20422 ms` for one). Round 3 and the key need about 2.8 multiplications after the sensor's round 3 arrives, about 37 s.
- **Phone-assisted pairing.** So that maths runs on the phone, in the Zepp side service (`shared/dexcom/assist.js`, the same code; 10 ms in Node). The page sends requests through `hooks.onAssist` (`askSideService` in `page/index.js`):
  - `DEX_KEYS` (6 s): the four key stages, before the scan. Stored as `pendingKeys` like keys built on the watch (`keys phone N ms`).
  - `DEX_SIGN` (6 s): a prepared ECDSA nonce `{ r, 1/k }` for the certificate step, stored as `signNonce` and used once (`sign nonce phone N ms`). Kept ready before every scan, so the stored-key path that still needs certificates never waits on a multiplication either.
  - `DEX_SOLVE` (3 s): after the sensor's round 3, our round 3 and the key (`solve phone N ms`).
  - `DEX_PING`: every 20 s while scanning to pair and once at `found`. When it fails the status adds **Open the Zepp app on the phone to pair**.
  - The watch sends random seed bytes with `DEX_KEYS`/`DEX_SIGN`; each secret is the phone's random bytes XOR a slice of the seed, so a poor random source on the phone does not weaken it.
  - What leaves the watch: key pair B's secret, the sensor's public points and the 4-digit code, to the user's own phone over the Zepp link. The resulting key comes back. After pairing, readings use only the stored key (AES) and never need the phone.
  - Without a phone answer every step falls back to the watch (`solve phone failed … ms: …`), which works on faster watches and in the tests.
- **Order of round 3.** After round 2 the watch asks for the sensor's round 3 at once (`0a02`), then solves. The prepared keys are dropped only just before our round 3 is written (`onCommit` in `pakeRounds`): a link lost before that keeps them, because only public values were sent. `sensor rounds a b c` logs the first 4 bytes of each sensor round, to see whether a sensor repeats them across connections.
- **Slices.** The maths shares the page's only thread with taps, drawing and the Zepp phone link. On the app page a pause costs much more than the delay asked for: 4 multiplications took 80 s there, against 3.4 s each on the small Dexcom check page. So pauses are kept few. Two profiles:
  - Before connecting: 50 ms of work, then a 10 ms pause.
  - Linked: 1000 ms of work, then a 1 ms pause. The UI is frozen for those seconds.
  - Each stage logs its pauses: `keys 14000 ms (pauses 120, 3100 ms)`, `r3 …`, `key …`. A stage cut short logs as `r3 cut …`.
- **No allocation in the inner loops.** `bn.js` has in-place forms (`mmulTo`, `msqrTo`, `addTo`, `subTo`; the output may be an input) and a dedicated squaring. `p256.js` keeps a Jacobian accumulator and twelve scratch values, so a point doubling or addition allocates nothing. In Node a multiplication went from 14 ms to 2 ms.
- **Short key pair B.** The secret x2 of key pair B is 128 bits (`SHORT_SECRET_BITS` in `jpake.js`), so round 3 (x134·x2s, with x2s = x2·code at most 160 bits) and the key need less work while the sensor waits. The cost: recovering x2 from its public point takes about 2^64 curve operations instead of 2^128. Proof nonces stay 256 bits. A short nonce next to a short secret would let a listener test all 10 000 codes offline. Stored stages carry `v: 2`; older ones are rebuilt.
- **Fewer inversions.** The three points that make round 3's base are summed in one Jacobian pass (`sum` in `p256.js`), with one inversion instead of two.
- **Held in the menu.** While the settings menu is open, the maths before connecting waits completely (`holdMaths`), from before the first stage as well as at every pause, so **Send log** works while keys are built. Once linked it never waits.
- **Pairing traffic.** Every write to 3535 and every message from it is logged by its first two bytes (`tx 3535 0a00`, `rx 3535 0501`), and each finished 3538 stream read by its size (`rx 3538 160b`). This shows where a pairing stops, before or after the sensor's replies.
- **Link down.** When the sensor drops the link, the log says `link down +Ns` (seconds since `connected`), and the maths stops at its next pause instead of running on for a dead link. `rounds 1-2 N ms` shows how long the first two exchanges took.
- **Key in one pass.** The shared point x2·(B − x2s·X4) is computed as x2·B + (x2·x2s)·(−X4) with one `multiplyAdd` (Shamir's trick) instead of two multiplications.
- **Rounds 1 and 2 before the scan.** They are built before scanning (four stages, one multiplication each), and every finished stage is stored as `pendingKeys` in the Dexcom state. The page closes when the screen goes off, so a reopened page continues from the last stored stage instead of starting over. The screen is kept on while keys are built and while the watch talks to the sensor. A set of keys is used for one J-PAKE only and is deleted when pairing starts.
- **No proof checks while connected.** The client does not verify the sensor's three Schnorr proofs (`CHECK_SENSOR_PROOFS` in `shared/dexcom-client.js`). Each check is about one multiplication while the sensor waits, and the key does not depend on them. They only guard against a fake sensor, and a 4-digit code is guessable anyway. Point-on-curve checks still run.
- **Maths left while connected.** Round 3 (a 160-bit and a 256-bit multiplication) and the key (one 256-bit Shamir pass), about 2.8 multiplications, done by the phone when it answers. The log names each stage with its time (`solve phone`, or `r3` and `key` on the watch; `sign prepared` or `sign`).
- The watch's QuickJS has no `BigInt`. The curve maths runs on the plain-number limb arithmetic in `shared/dexcom/bn.js`, which is slower; that is why the time-critical part of pairing runs on the phone.
- Whether ONE+ drops the official app while the watch is connected. Not measured. The client disconnects after the reading and sleeps until about 10 seconds before the next expected advert.
- What the ONE+ advert name holds after `DX02`. The watch takes any `DX02…` name (or a stored MAC, or a nameless advert with service `FEBC`). A serial is used as a filter only when it is written as a full advert name (`DX02…`).

## Notes for users who want the details

- **Primary and the Dexcom app.** Closing the Dexcom app is not enough: on an iPhone, iOS wakes it in the background and it takes the slot back. Turning its Bluetooth off afterwards does not give the slot back to the watch. With the Dexcom app installed for the sensor, use Coexistence.
- **Uninstalling.** An uninstall wipes the key and the bond record on the watch, while Zepp OS keeps the bond. The Zepp app holds a backup of the key; reinstalling the Zepp app deletes that too. Without any key, a new pairing with the same sensor may be refused.
- **Signal.** `rssi` in the log: about −90 is weak, −70 is good. Wearing the watch on the same side as the sensor helps.
- **Sync from AmazCGM for Android.** After a scan or **Save code** the phone is visible for 10 minutes under the Bluetooth name `AMZCGM`. With version 1.12 or later the watch reads the scan from the phone's adverts, without connecting. When no new piece arrives for 3 seconds, or with an older version, it connects and downloads the scan. If Sync reports "Not found", **Nearby devices** lists what the search saw. A Dexcom ONE+ can also be set up this way.

## Tests

`npm test` runs, besides the crypto known answers:

- `shared/dexcom/flow.test.mjs`: the protocol steps against a scripted sensor (`fake-sensor.mjs`). That sensor checks our J-PAKE proofs as `client`, the challenge MACs and the ECDSA signature.
- `shared/dexcom/client.test.mjs`: `dexcom-client.js` itself, with the BLE library, storage and timers replaced by the mocks in `test-mocks/`. It covers first pairing, reconnect, backfill, kick while busy, park mid-scan, a rejected stored key and the wrong-code pause.
- `shared/session.test.mjs`: the real `shared/session.js` on in-memory storage and files. A 63 s advert phase survives the live file, along with the service's "No glucose" time and the page's relaunch time.
- `shared/relaunch-timing.test.mjs`: the next advert, the page's and the service's relaunch delays (exactly one service tick per advert), the minute-tick scan start (1–61 s before the advert for any tick offset), and the notification cooldown.
