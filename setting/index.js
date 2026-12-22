import {
  looksLikeScan as sharedLooksLikeScan,
  sensorLabel,
  dexcomFormJson,
  dexcomFormOf,
  scanFingerprintFromText
} from '../shared/sensor-config'
import { APP_VERSION, APP_CODE } from '../shared/version'

AppSettingsPage({
  storedText(val) {
    if (val == null || val === '') return ''
    if (typeof val === 'string') return val.trim()
    if (typeof val === 'object') {
      try {
        return JSON.stringify(val)
      } catch (e) {
        return ''
      }
    }
    return String(val).trim()
  },

  looksLikeScan(val) {
    return sharedLooksLikeScan(val)
  },

  sensorTitle(val) {
    try {
      const data = typeof val === 'string' ? JSON.parse(this.storedText(val)) : val
      const label = sensorLabel(data)
      return label === 'Libre 2+' ? 'Libre 2+ sensor' : label
    } catch (e) {
      return 'Libre 2+ sensor'
    }
  },

  fieldOf(val, key) {
    try {
      const data = typeof val === 'string' ? JSON.parse(val) : val
      let raw = data && data[key]
      if (raw == null && key === 'unlockCode') raw = data && data.enableTime
      const n = Number(String(raw == null ? '' : raw).trim())
      return Number.isFinite(n) && n > 0 ? n : null
    } catch (e) {
      return null
    }
  },

  unlockCodeOf(val) {
    return this.fieldOf(val, 'unlockCode')
  },

  patchOf(val) {
    try {
      const data = typeof val === 'string' ? JSON.parse(val) : val
      const patch = String((data && data.patchInfo) || '')
        .replace(/[^0-9a-fA-F]/g, '')
        .toUpperCase()
      return patch || '?'
    } catch (e) {
      return '?'
    }
  },

  summarize(val) {
    try {
      const data = typeof val === 'string' ? JSON.parse(val) : val
      const type = Number(data && data.sensorType)
      if (type === 769 || type === 770) {
        const code = String((data && data.code) || '')
        return {
          serial: String((data && data.serial) || 'No serial'),
          patch: code,
          detail: 'Pairing code ' + (code || '?') + '. The watch pairs over Bluetooth; serial is optional.'
        }
      }
      const code = this.unlockCodeOf(val)
      const count = this.fieldOf(val, 'nextUnlockCount')
      return {
        serial: String((data && data.serial) || '?'),
        patch: this.patchOf(val).replace(/(.{4})(?=.)/g, '$1 '),
        detail:
          'Unlock code ' +
          (code == null ? '?' : code) +
          ' · next count ' +
          (count == null ? '?' : count)
      }
    } catch (e) {
      return null
    }
  },

  labelStyle() {
    return {
      display: 'block',
      fontSize: '12px',
      color: '#888',
      textTransform: 'uppercase',
      letterSpacing: '0.5px',
      marginBottom: '2px'
    }
  },

  titleStyle() {
    return {
      display: 'block',
      fontSize: '17px',
      fontWeight: 'bold',
      marginBottom: '4px'
    }
  },

  hintStyle() {
    return {
      display: 'block',
      fontSize: '13px',
      color: '#888',
      marginBottom: '12px',
      lineHeight: '18px'
    }
  },

  prettyJson(val) {
    if (val == null || val === '') return ''
    try {
      const data = typeof val === 'string' ? JSON.parse(val) : val
      return JSON.stringify(data, null, 2)
    } catch (e) {
      return String(val)
    }
  },

  savePaste(props, val) {
    const text = this.storedText(val != null ? val : this.draftJson)
    this.draftJson = text
    if (!text) {
      props.settingsStorage.removeItem('scanJson')
      props.settingsStorage.removeItem('scanJsonLatest')
      return
    }
    props.settingsStorage.setItem('scanJson', text)
    props.settingsStorage.setItem('scanJsonLatest', text)
  },

  openJsonEditor(storage) {
    storage.setItem('ui.jsonEditorOpen', '1')
  },

  closeJsonEditor(storage) {
    storage.removeItem('ui.jsonEditorOpen')
  },

  readBleTrace(storage) {
    const parts = Number(storage.getItem('bleTraceParts')) || 0
    if (parts > 0) {
      let s = ''
      for (let i = 0; i < parts; i++) {
        const chunk = storage.getItem('bleTrace.' + i)
        s += chunk == null ? '' : String(chunk)
      }
      return s
    }
    const legacy = storage.getItem('bleTrace')
    return legacy == null ? '' : String(legacy)
  },

  clearBleTrace(storage) {
    const parts = Number(storage.getItem('bleTraceParts')) || 0
    const extra = parts + 8
    for (let i = 0; i < extra; i++) {
      try {
        storage.removeItem('bleTrace.' + i)
      } catch (e) {}
    }
    try {
      storage.removeItem('bleTrace')
    } catch (e) {}
    try {
      storage.removeItem('bleTraceLen')
    } catch (e) {}
    try {
      storage.removeItem('bleTraceParts')
    } catch (e) {}
    try {
      storage.removeItem('bleTraceCopy')
    } catch (e) {}
    try {
      storage.removeItem('bleTraceCopyMsg')
    } catch (e) {}
  },

  copyViaTextarea(text) {
    try {
      if (typeof document === 'undefined') return false
      const el = document.createElement('textarea')
      el.value = text
      el.setAttribute('readonly', '')
      el.style.position = 'fixed'
      el.style.left = '-9999px'
      document.body.appendChild(el)
      el.focus()
      el.select()
      if (el.setSelectionRange) el.setSelectionRange(0, text.length)
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      return !!ok
    } catch (e) {
      return false
    }
  },

  copyLog(props) {
    const text = this.readBleTrace(props.settingsStorage)
    const fail = 'Copy failed'
    if (!text) {
      props.settingsStorage.setItem('bleTraceCopyMsg', 'No log yet')
      return
    }
    const okMsg = 'Copied · ' + text.length + 'b'
    const done = (ok) => {
      props.settingsStorage.setItem('bleTraceCopyMsg', ok ? okMsg : fail)
    }
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        navigator.clipboard.writeText
      ) {
        navigator.clipboard
          .writeText(text)
          .then(() => done(true))
          .catch(() => done(this.copyViaTextarea(text)))
        return
      }
    } catch (e) {}
    done(this.copyViaTextarea(text))
  },

  cardStyle() {
    return {
      background: '#fff',
      borderRadius: '14px',
      padding: '16px',
      marginBottom: '16px',
      boxShadow: '0 1px 3px rgba(0,0,0,0.08)'
    }
  },

  btnStyle(kind) {
    const base = {
      width: '100%',
      borderRadius: '10px',
      padding: '12px 0',
      fontSize: '15px',
      fontWeight: 'bold',
      marginBottom: '10px'
    }
    if (kind === 'primary') {
      return Object.assign({}, base, {
        background: '#1b6b7a',
        color: '#fff',
        border: 'none'
      })
    }
    if (kind === 'destructive') {
      return Object.assign({}, base, {
        background: '#fff',
        color: '#c0392b',
        border: '1px solid #f5c6cb'
      })
    }
    return Object.assign({}, base, {
      background: '#fff',
      color: '#333',
      border: '1px solid #d0d5da'
    })
  },

  /** Dexcom form values: the user's drafts first, then the stored scan. */
  dexcomValues(storage, stored) {
    const from = dexcomFormOf(stored) || {}
    const pick = (key, fallback) => {
      const v = storage.getItem('dex.' + key)
      return v == null ? fallback : String(v)
    }
    return {
      code: pick('code', from.code || ''),
      serial: pick('serial', from.serial || ''),
      mode: pick('mode', from.mode || 'coexist')
    }
  },

  /**
   * Save one form field; a valid code makes it the scan the watch gets.
   * Each field keeps its own status line: 'saved', 'pending' (kept, waits
   * for the code) or 'error:<text>'.
   */
  saveDexcom(props, stored, key, value) {
    const storage = props.settingsStorage
    const values = this.dexcomValues(storage, stored)
    values[key] = String(value == null ? '' : value).trim()
    storage.setItem('dex.' + key, values[key])
    const out = dexcomFormJson(values)
    if (out.error) {
      if (key === 'code') {
        storage.setItem(
          'dex.status.code',
          'error:' + (values.code ? 'Enter exactly 4 digits' : 'Type the 4-digit pairing code')
        )
      } else {
        storage.setItem('dex.status.' + key, 'pending')
      }
      return
    }
    storage.setItem('dex.status.' + key, 'saved')
    // Saved together: a field that waited for the code is saved now, and a
    // code error no longer applies.
    ;['code', 'serial'].forEach((k) => {
      if (k === key) return
      const st = String(storage.getItem('dex.status.' + k) || '')
      if (st === 'pending') storage.setItem('dex.status.' + k, 'saved')
      else if (st.indexOf('error:') === 0) storage.removeItem('dex.status.' + k)
    })
    // Saved: the stored scan holds the values now, so drop the drafts (a
    // later scan pasted from AmazCGM for Android then shows as it is).
    ;['code', 'serial', 'mode'].forEach((k) => {
      try {
        storage.removeItem('dex.' + k)
      } catch (e) {}
    })
    try {
      storage.removeItem('dex.msg')
    } catch (e) {}
    this.savePaste(props, out.json)
  },

  /**
   * The stored scan is the sensor the watch reported using: true, or the
   * apply time as text when known. False for a scan only typed or pasted here.
   */
  watchApplied(storage, stored) {
    const fp = stored ? scanFingerprintFromText(stored) : ''
    if (!fp || fp !== String(storage.getItem('watchScanFp') || '')) return false
    const at = Number(storage.getItem('watchScanAt')) || 0
    if (!at) return true
    try {
      const d = new Date(at)
      const pad = (n) => (n < 10 ? '0' : '') + n
      return d.getDate() + '.' + pad(d.getMonth() + 1) + '. ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    } catch (e) {
      return true
    }
  },

  sensorKind(storage, stored) {
    const kind = String(storage.getItem('ui.sensorKind') || '')
    if (kind === 'dexcom' || kind === 'libre') return kind
    if (dexcomFormOf(stored)) return 'dexcom'
    return stored ? 'libre' : 'dexcom'
  },

  choiceStyle(on, left) {
    return {
      flex: '1',
      marginRight: left ? '8px' : '0',
      borderRadius: '10px',
      padding: '10px 0',
      fontSize: '14px',
      fontWeight: 'bold',
      marginBottom: '10px',
      background: on ? '#1b6b7a' : '#fff',
      color: on ? '#fff' : '#333',
      border: on ? '1px solid #1b6b7a' : '1px solid #d0d5da'
    }
  },

  choiceRow(buttons) {
    return View(
      { style: { display: 'flex', flexDirection: 'row' } },
      buttons
    )
  },

  /** A small pill next to a field title: "Required" or "Optional". */
  pill(text, strong) {
    return Text(
      {
        style: {
          display: 'inline-block',
          fontSize: '11px',
          fontWeight: 'bold',
          padding: '2px 8px',
          marginLeft: '8px',
          borderRadius: '10px',
          background: strong ? '#e3f1f3' : '#eef0f2',
          color: strong ? '#1b6b7a' : '#888'
        }
      },
      [text]
    )
  },

  /** Step title: a number badge (or none), the title and a pill. */
  stepTitle(step, title, pillText, strong) {
    const kids = []
    if (step) {
      kids.push(
        Text(
          {
            style: {
              display: 'inline-block',
              width: '22px',
              height: '22px',
              lineHeight: '22px',
              borderRadius: '11px',
              background: '#1b6b7a',
              color: '#fff',
              fontSize: '13px',
              fontWeight: 'bold',
              textAlign: 'center',
              marginRight: '8px'
            }
          },
          [String(step)]
        )
      )
    }
    kids.push(Text({ style: { fontSize: '16px', fontWeight: 'bold', color: '#222' } }, [title]))
    if (pillText) kids.push(this.pill(pillText, strong))
    return View(
      { style: { display: 'flex', flexDirection: 'row', alignItems: 'center', marginTop: '14px', marginBottom: '4px' } },
      kids
    )
  },

  /**
   * A text field that looks like one. Zepp draws a TextInput as its label
   * only, with no box, so the label carries the value (or a "Tap to enter"
   * prompt) inside a bordered box with an "Edit ›" cue. The dialog still
   * opens with the value filled in.
   */
  fieldBox(f) {
    const has = !!f.value
    const status = String(f.status || '')
    const error = status.indexOf('error:') === 0 ? status.slice(6) : ''
    const kids = [this.stepTitle(f.step, f.title, f.required ? 'Required' : 'Optional', f.required)]
    if (f.help) kids.push(Text({ style: Object.assign(this.hintStyle(), { marginBottom: '8px' }) }, [f.help]))
    kids.push(
      View(
        {
          style: {
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'center',
            background: '#fff',
            border: '1px solid ' + (error ? '#c0392b' : has ? '#1b6b7a' : '#c9d1d6'),
            borderRadius: '10px',
            padding: '12px 14px',
            minHeight: '48px',
            boxSizing: 'border-box'
          }
        },
        [
          View({ style: { flex: '1' } }, [
            TextInput({
              label: has ? f.value : f.prompt,
              placeholder: f.placeholder || '',
              value: f.value,
              maxLength: f.maxLength,
              labelStyle: has
                ? {
                    fontSize: '20px',
                    fontWeight: 'bold',
                    fontFamily: f.mono ? 'monospace' : 'inherit',
                    letterSpacing: f.mono ? '4px' : 'normal',
                    color: '#222'
                  }
                : { fontSize: '15px', fontWeight: 'normal', color: '#1b6b7a' },
              subStyle: { display: 'none' },
              onChange: f.onChange
            })
          ]),
          Text({ style: { fontSize: '13px', color: '#888', marginLeft: '8px', whiteSpace: 'nowrap' } }, [
            has ? 'Edit ›' : 'Enter ›'
          ])
        ]
      )
    )
    let line = ''
    let color = '#888'
    if (error) {
      line = error
      color = '#c0392b'
    } else if (status === 'saved') {
      line = '✓ Saved'
      color = '#1b6b7a'
    } else if (status === 'pending') {
      line = 'Kept · saved once the pairing code is entered'
    }
    if (line) {
      kids.push(
        Text({ style: { display: 'block', fontSize: '13px', color: color, fontWeight: 'bold', marginTop: '6px' } }, [line])
      )
    }
    return View({ style: { marginBottom: '4px' } }, kids)
  },

  dexcomForm(props, stored) {
    const storage = props.settingsStorage
    const v = this.dexcomValues(storage, stored)
    const primary = v.mode === 'primary'
    const saved = dexcomFormOf(stored)
    const savedOk = saved && /^[0-9]{4}$/.test(saved.code)
    const status = (k) => String(storage.getItem('dex.status.' + k) || '')
    return [
      Text({ style: this.hintStyle() }, ['Set up a Dexcom ONE+ without another phone app. 3 steps.']),
      this.fieldBox({
        step: 1,
        title: 'Pairing code',
        required: true,
        help: '4 digits, printed on the sensor applicator.',
        value: v.code,
        prompt: 'Tap to enter the 4-digit code',
        placeholder: '1234',
        maxLength: 4,
        mono: true,
        status: status('code'),
        onChange: (val) => this.saveDexcom(props, stored, 'code', val)
      }),
      this.fieldBox({
        title: 'Serial',
        required: false,
        help: 'SN on the sensor box. Helps the watch pick the right sensor.',
        value: v.serial,
        prompt: 'Tap to add (optional)',
        placeholder: 'SN from the box',
        maxLength: 32,
        status: status('serial'),
        onChange: (val) => this.saveDexcom(props, stored, 'serial', val)
      }),
      this.stepTitle(2, 'Mode', '', false),
      Text({ style: Object.assign(this.hintStyle(), { marginBottom: '8px' }) }, [
        'Do you keep using the Dexcom app on this phone?'
      ]),
      this.choiceRow([
        Button({
          label: 'Coexistence',
          style: this.choiceStyle(!primary, true),
          onClick: () => this.saveDexcom(props, stored, 'mode', 'coexist')
        }),
        Button({
          label: 'Primary',
          style: this.choiceStyle(primary),
          onClick: () => this.saveDexcom(props, stored, 'mode', 'primary')
        })
      ]),
      Text({ style: this.hintStyle() }, [
        primary
          ? 'Primary: the watch takes the Dexcom app\'s place. Do not use the Dexcom app with this sensor.'
          : 'Coexistence: the Dexcom app keeps running on the phone next to the watch.'
      ]),
      this.stepTitle(3, 'On the watch', '', false),
      View(
        {
          style: {
            background: '#f6f8fa',
            border: '1px solid #e1e4e8',
            borderRadius: '10px',
            padding: '12px 14px',
            marginTop: '4px',
            marginBottom: '8px'
          }
        },
        [
          Text({ style: { display: 'block', fontSize: '14px', color: '#333', lineHeight: '20px' } }, [
            'Open AmazCGM on the watch → Settings → Sync from phone. Keep the Zepp app open for the first pairing (about 5 minutes).'
          ]),
          savedOk
            ? Text(
                { style: { display: 'block', fontSize: '14px', fontWeight: 'bold', color: '#1b6b7a', marginTop: '8px' } },
                [
                  '✓ Saved: code ' +
                    saved.code +
                    ' · ' +
                    (saved.mode === 'primary' ? 'Primary' : 'Coexistence') +
                    (this.watchApplied(storage, stored) ? ' · on the watch' : '')
                ]
              )
            : Text({ style: { display: 'block', fontSize: '13px', color: '#888', marginTop: '8px' } }, [
                'Enter the pairing code first.'
              ])
        ]
      )
    ]
  },

  /**
   * Zepp swallows errors in a settings page, so a failing render would leave
   * the old screen up with no clue. Show the error on the page instead, with
   * the paste box and the log still usable.
   */
  build(props) {
    try {
      return this.buildPage(props)
    } catch (e) {
      return this.buildFallback(props, e)
    }
  },

  buildFallback(props, e) {
    const storage = props.settingsStorage
    const stack = String((e && e.stack) || '').split('\n')[1] || ''
    const kids = [
      Text({ style: { display: 'block', fontSize: '15px', fontWeight: 'bold', color: '#c0392b', marginBottom: '8px' } }, [
        'AmazCGM ' + APP_VERSION + ' (' + APP_CODE + ') settings error: ' + String((e && e.message) || e)
      ]),
      Text({ style: { display: 'block', fontSize: '12px', color: '#888', marginBottom: '12px' } }, [stack.trim()])
    ]
    try {
      kids.push(
        TextInput({
          label: 'Paste JSON',
          value: this.storedText(storage.getItem('scanJson')),
          maxLength: 8000,
          onChange: (val) => this.savePaste(props, val)
        }),
        Button({ label: 'Copy log', onClick: () => this.copyLog(props) })
      )
    } catch (e2) {}
    return View({ style: { padding: '16px' } }, kids)
  },

  buildPage(props) {
    const storage = props.settingsStorage
    const rawStored = storage.getItem('scanJson')
    const stored = this.storedText(rawStored)
    if (stored && rawStored && typeof rawStored === 'object') {
      this.savePaste(props, stored)
    }
    const editorOpen = String(storage.getItem('ui.jsonEditorOpen') || '') === '1'
    const bleTrace = this.readBleTrace(storage)
    const copyMsg = String(storage.getItem('bleTraceCopyMsg') || '')
    const traceLines = bleTrace ? bleTrace.split('\n').length : 0
    const logReady = bleTrace
      ? 'Ready to copy · ' + traceLines + ' lines'
      : 'No log yet'
    const validScan = this.looksLikeScan(stored)
    const summary = validScan ? this.summarize(stored) : null
    const jsonOpen = String(storage.getItem('ui.jsonPreviewOpen') || '') === '1'
    const jsonPreview = stored && jsonOpen ? this.prettyJson(stored) : ''
    const kind = this.sensorKind(storage, stored)
    const sensorChildren = [
      Text({ style: this.titleStyle() }, ['Sensor · ' + APP_VERSION + ' (' + APP_CODE + ')']),
      this.choiceRow([
        Button({
          label: 'Dexcom ONE+',
          style: this.choiceStyle(kind === 'dexcom', true),
          onClick: () => storage.setItem('ui.sensorKind', 'dexcom')
        }),
        Button({
          label: 'Libre 2+',
          style: this.choiceStyle(kind === 'libre'),
          onClick: () => storage.setItem('ui.sensorKind', 'libre')
        })
      ])
    ]
    // Each tab shows only its own sensor's details.
    const storedIsDexcom = !!dexcomFormOf(stored)
    const showSummary = summary && kind === 'libre' && !storedIsDexcom
    const applied = this.watchApplied(storage, stored)
    if (showSummary) {
      sensorChildren.push(
        Text({ style: this.hintStyle() }, [
          applied
            ? 'On the watch: ' + this.sensorTitle(stored) + (applied === true ? '' : ' · applied ' + applied)
            : 'Saved for the watch: ' + this.sensorTitle(stored)
        ])
      )
    }

    if (showSummary) {
      sensorChildren.push(
        Text({ style: this.labelStyle() }, ['Serial']),
        Text(
          {
            style: {
              display: 'block',
              fontSize: '22px',
              fontWeight: 'bold',
              color: '#1b6b7a',
              marginBottom: '10px'
            }
          },
          [summary.serial]
        ),
        Text({ style: this.labelStyle() }, [this.sensorTitle(stored).indexOf('Dexcom') === 0 ? 'Pairing code' : 'Patch info']),
        Text(
          {
            style: {
              display: 'block',
              fontSize: '17px',
              fontFamily: 'monospace',
              marginBottom: '8px'
            }
          },
          [summary.patch]
        ),
        Text({ style: this.hintStyle() }, [summary.detail])
      )
    } else if (kind === 'libre') {
      sensorChildren.push(
        Text({ style: this.hintStyle() }, [
          storedIsDexcom
            ? 'The watch uses a Dexcom ONE+ sensor (see the Dexcom ONE+ tab). To switch, scan a Libre 2+ with AmazCGM for Android and tap Sync on the watch.'
            : stored
            ? 'Stored text is not a AmazCGM for Android scan'
            : 'No sensor yet. Scan it with AmazCGM for Android and tap Sync on the watch, then Load from watch below. Or tap Share JSON in AmazCGM for Android and paste it here.'
        ])
      )
    }
    if (kind === 'libre' && !applied) {
      const askedAt = Number(storage.getItem('ui.askWatchAt')) || 0
      sensorChildren.push(
        Button({
          label: 'Load from watch',
          style: this.btnStyle('primary'),
          onClick: () => storage.setItem('ui.askWatchAt', String(Date.now()))
        }),
        Text({ style: this.hintStyle() }, [
          askedAt
            ? 'Asked the watch. If nothing shows in a few seconds, open AmazCGM on the watch and tap again.'
            : 'Open AmazCGM on the watch, then tap. The sensor shows here in a few seconds.'
        ])
      )
    }

    if (kind === 'dexcom') {
      if (summary && !storedIsDexcom) {
        sensorChildren.push(
          Text({ style: this.hintStyle() }, [
            'The watch uses a Libre 2+ sensor now. Saving a pairing code below switches it to Dexcom ONE+.'
          ])
        )
      }
      sensorChildren.push.apply(sensorChildren, this.dexcomForm(props, stored))
    }

    if (jsonPreview) {
      sensorChildren.push(
        View(
          {
            style: {
              height: '180px',
              overflowY: 'auto',
              WebkitOverflowScrolling: 'touch',
              background: '#f6f8fa',
              border: '1px solid #e1e4e8',
              borderRadius: '10px',
              padding: '12px',
              marginBottom: '12px'
            }
          },
          [
            Text(
              {
                style: {
                  display: 'block',
                  fontSize: '12px',
                  fontFamily: 'monospace',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-all',
                  lineHeight: '18px',
                  color: '#24292e'
                }
              },
              [jsonPreview]
            )
          ]
        )
      )
    }

    if (kind === 'libre' && editorOpen) {
      sensorChildren.push(
        TextInput({
          label: 'Paste JSON',
          placeholder:
            '{ "serial": "...", "uid": "...", "patchInfo": "...", "bleAddress": "...", "unlockCode": "42" }',
          value: stored,
          maxLength: 8000,
          onChange: (val) => {
            this.savePaste(props, val)
            this.closeJsonEditor(storage)
          }
        }),
        Button({
          label: 'Cancel',
          style: this.btnStyle('secondary'),
          onClick: () => this.closeJsonEditor(storage)
        })
      )
    } else if (kind === 'libre') {
      sensorChildren.push(
        Button({
          label: 'Paste JSON',
          style: this.btnStyle('primary'),
          onClick: () => this.openJsonEditor(storage)
        })
      )
      if (stored) {
        sensorChildren.push(
          Button({
            label: jsonOpen ? 'Hide JSON' : 'Show JSON',
            style: this.btnStyle('secondary'),
            onClick: () => {
              if (jsonOpen) storage.removeItem('ui.jsonPreviewOpen')
              else storage.setItem('ui.jsonPreviewOpen', '1')
            }
          })
        )
      }
    }

    return View(
      {
        style: {
          background: '#f2f3f5',
          padding: '16px'
        }
      },
      [
        View(
          {
            style: this.cardStyle()
          },
          sensorChildren
        ),
        View(
          {
            style: this.cardStyle()
          },
          [
            Text(
              {
                style: {
                  display: 'block',
                  fontSize: '17px',
                  fontWeight: 'bold',
                  marginBottom: '4px'
                }
              },
              ['BLE log']
            ),
            Text(
              {
                style: {
                  display: 'block',
                  fontSize: '13px',
                  color: '#888',
                  marginBottom: '12px',
                  lineHeight: '18px'
                }
              },
              ['Watch Settings → Send log, then copy it here.']
            ),
            Text(
              {
                style: {
                  display: 'block',
                  fontSize: '15px',
                  fontWeight: 'bold',
                  color: bleTrace ? '#1b6b7a' : '#888',
                  marginBottom: '12px',
                  lineHeight: '20px'
                }
              },
              [logReady]
            ),
            Button({
              label: 'Copy log',
              style: this.btnStyle('primary'),
              onClick: () => this.copyLog(props)
            }),
            Text(
              {
                style: {
                  display: 'block',
                  fontSize: '13px',
                  color: copyMsg.indexOf('Copied') === 0 ? '#1b6b7a' : '#888',
                  marginBottom: '10px',
                  minHeight: '18px'
                }
              },
              [copyMsg]
            ),
            Button({
              label: 'Clear BLE log',
              style: this.btnStyle('destructive'),
              onClick: () => {
                this.clearBleTrace(storage)
              }
            })
          ]
        ),
        Text(
          { style: { display: 'block', fontSize: '12px', color: '#999', textAlign: 'center', marginBottom: '8px' } },
          ['AmazCGM ' + APP_VERSION + ' (' + APP_CODE + ')']
        )
      ]
    )
  }
})
