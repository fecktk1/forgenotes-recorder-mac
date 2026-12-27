#!/usr/bin/env bash
set -euo pipefail

# Verifies that a release DMG is something Gatekeeper will actually open on a machine
# that has never seen it before. Signing alone is not enough: an app can carry a valid
# Developer ID signature and still be blocked because it was never notarized, or because
# the notarization ticket was not stapled and the user is offline on first launch. Each
# check below maps to a distinct way that can go wrong.

dmg_path="${1:-release/ForgeNotes-Recorder.dmg}"
app_name="ForgeNotes Recorder.app"
expected_bundle_id="io.thecontentforge.forgenotes.recorder.mac"
expected_team_id="${FORGENOTES_TEAM_ID:-X36AQ2X3XN}"

if [[ ! -f "$dmg_path" ]]; then
  echo "Missing DMG: $dmg_path" >&2
  exit 1
fi

hdiutil verify "$dmg_path"

# The DMG container is deliberately NOT required to be signed. electron-builder signs and
# notarizes the .app, not the disk image, and Gatekeeper's decision is made about the app:
# a stapled ticket on the app is what allows a clean first launch, offline. An unsigned DMG
# yields at most the ordinary "downloaded from the internet" confirmation every app shows.
# What must be true is asserted below, against the app inside.

mount_dir="$(mktemp -d "${TMPDIR:-/tmp}/forgenotes-verify.XXXXXX")"
cleanup() {
  hdiutil detach "$mount_dir" >/dev/null 2>&1 || true
  rmdir "$mount_dir" >/dev/null 2>&1 || true
}
trap cleanup EXIT

hdiutil attach -readonly -nobrowse -mountpoint "$mount_dir" "$dmg_path" >/dev/null
app_path="$mount_dir/$app_name"

if [[ ! -d "$app_path" ]]; then
  echo "DMG does not contain $app_name" >&2
  exit 1
fi

# What package.json build.files leaves out must not be in the app: onnxruntime-node and the
# packages only it needs, tar among them (scripts/audit-gate.mjs excepts tar's advisory on
# that ground, and checks build.files; this checks the app itself).
asar_list="$(npx --no-install @electron/asar list "$app_path/Contents/Resources/app.asar")"
for left_out in onnxruntime-node tar global-agent sharp; do
  if grep -q "^/node_modules/${left_out}/" <<<"$asar_list"; then
    echo "The app contains node_modules/${left_out}, which package.json build.files leaves out." >&2
    exit 1
  fi
done

codesign --verify --deep --strict --verbose=2 "$app_path"

signature_details="$(codesign -d --verbose=4 "$app_path" 2>&1)"

if grep -q '^Signature=adhoc$' <<<"$signature_details"; then
  echo "App is ad-hoc signed — Gatekeeper cannot identify the publisher." >&2
  exit 1
fi

if ! grep -q "^Authority=Developer ID Application: .*(${expected_team_id})$" <<<"$signature_details"; then
  echo "App is not signed by the expected Developer ID Application certificate:" >&2
  grep '^Authority=' <<<"$signature_details" >&2 || echo "  (no Authority line at all)" >&2
  exit 1
fi

if ! grep -q "^TeamIdentifier=${expected_team_id}$" <<<"$signature_details"; then
  echo "Unexpected TeamIdentifier (wanted ${expected_team_id}):" >&2
  grep '^TeamIdentifier=' <<<"$signature_details" >&2
  exit 1
fi

# Notarization is rejected outright without Hardened Runtime, so a build that lost this
# flag would fail much later and much more confusingly.
if ! grep -q 'flags=.*runtime' <<<"$signature_details"; then
  echo "App is not built with Hardened Runtime." >&2
  grep '^CodeDirectory' <<<"$signature_details" >&2
  exit 1
fi

