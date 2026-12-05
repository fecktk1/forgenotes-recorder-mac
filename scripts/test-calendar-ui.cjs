// Meeting reminders from the calendar, driven through the real main.js and recorder page.
//
//   electron scripts/test-calendar-ui.cjs
//
// The server is a stand-in (main's fetch answers forgenotes_upcoming_events with a made-up
// calendar), the sign-in is a stand-in session, and notifications are read here instead of
// shown. Checks that:
//   - signed in, the popover lists the next meeting with Record; declined, all-day and solo
//     events are left out;
//   - the reminder comes for that meeting alone, once, and answering it brings the window
//     forward and records it in the Online call setup with its title and Source;
//   - the popover's Record records it too;
//   - with "Start recording automatically" on, a meeting that has begun starts recording by
//     itself and a notification says so;
//   - signed out, the list goes and nothing more is asked for.
// A real notification (alert and banner style) is a check on a Mac, by a person.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'forgenotes-calendar-ui-test-'))
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: 'https://calendar-test.invalid', supabaseAnonKey: 'sb_publishable_calendar_test', forgenotesHost: '' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')
process.env.FORGENOTES_FAKE_MACOS_VERSION = process.env.FORGENOTES_FAKE_MACOS_VERSION || '15.5'
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
app.commandLine.appendSwitch('use-fake-ui-for-media-stream')
app.commandLine.appendSwitch('mute-audio')
if (app.dock) app.dock.hide()
app.on('browser-window-created', (_event, window) => {
  window.hide()
  window.webContents.setBackgroundThrottling(false)
})

function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const timeout = setTimeout(() => { console.error('Calendar test timed out'); finish(1) }, 120000)
process.on('exit', () => {
  if (!path.basename(userData).startsWith('forgenotes-calendar-ui-test-')) return
  try {
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // left for the system's temporary-file cleanup
  }
})

