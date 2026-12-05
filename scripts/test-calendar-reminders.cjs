// Meeting reminders in the main process (calendar-reminders.js), with a fake clock, fake
// timers and a fake server: what is asked for, when, and what the person is shown.
//
//   node --test scripts/test-calendar-reminders.cjs
const test = require('node:test')
const assert = require('node:assert/strict')
const { createCalendarReminders, FETCH_EVERY_MS, BACKOFF_MS } = require('../calendar-reminders.js')

const MIN = 60 * 1000
const T0 = Date.parse('2026-12-01T15:00:00Z')
const USER = '00000000-0000-0000-0000-00000000000a'
const OTHER = '00000000-0000-0000-0000-00000000000b'

function meeting(overrides = {}) {
  return {
    id: 'e1', event_ref: 'google:abc', title: 'Weekly sync',
    starts_at: new Date(T0).toISOString(), ends_at: new Date(T0 + 30 * MIN).toISOString(),
    all_day: false, response: 'accepted', is_organizer: false, other_attendees: 2, recorded_session_id: null,
    ...overrides,
  }
}

// A world with a clock that only moves when told, and timers that fire as it passes them.
function world({ start = T0 - 10 * MIN, answers = [], settings = null } = {}) {
  let clock = start
  let timers = []
  let nextId = 1
  const calls = []
  const shown = []
  const started = []
  const logs = []
  let saved = settings
  let recording = false
  let sessionAnswer = null
  const queue = answers.slice()
  const app = createCalendarReminders({
    now: () => clock,
    setTimer: (fn, ms) => { const t = { id: nextId++, at: clock + ms, fn }; timers.push(t); return t },
    clearTimer: (t) => { timers = timers.filter((x) => x !== t) },
    supabaseUrl: () => 'https://api.example.test/',
    apiKey: () => 'sb_publishable_test',
    request: async (url, init) => {
      calls.push({ url, init, at: clock })
      const next = queue.length > 1 ? queue.shift() : queue[0]
      if (!next) return { status: 200, json: async () => [] }
      if (next instanceof Error) throw next
      return { status: next.status || 200, json: async () => next.body }
    },
    requestSession: async () => { if (sessionAnswer) app.setSession(sessionAnswer()) },
    isRecording: () => recording,
    remind: (event) => shown.push(event.title),
    start: async (event) => { started.push(event.title); return true },
    readSettings: () => saved,
    writeSettings: (s) => { saved = s },
    log: (line) => logs.push(line),
  })
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  async function advance(ms) {
    const until = clock + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const t = timers[0]
      if (!t || t.at > until) break
      timers.shift()
      clock = Math.max(clock, t.at)
      t.fn()
      await flush(); await flush(); await flush()
    }
    clock = until
    await flush(); await flush()
  }
  return {
    app, calls, shown, started, logs, advance, flush,
    setClock: (ms) => { clock = ms },
    setRecording: (on) => { recording = on },
    onSessionRequest: (fn) => { sessionAnswer = fn },
    saved: () => saved,
    session: (userId = USER, expiresAt = clock + 60 * MIN) => ({ userId, accessToken: `token-for-${userId}`, expiresAt }),
  }
}

test('signed out: nothing is asked for and nothing is shown', async () => {
  const w = world({ answers: [{ body: [meeting()] }] })
  await w.advance(30 * MIN)
  assert.equal(w.calls.length, 0)
  assert.deepEqual(w.shown, [])
})

test('signing in asks for the next meetings, and the reminder comes a minute before', async () => {
  const w = world({ answers: [{ body: [meeting()] }] })
  w.app.setSession(w.session())
  await w.advance(0)
  assert.equal(w.calls.length, 1)
  const call = w.calls[0]
  assert.equal(call.url, 'https://api.example.test/rest/v1/rpc/forgenotes_upcoming_events')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.headers.apikey, 'sb_publishable_test')
  assert.equal(call.init.headers.Authorization, `Bearer token-for-${USER}`)
  assert.deepEqual(JSON.parse(call.init.body), { p_window: '24 hours' })
  assert.equal(w.app.upcoming().length, 1)
  await w.advance(9 * MIN - 1000)
  assert.deepEqual(w.shown, [], 'not yet')
  await w.advance(1000)
  assert.deepEqual(w.shown, ['Weekly sync'])
  await w.advance(10 * MIN)
  assert.deepEqual(w.shown, ['Weekly sync'], 'once')
})

