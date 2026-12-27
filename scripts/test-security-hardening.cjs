// Unit and contract tests covering security & reliability hardening (F-05, F-21, F-22,
// F-23, F-24, F-29, CC-4) that run in pure Node without needing macOS Electron.
'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const {
  isAppPage,
  isSurfacePage,
  configCandidates,
  isPermissionAllowed,
  recordingScopeDir,
  readScopedCalendarSettings,
  writeScopedCalendarSettings,
} = require('../main-security')
const FnAuthSession = require('../renderer/auth-session')
const FnPlaybackSync = require('../renderer/playback-sync')

const root = path.join(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n')

// ── F-05: macOS entitlements & verify-macos-build.sh ──────────────────────────
test('F-05: forbidden entitlements are absent from both plists and enforced in verify-macos-build.sh', () => {
  const forbidden = [
    'com.apple.security.cs.allow-dyld-environment-variables',
    'com.apple.security.cs.disable-library-validation',
    'com.apple.security.cs.allow-unsigned-executable-memory',
  ]
  for (const plist of ['build/entitlements.mac.plist', 'build/entitlements.mac.inherit.plist']) {
    const xml = read(plist)
    assert.match(xml, /<key>com\.apple\.security\.cs\.allow-jit<\/key>/, `${plist} keeps allow-jit`)
    assert.match(xml, /<key>com\.apple\.security\.device\.audio-input<\/key>/, `${plist} keeps audio-input`)
    for (const key of forbidden) {
      assert.doesNotMatch(xml, new RegExp(`<key>${key.replace(/\./g, '\\.')}</key>`), `${plist} must not grant ${key}`)
    }
  }
  const verifyScript = read('scripts/verify-macos-build.sh')
  for (const key of forbidden) {
    assert.ok(verifyScript.includes(key), `verify-macos-build.sh must assert absence of ${key}`)
  }
  assert.match(verifyScript, /codesign -d --entitlements - --xml/, 'verify-macos-build.sh inspects signed bundle entitlements')
})

// ── F-21: Electron shell hardening, token-store packaging, dead IPC removal ──
test('F-21: shell guards, URL matching, dead rec:save/rec:read removal, and packaging', () => {
  const appPage = path.join(root, 'renderer', 'index.html')
  const surfaceDir = path.join(root, 'renderer', 'surfaces')
  assert.equal(isAppPage(pathToFileURL(appPage).href + '?glass=1', appPage), true)
  assert.equal(isAppPage('https://notes.thecontentforge.io/', appPage), false)
  assert.equal(isAppPage('data:text/html,hi', appPage), false)
  assert.equal(isAppPage(pathToFileURL(path.join(root, 'other.html')).href, appPage), false)

  assert.equal(isSurfacePage(pathToFileURL(path.join(surfaceDir, 'popover.html')).href + '?glass=1', surfaceDir), true)
  assert.equal(isSurfacePage(pathToFileURL(path.join(surfaceDir, 'bar.html')).href, surfaceDir), true)
  assert.equal(isSurfacePage(pathToFileURL(path.join(surfaceDir, 'note.html')).href, surfaceDir), true)
  assert.equal(isSurfacePage(pathToFileURL(appPage).href, surfaceDir), false)
  assert.equal(isSurfacePage(pathToFileURL(path.join(surfaceDir, 'evil.html')).href, surfaceDir), false)

  const main = read('main.js')
  const preload = read('preload.js')
  assert.match(main, /contents\.on\('will-navigate'/)
  assert.match(main, /contents\.on\('will-attach-webview'/)
  assert.match(main, /contents\.setWindowOpenHandler/)
  assert.match(main, /ipc_sender_rejected/)
  // No unguarded ipcMain.handle calls remain in main.js outside the handle() wrapper.
  const rawHandles = main.match(/ipcMain\.handle\(/g) || []
  assert.equal(rawHandles.length, 1, 'only the handle() wrapper calls ipcMain.handle directly')

  assert.doesNotMatch(main, /'rec:save'|'rec:read'/, 'dead rec:save / rec:read handlers removed from main.js')
  assert.doesNotMatch(preload, /rec:save|rec:read|saveRecording|readRecording/, 'dead bindings removed from preload.js')

  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.build.files.includes('token-store.js'), 'token-store.js included in build.files')
  assert.ok(pkg.build.files.includes('main-security.js'), 'main-security.js included in build.files')
  assert.match(pkg.scripts.verify, /node --check token-store\.js/, 'token-store.js checked by verify')
  assert.match(pkg.scripts.test, /test-token-store\.cjs/, 'test-token-store.cjs runs in npm test')
})

// ── F-22: Packaged config trust boundary & CSP connect-src pinning ────────────
test('F-22: packaged builds ignore writable userData/config.json and CSP pins connect-src', () => {
  const packaged = configCandidates({ isPackaged: true, userDataDir: '/tmp/userData', appDir: '/app/asar' })
  assert.deepEqual(packaged, [path.join('/app/asar', 'config.json')])

  const dev = configCandidates({ isPackaged: false, userDataDir: '/tmp/userData', appDir: '/app/dev' })
  assert.deepEqual(dev, [path.join('/tmp/userData', 'config.json'), path.join('/app/dev', 'config.json')])

  const html = read('renderer/index.html')
  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)
  assert.ok(cspMatch, 'index.html declares CSP')
  const connectMatch = cspMatch[1].match(/connect-src\s+([^;]+)/)
  assert.ok(connectMatch, 'CSP declares connect-src')
  const connectSources = connectMatch[1].trim().split(/\s+/)
  assert.ok(!connectSources.includes('https:'), 'CSP connect-src must not allow wildcard https:')
  assert.ok(!connectSources.includes('https://api.thecontentforge.io'), 'unused origin removed for Win/Mac parity')
  assert.ok(connectSources.includes('https://andrimdaxlxcqgqdqrbz.supabase.co'))
  assert.ok(connectSources.includes('https://notes.thecontentforge.io'))
  assert.ok(connectSources.includes('https://huggingface.co'))
  assert.ok(connectSources.includes('https://*.huggingface.co'))
  assert.ok(connectSources.includes('https://*.hf.co'))

  for (const surface of ['renderer/surfaces/bar.html', 'renderer/surfaces/note.html', 'renderer/surfaces/popover.html']) {
    const sHtml = read(surface)
    assert.match(sHtml, /connect-src 'none'/, `${surface} explicitly blocks network connections`)
  }
})

// ── F-23: Per-user local data isolation & password clearing ───────────────────
test('F-23: per-user recording scope, calendar settings, auto-upload, and password clearing', () => {
  const userA = '11111111-2222-4333-8444-555555555555'
  const userB = '99999999-2222-4333-8444-555555555555'
  const rootRec = path.resolve('/tmp/fn-recs')

  assert.throws(() => recordingScopeDir(rootRec, null), /not_authenticated/)
  assert.throws(() => recordingScopeDir(rootRec, { kind: 'user', userId: '../escape' }), /not_authenticated/)
  const dirA = recordingScopeDir(rootRec, { kind: 'user', userId: userA })
  const dirB = recordingScopeDir(rootRec, { kind: 'user', userId: userB })
  assert.notEqual(dirA, dirB)
  assert.equal(dirA, path.join(rootRec, 'users', userA))
  assert.notEqual(dirA, rootRec, 'legacy unscoped recordings root is never used')

  const localDir = recordingScopeDir(rootRec, { kind: 'local', sessionId: `anon_${userA}` })
  assert.equal(localDir, path.join(rootRec, 'local', `anon_${userA}`))

  // Legacy flat calendar settings with autoStart: true must NEVER leak to any user.
  const legacyCalendar = { remind: true, autoStart: true }
  assert.equal(readScopedCalendarSettings(legacyCalendar, userA), null)
  assert.equal(readScopedCalendarSettings(legacyCalendar, userB), null)

  const map1 = writeScopedCalendarSettings(legacyCalendar, userA, { remind: true, autoStart: true })
  assert.deepEqual(readScopedCalendarSettings(map1, userA), { remind: true, autoStart: true })
  assert.equal(readScopedCalendarSettings(map1, userB), null, 'User A autoStart does not leak to User B')

  // Legacy unscoped fn_auto_upload in localStorage must NEVER leak to any user.
  const bag = new Map([['fn_auto_upload', 'true']])
  const storage = { getItem: (k) => (bag.has(k) ? bag.get(k) : null), setItem: (k, v) => bag.set(k, String(v)) }
  assert.equal(FnAuthSession.readAutoUpload(storage, userA), false)
  assert.equal(FnAuthSession.readAutoUpload(storage, userB), false)
  FnAuthSession.writeAutoUpload(storage, userA, true)
  assert.equal(FnAuthSession.readAutoUpload(storage, userA), true)
  assert.equal(FnAuthSession.readAutoUpload(storage, userB), false)

  // Password field cleared after login and on Sign Out; refreshPending gated.
  const app = read('renderer/app.js')
  assert.match(app, /await signIn\(email, password\)\n\s+\$\('login-password'\)\.value = ''/)
  assert.match(app, /async function signOut\(\) \{[\s\S]*?\$\('login-password'\)\.value = ''/)
  assert.match(app, /async function refreshPending\(\) \{\n\s+const list = \$\('pending-list'\)\n\s+if \(!isAuthenticated\(\) && !localRecordMode\)/)
})

// ── F-24: Video pause/resume & poisoned current.writes recovery ───────────────
test('F-24: togglePause includes current.video and bankSegment recovers poisoned current.writes', () => {
  const app = read('renderer/app.js')
  assert.match(app, /function togglePause\(\) \{[\s\S]*?const segments = \[current\.mic, current\.system, current\.video\]\.filter\(Boolean\)/)
  assert.match(app, /const writing = current\.writes\s*\.catch\(\(\) => \{\}\)\s*\.then\(async \(\) => \{/)
  assert.match(app, /current\.writes = writing\.catch\(\(\) => \{\}\)/)
})

// ── F-29: AAL1 MFA deferral, refresh coalescing + generation guard ────────────
test('F-29: AAL1 token is not persisted until MFA completes, and getToken serializes refreshes with authGeneration', async () => {
  let state = null
  const persisted = []
  let refreshCalls = 0
  let resolveRefresh = null

  const manager = FnAuthSession.createSessionManager({
    getAuth: () => state,
    setAuthState: (next) => { state = next },
    persistToken: async (tok) => { persisted.push(tok) },
    refreshRequest: () => {
      refreshCalls += 1
      return new Promise((resolve) => { resolveRefresh = resolve })
    },
    now: () => 1_000_000,
  })

  // Step 1: Password login arrives as AAL1 (pendingMfa: true) -> MUST NOT persist to auth.bin.
  manager.applySession(
    { access_token: 'aal1-access', refresh_token: 'aal1-refresh', expires_in: 3600, user: { id: 'u1', email: 'a@test' } },
    { pendingMfa: true },
  )
  assert.deepEqual(persisted, [], 'AAL1 refresh token must never be persisted before MFA')
  await assert.rejects(() => manager.getToken(), /Not signed in/, 'getToken refuses unverified AAL1 session')

  // Step 2: MFA succeeds -> completeMfa persists token and unlocks getToken.
  manager.applySession(
    { access_token: 'aal2-access', refresh_token: 'aal2-refresh', expires_in: 10, user: { id: 'u1', email: 'a@test' } },
    { pendingMfa: true },
  )
  assert.deepEqual(persisted, [], 'upgraded token still waits for gate verification')
  await manager.completeMfa()
  assert.deepEqual(persisted, ['aal2-refresh'])

  // Step 3: Concurrent getToken() calls near expiry coalesce into ONE refresh request.
  const p1 = manager.getToken()
  const p2 = manager.getToken()
  assert.equal(refreshCalls, 1, 'concurrent refreshes coalesce into one network call')
  resolveRefresh({ access_token: 'fresh-access', refresh_token: 'fresh-refresh', expires_in: 3600, user: { id: 'u1' } })
  const [t1, t2] = await Promise.all([p1, p2])
  assert.equal(t1, 'fresh-access')
  assert.equal(t2, 'fresh-access')
  assert.deepEqual(persisted, ['aal2-refresh', 'fresh-refresh'])

  // Step 3b: Sequential second refresh after expiry succeeds (refreshInFlight cleared cleanly).
  state.expires_at = 1_000_000 + 1000
  const secondRefresh = manager.getToken()
  assert.equal(refreshCalls, 2, 'second expiry triggers a fresh refresh')
  resolveRefresh({ access_token: 'fresh-access-2', refresh_token: 'fresh-refresh-2', expires_in: 3600, user: { id: 'u1' } })
  assert.equal(await secondRefresh, 'fresh-access-2')
  assert.deepEqual(persisted, ['aal2-refresh', 'fresh-refresh', 'fresh-refresh-2'])

  // Step 4: Stale refresh resolving after signOut() (bumpGeneration) is discarded.
  state.expires_at = 1_000_000 + 1000 // expiring soon
  const staleCall = manager.getToken()
  assert.equal(refreshCalls, 3)
  // User signs out while refresh is in flight.
  manager.bumpGeneration()
  state = null
  resolveRefresh({ access_token: 'stale-access', refresh_token: 'stale-refresh', expires_in: 3600, user: { id: 'u1' } })
  await assert.rejects(() => staleCall, /session_superseded/)
  assert.equal(state, null, 'stale refresh does not resurrect signed-out auth')
  assert.deepEqual(persisted, ['aal2-refresh', 'fresh-refresh', 'fresh-refresh-2'], 'stale refresh token is never persisted')

  // Verify AAL1 calendar guard, MFA input clearing on success, and fromBoot secureClear in app.js.
  const app = read('renderer/app.js')
  assert.match(app, /function shareCalendarSession\(\) \{\n\s+window\.desktop\.calendarSession\?\.\(isAuthenticated\(\)/)
  assert.match(app, /await enterRecorderOrMfa\(\{ fromBoot: true \}\)/)
  assert.match(app, /if \(fromBoot\) await window\.desktop\.secureClear\(\)/)
  assert.match(app, /localRecordMode = false\n\s+\$\('mfa-code'\)\.value = ''\n\s+\$\('mfa-recovery-code'\)\.value = ''/)
})

// ── F-29: Permission request/check policy ─────────────────────────────────────
test('F-29: permission policy allows only audio/display media for trusted origin', () => {
  assert.equal(isPermissionAllowed({ permission: 'media', mediaTypes: ['audio'], isTrustedOrigin: true }), true)
  assert.equal(isPermissionAllowed({ permission: 'media', mediaType: 'audio', isTrustedOrigin: true }), true)
  assert.equal(isPermissionAllowed({ permission: 'media', mediaType: 'unknown', isTrustedOrigin: true }), true)
  assert.equal(isPermissionAllowed({ permission: 'audioCapture', isTrustedOrigin: true }), true)
  assert.equal(isPermissionAllowed({ permission: 'display-capture', isTrustedOrigin: true }), true)

  assert.equal(isPermissionAllowed({ permission: 'media', mediaTypes: ['video'], isTrustedOrigin: true }), false)
  assert.equal(isPermissionAllowed({ permission: 'media', mediaTypes: ['audio', 'video'], isTrustedOrigin: true }), false)
  assert.equal(isPermissionAllowed({ permission: 'media', mediaType: 'video', isTrustedOrigin: true }), false)
  assert.equal(isPermissionAllowed({ permission: 'geolocation', isTrustedOrigin: true }), false)
  assert.equal(isPermissionAllowed({ permission: 'notifications', isTrustedOrigin: true }), false)
  assert.equal(isPermissionAllowed({ permission: 'media', mediaTypes: ['audio'], isTrustedOrigin: false }), false)
})

// ── F-29: Dual-channel startOffsetMs playback sync ────────────────────────────
test('F-29: dual-channel playback schedules late tracks at their real offset and never jumps backwards', () => {
  const files = [
    { track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 60000, url: 'file:///mic-0.webm' },
    { track: 'system', seq: 0, startOffsetMs: 3000, durationMs: 57000, url: 'file:///sys-0.webm' },
    { track: 'mic', seq: 1, startOffsetMs: 60000, durationMs: 30000, url: 'file:///mic-1.webm' },
    { track: 'system', seq: 1, startOffsetMs: 60000, durationMs: 30000, url: 'file:///sys-1.webm' },
  ]

  // At t=0: only mic is active; system is scheduled 3000ms later (not started early at t=0!).
  const at0 = FnPlaybackSync.planPlaybackWindow(files, ['mic', 'system'], 0)
  assert.equal(at0.done, false)
  assert.equal(at0.targetSec, 0)
  assert.deepEqual(at0.active.map((a) => [a.file.track, a.offsetSec]), [['mic', 0]])
  assert.deepEqual(at0.upcoming.map((u) => [u.file.track, u.delayMs]), [['system', 3000]])
  assert.equal(at0.masterEndMs, 60000)

  // At t=10s: both mic (10s) and system (7s) play together in sync.
  const at10 = FnPlaybackSync.planPlaybackWindow(files, ['mic', 'system'], 10)
  assert.deepEqual(at10.active.map((a) => [a.file.track, a.offsetSec]), [['mic', 10], ['system', 7]])
  assert.deepEqual(at10.upcoming, [])

  // After window ending at 60000ms: advances to 60s, NEVER backwards to system-0 at 3000ms.
  assert.equal(FnPlaybackSync.nextPlaybackStartSec(files, ['mic', 'system'], 60000), 60)
  assert.equal(FnPlaybackSync.nextPlaybackStartSec(files, ['mic', 'system'], 90000), null)

  // Seeking into a gap jumps forward to the earliest next segment.
  const gapped = [
    { track: 'mic', seq: 0, startOffsetMs: 500, durationMs: 5000, url: 'file:///mic-0.webm' },
    { track: 'mic', seq: 1, startOffsetMs: 20000, durationMs: 5000, url: 'file:///mic-1.webm' },
  ]
  const fromZero = FnPlaybackSync.planPlaybackWindow(gapped, ['mic'], 0)
  assert.equal(fromZero.targetSec, 0.5)
  assert.equal(fromZero.active[0].offsetSec, 0)
  const inGap = FnPlaybackSync.planPlaybackWindow(gapped, ['mic'], 10)
  assert.equal(inGap.targetSec, 20)
})

// ── F-29: Whisper model pinned to exact commit SHA ────────────────────────────
test('F-29: transcriber.js pins Whisper model to a verified 40-char commit SHA', () => {
  const transcriber = read('renderer/transcriber.js')
  assert.match(transcriber, /const MODEL_ID = 'onnx-community\/whisper-base\.en'/)
  assert.match(transcriber, /const MODEL_REVISION = '[0-9a-f]{40}'/)
  assert.match(transcriber, /revision:\s*MODEL_REVISION/)
})

// ── CC-4: release-macos.yml hardening ─────────────────────────────────────────
test('CC-4: release-macos.yml isolates contents:write, pins actions to 40-char SHAs, and avoids shell secret interpolation', () => {
  const yml = read('.github/workflows/release-macos.yml')
  // Top-level permissions must be read-only.
  const beforeJobs = yml.slice(0, yml.indexOf('\njobs:'))
  assert.match(beforeJobs, /permissions:\n\s+contents: read/)
  assert.doesNotMatch(beforeJobs, /contents: write/)

  // contents: write appears only in the publish job.
  const buildSection = yml.slice(yml.indexOf('\n  build:'), yml.indexOf('\n  publish:'))
  const publishSection = yml.slice(yml.indexOf('\n  publish:'))
  assert.doesNotMatch(buildSection, /contents: write/)
  assert.match(publishSection, /permissions:\n\s+contents: write/)

  // Every external uses: line is pinned to a 40-char hex SHA with a version comment
  // (local ./.github/workflows/ reusable calls are implicitly pinned to github.sha).
  const usesLines = yml.match(/^\s*-?\s*uses:\s*.+$/gm) || []
  assert.ok(usesLines.length >= 4)
  for (const line of usesLines) {
    if (/uses:\s*\.\/\.github\/workflows\//.test(line)) continue
    assert.match(line, /@[0-9a-f]{40}\s+#\s*v\d+/, `action must be SHA-pinned: ${line.trim()}`)
  }

  // Every actions/checkout sets persist-credentials: false.
  const checkoutBlocks = yml.split(/uses:\s*actions\/checkout@/).slice(1)
  assert.ok(checkoutBlocks.length >= 2)
  for (const block of checkoutBlocks) {
    assert.match(block.slice(0, 160), /persist-credentials:\s*false/)
  }

  // Signing secrets use env + umask 077 + printf, never direct ${{ secrets.* }} inside run:.
  assert.match(yml, /umask 077\n\s+printf '%s' "\$MAC_CERT_P12_BASE64"/)
  assert.match(yml, /printf '%s' "\$APPLE_API_KEY_BASE64"/)
  assert.doesNotMatch(yml, /echo\s+["']?\$\{\{\s*secrets\./)
})
