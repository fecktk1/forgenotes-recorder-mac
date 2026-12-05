// Dual-channel local playback timeline planner (shared between renderer/app.js and Node tests).
// Prevents dual-channel startOffsetMs skew when one track (e.g. native call audio) attaches
// later or has gaps, and ensures master segment advancement never jumps backwards.
'use strict'
;(function initFnPlaybackSync(root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.FnPlaybackSync = api
})(typeof window !== 'undefined' ? window : globalThis, function buildFnPlaybackSync() {
  const EDGE_TOLERANCE_MS = 50

  function sortTrackFiles(files, track) {
    return (files || [])
      .filter((f) => f && f.track === track && Number.isFinite(f.startOffsetMs) && Number.isFinite(f.durationMs) && f.durationMs > 0)
      .sort((a, b) => a.startOffsetMs - b.startOffsetMs)
  }

  function coveringAt(trackFiles, atMs) {
    for (let i = trackFiles.length - 1; i >= 0; i--) {
      const f = trackFiles[i]
      if (f.startOffsetMs <= atMs && f.startOffsetMs + f.durationMs > atMs) return f
    }
    return null
  }

  function firstAfter(trackFiles, atMs) {
    return trackFiles.find((f) => f.startOffsetMs > atMs) || null
  }

  // Computes what should play starting at `requestedSec` across `selectedTracks`.
  // - If no track covers `requestedSec`, advances `targetSec` to the earliest future segment.
  // - Tracks covering `targetSec` go into `active` (with exact `offsetSec`).
  // - Tracks whose next segment starts strictly after `targetSec` go into `upcoming`
  //   (with `delayMs` so they start at their true timeline offset, not at t=0).
  // - `master` is the active segment that ends latest, so playback covers the full window.
  function planPlaybackWindow(files, selectedTracks, requestedSec) {
    const tracks = Array.isArray(selectedTracks) ? selectedTracks : []
    const byTrack = new Map()
    for (const track of tracks) byTrack.set(track, sortTrackFiles(files, track))

    let targetMs = Math.max(0, Math.round(Number(requestedSec || 0) * 1000))
    let active = []
    for (const track of tracks) {
      const match = coveringAt(byTrack.get(track), targetMs)
      if (match) active.push(match)
    }

    if (!active.length) {
      let earliest = null
      for (const track of tracks) {
        const next = firstAfter(byTrack.get(track), targetMs)
        if (next && (!earliest || next.startOffsetMs < earliest.startOffsetMs)) earliest = next
      }
      if (!earliest) {
        return { done: true, targetSec: targetMs / 1000, active: [], upcoming: [], master: null, masterEndMs: targetMs }
      }
      targetMs = earliest.startOffsetMs
      for (const track of tracks) {
        const match = coveringAt(byTrack.get(track), targetMs)
        if (match) active.push(match)
      }
    }

    const activeTracks = new Set(active.map((f) => f.track))
    const master = active.reduce((best, item) => (
      item.startOffsetMs + item.durationMs >= best.startOffsetMs + best.durationMs ? item : best
    ))
    const masterEndMs = master.startOffsetMs + master.durationMs

    const upcoming = []
    for (const track of tracks) {
      if (activeTracks.has(track)) continue
      const next = firstAfter(byTrack.get(track), targetMs)
      if (next && next.startOffsetMs < masterEndMs) {
        upcoming.push({ file: next, delayMs: Math.max(0, Math.round(next.startOffsetMs - targetMs)) })
      }
    }

    return {
      done: false,
      targetSec: targetMs / 1000,
      active: active.map((file) => ({ file, offsetSec: Math.max(0, (targetMs - file.startOffsetMs) / 1000) })),
      upcoming,
      master,
      masterEndMs,
    }
  }

  // Finds the next playback start time after the current master window ends at `masterEndMs`,
  // without ever jumping backwards to an overlapping earlier segment on another track.
  function nextPlaybackStartSec(files, selectedTracks, masterEndMs) {
    const selected = new Set(selectedTracks || [])
    const candidates = (files || [])
      .filter((f) => (
        f &&
        selected.has(f.track) &&
        Number.isFinite(f.startOffsetMs) &&
        Number.isFinite(f.durationMs) &&
        f.startOffsetMs >= masterEndMs - EDGE_TOLERANCE_MS &&
        f.startOffsetMs + f.durationMs > masterEndMs + EDGE_TOLERANCE_MS
      ))
      .sort((a, b) => a.startOffsetMs - b.startOffsetMs)
    if (!candidates.length) return null
    return Math.max(masterEndMs, candidates[0].startOffsetMs) / 1000
  }

  return { planPlaybackWindow, nextPlaybackStartSec }
})