test('asks again every few minutes, and an edited meeting is picked up', async () => {
  const w = world({ start: T0 - 30 * MIN, answers: [{ body: [meeting()] }, { body: [meeting({ starts_at: new Date(T0 + 30 * MIN).toISOString(), ends_at: new Date(T0 + 60 * MIN).toISOString() })] }] })
  w.app.setSession(w.session())
  await w.advance(FETCH_EVERY_MS)
  assert.equal(w.calls.length, 2)
  await w.advance(60 * MIN)
  assert.deepEqual(w.shown, ['Weekly sync'], 'reminded at the new time only')
  assert.ok(w.calls.length >= 10)
})

test('no calendar (or no Pro): an empty answer, no reminder and no log lines', async () => {
  const w = world({ answers: [{ body: [] }] })
  w.app.setSession(w.session())
  await w.advance(60 * MIN)
  assert.deepEqual(w.shown, [])
  assert.deepEqual(w.logs, [])
  assert.equal(w.app.upcoming().length, 0)
})

test('errors wait longer each time and are logged once', async () => {
  const w = world({ answers: [new Error('getaddrinfo ENOTFOUND')] })
  w.app.setSession(w.session())
  await w.advance(0)
  assert.equal(w.calls.length, 1)
  let total = 0
  for (const wait of BACKOFF_MS.slice(0, 4)) {
    await w.advance(wait - 1000)
    assert.equal(w.calls.length, 1 + BACKOFF_MS.indexOf(wait), `not before ${wait / MIN} min`)
    await w.advance(1000)
    total += wait
  }
  assert.equal(w.calls.length, 5)
  assert.equal(w.logs.length, 1, w.logs.join('\n'))
  assert.equal(w.app.state().failures, 5)
  assert.ok(total > 0)
})

test('a refused token is renewed by the recorder page, once', async () => {
  const w = world({ answers: [{ status: 401, body: { message: 'JWT expired' } }, { body: [meeting()] }] })
  let asked = 0
  w.onSessionRequest(() => { asked += 1; return { userId: USER, accessToken: 'fresh', expiresAt: T0 + 60 * MIN } })
  w.app.setSession(w.session())
  await w.advance(0)
  assert.equal(asked, 1)
  assert.equal(w.calls.length, 2)
  assert.equal(w.calls[1].init.headers.Authorization, 'Bearer fresh')
  assert.equal(w.app.upcoming().length, 1)
})

test('a token about to expire is renewed before it is used', async () => {
  const w = world({ answers: [{ body: [] }] })
  w.onSessionRequest(() => ({ userId: USER, accessToken: 'fresh', expiresAt: T0 + 60 * MIN }))
  w.app.setSession({ userId: USER, accessToken: 'old', expiresAt: T0 - 10 * MIN + 30 * 1000 })
  await w.advance(0)
  assert.equal(w.calls[0].init.headers.Authorization, 'Bearer fresh')
})

test('recording by itself starts at the start time, never for a declined meeting', async () => {
  const w = world({ answers: [{ body: [meeting(), meeting({ id: 'd', event_ref: 'google:d', title: 'Declined', response: 'declined' })] }], settings: { remind: true, autoStart: true } })
  w.app.setSession(w.session())
  await w.advance(10 * MIN - 1000)
  assert.deepEqual(w.started, [])
  assert.deepEqual(w.shown, [], 'no reminder first')
  await w.advance(1000)
  assert.deepEqual(w.started, ['Weekly sync'])
  await w.advance(10 * MIN)
  assert.deepEqual(w.started, ['Weekly sync'])
  assert.deepEqual(w.shown, [])
})

test('signing out before the start: nothing starts', async () => {
  const w = world({ answers: [{ body: [meeting()] }], settings: { remind: true, autoStart: true } })
  w.app.setSession(w.session())
  await w.advance(5 * MIN)
  w.app.setSession(null)
  assert.equal(w.app.upcoming().length, 0, 'the list is cleared')
  await w.advance(10 * MIN)
  assert.deepEqual(w.started, [])
  assert.deepEqual(w.shown, [])
})

test('another account signing in forgets the last one', async () => {
  const w = world({ answers: [{ body: [meeting()] }] })
  w.app.setSession(w.session(USER))
  await w.advance(9 * MIN)
  assert.deepEqual(w.shown, ['Weekly sync'])
  w.app.setSession(w.session(OTHER))
  await w.advance(0)
  assert.equal(w.calls.at(-1).init.headers.Authorization, `Bearer token-for-${OTHER}`)
})

test('while recording, no reminder; after it stops, the reminder still comes in time', async () => {
  const w = world({ answers: [{ body: [meeting()] }] })
  w.app.setSession(w.session())
  w.setRecording(true)
  await w.advance(11 * MIN)
  assert.deepEqual(w.shown, [])
  w.setRecording(false)
  await w.advance(30 * 1000)
  assert.deepEqual(w.shown, ['Weekly sync'])
})

