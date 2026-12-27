/**
 * The real shared/session.js on in-memory storage and files (test-mocks/zos.mjs).
 * Regression: the live file dropped every advert phase of 60 s or more, so a
 * ONE+ (5-minute adverts) never kept its phase and scanned almost all the time.
 */

import { register } from 'node:module'

register('./dexcom/test-mocks/hooks.mjs', import.meta.url)

const session = await import('./session.js')

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}

// 11 Dec: the ONE+ advertised at hh:m1:03 / hh:m6:03, a phase of 63 s.
session.saveAdvertPhase(63000)
check('a 63 s Dexcom phase is kept', session.loadAdvertPhase() === 63000)

// Any later write of the live file re-reads it first; the phase must survive.
session.markPageClosed()
session.markAppOpen()
check('the phase survives other live-file writes', session.loadAdvertPhase() === 63000)
check('the service sees the same phase', session.loadLiveState().advertPhase === 63000)

// 21 Dec: a "pair?" popup after a link drop froze the page; the service
// reads popupAt from the live file. A resume, a reading or an open clears it.
session.markPopupPause(true)
check('popup pause seen by the service', session.loadLiveState().popupAt > 0 && session.loadAdvertPhase() === 63000)
session.markPopupPause(false)
check('popup pause cleared on resume', session.loadLiveState().popupAt === 0)
session.markPopupPause(true)
session.markAppOpen()
check('popup pause cleared on open', session.loadLiveState().popupAt === 0)
session.markPopupPause(true)
session.markPageClosed()
check('popup pause cleared when the page closes', session.loadLiveState().popupAt === 0)

session.saveAdvertPhase(299999)
check('the last millisecond of a 5-minute period is kept', session.loadAdvertPhase() === 299999)

session.saveAdvertPhase(300000)
check('a full period or more is no phase', session.loadAdvertPhase() === -1)

session.saveAdvertPhase(-1)
check('cleared stays cleared', session.loadAdvertPhase() === -1)

// Libre phases (always below 60 s) are stored exactly as before.
session.saveAdvertPhase(41500)
check('a Libre phase is unchanged', session.loadAdvertPhase() === 41500)

// The service's "No glucose" time survives its per-minute alive writes.
session.saveSvcAliveAt()
check('alive time stored', session.loadSvcAliveAt() > 0 && session.loadSvcSignalAt() === 0)
session.saveSvcSignalAt(1234567)
session.saveSvcAliveAt()
check('signal time survives an alive write', session.loadSvcSignalAt() === 1234567 && session.loadSvcAliveAt() > 0)

// The page's Dexcom relaunch time, read by the service.
check('no relaunch planned', session.loadDexRelaunchAt() === 0)
session.saveDexRelaunchAt(7654321)
check('relaunch time stored', session.loadDexRelaunchAt() === 7654321)
session.saveDexRelaunchAt(0)
check('relaunch time cleared', session.loadDexRelaunchAt() === 0)
session.saveDexRelaunchAt(1000, 9000)
check('end of the alarm chain stored', session.loadDexRelaunchAt() === 1000 && session.loadDexRelaunchUntil() === 9000)
session.saveDexRelaunchAt(0)
check('chain cleared', session.loadDexRelaunchUntil() === 0)
{
  const ids = Array.from({ length: 12 }, (_, i) => 100 + i)
  session.setRelaunchAlarmIds(ids)
  check('all 12 alarm ids kept', JSON.stringify(session.getRelaunchAlarmIds()) === JSON.stringify(ids))
  session.setRelaunchAlarmIds([])
  check('alarm ids cleared', session.getRelaunchAlarmIds().length === 0)
}

