// Runtime test of Record video with the real app (main.js and the renderer), a fake microphone,
// a throwaway userData folder and the REAL screens and windows of this Mac (desktopCapturer).
//   - Record video on (an Online call, a paid plan): Start opens the picker; Cancel does not start.
//   - A pick that is gone when the capture starts is refused: no video, never a stand-in screen.
//   - Screen Recording permission not granted (to Electron, or to the app that launched it):
//     the picker lists nothing, says where to grant it, and "Record without video" records
//     the audio as always.
//   - Granted: the windows and screens are listed with pictures, without this app's own
//     window; the pick is recorded as a third track beside the audio, cut into the same
//     segments (one rotation is waited for), each part a webm the size the settings ask for.
// Needs ffprobe on the PATH for the granted run. Uploading is the server's test.
//   npm run test:screen-video   (both: as this Mac is, and with FORGENOTES_FAKE_SCREEN_ACCESS=denied)
const { app, BrowserWindow, systemPreferences } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const userData = path.join(os.tmpdir(), 'forgenotes-screen-video-test')
fs.rmSync(userData, { recursive: true, force: true })
fs.mkdirSync(userData, { recursive: true })
app.setPath('userData', userData)
fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ supabaseUrl: '', supabaseAnonKey: '', forgenotesHost: '' }))
fs.writeFileSync(path.join(userData, 'tray-notice-shown'), '1')
process.env.FORGENOTES_FAKE_MACOS_VERSION = process.env.FORGENOTES_FAKE_MACOS_VERSION || '15.5'

app.commandLine.appendSwitch('use-fake-device-for-media-stream')
// No use-fake-ui-for-media-stream: it answers getDisplayMedia itself, past main's handler.
app.commandLine.appendSwitch('mute-audio')
app.on('browser-window-created', (_event, window) => window.webContents.setBackgroundThrottling(false))

