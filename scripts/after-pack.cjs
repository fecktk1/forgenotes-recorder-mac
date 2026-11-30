// electron-builder afterPack: put the macOS widget extension inside the app.
//
// scripts/build-widget.sh builds and signs build/widget/ForgeNotesWidget.appex before the
// app is packed. This copies it to Contents/PlugIns, where the system looks for extensions.
// electron-builder then signs the app around it and leaves the extension's own signature
// alone (mac.signIgnore in package.json).
//
// A universal build packs each architecture into a "-temp" folder and merges them; the
// extension (already universal) is added once, to the merged app, never to the halves.
//
// No extension built (FORGENOTES_REQUIRE_WIDGET unset) means an app without the widget,
// which is what a quick local build wants. A release sets FORGENOTES_REQUIRE_WIDGET=1 and
// fails here instead of shipping without it.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return
  if (/-temp$/.test(context.appOutDir) || /-(x64|arm64)-temp/.test(context.appOutDir)) return
  const source = path.join(context.packager.projectDir, 'build', 'widget', 'ForgeNotesWidget.appex')
  if (!fs.existsSync(source)) {
    if (process.env.FORGENOTES_REQUIRE_WIDGET === '1') throw new Error(`The widget extension is missing: ${source}. Run scripts/build-widget.sh first.`)
    console.log('  • widget extension not built; packing the app without it')
    return
  }
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
  const plugins = path.join(app, 'Contents', 'PlugIns')
  const target = path.join(plugins, 'ForgeNotesWidget.appex')
  fs.mkdirSync(plugins, { recursive: true })
  fs.rmSync(target, { recursive: true, force: true })
  // verbatimSymlinks: a signed bundle is only still signed if it is copied exactly.
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
  console.log(`  • widget extension added  path=${path.relative(context.appOutDir, target)}`)
}