// 19 Dec (Active Max): a second Sync of the same ONE+ retired its own
// address, so the watch skipped the sensor it was meant to pair.
{
  const dex = (code, serial) => JSON.stringify({ sensorType: 769, code: code, serial: serial, mode: 'coexist' })
  session.applyScanJson(dex('1234', ''))
  session.saveDexcomState({ ...session.getDexcomState(), mac: '1c:c0:89:c5:03:3b', keyHex: 'ab'.repeat(16) })
  session.saveWatchBond({ mac: '1c:c0:89:c5:03:3b', serial: '', keyHex: 'ab'.repeat(16), at: 1 })
  session.applyScanJson(dex('1234', 'DX02EA'))
  check('serial added on a re-Sync: same sensor, nothing retired', session.getRetiredMacs().length === 0)
  check('serial added on a re-Sync: key and bond kept', session.getDexcomState().keyHex === 'ab'.repeat(16) && !!session.getWatchBond())
  session.applyScanJson(dex('1234', ' dx02ea '))
  check('serial in another case: same sensor', session.getDexcomState().mac === '1c:c0:89:c5:03:3b')
  session.applyScanJson(dex('1234', 'DX02EB'))
  check('new serial, same code: not retired, key cleared', session.getRetiredMacs().length === 0 && !session.getDexcomState().keyHex)
  session.saveDexcomState({ ...session.getDexcomState(), mac: '1c:c0:89:c5:03:3b' })
  session.applyScanJson(dex('5678', ''))
  check('new code: the old address is retired', session.getRetiredMacs().indexOf('1c:c0:89:c5:03:3b') >= 0)
  session.unretireMac('1C:C0:89:C5:03:3B')
  check('unretire removes it', session.getRetiredMacs().length === 0)
}

// The pause the background service reads: it must not reopen the page
// for a paused sensor (20 Dec, Active 3 Premium).
{
  const dex = { sensorType: 769, code: '1234', serial: '', mode: 'coexist' }
  session.clearDexcomState()
  check('no pause', session.dexcomPauseOf(dex) === '')
  session.saveDexcomState({ ...session.getDexcomState(), bondStale: 'dc:29:de:d6:07:14' })
  check('old bond pause', session.dexcomPauseOf(dex) === 'bondstale')
  session.saveDexcomState({ ...session.getDexcomState(), bondStale: '', slotRefused: '1234:3' })
  check('slot pause for this code and slot', session.dexcomPauseOf(dex) === 'slot')
  check('slot pause of another code is not ours', session.dexcomPauseOf({ ...dex, code: '5678' }) === '')
  session.saveDexcomState({ ...session.getDexcomState(), slotRefused: '', rejectedCode: '1234' })
  check('code pause', session.dexcomPauseOf(dex) === 'code')
  check('a Libre sensor is never Dexcom-paused', session.dexcomPauseOf({ sensorType: 0 }) === '')
  session.clearDexcomState()
}

// 22 Dec: the "No glucose" time was lost from the alive file, which the
// service rewrites every minute. It has its own file now.
session.saveSvcSignalAt(123456)
session.saveSvcAliveAt()
check('signal time survives the alive write', session.loadSvcSignalAt() === 123456 && session.loadSvcAliveAt() > 0)

// User report: a 15 s alarm could not be set (the range stopped at 10 s).
check('alarm duration 15 s is kept', session.setAlarms({ low: { duration: 15 } }).low.duration === 15)
check('alarm duration over 30 s is clamped', session.setAlarms({ low: { duration: 45 } }).low.duration === 30)
check('alarm duration 0 is clamped to 1', session.setAlarms({ high: { duration: 0 } }).high.duration === 1)
// Settings saved before the repeat option existed get the defaults.
{
  const { files } = await import('./dexcom/test-mocks/zos.mjs')
  const before = files.get('libreSettings.json')
  files.set('libreSettings.json', JSON.stringify({ alarms: { low: { mmol: 4.2, sound: false, duration: 7 }, high: { mmol: 11, sound: true, duration: 5 } }, chartWindow: 1, unit: 'mmol' }))
  const fresh = await import('./settings.js?old')
  const a = fresh.getAlarms()
  check('old settings: repeat 15 / 60', a.low.repeat === 15 && a.high.repeat === 60)
  const b = fresh.setAlarms({ low: { repeat: 0 } })
  check('Off is saved, the rest is untouched', fresh.getAlarms().low.repeat === 0 && b.low.mmol === 4.2 && b.low.sound === false && b.low.duration === 7 && b.high.repeat === 60 && fresh.getChartWindow() === 1)
  if (before == null) files.delete('libreSettings.json')
  else files.set('libreSettings.json', before)
}
check('clamp rounds', session.clampAlarmDuration(7.4) === 7)
const ups = []
for (let d = 1; d < 30; d = session.stepAlarmDurationSec(d, 1)) ups.push(d)
check('stepper up: 1 s steps to 10, then 5 s', ups.join(',') === '1,2,3,4,5,6,7,8,9,10,15,20,25')
check('stepper stops at 30', session.stepAlarmDurationSec(30, 1) === 30)
const downs = []
for (let d = 30; d > 1; d = session.stepAlarmDurationSec(d, -1)) downs.push(d)
check('stepper down mirrors up', downs.join(',') === '30,25,20,15,10,9,8,7,6,5,4,3,2')
check('stepper stops at 1', session.stepAlarmDurationSec(1, -1) === 1)
check('an old 12 s value steps to 15 and 10', session.stepAlarmDurationSec(12, 1) === 15 && session.stepAlarmDurationSec(12, -1) === 10)