# The real question: does this machine's Gatekeeper accept it? Prints
# "source=Notarized Developer ID" when the app is both signed and notarized.
assessment="$(spctl --assess -vvv --type exec "$app_path" 2>&1)"
echo "$assessment"
if ! grep -q 'source=Notarized Developer ID' <<<"$assessment"; then
  echo "Gatekeeper did not report a notarized Developer ID app." >&2
  exit 1
fi

xcrun stapler validate "$app_path"

bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "$app_path/Contents/Info.plist")"
if [[ "$bundle_id" != "$expected_bundle_id" ]]; then
  echo "Unexpected bundle identifier: $bundle_id" >&2
  exit 1
fi

# Microphone and call audio: the app's own permission sentences and the audio-input
# entitlement on the app and every helper (see the script for why each matters).
bash "$(dirname "${BASH_SOURCE[0]}")/verify-call-audio-bundle.sh" "$app_path"
node "$(dirname "${BASH_SOURCE[0]}")/verify-fuses.mjs" "$app_path/Contents/MacOS/ForgeNotes Recorder"

# Hardened Runtime security boundary: forbidden dyld injection, library-validation bypass,
# and unsigned-executable-memory entitlements must never reappear in source plists or any
# signed bundle (main app, helpers, or widget extension).
forbidden_entitlements=(
  "com.apple.security.cs.allow-dyld-environment-variables"
  "com.apple.security.cs.disable-library-validation"
  "com.apple.security.cs.allow-unsigned-executable-memory"
)
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for plist_file in "$repo_root/build/entitlements.mac.plist" "$repo_root/build/entitlements.mac.inherit.plist"; do
  if [[ -f "$plist_file" ]]; then
    for forbidden in "${forbidden_entitlements[@]}"; do
      if grep -q "<key>${forbidden}</key>" "$plist_file"; then
        echo "Forbidden entitlement ${forbidden} found in ${plist_file}." >&2
        exit 1
      fi
    done
  fi
done

bundles_to_check=("$app_path")
while IFS= read -r -d '' helper; do
  bundles_to_check+=("$helper")
done < <(find "$app_path/Contents/Frameworks" -maxdepth 1 -type d -name '*Helper*.app' -print0)
if [[ -d "$app_path/Contents/PlugIns/ForgeNotesWidget.appex" ]]; then
  bundles_to_check+=("$app_path/Contents/PlugIns/ForgeNotesWidget.appex")
fi
for bundle in "${bundles_to_check[@]}"; do
  bundle_entitlements="$(codesign -d --entitlements - --xml "$bundle" 2>/dev/null || true)"
  for forbidden in "${forbidden_entitlements[@]}"; do
    if [[ "$bundle_entitlements" == *"<key>${forbidden}</key>"* ]]; then
      echo "Forbidden entitlement ${forbidden} found in signed bundle: $bundle" >&2
      exit 1
    fi
  done
done

main_executable="$app_path/Contents/MacOS/ForgeNotes Recorder"
main_archs="$(lipo -archs "$main_executable")"
if [[ " $main_archs " != *" arm64 "* || " $main_archs " != *" x86_64 "* ]]; then
  echo "Main executable is not universal: $main_archs" >&2
  exit 1
fi

mach_count=0
while IFS= read -r -d '' candidate; do
  if file -b "$candidate" | grep -q '^Mach-O'; then
    mach_count=$((mach_count + 1))
    candidate_archs="$(lipo -archs "$candidate")"
    if [[ " $candidate_archs " != *" arm64 "* || " $candidate_archs " != *" x86_64 "* ]]; then
      echo "Non-universal Mach-O: $candidate ($candidate_archs)" >&2
      exit 1
    fi
  fi
done < <(find "$app_path/Contents" -type f -perm -111 -print0)

# The widget extension: there, signed by the same team with the Hardened Runtime, sandboxed
# (the system loads no widget that is not), and in the group the app writes to. The app
# itself must carry the group too, or macOS 15 asks about every write.
widget_path="$app_path/Contents/PlugIns/ForgeNotesWidget.appex"
if [[ ! -d "$widget_path" ]]; then
  echo "The widget extension is not in the app: $widget_path" >&2
  exit 1
