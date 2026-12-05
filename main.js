// ForgeNotes Recorder (macOS) — Electron main process.
//
// Call audio (the other side of a call) is captured in one of two ways, never both:
//
//   * macOS 14.2 and later: natively. The renderer asks for getDisplayMedia({ audio }) and
//     the handler below answers with Electron's system-audio loopback, which Chromium
//     implements with a Core Audio tap. Audio only: no video source is ever granted, so the
//     Screen Recording permission is not involved. macOS asks the user once
//     (NSAudioCaptureUsageDescription, "System Audio Recording Only").
//   * macOS 12.0 to 14.1, or by choice: the BlackHole 2ch virtual device, which shows up as
//     a normal audio INPUT and is opened with getUserMedia in the renderer. The handler
//     refuses every request on those versions.
//
// Which one applies is decided in renderer/system-audio.js (shared with the renderer and
// the tests). Main stays the trusted shell: window, encrypted token storage, the
// local-recording (offline) queue, and the gate on system audio. It also tells the
// renderer when the Mac goes to sleep and wakes (the recording's clock leaves the sleep
// out), and raises the "Still there?" question outside the window.
const { app, BrowserWindow, dialog, ipcMain, nativeTheme, shell: desktop, safeStorage, session, powerMonitor, Notification, desktopCapturer, systemPreferences } = require('electron')
const { autoUpdater } = require('electron-updater')
const crypto = require('node:crypto')
const path = require('node:path')
const fs = require('node:fs/promises')
const systemAudio = require('./renderer/system-audio.js')
const { createTokenStore } = require('./token-store')
const {
  isAppPage,
  configCandidates,
  isPermissionAllowed,
  normalizeUserId,
  recordingScopeDir,
  readScopedCalendarSettings,
  writeScopedCalendarSettings,
} = require('./main-security')
const { createShell, windowChrome, glassQuery, HAS_GLASS } = require('./shell')
const { createSsoManager, isSsoCallbackUrl } = require('./sso-auth')

const USER_DATA = () => app.getPath('userData')
const AUTH_FILE = () => path.join(USER_DATA(), 'auth.bin')
const REC_DIR = () => path.join(USER_DATA(), 'recordings')
const APP_PAGE = path.join(__dirname, 'renderer', 'index.html')

let mainWindow = null

// ---------- shell hardening ----------
// The only page the main window shows is renderer/index.html. Navigation or new windows
// away from it are refused, webviews are disallowed, and IPC is answered only for that
// page's top frame.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event, url) => {
    if (mainWindow && !mainWindow.isDestroyed() && contents === mainWindow.webContents && isAppPage(url, APP_PAGE)) return
    event.preventDefault()
    console.warn(`[forgenotes] blocked navigation to ${url}`)
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    // External links go through open:external (http/https only); the app never opens popups.
    console.warn(`[forgenotes] blocked new window for ${url}`)
    return { action: 'deny' }
  })
})

function handle(channel, listener) {
  ipcMain.handle(channel, (event, ...args) => {
    const frame = event.senderFrame
    if (!isRecorderFrame(frame)) {
      console.warn(`[forgenotes] refused IPC ${channel} from ${frame ? frame.url : 'a destroyed frame'}`)
      throw new Error('ipc_sender_rejected')
    }
    return listener(event, ...args)
  })
}

function installPermissionHandlers() {
  const isTrusted = (webContents, details) => {
    if (!webContents || !mainWindow || mainWindow.isDestroyed() || webContents !== mainWindow.webContents) return false
    if (!isAppPage(webContents.getURL(), APP_PAGE)) return false
    if (details && details.requestingUrl && !isAppPage(details.requestingUrl, APP_PAGE)) return false
    return true
  }
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const allowed = isPermissionAllowed({
      permission,
      mediaTypes: details && details.mediaTypes,
      isTrustedOrigin: isTrusted(webContents, details),
    })
    if (!allowed) console.warn(`[forgenotes] denied permission request: ${permission}`)
    callback(allowed)
  })
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _requestingOrigin, details) => isPermissionAllowed({
    permission,
    mediaType: details && details.mediaType,
    isTrustedOrigin: isTrusted(webContents, details),
  }))
}

// ---------- system audio (call audio) ----------
// Development only: FORGENOTES_FAKE_MACOS_VERSION=13.6 npm start shows what an older Mac
// shows (the BlackHole path) on a newer one. Ignored in a packaged app.
const SYSTEM_VERSION = (!app.isPackaged && process.env.FORGENOTES_FAKE_MACOS_VERSION) || process.getSystemVersion()
const NATIVE_SYSTEM_AUDIO = systemAudio.nativeSupported({ platform: process.platform, systemVersion: SYSTEM_VERSION })