test('turning reminders off stops asking; on again asks at once', async () => {
  const w = world({ answers: [{ body: [meeting()] }] })
  w.app.setSession(w.session())
  await w.advance(0)
  assert.deepEqual(w.app.setSettings({ remind: false }), { remind: false, autoStart: false })
  assert.deepEqual(w.saved(), { remind: false, autoStart: false })
  const before = w.calls.length
  await w.advance(30 * MIN)
  assert.equal(w.calls.length, before)
  assert.deepEqual(w.shown, [])
  assert.deepEqual(w.app.upcoming(), [])
  w.app.setSettings({ remind: true })
  await w.advance(0)
  assert.equal(w.calls.length, before + 1)
})

test('before the config is read nothing is asked and nothing is logged; then it asks at once', async () => {
  let url = ''
  const calls = []
  const logs = []
  const app = createCalendarReminders({
    now: () => T0 - 10 * MIN,
    setTimer: (fn, ms) => ({ fn, ms }),
    clearTimer: () => {},
    supabaseUrl: () => url,
    apiKey: () => 'sb_publishable_test',
    request: async (u) => { calls.push(u); return { status: 200, json: async () => [] } },
    requestSession: async () => {},
    isRecording: () => false,
    remind: () => {},
    start: async () => true,
    readSettings: () => null,
    writeSettings: () => {},
    log: (line) => logs.push(line),
  })
  app.setSession({ userId: USER, accessToken: 't', expiresAt: T0 + 60 * MIN })
  await app.refresh()
  assert.deepEqual(calls, [])
  assert.deepEqual(logs, [])
  url = 'https://api.example.test'
  await app.refresh()
  assert.deepEqual(calls, ['https://api.example.test/rest/v1/rpc/forgenotes_upcoming_events'])
})

test('both modules are packaged with the app', () => {
  const pkg = require('../package.json')
  for (const file of ['calendar-schedule.js', 'calendar-reminders.js']) assert.ok(pkg.build.files.includes(file), file)
  assert.match(pkg.scripts.test, /test-calendar-schedule\.cjs/)
  assert.match(pkg.scripts.test, /test-calendar-reminders\.cjs/)
})

test('the clock set back after a reminder brings no second one', async () => {
  const w = world({ answers: [{ body: [meeting()] }] })
  w.app.setSession(w.session())
  await w.advance(9 * MIN)
  assert.deepEqual(w.shown, ['Weekly sync'])
  w.setClock(T0 - 10 * MIN)
  w.app.poke()
  await w.advance(15 * MIN)
  assert.deepEqual(w.shown, ['Weekly sync'])
})

test('calendar autoStart settings are isolated per user and never leak across accounts', async () => {
  const store = new Map()
  let clock = T0 - 10 * MIN
  const started = []
  const app = createCalendarReminders({
    now: () => clock,
    setTimer: () => ({}),
    clearTimer: () => {},
    supabaseUrl: () => 'https://api.example.test',
    apiKey: () => 'sb_publishable_test',
    request: async () => ({ status: 200, json: async () => [] }),
    requestSession: async () => {},
    isRecording: () => false,
    remind: () => {},
    start: async (event) => { started.push(event.title); return true },
    readSettings: (userId) => store.get(userId) || null,
    writeSettings: (settings, userId) => { if (userId) store.set(userId, settings) },
    log: () => {},
  })

  // Signed out: setSettings does not persist anything.
  assert.deepEqual(app.setSettings({ autoStart: true }), { remind: true, autoStart: false })
  assert.equal(store.size, 0)

  // User A turns autoStart on.
  app.setSession({ userId: USER, accessToken: 'tok-a', expiresAt: clock + 60 * MIN })
  assert.deepEqual(app.setSettings({ autoStart: true }), { remind: true, autoStart: true })
  assert.deepEqual(store.get(USER), { remind: true, autoStart: true })

  // User B signs in: MUST get default autoStart: false, never User A's autoStart: true.
  app.setSession({ userId: OTHER, accessToken: 'tok-b', expiresAt: clock + 60 * MIN })
  assert.deepEqual(app.getSettings(), { remind: true, autoStart: false })
  assert.equal(started.length, 0)

  // Switching back to User A restores User A's setting.
  app.setSession({ userId: USER, accessToken: 'tok-a2', expiresAt: clock + 60 * MIN })
  assert.deepEqual(app.getSettings(), { remind: true, autoStart: true })
})
