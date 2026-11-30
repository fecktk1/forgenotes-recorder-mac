#!/usr/bin/env bash
set -euo pipefail

# Builds the macOS widget extension (widget/) into build/widget/ForgeNotesWidget.appex,
# universal, and signs it. scripts/after-pack.cjs then copies it into the app.
#
#   WIDGET_SIGN_IDENTITY   the Developer ID Application identity (a name or a SHA-1) for a
#                          release build; unset or "-" signs ad hoc, for a local build.
#   WIDGET_SIGN_KEYCHAIN   the keychain that holds it, when it is not a default one.
#
# The extension is signed HERE, with its own entitlements (sandbox and the app group), and
# electron-builder is told to leave it alone (mac.signIgnore): signed with the app's
# entitlements it would not be sandboxed, and the system does not load such a widget.
#
# Needs Xcode and XcodeGen (`brew install xcodegen`).

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="$root/build/widget"
appex="$out/ForgeNotesWidget.appex"
identity="${WIDGET_SIGN_IDENTITY:--}"

command -v xcodegen >/dev/null || { echo "XcodeGen is not installed (brew install xcodegen)." >&2; exit 1; }

rm -rf "$out" "$root/widget/ForgeNotesWidget.xcodeproj" "$root/widget/Info.plist"
mkdir -p "$out"

# The widget carries the app's version, so the two are never out of step in a bundle.
version="$(node -p "require('$root/package.json').version")"

(cd "$root/widget" && xcodegen generate --quiet)

xcodebuild \
  -project "$root/widget/ForgeNotesWidget.xcodeproj" \
  -target ForgeNotesWidget \
  -configuration Release \
  ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO \
  MARKETING_VERSION="$version" CURRENT_PROJECT_VERSION="$version" \
  CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY="" \
  CONFIGURATION_BUILD_DIR="$out" \
  OBJROOT="$out/obj" SYMROOT="$out/sym" \
  build | tail -n 25

test -d "$appex" || { echo "The widget extension was not built: $appex" >&2; exit 1; }
rm -rf "$out/obj" "$out/sym" "$out"/*.dSYM "$out"/*.swiftmodule

binary="$appex/Contents/MacOS/ForgeNotesWidget"
archs="$(lipo -archs "$binary")"
if [[ " $archs " != *" arm64 "* || " $archs " != *" x86_64 "* ]]; then
  echo "The widget is not universal: $archs" >&2
  exit 1
fi
point="$(plutil -extract NSExtension.NSExtensionPointIdentifier raw -o - "$appex/Contents/Info.plist")"
[[ "$point" == "com.apple.widgetkit-extension" ]] || { echo "Not a WidgetKit extension: $point" >&2; exit 1; }

sign_args=(--force --entitlements "$root/widget/widget.entitlements" --sign "$identity")
if [[ "$identity" != "-" ]]; then
  # A release: Hardened Runtime and a secure timestamp, both required for notarization.
  sign_args+=(--options runtime --timestamp)
  [[ -n "${WIDGET_SIGN_KEYCHAIN:-}" ]] && sign_args+=(--keychain "$WIDGET_SIGN_KEYCHAIN")
fi
codesign "${sign_args[@]}" "$appex"
codesign --verify --strict --verbose=2 "$appex"

entitlements="$(codesign -d --entitlements - --xml "$appex" 2>/dev/null || true)"
[[ "$entitlements" == *"com.apple.security.app-sandbox"* ]] || { echo "The signed widget is not sandboxed." >&2; exit 1; }
[[ "$entitlements" == *"X36AQ2X3XN.io.thecontentforge.forgenotes"* ]] || { echo "The signed widget lacks its app group." >&2; exit 1; }

echo "Widget built: $appex ($archs), version $version, signed with ${identity/#-/an ad hoc identity}."