// Chromium blocks its audio service on the macOS permission window the first time a tap is
// opened. If nobody answers for a minute the call times out and, by Chromium's own account
// (media/audio/mac/catap_audio_input_stream.mm), every later Core Audio call in that process
// fails until it is restarted. This feature makes Chromium restart the audio service itself
// in that case; the renderer then reopens its streams. Must be set before the app is ready.
if (NATIVE_SYSTEM_AUDIO) app.commandLine.appendSwitch('enable-features', 'MacCatapRestartAudioProcessOnTimeout')

function isRecorderFrame(frame) {
  if (!frame || frame.parent || !mainWindow || mainWindow.isDestroyed()) return false
  const own = mainWindow.webContents.mainFrame
  return frame.processId === own.processId && frame.routingId === own.routingId && isAppPage(frame.url, APP_PAGE)
}

function installSystemAudioHandler() {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    let trustedFrame = false
    try {
      trustedFrame = isRecorderFrame(request.frame)
    } catch {
      // the frame went away while the request was in flight
    }
    // Record video (renderer/screen-video.js) asks separately, for video only: the call audio
    // request above it is never mixed with a screen source, so it stays exactly as it was.
    if (request && request.videoRequested && !request.audioRequested) {
      answerScreenVideo(trustedFrame, callback)
      return
    }
    const answer = systemAudio.displayMediaResponse(request, { nativeSupported: NATIVE_SYSTEM_AUDIO, trustedFrame })
    appendLog(`system-audio: capture request ${answer ? 'answered with native loopback' : 'refused'} (macOS ${SYSTEM_VERSION})`)
    if (answer) callback(answer)
    else callback() // getDisplayMedia() rejects in the renderer
  })
}

// ---------- screen video (Record video) ----------
// The windows and screens the person can pick for one recording, with small pictures, leaving
// out this app's own windows; and the pick itself, held for the next video request only. Only
// the pick is ever granted: with no pick, or a pick that is gone, the request is refused and
// the recording carries on with its audio. Listing other apps' windows needs macOS Screen
// Recording permission (System Settings > Privacy & Security > Screen & System Audio
// Recording); macOS applies a change to it only after the app reopens.
let chosenSource = null // { id, at }
let lastScreenGrant = null // { chosen, honoured }: what the last video request was answered with
const CHOSEN_SOURCE_TTL_MS = 60 * 1000

function takeChosenSource() {
  const pick = chosenSource
  chosenSource = null
  return pick && Date.now() - pick.at < CHOSEN_SOURCE_TTL_MS ? pick.id : null
}

// Development only: FORGENOTES_FAKE_SCREEN_ACCESS=denied shows what a Mac without the
// permission shows. Ignored in a packaged app.
function screenAccess() {
  if (!app.isPackaged && process.env.FORGENOTES_FAKE_SCREEN_ACCESS) return process.env.FORGENOTES_FAKE_SCREEN_ACCESS
  try {
    return systemPreferences.getMediaAccessStatus('screen')
  } catch {
    return 'unknown'
  }
}

function ownMediaSourceIds() {
  return new Set(BrowserWindow.getAllWindows().map((w) => { try { return w.getMediaSourceId() } catch { return null } }).filter(Boolean))
}

// This app's own windows: its BrowserWindows by id, and by name the windows macOS lists for it
// that are not BrowserWindows (the menu bar item is one, named after the app).
function isOwnSource(source, ids = ownMediaSourceIds()) {
  if (ids.has(source.id)) return true
  if (!String(source.id).startsWith('window:')) return false
  const names = new Set(['ForgeNotes Recorder', app.getName(), ...BrowserWindow.getAllWindows().map((w) => w.getTitle())].map((n) => String(n || '').trim()).filter(Boolean))
  return names.has(String(source.name || '').trim())
}

function answerScreenVideo(trustedFrame, callback) {
  const chosen = takeChosenSource()
  lastScreenGrant = { chosen: Boolean(chosen), honoured: false }
  if (!trustedFrame || !chosen || screenAccess() !== 'granted') {
    appendLog(`screen-video: capture request refused (${!trustedFrame ? 'not the recorder' : !chosen ? 'nothing picked' : 'no Screen Recording permission'})`)
    callback()
    return
  }
  desktopCapturer
    .getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false })
    .then((sources) => {
      const picked = sources.find((s) => s.id === chosen && !isOwnSource(s))
      lastScreenGrant = { chosen: true, honoured: Boolean(picked) }
      appendLog(`screen-video: capture request ${picked ? 'answered with the chosen source' : 'refused: the chosen source is gone'}`)
      if (picked) callback({ video: picked })
      else callback()
    })
    .catch((err) => {
      appendLog(`screen-video: desktopCapturer.getSources failed: ${err && err.message}`)
      callback()
    })
}

