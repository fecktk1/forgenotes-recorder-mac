// Meeting reminders from the calendar, in the main process: asks ForgeNotes for the signed-in
// person's next meetings, and at the right moment reminds them or starts recording on this
// Mac (calendar-schedule.js decides which and when). No Electron here either: main.js hands
// in the few things it needs, so scripts/test-calendar-reminders.cjs can run it with fakes.
//
// Quiet by design. Calendar sync is part of Pro: without it, or without a connected
// calendar, the server answers with no events and this does nothing at all. A failed request
// is tried again later, waiting longer each time, and is logged once, not on every try.
'use strict'

const schedule = require('./calendar-schedule')

const MINUTE = 60 * 1000
const FETCH_EVERY_MS = 5 * MINUTE // the server syncs calendars every 10 minutes
const FETCH_SOON_MS = MINUTE // activation or waking asks again if the list is older than this
const BACKOFF_MS = [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE]
const TICK_MAX_MS = 30 * 1000 // looked at again at least this often, so a changed clock is caught
const TOKEN_MARGIN_MS = 60 * 1000 // an access token this close to expiring is renewed first
const WINDOW = '24 hours'

// deps:
//   request(url, init)        fetch
//   supabaseUrl(), apiKey()   from the config (the publishable key)
//   requestSession()          asks the recorder page for a fresh session; resolves when it answered
//   isRecording()             a recording is running
//   remind(event)             show the "is starting. Record?" notification
//   start(event)              start recording it by itself; resolves to true once it is recording
//   readSettings(), writeSettings(settings)
//   changed()                 the upcoming list changed (the popover redraws)
//   log(line)
//   now(), setTimer(fn, ms), clearTimer(timer)   for tests
function createCalendarReminders(deps) {
  const now = deps.now || Date.now
  const setTimer = deps.setTimer || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); return t })
  const clearTimer = deps.clearTimer || clearTimeout
  const log = deps.log || (() => {})

  let settings = schedule.normalizeSettings(null)
  let session = null // { userId, accessToken, expiresAt }
  let events = []
  let handled = {}
  let fetchedAt = 0
  let failures = 0
  let lastProblem = ''
  let fetching = null
  let fetchTimer = null
  let tickTimer = null
  let stopped = false
  let lastList = '[]'

  function safe(fn) { try { return fn ? fn() : null } catch { return null } }
  const active = () => !stopped && Boolean(session) && settings.remind

  // ---------------------------------------------------------------- the session
  // The recorder page holds the sign-in and renews it; this only borrows the access token.
  function setSession(next) {
    const valid = next && typeof next.userId === 'string' && typeof next.accessToken === 'string' && next.accessToken
    const was = session && session.userId
    session = valid ? { userId: next.userId, accessToken: next.accessToken, expiresAt: Number(next.expiresAt) || 0 } : null
    if (!session || session.userId !== was) {
      // Signed out, or someone else signed in: nothing of the last account (including
      // autoStart or remind preferences) is kept.
      settings = session ? schedule.normalizeSettings(safe(() => deps.readSettings && deps.readSettings(session.userId))) : schedule.normalizeSettings(null)
      events = []
      handled = {}
      fetchedAt = 0
      failures = 0
      lastProblem = ''
      publish()
    }
    if (active() && session.userId !== was) scheduleFetch(0)
    if (!active()) { cancel(); return }
    tick()
  }

  async function token() {
    if (session && session.expiresAt - now() > TOKEN_MARGIN_MS) return session.accessToken
    try { await deps.requestSession() } catch { /* answered below */ }
    return session ? session.accessToken : null
  }

  // ---------------------------------------------------------------- fetching
  function scheduleFetch(ms) {
    if (fetchTimer) clearTimer(fetchTimer)
    fetchTimer = null
    if (!active()) return
    fetchTimer = setTimer(() => { fetchTimer = null; void refresh() }, Math.max(0, ms))
  }

  function refresh() {
    if (fetching) return fetching
    fetching = load().finally(() => { fetching = null })
    return fetching
  }

  async function load() {
    // No address or key yet (the config is still being read): poke() asks once it is.
    if (!active() || !safe(deps.supabaseUrl) || !safe(deps.apiKey)) return
    const user = session.userId
    let problem = ''
    try {
      let answer = await ask(await token())
      // Refused: the token may have just expired. Ask the page for a new one, once.
      if (answer.status === 401 && session && session.userId === user) {
        try { await deps.requestSession() } catch { /* the retry says how it went */ }
        answer = session && session.userId === user ? await ask(session.accessToken) : { status: 0 }
      }
      if (!session || session.userId !== user) return // signed out meanwhile
      if (answer.status >= 200 && answer.status < 300) {
        events = schedule.normalizeEvents(answer.body)
        fetchedAt = now()
        failures = 0
        if (lastProblem) log('calendar: upcoming meetings load again')
        lastProblem = ''
        publish()
        scheduleFetch(FETCH_EVERY_MS)
        tick()
        return
      }
      problem = answer.status ? `HTTP ${answer.status}` : 'not signed in'
    } catch (e) {
      problem = `offline (${String((e && e.message) || e).slice(0, 60)})`
    }
    failures += 1
    if (problem !== lastProblem) log(`calendar: upcoming meetings could not be loaded: ${problem}; trying again later`)
    lastProblem = problem
    scheduleFetch(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1])
    tick() // what was loaded before still counts
  }

  async function ask(accessToken) {
    const base = String(safe(deps.supabaseUrl) || '').replace(/\/+$/, '')
    const key = String(safe(deps.apiKey) || '')
    if (!accessToken || !base || !key) return { status: 0 }
    const res = await deps.request(`${base}/rest/v1/rpc/forgenotes_upcoming_events`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_window: WINDOW }),
    })
    let body = null
    try { body = await res.json() } catch { body = null }
    return { status: res.status, body }
  }

  // ---------------------------------------------------------------- deciding
  function tick() {
    if (tickTimer) clearTimer(tickTimer)
    tickTimer = null
    if (!active()) return
    const at = now()
    const answer = schedule.decide({ events, now: at, settings, signedIn: Boolean(session), recording: Boolean(safe(deps.isRecording)), handled })
    if (answer.handle.length) handled = schedule.remember(handled, answer.handle, at)
    if (answer.action) act(answer.action)
    publish()
    const wait = answer.nextAt === null ? TICK_MAX_MS : Math.min(TICK_MAX_MS, Math.max(250, answer.nextAt - at))
    tickTimer = setTimer(tick, wait)
  }

  function act(action) {
    const event = action.event
    if (action.type === 'remind') {
      try { deps.remind(event) } catch (e) { log(`calendar: reminder not shown (${(e && e.message) || e})`) }
      return
    }
    // Checked again here: never for a declined meeting, never signed out.
    if (!session || !schedule.mayStartByItself(event)) return
    log('calendar: starting a recording for a meeting that began')
    Promise.resolve()
      .then(() => deps.start(event))
      .catch((e) => { log(`calendar: the recording did not start (${(e && e.message) || e})`) })
  }

  // ---------------------------------------------------------------- the outside
  function publish() {
    const list = active() ? schedule.upcoming(events, now()) : []
    const text = JSON.stringify(list)
    if (text === lastList) return
    lastList = text
    try { if (deps.changed) deps.changed() } catch { /* the popover catches up next time */ }
  }

  function cancel() {
    if (fetchTimer) clearTimer(fetchTimer)
    if (tickTimer) clearTimer(tickTimer)
    fetchTimer = null
    tickTimer = null
    publish()
  }

  // The app came forward, or the Mac woke: catch up, and ask again if the list is old.
  function poke() {
    if (!active()) return
    if (now() - fetchedAt > FETCH_SOON_MS || now() < fetchedAt) scheduleFetch(0)
    tick()
  }

  function setSettings(patch) {
    if (!session) return getSettings()
    const before = settings
    settings = schedule.normalizeSettings({ ...settings, ...(patch || {}) })
    try { deps.writeSettings(settings, session.userId) } catch (e) { log(`calendar: settings not saved (${(e && e.message) || e})`) }
    if (!settings.remind) { events = []; fetchedAt = 0; cancel(); return getSettings() }
    if (!before.remind && session) scheduleFetch(0)
    tick()
    return getSettings()
  }

  const getSettings = () => ({ ...settings })

  // A meeting from the popover's list, by its key, or null.
  function meeting(key) {
    return events.find((event) => event.key === key) || null
  }

  // The person started this meeting's recording themself: no reminder for it after.
  function markHandled(event) {
    if (event && event.key) handled = schedule.remember(handled, [event.key], now())
  }

  function stop() {
    stopped = true
    cancel()
  }

  return {
    setSession,
    setSettings,
    getSettings,
    poke,
    tick,
    refresh,
    meeting,
    markHandled,
    upcoming: () => (active() ? schedule.upcoming(events, now()) : []),
    stop,
    // For tests.
    state: () => ({ events: events.slice(), handled: { ...handled }, failures, fetchedAt, signedIn: Boolean(session) }),
  }
}

module.exports = { createCalendarReminders, FETCH_EVERY_MS, BACKOFF_MS, TICK_MAX_MS }
