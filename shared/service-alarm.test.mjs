/** The real app-service/sensor.js, session.js and alarms.js on in-memory files. */
import { register } from 'node:module'
import { mock } from 'node:test'

register('./dexcom/test-mocks/hooks.mjs', import.meta.url)
const MIN = 60000
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000_000_000 })

const zos = await import('./dexcom/test-mocks/zos.mjs')
const session = await import('./session.js')
const alarms = await import('./alarms.js')
let app = null
globalThis.AppService = (o) => (app = o)
await import('../app-service/sensor.js')

let n = 0
function check(name, cond) {
  if (!cond) throw new Error(name)
  n++
  console.log('ok', name)
}
const glucoseNotes = () => zos.notes.filter((x) => /^(Low|High) glucose/.test(x.content)).length
const sounds = () => zos.media.players.reduce((sum, p) => sum + p.plays.length, 0)
const reading = (mmol) => session.saveLastReading({ mmol, rawMmol: mmol, at: Date.now() })

session.setSessionWanted(true)
session.setAlarms({ low: { repeat: 5 } })
session.saveUiAliveAt()
reading(3.2)
alarms.postGlucoseAlarm('hypo', 3.2)
mock.timers.tick(2000)
check('the app alarmed with sound', glucoseNotes() === 1 && sounds() === 1)

app.onInit()
app.checkReading(false, 'time')
mock.timers.tick(30000)
app.checkReading(false, 'time')
check('service quiet after the app alarmed', glucoseNotes() === 1)

// The page saves a reading, then dies before its repeat (Libre: 1 min late).
mock.timers.tick(6 * MIN + 30000)
reading(3.1)
app.checkReading(false, 'time')
check('service reports the missed repeat', glucoseNotes() === 2 && session.loadSvcAlarm().zone === 'hypo')
app.checkReading(false, 'time')
check('only once', glucoseNotes() === 2)

const before = sounds()
alarms.postGlucoseAlarm('hypo', 3.1)
mock.timers.tick(2000)
check('its notice does not silence the app', glucoseNotes() === 3 && sounds() === before + 1)

// Back in range, then Disconnect.
alarms.postGlucoseAlarm('ok', 5)
check('in range ends the alarm', session.loadAlarmState().zone === 'ok')
mock.timers.tick(2 * MIN)
alarms.postGlucoseAlarm('hypo', 3.1)
session.setUserStopped(true)
check('Disconnect clears the alarm', session.loadAlarmState().zone === 'ok' && session.loadAlarmState().at === 0)

if (app.state.timer) clearInterval(app.state.timer)
mock.timers.reset()
console.log(n + ' service alarm checks passed')