async function loadConfig() {
  // Packaged builds trust only the signed config.json shipped inside the bundle so a local
  // writer cannot redirect auth or uploads via userData/config.json. Unpackaged dev/test runs
  // still allow userData/config.json ahead of the repo config.json.
  // If a config file EXISTS but is malformed, surface that loudly instead of falling back.
  for (const file of configCandidates({ isPackaged: app.isPackaged, userDataDir: USER_DATA(), appDir: __dirname })) {
    let raw
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch {
      continue // no config at this location
    }
    try {
      return { ...JSON.parse(raw), _source: file }
    } catch (e) {
      return {
        supabaseUrl: '',
        supabaseAnonKey: '',
        forgenotesHost: '',
        _source: file,
        _parseError: `${path.basename(file)} is not valid JSON (${e.message})`,
      }
    }
  }
  // No user config anywhere → committed example (URL/host defaults, empty key = "Setup needed").
  try {
    const example = JSON.parse(await fs.readFile(path.join(__dirname, 'config.example.json'), 'utf8'))
    return { ...example, _source: 'config.example.json' }
  } catch {
    return { supabaseUrl: '', supabaseAnonKey: '', forgenotesHost: '', _source: null }
  }
}

// The window's default and smallest size, and the size it opens at (window-size.js). Nothing
// in the page wraps at any size it allows (scripts/test-layout.cjs).
const { WINDOW_MIN, openingSize } = require('./window-size')
const windowStateFile = () => path.join(app.getPath('userData'), 'window-state.json')

function readWindowSize() {
  let saved = null
  try {
    saved = JSON.parse(require('node:fs').readFileSync(windowStateFile(), 'utf8'))
  } catch {
    // first run, or an unreadable file: the default size
  }
  return openingSize(saved)
}

function rememberWindowSize(window, opening) {
  // Hiding the menu bar after the window is made changes the page's area on Windows, so the
  // size is set again here, where the frame is final.
  window.setContentSize(opening.width, opening.height)
  // The minimum is given for the page too: add what the frame takes on this system.
  const [outerWidth, outerHeight] = window.getSize()
  const [innerWidth, innerHeight] = window.getContentSize()
  window.setMinimumSize(WINDOW_MIN.width + outerWidth - innerWidth, WINDOW_MIN.height + outerHeight - innerHeight)
  let timer = null
  window.on('resize', () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (window.isDestroyed() || window.isMinimized() || window.isMaximized() || window.isFullScreen()) return
      const [width, height] = window.getContentSize()
      try {
        require('node:fs').writeFileSync(windowStateFile(), JSON.stringify({ width, height }), { mode: 0o600 })
      } catch {
        // not worth interrupting anyone: the default size is used next time
      }
    }, 400)
  })
}

function createWindow() {
  const opening = readWindowSize()
  mainWindow = new BrowserWindow({
    ...opening,
    useContentSize: true,
    title: 'ForgeNotes',
    ...windowChrome(nativeTheme.shouldUseDarkColors),
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Sandboxed preloads can still use Electron's contextBridge/ipcRenderer
      // polyfill; this preload does not need unrestricted Node.js access.
      sandbox: true,
      // A recorder is mostly used hidden behind the call. Chromium slows the timers of a
      // hidden page (down to one wake-up a minute after a few minutes), and the
      // recording's timers must keep time: segment rotation, the sleep heartbeat and the
      // stop-on-silence readings.
      backgroundThrottling: false,
    },
  })

  mainWindow.setMenuBarVisibility(false)
  rememberWindowSize(mainWindow, opening)
  shell.attach(mainWindow)
  const window = mainWindow
  window.webContents.on('will-prevent-unload', () => { void askToStopForQuit(window) })
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'), glassQuery())
}

// ---------- quitting during a recording ----------
// The page refuses to unload while it records (its beforeunload), and Electron then cancels
// the close or the Quit without a word. In 0.13.0 that left a recording whose Stop could not
// be pressed with no way out but Force Quit. Now Quit asks: Keep Recording, or Stop and
// Quit, which saves the recording on this Mac (no upload) and quits. If the page does not
// report back in time the app quits anyway; the minute-long checkpoints already on disk are
// listed at the next start, ready to upload.
const STOP_FOR_QUIT_MS = 20000
let quitQuestionOpen = false
let quitFallback = null

// Development only: the recorder UI test answers the question through this, since it cannot
// press a button in a native dialog. Ignored in a packaged app.
function testQuitAnswer() {
  const answer = !app.isPackaged && process.env.FORGENOTES_TEST_QUIT_ANSWER
  return answer === 'keep' ? 0 : answer === 'stop' ? 1 : null
}

async function askToStopForQuit(window) {
  if (quitQuestionOpen || quitFallback || window.isDestroyed()) return
  quitQuestionOpen = true
  let response = 0
  try {
    response = testQuitAnswer() ?? (await dialog.showMessageBox(window, {
      type: 'warning',
      buttons: ['Keep Recording', 'Stop and Quit'],
      defaultId: 0,
      cancelId: 0,
      message: 'A recording is in progress.',
      detail: 'Stop and Quit saves the recording on this Mac. It is listed under Recordings the next time you open ForgeNotes, ready to upload.',
    })).response
  } catch {
    response = 0
  } finally {
    quitQuestionOpen = false
  }
  if (response !== 1 || window.isDestroyed()) {
    shell.quitCancelled() // closing the window hides it again
    return
  }
  void appendLog('quit: stopping the recording to quit')
  quitFallback = setTimeout(() => {
    void appendLog('quit: the recording did not stop in time; quitting anyway')
    quitNow()
  }, STOP_FOR_QUIT_MS)
  window.webContents.send('app:stop-for-quit')
}

