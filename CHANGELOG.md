# Changelog

All notable changes to AmazCGM are listed here. The newest version is at the top.

## 1.9.13
- Dexcom ONE+: the watch keeps trying to reopen the app when Zepp OS closes it, so readings no longer stop until you open it.
- Dexcom ONE+: fewer missed readings with a weak signal.

## 1.9.11
- **Dexcom ONE+ needs only the Zepp app.** Enter the pairing code in the AmazCGM settings; no other phone app.
- Dexcom ONE+: fewer missed readings.
- Dexcom ONE+: an old sensor nearby no longer disturbs the new one.
- Dexcom ONE+: the watch recovers a lost sensor key, or pairs again once by itself.
- Dexcom ONE+: fewer pairing popups and vibrations, and a reminder when an open popup pauses readings.
- Dexcom ONE+: when the watch's Bluetooth is blocked, it now tells you to restart the watch.
- Dexcom ONE+: at most one "No glucose" notice per missed reading.
- Alarms: the sound lasts the full time you set, up to 30 s, and alarms no longer go silent after several others.
- Alarms: choose how often a lasting low or high repeats (Off to 120 min; at first 15 min for low, 60 min for high).
- The Zepp app settings show the sensor in use, also a Libre 2+.
- **Dexcom check** starts only when you tap **Run check**.

## 1.9.6
AmazCGM now works with the Dexcom ONE+ in both modes, **Primary** and **Coexistence**. Both were verified on the watch with a live sensor. The watch no longer skips a new Dexcom sensor as an "old sensor". On the Amazfit Active 3 Premium, Dexcom readings no longer stop until **Disconnect** / **Connect**. Libre 2+ readings come back sooner after the signal was blocked, for example after swimming. The watch face now shows how much sensor life is left.

- Libre 2+: readings come back sooner after the signal was blocked, for example after swimming. Right after leaving the water the signal is weak. Each failed connect used to cost one of the sensor's once-a-minute adverts: a 6-minute wait in one log. The watch now acts at once instead of waiting a minute:
  - A connect that fails before the link is up is retried once at once, while the sensor is still advertising (`dc-preacl`). Before, it rebuilt Bluetooth and waited for the next advert.
  - A real drop during login at weak signal (−85 dBm or weaker) ends the login at once (`dc-login-weak`). Before, the watch waited until the next minute.
  - A retry due within 3 seconds starts on the current minute tick.
  - After 13 minutes of empty scans, the watch rebuilds Bluetooth and scans again at once. Before, this could wait until the next minute when the screen was off.

  Strong-signal logins, live readings and Dexcom sensors are not affected.