// Bip Max, 22 Dec: a page killed while writing the Dexcom state left a cut
// short file; it read as empty and the key was lost while the bond record
// kept it. The copy written after it keeps the state.
{
  const { files } = await import('./dexcom/test-mocks/zos.mjs')
  session.saveDexcomState({ code: '1234', keyHex: 'ab'.repeat(16), slot: 3, mac: 'aa:bb:cc:dd:ee:ff' })
  check('dexcom state written with its copy', files.has('dexcomState.json') && files.has('dexcomState.bak'))
  files.set('dexcomState.json', '{"code":"1234","keyHex":"abab')
  check('cut-short state file: read from the copy', session.getDexcomState().keyHex === 'ab'.repeat(16) && session.getDexcomState().slot === 3)
  files.set('dexcomState.json', '')
  check('empty state file: read from the copy', session.getDexcomState().keyHex === 'ab'.repeat(16))
  files.set('dexcomState.json', '{"code":"1234","keyHex":"' + 'cd'.repeat(16) + '"}')
  check('a good file wins over the copy', session.getDexcomState().keyHex === 'cd'.repeat(16))
  session.clearDexcomState()
  check('clear empties both', !session.getDexcomState().keyHex && files.get('dexcomState.bak').indexOf('"keyHex":""') >= 0)
}

// Only Connect asks to replace a dropped bond; a Sync must not bring up a popup.
{
  const dropped = { code: '1234', mac: 'AA:BB:CC:DD:EE:FF', bondStale: 'aa:bb:cc:dd:ee:ff' }
  session.saveDexcomState(dropped)
  session.clearDexcomPauses()
  check('Sync does not ask for a replacement', !session.getDexcomState().replaceMac && !session.getDexcomState().bondStale)
  session.saveDexcomState(dropped)
  session.clearDexcomPauses(true)
  check('Connect on a stale bond asks for it', session.getDexcomState().replaceMac === 'aa:bb:cc:dd:ee:ff' && session.getDexcomState().replaceAt > 0)
  session.saveDexcomState({ ...dropped, bondStale: '', bondLost: '1234:3', keyHex: 'ab'.repeat(16) })
  session.clearDexcomPauses(true)
  check('Connect on a lost bond asks for it', session.getDexcomState().replaceMac === 'aa:bb:cc:dd:ee:ff' && !session.getDexcomState().keyHex)
  session.saveDexcomState({ code: '1234', mac: 'AA:BB:CC:DD:EE:FF' })
  session.clearDexcomPauses(true)
  check('Connect without a dropped bond does not', !session.getDexcomState().replaceMac)
  session.clearDexcomState()
}