// Destroying the windows skips their beforeunload: by now the page has saved what it could.
function quitNow() {
  if (quitFallback) clearTimeout(quitFallback)
  quitFallback = null
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.quit()
}

handle('app:quit', () => {
  quitNow()
  return true
})

// ---------- IPC: config ----------
// Where notes are read on the web, as the config says (the shell opens a note there).
let notesHost = ''
handle('config:get', async () => {
  const cfg = await loadConfig()
  notesHost = cfg.forgenotesHost || ''
  return {
    supabaseUrl: cfg.supabaseUrl || '',
    supabaseAnonKey: cfg.supabaseAnonKey || '',
    forgenotesHost: cfg.forgenotesHost || 'https://notes.thecontentforge.io',
    version: app.getVersion(),
    _parseError: cfg._parseError || null,
  }
})

// ---------- IPC: system audio ----------
handle('system-audio:info', async () => ({
  platform: process.platform,
  systemVersion: SYSTEM_VERSION,
  nativeSupported: NATIVE_SYSTEM_AUDIO,
  nativeMinVersion: systemAudio.NATIVE_MIN_MACOS_LABEL,
}))

// Opens the pane where macOS lists the apps allowed to record system audio. A fixed
// address: the renderer cannot make main open anything else through this call.
handle('system-audio:open-settings', async () => {
  try {
    await desktop.openExternal('x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AudioCapture')
    return true
  } catch {
    return false
  }
})

// ---------- IPC: recording-announcement voices ----------
// renderer/announce/voices.json lists the voice clips that ship with the app and names the
// default. The page's CSP only lets the renderer connect to https:, so it cannot fetch the
// file itself; main reads it (this also works from inside app.asar). null = no list, and
// the renderer then reports that the announcement could not be played.
handle('announce:voices', async () => {
  try {
    return JSON.parse(await fs.readFile(path.join(__dirname, 'renderer', 'announce', 'voices.json'), 'utf8'))
  } catch (e) {
    console.warn('[forgenotes] could not read the announcement voices:', (e && e.message) || e)
    return null
  }
})

// ---------- IPC: encrypted token storage ----------
// Encrypted on disk when safeStorage can encrypt; otherwise memory-only for this run
// (never plaintext on disk). See token-store.js.
let tokenStore = null
const tokens = () =>
  tokenStore ||
  (tokenStore = createTokenStore({
    file: AUTH_FILE(),
    safeStorage,
    log: (line) => {
      console.warn(`[forgenotes] ${line}`)
      void appendLog(line)
    },
  }))

handle('secure:get', async () => {
  try {
    return await tokens().get()
  } catch {
    return null
  }
})

handle('secure:set', async (_e, token) => tokens().set(token))

handle('secure:clear', async () => tokens().clear())

// ---------- IPC: this install's device id ----------
// Sent with each recording's real start so ForgeNotes can tell two installs recording at the
// same time on one account (see device-id.js). null when it cannot be kept on disk.
const { createDeviceIdStore } = require('./device-id')
let deviceIdStore = null
const deviceIds = () =>
  deviceIdStore ||
  (deviceIdStore = createDeviceIdStore({
    dir: USER_DATA(),
    prefix: 'mac',
    log: (line) => {
      console.warn(`[forgenotes] ${line}`)
      void appendLog(line)
    },
  }))

handle('device:id', async () => deviceIds().get())

// ---------- IPC: external links ----------
handle('open:external', async (_e, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) await desktop.openExternal(url)
  return true
})

// ---------- IPC: screen video ----------
// { access, sources }: access is macOS Screen Recording permission ('granted', 'denied',
// 'not-determined', 'restricted'); sources are listed only once it is granted. Asking for them
// while it is undecided is what makes macOS ask (and list this app in System Settings).
handle('screen:sources', async () => {
  const access = screenAccess()
  if (access !== 'granted') {
    if (access === 'not-determined') {
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {})
    }
    return { access: screenAccess(), sources: [] }
  }
  const own = ownMediaSourceIds()
  const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false })
  return {
    access,
    sources: sources
      .filter((s) => !isOwnSource(s, own) && !(s.thumbnail && s.thumbnail.isEmpty()))
      .map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() })),
  }
})
handle('screen:grant', async () => lastScreenGrant)
handle('screen:choose', async (_e, id) => {
  chosenSource = typeof id === 'string' && /^(window|screen):[\w:-]{1,80}$/.test(id) ? { id, at: Date.now() } : null
  return Boolean(chosenSource)
})
handle('screen:open-settings', async () => {
  try {
    await desktop.openExternal('x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture')
    return true
  } catch {
    return false
  }
})