const timeout = setTimeout(() => { console.error('Screen video runtime test timed out'); finish(1) }, 240000)
function finish(code) {
  clearTimeout(timeout)
  for (const window of BrowserWindow.getAllWindows()) window.destroy()
  app.exit(code)
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(label, check, ms = 15000) {
  const deadline = Date.now() + ms
  for (;;) {
    try { const value = await check(); if (value) return value } catch { /* not yet */ }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await delay(200)
  }
}

require('../main.js')

app.whenReady().then(async () => {
  let win
  for (let i = 0; i < 200 && !win; i++) { [win] = BrowserWindow.getAllWindows(); if (!win) await delay(50) }
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r))
  const run = (js) => win.webContents.executeJavaScript(js, true)
  const visible = (id) => run(`!document.getElementById(${JSON.stringify(id)}).classList.contains('hidden')`)
  const recordings = () => (typeof global.__forgenotesRecDir === 'function' && global.__forgenotesRecDir()) || path.join(userData, 'recordings')
  const newest = () => fs.readdirSync(recordings()).sort().pop()
  const readMeta = (dir) => JSON.parse(fs.readFileSync(path.join(recordings(), dir, 'meta.json'), 'utf8'))

  await run(`localStorage.setItem('forgenotes_capture_profile', 'remote_dual_track'); localStorage.setItem('fn_announce_recording', 'false');
    localStorage.setItem('fn_live_captions', 'off'); localStorage.setItem('fn_seen_intro', '1'); localStorage.setItem('fn_system_audio_pref', 'blackhole');
    localStorage.setItem('forgenotes_screen_video', 'on'); true`)
  win.webContents.reload()
  await new Promise((r) => win.webContents.once('did-finish-load', r))
  await until('the sign-in view', () => visible('login-view'))
  await run(`document.getElementById('local-record-btn').click(); true`)
  await until('the device check', () => run(`document.getElementById('pf-mic') && !/Checking/.test(document.getElementById('pf-mic').textContent)`))
  if (await run(`Boolean(document.getElementById('first-run-dismiss')) && !document.getElementById('first-run').classList.contains('hidden')`)) await run(`document.getElementById('first-run-dismiss').click(); true`)
  // Recording locally has no account, so no plan to read: stand in for a paid account's answer.
  await run(`screenVideoPlan = true; document.getElementById('screen-video').checked = true; true`)
  const access = process.env.FORGENOTES_FAKE_SCREEN_ACCESS || systemPreferences.getMediaAccessStatus('screen')
  console.log(`  ..  Screen Recording permission: ${access}`)

  // Cancel does not start a recording.
  await run(`document.getElementById('start-btn').click(); true`)
  await until('the picker', () => visible('screen-picker'))
  await delay(1500)
  await run(`document.getElementById('screen-picker-cancel').click(); true`)
  await delay(500)
  assert.equal(await visible('stop-btn'), false, 'Cancel did not start a recording')
  assert.equal(await visible('screen-picker'), false)
  console.log('  ok  Cancel does not start')

  // A pick that is gone is refused, and never stood in for by a screen.
  const gone = await run(`(async () => {
    await window.desktop.chooseScreenSource('window:999999:0')
    let opened = false
    try { const d = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }); opened = true; d.getTracks().forEach((t) => t.stop()) } catch {}
    return { opened, grant: await window.desktop.screenGrant() }
  })()`)
  assert.deepEqual(gone, { opened: false, grant: { chosen: true, honoured: false } })
  // Nothing picked: refused too.
  const none = await run(`navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).then((d) => { d.getTracks().forEach((t) => t.stop()); return true }, () => false)`)
  assert.equal(none, false, 'no pick, no video')
  console.log('  ok  only the pick is ever granted')

  if (access !== 'granted') {
    await run(`document.getElementById('start-btn').click(); true`)
    await until('the permission line', () => visible('screen-picker-access'))
    const line = await run(`document.getElementById('screen-picker-access').textContent`)
    assert.match(line, /System Settings > Privacy & Security > Screen & System Audio Recording/)
    assert.match(line, /reopen/)
    assert.equal(await visible('screen-picker-settings'), true, 'a button to the pane')
    assert.equal(await run(`document.querySelectorAll('#screen-picker-list .screen-tile').length`), 0)
    console.log(`  ok  the picker says: ${line}`)
    await run(`document.getElementById('screen-picker-audio').click(); true`)
    await until('recording to start', () => visible('stop-btn'))
    assert.equal(await visible('cap-video'), false, 'no video line')
    await delay(4000)
    await run(`document.getElementById('stop-btn').click(); true`)
    await until('the recording saved', () => visible('start-btn'), 30000)
    console.log('  ..  status:', await run(`document.getElementById('status') ? document.getElementById('status').textContent : ''`))
    const dir = await until('the recording folder', () => fs.existsSync(recordings()) && newest(), 20000)
    const meta = await until('the segments on disk', () => { const m = readMeta(dir); return m.segments.some((s) => s.track === 'mic') && m }, 20000)
    assert.ok(!meta.segments.some((s) => s.track === 'video'), 'audio only')
    assert.equal(meta.video, undefined)
    console.log('  ok  "Record without video" records the audio as always')
    console.log('Screen video runtime test passed (permission not granted: the granted path was not run).')
    finish(0)
    return
  }

  await run(`document.getElementById('start-btn').click(); true`)
  await until('the sources', () => run(`document.querySelectorAll('#screen-picker-list .screen-tile').length > 0`))
  const names = await run(`[...document.querySelectorAll('#screen-picker-list .screen-tile span')].map((s) => s.textContent)`)
  assert.ok(!names.includes(win.getTitle()), 'the app’s own window is not offered')
  assert.ok(!names.includes('ForgeNotes Recorder'), 'nor the menu bar item, or any window named after the app')
  const picked = await run(`(() => { const tiles = [...document.querySelectorAll('#screen-picker-list .screen-tile')];
    const tile = tiles.find((t) => /screen|display/i.test(t.textContent)) || tiles[tiles.length - 1]; tile.click(); return tile.textContent })()`)
  await until('recording to start', () => visible('stop-btn'))
  assert.equal(await run(`document.getElementById('cap-video').textContent`), `Recording video: ${picked}`)
  console.log(`  ..  recording video of "${picked}"`)

  // Past one rotation (60 s), then Stop.
  await delay(66000)
  await run(`document.getElementById('stop-btn').click(); true`)
  await until('the recording to be saved', () => visible('start-btn'), 30000)
  const dir = await until('the recording folder', () => fs.existsSync(recordings()) && newest(), 20000)
  await until('the last segments on disk', () => {
    const m = readMeta(dir)
    return ['mic', 'video'].every((t) => m.segments.some((s) => s.track === t && s.seq === 1)) && m
  }, 20000)
  const meta = readMeta(dir)
  const byTrack = (t) => meta.segments.filter((s) => s.track === t).sort((a, b) => a.seq - b.seq)
  const video = byTrack('video')
  console.log('  ..  segments:', meta.segments.map((s) => `${s.track}${s.seq}@${s.startOffsetMs}+${s.durationMs}`).join(' '))
  assert.ok(byTrack('mic').length >= 2, 'the microphone rotated')
  assert.equal(video.length, byTrack('mic').length, 'one video part per audio segment')
  for (let i = 0; i < video.length; i++) {
    assert.equal(video[i].seq, i)
    assert.ok(Math.abs(video[i].startOffsetMs - byTrack('mic')[i].startOffsetMs) < 1500, 'cut at the same moments as the audio')
  }
  assert.deepEqual(meta.video, { name: picked })
  for (const part of video) {
    const file = path.join(recordings(), dir, `video-${String(part.seq).padStart(4, '0')}.webm`)
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }))
    const stream = probe.streams.find((s) => s.codec_type === 'video')
    assert.ok(stream, `part ${part.seq} has a video stream`)
    assert.ok(['vp9', 'vp8'].includes(stream.codec_name), stream.codec_name)
    assert.ok(stream.width <= 1280 && stream.height <= 720, `${stream.width}x${stream.height}`)
    const bytes = fs.statSync(file).size
    const seconds = part.durationMs / 1000
    console.log(`  ..  video part ${part.seq}: ${stream.codec_name} ${stream.width}x${stream.height}, ${seconds.toFixed(1)} s, ${(bytes / 1e6).toFixed(2)} MB (${Math.round(bytes * 8 / seconds / 1000)} kbit/s)`)
    assert.ok(bytes * 8 / Math.max(1, seconds) < 1_500_000, 'about the bit rate asked for')
  }
  console.log('Screen video runtime test passed.')
  finish(0)
}).catch((e) => {
  console.error(e)
  finish(1)
})
