/**
 * Dexcom ONE+ / G7 session. The sensor advertises about every 5 minutes.
 * The watch scans for that advert, connects, authenticates, reads one value,
 * optionally backfills, and disconnects. The first contact runs J-PAKE with
 * the 4-digit code; later contacts use the stored 16-byte key.
 *
 * The protocol steps live in ./dexcom/flow.js and are tested against a
 * scripted sensor. This file owns the radio: scan, connect, GATT profile,
 * timers, retry policy and the page hooks.
 *
 * Every session has a generation number. stop(), park() and a kick of a
 * stuck session bump it; any await in an older session then throws
 * 'stopped', so two sessions never share the link.
 *
 * The object matches the surface createSensorClient exposes, so the page
 * can hold either client.
 */

import { BLEMaster } from '../lib/ble-master'
import { Time } from '@zos/sensor'
import { later, cancelLater } from './defer'
import { trace } from './trace'
import { deviceName, ensureBlePermission, formatMac, macMatches, toBytes, uuidTail } from './ble-util'
import {
  getDexcomState,
  getSensor,
  loadAdvertPhase,
  saveAdvertPhase,
  saveDexcomState,
  setSessionWanted,
  backfillHistory,
  getWatchBond,
  saveWatchBond,
  getBondedMacs,
  markBondedMac,
  repairRefusedBondMark,
  getProvenOldMacs,
  getRetiredMacs,
  unretireMac,
  getBlePids
} from './session'
import { DEXCOM_MODE, autoPairAllowed, dexcomMode, dexcomPauseIn, dexcomSlot, isDexcomSensor, SENSOR_TYPE, staleAfterMs } from './sensor-config'
import { getPause, pauseStats, setPause } from './dexcom/p256.js'
import { heardPhase, nextBroadcastIn, tickStartDue } from './relaunch-timing'
import {
  algorithmStateText,
  bytesToHex,
  hexToBytes,
  joinPackets,
  MGDL_PER_MMOL,
  readingFromEgv
} from './dexcom/frames.js'
import {
  backfillPoints,
  backfillWindow,

  challengeAuth,
  flowError,
  KEY_STAGES,
  pauseNote,
  pair,
  prepareKeys,
  randomBytes,
  readBackfill,
  readEgv
} from './dexcom/flow.js'
import { SEED_BYTES } from './dexcom/assist.js'
import { prepareSign, signNonceFromHex, signNonceToHex } from './dexcom/ecdsa.js'

const SERVICE = 'f8083532-849e-531c-c594-30f1f86a4ea5'
const CONTROL = 'f8083534-849e-531c-c594-30f1f86a4ea5'
const AUTH = 'f8083535-849e-531c-c594-30f1f86a4ea5'
const BACKFILL = 'f8083536-849e-531c-c594-30f1f86a4ea5'
const PAYLOAD = 'f8083538-849e-531c-c594-30f1f86a4ea5'
const UUIDS = { '3534': CONTROL, '3535': AUTH, '3536': BACKFILL, '3538': PAYLOAD }

/** xDrip+ sets an indication on Authentication (3535) and on Control (3534). */
const AUTH_CCCD = '0200'
const CONTROL_CCCD = '0200'
const NOTIFY_CCCD = '0100'

const PERIOD_MS = 5 * 60 * 1000
const WAKE_EARLY_MS = 10000
// First pairing: a build false that had nothing to free is built again under
// a new name. Zepp can still prepare after build false (~1 s on working
// watches), so wait past that; the sensor hangs up after about 10 s.
const REBUILD_DELAY_MS = 1500
// A pairing link the sensor drops this soon after the profile start, with
// no prepare: the stale bond Zepp OS kept after an uninstall encrypts the
// link at once and the sensor hangs up (Bip Max, 21 Dec: build ok, then
// link down +0s). Counted like a refused setup.
const INSTANT_DROP_MS = 1500
// Pairing sessions in a row that built and then dropped at once
// (INSTANT_DROP_MS): the watch may keep an old bond for that sensor. A build
// false says nothing about a bond: on an Active 3 Premium (23 Dec) two
// sensors and the phone were refused alike, until the watch was restarted.
const SETUP_REFUSED_LIMIT = 3
// Sessions in a row, pairing or stored key and on any address, whose setup
// Zepp OS refused (build false, no prepare). Something an earlier link left
// behind blocks every setup until a watch restart (Bip Max, 22 Dec: 6 hours;
// Active 3 Premium: since 13 Dec, cleared by restarts on 23 Dec).
// The first is rebuilt under a new profile name, the second starts a new BLE
// object (22 Dec, 21:12: an app restart did not help); then the alarm.
const KEY_REFUSED_LIMIT = 3
const FULL_RESET_AT = 2
// A link that was never established reports "connected" and drops 182-221 ms
// later. Build the GATT profile only after that: a profile built on such a
// link can stay in Zepp OS and block every later build until a reboot.
const LINK_SETTLE_MS = 300
// No prepare by then (good sessions: 1.2-2.7 s): free the profile while the
// link is still up. After the link dies Zepp OS no longer finds it (21:07:58).
const PREPARE_GIVE_UP_MS = 5000
// An early-drop retry connects by address, without a scan: one packet from
// the sensor is enough instead of two. A miss scans for the rest of that
// broadcast only: until 1.9.12 two misses in a row switched it off until the
// app restarted, and the slower scans lost broadcasts (Bip Max, 26 Dec).
// 6 s, the rest of the broadcast: 3 of 6 gave up after 2 s, and the scan that
// followed heard nothing in any of them (Bip Max, 26 Dec).
const DIRECT_CONNECT_MS = 6000
const DIRECT_MISS_LIMIT = 1
// Keep-alive test: how long the link may be held to see when the sensor drops it.
const KEEP_TEST_MS = 120000
// Stored-key link the sensor drops at once (build ok, link down ~190 ms after
// connected, no prepare: 3 of 8 broadcasts on a Bip Max, 22 Dec). The link
// was probably never established, so the sensor should still be advertising
// (~6.5 s per broadcast): scan and connect again in the same broadcast.
const DROP_RETRY_LIMIT = 8
const DROP_RETRY_WINDOW_MS = 8000
const DROP_SCAN_MS = 8000
// Devices counted per scan for the "no advert" line.
const HEARD_MAX = 99
// A setup without an answer takes 5 s to give up: one more try may still
// reach the sensor until this long after it was found.
const SILENT_RETRY_WINDOW_MS = 10000
// Broadcasts in a row missed that way before the user gets a hint. Not a
// stuck Bluetooth: the same watch read again later without a restart.
const DROP_HINT_LIMIT = 6
const DROP_TEXT = 'Sensor dropped the link'
const DROP_HINT_TEXT = 'Sensor keeps dropping the link\nMove closer, or restart the watch'
// auth 0 / bond 3 in a row (separate broadcasts) before a key that has
// logged in is dropped. One refusal right after a link loss cost the key,
// and with the bond record kept the watch then stopped with REBOND_TEXT
// until Connect (Bip Max, 22 Dec).
const AUTH_REFUSED_LIMIT = 2
// While paused for a rebond, ask the phone for the bond's key this often.
const REBOND_PHONE_EVERY_MS = 5 * 60 * 1000
// Proven bond: 3534 without mstPair. It usually comes on in 0.3-0.9 s; a poor
// link needs longer. At 1.5 s the watch gave up and called mstPair, and the
// pairing popup froze the app for 20 minutes (Bip Max, 22 Dec, 19:18). So
// mstPair comes back only after this many sessions in a row without 3534.
const SELF_ENCRYPT_WAIT_MS = 5000
const SELF_RETRY_MS = 1000
const ENC_SELF_FAIL_LIMIT = 3
// After a reading the sensor hangs up by itself in 2-3 s. Wait for that
// before disconnecting: links dropped early more often after the watch had
// ended the link itself (22 Dec; a small sample, not proven).
const LINGER_MS = 6000
// A reading older than this when it arrives (see the glucose trace).
const EGV_OLD_S = 120
const KEY_REFUSED_TEXT = 'Sensor found · watch Bluetooth refused the link'
const KEY_REFUSED_STUCK_TEXT = 'Watch Bluetooth is blocked\nRestart the watch, again if needed'
const SETTING_UP_TEXT = 'Sensor found, setting up…'
/** Scan window when the advert phase is known, and when it is not. */
const SCAN_KNOWN_MS = 90000
const SCAN_UNKNOWN_MS = PERIOD_MS + 30000
/** Known-phase misses before the phase is dropped and a full window is used. */
const PHASE_MISS_LIMIT = 3
/** No-advert backoff when the phase is unknown: 1, 2, 3 … up to 10 minutes. */
const MISS_BACKOFF_MS = 60000
const MISS_BACKOFF_MAX_MS = 10 * 60 * 1000
/** First retry after a failure on the link, and after the sensor asks for pairing. */
const QUICK_RETRY_MS = 15000
/** A wrong code this many times in a row stops pairing until a new scan. */
const CODE_REJECT_LIMIT = 3
/** A session busy longer than this (full scan window plus pairing) is stuck. */
const BUSY_LIMIT_MS = SCAN_UNKNOWN_MS + 3 * 60 * 1000
/** A sleep timer this late is treated as lost and the minute tick takes over. */
const OVERDUE_MS = 15000
/**
 * A found this soon after the scan started does not date the advert: the
 * sensor was already advertising (it does for ~6.5 s), so the found time is
 * the scan's own start.
 */
const PHASE_FROM_SCAN_MS = 1000
/**
 * A session connected this long is stuck (the counterpart of the Libre
 * client's stale-connect rescue). The longest real one: pairing (~15 s),
 * the bond wait (up to 60 s of popup and 15 s more), then glucose.
 */
const LINKED_MAX_MS = 150000
/** Sessions in a row whose scan cannot start before the user is told. */
const SCAN_FAIL_LIMIT = 3
const SCAN_STUCK_TEXT = 'Bluetooth scan unavailable'
/**
 * Curve maths time slicing. The maths shares the page's only thread with
 * taps, drawing and the Zepp phone link. On the app page a pause costs far
 * more than the delay asked for (4 multiplications took 80 s there, against
 * 3.4 s each on the small Dexcom check page), so pauses are kept few.
 *
 * Before connecting nothing waits on it: 50 ms of work, then a pause (the
 * menu also holds it, see holdMaths). Once linked the ONE+ drops the link
 * about 8 s after connecting, so the maths takes nearly all the time and
 * the UI is frozen for those seconds.
 */
const MATH_SLICE_MS = 50
const MATH_PAUSE_MS = 10
const LINKED_SLICE_MS = 1000
const LINKED_PAUSE_MS = 1
/** While the UI holds the maths, how often the hold is checked. */
const MATH_HOLD_POLL_MS = 200
/**
 * Verify the sensor's J-PAKE proofs. Each check is about one multiplication
 * (seconds) while the sensor waits for an answer, and the key does not
 * depend on them; they only guard against a fake sensor, and the 4-digit
 * code is guessable anyway. Point-on-curve checks always run.
 */
const CHECK_SENSOR_PROOFS = false
/** How long to wait for the sensor to confirm a CCCD write. */
const CCCD_WAIT_MS = 3000
/**
 * The 3534 probe in a pairing on an address the watch has bonded (bondLink).
 * Same timing as the working reconnect (12:51, 23:16): mstPair, about 2 s,
 * then 3534 (st 0 at once there). The sensor hangs up about 5 s after its
 * last message, so both together stay under that.
 */
const PROBE_DELAY_MS = 2000
const PROBE_WAIT_MS = 2500
/** ATT status: insufficient authentication / insufficient encryption. */
const ATT_NEED_AUTH = 5
const ATT_NEED_ENC = 15
/**
 * Phone help (hooks.onAssist → Zepp side service, shared/dexcom/assist.js).
 * The ONE+ drops the link about 5 s after its last packet; on the watch one
 * multiplication takes about 13 s. So round 3 and the key come from the
 * phone during a first pairing, and the keys are fetched from it too.
 */
const ASSIST_KEYS_MS = 6000
const ASSIST_SOLVE_MS = 3000
const ASSIST_PING_MS = 4000
/** While scanning to pair, the phone link is checked this often. */
const ASSIST_PING_EVERY_MS = 20000
/** Pairing: a sensor that refused the code this often, with no other in range, pauses. */
const CODE_REFUSED_LIMIT = 3
/** Pairings in a row a sensor left unanswered before one full scan skips it. */
const NO_ANSWER_LIMIT = 2
/** A full scan saw no other sensor: a skipped one may be tried again this long. */
const PAIR_ALONE_MS = 15 * 60 * 1000
/** Own sensor unseen this long while another Dexcom sensor is near: tell the user. */
const OTHER_NEAR_MS = 30 * 60 * 1000
const OTHER_NEAR_TEXT = 'Another Dexcom sensor is near\nNew sensor? Enter its code, then Sync'
const PHONE_NEEDED = 'Open the Zepp app on the phone to pair'
/** A probed retired address refused the code: it is the old sensor. */
const OLD_ONLY_TEXT = 'Only the old sensor in range\nCheck the new one, then Sync'
/** How long "a scan saw only this retired address" (state oldOnly) counts. */
const OLD_ONLY_FRESH_MS = 30 * 60 * 1000
/**
 * A retired address is tried when a mark for it is at least this old: past
 * the repeated adverts of one burst, and a full 5-minute cycle in which a
 * real new sensor would have shown up first.
 */
const OLD_ONLY_MIN_MS = 240000
/**
 * A pairing needs the phone for round 3 and the key; without it the watch
 * cannot answer the sensor in time (every attempt ends in link lost). So a
 * pairing connects only when the phone answered this recently.
 */
const PHONE_FRESH_MS = 30000
/** Without the phone, check again this often. */
const PHONE_RETRY_MS = 30000
/**
 * Reconnect with a stored key: login,
 * then the OS bond (mstPair encrypts the link with the keys from the first
 * pairing), then glucose. No certificates and no 07: after a stored-key
 * login the sensor refuses the certificates (0b0f) and then 07 (07 0f).
 * The glucose characteristic (3534) needs the encrypted link.
 */
const CONFIRM_TEXT = 'Confirm pairing on the watch if asked'
const ACCEPT_TEXT = 'Accept the pairing request now'
/**
 * The sensor accepts our key, but the link never encrypts with the watch's
 * Bluetooth bond (20:41–21:07: 3534 unanswered, link down after 12 s, and
 * Zepp OS's "pair?" popup only after that, too late to help). The sensor no
 * longer holds the bond the watch keeps. When this key was paired over an
 * earlier watch bond with the same sensor, a new pairing will not hold
 * either (Zepp OS cannot replace the old bond): only a factory reset clears it.
 */