- Libre 2+: readings no longer stop with **No glucose: watch Bluetooth stuck. Reboot the watch** after a login breaks off in its first second. When the sensor dropped right after the watch built its Bluetooth profile, Zepp OS kept that profile but never told the app about it. Every later login on the same connection then failed (`build false`) until the watch was rebooted. The watch now finds that profile with Zepp OS's `mstGetProfileInstance`, frees it, and logs in again on the same connection (`orphan build-false … n=1`, then `rebuild ok`). It also frees such a profile every time it resets Bluetooth (`orphan freed`).
- Dexcom ONE+: readings no longer stop after a while until **Disconnect** / **Connect**. After a few readings, every try ended with **link down** about 10 seconds after **connected**, with no reading. This was seen on an Amazfit Active 3 Premium in coexist mode.
  - **Cause:** Zepp OS closes the app page often on this watch, sometimes in the middle of a sensor session. The Bluetooth profile and connection of that session were never freed. Every later setup then failed (`build false`, no reply from Zepp OS) until **Disconnect** / **Connect** started over.
  - **Fix:** the watch now frees what a closed page left in Zepp OS's Bluetooth stack:
    - each time the app starts (`resetNative boot pids=…`);
    - when a new page takes over the sensor (`resetNative adopt …`);
    - after any setup that failed (`resetNative setup-failed …`). The next try, five minutes later, starts clean.

    The Libre client has always done this; the Dexcom client never did.
  - Before each connection it also asks Zepp OS whether a connection to the sensor is still open (`mstGetConnIdByRemoteAddr`). If one is, it frees that connection and its profile (`stale conn … id=…`).
  - If a profile build gets no answer from Zepp OS and there is nothing to free, the watch builds it once more 4 seconds later, on the same connection (`rebuild ok`). Zepp's own BLE library lists a profile build without a prepare reply as a known Zepp OS bug.
  - It also frees a half-built profile that Zepp OS kept but never reported, when the sensor dropped during setup (`orphan build-false … n=1`, `orphan freed`, `orphan sweep`).
  - **New log lines** show each step of the setup: `connected id=…` (Zepp's connection slot), `build ok` / `build false`, `prepare-ok …ms`, and `prepare none +…s` when the sensor hung up first.
- Dexcom ONE+: an old Bluetooth bond no longer makes the watch retry every 5 minutes forever without telling the user. On an Active 3 Premium the sensor had dropped the watch's bond while the watch still kept it. Every pairing attempt then failed at the very first step: `build false`, no reply from Zepp OS, and **link down**. The login was never reached, so the existing **old Bluetooth bond** check never ran. The log ruled out connections left behind (`resetNative … pids=0`, no `stale conn`).
  - **New log line:** `bond key=0|1 oldBond=0|1` at every session. `key=0` means the watch is pairing from scratch; `oldBond=1` means Zepp OS still keeps a bond for that sensor.
  - **Pairing retry:** in a pairing, the 4-second rebuild now asks Zepp OS to pair as part of the setup (`rebuild pair=1 ok|false`). That gives it a chance to replace the stale key. Sessions with a stored key never ask, so they never bring up a pairing prompt.
  - **After 3 refused pairings in a row on an address with an old bond** (`setup refused 1/3 (old bond)` …), the watch stops retrying and shows **Watch keeps an old Bluetooth bond / Factory reset the watch to pair**. **Connect** allows one more try, as before.
- Dexcom ONE+: a new sensor is no longer skipped as an "old sensor". A second **Sync** of the same sensor (its serial added or written in another case) counted as a sensor change. That put the sensor's own address on the old-sensor list and wiped its key. The watch then ignored the sensor at every scan (`old sensor ignored`), while the Dexcom app paired with it at once. Seen on an Active Max.
  - **Same sensor:** a Sync with the same code, and a matching or empty serial, now keeps the sensor's address, key and bond.
  - **Old-sensor list:** an address goes on it only when the code changes.
  - **Self-repair:** a watch that already skipped its sensor fixes itself. When a listed address shows up again at least 4 minutes after it was first seen, with no other matching sensor in between, the watch tries it once (`retired sensor probed …`).
    - If it accepts the code, it is taken off the list (`unretired …`) and pairs.
    - If the code is right but the slot is taken (**Phone slot taken**), it is the current sensor all the same: it comes off the list (`unretired … (slot)`) and the slot pause follows.
    - If it refuses the code, it really is the old sensor: it stays on the list, with no **Pairing code rejected** pause, and the status says **Only the old sensor in range**. The refusal is remembered, so the address isn't tried again.
    - The first sighting is saved on the watch at once and counts for 30 minutes. A **Sync**, a restart, or Zepp OS closing the page before the scan ends (seen every 5 minutes on an Active Max) no longer starts the count over.
    - If the configured serial is the advert name (e.g. `DX025h`), the address is taken off the list in the first scan.
  - **Serial added later:** a Sync that adds a serial the watch didn't have keeps the stored key and Bluetooth bond.
  - **Log:** `old sensor ignored` now shows the advert name, and `no advert (old=1)` marks scans that saw only the old sensor.
- Watch face: shows how much sensor time is left.
  - **Text:** next to the watch battery, e.g. **9d 4h**. Under a day it shows **7h 20m**, under an hour **45m**, and **Ended** when the sensor has stopped.
  - **Gauge:** on round watches a ring around the screen edge shrinks clockwise from 12 o'clock. On the Bip Max a bar under the battery row shrinks.
  - **Colours:** both are green above 48 hours, amber from 48 to 12 hours and red under 12 hours.
  - **Sensor life:**
    - Dexcom ONE+: 10 days 12 hours, counted from the sensor's activation time.
    - Libre: counted from the wear time the sensor sends with each reading. It assumes a Libre 2+ (15 days 12 hours) unless the scan from AmazCGM for Android includes the sensor's own maximum life (`maxLifeMinutes`, e.g. 14 days for a Libre 2).
  - Until the first reading from a new sensor, the text shows **--** and the gauge is hidden.

## 1.9.4
**Sync from phone** now reads the scan from the phone's Bluetooth adverts. This needs AmazCGM for Android 1.12 or later; with an older version the watch connects to the phone as before. Verified on the watch with a Libre 2+ (EU) and a Dexcom ONE+ sensor, including on the Amazfit Active 3 Premium.

- **Sync from phone** works on watches that cannot finish a Bluetooth connection to their own Zepp phone, such as the Amazfit Active 3 Premium. The watch connected, waited 48 seconds for an answer and failed with **Transfer from phone failed**, so a Dexcom ONE+ never got its pairing code. With AmazCGM for Android 1.12 or later, the watch reads the scan from the phone's Bluetooth adverts while it searches, without connecting: a Dexcom code takes a few seconds. After the first sync on a fresh install, the watch now starts the sensor link by itself. Before, it waited for **Connect** or the next app start. Amazfit Active 3 Premium is now a build target. Its release QR code is the one shared with the T-Rex 3 Pro 44 mm. With an older AmazCGM for Android the watch still connects, but gives up after 12 seconds without an answer and says **Update AmazCGM for Android**.
- **Sync from phone** no longer stops at **Receiving 1/16**. Some watches report the phone's Bluetooth advert only once per search, so only one piece of the scan arrived. The watch now restarts the search to pick up the next piece. If no new piece arrives for 3 seconds, it connects to the phone and downloads the scan that way. On watches where that connection does not work (Active 3 Premium), it goes back to collecting the pieces. The log shows each piece (`carousel seq …`) and the totals (`carousel raw n=… pulses=…`).
- A new Libre 2+ scan reaches the watch again. If AmazCGM for Android was still showing the previous scan next to the new one, **Sync from phone** saw the previous scan first and stopped with **Up to date**, so the sensor kept rejecting the old unlock. A different scan now always wins, and **Up to date** waits 2 seconds for one.
- Libre 2+: while AmazCGM for Android is visible, the watch no longer connects to the phone as if it were the sensor (`Found AMZCGM`). The phone's Bluetooth advert carries the sensor's address in its text, and the watch matched it. Each such attempt cost about 20 seconds of the sensor's window.

## 1.9.3
- Glucose in mg/dL. The new **Units** row in the menu shows the current unit (**Units - mmol/L** or **Units - mg/dL**); tap it to switch. The watch face, the chart and its scale, the change line, alarms, calibration and notifications all follow. In mg/dL the alarm and calibration buttons step by 1 and 10 mg/dL. Values are still stored in mmol/L, so switching back and forth changes nothing else. The default stays mmol/L.
- Watch face: the change line under the glucose ("+0.2 · 3 min") and the battery are much bigger (36 and 34 px instead of 22 px). A long status line gets smaller until it fits.
- Watch face: glucose in range is green, the same as on the chart screen, instead of white.
- Settings: bigger text on all menu rows and buttons. Some long menu subtitles are shorter so they fit.
- Dexcom ONE+ uses much less battery. The watch lost the time of the sensor's 5-minute broadcast after every reading, so it started searching again 15 seconds later and kept the radio scanning about 290 of every 300 seconds. It now keeps that time and searches only around the next broadcast. Libre 2+ is not affected.
- Dexcom ONE+ recovers by itself when Zepp OS closes the app. The app now reopens itself 15 seconds before the sensor's next broadcast, also when Zepp OS has closed the background service too. Before this, readings could stop for hours until the app was opened by hand. Missed values are filled from the sensor's backfill.
- Dexcom ONE+ reads every 5-minute broadcast when the screen is off. With the screen off, the watch ran the app's timers up to several minutes late, so the search started after the sensor's few-second broadcast and every other reading came 5–10 minutes late, from the backfill. The search now starts from the watch's minute tick, which is on time, just before the broadcast. A search that runs too long is ended at the next minute, which also saves battery.
- Dexcom ONE+: the "No glucose for N min" alert comes at most every 10 minutes, and never just before the sensor's broadcast. Before this, it came every minute, and each one closed the app the watch had just reopened to read the sensor.

## 1.9.2
- Dexcom ONE+ keeps reading when the app is closed and reopened. Before this, readings stopped after the first time the app closed following a reading: the reopened app reused the Dexcom connection kept from the closed one, every Bluetooth step on it took 5 seconds, and the sensor hung up in the middle of the login. The watch now closes the Dexcom connection with the app and starts a fresh one when the app reopens, which is how readings work after a fresh start. The pairing, the Bluetooth bond and the reading schedule are kept.
- Dexcom ONE+: a connection where the watch's Bluetooth steps are confirmed late is logged as `ble queue stalled` and never counts as a lost bond. Before this, two such connections could show **Bluetooth bond lost**, and **Connect** from there led to **Watch keeps an old Bluetooth bond**, although the bond was fine.
- Dexcom ONE+: pairing again with a sensor the watch is already bonded with (after a mode change, or a new Sync of the same sensor) works and keeps reading. Before this, the watch refused such a pairing with **Watch keeps an old Bluetooth bond**, and the one try that **Connect** allowed sent the sensor's "bond" request and ended after one reading: on a watch that already has a bond, Zepp OS reuses the old key and never makes a new one, so the sensor dropped the bond and every later connection was refused (**Bluetooth bond lost**). For a sensor it has bonded with, the watch now checks whether the link is encrypted (the way a normal reconnect does) and sends no bond request (`3534 probe st 0`, `bond kept`). A new sensor, a first pairing or a pairing after a factory reset uses the same order as before, with the bond request right after the encryption request.
- Dexcom ONE+: **Watch keeps an old Bluetooth bond / Factory reset the watch to pair** now shows only for a sensor the watch has bonded with whose bond the sensor dropped. Zepp OS cannot remove that old bond (Android apps such as xDrip+ remove it before every new pairing), so such a pairing can't work. **Connect** allows one try anyway, without the vibration and **Accept the pairing request now**. A new sensor has a new address and pairs normally, with no factory reset. Install updates over the app: uninstalling deletes the record of the bond, and the next pairing breaks it.

## 1.9.1
- The pairing maths no longer needs `BigInt`, which the watch does not have. Before this, pairing stopped with "This watch cannot run Dexcom pairing".
- The pairing maths runs in short slices, so the app stays responsive while it works and **Disconnect** stops it. Before this, opening the app with a new ONE+ could freeze the watch until it was restarted.
- Dexcom mode, chosen in AmazCGM for Android. **Coexistence** (default) pairs the watch on the sensor's smart-watch slot, so the Dexcom app on the phone keeps working. **Primary** pairs on the phone slot and replaces the Dexcom app. The mode shows on the Info screen. Changing it pairs again.
- Dexcom pairing: it now sends the third certificate step and finishes on the sensor's `06 01` reply. In Primary mode, a key the sensor rejects stops the watch until the next Sync instead of pairing again.
- Dexcom key building keeps the screen on and survives the app closing: finished steps are stored, so the watch no longer starts again at **Preparing keys…** every time the screen turns off. Progress shows as **Preparing keys 2/4…**.
- Dexcom: less maths while the sensor waits. The sensor's pairing proofs are no longer checked, which saves about 20 seconds per pairing on the watch.
- Dexcom Bluetooth: each notification switch-on is confirmed before the next, backfill is switched on only after a reading, and the watch asks for an encrypted link when the sensor requires one.
- **Send log** works while a ONE+ is preparing keys: the curve maths pauses while the menu is open. Progress and the result show under **Send log** in the menu.
- Dexcom pairing maths is much faster: it no longer creates new arrays at every step, squares with a dedicated routine and uses a shorter secret where the sensor waits. Once connected it runs almost without pauses. The ONE+ drops the link about 8 seconds after connecting if pairing is not done, and before this the watch needed over a minute. The log shows each pairing step's time and pauses, and after how many seconds the sensor dropped the link.
- When **Send log** fails, the log records what the Zepp app answered.
- Dexcom ONE+ pairing now gets the heavy maths from the phone. The sensor drops the link about 5 seconds after its last message, and the watch needs about 37 seconds for that step, so the Zepp app on the phone computes it in a fraction of a second during the first pairing. Keep the Zepp app open on the phone while the watch pairs; the status says so when the phone cannot be reached. After pairing, readings need no phone.
- Dexcom ONE+ keeps reading after the first pairing. Before this, every reconnect repeated the certificate exchange, waited for a bond reply that an already paired sensor never sends, threw the key away and paired again every 5 minutes. A key the sensor has accepted is no longer thrown away over a missing bond reply.
- Dexcom ONE+: accepting the watch's pairing popup now works. The watch used to send a second pairing request on a timer, which cancelled the pairing the user had just accepted. It now notices the popup (the app pauses while it is shown), waits for the user, and sends nothing to the sensor until the popup is closed.
- Dexcom ONE+ keeps a key that the sensor accepts: the watch no longer pairs again after a few connections without glucose (that replaced a working key). A new key is stored only once the sensor has accepted the watch as owner, so a pairing cut short leaves nothing behind and the next broadcast pairs again. On a reconnect that needs the watch's Bluetooth pairing, the watch vibrates, shows **Accept the pairing request now** and keeps trying for about 20 seconds. **Connect** and **Sync** now always lift a "Key rejected" or "Pairing code rejected" pause. With the phone unreachable, the watch no longer spends a minute building pairing keys it cannot use.
- Dexcom ONE+ pairing copes with the old Bluetooth bond the watch keeps from an earlier pairing: the bond request goes first, the watch vibrates at once and shows **Accept the pairing request now**, and waits up to 20 seconds for the sensor's confirmation, so the popup can be accepted in time. A link that drops while the watch sets up the connection no longer costs a 20-second wait.
- Dexcom ONE+ pairs only while the Zepp app on the phone answers. Without it the watch cannot finish the pairing in time, so it no longer tries: the status says **Open the Zepp app on the phone to pair** and it checks again every 30 seconds.
- Dexcom ONE+ reconnects are simple again: log in with the stored key, ask the watch to encrypt the link with the bond from pairing, then read glucose. No certificate exchange or bond request on reconnects (the sensor refuses them after a login). The first pairing sends the bond request before the watch's Bluetooth pairing. A key from an earlier build is dropped once so the watch pairs again cleanly. Restart the watch before the first pairing with this version.
- Dexcom ONE+ Bluetooth bonding fixed: the watch now asks for its Bluetooth pairing before the sensor's bond request, the order of the only pairing that ever bonded. The other order made the sensor drop the link right after the pairing request, even on a freshly reset watch. The watch remembers its Bluetooth bond with the sensor. A key without that bond is no longer used for reconnects (they could never read glucose); the watch pairs again instead. Once a bond exists, the watch never pairs from scratch on its own, because that makes the sensor drop the bond while the watch keeps its copy: the status says **Pairing again will break the Bluetooth bond** and only **Connect** pairs. A scan without a serial no longer throws the key away, and the log says why a key was dropped. If the watch kept a stale bond from earlier builds, a factory reset of the watch clears it.
- Dexcom ONE+ sensor change: after scanning a new sensor and syncing, the watch drops the old sensor's Bluetooth bond record and ignores the old sensor while it still broadcasts, so the new sensor pairs at once. Before this, an old sensor still advertising could be paired with the new code and end in **Pairing code rejected**, and scans without a serial could pause the new sensor with **Pairing again will break the Bluetooth bond**.
- Dexcom ONE+ keeps reading when the app is closed and reopened, the same way Libre does. Before this, closing the app during a reading left the Dexcom connection hanging, and no reading came until the watch was restarted. The watch now restarts that reading at once, keeps the planned time of the next one, and restarts a reading that hangs after connecting for more than 2½ minutes.
- Dexcom ONE+ no longer stops reading for hours after the app is closed and reopened. The Bluetooth object kept from the closed app could no longer scan, so every attempt ended at once with "scan failed". The watch now replaces it when the app reopens and whenever a scan cannot start, as the Libre code does. If scanning still fails 3 times in a row, the status says **Bluetooth scan unavailable**.
- Dexcom ONE+: when the sensor holds the watch's key but refuses its slot, the watch now says so instead of **Pairing code rejected**. In Primary mode the Dexcom app on the phone takes slot 02 back even when closed. The status then says **Phone slot taken (Dexcom app?) / Use Coexistence, then Sync**, and the watch stops trying instead of pairing again, which only made the sensor hang up. The key is kept. **Key rejected (Primary)** now also points to Coexistence. Every pause is written to the log.
- Dexcom ONE+: when the sensor accepts the watch's key but the link never encrypts, the watch stops after 2 tries with **Bluetooth bond lost / Tap Connect to pair again**. Before this, it called Bluetooth pairing every minute, and each call ended in a "pair?" popup that came only after the sensor had hung up, too late to accept. The status then told you to accept it. When the key was already paired over an earlier bond with the same sensor, the status says **Watch keeps an old Bluetooth bond / Factory reset the watch to pair**, because Zepp OS cannot replace that bond. **Connect** from this pause drops the key and pairs again. A popup that comes after the link dropped is logged (`popup after link down`) and no longer treated as part of pairing. When the app closed while a popup was up, the reopened app no longer thinks the popup is still open (it used to write nothing to the sensor for up to a minute).
- Dexcom ONE+: the watch no longer pairs again with a sensor it already holds a Bluetooth bond for. Zepp OS cannot remove that old bond (Android apps such as xDrip+ remove it before every new pairing), so such a pairing always failed: the "pair?" popup came only after the sensor had hung up, and accepting it ended in "link lost". The status says **Watch keeps an old Bluetooth bond / Factory reset the watch to pair**. **Connect** allows one try anyway, without the vibration and **Accept the pairing request now**. This affects only a sensor the watch has already bonded with. A new sensor has a new address and pairs normally, with no factory reset.
- Dexcom ONE+ pairing: about one pairing in five ended in "link lost" because the sensor refused a J-PAKE packet. Each packet goes in 8 Bluetooth writes without confirmation, and one lost write breaks it. The watch now notices the sensor's refusal (`0a03`, or a hang-up right after round 3) at once instead of waiting 5 s, logs which round was refused, and pairs again 15 s later. The watch now waits for Zepp OS to confirm each write before sending the next, and sends a write again if it was never confirmed, so a lost write no longer breaks the pairing. This covers the J-PAKE rounds, the certificates and the signature. Each packet logs one line (`r1 out 8, completes 8, resent N, refused M`). Writes confirmed by the sensor, tried in a test build, don't work: the sensor refuses them on that channel.
- New menu item **View log** shows the latest log lines on the watch, newest first.

## 1.9.0
- Dexcom ONE+ on the watch, next to Libre 2+ (EU). Sync the 4-digit pairing code from AmazCGM for Android. The watch pairs once, then reads about every 5 minutes. A reading is stale after about 11 minutes. The sensor's own trend is used for the arrow when it sends one.
- A wrong pairing code shows **Pairing code rejected** after 3 tries, and the watch stops trying until a new code is synced. When the sensor is out of range, the watch scans less often instead of almost all the time.
- When the sensor has no glucose, the status says why: warming up, session ended or sensor failed.
- Missed readings are filled in from the sensor's backfill when the watch reconnects.
- Menu item **Dexcom check** scans for a ONE+, asks it for the first pairing packet, tries Bluetooth pairing and times one elliptic-curve multiplication. The result is in the log from **Send log**.
- A Libre scan with or without `sensorType` is stored the same way as before.

## 1.8.6
- New main screen in a minimal watch-face style: date, large time, glucose with its trend arrow, change and age, and the battery level. Glucose is white while in range and coloured only when it is high, low or old.
- Tap the glucose to open the chart screen. To go back to the watch face, tap the glucose again, swipe right, or leave the chart screen untouched for 30 seconds. The app also opens on the watch face every time the screen turns back on.
- New menu item at the top: a red **Disconnect** while the sensor session is on, a green **Connect** while it is off. **Disconnect** (after a confirmation) stops the sensor link and the background service, and the app no longer reopens or reconnects by itself until you tap **Connect**.
- Menu items and buttons in Settings now light up when tapped, so you can see that a tap registered. Scrolling the menu does not highlight items.
- Reconnects about a minute sooner after the sensor drops the link, and no longer pauses for 3 minutes after the first series of failed reconnects. Failed logins at a very weak signal no longer count as a stuck watch Bluetooth.
- Fixed an empty Settings menu after swiping back from **Nearby devices**.
- Longer battery life: on an Amazfit Bip Max the battery dropped from 100% to 70% in 4 days with a reading every minute, which points to roughly 13 days per charge (before: about 8–9 days). Your result depends on the watch and how you use it.

## 1.8.5
- When Zepp OS closes the AmazCGM screen, the watch reopens it about a minute sooner and reconnects to the sensor within seconds instead of minutes.
- Y-axis labels on the chart no longer overlap on round watches; the chart is a little taller there.

## 1.8.4
- Fixed layout for T-Rex 3 Pro 44mm

## 1.8.3

- New way to send a sensor's keys to the watch: in AmazCGM for Android tap **Share JSON**, paste it in Zepp under AmazCGM settings with **Paste JSON**, then tap **Sync from phone** on the watch.
- Direct Bluetooth transfer from AmazCGM for Android to the watch, without the Zepp app. **Sync from phone** tries it first and falls back to the scan pasted in Zepp.
- New **Nearby devices** menu item that lists the Bluetooth devices the watch saw, for troubleshooting.
- The Zepp settings page now shows only the sensor serial and patch info, with the JSON hidden behind a toggle.

## 1.6.5

- Experimental support for Amazfit T-Rex 3, T-Rex 3 Pro (48 mm and 44 mm), Balance 2, Balance 2 XT and Active Max, with layouts for round screens.

## 1.6.4

- Initial public release.