// The service sees the rebond pause (no relaunch only to stop again).
{
  const dex = { sensorType: 769, code: '1234', serial: '' }
  session.saveWatchBond({ mac: 'aa:bb:cc:dd:ee:ff', serial: '', code: '1234', keyHex: 'ef'.repeat(16), slot: 3, at: 1 })
  session.saveDexcomState({ code: '1234', keyHex: '', keyDropWhy: 'auth 0' })
  check('own pairing try left: no pause, the service may reopen the page', session.dexcomPauseOf(dex) === '')
  check('Primary after a refusal: no own try, rebond pause', session.dexcomPauseOf({ ...dex, mode: 'primary' }) === 'rebond')
  session.saveDexcomState({ code: '1234', keyHex: '', keyDropWhy: 'auth 0', autoPairMac: 'aa:bb:cc:dd:ee:ff' })
  check('own try used: rebond pause seen by the service', session.dexcomPauseOf(dex) === 'rebond')
  session.saveDexcomState({ code: '1234', keyHex: '' })
  check('a key lost without a reason is not a pause', session.dexcomPauseOf(dex) === '')
  session.saveDexcomState({ code: '1234', keyHex: 'ef'.repeat(16), keyDropWhy: 'auth 0' })
  check('key matches the bond: no pause', session.dexcomPauseOf(dex) === '')
  session.saveDexcomState({ code: '1234', keyHex: '', keyDropWhy: 'auth 0' })
  check('bond of another code: no pause', session.dexcomPauseOf({ ...dex, code: '5678' }) === '')
  session.clearWatchBond()
  session.clearDexcomState()
}

// 23 Dec: a new code retires every address of the old sensor. One that had
// accepted the old code is never probed; going back to its code frees it.
{
  const scan = (code) => session.applyScanJson(JSON.stringify({ schema: '1', sensorType: '769', code: code, serial: '', mode: 'coexistence' }))
  const A = 'aa:00:00:00:00:01'
  const B = 'bb:00:00:00:00:02'
  scan('1111')
  session.saveWatchBond({ mac: A, code: '1111', keyHex: '11'.repeat(16), at: 1 })
  session.saveDexcomState({ ...session.getDexcomState(), code: '1111', mac: B })
  scan('2222')
  const old = session.getRetiredMacs()
  check('new code: bond and stored address retired', old.includes(A) && old.includes(B))
  check('only the one that accepted the code is proven', session.getProvenOldMacs().join() === A)
  check('new code: state and bond record cleared', !session.getWatchBond() && !session.getDexcomState().mac)
  session.saveDexcomState({ ...session.getDexcomState(), code: '2222', mac: B, macOk: true })
  scan('1111')
  check('back to the old code: its sensor is free again', !session.getRetiredMacs().includes(A) && !session.getProvenOldMacs().includes(A))
  check('macOk proves an address too', session.getProvenOldMacs().join() === B)
  for (let i = 0; i < 8; i++) {
    session.saveDexcomState({ ...session.getDexcomState(), mac: 'cc:00:00:00:00:0' + i })
    scan('300' + i)
  }
  check('six old addresses kept', session.getRetiredMacs().length === 6)
  session.saveDexcomState({ ...session.getDexcomState(), pairTries: [{ mac: A, n: 2, miss: 0 }], pairAloneAt: 5 })
  session.clearDexcomPauses(true)
  check('Connect clears the pairing notes', !session.getDexcomState().pairTries.length && !session.getDexcomState().pairAloneAt)
}

// 23 Dec (Active 3 Premium): a refused setup was saved as an old bond.
{
  const M = '1c:c0:89:92:fb:bd'
  const refused = { ...session.getDexcomState(), refusedMac: M, refusedN: 3, refusedWhy: '', bondStale: M }
  session.clearWatchBond()
  session.markBondedMac('aa:aa:aa:aa:aa:01')
  session.markBondedMac(M)
  session.saveDexcomState(refused)
  check('wrong bond mark removed', session.repairRefusedBondMark() && !session.getBondedMacs().includes(M) && session.getBondedMacs().includes('aa:aa:aa:aa:aa:01'))
  check('its pause is gone', !session.getDexcomState().bondStale && !session.getDexcomState().refusedN)
  check('removed once', !session.repairRefusedBondMark())
  session.markBondedMac(M)
  session.saveDexcomState({ ...refused, refusedWhy: 'drop' })
  check('a mark from instant drops is kept', !session.repairRefusedBondMark() && session.getBondedMacs().includes(M))
  session.saveWatchBond({ mac: M, keyHex: '11'.repeat(16), at: 1 })
  session.saveDexcomState(refused)
  check('an address with a bond record is kept', !session.repairRefusedBondMark() && session.getBondedMacs().includes(M))
}

console.log(n + ' session checks passed')