const BOND_LOST_TEXT = 'Bluetooth bond lost\nTap Connect to pair again'
const BOND_STALE_TEXT = 'Sensor dropped the Bluetooth bond\nTap Connect, then accept the popup'
/** Replacing the bond through the popup was tried and did not hold. */
const REPLACE_FAILED_TEXT = 'Watch keeps an old bond\nFactory reset, or wait for next sensor'
/** A replacement asked with Connect is tried this long: the user must be there. */
const REPLACE_WINDOW_MS = 20 * 60 * 1000
/** Setup refusals on one address count together for this long (state). */
const REFUSED_WINDOW_MS = 2 * 60 * 60 * 1000
const REBOND_TEXT = 'Sensor key lost · pairing again may break the bond\nTap Connect to pair anyway'
/**
 * The sensor had our key and refused the slot (18:56–19:31, slot 02 taken
 * back by the Dexcom app on the phone). Retrying only makes it hang up.
 */
const SLOT_TAKEN_PRIMARY = 'Phone slot taken (Dexcom app?)\nUse Coexistence, then Sync'
const SLOT_TAKEN_WATCH = 'Watch slot taken by another device\nTap Connect to try again'
const KEY_REJECTED_PRIMARY = 'Key rejected (Primary)\nDexcom app? Use Coexistence, then Sync'

/** Codes and serials compared trimmed and case-insensitively. */
function sameText(a, b) {
  return String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase()
}
/** Popup handling on reconnects: poll step, 2 s to appear, 60 s open at most. */
const BOND_POLL_MS = 250
const POPUP_WAIT_STEPS = 8
const POPUP_OPEN_MAX_STEPS = 240
/** After the popup closes, time for the pairing before the next write. */
const AFTER_POPUP_MS = 1500
/** On a bond 2 reconnect, how long the 3534 switch-on is retried (popup). */
const RECONNECT_BOND_WAIT_MS = 20000
/**
 * Keys from builds before this one belong to a bond the watch and sensor
 * no longer share (the sensor was paired again while the watch kept its
 * old bond). They are dropped once so the next connection pairs cleanly.
 */
const PAIR_GEN = 2
/**
 * Stored-key logins in a row where mstPair never encrypted the link (3534
 * never switched on) before the watch stops with BOND_LOST_TEXT. Each try
 * costs a useless popup after the sensor hangs up.
 */
const BOND_MISS_LIMIT = 2
/** A page pause this soon after the link dropped is Zepp OS's late popup. */
const LATE_POPUP_MS = 3000

function charId(uuid) {
  const text = String(uuid || '').replace(/-/g, '').toLowerCase()
  const at = text.indexOf('f808')
  if (at >= 0 && text.length >= at + 8) return text.substr(at + 4, 4)
  return uuidTail(uuid).toLowerCase()
}

function delay(ms) {
  return new Promise((resolve) => {
    later(ms, resolve)
  })
}

function hasService(device, tail) {
  if (uuidTail(device && device.uuid) === tail) return true
  const list = device && device.service_uuid_array
  if (list) {
    for (let i = 0; i < list.length; i++) {
      if (uuidTail(list[i]) === tail) return true
    }
  }
  return false
}

function emptyNotes() {
  return { '3534': [], '3535': [], '3536': [], '3538': [] }
}

function patchState(patch) {
  return saveDexcomState({ ...getDexcomState(), ...patch })
}

function prefixFor(s) {
  return Number(s && s.sensorType) === SENSOR_TYPE.DEXCOM_G7 ? 'DXCM' : 'DX02'
}

/**
 * Advert names known before any scan: the serial when it is written as one,
 * and Zepp's 'default' for a device connected without a scan record.
 */
function advertNames(s) {
  const out = ['default']
  const serial = String((s && s.serial) || '').trim()
  const up = serial.toUpperCase()
  if (up.indexOf('DX02') === 0 || up.indexOf('DXCM') === 0) out.push(serial)
  return out
}

/**
 * The advert name is the prefix plus a short suffix, not the printed serial.
 * A serial is used as a filter only when it is written as an advert name.
 */
export function advertMatches(device, s, storedMac) {
  if (storedMac && macMatches(device && device.dev_addr, storedMac)) return true
  const name = deviceName(device).toUpperCase()
  const prefix = prefixFor(s)
  if (name) {
    if (name.indexOf(prefix) !== 0) return false
    const serial = String((s && s.serial) || '').trim().toUpperCase()
    if (serial.indexOf('DX02') === 0 || serial.indexOf('DXCM') === 0) return name === serial
    return true
  }
  // Nameless advert: only the Dexcom service id to go on.
  return hasService(device, 'FEBC')
}

