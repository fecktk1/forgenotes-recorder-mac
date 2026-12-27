import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { EXPECTED_FUSES } from './verify-fuses.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

test('package.json enables all required hardened Electron fuses', () => {
  const fuses = pkg.build?.electronFuses
  assert.ok(fuses && typeof fuses === 'object', 'build.electronFuses must be configured in package.json')
  for (const [name, { expected }] of Object.entries(EXPECTED_FUSES)) {
    assert.equal(fuses[name], expected, `build.electronFuses.${name} must be ${expected}`)
  }
  assert.notEqual(pkg.build?.asar, false, 'asar must remain enabled when onlyLoadAppFromAsar is true')
  assert.ok(pkg.devDependencies?.['@electron/fuses'], '@electron/fuses must be listed in devDependencies')
})
