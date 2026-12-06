# Changelog

All notable changes to AmazCGM are listed here. The newest version is at the top.

## 1.9.0
- Dexcom ONE+ on the watch, next to Libre 2+ (EU). Sync the 4-digit pairing code from AmazCGM for Android. The watch pairs once, then reads about every 5 minutes. A reading is stale after about 11 minutes. The sensor's own trend is used for the arrow when it sends one.
- A wrong pairing code shows **Pairing code rejected** after 3 tries, and the watch stops trying until a new code is synced. When the sensor is out of range, the watch scans less often instead of almost all the time.
- When the sensor has no glucose, the status says why: warming up, session ended or sensor failed.
- Missed readings are filled in from the sensor's backfill when the watch reconnects.
- Menu item **Dexcom check** scans for a ONE+, asks it for the first pairing packet, tries Bluetooth pairing and times one elliptic-curve multiplication. The result is in the log from **Send log**.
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
