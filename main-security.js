// Pure main-process security helpers shared by main.js, shell.js, and unit tests.
'use strict'

const path = require('node:path')
const { fileURLToPath } = require('node:url')

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOCAL_SCOPE_RE = /^anon_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ALLOWED_PERMISSIONS = new Set(['media', 'audioCapture', 'display-capture'])
const SURFACE_FILES = new Set(['popover.html', 'bar.html', 'note.html'])

function samePath(a, b, platform = process.platform) {
  const left = path.normalize(String(a || ''))
  const right = path.normalize(String(b || ''))
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function isAppPage(url, appPage, platform = process.platform) {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'file:') return false
    const file = path.normalize(fileURLToPath(u)) // ignores ?query and #hash
    return samePath(file, appPage, platform)
  } catch {
    return false
  }
}

function isSurfacePage(url, surfaceDir, platform = process.platform) {
  try {
    const u = new URL(String(url || ''))
    if (u.protocol !== 'file:') return false
    const file = path.normalize(fileURLToPath(u))
    const base = path.basename(file)
    if (!SURFACE_FILES.has(base)) return false
    return samePath(file, path.join(surfaceDir, base), platform)
  } catch {
    return false
  }
}

// Packaged builds trust only the signed config.json shipped inside the bundle; writable
// userData/config.json is ignored so a local writer cannot redirect auth/uploads.
function configCandidates({ isPackaged, userDataDir, appDir }) {
  const bundled = path.join(appDir, 'config.json')
  if (isPackaged) return [bundled]
  return [path.join(userDataDir, 'config.json'), bundled]
}

// Only audio capture / display-capture permissions are granted, and only to the trusted
// local recorder page. Camera/video getUserMedia and all other permissions are refused.
function isPermissionAllowed({ permission, mediaTypes, mediaType, isTrustedOrigin }) {
  if (!isTrustedOrigin) return false
  if (!ALLOWED_PERMISSIONS.has(permission)) return false
  if (permission === 'media') {
    if (Array.isArray(mediaTypes) && mediaTypes.length > 0) {
      return mediaTypes.every((type) => type === 'audio')
    }
    if (typeof mediaType === 'string' && mediaType && mediaType !== 'audio') {
      return false
    }
  }
  return true
}

function normalizeUserId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return UUID_RE.test(trimmed) ? trimmed : null
}

function normalizeLocalSessionId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return LOCAL_SCOPE_RE.test(trimmed) ? trimmed : null
}

// Per-user local recording directory isolation.
//   - Authenticated user: <recRoot>/users/<userId>
//   - Ephemeral local-only session ("Record without signing in"): <recRoot>/local/<sessionId>
//   - Signed out / MFA pending (null): refuses access (never exposes legacy unscoped dirs).
function recordingScopeDir(recRoot, scope) {
  if (!scope || typeof scope !== 'object') throw new Error('not_authenticated')
  const root = path.resolve(recRoot)
  if (scope.kind === 'user') {
    const userId = normalizeUserId(scope.userId)
    if (!userId) throw new Error('not_authenticated')
    const target = path.resolve(root, 'users', userId)
    if (!target.startsWith(path.resolve(root, 'users') + path.sep)) throw new Error('invalid_scope_path')
    return target
  }
  if (scope.kind === 'local') {
    const sessionId = normalizeLocalSessionId(scope.sessionId)
    if (!sessionId) throw new Error('not_authenticated')
    const target = path.resolve(root, 'local', sessionId)
    if (!target.startsWith(path.resolve(root, 'local') + path.sep)) throw new Error('invalid_scope_path')
    return target
  }
  throw new Error('not_authenticated')
}

// Per-user calendar settings file format: { version: 2, users: { [userId]: { remind, autoStart } } }.
// Legacy unscoped files ({ remind, autoStart }) are intentionally ignored so one user's
// autoStart: true can never leak to a different user on the same machine.
function readScopedCalendarSettings(parsed, userId) {
  const uid = normalizeUserId(userId)
  if (!uid || !parsed || typeof parsed !== 'object' || parsed.version !== 2 || !parsed.users || typeof parsed.users !== 'object') {
    return null
  }
  const entry = parsed.users[uid]
  return entry && typeof entry === 'object' ? entry : null
}

function writeScopedCalendarSettings(existingParsed, userId, settings) {
  const uid = normalizeUserId(userId)
  if (!uid) return null
  const users = {}
  if (existingParsed && typeof existingParsed === 'object' && existingParsed.version === 2 && existingParsed.users && typeof existingParsed.users === 'object') {
    for (const [key, value] of Object.entries(existingParsed.users)) {
      const normalized = normalizeUserId(key)
      if (normalized && value && typeof value === 'object') users[normalized] = value
    }
  }
  users[uid] = { remind: settings.remind !== false, autoStart: settings.remind !== false && settings.autoStart === true }
  return { version: 2, users }
}

module.exports = {
  UUID_RE,
  LOCAL_SCOPE_RE,
  ALLOWED_PERMISSIONS,
  isAppPage,
  isSurfacePage,
  configCandidates,
  isPermissionAllowed,
  normalizeUserId,
  normalizeLocalSessionId,
  recordingScopeDir,
  readScopedCalendarSettings,
  writeScopedCalendarSettings,
}
