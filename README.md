# ForgeNotes Recorder (macOS)

Supports two recording setups. **Online call** captures your microphone and the call audio (the
other participants) as separate tracks. **In person / room** captures one room microphone and
tells ForgeNotes to separate speakers during transcription.

This repository is the macOS recorder. How it captures call audio depends on the version of
macOS, and it uses exactly one of the two ways for a recording:

| macOS | Call audio | What the user installs |
| --- | --- | --- |
| 14.2 and later (Sonoma 14.2+, Sequoia, 26, 27) | Recorded by macOS itself (a Core Audio tap) | Nothing. macOS asks for permission once. |
| 12.0 to 14.1 | The **BlackHole 2ch** virtual audio device | BlackHole 2ch, plus a Multi-Output Device |

Neither way records the screen, and the app never asks for the Screen Recording permission.

## Requirements

- macOS 12 Monterey or newer
- Apple Silicon or 64-bit Intel Mac
- Node.js 24 for development and release builds
- BlackHole 2ch for capturing call audio, on macOS 12.0 to 14.1 only

## Installation

The distributed DMG is signed with a Developer ID Application certificate (team
`X36AQ2X3XN`) and notarized by Apple, so it opens normally: drag to Applications and
launch. No quarantine command, no right-click → Open. See
[INTERNAL_INSTALL.md](INTERNAL_INSTALL.md) for installation and verification steps.

