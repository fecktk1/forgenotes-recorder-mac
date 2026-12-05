// Preload — exposes a narrow, safe bridge to the sandboxed renderer. The renderer
// never gets Node/fs/ipc directly; only these typed calls.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('desktop', {
  // The app around this window (shell.js). The recorder reports its state for the menu bar
  // or tray popover and the floating bar, and hears what they ask for.
  publishShellState: (state) => ipcRenderer.send('shell:state', state),
  onShellCommand: (cb) => {
    const handler = (_e, command) => cb(command)
    ipcRenderer.on('shell:command', handler)
    return () => ipcRenderer.removeListener('shell:command', handler)
  },
  // Ask for an update check now: { quiet } keeps main from showing its own message.
  // Quick notes (shell.js keeps them on this computer; this page uploads them). The page
  // says who is signed in, and answers each note it was handed: { ref, ok, reason }.
  noteAccount: (userId) => ipcRenderer.send('shell:note-account', userId),
  noteResult: (result) => ipcRenderer.send('shell:note-result', result),
  // The few latest notes ([{ id, title, at }]), for the popover and the macOS widget.
  noteSnapshot: (rows) => ipcRenderer.send('shell:note-snapshot', rows),
  // The quick note shortcut: nothing to read it, { set: 'default' | 'off' | accelerator } to change it.
  noteShortcut: (request) => ipcRenderer.invoke('note:shortcut', request),
  // The mute shortcut, held while an Online call is recorded: nothing to read it, or
  // { set: 'usual' | 'other' | 'off' } to choose it. Answers { choice, usual, other, held, refused, ... }.
  muteShortcut: (request) => ipcRenderer.invoke('mute:shortcut', request),
  checkForUpdates: (request) => ipcRenderer.invoke('update:check', request),
  // A menu drawn by the system at the pointer: [{ id, label, enabled } | { type: 'separator' }].
  // Resolves to the chosen id, or null.
  popupMenu: (items) => ipcRenderer.invoke('menu:popup', items),

  getConfig: () => ipcRenderer.invoke('config:get'),

  // Meeting reminders from the calendar (calendar-reminders.js in main). The page holds the
  // sign-in: it hands main the current access token ({ userId, accessToken, expiresAt } or
  // null when signed out) and a fresh one when main asks. The settings are { remind, autoStart }.
  calendarSession: (session) => ipcRenderer.send('calendar:session', session),
  onCalendarSessionRequest: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('calendar:session-request', handler)
    return () => ipcRenderer.removeListener('calendar:session-request', handler)
  },
  calendarSettings: (patch) => ipcRenderer.invoke('calendar:settings', patch),

  // Call audio: whether this Mac can record it natively (macOS 14.2+), and a button target
  // for the System Settings pane that lists the apps allowed to record system audio.
  systemAudioInfo: () => ipcRenderer.invoke('system-audio:info'),
  openSystemAudioSettings: () => ipcRenderer.invoke('system-audio:open-settings'),

  // Record video: { access, sources } to pick from (sources only once macOS Screen Recording
  // permission is granted), the pick for the next recording, whether the last video request
  // was answered with that pick, and the System Settings pane for the permission.
  screenSources: () => ipcRenderer.invoke('screen:sources'),
  chooseScreenSource: (id) => ipcRenderer.invoke('screen:choose', id),
  screenGrant: () => ipcRenderer.invoke('screen:grant'),
  openScreenSettings: () => ipcRenderer.invoke('screen:open-settings'),

  // The shipped recording-announcement voices (renderer/announce/voices.json); null if unreadable.
  announceVoices: () => ipcRenderer.invoke('announce:voices'),

  // Auth token persistence (encrypted at rest via OS safeStorage in main).
  secureGet: () => ipcRenderer.invoke('secure:get'),
  secureSet: (token) => ipcRenderer.invoke('secure:set', token),
  secureClear: () => ipcRenderer.invoke('secure:clear'),
  // Scopes local recording storage per authenticated user (or ephemeral local-only session).
  setAuthUser: (userId) => ipcRenderer.invoke('auth:set-user', userId),
  enterLocalMode: () => ipcRenderer.invoke('auth:enter-local-mode'),

  openExternal: (url) => ipcRenderer.invoke('open:external', url),

  // SAML single sign-on and Google/Apple OAuth via system browser + PKCE callback.
  ssoAvailable: () => ipcRenderer.invoke('sso:available'),
  ssoDomainPolicy: (email) => ipcRenderer.invoke('sso:domain-policy', email),
  ssoStart: (email) => ipcRenderer.invoke('sso:start', email),
  ssoCancel: () => ipcRenderer.invoke('sso:cancel'),
  oauthProviders: () => ipcRenderer.invoke('oauth:providers'),
  oauthStart: (provider) => ipcRenderer.invoke('oauth:start', provider),
  onSsoResult: (cb) => {
    const handler = (_e, result) => cb(result)
    ipcRenderer.on('sso:result', handler)
    return () => ipcRenderer.removeListener('sso:result', handler)
  },

  // This install's opaque id for ForgeNotes (device-id.js in main); null when it cannot be kept.
  deviceId: () => ipcRenderer.invoke('device:id'),

  // Free disk space on the recordings volume (preflight); null if unavailable.
  diskFree: () => ipcRenderer.invoke('disk:free'),

  // Append a line to the upload diagnostics log (userData/upload-log.txt).
  appendLog: (line) => ipcRenderer.invoke('log:append', line),

  // Auto-update status. Poll once on load, then listen — an update that finished
  // downloading before the renderer was ready would otherwise be missed.
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  onUpdateState: (cb) => {
    const handler = (_e, state) => cb(state)
    ipcRenderer.on('update:state', handler)
    return () => ipcRenderer.removeListener('update:state', handler)
  },

  // The Mac going to sleep and waking: { state: 'suspend' | 'resume', at: ms }.
  onPower: (cb) => {
    const handler = (_e, event) => cb(event)
    ipcRenderer.on('power:state', handler)
    return () => ipcRenderer.removeListener('power:state', handler)
  },

  // Stop on silence: raise and clear the "Still there?" notification; onSilenceKeep fires
  // when the person answers it.
  silenceAsk: (body) => ipcRenderer.invoke('silence:ask', { body }),
  silenceClear: () => ipcRenderer.invoke('silence:clear'),
  onSilenceKeep: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('silence:keep', handler)
    return () => ipcRenderer.removeListener('silence:keep', handler)
  },

  // Quit during a recording: main asks, and on Stop and Quit tells the page to save the
  // recording (onStopForQuit), which then calls quitNow.
  onStopForQuit: (cb) => {
    const handler = () => cb()
    ipcRenderer.on('app:stop-for-quit', handler)
    return () => ipcRenderer.removeListener('app:stop-for-quit', handler)
  },
  quitNow: () => ipcRenderer.invoke('app:quit'),

  // Local recording fallback / offline queue. Blobs cross IPC as ArrayBuffers.
  checkpoint: (localId, meta, segment) => ipcRenderer.invoke('rec:checkpoint', { localId, meta, segment }),
  // details: { endedAt (ISO), stopReason }.
  finishRecording: (localId, details) => ipcRenderer.invoke('rec:finish', { localId, details }),
  // The muted stretches of a recording in progress ([{ start_ms, end_ms }], end_ms null while running).
  muteSpans: (localId, spans) => ipcRenderer.invoke('rec:mute-spans', { localId, spans }),
  markUploaded: (localId, sessionId) => ipcRenderer.invoke('rec:uploaded', { localId, sessionId }),
  readSegment: (localId, segment) => ipcRenderer.invoke('rec:segment', { localId, segment }),
  playback: (localId) => ipcRenderer.invoke('rec:playback', localId),
  openRecordingFolder: (localId) => ipcRenderer.invoke('rec:folder', localId),
  listPending: () => ipcRenderer.invoke('rec:list'),
  deleteRecording: (localId) => ipcRenderer.invoke('rec:delete', localId),
})
