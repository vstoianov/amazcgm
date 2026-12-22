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

console.log(n + ' session checks passed')