// Free disk space on the recordings volume (preflight). statfs is Node 18.15+/Electron;
// returns null if unavailable so the renderer degrades gracefully (recording still works).
handle('disk:free', async () => {
  try {
    if (typeof fs.statfs !== 'function') return null
    const s = await fs.statfs(USER_DATA())
    return { freeBytes: s.bavail * s.bsize }
  } catch {
    return null
  }
})

// ---------- IPC: upload diagnostics log ----------
// Failed uploads used to leave only a transient status line; this keeps the real error
// (status, chunk, attempt) on disk at userData/upload-log.txt for support/debugging.
const LOG_FILE = () => path.join(USER_DATA(), 'upload-log.txt')
const LOG_MAX_BYTES = 512 * 1024

async function appendLog(line) {
  try {
    const file = LOG_FILE()
    await fs.mkdir(USER_DATA(), { recursive: true, mode: 0o700 })
    try {
      const stat = await fs.stat(file)
      if (stat.size > LOG_MAX_BYTES) await fs.rename(file, `${file}.1`) // keep one rotation
    } catch {
      // no log yet
    }
    await fs.appendFile(file, `${new Date().toISOString()} ${String(line ?? '')}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    // diagnostics only — never fail the caller
  }
  return true
}

handle('log:append', async (_e, line) => appendLog(line))

// ---------- auto-update ----------
// Updates download quietly in the background and are applied the next time the user
// quits. We deliberately never call quitAndInstall(): this app records live meetings,
// and restarting mid-recording would destroy a capture that cannot be recreated.
// autoInstallOnAppQuit swaps the app in on exit, so the next launch is the new version.
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

let updateState = { status: 'idle', version: null }

function setUpdateState(status, version) {
  updateState = { status, version: version ?? updateState.version }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:state', updateState)
}

function initAutoUpdate() {
  // An unpackaged run has no code signature for Squirrel to validate, and electron-updater
  // throws instead of no-opping. Dev simply does not auto-update.
  if (!app.isPackaged) return

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.logger = null

  autoUpdater.on('checking-for-update', () => appendLog('update: checking'))
  autoUpdater.on('update-available', (info) => {
    setUpdateState('downloading', info?.version)
    appendLog(`update: ${info?.version} available, downloading`)
  })
  autoUpdater.on('update-not-available', () => setUpdateState('idle'))
  autoUpdater.on('update-downloaded', (info) => {
    setUpdateState('ready', info?.version)
    appendLog(`update: ${info?.version} downloaded, applies on next quit`)
  })
  autoUpdater.on('error', (err) => {
    // A failed update must never be user-visible noise — the app still works on the
    // current version, and the next check retries.
    setUpdateState('idle')
    appendLog(`update: error ${err?.message || err}`)
  })

  const check = () => {
    autoUpdater.checkForUpdates().catch((e) => appendLog(`update: check failed ${e?.message || e}`))
  }
  setTimeout(check, 10_000) // let the window settle and the network come up first
  setInterval(check, UPDATE_CHECK_INTERVAL_MS)
}

// The renderer loads after the first events may already have fired, so let it ask.
handle('update:state', async () => updateState)

// ---------- IPC: local recording fallback / offline queue ----------
// Recordings are isolated per authenticated user under userData/recordings/users/<userId>/,
// or under an ephemeral local-only folder when the person chooses "Record without signing in".
// Signed-out / MFA-pending state exposes no recordings, and legacy unscoped folders directly
// under userData/recordings/ are never surfaced to any user.
const { recordingStore } = require('./recording-store')
let activeRecScope = null // null | { kind: 'user', userId } | { kind: 'local', sessionId }
let recordings = null
let recordingsDir = null

function currentRecDir() {
  return recordingScopeDir(REC_DIR(), activeRecScope)
}

function localStore() {
  const dir = currentRecDir()
  if (!recordings || recordingsDir !== dir) {
    recordingsDir = dir
    recordings = recordingStore(dir)
  }
  return recordings
}

handle('auth:set-user', (_e, userId) => {
  if (userId == null || userId === '') {
    activeRecScope = null
    recordings = null
    recordingsDir = null
    return true
  }
  const normalized = normalizeUserId(userId)
  if (!normalized) throw new Error('invalid_user_id')
  activeRecScope = { kind: 'user', userId: normalized }
  recordings = null
  recordingsDir = null
  return true
})

handle('auth:enter-local-mode', () => {
  activeRecScope = { kind: 'local', sessionId: `anon_${crypto.randomUUID()}` }
  recordings = null
  recordingsDir = null
  return true
})

handle('rec:checkpoint', (_e, { localId, meta, segment }) => localStore().checkpoint(localId, meta, segment))
// details: { endedAt, stopReason, micMutedSpans }, filtered by recording-store's finishDetails.
handle('rec:finish', (_e, { localId, details } = {}) => localStore().finish(localId, details))
// The stretches in which the microphone was muted, kept as soon as they change (mic-mute.js).
handle('rec:mute-spans', (_e, { localId, spans } = {}) => localStore().setMutedSpans(localId, spans))
handle('rec:uploaded', (_e, { localId, sessionId }) => localStore().update(localId, { state: 'uploaded', sessionId }))
handle('rec:segment', (_e, { localId, segment }) => localStore().readSegment(localId, segment))
handle('rec:playback', (_e, localId) => localStore().playback(localId))
handle('rec:folder', async (_e, localId) => {
  const dir = localStore().directory(localId)
  if (!(await fs.stat(dir)).isDirectory()) throw new Error('recording_folder_missing')
  const error = await desktop.openPath(dir)
  if (error) throw new Error(error)
})

function safeId(id) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(id || ''))) throw new Error('invalid_local_id')
  return id
}

handle('rec:list', async () => {
  if (!activeRecScope) return []
  const dir = currentRecDir()
  const out = []
  let entries = []
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, ent.name, 'meta.json'), 'utf8'))
      out.push({ localId: ent.name, meta })
    } catch {
      out.push({ localId: ent.name, meta: { title: 'Unreadable recording', state: 'damaged' } })
    }
  }
  out.sort((a, b) => String(b.meta?.createdAt || '').localeCompare(String(a.meta?.createdAt || '')))
  return out
})

handle('rec:delete', async (_e, localId) => {
  const id = safeId(localId)
  if (!id) return false
  const target = localStore().directory(id)
  await fs.rm(target, { recursive: true, force: true })
  return true
})

// ---------- sleep and wake ----------
// Nothing is captured while the Mac sleeps, but the wall clock keeps going: a one-minute
// segment that spanned a sleep used to claim the whole night as audio (session 0ca7b2a4:
// 33,550 s). The renderer is told when the Mac suspends and resumes, with the time each
// event fired here, so it can end the segment at suspend, start a new one at resume and
// keep the sleep out of the recording's clock (renderer/capture-clock.js). Logged for
// support as well.
function sendPower(state) {
  const at = Date.now()
  void appendLog(`power: ${state}`)
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('power:state', { state, at })
}

// ---------- "Still there?" ----------
// Stop on silence (renderer/silence.js) asks before it stops a recording, and the question
// has to be noticed by someone who is not looking at this window: the renderer chimes and
// changes the window title, and main adds a system notification and bounces the Dock icon.
// Answering the notification is answering "Keep recording".
let silenceNotice = null // kept referenced so its click handler is not collected
let dockBounce = null

function clearSilenceAttention() {
  if (silenceNotice) {
    const note = silenceNotice
    silenceNotice = null
    try { note.close() } catch { /* already gone */ }
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.flashFrame(false) } catch { /* not supported */ }
  }
  if (dockBounce !== null && app.dock) {
    try { app.dock.cancelBounce(dockBounce) } catch { /* not supported */ }
  }
  dockBounce = null
}

handle('silence:ask', async (_e, { body } = {}) => {
  clearSilenceAttention()
  const text = typeof body === 'string' ? body.slice(0, 240) : ''
  try {
    if (Notification.isSupported()) {
      const note = new Notification({ title: 'Still there?', body: text, silent: true, timeoutType: 'never' })
      note.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore()
          mainWindow.show()
          mainWindow.focus()
          mainWindow.webContents.send('silence:keep')
        }
      })
      note.show()
      silenceNotice = note
    }
  } catch (e) {
    console.warn('[forgenotes] could not show the silence notification:', (e && e.message) || e)
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
    try { mainWindow.flashFrame(true) } catch { /* not supported */ }
    if (app.dock) {
      try { dockBounce = app.dock.bounce('critical') } catch { dockBounce = null }
    }
  }
  return true
})

handle('silence:clear', async () => {
  clearSilenceAttention()
  return true
})

// ---------- the app around the recorder window ----------
// The app group shared with the widget extension (build/entitlements.mac.plist).
const WIDGET_GROUP = 'X36AQ2X3XN.io.thecontentforge.forgenotes'

let calendar = null // meeting reminders from the calendar (below)

const sso = createSsoManager({
  loadConfig,
  openExternal: (url) => desktop.openExternal(url),
  showMain: () => shell.showMain(),
  notify: (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('sso:result', payload)
  },
  log: appendLog,
})
handle('sso:available', () => sso.checkAvailable())
handle('sso:domain-policy', (_event, email) => sso.checkDomainPolicy(email))
handle('sso:start', (_event, email) => sso.start(email))
handle('sso:cancel', () => sso.cancel())
handle('oauth:providers', () => sso.checkOAuthProviders())
handle('oauth:start', (_event, provider) => sso.startOAuth(provider))

// Menu bar icon and popover, the floating bar, the menus and Check for Updates (shell.js).
const shell = createShell({
  getMainWindow: () => mainWindow,
  isRecorderFrame,
  notesHost: () => notesHost,
  canHandleLink: isSsoCallbackUrl,
  onExternalLink: (url) => sso.handleCallbackUrl(url),
  // The widget extension (widget/) reads this file from the group folder it shares with
  // the app. Replaced whole, so the widget never reads half of one.
  writeNotesSnapshot: (snapshot) => {
    // `fs` in this file is the promise API; this small write is done in one go.
    const sync = require('node:fs')
    const folder = path.join(require('node:os').homedir(), 'Library', 'Group Containers', WIDGET_GROUP)
    sync.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const file = path.join(folder, 'notes-widget.json')
    sync.writeFileSync(`${file}.tmp`, JSON.stringify(snapshot), { mode: 0o600 })
    sync.renameSync(`${file}.tmp`, file)
  },
  handle: (channel, listener) => handle(channel, listener),
  getUpdater: () => autoUpdater,
  log: appendLog,
  // The next meetings on the calendar, with Record beside each (calendar-reminders.js below).
  meetings: () => (calendar ? calendar.upcoming() : []),
  recordMeeting: (key) => {
    const event = calendar && calendar.meeting(key)
    if (event) void recordMeeting(event, { brought: false })
  },
})

// ---------- meeting reminders from the calendar ----------
// The calendars the person connected on the web (Pro) say when their meetings are. A minute
// before one with other people starts, a notification asks "<title> is starting. Record?";
// Record (or a click on the notification) starts recording it on this Mac in the Online call
// setup, with its title. With "Start recording automatically" on, a meeting they accepted
// starts recording by itself at its start time, and they are told it did. Recording happens
// on this Mac only. Without calendar sync the server lists no meetings and none of this shows.
// Which meeting and when is decided in calendar-schedule.js; this is the Electron side.
const schedule = require('./calendar-schedule')
const { createCalendarReminders } = require('./calendar-reminders')
const CALENDAR_SETTINGS_FILE = () => path.join(USER_DATA(), 'calendar-reminders.json')
const AUTO_START_WAIT_MS = 90 * 1000 // a first start can wait on the macOS call-audio window
const SESSION_WAIT_MS = 10 * 1000
let calendarConfig = { supabaseUrl: '', supabaseAnonKey: '' }
const calendarNotices = new Set() // kept referenced so their click handlers are not collected
let sessionWaiters = []

function noticeShow(options, onClick) {
  // Development only: scripts/test-calendar-ui.cjs reads the notification and answers it,
  // since it cannot click a real one. Ignored in a packaged app.
  if (!app.isPackaged && typeof global.__forgenotesTestNotice === 'function') {
    global.__forgenotesTestNotice({ ...options }, onClick)
    return null
  }
  if (!Notification.isSupported()) return null
  const note = new Notification({ silent: false, ...options })
  const done = () => { calendarNotices.delete(note) }
  note.on('click', () => { done(); onClick() })
  // macOS shows the buttons only for alert-style notifications; a click on the body does the same.
  note.on('action', () => { done(); onClick() })
  note.on('close', done)
  note.on('failed', done)
  calendarNotices.add(note)
  // macOS does not always say when a notification has gone: keep the latest few only.
  while (calendarNotices.size > 12) calendarNotices.delete(calendarNotices.values().next().value)
  note.show()
  return note
}

function showRecorder() {
  if (process.platform === 'darwin') {
    try { app.focus({ steal: true }) } catch { /* the window is shown either way */ }
  }
  shell.showMain()
}

// Ask the recorder page to record this meeting: the Online call setup, its title, and the
// Source from the meeting link where it names one. The page refuses when signed out or
// already recording. Resolves to true once a recording is running.
async function recordMeeting(event, { brought }) {
  const window = mainWindow
  if (!window || window.isDestroyed()) return false
  calendar.markHandled(event)
  if (shell.state().recording) {
    if (brought) showRecorder()
    return false
  }
  if (brought) showRecorder()
  window.webContents.send('shell:command', { type: 'meeting-record', title: schedule.titleOf(event), source: schedule.sourceFor(event.host) })
  const deadline = Date.now() + AUTO_START_WAIT_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    if (shell.state().recording) return true
  }
  return false
}

function remindAboutMeeting(event) {
  if (shell.state().recording) return
  const title = schedule.titleOf(event)
  const begun = event.startsAt <= Date.now()
  void appendLog('calendar: reminder shown for a meeting')
  noticeShow({
    title: `${title} ${begun ? 'has started' : 'is starting'}. Record?`,
    body: 'Click to record it on this Mac.',
    actions: [{ type: 'button', text: 'Record' }],
    closeButtonText: 'Not now',
  }, () => {
    // Answered from Notification Center after the meeting ended: open the app, record nothing.
    if (event.endsAt <= Date.now()) { showRecorder(); return }
    void recordMeeting(event, { brought: true })
  })
}

async function startMeetingByItself(event) {
  if (!calendar || !calendar.state().signedIn) return false
  const title = schedule.titleOf(event)
  const ok = await recordMeeting(event, { brought: false })
  if (ok) {
    noticeShow({ title: 'Recording started', body: `${title} began, so ForgeNotes started recording on this Mac.` }, showRecorder)
  } else if (!shell.state().recording) {
    void appendLog('calendar: a meeting began but its recording did not start')
    noticeShow({ title: 'Recording did not start', body: `${title} began. Open ForgeNotes to start recording.` }, showRecorder)
  }
  return ok
}

function readCalendarSettings(userId) {
  try {
    const parsed = JSON.parse(require('node:fs').readFileSync(CALENDAR_SETTINGS_FILE(), 'utf8'))
    return readScopedCalendarSettings(parsed, userId)
  } catch {
    return null // first run, or legacy unscoped file: reminders on, recording by itself off
  }
}

function writeCalendarSettings(settings, userId) {
  const sync = require('node:fs')
  let existing = null
  try { existing = JSON.parse(sync.readFileSync(CALENDAR_SETTINGS_FILE(), 'utf8')) } catch { existing = null }
  const next = writeScopedCalendarSettings(existing, userId, settings)
  if (!next) return
  sync.mkdirSync(USER_DATA(), { recursive: true, mode: 0o700 })
  const tmp = `${CALENDAR_SETTINGS_FILE()}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  sync.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 })
  sync.renameSync(tmp, CALENDAR_SETTINGS_FILE())
}