fi
codesign --verify --strict --verbose=2 "$widget_path"
widget_details="$(codesign -d --verbose=4 "$widget_path" 2>&1)"
if ! grep -q "^TeamIdentifier=${expected_team_id}$" <<<"$widget_details" || ! grep -q 'flags=.*runtime' <<<"$widget_details"; then
  echo "The widget extension is not signed by team ${expected_team_id} with the Hardened Runtime." >&2
  grep -E '^(TeamIdentifier|CodeDirectory|Authority)=' <<<"$widget_details" >&2 || true
  exit 1
fi
widget_entitlements="$(codesign -d --entitlements - --xml "$widget_path" 2>/dev/null || true)"
app_entitlements="$(codesign -d --entitlements - --xml "$app_path" 2>/dev/null || true)"
widget_group="${expected_team_id}.io.thecontentforge.forgenotes"
if [[ "$widget_entitlements" != *"com.apple.security.app-sandbox"* || "$widget_entitlements" != *"$widget_group"* ]]; then
  echo "The widget extension is not sandboxed in group $widget_group." >&2
  exit 1
fi
if [[ "$app_entitlements" != *"$widget_group"* ]]; then
  echo "The app is not in the widget's group ($widget_group)." >&2
  exit 1
fi
widget_bundle_id="$(plutil -extract CFBundleIdentifier raw -o - "$widget_path/Contents/Info.plist")"
if [[ "$widget_bundle_id" != "${expected_bundle_id}.widget" ]]; then
  echo "Unexpected widget bundle identifier: $widget_bundle_id" >&2
  exit 1
fi
url_scheme="$(plutil -extract CFBundleURLTypes.0.CFBundleURLSchemes.0 raw -o - "$app_path/Contents/Info.plist" 2>/dev/null || true)"
if [[ "$url_scheme" != "forgenotes-recorder" ]]; then
  echo "The app does not declare the forgenotes-recorder link scheme (found: ${url_scheme:-none})." >&2
  exit 1
fi

# An entitlement the system refuses kills the app as it starts, signed and notarized or
# not. Start it from a copy (the image is read-only) and see that it is still running.
launch_dir="$(mktemp -d "${TMPDIR:-/tmp}/forgenotes-launch.XXXXXX")"
cp -R "$app_path" "$launch_dir/"
launch_home="$launch_dir/home"
mkdir -p "$launch_home"
HOME="$launch_home" "$launch_dir/$app_name/Contents/MacOS/ForgeNotes Recorder" --user-data-dir="$launch_dir/profile" >"$launch_dir/out.log" 2>&1 &
launch_pid=$!
sleep 12
if ! kill -0 "$launch_pid" 2>/dev/null; then
  echo "The app did not stay running (an entitlement the system refuses does this):" >&2
  tail -n 20 "$launch_dir/out.log" >&2 || true
  log show --last 1m --predicate 'eventMessage CONTAINS "ForgeNotes" AND (process == "amfid" OR process == "kernel")' 2>/dev/null | tail -n 15 >&2 || true
  rm -rf "$launch_dir"
  exit 1
fi
kill "$launch_pid" 2>/dev/null || true
wait "$launch_pid" 2>/dev/null || true
rm -rf "$launch_dir"
echo "Widget: in the app, sandboxed, in group $widget_group; the app starts and stays running."

if [[ "$mach_count" -eq 0 ]]; then
  echo "No Mach-O executables found in app bundle." >&2
  exit 1
fi

echo
echo "Verified: notarized Developer ID signature (team ${expected_team_id}), Hardened Runtime,"
echo "stapled ticket on the app, universal arm64/x86_64 ($mach_count Mach-O files),"
echo "microphone and call-audio permissions declared."
echo "Gatekeeper accepts this build with no quarantine workaround."