export function createDexcomClient(initialHooks) {
  let hooks = initialHooks || {}
  // Replaced by rebuildBle(): an object held across a page close can stop
  // working (its startScan fails at once), as the Libre client found.
  let ble = new BLEMaster()
  // Sessions in a row whose scan could not start, even on a new object.
  let scanFailStreak = 0
  let wanted = false
  let stopping = false
  let busy = false
  let busySince = 0
  let generation = 0
  let linkGen = 0
  let droppedGen = 0
  // When the sensor last dropped the link (for the late popup log).
  let droppedAt = 0
  let linkedAt = 0
  let keepAwake = false
  let sleepTimer = null
  let nextDueAt = 0
  let waitNote = ''
  let paused = false
  let scanTimer = null
  let scanSettle = null
  let scanning = false
  let scanCount = 0
  let scanSeconds = 0
  let scanRadioAt = 0
  // The running (or last) scan: its start and its window, for the minute tick.
  let scanStartedAt = 0
  let scanWindowMs = 0
  let notes = emptyNotes()
  let preparedKeys = null
  let timeSensor = null
  // The page that ran this client closed (detach); its timers, minute tick
  // and the session in flight died with it. rearmWatchdog() recovers.
  let orphaned = false
  let minuteCb = null
  let lastPacket = 0
  let lastContact = 0
  let failStreak = 0
  // The pause text last logged (pauseNow), so each reason is logged once.
  let pauseLogged = ''
  let missStreak = 0
  let codeRejects = 0
  // Set while a session pairs with a retired address (scanOnce: oldOnly).
  let probeMac = ''
  // Advert name of the sensor this session talks to, and whether it answered
  // the pairing (3538 data).
  let foundName = ''
  let sensorAnswered = false
  let pairingBegun = false
  // The last scan: a full period? And the sensor it skipped for refusing the
  // code or not answering, with the time it was seen.
  let scanFull = false
  let scanSkipped = null
  let scanSawOther = false
  let mathHeld = false
  // Last successful reply from the phone (side service).
  let lastPhoneOkAt = 0
  // Ends the profile wait when the link drops (set while it runs).
  let profileAbort = null
  // Connect id Zepp gave the current link (-1 unknown), for the log.
  let connectId = -1
  // Native GATT profile bookkeeping. A link that drops after mstBuildProfile
  // but before mstOnPrepare leaves a profile whose pointer never reached JS;
  // every later build on that connect id returns false (link down +10 s).
  let lastProfileId = -1
  let profilePrepared = true
  // Native leftovers (profiles prepared by a page Zepp OS closed mid-session,
  // their ACL slots) are freed once per run and after a failed setup.
  let bootResetDone = false
  let setupFailed = false
  // The next session starts with a new BLE object (FULL_RESET_AT).
  let fullReset = false
  // Last setup: build false, then no prepare (see SETUP_REFUSED_LIMIT).
  let setupRefused = false
  // Last setup: the link dropped within INSTANT_DROP_MS, no prepare.
  let instantDrop = false
  // The page pauses while Zepp OS shows its "pair?" popup (uiPaused).
  let popupOpen = false
  // Shown under the scan text while stored-key setups are refused.
  let refusedNote = ''
  // Early-drop retry the running session is (0: a normal session), and when
  // this broadcast's first session found the sensor.
  let dropTry = 0
  let dropFoundAt = 0
  let dropMac = ''
  // Direct connects missed in a row, and one that must scan after a miss.
  let directMisses = 0
  let scanNext = false
  // Ends the settle wait when the link drops (set while it runs).
  let settleAbort = null
  // The session that sent the keep-alive test.
  let keepTestGen = 0
  // The running session: when it found the sensor (0: not yet), and whether
  // it logs in with a stored key.
  let foundMs = 0
  let foundWithKey = false
  // Connecting (between found and the link), and the last mstPair.
  let connecting = false
  let pairedAt = 0
  // The session whose link waits for the sensor to hang up (lingerLink).
  let lingerGen = 0
  let lingerAt = 0
  let lingerTimer = null
  // rebondPhoneTry: last ask, and one ask at a time.
  let lastRebondAskAt = 0
  let rebondAsking = false
  // Bond address whose key the phone does not have either: the watch may
  // pair again by itself (autoPairAllowed).
  let autoPairReady = ''
  let popupShownAt = 0
  const popup = {
    isOpen: () => popupOpen,
    shownAt: () => popupShownAt
  }
  let mathHook = null
  let descWaiters = []
  // Write-complete callbacks for 3538 chunks (io.completes()).
  let chunkCompletes = 0
  // Late 3538/3535 CCCD confirmations in this connection (onDesc).
  let lateDescs = 0

  function status(text) {
    if (hooks.onStatus) hooks.onStatus(text)
  }

  function log(text) {
    try {
      trace('dex ' + text)
    } catch (e) {}
    status(text)
  }

  function quiet(text) {
    try {
      trace('dex ' + text)
    } catch (e) {}
  }

  /** Profile names this client built (stored, so a restart still knows them). */
  function profileNames(extra) {
    const out = []
    const add = (n) => {
      if (n != null && n !== '' && out.indexOf(String(n)) < 0) out.push(String(n))
    }
    const saved = getDexcomState().profileNames
    if (Array.isArray(saved)) saved.forEach(add)
    if (extra) extra.forEach(add)
    return out
  }

  function rememberProfileName(name) {
    if (name == null || name === '') return
    const saved = getDexcomState().profileNames
    const list = Array.isArray(saved) ? saved.slice() : []
    if (list.indexOf(String(name)) >= 0) return
    list.push(String(name))
    while (list.length > 6) list.shift()
    patchState({ profileNames: list })
  }

  /** Find native profiles by (name, connect id) and destroy them. */
  function freeOrphans(why, names, ids, always) {
    let res = { api: false, found: [] }
    if (!ble.freeProfileInstances || !names.length) return res
    try {
      res = ble.freeProfileInstances(names, ids) || res
    } catch (e) {}
    const n = res.found ? res.found.length : 0
    if (always || n) {
      quiet(
        'orphan ' + why + ' api=' + (res.api ? 1 : 0) + ' n=' + n + (n ? ' p=' + res.found.join(',') : '')
      )
    }
    return res
  }

  /**
   * Free what a page that died mid-session left in Zepp's Bluetooth stack:
   * prepared profiles (persisted pid list) and their connect ids. A held one
   * makes every later mstBuildProfile return false with no prepare (Active 3
   * Premium: readings until a page close, then nothing until Connect).
   * Only with no link up.
   */
  /**
   * A link Zepp OS still holds for the sensor while none of ours is up was
   * left by a page that died: free its profiles and the link itself.
   * easy-ble lists this as a known backend bug ("connection gets latched").
   */
  function freeStaleLink(mac, why) {
    if (linkGen || !mac || !ble.connIdFor) return -1
    const id = ble.connIdFor(mac)
    if (id < 0) return -1
    const res = freeOrphans('stale', profileNames(), [id])
    let ok = false
    try {
      ok = ble.disconnectId ? !!ble.disconnectId(id) : false
    } catch (e) {}
    quiet('stale conn ' + why + ' id=' + id + ' n=' + (res.found ? res.found.length : 0) + ' dc=' + ok)
    return id
  }

  function nativeReset(why, opts) {
    if (linkGen || !ble.resetNative) return
    freeStaleLink(getDexcomState().mac, why)
    let pids = 0
    try {
      pids = getBlePids().length
    } catch (e) {}
    try {
      ble.resetNative(opts)
    } catch (e) {}
    quiet('resetNative ' + why + ' pids=' + pids)
  }

  /** mstPair, with its time (see uiPaused). */
  function askPair() {
    pairedAt = Date.now()
    return ble.pair ? !!ble.pair() : false
  }

  function alive(gen) {
    return wanted && !stopping && gen === generation
  }

  function stopped() {
    return flowError('stopped', 'stopped')
  }

  /** The screen stays on: Dexcom work runs for tens of seconds. */
  function setAwake(on) {
    if (keepAwake === on) return
    keepAwake = on
    if (hooks.onKeepAwake) hooks.onKeepAwake(on, { screen: true })
  }

  /** The stored pause for this sensor (shared with the service), or ''. */
  function storedPause(s) {
    return dexcomPauseIn(getDexcomState(), s)
  }

  /**
   * The watch shares a bond with this sensor, but the key that goes with it
   * is gone. Once the phone has said it has no key either (autoPairReady),
   * the watch pairs again by itself, once: the bond step on a bonded address
   * sends no 07, which is what broke the bond (10:26). After that try only a
   * Connect tap pairs again (releaseWatchBond).
   */
  function rebondPaused(s) {
    const bond = bondFor(s)
    if (!bond) return false
    const state = getDexcomState()
    if (state.keyHex && state.keyHex === bond.keyHex) return false
    return !(autoPairReady && autoPairReady === String(bond.mac).toLowerCase() && autoPairAllowed(state, bond, s))
  }

  /**
   * The key is gone but nothing dropped it on purpose (keyDropWhy empty):
   * the state file was lost or cut short (a page killed while writing it),
   * while the bond record still holds the key the bond was made with.
   * Logging in with that key keeps the bond, so it is used again.
   */
  function keyFromBondRecord(s) {
    const st = getDexcomState()
    if (st.keyHex || st.keyDropWhy) return false
    const bond = bondFor(s)
    if (!bond || !/^[0-9a-f]{32}$/i.test(String(bond.keyHex || ''))) return false
    const slot = dexcomSlot(s)
    if (bond.slot != null && Number(bond.slot) !== slot) return false
    patchState({
      code: String((s && s.code) || ''),
      serial: String((s && s.serial) || bond.serial || st.serial || ''),
      mac: String(bond.mac || '').toLowerCase(),
      keyHex: bond.keyHex,
      slot: slot,
      pairGen: PAIR_GEN,
      owned: true,
      noData: 0,
      authRefusedN: 0
    })
    quiet('key restored from bond record')
    return true
  }

  /** Paused only because the bond's key is gone (no stored pause). */
  function onlyRebond(s) {
    return !storedPause(s) && rebondPaused(s)
  }

  /**
   * While paused for a rebond, the phone may still keep the key the bond was
   * made with (a backup from before it was lost). Asked at most every
   * REBOND_PHONE_EVERY_MS; only that exact key is taken.
   */
  async function rebondPhoneTry(s) {
    if (!hooks.onAssist || rebondAsking) return
    const now = Date.now()
    if (lastRebondAskAt && now - lastRebondAskAt < REBOND_PHONE_EVERY_MS) return
    const bond = bondFor(s)
    if (!bond) return
    lastRebondAskAt = now
    rebondAsking = true
    let restored = null
    try {
      restored = await restoreKey(s, dexcomSlot(s), bond.keyHex)
    } catch (e) {}
    rebondAsking = false
    if (!wanted || stopping) return
    const auto = autoPairAllowed(getDexcomState(), bond, s)
    if (restored) {
      patchState({ code: String((s && s.code) || ''), keyDropWhy: '' })
    } else if (lastPhoneOkAt < now) {
      // No answer. A pairing needs the phone too, so ask again soon.
      if (auto) lastRebondAskAt = now - REBOND_PHONE_EVERY_MS + PHONE_RETRY_MS
      return
    } else if (auto) {
      autoPairReady = String(bond.mac).toLowerCase()
      quiet('no key anywhere: pairing again by itself, once')
    } else {
      return
    }
    if (paused && !pauseText(getSensor())) {
      paused = false
      cycle()
    }
  }

  /** The value slotRefused holds for this code and slot. */
  function slotMark(s) {
    return String((s && s.code) || '') + ':' + dexcomSlot(s)
  }

  /**
   * The watch already made a Bluetooth bond with this address. xDrip+
   * removes the phone's old bond before every new one (removeBond, then
   * createBond); Zepp OS has no call for that, so a new pairing runs on the
   * old key. That works while the sensor still shares the bond (the 3534
   * probe finds the link encrypted, and no 07 is sent). Once the sensor has
   * dropped it, only a factory reset of the watch helps.
   */
  function oldWatchBond(mac) {
    const m = String(mac || '').trim().toLowerCase()
    if (!m) return false
    try {
      return getBondedMacs().indexOf(m) >= 0
    } catch (e) {
      return false
    }
  }

  function pauseText(s) {
    // The same rule the background service reads (dexcomPauseIn).
    const why = storedPause(s)
    if (why === 'slot') return dexcomMode(s) === DEXCOM_MODE.PRIMARY ? SLOT_TAKEN_PRIMARY : SLOT_TAKEN_WATCH
    const st = getDexcomState()
    if (why === 'bondstale') return st.replaceTried && st.replaceTried === st.bondStale ? REPLACE_FAILED_TEXT : BOND_STALE_TEXT
    if (why === 'bondlost') {
      const bond = bondFor(s)
      if (bond && st.replaceTried && st.replaceTried === String(bond.mac).toLowerCase()) return REPLACE_FAILED_TEXT
      return bond && bond.overOld ? BOND_STALE_TEXT : BOND_LOST_TEXT
    }
    if (why === 'code') return 'Pairing code rejected\nCheck the code, then Sync'
    if (why === 'key') return KEY_REJECTED_PRIMARY
    // Before its own try the watch only waits for the phone's answer.
    if (rebondPaused(s)) return hooks.onAssist && autoPairAllowed(st, bondFor(s), s) ? PHONE_NEEDED : REBOND_TEXT
    return ''
  }

  // ---- radio -------------------------------------------------------------

  function writeHex(uuid, bytes, withoutResponse) {
    try {
      ble.write.characteristic(uuid, bytesToHex(bytes), !!withoutResponse)
    } catch (e) {
      quiet('write failed ' + (e && e.message ? e.message : e))
    }
  }

  function onDesc(chara, desc, st) {
    const id = charId(chara)
    const code = Number(st) || 0
    const waiter = descWaiters.find((w) => w.id === id)
    if (waiter) waiter.finish(code)
    else {
      quiet('cccd ' + id + ' late st ' + code)
      // 3538/3535 go on before login and never wait on a bond. A late
      // confirmation there means the write queue is stalling, not the sensor.
      if (id === '3538' || id === '3535') lateDescs++
    }
  }

  /**
   * Write a CCCD and wait for the sensor to confirm it before the next one.
   * Resolves with the ATT status, or -1 when no confirmation came in time
   * (waitMs, default CCCD_WAIT_MS).
   */
  function cccd(gen, uuid, value, waitMs) {
    const id = charId(uuid)
    return new Promise((resolve) => {
      let done = false
      let timer = null
      const entry = {
        id: id,
        finish: (st) => {
          if (done) return
          done = true
          cancelLater(timer)
          descWaiters = descWaiters.filter((w) => w !== entry)
          resolve(st)
        }
      }
      if (droppedGen === gen) {
        entry.finish(-4)
        return
      }
      descWaiters.push(entry)
      timer = later(waitMs || CCCD_WAIT_MS, () => entry.finish(-1))
      try {
        ble.write.descriptor(uuid, '2902', value)
      } catch (e) {
        entry.finish(-2)
      }
    }).then((st) => {
      quiet('cccd ' + id + ' ' + value + ' st ' + st)
      if (!alive(gen)) throw stopped()
      if (droppedGen === gen) throw flowError('link', 'link lost')
      return st
    })
  }

  function onNotify(uuid, data, length) {
    const id = charId(uuid)
    if (!notes[id]) return
    const bytes = toBytes(data, length)
    if (!bytes.length) return
    // Auth messages are few; their opcodes show where a pairing stops.
    if (id === '3538') sensorAnswered = true
    if (id === '3535') quiet('rx 3535 ' + bytesToHex(bytes.subarray(0, 2)))
    notes[id].push(bytes)
  }

  function makeIo(gen) {
    const guard = () => {
      if (!alive(gen)) throw stopped()
      if (droppedGen === gen) throw flowError('link', 'link lost')
    }
    return {
      write(id, bytes, noResponse) {
        guard()
        if (id === '3535') quiet('tx 3535 ' + bytesToHex(bytes.subarray(0, 2)))
        writeHex(UUIDS[id], bytes, noResponse)
      },
      async expect(id, pred, ms) {
        const deadline = Date.now() + ms
        for (;;) {
          guard()
          const q = notes[id]
          while (q.length) {
            const b = q.shift()
            if (!pred || pred(b)) return b
          }
          if (Date.now() >= deadline) throw flowError('timeout', 'no reply on ' + id)
          await delay(40)
        }
      },
      async collect(id, total, ms, stopOn) {
        const parts = []
        let got = 0
        const deadline = Date.now() + ms
        while (got < total) {
          guard()
          if (stopOn) {
            const q = notes[stopOn.id]
            for (let i = 0; i < q.length; i++) {
              if (stopOn.pred(q[i])) throw stopOn.error(q.splice(i, 1)[0])
            }
          }
          const b = notes[id].shift()
          if (b) {
            parts.push(b)
            got += b.length
          } else {
            if (Date.now() >= deadline) throw flowError('timeout', 'short ' + id + ' ' + got + '/' + total)
            await delay(30)
          }
        }
        quiet('rx ' + id + ' ' + got + 'b')
        return joinPackets(parts).subarray(0, total)
      },
      drain(id) {
        const q = notes[id]
        notes[id] = []
        return q
      },
      clear() {
        notes = emptyNotes()
      },
      async sleep(ms) {
        await delay(ms)
        guard()
      },
      log: log,
      bond() {
        return askPair()
      },
      dropped() {
        return ble.takeDroppedWrites ? ble.takeDroppedWrites() : 0
      },
      /**
       * One chunk without response, then wait for Zepp OS's write-complete
       * callback for it (22:48–22:52: every packet with a missing callback
       * was refused, every complete one accepted). false after `ms`
       * without it: the chunk did not go out.
       */
      async writeChunk(id, bytes, ms) {
        guard()
        const before = chunkCompletes
        writeHex(UUIDS[id], bytes, true)
        const end = Date.now() + ms
        while (chunkCompletes === before) {
          if (Date.now() >= end) return false
          await delay(10)
          guard()
        }
        return true
      },
      /** Write-complete callbacks on 3538 since the last call. */
      completes() {
        const n = chunkCompletes
        chunkCompletes = 0
        return n
      }
    }
  }

  function endScan() {
    if (scanTimer) {
      cancelLater(scanTimer)
      scanTimer = null
    }
    if (scanning) {
      scanning = false
      try {
        ble.stopScan()
      } catch (e) {}
      if (scanRadioAt) scanSeconds += Math.round((Date.now() - scanRadioAt) / 1000)
      scanRadioAt = 0
    }
    if (scanSettle) {
      const settle = scanSettle
      scanSettle = null
      settle(stopped())
    }
  }

  /**
   * A new BLEMaster in place of the old one (Libre: rebootBle). Called only
   * with no link up: from the scan step, or when a page adopts this client.
   * The bond lives in the watch's Bluetooth stack, not in this object.
   */
  function rebuildBle(why) {
    const old = ble
    try {
      old.stopScan()
    } catch (e) {
      // The dead object cannot stop its own scan; stop it natively.
      try {
        if (BLEMaster.StopScanNative) BLEMaster.StopScanNative()
      } catch (e2) {}
    }
    ble = new BLEMaster()
    quiet('BLE rebuilt (' + why + ')')
  }

  /**
   * The sensor that has accepted this code, { mac, name }, or null. Its bond
   * record says so, or macOk (set when a sensor accepts the code). A mac from
   * a build before macOk may be another sensor's and does not count.
   */
  function ownSensor(s) {
    const st = getDexcomState()
    const stMac = st.macOk ? String(st.mac || '').trim().toLowerCase() : ''
    const bond = bondFor(s)
    const mac = bond && bond.mac ? String(bond.mac).trim().toLowerCase() : stMac
    return mac ? { mac: mac, name: mac === stMac ? String(st.advName || '') : '' } : null
  }

  /** This sensor accepted the code: from now on the watch talks only to it. */
  function rememberOwn(mac) {
    const m = String(mac).toLowerCase()
    const st = getDexcomState()
    const name = foundName || (String(st.mac || '').toLowerCase() === m ? st.advName : '') || ''
    const tried = Array.isArray(st.pairTries) && st.pairTries.length
    if (st.macOk && String(st.mac).toLowerCase() === m && (st.advName || '') === name && !tried && !st.otherSince) return st
    return patchState({ mac: mac, macOk: true, advName: name, pairTries: [], pairAloneAt: 0, otherSince: 0 })
  }

  /** What pairing with sensors that have not accepted the code came to. */
  function pairTries() {
    const list = getDexcomState().pairTries
    return Array.isArray(list) ? list : []
  }

  /** Note a refusal (n) or an unanswered pairing (miss) for an address. */
  function notePairTry(mac, refused) {
    const m = String(mac).toLowerCase()
    const list = pairTries()
    const old = list.filter((x) => x.mac === m)[0] || { n: 0, miss: 0 }
    const e = { mac: m, name: foundName, n: old.n + (refused ? 1 : 0), miss: refused ? 0 : old.miss + 1 }
    patchState({ pairTries: list.filter((x) => x.mac !== m).concat([e]).slice(-4) })
    return e
  }

  /** Leave this sensor out of the scan, so that another one gets its turn. */
  function skipInPairing(mac) {
    const e = pairTries().filter((x) => macMatches(x.mac, mac))[0]
    if (!e || !(e.n > 0 || e.miss >= NO_ANSWER_LIMIT)) return false
    if (e.n >= CODE_REFUSED_LIMIT) return true
    return Date.now() - (Number(getDexcomState().pairAloneAt) || 0) >= PAIR_ALONE_MS
  }

  /** '' when the radio scan started, otherwise why not. */
  function startRadio(onDevice) {
    try {
      const ok = ble.startScan(onDevice, { allow_duplicates: true, throttle_interval: 1000 })
      return ok === false ? 'scan refused' : ''
    } catch (e) {
      return 'scan threw: ' + ((e && e.message) || String(e))
    }
  }

  function scanOnce(gen, s) {
    const known = loadAdvertPhase() >= 0
    const ms = dropTry ? DROP_SCAN_MS : known ? SCAN_KNOWN_MS : SCAN_UNKNOWN_MS
    // A sensor accepted the code: only that one. Another (an expired one, a
    // family member's) would refuse our key, and two refusals drop it.
    const own = ownSensor(s)
    const storedMac = own ? own.mac : ''
    const isOwn = (device) =>
      macMatches(device && device.dev_addr, own.mac) || (!!own.name && sameText(deviceName(device), own.name))
    scanFull = ms === SCAN_UNKNOWN_MS
    scanSkipped = null
    scanSawOther = false
    // Earlier sensors, unless one is the current sensor's stored address.
    let retired = []
    try {
      retired = (getRetiredMacs() || []).filter((m) => !(storedMac && macMatches(m, storedMac)))
    } catch (e) {}
    let retiredSeen = null
    const heardMacs = new Set()
    let heardBest = null
    // A retired address may be the current sensor, retired by a Sync. Its
    // first sighting saves a mark; a sighting 4+ minutes later with nothing
    // else matched in between tries it. The mark is saved at once and kept
    // in the state: Zepp OS closed the page every 5 minutes, before a scan
    // could end, and a Sync or restart makes a new client (20 Dec).
    const st0 = getDexcomState()
    const refused = Array.isArray(st0.oldRefused) ? st0.oldRefused.slice() : []
    // Sensors that had accepted an earlier code: never the current one.
    try {
      getProvenOldMacs().forEach((m) => refused.push(m))
    } catch (e) {}
    /** The saved mark { mac, at } while fresh, read at each sighting. */
    const freshMark = () => {
      const st = getDexcomState()
      const at = Number(st.oldOnlyAt) || 0
      return st.oldOnly && Date.now() - at < OLD_ONLY_FRESH_MS ? { mac: String(st.oldOnly), at: at } : null
    }
    const serialName = advertNames(s).length > 1 ? advertNames(s)[1] : ''
    return new Promise((resolve, reject) => {
      let done = false
      const finish = (err, device) => {
        if (done) return
        done = true
        scanSettle = null
        endScan()
        if (err && err.code === 'noadvert') {
          // Nothing heard at all: the watch's scan; others heard: the sensor
          // is out of reach. For the log only, not for the screen.
          err.heard = ' (heard ' + heardMacs.size + (heardMacs.size ? ', best ' + (heardBest == null ? '?' : heardBest) : '') + ')'
          if (retiredSeen) err.message = 'no advert (old=1)'
        } else if (!err && !(device && device.retiredProbe) && getDexcomState().oldOnly) {
          // A real match: the mark is moot. A probe keeps it until it pairs.
          patchState({ oldOnly: '', oldOnlyAt: 0 })
        }
        if (err) reject(err)
        else resolve(device)
      }
      scanSettle = (err) => finish(err)
      scanning = true
      scanRadioAt = Date.now()
      scanStartedAt = scanRadioAt
      scanWindowMs = ms
      scanCount++
      const onDevice = (device) => {
        if (done || !alive(gen)) return
        if (device && heardMacs.size < HEARD_MAX) heardMacs.add(device.dev_addr)
        const level = Number(device && (device.rssi != null ? device.rssi : device.RSSI))
        if (level < 0 && (heardBest == null || level > heardBest)) heardBest = level
        if (own) {
          if (isOwn(device)) {
            finish(null, device)
          } else if (!scanSawOther && advertMatches(device, null, '')) {
            scanSawOther = true
            quiet('other sensor ignored ' + formatMac(device.dev_addr).toLowerCase() + ' ' + (deviceName(device) || '-'))
          }
          return
        }
        if (retired.length && retired.some((m) => macMatches(device && device.dev_addr, m))) {
          const old = formatMac(device && device.dev_addr).toLowerCase()
          const name = deviceName(device) || '-'
          if (serialName && sameText(name, serialName)) {
            // Its name is the configured serial: this sensor, for sure.
            unretireMac(old)
            quiet('unretired ' + old + ' (name)')
            finish(null, device)
            return
          }
          const canProbe = refused.indexOf(old) < 0
          const mark = canProbe ? freshMark() : null
          if (mark && mark.mac === old && Date.now() - mark.at >= OLD_ONLY_MIN_MS) {
            quiet('old sensor ignored ' + old + ' ' + name + ' (probe now)')
            quiet('retired sensor probed ' + old + ' ' + name)
            finish(null, { ...device, retiredProbe: true })
            return
          }
          if (canProbe && !(mark && mark.mac === old)) patchState({ oldOnly: old, oldOnlyAt: Date.now() })
          if (!retiredSeen) {
            retiredSeen = device
            quiet('old sensor ignored ' + old + ' ' + name + (canProbe ? ' (probe next)' : ''))
          }
          return
        }
        if (!advertMatches(device, s, '')) return
        if (skipInPairing(device.dev_addr)) {
          if (!scanSkipped) {
            quiet('sensor skipped ' + formatMac(device.dev_addr).toLowerCase() + ' ' + (deviceName(device) || '-'))
          }
          scanSkipped = { at: Date.now() }
          return
        }
        finish(null, device)
      }
      let why = startRadio(onDevice)
      if (why) {
        // Once per session: a new object, then the scan again.
        quiet(why)
        rebuildBle('scan')
        why = startRadio(onDevice)
        if (why) quiet(why)
      }
      if (why) {
        scanFailStreak++
        finish(flowError('scan', 'scan failed'))
        return
      }
      scanFailStreak = 0
      scanTimer = later(ms, () => {
        scanTimer = null
        finish(flowError('noadvert', 'no advert'))
      })
    })
  }

  /**
   * The link must live LINK_SETTLE_MS before a profile is built on it.
   * false: it dropped (never established).
   */
  function linkSettled(gen) {
    return new Promise((resolve) => {
      if (droppedGen === gen) {
        resolve(false)
        return
      }
      const timer = later(LINK_SETTLE_MS, () => {
        settleAbort = null
        resolve(droppedGen !== gen)
      })
      settleAbort = () => {
        settleAbort = null
        cancelLater(timer)
        resolve(false)
      }
    })
  }

  function connectMac(gen, mac, limitMs) {
    return new Promise((resolve, reject) => {
      let done = false
      let timedOut = false
      let timer = null
      const finish = (err) => {
        if (done) return
        done = true
        cancelLater(timer)
        if (err) reject(err)
        else resolve()
      }
      let started = false
      connectId = -1
      try {
        started = ble.connect(mac, (result) => {
          if (done && timedOut) {
            // Our timeout gave this connect up. If it comes up after all and
            // no link of ours is up or on its way, do not leave it open.
            const id = Number(result && (result.connect_id != null ? result.connect_id : result.raw_id))
            const up = result && (result.connected || result.status === 'stale-connected')
            if (up && !linkGen && !connecting) {
              quiet('late connect dropped id=' + id)
              try {
                if (ble.disconnectId && id >= 0) ble.disconnectId(id)
                else ble.disconnect()
              } catch (e) {}
            }
            return
          }
          if (done) {
            // Later calls report the link going down.
            if (!(result && result.connected) && linkGen === gen && droppedGen !== gen) {
              droppedGen = gen
              droppedAt = Date.now()
              quiet('link down +' + Math.round((Date.now() - linkedAt) / 1000) + 's')
              // CCCD and profile waits end now instead of after their timeouts.
              for (const w of descWaiters.slice()) w.finish(-4)
              if (profileAbort) profileAbort()
              if (settleAbort) settleAbort()
              if (lingerGen === gen) endLinger('ended by sensor')
            }
            return
          }
          if (result && result.connected) {
            if (typeof result.connect_id === 'number') connectId = result.connect_id
            if (!alive(gen)) {
              // A cancelled session's connect landed late. Drop it unless a
              // newer session already holds the link.
              if (!linkGen) {
                try {
                  ble.disconnect()
                } catch (e) {}
              }
              finish(stopped())
              return
            }
            finish(null)
            return
          }
          if (result && result.status === 'disconnected') return
          finish(flowError('connect', (result && result.status) || 'connect failed'))
        })
      } catch (e) {
        finish(flowError('connect', 'connect failed'))
        return
      }
      if (started === false) {
        finish(flowError('connect', 'connect failed'))
        return
      }
      timer = later(limitMs || 20000, () => {
        timedOut = !done
        finish(flowError('connect', 'connect timeout'))
      })
    })
  }

  /** See BLEMaster.trackInstance: only while the link is up. */
  function trackInstance(profile) {
    if (!ble.trackInstance) return
    const ptr = ble.trackInstance(profile.profile, profile.id)
    quiet('instance ' + (ptr == null ? 'none' : 'p=' + ptr))
  }

  async function prepareProfile(gen, pairFlag, sensorMac, pairing) {
    lateDescs = 0
    if (ble.destroyProfile) {
      try {
        ble.destroyProfile()
      } catch (e) {}
    }
    if (ble.attachNotify) ble.attachNotify((uuid, data, len) => onNotify(uuid, data, len))
    if (ble.attachDescComplete) ble.attachDescComplete((chara, desc, st) => onDesc(chara, desc, st))
    const profile = ble.generateProfileObject({
      [SERVICE]: {
        [CONTROL]: ['2902'],
        [AUTH]: ['2902'],
        [BACKFILL]: ['2902'],
        [PAYLOAD]: ['2902']
      }
    })
    if (!profile || profile.success === false) {
      throw flowError('gatt', (profile && profile.error) || 'Profile failed')
    }
    profile.pair = !!pairFlag
    if (profile.profile != null) rememberProfileName(profile.profile)
    if (typeof profile.id === 'number') lastProfileId = profile.id
    profilePrepared = false
    const startedAt = Date.now()
    await new Promise((resolve, reject) => {
      let settled = false
      let timer = null
      let buildTraced = false
      let buildFalse = false
      let prepareSeen = false
      let rebuildTimer = null
      let giveUpTimer = null
      const finish = (err) => {
        if (settled) return
        settled = true
        cancelLater(timer)
        cancelLater(rebuildTimer)
        cancelLater(giveUpTimer)
        profileAbort = null
        if (err) reject(err)
        else resolve()
      }
      // A link that drops now ends the wait at once, not after 20 s.
      if (droppedGen === gen) {
        finish(flowError('link', 'link lost'))
        return
      }
      profileAbort = () => {
        if (!settled) quiet('prepare none +' + Math.round((Date.now() - startedAt) / 1000) + 's')
        if (!settled && buildFalse && !prepareSeen) setupRefused = true
        if (!settled && !prepareSeen && Date.now() - startedAt < INSTANT_DROP_MS) instantDrop = true
        finish(flowError('link', 'link lost'))
      }
      const onListen = (response) => {
        if (settled) return
        if (!response.success) {
          if (response.code === 'BUILD_FALSE' || response.code === 'BUILD_OK') {
            if (response.code === 'BUILD_FALSE') buildFalse = true
            if (!buildTraced) {
              buildTraced = true
              quiet(response.code === 'BUILD_OK' ? 'build ok' : 'build false')
              if (response.code === 'BUILD_OK') trackInstance(profile)
            }
            return
          }
          if (response.code === 'PREPARE_SEEN') {
            prepareSeen = true
            quiet('prepare seen ' + (response.message || ''))
            return
          }
          if (response.code === 'ONPREPARE_FALSE' || response.code === 'BUILD_THREW') {
            finish(flowError('gatt', 'Prepare ' + response.code))
          }
          return
        }
        profilePrepared = true
        const stOk = getDexcomState()
        if (stOk.refusedN || stOk.keyRestored || stOk.keyRefusedN || stOk.keyDropN) {
          patchState({ refusedN: 0, refusedMac: '', keyRestored: false, keyRefusedN: 0, keyRefusedMac: '', keyDropN: 0 })
        }
        refusedNote = ''
        quiet('prepare-ok ' + (Date.now() - startedAt) + 'ms')
        if (dropTry) quiet('early drop recovered (retry ' + dropTry + ')')
        finish(null)
      }
      // Nothing found to free. The leftover may hold only its own name: build
      // again under a new one.
      const rebuildRenamed = () => {
        const n = (Number(getDexcomState().keyRefusedN) || 0) + 2
        profile.profile = String(profile.profile) + '-' + n
        rememberProfileName(profile.profile)
        buildFalse = false
        buildTraced = true
        ble.startListener(profile, onListen)
        quiet('rebuild name=' + profile.profile + ' ' + (buildFalse ? 'false' : 'ok'))
        if (!buildFalse) trackInstance(profile)
      }
      ble.startListener(profile, onListen)
      // build false: Zepp still holds a profile for this connect id. Free it
      // by name/id and build again on this same link, once.
      if (buildFalse && !settled) {
        // The id Zepp holds for this address: a mismatch with ours means an
        // older link still owns the profile slot.
        const held = ble.connIdFor ? ble.connIdFor(sensorMac) : -1
        if (held >= 0 && held !== profile.id) quiet('build false id=' + profile.id + ' held=' + held)
        if (pairing) quiet('build false pairing=1')
        const ids = [profile.id, 0, 1]
        if (held >= 0) ids.push(held)
        const res = freeOrphans('build-false', profileNames([profile.profile]), ids, true)
        if (res.found && res.found.length && !settled && droppedGen !== gen) {
          buildFalse = false
          buildTraced = false
          ble.startListener(profile, onListen)
        } else if (!pairing) {
          rebuildRenamed()
        } else {
          rebuildTimer = later(REBUILD_DELAY_MS, () => {
            rebuildTimer = null
            if (settled || prepareSeen || droppedGen === gen || !alive(gen)) return
            rebuildRenamed()
          })
        }
      }
      if (!settled) {
        giveUpTimer = later(PREPARE_GIVE_UP_MS, () => {
          giveUpTimer = null
          if (settled || prepareSeen || droppedGen === gen || !alive(gen)) return
          quiet('prepare none +' + Math.round((Date.now() - startedAt) / 1000) + 's, giving up')
          if (buildFalse) setupRefused = true
          // Before the teardown disconnects.
          let freed = false
          try {
            freed = ble.destroyTracked ? !!ble.destroyTracked() : false
          } catch (e) {}
          if (freed) quiet('instance freed')
          else freeOrphans('give-up', profileNames([profile.profile]), [profile.id, 0, 1], true)
          const silent = flowError('gatt', 'No Bluetooth setup reply')
          silent.setupSilent = !buildFalse
          finish(silent)
        })
      }
      timer = later(20000, () => finish(flowError('gatt', 'GATT timeout')))
    })
    if (!alive(gen)) throw stopped()
    try {
      ble.on.charaNotification((uuid, data, len) => onNotify(uuid, data, len))
    } catch (e) {}
    // The write queue waits for this flag after every write-with-response.
    // Without a listener each write stalls for the 5 s queue timeout.
    try {
      ble.on.charaWriteComplete((uuid, st) => {
        if (charId(uuid) === '3538') chunkCompletes++
        if (st != 0 && st != null) quiet('write status ' + charId(uuid) + ' ' + st)
      })
    } catch (e) {}
    // The stream (3538) first, confirmed, then 3535. A J-PAKE status on 3535
    // can be followed at once by 160 bytes on 3538, which must not arrive
    // before 3538 is on.
    await cccd(gen, PAYLOAD, NOTIFY_CCCD)
    const st = await cccd(gen, AUTH, AUTH_CCCD)
    if (st > 0) await cccd(gen, AUTH, NOTIFY_CCCD)
    await delay(100)
    if (!alive(gen)) throw stopped()
  }

  /**
   * 3534 after auth, then the glucose request. No second bond request here:
   * on a watch whose bond no longer matches the sensor's, a second mstPair
   * brings up a "pair again?" prompt, and accepting it outside a pairing
   * would replace a good bond.
   */
  /**
   * After mstPair: up to 2 s for Zepp OS's "pair?" popup (the page pauses).
   * While it is open nothing is written to the sensor; once it closes, give
   * the pairing 1.5 s before the next write. since = 0 skips the 2 s.
   */
  async function waitForPopup(gen, since) {
    const check = () => {
      if (!alive(gen)) throw stopped()
      if (droppedGen === gen) throw flowError('link', 'link lost')
    }
    const appeared = () => popupOpen || (since && popupShownAt >= since)
    for (let i = 0; since && i < POPUP_WAIT_STEPS && !appeared(); i++) {
      await delay(BOND_POLL_MS)
      check()
    }
    if (!appeared()) return
    quiet('popup shown')
    for (let i = 0; popupOpen && i < POPUP_OPEN_MAX_STEPS; i++) {
      await delay(BOND_POLL_MS)
      check()
    }
    quiet('popup closed')
    await delay(AFTER_POPUP_MS)
    check()
  }

  /** track.on is set once 3534 switched on (the link is encrypted). */
  /**
   * opts.firstWaitMs: the first 3534 wait (a proven bond trying
   * without mstPair); opts.retryMs: pause before 3534 is tried again.
   */
  async function readGlucose(gen, io, waitForBond, pairOnRefuse, track, opts) {
    const o = opts || {}
    let st = await cccd(gen, CONTROL, CONTROL_CCCD, o.firstWaitMs)
    if (st !== 0 && pairOnRefuse && droppedGen !== gen && alive(gen)) {
      // bond 1 but the link is not encrypted yet: ask the OS once.
      let ok = false
      try {
        ok = askPair()
      } catch (e) {}
      quiet('mstPair ' + ok + ' (3534 refused)')
      pairOnRefuse()
      await waitForPopup(gen, Date.now())
      waitForBond = true
      st = await cccd(gen, CONTROL, CONTROL_CCCD)
    }
    if (waitForBond) {
      // About RECONNECT_BOND_WAIT_MS: a refused write is retried after 3 s,
      // an unanswered one has already taken its 3 s.
      for (let i = 1; st !== 0 && i < Math.ceil(RECONNECT_BOND_WAIT_MS / CCCD_WAIT_MS); i++) {
        if (droppedGen === gen) throw flowError('link', 'link lost')
        if (o.retryMs) await delay(o.retryMs)
        else if (st !== -1) await delay(CCCD_WAIT_MS)
        if (!alive(gen)) throw stopped()
        // A popup that came up meanwhile: wait for the user first.
        if (popupOpen) await waitForPopup(gen, 0)
        st = await cccd(gen, CONTROL, CONTROL_CCCD)
      }
    }
    if (st !== 0) throw flowError('nodata', '3534 refused st ' + st)
    if (track) track.on = true
    return await readEgv(io)
  }

  function teardown() {
    endScan()
    const held = linkGen
    // Cleared first so our own disconnect is not read as a dropped link.
    linkGen = 0
    if (held && ble.destroyProfile) {
      try {
        ble.destroyProfile()
      } catch (e) {}
    }
    // A link that died before prepare leaves a profile JS has no pointer for.
    if (held && !profilePrepared) {
      freeOrphans('freed', profileNames(), [lastProfileId, 0, 1])
      profilePrepared = true
    }
    try {
      ble.disconnect()
    } catch (e) {}
    notes = emptyNotes()
    for (const w of descWaiters.slice()) w.finish(-3)
    setAwake(false)
  }

  // ---- timing ------------------------------------------------------------

  function rememberPhase(at) {
    try {
      saveAdvertPhase(heardPhase(at, loadAdvertPhase(), PERIOD_MS))
    } catch (e) {}
  }

  /** Time until about 10 s before the next expected advert. */
  function nextAdvertDelay() {
    const phase = loadAdvertPhase()
    if (phase < 0 || phase >= PERIOD_MS) return QUICK_RETRY_MS
    const mod = ((Date.now() % PERIOD_MS) + PERIOD_MS) % PERIOD_MS
    let delta = phase - WAKE_EARLY_MS - mod
    while (delta < 8000) delta += PERIOD_MS
    return delta
  }

  function waitText() {
    const left = Math.max(0, nextDueAt - Date.now())
    const min = Math.round(left / 60000)
    const when = min < 1 ? 'Next reading in <1 min' : 'Next reading in ' + min + ' min'
    return waitNote ? waitNote + '\n' + when : when
  }

  function schedule(ms, note) {
    cancelLater(sleepTimer)
    waitNote = note || ''
    nextDueAt = Date.now() + ms
    sleepTimer = later(ms, () => {
      sleepTimer = null
      cycle()
    })
    status(waitText())
  }

  function cancelSchedule() {
    cancelLater(sleepTimer)
    sleepTimer = null
    nextDueAt = 0
  }

  function onMinuteTick() {
    if (hooks.onMinute) hooks.onMinute()
    if (!wanted || stopping) return
    const now = Date.now()
    if (busy) {
      // 11 Dec evening: with the screen off the scan window's timer fired
      // late or not at all, and scans ran ~4 minutes to the next advert.
      if (scanSettle && scanStartedAt && scanWindowMs && now - scanStartedAt > scanWindowMs + OVERDUE_MS) {
        quiet('scan timer late, stopping')
        scanSettle(flowError('noadvert', 'no advert'))
        return
      }
      if (linkGen && linkedAt && now - linkedAt > LINKED_MAX_MS) {
        log('session stuck after connect')
        abort()
        cycle()
      } else if (now - busySince > BUSY_LIMIT_MS) {
        log('session stuck, restarting')
        abort()
        cycle()
      }
      return
    }
    if (paused) {
      const ps = getSensor()
      keyFromBondRecord(ps)
      if (!pauseText(ps)) {
        paused = false
        cycle()
      } else if (onlyRebond(ps)) {
        rebondPhoneTry(ps)
      }
      return
    }
    // 11 Dec evening: with the screen off the sleep timer (10 s before the
    // advert) fired 17 s to over 3 minutes late and half the adverts were
    // missed. The minute tick comes on time: the last one before the advert
    // starts the scan.
    if (nextDueAt) {
      const phase = loadAdvertPhase()
      if (tickStartDue(now, phase, nextDueAt)) {
        quiet('minute start, advert in ' + Math.round(nextBroadcastIn(now, phase) / 1000) + 's')
        cycle()
        return
      }
    }
    if (nextDueAt && now > nextDueAt + OVERDUE_MS) {
      quiet('timer late, running now')
      cycle()
      return
    }
    if (sleepTimer) status(waitText())
  }

  function armMinute() {
    if (timeSensor) return
    try {
      timeSensor = new Time()
      minuteCb = () => onMinuteTick()
      timeSensor.onPerMinute(minuteCb)
    } catch (e) {}
  }

  function disarmMinute() {
    if (timeSensor && minuteCb) {
      try {
        timeSensor.offPerMinute(minuteCb)
      } catch (e) {}
    }
    timeSensor = null
    minuteCb = null
  }

  // ---- session -----------------------------------------------------------

  /**
   * Rounds 1 and 2, built before the scan. Every finished stage is stored,
   * so a page closed by the screen turning off resumes instead of starting
   * over. The screen is kept on while this runs.
   */
  async function keysForPairing(gen) {
    if (preparedKeys) return preparedKeys
    setAwake(true)
    status('Preparing keys…')
    // An open menu holds the maths from the start, not just at its pauses.
    await waitWhileHeld(gen)
    if (!alive(gen)) throw stopped()
    const stored = getDexcomState().pendingKeys
    if (!(stored && stored.r2)) {
      const fetched = await askPhone('DEX_KEYS', { seed: bytesToHex(randomBytes(SEED_BYTES)) }, ASSIST_KEYS_MS)
      if (!alive(gen)) throw stopped()
      if (fetched && fetched.keys && fetched.keys.r2) {
        patchState({ pendingKeys: fetched.keys })
        quiet('keys phone ' + fetched.ms + ' ms')
      }
    }
    const started = Date.now()
    const before = pauseStats()
    const keys = await prepareKeys(getDexcomState().pendingKeys, (saved, done) => {
      patchState({ pendingKeys: saved })
      if (done < KEY_STAGES) status('Preparing keys ' + done + '/' + KEY_STAGES + '…')
    })
    quiet('keys ' + (Date.now() - started) + ' ms' + pauseNote(before))
    preparedKeys = keys
    setAwake(false)
    return keys
  }

  /** A key and what belongs to it are dropped together; why is logged. */
  function keyCleared(why, extra) {
    if (getDexcomState().keyHex) quiet('key dropped: ' + why)
    return patchState({ keyHex: '', owned: false, noData: 0, bondOk: '', keyRefusedN: 0, keyRefusedMac: '', keyDropN: 0, authRefusedN: 0, keepTest: false, keyDropWhy: why, ...(extra || {}) })
  }

  /** Records the OS bond for the stored key (once per key). */
  /** kept: the watch's existing bond encrypted the link, so it is not stale. */
  function rememberBond(s, mac, kept) {
    const st = getDexcomState()
    const keyHex = st.keyHex
    if (!keyHex) return
    const bond = bondFor(s)
    if (bond && bond.keyHex === keyHex && bond.mac === mac) return
    const record = {
      mac: mac,
      serial: String((s && s.serial) || st.serial || ''),
      code: String((s && s.code) || ''),
      keyHex: keyHex,
      slot: Number(st.slot),
      at: Date.now()
    }
    if (kept) record.overOld = false
    saveWatchBond(record)
    quiet('bond saved')
    backupKey({ mac: mac, code: record.code, serial: record.serial, slot: Number(st.slot), keyHex: keyHex, pairGen: PAIR_GEN, at: record.at })
  }

  /** Best effort: the key on the phone ('' clears it). */
  function backupKey(rec) {
    if (!hooks.onAssist) return
    askPhone('PUT_DEXKEY', { json: rec ? JSON.stringify(rec) : '' }, ASSIST_PING_MS).then((r) => {
      quiet(r ? 'key backup ' + (rec ? 'saved' : 'cleared') : 'key backup failed')
    })
  }

  /**
   * A watch with no key for a sensor it is bonded with: the key from the
   * phone backup, when it belongs to this sensor, code and slot. A login
   * with it keeps the bond; pairing again would make the sensor drop it.
   */
  async function restoreKey(s, slot, bondKey) {
    const reply = await askPhone('GET_DEXKEY', {}, ASSIST_PING_MS)
    let rec = null
    try {
      rec = reply && reply.json ? JSON.parse(reply.json) : null
    } catch (e) {}
    const mac = rec && String(rec.mac || '').toLowerCase()
    // An empty bond store: an uninstall wiped it, while Zepp OS may still
    // hold the bond that goes with this key.
    const wiped = !(getBondedMacs() || []).length
    const serialOk = !rec || !String(rec.serial || '').trim() || !String((s && s.serial) || '').trim() || sameText(rec.serial, s.serial)
    if (
      !rec ||
      !mac ||
      !(oldWatchBond(mac) || wiped) ||
      !sameText(rec.code, s && s.code) ||
      !serialOk ||
      Number(rec.slot) !== slot ||
      Number(rec.pairGen) !== PAIR_GEN ||
      !/^[0-9a-f]{32}$/i.test(String(rec.keyHex || ''))
    ) {
      quiet(reply ? 'no phone key' + (rec ? ' (other sensor)' : '') : 'no phone key (no reply)')
      return null
    }
    // While paused for a rebond only the key the bond was made with helps.
    if (bondKey && String(rec.keyHex).toLowerCase() !== String(bondKey).toLowerCase()) {
      quiet('no phone key (bond key differs)')
      return null
    }
    patchState({ mac: mac, macOk: true, advName: '', keyHex: rec.keyHex, owned: true, slot: slot, pairGen: PAIR_GEN, noData: 0, keyRestored: true, keyDropWhy: '', authRefusedN: 0 })
    saveWatchBond({ mac: mac, serial: String(rec.serial || ''), code: String(rec.code || ''), keyHex: rec.keyHex, slot: slot, at: Date.now(), overOld: false })
    quiet('key restored from phone for ' + mac + (wiped ? ' (store wiped)' : ''))
    return getDexcomState()
  }

  /** The watch's bond record for this sensor (same serial), or null. */
  function bondFor(s) {
    const bond = getWatchBond()
    if (!bond) return null
    // An empty serial in the scan means the stored one (as for the key).
    const serial = String((s && s.serial) || '').trim() ? s.serial : getDexcomState().serial
    // A record saved before the serial was known matches any serial.
    if (String(bond.serial || '').trim() && !sameText(bond.serial, serial)) return null
    // The code too (records from before it was stored have none).
    if (bond.code != null && String(bond.code) !== '' && !sameText(bond.code, s && s.code)) return null
    return bond
  }

  /**
   * One request to the phone. Resolves the reply with `ms` added, or null
   * when there is no phone link, it timed out or the phone failed.
   */
  async function askPhone(method, params, ms) {
    if (!hooks.onAssist) return null
    const started = Date.now()
    try {
      const reply = await hooks.onAssist(method, params || {}, ms)
      if (!reply || reply.error) throw new Error((reply && reply.error) || 'no reply')
      lastPhoneOkAt = Date.now()
      return Object.assign({}, reply, { ms: Date.now() - started })
    } catch (e) {
      quiet('phone ' + method + ' failed ' + (Date.now() - started) + ' ms: ' + String((e && e.message) || e).slice(0, 60))
      return null
    }
  }

  /**
   * A prepared ECDSA nonce is kept in the Dexcom state, so the certificate
   * step never waits on a multiplication while the sensor is linked. From
   * the phone when it answers, else built here (once per bond).
   */
  async function ensureSignNonce(gen) {
    if (signNonceFromHex(getDexcomState().signNonce)) return
    const fetched = await askPhone('DEX_SIGN', { seed: bytesToHex(randomBytes(SEED_BYTES)) }, ASSIST_KEYS_MS)
    if (!alive(gen)) throw stopped()
    if (fetched && signNonceFromHex(fetched.sign)) {
      patchState({ signNonce: fetched.sign })
      quiet('sign nonce phone ' + fetched.ms + ' ms')
      return
    }
    setAwake(true)
    await waitWhileHeld(gen)
    if (!alive(gen)) throw stopped()
    const started = Date.now()
    const pre = await prepareSign()
    patchState({ signNonce: signNonceToHex(pre) })
    quiet('sign nonce ' + (Date.now() - started) + ' ms')
  }

  /** Round 3 and the key from the phone; throws so flow.js logs why. */
  async function solveOnPhone(params) {
    if (!hooks.onAssist) throw new Error('no phone')
    const reply = await hooks.onAssist('DEX_SOLVE', params, ASSIST_SOLVE_MS)
    if (!reply || reply.error) throw new Error((reply && reply.error) || 'no reply')
    return reply
  }

  /**
   * The stored nonce, kept for the next exchange too. Reusing an ECDSA
   * nonce reveals the signing key, and here that key is already public:
   * it is the app key every xDrip+ / DiaBLE style client carries
   * (certs.js). So reuse costs nothing, and saves a phone request or 15 s
   * of maths on every connection that runs the certificates.
   */
  function takeSignNonce() {
    return signNonceFromHex(getDexcomState().signNonce)
  }

  /**
   * While scanning to pair, check the phone link now and then, so a closed
   * Zepp app is told to the user before the sensor is found.
   */
  async function pingWhileScanning(gen, scanText) {
    let warned = false
    // busy is false once the session ends, and the next one has a new gen.
    while (alive(gen) && busy && !linkGen) {
      const ok = await askPhone('DEX_PING', {}, ASSIST_PING_MS)
      if (!alive(gen) || !busy || linkGen) return
      if (!ok && !warned) status(scanText + '\n' + PHONE_NEEDED)
      else if (ok && warned) status(scanText)
      warned = !ok
      await delay(ASSIST_PING_EVERY_MS)
    }
  }

  /**
   * The curve maths pauses every MATH_SLICE_MS so the UI keeps running. The
   * pause also ends the maths once this session is no longer the current
   * one. Before connecting, holdMaths(true) parks it entirely: finished
   * stages are stored, so waiting loses nothing. Once linked the sensor is
   * waiting, so the hold is ignored.
   */
  async function waitWhileHeld(gen) {
    while (mathHeld && !linkGen && alive(gen)) {
      busySince = Date.now()
      await delay(MATH_HOLD_POLL_MS)
    }
  }

  function pauseHook(gen) {
    return async () => {
      await delay(linkGen ? LINKED_PAUSE_MS : MATH_PAUSE_MS)
      await waitWhileHeld(gen)
      if (!alive(gen)) throw stopped()
      // No point finishing maths for a sensor that hung up.
      if (droppedGen === gen) throw flowError('link', 'link lost')
    }
  }

  /**
   * The sensor accepted the key but no glucose came. The key is kept: a
   * key that logs in is the one the sensor owns, and pairing again would
   * replace it with one that may never become valid (23:33 → 23:35).
   * bondMiss: mstPair was asked and 3534 never switched on, so the watch's
   * Bluetooth bond did not encrypt the link. From BOND_MISS_LIMIT in a row
   * the watch stops (bondlost) instead of calling mstPair every minute: each
   * call only brought up a popup after the sensor had hung up (20:41–21:07).
   */
  function noDataAfterLogin(e, bondMiss) {
    const n = (Number(getDexcomState().noData) || 0) + 1
    patchState({ noData: n })
    quiet('no data after login ' + n)
    if (bondMiss && n >= BOND_MISS_LIMIT) {
      quiet('bond mismatch: 3534 never on after mstPair')
      throw flowError('bondlost', 'Bluetooth bond lost')
    }
  }

  /**
   * Dexcom check -> Keep-alive test. Does the ONE+ keep the link longer after
   * 06 19 (keep alive, 25)? Sent once: disarmed first. The link is then held
   * (lingerLink) until the sensor hangs up. Never breaks the reading.
   */
  async function keepAliveTest(gen, io) {
    patchState({ keepTest: false })
    try {
      io.drain('3535')
      io.write('3535', new Uint8Array([0x06, 0x19]))
      keepTestGen = gen
      const r = await io.expect('3535', null, 2000)
      quiet('keep-alive test: reply ' + bytesToHex(r).slice(0, 40))
    } catch (e) {
      if (e && e.code === 'stopped') throw e
      quiet('keep-alive test: ' + ((e && e.message) || e))
    }
  }

  async function session(gen, s) {
    const io = makeIo(gen)
    let state = getDexcomState()
    const slot = dexcomSlot(s)
    // An empty code or serial in the scan does not count as a new one.
    const newCode = !!String(s.code || '').trim() && !sameText(state.code, s.code)
    // A serial added to a scan that had none is the same sensor (19 Dec).
    const newSerial = !!String(s.serial || '').trim() && !!String(state.serial || '').trim() && !sameText(state.serial, s.serial)
    if (newCode || newSerial) {
      if (state.keyHex) quiet('key dropped: ' + (newCode ? 'new code' : 'new serial'))
      state = saveDexcomState({ code: String(s.code || ''), serial: String(s.serial || ''), slot: slot, keyDropWhy: newCode ? 'new code' : 'new serial' })
    } else if (Number(state.slot) !== slot) {
      // A key belongs to one slot. A mode change means pairing again.
      state = keyCleared('slot', { slot: slot })
    }
    if (String(s.serial || '').trim() && !String(state.serial || '').trim()) state = patchState({ serial: String(s.serial) })
    quiet('mode ' + dexcomMode(s) + ' slot 0' + slot)
    if (state.keyHex && Number(state.pairGen) !== PAIR_GEN) {
      state = keyCleared('old gen', { pairGen: PAIR_GEN })
    }
    // A key is good for reconnects only with the OS bond that goes with it.
    // A key whose bond step failed (11:22: link down after mstPair) makes
    // the sensor refuse to bond without 07, and 07 needs the certificates,
    // which a stored-key login mostly gets refused. Pair again instead: no
    // bond exists, so nothing breaks.
    const bond = bondFor(s)
    if (state.keyHex && !(bond && bond.keyHex === state.keyHex)) {
      state = keyCleared('no bond yet')
    }
    let key = state.keyHex && state.keyHex.length === 32 ? hexToBytes(state.keyHex) : null
    // No key, but the watch is bonded with a Dexcom sensor: the phone may
    // keep the key (an update or lost data wiped the watch's copy).
    // An empty store is asked too: an uninstall wipes it, not the OS bond.
    if (!key && hooks.onAssist && !dropTry) {
      const restored = await restoreKey(s, slot)
      if (!alive(gen)) throw stopped()
      if (restored) {
        state = restored
        key = hexToBytes(state.keyHex)
      }
    }
    // A pairing over the watch's old bond is allowed: if that bond still
    // encrypts the link, the bond step keeps it (3534 probe, no 07). A bond
    // the sensor dropped fails once and pauses (bondstale, after pairing).
    const ownNow = ownSensor(s)
    const knownMac = ownNow ? ownNow.mac : String(state.mac || '').trim().toLowerCase()
    quiet('bond key=' + (key ? 1 : 0) + ' oldBond=' + (oldWatchBond(knownMac) ? 1 : 0))
    // A pairing without the phone cannot finish: do not build keys or scan
    // for it. The phone also makes the keys (DEX_KEYS) right after this.
    const needPhone = !key && !!hooks.onAssist
    if (needPhone && !(await askPhone('DEX_PING', {}, ASSIST_PING_MS))) {
      if (!alive(gen)) throw stopped()
      throw flowError('nophone', PHONE_NEEDED)
    }
    if (!alive(gen)) throw stopped()
    // Rounds 1 and 2 are built before the scan so the sensor never waits on them.
    const keys = key ? null : await keysForPairing(gen)
    if (!alive(gen)) throw stopped()
    // Only a pairing runs the certificates and needs a signing nonce.
    if (!key) await ensureSignNonce(gen)
    // A retry in the same broadcast stays awake: its scan is only seconds.
    setAwake(!!dropTry)
    // A refused setup stays on screen under the scan text: the sensor was
    // found, the watch's Bluetooth refused it (22 Dec: "Scanning…" for 6 h).
    const scanText = 'Scanning ' + prefixFor(s) + '…' + (refusedNote ? '\n' + refusedNote : '')
    status(scanText)
    if (needPhone) pingWhileScanning(gen, scanText)
    probeMac = ''
    const direct = !!(dropTry && key && dropMac && !scanNext && directMisses < DIRECT_MISS_LIMIT)
    scanNext = false
    const device = direct ? null : await scanOnce(gen, s)
    const mac = direct ? dropMac : formatMac(device && device.dev_addr)
    foundName = device ? String(deviceName(device) || '') : foundName
    sensorAnswered = false
    pairingBegun = false
    // Its address is stored only once it accepts the code (rememberOwn): an
    // old sensor's stored address would pass every later scan.
    if (device && device.retiredProbe) probeMac = String(mac).toLowerCase()
    // 11 Dec evening (20:11): a scan started after the advert found the
    // sensor at its own start and moved the phase from 62 s to 69 s. Only a
    // scan already running when the advert began dates it.
    const foundAt = Date.now()
    // A retry finds the sensor late in the same broadcast: it dates nothing.
    if (!dropTry) dropFoundAt = foundAt
    dropMac = mac
    const overOldBond = !key && oldWatchBond(mac)
    if (!dropTry && (loadAdvertPhase() < 0 || foundAt - scanStartedAt >= PHASE_FROM_SCAN_MS)) rememberPhase(foundAt)
    missStreak = 0
    foundMs = foundAt
    foundWithKey = !!key
    const rssi = device && (device.rssi != null ? device.rssi : device.RSSI)
    if (!direct) {
      quiet('found ' + (deviceName(device) || mac) + (rssi != null ? ' rssi=' + rssi : ''))
      status('found ' + (deviceName(device) || mac))
    }
    if (needPhone && Date.now() - lastPhoneOkAt > PHONE_FRESH_MS) {
      quiet('phone silent ' + Math.round((Date.now() - lastPhoneOkAt) / 1000) + 's, advert skipped')
      throw flowError('nophone', PHONE_NEEDED)
    }
    // Wake the phone link now; the solve request follows within seconds.
    if (needPhone) askPhone('DEX_PING', {}, ASSIST_PING_MS)
    setAwake(true)
    freeStaleLink(mac, 'connect')
    connecting = true
    try {
      await connectMac(gen, mac, direct ? DIRECT_CONNECT_MS : 0)
      if (direct) {
        directMisses = 0
        quiet('direct connect +' + (Date.now() - foundAt) + 'ms')
      }
    } catch (e) {
      if (direct && e && e.code === 'connect') {
        directMisses++
        e.directMiss = true
        quiet('direct ' + e.message + ' ' + directMisses + '/' + DIRECT_MISS_LIMIT)
      }
      throw e
    } finally {
      // A newer session keeps its own flag.
      if (gen === generation) connecting = false
    }
    linkGen = gen
    linkedAt = Date.now()
    lastContact = linkedAt
    // The sensor now waits on every answer: maths at full speed.
    if (mathHook && getPause() === mathHook) setPause(mathHook, LINKED_SLICE_MS)
    // Not "connected" yet: Zepp OS may still refuse the setup (23 Dec: the
    // user read it as "connected, then lost").
    status(SETTING_UP_TEXT)
    quiet('connected' + (connectId >= 0 ? ' id=' + connectId : ''))
    // A drop before the setup starts is a weak link in a pairing too; it says
    // nothing about an old bond.
    if (!(await linkSettled(gen))) {
      const e = flowError('link', 'link lost')
      e.earlyDrop = true
      e.noProfile = true
      throw e
    }
    if (!alive(gen)) throw stopped()
    try {
      await prepareProfile(gen, false, mac, !key)
    } catch (e) {
      // The profile never prepared: free the stack before the next try.
      setupFailed = true
      const known = oldWatchBond(mac)
      // A pairing that builds, then the sensor hangs up at once (Bip Max,
      // 21 Dec, after an uninstall): the watch may still encrypt with a bond
      // the sensor no longer has. Counted in the state: Zepp OS reopened the
      // page between tries and a client count never got past 2 (20 Dec).
      if (!key && instantDrop && !setupRefused && !(e && e.code === 'stopped')) {
        const m = String(mac).toLowerCase()
        const why = known ? 'old bond' : 'instant drop'
        const st = getDexcomState()
        const fresh = st.refusedMac === m && Date.now() - (Number(st.refusedAt) || 0) < REFUSED_WINDOW_MS
        const n = (fresh ? Number(st.refusedN) || 0 : 0) + 1
        patchState({ refusedMac: m, refusedN: n, refusedAt: Date.now(), refusedWhy: 'drop' })
        quiet('setup refused ' + Math.min(n, SETUP_REFUSED_LIMIT) + '/' + SETUP_REFUSED_LIMIT + ' (' + why + ')')
        if (n >= SETUP_REFUSED_LIMIT) {
          if (!known) markBondedMac(m)
          // Setup refused before the bond step: a replacement asked with
          // Connect cannot even start.
          patchState({ bondStale: m, staleTry: '', bondOk: '', ...(st.replaceMac === m ? { replaceMac: '', replaceTried: m } : {}) })
          quiet('old watch bond for ' + m + ': setup refused' + (known ? '' : ' (' + why + ')'))
          throw flowError('bondstale', 'Old Bluetooth bond')
        }
      }
      // Zepp OS refused the profile, before any login or pairing. Counted for
      // every sensor together (it survives page restarts); from the limit on
      // the user is told to restart the watch, which clears it.
      if (setupRefused && !(e && e.code === 'stopped')) {
        const n = (Number(getDexcomState().keyRefusedN) || 0) + 1
        patchState({ keyRefusedMac: String(mac).toLowerCase(), keyRefusedN: n })
        quiet('setup refused ' + (key ? 'with key ' : 'in pairing ') + n)
        refusedNote = n >= KEY_REFUSED_LIMIT ? KEY_REFUSED_STUCK_TEXT : KEY_REFUSED_TEXT
        if (n >= FULL_RESET_AT) fullReset = true
        if (n === KEY_REFUSED_LIMIT && hooks.onBleStuck) {
          try {
            hooks.onBleStuck()
          } catch (e2) {}
        }
        // The trace keeps the real error (link lost); the screen gets the note.
        if (e && typeof e === 'object') e.note = refusedNote
      }
      // The sensor hung up before the setup began: cycle() tries again.
      if (key && instantDrop && !setupRefused && e && e.code === 'link') e.earlyDrop = true
      throw e
    }
    const macLower = String(mac).toLowerCase()
    // A stored-key reconnect on this address once switched 3534 on.
    const bondProven = !!key && String(state.bondOk || '').toLowerCase() === macLower

    // A J-PAKE key counts on the sensor only once it owns the slot (0D 00,
    // 06 01 or 08 01): a key whose certificates failed was refused at the
    // next login (23:34 → 23:35, auth 0). So it is stored only then.
    let newKey = null
    const markOwned = () => {
      if (newKey) {
        state = patchState({ keyHex: bytesToHex(newKey), slot: slot, owned: true, noData: 0, pairGen: PAIR_GEN })
        newKey = null
        quiet('key stored')
      }
      if (!getDexcomState().owned) {
        state = patchState({ owned: true })
        quiet('owned')
      }
    }
    const onAsk = () => status(CONFIRM_TEXT)
    const onAttention = () => {
      status(ACCEPT_TEXT)
      if (hooks.onAttention) {
        try {
          hooks.onAttention()
        } catch (e) {}
      }
    }
    // Set once the sensor accepted the key in this connection.
    let accepted = false
    // bond 2 reconnect: keep retrying 3534 while the user may accept a popup.
    let waitForBond = false
    // bond 1 reconnect: one mstPair if 3534 is refused.
    let pairOnRefuse = false
    // A stored-key reconnect asked mstPair to encrypt the link.
    let pairAsked = false
    // A proven bond tries 3534 before any mstPair.
    let selfTry = false
    // 3534 switched on in this connection (readGlucose sets on).
    const control = { on: false }
    // This connection pairs (no stored key) and asked the OS to bond.
    const pairing = !key
    let pairingBondAsked = false
    // Connect on a dropped bond: replace the watch's copy (flow.js popupFirst).
    const replacing =
      pairing &&
      state.replaceMac === macLower &&
      Date.now() - (Number(state.replaceAt) || 0) < REPLACE_WINDOW_MS &&
      oldWatchBond(macLower)
    // This pairing is the watch's own try for a key that is gone.
    const autoBond = pairing ? bondFor(s) : null
    const ioBond = io.bond
    io.bond = () => {
      if (pairing && !pairingBondAsked) {
        // The one try is used up from here; a link lost earlier keeps it.
        const used = {}
        if (autoBond) used.autoPairMac = String(autoBond.mac).toLowerCase()
        if (state.replaceMac) used.replaceMac = ''
        if (replacing) used.replaceTried = macLower
        if (Object.keys(used).length) state = patchState(used)
      }
      pairingBondAsked = true
      return ioBond()
    }
    const reportDropped = () => {
      const n = ble.takeDroppedWrites ? ble.takeDroppedWrites() : 0
      if (n) quiet('tx 3538 dropped ' + n)
    }
    let egv
    try {
      if (key) {
        let st
        try {
          st = await challengeAuth(io, key, slot)
        } catch (e) {
          if (e && (e.code === 'key' || e.code === 'unbond')) {
            // A key that has logged in is kept after one refusal: right
            // after a link loss the sensor can refuse once, and dropping
            // the key leaves the bond record without it (REBOND_TEXT).
            const refusals = (Number(state.authRefusedN) || 0) + 1
            if ((state.owned || state.bondOk) && refusals < AUTH_REFUSED_LIMIT) {
              patchState({ authRefusedN: refusals })
              quiet('auth refused ' + refusals + '/' + AUTH_REFUSED_LIMIT + ': key kept')
              throw flowError('keykept', 'Sensor refused the login · trying again')
            }
            // auth 0 or bond 3: the sensor no longer knows this key.
            keyCleared(e.code === 'key' ? 'auth 0' : 'bond 3')
            backupKey(null)
            throw flowError(e.code, 'sensor wants pairing')
          }
          throw e
        }
        accepted = true
        rememberOwn(mac)
        if (Number(state.authRefusedN)) patchState({ authRefusedN: 0 })
        state = getDexcomState()
        if (st.bonded && !state.owned) markOwned()
        if (bondProven && state.encSelf !== 'no') {
          // 22 Dec: Libre 2+ keeps one link; the ONE+ hangs up after each
          // window, so what can be kept is the encryption. The watch holds the
          // bond (proven), and xDrip4iOS never pairs again: the OS encrypts
          // when the protected 3534 is used. No mstPair in this session, even
          // if 3534 stays off: on a poor link it only brings up a popup that
          // freezes the app. ENC_SELF_FAIL_LIMIT such sessions in a row
          // (encSelf 'no') bring mstPair-first back on this watch.
          quiet('mstPair skipped (proven bond)')
          selfTry = true
          waitForBond = true
        } else if (st.bonded) {
          // bond 1: try 3534 as is; if refused, mstPair once and retry.
          pairOnRefuse = true
        } else {
          // bond 2 on a live ONE+: encrypt the link with the stored bond.
          // If the bond no longer matches, Zepp OS asks "pair?"; the 3534
          // switch-on below is retried so that accepting it still counts.
          let ok = false
          try {
            ok = askPair()
          } catch (e) {}
          quiet('mstPair ' + ok + ' (reconnect' + (bondProven ? ', proven' : '') + ')')
          pairAsked = true
          // Once this bond has switched 3534 on, the OS encrypts without
          // asking: no buzz and no "Accept" every 5 minutes (21 Dec).
          if (!bondProven) onAttention()
          waitForBond = true
          // A proven bond encrypts without a popup: the 3534 write waits for
          // the link itself, so the 2 s here only ate into the sensor's short
          // window (22 Dec: readings 9 min old after missed windows).
          if (!bondProven) await waitForPopup(gen, Date.now())
        }
      } else {
        log('Pairing…')
        pairingBegun = true
        // On an address the watch has bonded (bondedMacs: a mode change or
        // a new Sync of the same sensor), the bond step probes 3534 instead
        // of sending 07, which could only break a shared bond or go
        // unanswered (flow.js bondLink). Anywhere else (first pairing, new
        // sensor, after a factory reset) mstPair → 07 at once, as at 19:45
        // and 12:47: a 3534 write in between ruined that path (12:01).
        // After an uninstall the store is empty too, and the watch's bond
        // cannot be told apart from none without that write.
        const knownBond = oldWatchBond(String(mac).toLowerCase())
        const probe = knownBond ? { delayMs: PROBE_DELAY_MS, ms: PROBE_WAIT_MS } : null
        io.probeControl = async (ms) => {
          const st = await cccd(gen, CONTROL, CONTROL_CCCD, ms)
          if (st === 0) control.on = true
          return st
        }
        const paired = await pair(
          io,
          String(s.code),
          keys,
          (k) => {
            key = k
            newKey = k
            codeRejects = 0
            accepted = true
            if (probeMac) {
              // The retired address is the current sensor.
              unretireMac(probeMac)
              quiet('unretired ' + probeMac)
              probeMac = ''
              patchState({ oldOnly: '', oldOnlyAt: 0 })
            }
            rememberOwn(mac)
            state = patchState({ rejectedCode: '', keyRejected: '', slotRefused: '', bondLost: '' })
            quiet('key accepted, not yet owned')
          },
          slot,
          {
            checkProofs: CHECK_SENSOR_PROOFS,
            solve: hooks.onAssist ? (params) => solveOnPhone(params) : null,
            // A key pair is used for one J-PAKE only: dropped once round 3 is
            // written. A link lost before that keeps the keys for next time.
            onCommit: () => {
              preparedKeys = null
              patchState({ pendingKeys: null })
            },
            takeSign: takeSignNonce,
            popup: popup,
            onOwned: markOwned,
            onAsk: onAsk,
            // Over an old bond the popup comes only after the sensor hung
            // up: no vibration and no "accept now" for it.
            onAttention: overOldBond && !replacing ? () => status('Pairing over the old Bluetooth bond…') : onAttention,
            // The order of the only bond that worked (19:45): mstPair, then
            // 07. 07 first and mstPair after 07 00 killed the link 70 ms
            // later on a watch without any bond (11:22).
            bondFirst: true,
            probe: probe,
            replace: replacing
          }
        )
        reportDropped()
        if (paired && paired.kept) quiet('bond kept')
        // Proven only by the next reconnect: at 20:26 one session worked.
        if (replacing && paired && paired.bonded && !paired.kept) quiet('bond replaced (not proven yet)')
        if (paired && paired.bonded) rememberBond(s, mac, !!paired.kept)
        // The probe found the watch's bond dropped by the sensor: the
        // old-bond pause below (known address only).
        if (paired && paired.stale && knownBond) throw flowError('nodata', 'no bond: old watch bond')
      }
      const askedOnRefuse = () => {
        pairAsked = true
        if (!bondProven) onAttention()
      }
      egv = await readGlucose(
        gen,
        io,
        waitForBond,
        pairOnRefuse ? askedOnRefuse : null,
        control,
        selfTry ? { firstWaitMs: SELF_ENCRYPT_WAIT_MS, retryMs: SELF_RETRY_MS } : null
      )
      // 3534 switches on only on an encrypted link: the bond exists.
      rememberBond(s, mac)
      if (key && pairAsked && !bondProven) {
        // A new proof: what this watch needs is learned again.
        patchState({ bondOk: macLower, encSelf: '', encFails: 0 })
        quiet('bond proven for ' + macLower)
      }
      if (selfTry) {
        quiet('3534 on without mstPair')
        if (state.encSelf !== 'yes' || state.encFails) patchState({ encSelf: 'yes', encFails: 0 })
      }
    } catch (e) {
      // Writes the stack refused, also when the session failed.
      reportDropped()
      // 23:21–00:16: every queued write waited the 5 s queue timeout, so the
      // sensor hung up mid-login and 3534 came too late. Such a connection
      // says nothing about the bond and does not count against it.
      const stalled = lateDescs > 0
      if (stalled) quiet('ble queue stalled (late completions ' + lateDescs + ')')
      if (selfTry && !control.on && !stalled && !(e && e.code === 'stopped')) {
        const fails = (Number(state.encFails) || 0) + 1
        const off = fails >= ENC_SELF_FAIL_LIMIT
        patchState({ encFails: off ? 0 : fails, encSelf: off ? 'no' : state.encSelf || '' })
        quiet('3534 stayed off without mstPair ' + fails + '/' + ENC_SELF_FAIL_LIMIT)
        if (off) quiet('3534 needs mstPair on this watch: mstPair first again')
      }
      // A pairing that asked the OS to bond and never got an encrypted link,
      // on an address the watch has an old bond for: that bond is why.
      if (pairing && pairingBondAsked && !control.on && !stalled && !(e && e.code === 'stopped') && oldWatchBond(mac)) {
        patchState({ bondStale: String(mac).toLowerCase(), staleTry: '', bondOk: '' })
        quiet('old watch bond for ' + String(mac).toLowerCase() + ': pairing could not bond')
        if (replacing) quiet('bond replace failed')
        throw flowError('bondstale', 'Old Bluetooth bond')
      }
      // Only a stored key counts; a pairing that failed before ownership
      // stored none, and the next connection pairs again.
      if (accepted && getDexcomState().keyHex && !(e && e.code === 'stopped')) noDataAfterLogin(e, pairAsked && !control.on && !stalled)
      throw e
    }
    const now = Date.now()
    lastContact = now

    const win = backfillWindow(state, egv)
    if (win) {
      try {
        // 3536 goes on only after the first glucose reading.
        await cccd(gen, BACKFILL, NOTIFY_CCCD)
        const records = await readBackfill(io, win.start, win.end)
        const points = backfillPoints(records, egv, now, MGDL_PER_MMOL)
        if (points.length) {
          try {
            backfillHistory(points)
          } catch (e) {}
        }
        quiet('backfill ' + points.length)
      } catch (e) {
        if (e && e.code === 'stopped') throw e
        quiet('backfill failed ' + (e && e.message))
      }
    }

    const reading = readingFromEgv(egv, now)
    const repeat = !!(reading && state.lastSequence && egv.sequence === Number(state.lastSequence))
    // A reconnect with a stored key read glucose: the bond holds.
    if (!pairing && state.replaceTried === macLower) quiet('replaced bond holds')
    patchState({
      ...(pairing ? {} : { autoPairMac: '', replaceTried: '' }),
      noData: 0,
      staleTry: '',
      activationMs: now - egv.txTime * 1000,
      lastSequence: reading ? egv.sequence : state.lastSequence,
      lastTxTime: reading ? egv.txTime : state.lastTxTime
    })
    if (!reading) {
      const why = algorithmStateText(egv.state) || 'No glucose (state ' + egv.state + ')'
      log(why)
      return why
    }
    lastPacket = reading.at
    if (!repeat && hooks.onGlucose) hooks.onGlucose(reading)
    if (hooks.onConnected) hooks.onConnected()
    // age: seconds since the sensor measured it. 22 Dec: the watch showed
    // the Dexcom app's values later; an age near 300 s means the watch's
    // advert comes before the sensor's new reading.
    quiet(
      'glucose ' + reading.mgdl + ' seq ' + egv.sequence + ' age ' + egv.age + 's +' + Math.round((now - foundAt) / 1000) + 's' + (repeat ? ' repeat' : '')
    )
    if (egv.age > EGV_OLD_S) quiet('egv old ' + egv.age + 's: advert before the new reading')
    if (!pairing && getDexcomState().keepTest) await keepAliveTest(gen, io)
    return ''
  }

  /**
   * Stop on a pause (pauseText) until Connect or a Sync; false when there is
   * none. The reason is logged once per change, not only shown.
   */
  function pauseNow(s) {
    const text = pauseText(s)
    if (!text) return false
    paused = true
    cancelSchedule()
    if (text !== pauseLogged) {
      pauseLogged = text
      quiet('paused: ' + text.split('\n')[0])
    }
    status(text)
    return true
  }

  function onFailure(e, s) {
    const code = e && e.code
    const msg = (e && e.message) || 'Dexcom failed'
    if (e && e.heard) {
      quiet(msg + e.heard)
      status(msg)
    } else {
      log(msg)
    }
    if (hooks.onDisconnected) hooks.onDisconnected()
    if (code === 'code' && probeMac) {
      // The probed retired address is the old sensor after all.
      const st = getDexcomState()
      const list = Array.isArray(st.oldRefused) ? st.oldRefused.slice(-2) : []
      patchState({ oldRefused: list.concat([probeMac]), oldOnly: '', oldOnlyAt: 0 })
      quiet('old sensor refused the code: ' + probeMac)
      probeMac = ''
      // Its broadcast time says nothing about the new sensor's.
      saveAdvertPhase(-1)
      schedule(QUICK_RETRY_MS, OLD_ONLY_TEXT)
      return
    }
    if (code === 'slot' && probeMac) {
      // The key matched (the code was right): the current sensor, whose slot
      // is taken. Off the retired list; the slot pause follows.
      unretireMac(probeMac)
      quiet('unretired ' + probeMac + ' (slot)')
      patchState({ oldOnly: '', oldOnlyAt: 0 })
    }
    probeMac = ''
    if (code === 'slot' && foundMs) rememberOwn(dropMac)
    const unproven = !!foundMs && !foundWithKey && !ownSensor(s)
    if (code === 'code' && unproven) {
      // The code is wrong for this sensor. It may be right for another one
      // near: look for that first (23 Dec: an expired sensor next to the new).
      const t = notePairTry(dropMac, true)
      const name = t.name || t.mac
      quiet('code refused by ' + t.mac + ' ' + t.n + '/' + CODE_REFUSED_LIMIT)
      saveAdvertPhase(-1)
      if (t.n >= CODE_REFUSED_LIMIT && !pairTries().some((x) => !x.n)) {
        patchState({ rejectedCode: String(s.code || '') })
        pauseNow(s)
        return
      }
      schedule(QUICK_RETRY_MS, name + ' refused the code\nLooking for the new sensor')
      return
    }
    // An expired sensor may not answer at all. Not counted: a setup Zepp OS
    // refused, and a pairing that stopped later (the phone, a lost link).
    if (unproven && !sensorAnswered && (code === 'connect' || pairingBegun) && code !== 'stopped' && code !== 'nophone') {
      const t = notePairTry(dropMac, false)
      if (t.miss >= NO_ANSWER_LIMIT) {
        quiet('no answer from ' + t.mac + ' ' + t.miss + ' times, looking for another sensor')
        patchState({ pairAloneAt: 0 })
        saveAdvertPhase(-1)
      }
    }
    if (code === 'code') {
      codeRejects++
      if (codeRejects >= CODE_REJECT_LIMIT) {
        patchState({ rejectedCode: String(s.code || '') })
        pauseNow(s)
        return
      }
      schedule(QUICK_RETRY_MS, 'Pairing code rejected')
      return
    }
    if (code === 'slot') {
      // The key was right (the sensor's token echo matched); the slot is
      // not ours. Stop until Connect or a Sync, as for a rejected code.
      quiet('slot taken: auth 0 with a matching key')
      patchState({ slotRefused: slotMark(s) })
      pauseNow(s)
      return
    }
    if (code === 'bondstale') {
      // Only a factory reset clears the watch's old bond; Connect tries once.
      pauseNow(s)
      return
    }
    if (code === 'pakeref') {
      // The sensor refused a round packet we wrote: a chunk was lost on the
      // way (the same packet passed at the next try, 22:28 → 22:30). Writes
      // with response are no way out: 3538 refuses them. Retry soon.
      schedule(QUICK_RETRY_MS, 'Pairing again')
      return
    }
    if (code === 'bondlost') {
      // The key is right but the watch's Bluetooth bond no longer encrypts
      // the link. More tries only bring up late popups; wait for Connect
      // (which pairs again) or a factory reset.
      patchState({ bondLost: slotMark(s), bondOk: '' })
      pauseNow(s)
      return
    }
    if (code === 'key' && dexcomMode(s) === DEXCOM_MODE.PRIMARY) {
      // In the phone slot a rejected key usually means the
      // Dexcom app paired again. Pairing back would take the slot from it,
      // so wait until the user syncs again.
      patchState({ keyRejected: String(s.code || '') })
      pauseNow(s)
      return
    }
    if (code === 'key' || code === 'unbond') {
      schedule(QUICK_RETRY_MS, 'Pairing again')
      return
    }
    if (code === 'keykept') {
      // Try the same key at the next broadcast.
      schedule(loadAdvertPhase() >= 0 ? nextAdvertDelay() : QUICK_RETRY_MS, msg)
      return
    }
    if (code === 'nophone') {
      // Nothing failed on the sensor side: wait for the phone.
      schedule(PHONE_RETRY_MS, PHONE_NEEDED)
      return
    }
    if (code === 'noadvert') {
      missStreak++
      if (scanSawOther) {
        const since = Number(getDexcomState().otherSince) || 0
        if (!since) patchState({ otherSince: Date.now() })
      }
      if (scanSkipped && scanFull) {
        // Nobody else in a full period: the skipped sensor gets its next turn
        // at its own broadcast time.
        quiet('no other sensor in range')
        patchState({ pairAloneAt: Date.now(), pairTries: pairTries().map((x) => ({ ...x, miss: 0 })) })
        rememberPhase(scanSkipped.at)
        const refusedCode = pairTries().some((x) => x.n > 0)
        schedule(nextAdvertDelay(), refusedCode ? 'Pairing code refused\nCheck the code, then Sync' : 'Sensor does not answer')
        return
      }
      const near = Number(getDexcomState().otherSince) || 0
      const note = near && Date.now() - near >= OTHER_NEAR_MS && ownSensor(s) ? OTHER_NEAR_TEXT : 'Sensor not seen'
      if (loadAdvertPhase() >= 0) {
        // Without a key the phase may be another sensor's (23 Dec: DX02ea's
        // time hid DX02b2 for 15 minutes): search a full period next.
        if (missStreak >= PHASE_MISS_LIMIT || !getDexcomState().keyHex) {
          saveAdvertPhase(-1)
          schedule(QUICK_RETRY_MS, note)
          return
        }
        schedule(nextAdvertDelay(), note)
        return
      }
      schedule(Math.min(MISS_BACKOFF_MAX_MS, MISS_BACKOFF_MS * missStreak), note)
      return
    }
    failStreak++
    let note = (e && e.note) || msg
    if (code === 'scan' && scanFailStreak >= SCAN_FAIL_LIMIT) {
      note = SCAN_STUCK_TEXT
      // Once per streak: the page shows its Bluetooth-stuck notice.
      if (scanFailStreak === SCAN_FAIL_LIMIT && hooks.onBleStuck) hooks.onBleStuck()
    }
    // Once the sensor was found, its broadcast is over by the time a 15 s
    // retry scans (18:58: 2.5 minutes for nothing). Wait for the next one.
    const over = foundMs && foundWithKey && loadAdvertPhase() >= 0
    schedule(failStreak <= 1 && !over ? QUICK_RETRY_MS : nextAdvertDelay(), note)
  }

  /** Early drops used up this broadcast: wait for the next one. */
  function dropMissed() {
    const n = (Number(getDexcomState().keyDropN) || 0) + 1
    patchState({ keyDropN: n })
    quiet('early drop: broadcast missed (' + n + ' in a row)')
    refusedNote = n >= DROP_HINT_LIMIT ? DROP_HINT_TEXT : DROP_TEXT
    if (hooks.onDisconnected) hooks.onDisconnected()
    // A 15 s retry comes after the broadcast: it only scanned for nothing.
    schedule(loadAdvertPhase() >= 0 ? nextAdvertDelay() : QUICK_RETRY_MS, refusedNote)
  }

  /** retry: 1… when an early drop is tried again in the same broadcast. */
  async function cycle(retry) {
    if (!wanted || busy || stopping) return
    // The radio goes to the next session.
    endLinger('released')
    dropTry = Number(retry) || 0
    if (!dropTry) {
      scanNext = false
      directMisses = 0
    }
    const s = getSensor()
    if (!isDexcomSensor(s)) {
      status('Not a Dexcom sensor')
      return
    }
    keyFromBondRecord(s)
    if (pauseNow(s)) {
      if (onlyRebond(s)) rebondPhoneTry(s)
      return
    }
    paused = false
    pauseLogged = ''
    cancelSchedule()
    busy = true
    busySince = Date.now()
    const gen = ++generation
    let err = null
    let note = ''
    const hook = pauseHook(gen)
    mathHook = hook
    setPause(hook, MATH_SLICE_MS)
    setupFailed = false
    setupRefused = false
    instantDrop = false
    foundMs = 0
    foundWithKey = false
    try {
      note = await session(gen, s)
    } catch (e) {
      err = e
    }
    // Leave a newer session's hook alone.
    if (getPause() === hook) setPause(null)
    // A newer session, park() or stop() already tore this one down.
    if (gen !== generation) return
    if (!err && linkGen === gen && droppedGen !== gen) lingerLink(gen)
    else teardown()
    busy = false
    if (setupFailed) {
      setupFailed = false
      nativeReset('setup-failed', { freeAll: true })
    }
    if (fullReset) {
      fullReset = false
      // Drops every native callback too (mstOffAllCb); the new object
      // registers its own.
      try {
        if (ble.abortConnect) ble.abortConnect()
      } catch (e) {}
      rebuildBle('build false')
    }
    if (!wanted || stopping) return
    if (err) {
      const early = !!err.earlyDrop
      const inTime = Date.now() - dropFoundAt < DROP_RETRY_WINDOW_MS
      if (err.directMiss) {
        // Give the pending connect up, then scan for the same retry.
        nativeReset('direct-miss', { freeAll: true })
        if (inTime) {
          scanNext = true
          cycle(dropTry)
          return
        }
      }
      if (early && dropTry < DROP_RETRY_LIMIT && inTime) {
        quiet('early drop +' + (droppedAt - linkedAt) + 'ms' + (err.noProfile ? ' (no profile)' : '') + ', retry ' + (dropTry + 1) + '/' + DROP_RETRY_LIMIT)
        // At once, not on a timer: those run late with the screen off.
        cycle(dropTry + 1)
        return
      }
      const silent = !!err.setupSilent && foundWithKey
      if (silent && !dropTry && Date.now() - dropFoundAt < SILENT_RETRY_WINDOW_MS) {
        quiet('setup silent, retry once')
        cycle(1)
        return
      }
      // A retry that found nothing, or could not connect, missed it as well.
      if (early || (dropTry && (silent || err.code === 'noadvert' || err.code === 'connect'))) {
        if (!early) quiet('early drop: retry ' + dropTry + ' ' + err.message + (err.heard || ''))
        dropMissed()
        return
      }
      onFailure(err, s)
      return
    }
    failStreak = 0
    const wait = nextAdvertDelay()
    // 11 Dec: the phase was lost after every reading (15 s, then a scan of
    // ~290 s). This line shows whether the next scan waits for the advert.
    const phase = loadAdvertPhase()
    quiet('next scan in ' + Math.round(wait / 1000) + 's (phase ' + (phase >= 0 ? Math.round(phase / 1000) + 's' : 'unknown') + ')')
    schedule(wait, note)
  }

  /**
   * Keep the link after a reading until the sensor hangs up (LINGER_MS at
   * most), or the next cycle, a stop or an abort needs the radio.
   */
  function lingerLink(gen) {
    const ms = keepTestGen === gen ? KEEP_TEST_MS : hooks.lingerMs != null ? Number(hooks.lingerMs) : LINGER_MS
    if (!(ms > 0)) {
      teardown()
      return
    }
    lingerGen = gen
    lingerAt = Date.now()
    setAwake(false)
    lingerTimer = later(ms, () => endLinger('released'))
  }

  function endLinger(why) {
    if (!lingerGen) return
    const held = linkGen === lingerGen
    const test = keepTestGen === lingerGen
    lingerGen = 0
    cancelLater(lingerTimer)
    lingerTimer = null
    quiet((test ? 'keep-alive test: ' : '') + 'link ' + why + ' +' + Math.round((Date.now() - lingerAt) / 1000) + 's')
    keepTestGen = 0
    if (held) teardown()
  }

  /** Cancel the running session, if any, and free the radio. */
  function abort() {
    endLinger('stopped')
    generation++
    connecting = false
    // The hook is global to p256; never leave a dead session's in place.
    if (mathHook && getPause() === mathHook) setPause(null)
    mathHook = null
    teardown()
    busy = false
  }

  function shutdown() {
    wanted = false
    abort()
    cancelSchedule()
  }

  return {
    kind: 'dexcom',
    connect() {
      stopping = false
      wanted = true
      setSessionWanted(true)
      repairRefusedBondMark()
      armMinute()
      log('Requesting Bluetooth…')
      // Once per run, before the first build: free what a closed page left
      // (prepared profiles, ACL slots), and a profile orphaned mid-setup.
      if (!bootResetDone && !busy && !linkGen) {
        bootResetDone = true
        nativeReset('boot', { freeAll: true })
        freeOrphans('sweep', profileNames(advertNames(getSensor())), [0, 1, 2])
      }
      ensureBlePermission()
        .then(() => cycle())
        .catch((err) => {
          if (hooks.onBleUnavailable) hooks.onBleUnavailable(err)
          status(err && err.message ? err.message : 'Bluetooth permission denied')
        })
    },
    stop() {
      stopping = true
      setSessionWanted(false)
      shutdown()
      disarmMinute()
      hooks = {}
    },
    disconnect() {
      this.stop()
    },
    park() {
      shutdown()
      hooks = {}
    },
    release() {
      this.park()
      lastPacket = 0
    },
    /**
     * The page closes and holds this client for the next page (as the Libre
     * client is held). What the page owned dies with it: timers, the minute
     * tick, and a session in flight.
     */
    detach() {
      orphaned = true
      // A page closed while paused never sends its resume. A stale "popup
      // open" would make the next connection wait (writing nothing) while
      // the sensor hangs up.
      popupOpen = false
      if (busy) quiet('page closed during session')
    },
    setHooks(next) {
      hooks = next || {}
    },
    /** Run now. A running session is left alone unless it is stuck. */
    kick() {
      if (!wanted || stopping) return
      if (busy) {
        if (Date.now() - busySince < BUSY_LIMIT_MS) return
        abort()
      }
      cycle()
    },
    forceReconnect() {
      if (!wanted || stopping) return
      if (busy) abort()
      cycle()
    },
    /**
     * The page adopts this client (again). As the Libre client does: the
     * minute tick is always rebuilt (it died with the old page); a session
     * that was running when the page closed is restarted at once; a sleep
     * timer from the old page is re-armed. Returns true when it started a
     * session.
     */
    rearmWatchdog() {
      // The adopting page reports its own pauses from here on.
      popupOpen = false
      disarmMinute()
      if (wanted && !stopping) armMinute()
      const wasOrphaned = orphaned
      orphaned = false
      if (!wanted || stopping || paused) return false
      if (wasOrphaned && busy) {
        log('held session cut by page close, restarting')
        abort()
        // Libre's resumeStale: the held object's startScan fails, so a new one first.
        rebuildBle('adopt')
        nativeReset('adopt', { freeAll: true })
        cycle()
        return true
      }
      if (wasOrphaned) {
        rebuildBle('adopt')
        nativeReset('adopt', { freeAll: true })
      }
      if (wasOrphaned && nextDueAt) {
        const left = nextDueAt - Date.now()
        if (left <= 0) {
          quiet('held timer late, running now')
          cancelSchedule()
          cycle()
          return true
        }
        schedule(left, waitNote)
        quiet('held timer rearmed')
        return false
      }
      if (busy) {
        if (Date.now() - busySince < BUSY_LIMIT_MS) return false
        abort()
        cycle()
        return true
      }
      if (!sleepTimer || (nextDueAt && Date.now() > nextDueAt + OVERDUE_MS)) {
        cycle()
        return true
      }
      return false
    },
    resumeStale() {
      this.kick()
    },
    rescanApplied() {
      try {
        patchState({ rejectedCode: '', keyRejected: '', slotRefused: '', bondLost: '', noData: 0, bondOk: '', pairTries: [], pairAloneAt: 0 })
        saveAdvertPhase(-1)
      } catch (e) {}
      codeRejects = 0
      paused = false
      this.forceReconnect()
    },
    isBusy() {
      return busy
    },
    /**
     * The page paused (Zepp OS's "pair?" popup, or the screen) or resumed.
     * The bond steps use it to wait for the user instead of racing them.
     * Returns 'late' for a popup that came after the sensor hung up.
     */
    uiPaused(on) {
      if (on) {
        popupOpen = true
        const now = Date.now()
        // Zepp OS shows "pair?" when a pairing is cut off: just after the
        // sensor hung up. That popup belongs to no running bond step, and
        // accepting it cannot bond a sensor that is gone.
        if (droppedAt && now - droppedAt < LATE_POPUP_MS && (!linkGen || droppedGen === linkGen)) {
          quiet('popup after link down +' + (now - droppedAt) + 'ms')
          // The page stays frozen until the user closes it (21 Dec, 17 min).
          return 'late'
        }
        popupShownAt = now
        // Between found and the end of the session the page has no reason to
        // pause by itself: likely a system pairing popup, which freezes it
        // (18:42, 19:02 while connecting, 19:18 after mstPair). The service
        // tells the user only if the page then stays dead.
        const linked = busy && linkGen === generation
        if (linked || connecting) {
          const asked = linked && pairedAt >= linkedAt
          quiet(
            'ui paused while ' + (linked ? 'linked' : 'connecting') + ' (' + (asked ? 'mstPair' : 'found') + ' +' + (now - (asked ? pairedAt : foundMs)) + 'ms)'
          )
          return 'popup'
        }
      } else {
        popupOpen = false
      }
      return ''
    },
    /** The page holds the curve maths while the user is in a menu. */
    holdMaths(on) {
      mathHeld = !!on
    },
    isLinked() {
      return !!(lastPacket && Date.now() - lastPacket < staleAfterMs(getSensor()))
    },
    hadLive() {
      return lastPacket > 0
    },
    /** Last contact with the sensor, reading or not, for the page's stuck checks. */
    lastPacketAt() {
      return Math.max(lastPacket, lastContact)
    },
    /** When the next attempt is planned. The page holds off its own rebuild until then. */
    retryDueAt() {
      return nextDueAt
    },
    isWanted() {
      return wanted
    },
    scanStats() {
      const open = scanRadioAt ? Math.max(0, Math.round((Date.now() - scanRadioAt) / 1000)) : 0
      return { n: scanCount, sec: scanSeconds + open }
    },
    isUnlockRejected() {
      return false
    }
  }
}