// Main asks the page for the current session (it renews the token if it has to) and waits
// for the answer, or gives up after a few seconds.
function requestCalendarSession() {
  const window = mainWindow
  if (!window || window.isDestroyed()) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => { sessionWaiters = sessionWaiters.filter((w) => w !== finish); resolve() }, SESSION_WAIT_MS)
    const finish = () => { clearTimeout(timer); resolve() }
    sessionWaiters.push(finish)
    window.webContents.send('calendar:session-request')
  })
}

calendar = createCalendarReminders({
  request: (url, init) => fetch(url, init),
  supabaseUrl: () => calendarConfig.supabaseUrl,
  apiKey: () => calendarConfig.supabaseAnonKey,
  requestSession: requestCalendarSession,
  isRecording: () => Boolean(shell.state().recording),
  remind: remindAboutMeeting,
  start: startMeetingByItself,
  readSettings: readCalendarSettings,
  writeSettings: writeCalendarSettings,
  changed: () => shell.refresh(),
  log: appendLog,
})
// Development and tests only, like the shell's.
if (!app.isPackaged) {
  global.__forgenotesCalendar = calendar
  global.__forgenotesSso = sso
  global.__forgenotesRecDir = () => (activeRecScope ? currentRecDir() : null)
}

// The page's session: { userId, accessToken, expiresAt (ms) }, or null when signed out. The
// token is used only for the upcoming-meetings request and is never written anywhere.
ipcMain.on('calendar:session', (event, session) => {
  if (!isRecorderFrame(event.senderFrame)) return
  const valid = session && typeof session === 'object'
    && typeof session.userId === 'string' && /^[0-9a-f-]{36}$/i.test(session.userId)
    && typeof session.accessToken === 'string' && session.accessToken.length < 8192
  calendar.setSession(valid ? { userId: session.userId.toLowerCase(), accessToken: session.accessToken, expiresAt: Number(session.expiresAt) || 0 } : null)
  const waiting = sessionWaiters
  sessionWaiters = []
  for (const finish of waiting) finish()
})

