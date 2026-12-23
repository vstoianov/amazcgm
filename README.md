# AmazCGM

[![Latest release](https://img.shields.io/github/v/release/vstoianov/amazcgm)](https://github.com/vstoianov/amazcgm/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/vstoianov/amazcgm/total)](https://github.com/vstoianov/amazcgm/releases)

**CGM glucose readings directly on your Amazfit watch, over Bluetooth, with no phone in the loop.**

**Current supported sensors**: Libre 2+ (EU), Dexcom G7/ONE+

For Libre 2+ (EU) the watch connects to the sensor itself, unlocks the Bluetooth stream and shows a new reading every minute. For Dexcom G7/ONE+ the watch pairs once with the 4-digit code. The sensor does not stream: it wakes about every 5 minutes, and each time the watch connects, reads the new value (filling gaps from the sensor's backfill) and disconnects. The sensor would hang up a few seconds later anyway. Your phone can be off, at home or out of battery. You need a phone only once per sensor: NFC in AmazCGM for Android for Libre, or, for ONE+, typing the pairing code in the Zepp app (no extra phone app needed) and keeping the Zepp app open during the first pairing.

> [!WARNING]
> **AmazCGM is not a medical device.** It is an independent hobby project. It is not made, approved or supported by Abbott, Dexcom, Zepp Health or Amazfit.
> Readings can be late, wrong or missing, and alarms can fail. **Do not make treatment decisions from this watch.** Confirm with your official reader, the official app or a finger-stick.
> You use it entirely at your own risk.

<p align="center">
  <img src="docs/images/watch-face.jpeg" width="320" alt="AmazCGM main screen on an Amazfit Bip Max: 5.2 mmol/L, raising trend arrow and a 6-hour glucose chart with low and high limits">
</p>

<!-- TODO: add a link to a short demo video -->

## Features

- Watch-face style main screen: date, large time, glucose with trend arrow, and battery. Tap the glucose for the chart screen; tap it again, swipe right or wait 30 seconds to return to the watch face, which is also shown whenever the screen turns back on
- Live glucose in mmol/L with trend arrow and change since the last reading
- Chart with 3, 6 and 12 hour windows; tap to step back through up to 72 hours of history
- Low and high alarms with vibration and sound, also when the app is in the background
- Optional calibration against finger-stick values
- Automatic reconnect when the sensor goes out of range, with a background service that reopens the app if the watch closed it
- Debug log you can copy from the Zepp app settings, for bug reports

## Screenshots

<table>
  <tr>
    <td align="center"><a href="docs/images/main.jpg"><img src="docs/images/main.jpg" width="220" alt="Main screen with current glucose, trend arrow and chart"></a></td>
    <td align="center"><a href="docs/images/menu.jpg"><img src="docs/images/menu.jpg" width="220" alt="Menu: sync from phone, chart range, alarms, calibrate"></a></td>
    <td align="center"><a href="docs/images/menu-2.jpg"><img src="docs/images/menu-2.jpg" width="220" alt="Menu, page 2: calibrate, info, send log, back"></a></td>
  </tr>
  <tr>
    <td align="center">Main screen</td>
    <td align="center">Menu</td>
    <td align="center">Menu, page 2: info and log</td>
  </tr>
  <tr>
    <td align="center"><a href="docs/images/alarms.jpg"><img src="docs/images/alarms.jpg" width="220" alt="Alarms screen: low alarm 3.9 and high alarm 7.0 mmol/L with sound settings"></a></td>
    <td align="center"><a href="docs/images/high-alarm.jpg"><img src="docs/images/high-alarm.jpg" width="220" alt="High alarm settings: limit, sound, duration and test sound"></a></td>
    <td align="center"><a href="docs/images/calibrate.jpg"><img src="docs/images/calibrate.jpg" width="220" alt="Calibration screen: enter a finger-stick value, save or clear"></a></td>
  </tr>
  <tr>
    <td align="center">Alarms</td>
    <td align="center">High alarm settings</td>
    <td align="center">Calibration</td>
  </tr>
</table>

## Requirements

| Watch | Screen | Status |
|---|---|---|
| Amazfit Bip Max | 432×514 | Tested daily |
| Amazfit Bip 6 | 390×450 rectangular | Experimental |
| Amazfit T-Rex 3 | 480×480 round | Experimental: layout checked, sensor link not yet tested |
| Amazfit T-Rex 3 Pro (48 mm / 44 mm) | 480×480 / 466×466 round | Experimental |
| Amazfit Balance 2 / Balance 2 XT | 480×480 round | Experimental |
| Amazfit Active Max | 480×480 round | Tested daily |
| Amazfit Balance 3 | 480×480 round | Experimental |
| Amazfit Balance Ultra | 480×480 round | Experimental |
| Amazfit Cheetah 2 Ultra | 480×480 round | Experimental |
| Amazfit Cheetah 2 Pro | 480×480 round | Experimental |
| Amazfit T-Rex Ultra 2 | 480×480 round | Experimental |
| Amazfit T-Rex Dual Solar | 480×480 round | Experimental |
| Amazfit Active 3 Premium | 390×450 rectangular | Tested: Sync from phone with Libre 2+ (EU) and Dexcom ONE+ |

One release file covers all of these watches. The Zepp app installs the right version for your watch.

You also need either a **FreeStyle Libre 2 Plus sensor, EU version**, and an **Android phone with NFC** once per sensor, or a **Dexcom ONE+** and the 4-digit pairing code printed on its applicator.

Other Libre models (Libre 2 US, Libre 3) and Dexcom G7 are not supported yet. The watch turns down a G7 payload for now: G7 uses the same exchange as ONE+, but it has not been tried on a live sensor. If you run AmazCGM on one of the experimental watches, please report whether the sensor connects. Open an issue either way.

## How it works

1. **Once per sensor:** scan the sensor with the [AmazCGM for Android](https://github.com/vstoianov/amazcgm-android) Android app. It reads the sensor over NFC and shows its serial number and patch info.
2. After the scan, AmazCGM for Android is visible to the watch over Bluetooth for 10 minutes. **Make visible to watch** opens a new window. Keep the watch near the phone.
3. Open AmazCGM on the watch and tap **Sync from phone** in its menu, once. The watch shows the serial and patch it got, and starts the sensor link by itself.
4. **From then on, the watch works alone.** For Libre it finds the sensor's Bluetooth advert, logs in, sends the unlock command and decrypts each glucose packet on the watch. For Dexcom ONE+ it pairs on the first connection (this can take a little while) and after that reads one value every 5 minutes.

**Dexcom ONE+.** In the Zepp app go to the AmazCGM settings and pick **Dexcom ONE+**. Type the 4-digit pairing code and, if you have it, the serial, and choose the mode (below). AmazCGM for Android is not needed. If the watch app is open, it takes the details at once; otherwise tap **Sync from phone** on the watch, which reads them from the Zepp app in a few seconds. AmazCGM for Android still works too: pick Dexcom ONE+ there, type the code, tap **Save code**, then **Sync from phone**. The watch advertises nothing of its own: it waits for the sensor, which broadcasts about every 5 minutes under a name starting with `DX02`. A reading older than about 11 minutes (two missed broadcasts) is shown as stale. The menu item **Dexcom check** is a diagnostic: it scans, writes the first auth byte, tries Bluetooth pairing and times the elliptic-curve maths. If pairing fails, read the latest lines with **View log** on the watch, or send the log with **Send log** (it lands in the Zepp app → AmazCGM settings → BLE log). For the first pairing **keep the Zepp app open on the phone and check that it shows the watch as connected** (a quick test: **Send log** on the watch should say "Sent"): the sensor gives the watch only a few seconds to answer, and the watch is too slow for that step, so the phone computes it. If the phone cannot be reached, the status says **Open the Zepp app on the phone to pair**. During pairing the watch vibrates and asks Zepp OS for a Bluetooth pairing; normally no popup appears. If a pairing request ("pair?") does appear while the watch shows **Accept the pairing request now**, accept it. After pairing, readings need no phone. If the watch loses its sensor key, it first tries to get it back (from its bond record, or from the Zepp app's backup). If the key is gone, the watch pairs again by itself once, in a way that keeps the Bluetooth bond; keep the Zepp app open for that. If the status then says **Sensor key lost · pairing again may break the bond**, only **Connect** pairs again.

**Sensor found, but no reading.** If the watch says **Watch Bluetooth is blocked**, or keeps finding the sensor without a reading, restart the watch first, and once more if needed. This has cleared it on a Bip Max and an Active 3 Premium. Don't uninstall AmazCGM for this: that wipes the sensor key on the watch.

**Sensor dropped the Bluetooth bond.** Zepp OS has no way to delete the watch's own copy of a bond. Tap **Connect**, stay with the watch for the next sensor broadcast (up to 5 minutes) and accept the pairing popup at once: this tries to replace the old bond. It is experimental and not yet proven on a watch. If it says **Watch keeps an old bond**, only a factory reset of the watch or the next sensor helps.

**"Pairing with … failed" or a pairing popup during normal use.** Close it. AmazCGM stands still while such a system popup is open, and no app can close it. The watch reminds you with **Close the pairing popup on the watch - readings are paused**. Readings then go on with the existing pairing; you don't need to pair again. (Accept the popup only right after you tapped **Connect** or set up a new sensor.)

**Sensor dropped the link.** The sensor hung up right after the watch connected. The watch tries again at once, and otherwise at the next broadcast 5 minutes later; there is nothing to do. If it says **Sensor keeps dropping the link** (6 readings missed in a row), move the watch closer to the sensor, or restart the watch. The ONE+ ends the connection after every reading, so the watch has to connect again every 5 minutes, and a weak signal costs readings sooner than with a Libre 2+. Wear the watch on the same side as the sensor if you can. `rssi` in the log shows the signal: around −90 is weak, −70 is good.

**Bluetooth bond lost.** If the sensor accepts the watch's key but the link never encrypts, the watch stops after two tries and shows **Bluetooth bond lost / Tap Connect to pair again**. This happens when the sensor has dropped the Bluetooth bond the watch still keeps, for example after the Dexcom app paired with the sensor. **Connect** pairs again. Zepp OS cannot remove the watch's old bond (Android apps such as xDrip+ remove the phone's bond before every new pairing). So a new pairing with the same sensor runs over that old bond. While the sensor still shares it (after a mode change, or a new Sync of the same sensor), the watch notices that the link is already encrypted and keeps the bond. Once the sensor has dropped it, the pairing can't work. After three refused tries the watch stops and says **Sensor dropped the watch Bluetooth bond / Next sensor pairs normally**. No app can remove that bond, so this sensor can't be used with this watch for the rest of its life. Keep it on the phone; the next sensor has a new address and pairs normally. A factory reset of the watch is the only way to use this sensor on the watch now. To prevent this, the watch keeps a copy of its sensor key on the phone (in the Zepp app). If the watch loses its key, for example after an uninstall or lost data, it takes the key back from the phone (`key restored from phone`) and logs in over the bond it already has, instead of pairing again and breaking the bond. An uninstall also wipes the watch's note of which sensors it is bonded with, while Zepp OS keeps the bond. Without a key on the phone, every pairing with that sensor is then refused, so after three refused tries the watch shows the same **Sensor dropped the watch Bluetooth bond** message. Install updates over the app; don't uninstall it while a sensor is paired. Reinstalling the Zepp app on the phone also deletes the key backup. Pair once, with the Zepp app open, and leave the sensor to the watch. Zepp OS sometimes shows a "pair with DX02…?" popup just after the watch gave up on a connection. Accepting it then does nothing, because the sensor has already hung up, and an app has no way to answer it for you. A new sensor has a new Bluetooth address and pairs without a reset (see **Changing the sensor**). Paired once and left alone, a sensor keeps reading for its whole session.

**Dexcom mode.** AmazCGM for Android lets you choose how the watch pairs:

- **Coexistence** (default): the watch uses the sensor's smart-watch slot, so the Dexcom app on your phone keeps its own connection and keeps working. The watch reads directly from the sensor: the phone is only needed to pair and for the Zepp settings, so it doesn't have to stay near the watch. The watch must be within Bluetooth range of the sensor.
- **Primary**: the watch takes the slot the Dexcom app uses. The Dexcom app stops getting readings from that sensor. Use it only without the Dexcom app. If the Dexcom app is installed and set up for the sensor, use **Coexistence**: closing the app is not enough. On an iPhone, iOS wakes the app in the background and it takes the slot back. Turning its Bluetooth off afterwards does not give the slot back to the watch. The watch then shows **Phone slot taken (Dexcom app?)**.

**Changing the sensor.** Type the new ONE+ pairing code (and serial if shown) in the Zepp app → AmazCGM settings, or in AmazCGM for Android, and run **Sync** on the watch. The watch drops the old key, ignores the old sensor if it still broadcasts, and pairs the new one at its next broadcast. Keep the Zepp app open on the phone for that first pairing. No factory reset is needed. In Primary mode, do not pair the new sensor with the Dexcom app as well.

Changing the mode means the watch pairs again. Both modes have been verified with a live ONE+ since 1.9.6. The protocol notes in [docs/dexcom-protocol.md](docs/dexcom-protocol.md) record what is known about the sensor.

**Direct Bluetooth.** After a scan or **Save code**, AmazCGM for Android is visible to the watch over Bluetooth for 10 minutes, and **Sync from phone** gets the scan from there, without the Zepp app. While visible, AmazCGM for Android names the phone `AMZCGM` in Bluetooth, the same way the sensor advertises `ABBOTT<serial>`; the phone's normal name comes back afterwards. With AmazCGM for Android 1.12 or later, the watch reads the scan from the phone's adverts while it searches and does not connect to the phone. That is what makes Sync work on watches such as the Active 3 Premium. Some watches report the phone's advert only once per search and miss pieces of it; when no new piece arrives for 3 seconds, the watch connects to the phone and downloads the scan that way. Older versions of AmazCGM for Android always need that connection. During the attempt the watch pauses its sensor link for a few seconds, so tap **Sync from phone** only once. If it reports "Not found", **Nearby devices** in the AmazCGM menu lists what the scan saw. A scan pasted in the Zepp app settings by an older AmazCGM for Android still works as a fallback.

Zepp OS gives watch apps no network access, so there is no Wi‑Fi transfer.

The Libre 2 unlock and decryption maths is ported from [DiaBLE](https://github.com/gui-dos/DiaBLE) and [LibreTools](https://github.com/ivalkou/LibreTools). The Dexcom pairing maths (J-PAKE, the proof signature and the glucose frame layout) is derived from [xDrip+](https://github.com/NightscoutFoundation/xDrip) `libkeks` (GPL-3.0-or-later); the app certificates and frame notes come from [DiaBLE](https://github.com/gui-dos/DiaBLE). See [NOTICE](NOTICE) for credits.

## Install

### From a release (recommended)

You need the Zepp app on your phone, with your watch paired to it, and a second screen (a computer or another phone) to show the QR code.

1. On the second screen, open the **[latest release](https://github.com/vstoianov/amazcgm/releases/latest)**.
2. On your phone, turn on Zepp developer mode: in the Zepp app go to **Profile → Settings → About** and tap the Zepp logo 7 times.
3. In the Zepp app go to **Profile → your watch → Developer mode → Scan** and scan the QR code for your watch on the release page. There is one for the Bip Max, one for the T-Rex 3 Pro 44 mm and Active 3 Premium, and one for the other round watches.
4. Keep the watch close to the phone until the installation finishes. AmazCGM then appears in the watch's app list.

**Updating:** repeat the same steps with the newer release.

**Advanced:** each release also has the `.zab` file and a `.sha256` checksum. You can check the file with `sha256sum -c AmazCGM-x.y.z.zab.sha256` and install it with the Zeus CLI.

### Build from source

You need Node.js 18 or newer and the [Zeus CLI](https://docs.zepp.com/docs/guides/tools/cli/).

```sh
npm install
npx zeus build      # creates dist/*.zab
npx zeus preview    # builds and shows a QR code to install through the Zepp app (developer mode)
npm test            # unlock, calibration, Dexcom crypto and sensor-type tests
```

Maintainers: see [RELEASING.md](RELEASING.md) for how to publish a release.

## Battery and known limits

<!-- TODO: add your measured battery life, for example "about N days with a reading every minute" -->
- Battery of the **Amazfit Bip Max** last about 8-9 days with a reading every minute.
- Bluetooth on the Bip Max sometimes gets stuck after many hours. AmazCGM detects this, rebuilds the connection and, if that fails, tells you to restart the watch.
- When the sensor ends (after 15 days) or is replaced, scan the new one with AmazCGM for Android, paste the new JSON in Zepp and tap **Sync from phone** on the watch.
- The red **Disconnect** item at the top of the menu stops the sensor link and the background service; the watch then stays disconnected, also after a restart, and the item turns into a green **Connect** until you tap it. To switch to a new sensor while disconnected, tap **Sync from phone**, then **Connect**.
- Readings stop while the watch is out of Bluetooth range of the sensor, which is usually a few metres. A ONE+ that was out of range is asked for the missed values the next time it connects.
- Dexcom ONE+ has not had a full day on a watch yet. Pairing, the 5-minute cycle and alarms need a live sensor before they can be called proven. **Dexcom check** in the menu is there for that first session.

## Reporting a problem

Open an [issue](https://github.com/vstoianov/amazcgm/issues) and include:

- what happened and at what time,
- the app version, for example `v1.8.3` (the release you installed, also shown in the Zepp app under the watch's installed apps),
- the debug log: in the Zepp app go to AmazCGM settings, tap **Copy log** and paste it into the issue.

The log contains your sensor's Bluetooth address. Remove it if you prefer.

## Support the project

AmazCGM is free and always will be. If it helps you, you can support further development:

- [GitHub Sponsors](https://github.com/sponsors/vstoianov)
- [Ko-fi](https://ko-fi.com/vstoianov) 

### Background Limitations & Zepp OS Support
Because Zepp OS currently restricts BLE Master (`@zos/ble` `mst*`) APIs within background services (`app-service`), AmazCGM has to use a workaround to reopen the app if closed.

If you want official background BLE Master support so AmazCGM can run silently in the background:
👉 **[Upvote and support our feature request on the official Zepp Health Discussion #559](https://github.com/orgs/zepp-health/discussions/559)**

## License

AmazCGM is licensed under the [GNU General Public License v3.0 or later](LICENSE). You may use, study, change and share it. If you distribute a changed version, it must also be released under the GPL with its source code.

Bundled third-party code keeps its own license (MIT for the Libre maths and the BLE helper, GPL-3.0-or-later for the Dexcom pairing). See [NOTICE](NOTICE).

FreeStyle Libre is a trademark of Abbott. Dexcom and ONE+ are trademarks of Dexcom, Inc. Amazfit and Zepp are trademarks of Zepp Health. They are used here only to describe compatibility.
