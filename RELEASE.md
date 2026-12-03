# macOS recorder release

This repository ships macOS only. Windows ships separately from `fecktk1/forgenotes-recorder`.

## Version 0.18.0

Record video, as on Windows 1.7.0 (fecktk1/forgenotes-recorder#51). The server is unchanged and shared: video parts and upload-file track `video` (fecktk1/social-os#943), the mp4 and its key frames (#944), notes that wait for the frames (#945). Plan feature `screen_video`, Pro and up.

- **Record video of online calls** in Settings > Recording, off unless turned on, shown to a signed-in account whose plan has it (or whose plan cannot be read: the server then refuses video parts, never the audio). At Start a picker shows each window and screen with a picture, this app's own windows left out. Cancel does not start; "Record without video" starts audio only.
- macOS Screen Recording permission: until it is granted the picker lists nothing and says where to grant it (System Settings > Privacy & Security > Screen & System Audio Recording, with a button to that pane) and that the app must reopen. "Record without video" always works.
- The video is asked for on its own (getDisplayMedia, video only), after the microphone. The call-audio request and its answer (native loopback on macOS 14.2+, BlackHole before) are unchanged, and are never mixed with a screen source. Main grants only the person's pick: no pick, a pick that is gone, or no permission, and the recording has no video and says so.
- The pick is a third track beside the microphone and the call audio: the same one-minute segments, the same local copy and recovery, uploaded after the audio as track `video` (720p at most, 10 fps, about 600 kbit/s, VP9). A window that closes stops the video and the audio carries on. A video part the server refuses, that will not upload, or that is damaged on disk drops the rest of the video, never the meeting.
- Shared file `renderer/screen-video.js` (identical to Windows; `scripts/test-screen-video.cjs`). On a real screen: `npm run test:screen-video` (as the Mac is, and with `FORGENOTES_FAKE_SCREEN_ACCESS=denied`, a development-only override).

Notes for the GitHub release (paste-ready):
```
ForgeNotes Recorder 0.18.0 for macOS
- Record video of an online call (Pro and up): turn on Record video of online calls in Settings, press Start and pick the call's window or a screen. Only what you pick is recorded, with the audio, and the meeting page shows the video next to the transcript.
- Off unless you turn it on. macOS asks for Screen Recording permission once; the picker says where to allow it. If the window you picked has closed, ForgeNotes records audio only and says so.
```

## Version 0.17.0

One release with Mute my microphone (below) and the live captions fixes (pull request 55, stacked on it).

Live captions:

- No words for what is not speech: bracketed labels such as "[Music]" or "(upbeat music)" are left out, a chunk that is only "you", "Thank you." or one word over and over is dropped, silence is not transcribed, and a chunk Whisper itself judges not to be speech (no-speech probability over 0.6, average log-probability under -1, read from its output) is dropped.
- More of what was said: the first words of a recording are kept while the model loads, each chunk ends at a quiet moment so words are not cut in two, and Pause captions what was said up to it. On the speech check (Windows text to speech, RTX 5090) the word error rate went from 18.6% to 10.2%; all remaining errors are numbers written as numerals.
- Turned off, captions can be turned back on: **Live captions while recording** in Settings > Recording, and Turn off during a recording says where it is. Turned off, a recording shows no panel and the floating bar no Captions button.
- Muted with no call audio, the panel says "muted, nothing to caption"; muted with call audio, the captions hear only the call.
- Unavailable (said in the panel, nothing downloaded) when WebGPU has no graphics adapter or only a software one.
- A chunk still being transcribed at Stop no longer shows up in the next recording.
- tar and the other packages only onnxruntime-node installs are left out of the app (0.16.0 carried tar 7.5.22 as dead code).

Mute my microphone:

- **Mute my microphone** for Online call recordings: the call audio keeps recording while nothing from your microphone is saved. In the window, the menu bar popover and the floating bar, one click either way, and ⌃⌥M (Control+Option+M) from any app during a call recording. Settings > Microphone chooses ⌃⌥M, ⌃⌥⌘M or Off; the app never switches by itself. Every surface says "Microphone muted. Call audio is still recording." ("Nothing is being recorded." when the call audio could not be captured).
- **Start with my microphone muted** in Settings > Microphone (off by default), for every Online call recording, calendar ones included.
- In person recordings have no mute (Pause is there for that).
- The floating bar shows the meeting's title again during an Online call, and steps aside (hidden, not moved) while the popover is open over it. After Stop, a recording with no call audio says how long the microphone was muted, or that nothing was recorded. Before Start, the muted line promises call audio only when the device check has it.
- The window opens at 860 x 680 and is never less than 680 high, so the record pane shows its controls, the muted sentence, call-audio guidance and three lines of captions at once; a window saved smaller is raised at launch. Settings captions take a second line instead of being cut. With live captions on, the floating bar widens so a title such as "Untitled meeting" still shows whole. While call audio is still starting or being checked, the muted line makes no claim about it.
- Popover and bar polish: meeting titles have the row (Record is a normal button), recent recordings say their day, the line kept before Start is one line, the floating bar grows for a meeting title (up to 640 px, on its left), and captions under the bar start at a sentence or a whole word. Settings captions never leave a word alone on their last line.
- Muting or unmuting never moves a button: the popover keeps room for the muted sentence during a call, and Mute and Pause keep one width whatever they say. The floating bar is a little wider, and its label is said whole or not at all. While muted with no call audio, no warning says the microphone is being recorded. The sign-in screen never mentions starting muted.
- The microphone track is disabled, not closed: it records digital silence on the recording's clock, and both tracks start a new segment at each mute and unmute. Stop on silence listens to the call while muted and stands still when muted with no call audio.
- The muted stretches are kept with the recording (they survive a crash) and sent as `mic_muted_spans` with finalize, `[]` when never muted. No other request changes.
- New shared file `renderer/mic-mute.js` (tested by `scripts/test-mic-mute.cjs`, and in the real app by `scripts/test-mute-runtime.cjs`).

Notes for the GitHub release (paste-ready):

```
ForgeNotes Recorder 0.17.0 for Mac

- Mute your microphone during an online call: the call audio keeps recording and nothing from your microphone is saved. Use the Mute button in the window, the menu bar or the floating bar, or press ⌃⌥M from any app.
- Optional: start every online call with your microphone muted. Turn it on in Settings > Microphone.
- Live captions leave out music, silence and the words Whisper invents for them, keep the first words and the words before Pause, and can be turned back on in Settings > Recording.
```

## Version 0.16.0

Meeting reminders from your calendar. For people whose calendar is connected in ForgeNotes on the web (calendar sync is part of Pro); without it the app behaves as before.

- **A reminder a minute before a meeting with other people.** A notification says "<title> is starting. Record?". Record, or a click on the notification, brings ForgeNotes forward and starts recording on this Mac in the Online call setup, with the meeting's title. Never for a declined meeting, an all-day event or one with nobody else invited, never twice for one meeting, and never while a recording is running.
- **Start recording automatically when a meeting begins** (Settings, off unless chosen): a meeting you accepted or organise starts recording at its start time, the spoken announcement plays as usual, and a notification says it started. One not answered yet gets the reminder instead.
- **The next meetings in the menu bar popover**, each with Record.
- Settings, Calendar: both switches. Turning reminders off stops the app asking for meetings at all.

Checked on a Windows PC only: `npm test` (with the new `test-calendar-schedule.cjs` and `test-calendar-reminders.cjs`), `npm run verify`, and in Electron on Windows `test:layout` and `test:surfaces` (which now also runs `test-calendar-ui.cjs`: the popover list, a reminder answered, the popover's Record, a recording started by itself, Settings, signing out, with a stand-in server and notifications read by the test). Not checked on a Mac yet: a real notification and its Record button (alert style and banner style), the popover and Settings with macOS fonts and glass, and a recording started by itself on the native call-audio path, including the first macOS permission window.

## Version 0.14.0

The app around the recorder was rebuilt (#46); capture, checkpoints and upload are unchanged.

- **One app, three surfaces.** A recordings window (the list by day on the sidebar's glass, one pane beside it), a menu bar icon with a popover to start and stop, and a bar that floats over the call while a recording runs.
- **Follows macOS.** Light or dark from the system, the system font and controls, a real application menu with **Check for Updates…** and Settings… (⌘,), the system's context menu for a recording.
- **Closing the window hides it**; the recording carries on and the app stays in the menu bar and the Dock. Quit still asks before ending a recording.
- **Follows your devices.** A headset plugged in or a new system input shows up without pressing anything.
- An uploaded recording opens on the web from its pane. Only one copy of the app runs at a time.

Checked before release: every suite on a Mac (macOS 27.2, arm64), including `test:recorder-ui` for a current macOS (18 steps) and for macOS 13, plus the two new suites `test:layout` and `test:surfaces`. Not checked by a person before publication: the sidebar, popover and bar glass on screen, a click on the menu bar icon, physical microphone and call-audio capture on the signed build, and an update from an installed 0.13.1. Run [SECURITY_RELEASE_QA.md](SECURITY_RELEASE_QA.md) on the published build.

## September 8, 2026 delivery

[macOS v0.10.1](https://github.com/fecktk1/forgenotes-recorder-mac/releases/tag/v0.10.1) is published from `e0f732a7f6f73c43b27977a17bea651294f44ef1`. Native workflow run `34260279878` passed universal packaging, Developer ID signing, Apple notarization, Gatekeeper/stapling and updater-asset checks. The maintainer confirmed successful physical capture, sleep/wake, upload/retry, install/update and captions/model-loading checks. Exact device/OS details were not recorded.

This is a signed/notarized **GitHub distribution**, not a Mac App Store submission. Nothing needs uploading to App Store Connect for this release. The DMG, ZIP, blockmaps, DMG checksum and `latest-mac.yml` are public.

Install `ForgeNotes-Recorder.dmg`, drag the app to Applications, eject the DMG and open the app. Approve microphone permission. macOS 12 or newer is supported, on Apple Silicon or 64-bit Intel. Online-call audio uses the README's BlackHole 2ch and Multi-Output Device setup. Existing installations receive the updater feed; updates apply on quit. See [INTERNAL_INSTALL.md](INTERNAL_INSTALL.md).

## Prepare a future version

Make changes in this repository on a branch from current `main`. Bump `package.json` and `package-lock.json` together to a **new, unused version**, then review and merge. Do not move an existing distributed tag or rebuild over v0.10.1.

The GitHub workflow uses these existing secret names: `FORGENOTES_SUPABASE_ANON_KEY`, `MAC_CERT_P12_BASE64`, `MAC_CERT_P12_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, and `APPLE_TEAM_ID`. Keep secret values out of source and logs.

Only after merging a new package version, run:

```sh
gh workflow run release-macos.yml --repo fecktk1/forgenotes-recorder-mac --ref main -f draft=true
gh run list --repo fecktk1/forgenotes-recorder-mac --workflow release-macos.yml --limit 5
# Replace RUN_ID with that run's ID:
gh run watch RUN_ID --repo fecktk1/forgenotes-recorder-mac --exit-status
```

Manual dispatch defaults to a draft and creates `v<package.json version>` at the workflow commit. A tag push publishes immediately; do not use both triggers. Inspect a failed or partial run before retrying.

The Mac runner imports the Developer ID certificate into a temporary keychain, builds the universal app, submits to Apple's notarization service and verifies trust. Do not distribute an unsigned fallback if signing or notarization fails. A Mac App Store launch would require a separate MAS build/provisioning/submission workflow, which this repository does not implement.

The draft must contain `ForgeNotes-Recorder.dmg`, its checksum, `ForgeNotes-Recorder.zip`, `latest-mac.yml` and generated blockmaps. The ZIP and YAML are required for automatic updates; a DMG alone is insufficient. Complete [SECURITY_RELEASE_QA.md](SECURITY_RELEASE_QA.md) on the exact artifacts, including physical microphone capture, call-audio capture on both paths (native on macOS 14.2 or newer, including the first-run permission window; BlackHole on macOS 12.0 to 14.1 or with the setting) and captions. Then replace VERSION with the new package version:

```sh
gh release edit vVERSION --repo fecktk1/forgenotes-recorder-mac --draft=false --latest
gh release view vVERSION --repo fecktk1/forgenotes-recorder-mac
```

## Build locally on a Mac without publication

```sh
git fetch origin
git switch main
git pull --ff-only
nvm use
npm ci
npm run verify
npm test
npm run test:media-runtime
npm run test:capture-runtime
npm run test:recorder-ui
npm run dist:mac
```

Use the repository's Node version and existing Developer ID credentials. Signed local builds need the certificate/private key or `CSC_LINK`/`CSC_KEY_PASSWORD`, public anon configuration, and notarization variables `APPLE_API_KEY` (path to the private `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` and `APPLE_TEAM_ID`. `dist:mac` uses `--publish never`. `dist:mac:unsigned` is only for development.

Verify the installed release:

```sh
spctl --assess -vvv --type exec "/Applications/ForgeNotes Recorder.app"
codesign -dv --verbose=4 "/Applications/ForgeNotes Recorder.app" 2>&1 | grep -E 'Authority|TeamIdentifier'
```

Expect `Notarized Developer ID` and team `X36AQ2X3XN`. Test room/online capture, pause/resume, checkpoint recovery, local playback, tags, captions/model loading, upload and local retention. Confirm an existing installation updates to the new version. Native CI, Apple notarization and physical-device results are separate checks.
