# Changelog

All notable changes to AmazCGM are listed here. The newest version is at the top.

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
