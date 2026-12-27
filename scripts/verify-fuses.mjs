import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FuseState, FuseV1Options, FuseVersion, getCurrentFuseWire } from '@electron/fuses'

export const EXPECTED_FUSES = {
  runAsNode: { option: FuseV1Options.RunAsNode, expected: false },
  enableCookieEncryption: { option: FuseV1Options.EnableCookieEncryption, expected: true },
  enableNodeOptionsEnvironmentVariable: { option: FuseV1Options.EnableNodeOptionsEnvironmentVariable, expected: false },
  enableNodeCliInspectArguments: { option: FuseV1Options.EnableNodeCliInspectArguments, expected: false },
  enableEmbeddedAsarIntegrityValidation: { option: FuseV1Options.EnableEmbeddedAsarIntegrityValidation, expected: true },
  onlyLoadAppFromAsar: { option: FuseV1Options.OnlyLoadAppFromAsar, expected: true },
}

export async function verifyFuseBinary(binaryPath) {
  const wire = await getCurrentFuseWire(binaryPath)
  if (!wire || wire.version !== FuseVersion.V1) {
    throw new Error(`Expected Electron Fuse V1 wire in ${binaryPath}, got: ${wire?.version ?? 'none'}`)
  }
  const mismatches = []
  for (const [name, { option, expected }] of Object.entries(EXPECTED_FUSES)) {
    const actualState = wire[option]
    const expectedState = expected ? FuseState.ENABLE : FuseState.DISABLE
    if (actualState !== expectedState) {
      mismatches.push(`${name}: expected ${expected ? 'ENABLED' : 'DISABLED'}, got ${actualState}`)
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`Electron fuse verification failed for ${binaryPath}:\n  - ${mismatches.join('\n  - ')}`)
  }
  return wire
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const target =
    process.argv[2] ||
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'release',
      'mac-universal',
      'ForgeNotes Recorder.app',
      'Contents',
      'MacOS',
      'ForgeNotes Recorder',
    )
  try {
    await verifyFuseBinary(target)
    console.log(`Electron fuses verified (${Object.keys(EXPECTED_FUSES).length}/6): ${target}`)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
}