Installed copies update themselves — see [Updates](#updates).

## Recording setups

Choose **In person / room** when one microphone is capturing everyone nearby. Call audio is not
recorded in this mode and nothing needs setting up for it. Put the microphone near the center of
the room and verify the live level meter before recording.

Choose **Online call** for Zoom, Meet, Discord, and similar calls. See
[Call audio](#call-audio) for the one-time step your version of macOS needs.

With **Announce recording aloud** on (the default), the app plays a recorded voice saying “This meeting
is being recorded.” once through the Mac's default audio output right after capture starts. Pick the
voice under the checkbox; **Preview** plays it. It is not injected into the call: remote participants
only hear it if your speakers are on. Resuming from pause does not repeat it.

The clips are pre-rendered files in `renderer/announce/` (made with Kokoro-82M, Apache-2.0), listed in
`renderer/announce/voices.json` together with the default voice. To change the voices, edit that file and
add or remove the matching `<id>.mp3`; `npm run verify` checks the list against the files. No system
speech voice is used.

## Call audio

The app shows the controls for the way your Mac uses and hides the other one's. The device check
at the top of the recorder says which it is and whether it is ready.

### macOS 14.2 and later: one permission, nothing to install

1. Choose **Online call**. Under **Device check**, the **Call audio** line says one step is left.
2. Click **Allow call audio**. macOS shows a window asking whether ForgeNotes Recorder may record
   this computer's audio. Choose **Allow**.
3. The **Call audio** line changes to **Ready**. That is all: no driver, no Audio MIDI Setup, and
   you keep hearing the call through whatever speakers or headphones you already use.

Nothing is recorded by this step. Call audio is only captured between **Start recording** and
**Stop and save**.

If you chose **Don't Allow**, or the line says macOS is not letting ForgeNotes record call audio:
open **System Settings → Privacy & Security → Screen & System Audio Recording**, and under
**System Audio Recording Only** turn on **ForgeNotes Recorder**. (The **Open System Settings**
button in the app goes straight there.) If macOS asks to quit and reopen the app, accept;
otherwise click **Re-check**.

During a recording the **Call audio** meter moves when anyone on the call speaks. The app tells
you while the meeting is still running if call audio is not arriving, and it reconnects by itself
when you switch speakers or headphones. Things to know:

- **Sound output.** macOS hands over what plays through the Mac's current sound output
  (**System Settings → Sound → Output**). A meeting app set to play through a different device
  than the Mac's output is not heard. In the meeting app's audio settings, leave the speaker on
  the system default (in Zoom: "Same as System").
- **Bluetooth headsets.** Using a Bluetooth headset's own microphone puts the headset into call
  mode: sound quality drops, and on some headsets the microphone or the call audio goes silent.
  The device check warns when the chosen microphone looks like one. The Mac's built-in
  microphone with the headset kept for listening records more reliably.
- **Laptop speakers.** Without headphones, the microphone also hears the call from the speakers,
  so the other participants are in both tracks. See [Echo](#echo-on-laptop-speakers).
- **The recording announcement** is played by the app through the Mac's sound output, so it is
  in the call-audio track as well.

To keep using BlackHole on a Mac that does not need it, set **Call audio capture** to
**BlackHole driver**. The app then uses only BlackHole.

### macOS 12.0 to 14.1: BlackHole

These versions of macOS cannot hand call audio to an app, so a virtual audio device carries it.
BlackHole is a separate, free product that you install yourself; it is not part of ForgeNotes
Recorder.

1. Install BlackHole:

   ```sh
   brew install blackhole-2ch
   ```

2. Open **Audio MIDI Setup** and create a **Multi-Output Device**.
3. Select both your normal speakers/headphones and **BlackHole 2ch**.
4. Set the Mac's sound output (or the meeting app's speaker) to that Multi-Output Device.
5. Leave your Mac's sound **input** on your real microphone, not BlackHole. In the recorder,
   **Microphone** is the microphone you speak into and the call-audio source is BlackHole 2ch,
   which the recorder selects automatically.

The recorder's **You** and **Call audio** meters confirm that both tracks are receiving audio. If
the sound output is switched away from the Multi-Output Device during a recording, call audio
stops arriving; the app says so. The two must be different inputs: when the microphone would open
the call-audio input, the recorder starts on another microphone, the device check flags it, and
Start records that input once, as the microphone, instead of the same audio twice.

### Echo on laptop speakers

Both tracks are recorded without echo cancellation. On speakers, the call is therefore recorded
twice: cleanly in the call-audio track and, a little later and quieter, in the microphone track.
The recorder does not remove this. To see how much there is in a recording:

```sh
npm run analyze:recording                 # the newest recording on this Mac
npm run analyze:recording -- <folder>     # a recording folder ("Open folder" in the app)
```

It prints, per track, whether it is silent, and for the microphone track the delay and level of
the call audio found in it. With headphones it reports none. It only reads the files.

## Mute my microphone

For an **Online call**, where the app records two tracks: your microphone and the call audio. Mute stops your microphone being recorded while the call audio carries on, for someone who listens without speaking: a phone call or a person in the room stays out of the meeting.

- **Mute microphone** is under the record button, in the menu bar popover and in the bar that floats over the call. One click mutes, one click unmutes. Before Start it chooses whether the recording starts muted. **⌃⌥M (Control+Option+M)** mutes and unmutes from any app while a call is being recorded. Settings > Microphone chooses the shortcut: ⌃⌥M, ⌃⌥⌘M, or Off. The app never switches to the other keys by itself. macOS cannot tell an app when another app takes the same keys, so if the shortcut does nothing, choose the other one. The shortcut is held only during a call recording.
- While muted, the window, the floating bar, the popover and the menu bar (the timer reads "Muted") say "Microphone muted. Call audio is still recording." If the call audio could not be captured, they say "Microphone muted. Nothing is being recorded." Mute stays available then, and the app never unmutes by itself.
- **Start with my microphone muted** (Settings > Microphone, off by default) applies to every Online call recording however it starts, the calendar's included. Nothing else is remembered: each recording starts from that setting.
- In person recordings have one microphone and nothing else, so there is no Mute: use Pause.
- How it works: the microphone track is disabled, not closed (macOS keeps the orange microphone light on). It goes on delivering digital silence on the recording's clock, so the microphone keeps its segments and uploads, aligned with the call audio. Both tracks start a new segment at each mute and unmute, so a muted stretch is encoded on its own and decodes to digital silence. Stop on silence leaves the muted microphone out and listens to the call; muted with no call audio, its timer stands still. The spoken announcement is unchanged. A microphone reopened during the recording (a headset plugged in or out) stays muted.
- The muted stretches are kept in `meta.json` (`micMutedSpans`) as they happen, so a recording recovered after a crash keeps them, and the upload sends them with finalize as `mic_muted_spans`: `[{ start_ms, end_ms }]` on the recording's clock from its start, `[]` when never muted.

## Quick notes

A personal note (a thought, an idea) that belongs to no meeting. Press **Control+Option+N** from any app, type, and press Enter. Shift+Enter is a new line, Escape puts the panel away with the text still in it. New Note is also in the menu bar popover, the menu bar menu and the File menu.

- The note is written to this computer first (`notes-outbox.json` in the app data folder) and uploaded after, so it is never lost to a dropped connection, being signed out or a quit. It is removed from this computer only when the server has it.
- A note written while signed in is uploaded only to that account. A note written while signed out is uploaded to the account that signs in next.
- Change the shortcut, or turn it off, in Settings under Quick notes: press Change, then the keys (a modifier other than Shift alone, with a letter, a number or a function key). If another app already holds the shortcut, ForgeNotes says so and keeps the one it had. With the usual shortcut, it takes its second choice when the first is held, and the menus show which one it got.
- Notes are private to the account and are read at notes.thecontentforge.io under Notes.

## Meeting reminders

When your Google or Outlook calendar is connected in ForgeNotes on the web (calendar sync is part of Pro), the app reminds you about meetings on this Mac. Nobody else is involved and nothing is added to the call: the recording is made on this Mac, as with Start.

- A minute before a meeting with at least one other person, a notification asks "<title> is starting. Record?". Record (shown when notifications from ForgeNotes Recorder are set to Alerts in System Settings, Notifications) or a click on the notification starts recording in the Online call setup, titled after the meeting, with Source set from a Zoom or Google Meet link.
- No reminder for a declined meeting, an all-day event, an event with nobody else invited, a meeting already recorded, or while a recording is running. Each meeting is reminded about once; one moved to another time is reminded about again.
- With **Start recording automatically when a meeting begins** on (Settings, Calendar; off unless chosen), a meeting you accepted or organise starts recording at its start time without a click, the announcement plays as it does for any recording, and a notification says it started. Never when signed out.
- The next three meetings are in the menu bar popover, each with Record.
- The app asks ForgeNotes for the next day's meetings every five minutes while signed in, when it comes forward and when the Mac wakes. A failed request is tried again later, waiting longer each time. Turning **Meeting reminders from your calendar** off stops this. The choices are kept in `calendar-reminders.json` in the app data folder.

Which meeting and when is decided in `calendar-schedule.js` (no Electron, tested by `scripts/test-calendar-schedule.cjs`); `calendar-reminders.js` runs it in the main process.

## Development

```sh
nvm use
npm ci
cp config.example.json config.json
# Put only the PUBLIC Supabase publishable key (sb_publishable_…) in config.json.
npm start
```

To see what a Mac on macOS 12.0 to 14.1 sees (the BlackHole path) on a newer Mac, start an
unpackaged run with `FORGENOTES_FAKE_MACOS_VERSION=13.6 npm start`. The variable is ignored in a
packaged app.

### Tests

```sh
npm run verify                # syntax and capture contracts
npm test                      # recording store, capture clock, stop on silence, input guard; call-audio path choice, silence and echo maths, wording
npm run test:media-runtime    # in Electron: recording, and the call-audio measurements on recorded audio
npm run test:capture-runtime  # in Electron: a sleep left out of the recording's length, stop on silence
npm run test:recorder-ui      # in Electron: the real window on both paths, with stand-in capture streams
```

None of these opens a real capture, so none of them can make macOS show a permission window.
Whether macOS actually hands over call audio has to be checked by a person, on a built app:

```sh
# The built app reads config.json from inside itself. Without one it shows "Setup needed".
export FORGENOTES_SUPABASE_ANON_KEY=sb_publishable_…   # or keep the key in config.json
npm run prepare:config
npm run pack:mac:dev
open "release/mac-arm64/ForgeNotes Recorder Dev.app"    # mac-x64 on an Intel Mac
```

`prepare:config` writes `config.json` with the project URL, the notes host and the public
publishable key, taken from `FORGENOTES_SUPABASE_ANON_KEY` or from an existing `config.json`. It
refuses anything that is not a publishable key (`sb_publishable_…`): a secret key or a legacy JWT
stops it. `config.json` is ignored by Git and is packed into the app, so the build signs in to
the same project as a release. Run it again after changing the key.

On a Mac with neither `FORGENOTES_SUPABASE_ANON_KEY` set nor a `config.json`, `prepare:config` stops
with an error and writes nothing, and the dev build then shows "Setup needed": it cannot sign in
or upload. **Record without signing in** still works in that build: recording, muting, playback
and the files on disk are the same, so everything that does not need the server can be checked.

`pack:mac:dev` builds an ad-hoc signed app with its own name and bundle identifier
(`ForgeNotes Recorder Dev`), so its permissions, recordings and sign-in stay separate from an
installed ForgeNotes Recorder. Run it from Finder or with `open`, not with `npm start`: macOS
attributes an unpackaged run to the terminal that started it, and the permission window then
names the terminal or does not appear at all. An ad-hoc build is a new app to macOS each time it
is rebuilt, so it asks again after every build.

To check that a built app declares both permission sentences and carries the audio entitlement on
the app and every helper (the release build runs this as part of `npm run verify:mac`):

```sh
bash scripts/verify-call-audio-bundle.sh "release/mac-arm64/ForgeNotes Recorder Dev.app"
```

Authentication is retained through Electron `safeStorage`. Use **Record locally** without signing in. **Stop and save** keeps audio on this device; the local library offers playback, folder access and optional **Upload & transcribe**. Auto-upload is opt-in. Successful uploads retain local copies until you discard them. Completed one-minute segments are checkpointed during capture; a crash can lose the current segment and an in-flight disk write.

**Stop a recording by itself** is off unless you choose a time (Never, 5, 10 or 20 minutes). It is the same setting as on the web: it is kept with your account and this app uses the last value it saw (signed out, it is kept on this Mac). When every captured track (microphone and call audio) has been quiet for that long minus a minute, the app asks “Still there?” with a chime, a notification, a bouncing Dock icon and the window title, and stops a minute later if nobody chooses **Keep recording**. Nothing is trimmed: the quiet part is kept and uploaded like the rest.

**Times.** A meeting's start and end are the recording's own (`started_at` / `ended_at`, kept in `meta.json`), however late it is uploaded. Segment offsets and durations, and the length sent at upload, count captured audio only: the recording's clock stops while paused and while the Mac sleeps. A sleep ends the current segment and waking starts a new one.

**This install's id.** Each upload also sends `device_id`: an opaque id made once and kept in `device-id.txt` in the app's data folder (`mac-` and a random UUID). ForgeNotes uses it only for "one live recording at a time per account", and only alongside the recording's own start; it is not sent for a recording whose start is unknown. When the file cannot be written, no id is sent.

## Reproducible internal build

The build refuses to package a missing, privileged or legacy JWT Supabase key. Set the public
publishable key in the environment (or provide a validated local `config.json`), then build:

```sh
export FORGENOTES_SUPABASE_ANON_KEY='sb_publishable_…'
npm ci
npm run dist:mac
```

This produces a universal `arm64` + `x86_64` application as `release/ForgeNotes-Recorder.dmg`
(for people installing by hand) and `release/ForgeNotes-Recorder.zip` plus
`release/latest-mac.yml` (which is what the auto-updater reads — Squirrel.Mac cannot update
from a DMG). The build command:

1. validates that the configured Supabase key is the publishable key (the project disabled its
   legacy JWT keys on 2026-10-21, and a build carrying one fails every sign-in);
2. packages and signs every Electron executable with the Developer ID certificate under
   Hardened Runtime, with the `com.apple.security.device.audio-input` entitlement (it covers the
   microphone, the BlackHole input and native call audio) and the two usage descriptions macOS
   shows in its permission windows (`NSMicrophoneUsageDescription`,
   `NSAudioCaptureUsageDescription`);
3. submits the app to Apple for notarization, then staples the ticket to the app and the DMG
   so a first launch works offline;
4. mounts the DMG read-only and asserts signature authority, team ID, Hardened Runtime,
   Gatekeeper acceptance, bundle ID, and universal architectures.

Signing needs the Developer ID certificate in your keychain. Notarization additionally needs
`APPLE_API_KEY` (path to the App Store Connect `.p8`), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`,
and `APPLE_TEAM_ID` in the environment. Without a certificate, use `npm run dist:mac:unsigned`
for a local development build — it will not be trusted by Gatekeeper and must not be shipped.

## Updates

Installed copies check GitHub Releases in the background and download new versions
automatically. Updates are applied on quit and never mid-session: restarting during a
recording would destroy an unrecoverable capture. The version badge shows "update ready"
once a new build is staged.

This means a release is only complete if `ForgeNotes-Recorder.zip` and `latest-mac.yml` are
attached to it. The release workflow fails the build if either is missing.

## GitHub release workflow

Repository secrets required:

| Secret | Contents |
| --- | --- |
| `FORGENOTES_SUPABASE_ANON_KEY` | The public Supabase publishable key (`sb_publishable_…`); the name predates it |
| `MAC_CERT_P12_BASE64` | Developer ID certificate + private key, exported as `.p12`, base64-encoded |
| `MAC_CERT_P12_PASSWORD` | Password used when exporting that `.p12` |
| `APPLE_API_KEY_BASE64` | App Store Connect `.p8` key, base64-encoded |
| `APPLE_API_KEY_ID` | Key ID of that key |
| `APPLE_API_ISSUER` | Issuer ID (one per team, not per key) |
| `APPLE_TEAM_ID` | `X36AQ2X3XN` |

Manual workflow dispatch publishes a release as well as building it. Pushing a matching version
tag (for example `v0.10.0`) also creates the GitHub release with the DMG, its SHA-256 checksum, and
the auto-update assets.

Long recordings remain segmented privately for reliable upload and processing. ForgeNotes creates
one continuous playback asset after upload; the segments are not presented to users.

## Current limitations

- On macOS 12.0 to 14.1, call audio requires BlackHole and Multi-Output routing.
- On macOS 14.2 and later, call audio is what plays through the Mac's current sound output; a
  meeting app playing through another device is not captured.
- Echo is not removed: on speakers the call is in both tracks.
- Updates apply on quit rather than immediately, so a user who never quits the app stays on
  the version they launched.

See [RELEASE.md](RELEASE.md) for the macOS 0.10.0 signing, notarization and distribution steps.
