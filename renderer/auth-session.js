// Auth refresh serialization, generation guarding, MFA-deferred token persistence,
// and per-user auto-upload preference helpers (shared between renderer/app.js and Node tests).
'use strict'
;(function initFnAuthSession(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.FnAuthSession = api
})(typeof window !== 'undefined' ? window : globalThis, function buildFnAuthSession() {
  const AUTO_UPLOAD_PREFIX = 'fn_auto_upload:'
  const REFRESH_MARGIN_MS = 60 * 1000

  function autoUploadKey(userId) {
    if (typeof userId !== 'string') return null
    const trimmed = userId.trim().toLowerCase()
    return trimmed ? `${AUTO_UPLOAD_PREFIX}${trimmed}` : null
  }

  // Legacy unscoped 'fn_auto_upload' is never read for any user, preventing User A's
  // auto-upload opt-in from silently uploading User B's recordings.
  function readAutoUpload(storage, userId) {
    const key = autoUploadKey(userId)
    if (!key || !storage) return false
    try {
      return storage.getItem(key) === 'true'
    } catch {
      return false
    }
  }

  function writeAutoUpload(storage, userId, enabled) {
    const key = autoUploadKey(userId)
    if (!key || !storage) return false
    try {
      storage.setItem(key, String(Boolean(enabled)))
      return true
    } catch {
      return false
    }
  }

  function isAuthenticatedSession(session) {
    return Boolean(session && session.user_id && session.mfa_pending !== true)
  }

  function buildSession(data, prev, { pendingMfa = false, now = Date.now } = {}) {
    return {
      user_id: (data && data.user && data.user.id) || (prev && prev.user_id) || '',
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at ? data.expires_at * 1000 : now() + (data.expires_in || 3600) * 1000,
      email: (data && data.user && data.user.email) || (prev && prev.email) || '',
      mfa_pending: Boolean(pendingMfa),
    }
  }

  // Coordinates rotating refresh tokens with a monotonic generation counter:
  //   - Concurrent getToken() calls coalesce into one refresh request.
  //   - Any in-flight refresh that finishes after bumpGeneration() (signOut / new signIn)
  //     is discarded and never updates state or calls persistToken().
  //   - Tokens with pendingMfa=true stay in memory only until completeMfa() is called.
  function createSessionManager({
    getAuth,
    setAuthState,
    refreshRequest,
    persistToken,
    onAuthenticated,
    now = Date.now,
  }) {
    let authGeneration = 0
    let refreshInFlight = null // { generation, promise }

    function bumpGeneration() {
      authGeneration += 1
      refreshInFlight = null
      return authGeneration
    }

    function applySession(data, { pendingMfa = false } = {}) {
      const next = buildSession(data, getAuth(), { pendingMfa, now })
      setAuthState(next)
      if (!pendingMfa) {
        if (next.refresh_token) void Promise.resolve(persistToken(next.refresh_token)).catch(() => {})
        if (onAuthenticated) onAuthenticated(next)
      }
      return next
    }

    async function completeMfa() {
      const current = getAuth()
      if (!current) return null
      current.mfa_pending = false
      setAuthState(current)
      if (current.refresh_token) await persistToken(current.refresh_token)
      return current
    }

    async function refreshSession(refreshToken, opts = {}) {
      const gen = authGeneration
      const current = getAuth()
      const pendingMfa = opts.pendingMfa !== undefined ? Boolean(opts.pendingMfa) : Boolean(current && current.mfa_pending)
      const data = await refreshRequest(refreshToken)
      if (gen !== authGeneration) throw new Error('session_superseded')
      return applySession(data, { pendingMfa })
    }

    async function getToken() {
      const current = getAuth()
      if (!current || current.mfa_pending === true) throw new Error('Not signed in')
      if (now() > current.expires_at - REFRESH_MARGIN_MS) {
        const gen = authGeneration
        if (!refreshInFlight || refreshInFlight.generation !== gen) {
          const promise = refreshSession(current.refresh_token, { pendingMfa: false }).finally(() => {
            if (refreshInFlight && refreshInFlight.promise === promise) refreshInFlight = null
          })
          refreshInFlight = { generation: gen, promise }
        }
        await refreshInFlight.promise
        const after = getAuth()
        if (gen !== authGeneration || !after || after.mfa_pending === true) throw new Error('Not signed in')
        return after.access_token
      }
      return current.access_token
    }

    return {
      generation: () => authGeneration,
      bumpGeneration,
      applySession,
      completeMfa,
      refreshSession,
      getToken,
    }
  }

  return {
    AUTO_UPLOAD_PREFIX,
    REFRESH_MARGIN_MS,
    autoUploadKey,
    readAutoUpload,
    writeAutoUpload,
    isAuthenticatedSession,
    buildSession,
    createSessionManager,
  }
})
