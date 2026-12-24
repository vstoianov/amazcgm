# AmazCGM

[![Latest release](https://img.shields.io/github/v/release/vstoianov/amazcgm)](https://github.com/vstoianov/amazcgm/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/vstoianov/amazcgm/total)](https://github.com/vstoianov/amazcgm/releases)

**CGM glucose readings directly on your Amazfit watch, over Bluetooth, with no phone in the loop.**

**Supported sensors**: Libre 2+ (EU), Dexcom ONE+

The watch reads the sensor itself: every minute from a Libre 2+, every 5 minutes from a Dexcom ONE+. After the setup your phone can be off, at home or out of battery. You need it once per sensor:

| Sensor | What you need on the phone | Steps |
|---|---|---|
| Dexcom ONE+ | Only the **Zepp app** | [Connect a Dexcom ONE+](#connect-a-dexcom-one) |
| Libre 2+ (EU) | The Zepp app and [AmazCGM for Android](https://github.com/vstoianov/amazcgm-android) (NFC) | [Connect a Libre 2+](#connect-a-libre-2-eu) |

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
- Low and high alarms with vibration and sound, also when the app is in the background. While glucose stays low or high they repeat as often as you choose (Off to 120 minutes)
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

You also need one of these sensors:

- **Dexcom ONE+**, with the 4-digit pairing code printed on its applicator.
- **FreeStyle Libre 2 Plus, EU version**, and an **Android phone with NFC** once per sensor.

Experimental: 
Not supported yet: Dexcom G7, Libre 2 US and Libre 3. If you run AmazCGM on one of the experimental watches, please open an issue and say whether the sensor connects.

[Install AmazCGM](#install) first, then connect your sensor.

## Connect a Dexcom ONE+

You need only the **Zepp app**. No other phone app is needed.

1. Put on the sensor. Keep the 4-digit **pairing code** printed on the applicator.
2. In the Zepp app, open the **AmazCGM settings** and pick **Dexcom ONE+**.
3. Type the **pairing code**. The serial (SN on the box) is optional.
4. Choose the mode:
   - **Coexistence**: you also use the Dexcom app.
   - **Primary**: you don't use the Dexcom app with this sensor.
5. On the watch, open **AmazCGM → Settings → Sync from phone**.
6. Keep the **Zepp app open** and the watch near the sensor until the first reading. This usually takes about 5 minutes. If the watch asks to pair, accept.

Done. The watch now reads the sensor every 5 minutes, without the phone.

**New sensor?** Repeat the steps with the new code. The old sensor may stay nearby; pairing can then take 5–10 minutes longer.

## Connect a Libre 2+ (EU)

1. Scan the sensor with [AmazCGM for Android](https://github.com/vstoianov/amazcgm-android). It reads the sensor over NFC and is then visible to the watch for 10 minutes. **Make visible to watch** starts another 10 minutes.
2. Keep the watch near the phone.
3. On the watch, open **AmazCGM → Settings → Sync from phone**. Tap it once.

Done. The watch connects by itself and shows a reading every minute, without the phone.

**New sensor?** Repeat the steps.

## If something goes wrong

| The watch shows | What to do |
|---|---|
| **Open the Zepp app on the phone to pair** | Open the Zepp app and check that it shows the watch as connected |
| **Pairing code rejected** | Check the code in the AmazCGM settings, then **Sync from phone** |
| **Phone slot taken** | The Dexcom app uses this sensor. Choose **Coexistence**, then **Sync from phone** |
| **Watch Bluetooth is blocked** | Restart the watch, and once more if needed. Don't uninstall AmazCGM |
| A pairing popup during normal use | Close it. Readings are paused while it is open, then go on |
| **Sensor keeps dropping the link** | Move the watch closer to the sensor, or restart the watch |
| **Sensor key lost**, **Bluetooth bond lost** or **Sensor dropped the Bluetooth bond** | Open the Zepp app, tap **Connect** on the watch and accept the popup at once |
| **Watch keeps an old bond** | Factory reset the watch, or wait for the next sensor |

Install updates over the app. Uninstalling AmazCGM deletes the sensor key on the watch.

More about the Dexcom connection: [docs/dexcom-protocol.md](docs/dexcom-protocol.md).

## Credits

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
- When the sensor ends or is replaced, repeat the setup steps for the new one: [Dexcom ONE+](#connect-a-dexcom-one) or [Libre 2+](#connect-a-libre-2-eu).
- The red **Disconnect** item at the top of the menu stops the sensor link and the background service; the watch then stays disconnected, also after a restart, and the item turns into a green **Connect** until you tap it. To switch to a new sensor while disconnected, tap **Sync from phone**, then **Connect**.
- Readings stop while the watch is out of Bluetooth range of the sensor, which is usually a few metres. A ONE+ that was out of range is asked for the missed values the next time it connects.
- A Dexcom ONE+ reading older than about 11 minutes (two missed broadcasts) is shown as stale.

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