// Settings: nothing to read them, { remind?, autoStart? } to change them.
handle('calendar:settings', (_event, patch) => {
  if (!patch || typeof patch !== 'object') return calendar.getSettings()
  if (!calendar.state().signedIn) return calendar.getSettings()
  const next = {}
  if (typeof patch.remind === 'boolean') next.remind = patch.remind
  if (typeof patch.autoStart === 'boolean') next.autoStart = patch.autoStart
  return calendar.setSettings(next)
})

// ---------- lifecycle ----------
app.whenReady().then(() => {
  if (!shell.start()) return
  installPermissionHandlers()
  installSystemAudioHandler()
  createWindow()
  initAutoUpdate()
  powerMonitor.on('suspend', () => sendPower('suspend'))
  powerMonitor.on('resume', () => { sendPower('resume'); calendar.poke() })
  // Meeting reminders: the address and publishable key the page also uses, and a fresh look
  // whenever the app comes forward or the Mac wakes.
  void loadConfig().then((cfg) => {
    calendarConfig = { supabaseUrl: cfg.supabaseUrl || '', supabaseAnonKey: cfg.supabaseAnonKey || '' }
    calendar.poke()
  })
  app.on('activate', () => calendar.poke())
  app.on('did-become-active', () => calendar.poke())
  app.on('before-quit', () => {
    sso.cancel()
    calendar.stop()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