// ---- the stand-in server and notifications
const MIN = 60 * 1000
const USER = '00000000-0000-0000-0000-0000000000c1'
let calendarEvents = []
const asked = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (String(url).includes('/rest/v1/rpc/forgenotes_upcoming_events')) {
    asked.push({ url: String(url), auth: init && init.headers && init.headers.Authorization })
    return new Response(JSON.stringify(calendarEvents), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  return realFetch(url, init)
}
const notices = []
global.__forgenotesTestNotice = (options, onClick) => { notices.push({ ...options, click: onClick }) }

function event(id, title, startsInMs, overrides = {}) {
  const start = Date.now() + startsInMs
  return {
    id, event_ref: `google:${id}`, provider: 'google', title,
    starts_at: new Date(start).toISOString(), ends_at: new Date(start + 30 * MIN).toISOString(),
    all_day: false, response: 'accepted', is_organizer: false, other_attendees: 2,
    conference_host: 'us02web.zoom.us', recorded_session_id: null, attendees: [],
    ...overrides,
  }
}

require('../main.js')

app.whenReady().then(async () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let main = null
  for (let i = 0; i < 200 && !main; i++) { main = BrowserWindow.getAllWindows()[0] || null; if (!main) await sleep(50) }
  assert.ok(main, 'the recorder window opened')
  if (main.webContents.isLoading()) await new Promise((resolve) => main.webContents.once('did-finish-load', resolve))
  const shell = global.__forgenotesShell
  const calendar = global.__forgenotesCalendar
  assert.ok(shell && calendar, 'the shell and the reminders are reachable in an unpackaged run')

  const run = (window, code) => window.webContents.executeJavaScript(code, true)
  async function until(what, check, ms = 15000) {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      try { if (await check()) return } catch { /* not yet */ }
      await sleep(100)
    }
    throw new Error(`timed out waiting for: ${what}`)
  }
  const step = (name) => console.log(`  ok  ${name}`)
  const text = (window, id) => run(window, `document.getElementById(${JSON.stringify(id)}).textContent`)
  const shown = (window, id) => run(window, `!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`)
  async function stop() {
    await run(main, `document.getElementById('stop-btn').click(); true`)
    await until('the recording to stop', () => shell.state().recording === false, 30000)
  }

  await run(main, `localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_announce_recording', 'false'); localStorage.setItem('fn_seen_intro', '1'); true`)
  await until('the sign-in view', () => shown(main, 'login-view'))
  await sleep(300)
  assert.equal(asked.length, 0, 'signed out: nothing is asked for')

  // ---- signed in, with a meeting starting in under a minute
  calendarEvents = [
    event('m1', 'Calendar test meeting', 50 * 1000),
    event('d1', 'Declined meeting', 50 * 1000, { response: 'declined' }),
    event('s1', 'Focus time', 50 * 1000, { other_attendees: 0 }),
    event('a1', 'Holiday', -2 * 60 * MIN, { all_day: true, ends_at: new Date(Date.now() + 20 * 60 * MIN).toISOString() }),
  ]
  await run(main, `document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => run(main, `document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  await run(main, `setCaptureProfile('room_single_mic'); true`)
  await run(main, `auth = { user_id: '${USER}', access_token: 'calendar-test-token', refresh_token: 'r', expires_at: Date.now() + 3600000, email: 'calendar@test.invalid' }; shareCalendarSession(); true`)
  await until('the meetings to be asked for', () => asked.length >= 1)
  assert.equal(asked[0].auth, 'Bearer calendar-test-token', 'asked as the signed-in person')
  assert.equal(fs.existsSync(path.join(userData, 'calendar-reminders.json')), false, 'nothing written until a setting changes')
  step('signing in asks for the next meetings with the page\'s token')

  shell.togglePopover()
  await until('the popover', () => shell.windows().popover)
  const popover = shell.windows().popover
  if (popover.webContents.isLoading()) await new Promise((resolve) => popover.webContents.once('did-finish-load', resolve))
  await until('the popover to list the meeting', () => shown(popover, 'meetings-block'))
  assert.equal(await run(popover, `document.querySelectorAll('#meetings .meeting').length`), 1, 'declined, solo and all-day events are left out')
  assert.match(await text(popover, 'meetings'), /Calendar test meeting/)
  assert.match(await text(popover, 'meetings'), /Record/)
  step('the popover lists the next meeting with Record')

  // ---- the reminder
  await until('the reminder', () => notices.length >= 1)
  await sleep(1200)
  assert.equal(notices.length, 1, 'one reminder, for the meeting with other people')
  assert.equal(notices[0].title, 'Calendar test meeting is starting. Record?')
  assert.deepEqual(notices[0].actions, [{ type: 'button', text: 'Record' }])
  assert.doesNotMatch(`${notices[0].title} ${notices[0].body}`, /join|—/i)
  notices[0].click()
  await until('recording to start', () => shell.state().recording === true, 30000)
  assert.equal(main.isVisible(), true, 'answering the reminder brings the window forward')
  assert.equal(await run(main, `rec.meta.title`), 'Calendar test meeting')
  assert.equal(await run(main, `rec.meta.capture_profile`), 'remote_dual_track', 'the Online call setup')
  assert.equal(await run(main, `rec.meta.source_type`), 'zoom', 'Source from the meeting link')
  calendar.tick()
  await sleep(500)
  assert.equal(notices.length, 1, 'no reminder while recording')
  await stop()
  calendar.tick()
  await sleep(500)
  assert.equal(notices.length, 1, 'reminded once')
  main.hide()
  step('the reminder comes once, and Record starts the meeting in the Online call setup with its title')

  // ---- the popover's Record
  await run(main, `document.getElementById('title').value = ''; true`)
  shell.togglePopover()
  await until('the popover to list the meeting again', () => shown(popover, 'meetings-block'))
  await run(popover, `document.querySelector('#meetings .meeting button').click(); true`)
  await until('recording to start from the popover', () => shell.state().recording === true, 30000)
  assert.equal(await run(main, `rec.meta.title`), 'Calendar test meeting')
  await stop()
  step('the popover\'s Record records the meeting')

  // ---- recording by itself
  calendarEvents = [event('m2', 'Began a moment ago', -5 * 1000), event('d2', 'Declined and begun', -5 * 1000, { response: 'declined' })]
  assert.deepEqual(calendar.setSettings({ autoStart: true }), { remind: true, autoStart: true })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(userData, 'calendar-reminders.json'), 'utf8')), { version: 2, users: { [USER]: { remind: true, autoStart: true } } })
  assert.deepEqual(await run(main, `window.desktop.calendarSettings()`), { remind: true, autoStart: true }, 'Settings reads what main keeps')
  // "Start with my microphone muted" applies to a recording that starts by itself too.
  await run(main, `(() => { const box = document.getElementById('start-muted'); box.checked = true; box.dispatchEvent(new Event('change')); return true })()`)
  await calendar.refresh()
  await until('the recording to start by itself', () => shell.state().recording === true, 30000)
  assert.equal(await run(main, `rec.meta.title`), 'Began a moment ago')
  assert.equal(await run(main, `rec.mute.muted() && rec.micStream.getAudioTracks().every((t) => !t.enabled)`), true, 'it starts with the microphone muted')
  assert.deepEqual(await run(main, `rec.meta.micMutedSpans`), [{ start_ms: 0, end_ms: null }])
  await until('the started notification', () => notices.length >= 2, 30000)
  assert.equal(notices[1].title, 'Recording started')
  assert.match(notices[1].body, /Began a moment ago began, so ForgeNotes started recording on this Mac\./)
  await stop()
  calendar.tick()
  await sleep(500)
  assert.equal(shell.state().recording, false, 'not started again, and never for the declined meeting')
  assert.equal(notices.length, 2)
  await run(main, `(() => { const box = document.getElementById('start-muted'); box.checked = false; box.dispatchEvent(new Event('change')); return true })()`)
  step('recording by itself starts a meeting that began, and says so (muted when the setting says so); never a declined one')

  // ---- Settings in the window (drawn as main keeps them; the switch above went round it)
  assert.equal(await run(main, `document.getElementById('calendar-remind').checked && !document.getElementById('calendar-auto-start').checked`), true, 'on and off by default')
  await run(main, `document.getElementById('calendar-auto-start').checked = true; true`)
  await run(main, `document.getElementById('calendar-auto-start').click(); true`)
  await until('the setting to be saved', () => calendar.getSettings().autoStart === false)
  // The page disables both switches until main has answered the last save, and a click on a
  // disabled switch does nothing: wait for it, or this races the reply (it did on macOS CI).
  await until('the reminders switch to be usable', () => run(main, `!document.getElementById('calendar-remind').disabled`))
  await run(main, `document.getElementById('calendar-remind').click(); true`)
  await until('reminders off', () => calendar.getSettings().remind === false)
  assert.equal(await run(main, `document.getElementById('calendar-auto-start').disabled`), true, 'recording by itself needs the reminders')
  assert.deepEqual(calendar.upcoming(), [], 'reminders off: no list')
  // The page disables both switches until main has answered the last save, and a click on a
  // disabled switch does nothing: wait for it, or this races the reply (it did on macOS CI).
  await until('the reminders switch to be usable', () => run(main, `!document.getElementById('calendar-remind').disabled`))
  await run(main, `document.getElementById('calendar-remind').click(); true`)
  await until('reminders on', () => calendar.getSettings().remind === true)
  step('Settings turns both on and off')

  // ---- signed out
  await run(main, `auth = null; shareCalendarSession(); true`)
  await until('the list to go', async () => !(await shown(popover, 'meetings-block')) || !calendar.state().signedIn)
  assert.equal(calendar.state().signedIn, false)
  assert.deepEqual(calendar.upcoming(), [])
  const count = asked.length
  await calendar.refresh()
  assert.equal(asked.length, count, 'signed out: nothing is asked for')
  step('signed out: the list goes and nothing is asked for')

  console.log('Calendar test passed.')
  finish(0)
}).catch((error) => {
  console.error(error)
  finish(1)
})
