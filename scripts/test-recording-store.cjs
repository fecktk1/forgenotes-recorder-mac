'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { recordingStore } = require('../recording-store')

test('checkpoints survive restart, concurrent tracks, upload, and conflicts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-store-test-'))
  try {
    const store = recordingStore(root)
    const segment = (track, seq) => ({ track, seq, startOffsetMs: seq * 60000, durationMs: 60000, data: new Uint8Array([1, 2, 3, seq]).buffer })
    await Promise.all(['mic', 'system'].flatMap(track => [0, 1].map(seq => store.checkpoint('recording1', { title: 'Test' }, segment(track, seq)))))
    if (process.platform !== 'win32') {
      const dirStat = await fs.stat(path.join(root, 'recording1'))
      const metaStat = await fs.stat(path.join(root, 'recording1', 'meta.json'))
      const segStat = await fs.stat(path.join(root, 'recording1', 'mic-0000.webm'))
      assert.equal(dirStat.mode & 0o777, 0o700, 'recording directory must be mode 0700 on POSIX')
      assert.equal(metaStat.mode & 0o777, 0o600, 'meta.json must be mode 0600 on POSIX')
      assert.equal(segStat.mode & 0o777, 0o600, 'segment file must be mode 0600 on POSIX')
    }
    const restarted = recordingStore(root)
    assert.equal((await restarted.playback('recording1')).files.length, 4)
    assert.equal((await restarted.metadata('recording1')).durationSec, 120, 'dual tracks count once')
    await restarted.checkpoint('recording1', {}, segment('mic', 0))
    assert.equal((await restarted.metadata('recording1')).segments.length, 4, 'retry is idempotent')
    await assert.rejects(() => restarted.checkpoint('recording1', {}, { ...segment('mic', 0), data: new Uint8Array([9]).buffer }), /checkpoint_conflict/)
    await restarted.update('recording1', { state: 'uploaded', sessionId: 'server1' })
    assert.equal((await restarted.playback('recording1')).files.length, 4, 'upload retains local audio')
    await fs.writeFile(path.join(root, 'recording1', 'mic-0001.webm'), new Uint8Array([1]))
    await assert.rejects(() => restarted.playback('recording1'), /segment_incomplete/)
    assert.throws(() => restarted.directory('../escape'), /invalid_local_id/)
    await fs.writeFile(path.join(root, 'recording1', 'meta.json'), '{broken')
    await assert.rejects(() => restarted.metadata('recording1'), SyntaxError)
  } finally {
    assert.ok(root.startsWith(path.resolve(os.tmpdir()) + path.sep + 'forgenotes-store-test-'))
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('atomic writes use unique temp files, retry transient EBUSY/EPERM renames, and clean up on permanent failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'forgenotes-store-retry-'))
  try {
    const tempNames = []
    let failuresLeft = 2
    const flakyStore = recordingStore(root, {
      retryDelaysMs: [1, 1, 1],
      renameFn: async (src, dst) => {
        tempNames.push(path.basename(src))
        if (failuresLeft > 0) {
          failuresLeft -= 1
          const err = new Error('resource busy')
          err.code = failuresLeft === 1 ? 'EBUSY' : 'EPERM'
          throw err
        }
        return fs.rename(src, dst)
      },
    })
    const seg = { track: 'mic', seq: 0, startOffsetMs: 0, durationMs: 1000, data: new Uint8Array([7, 8, 9]).buffer }
    await flakyStore.checkpoint('rec_retry', { title: 'Flaky' }, seg)
    await flakyStore.finish('rec_retry', { endedAt: new Date().toISOString(), stopReason: 'manual' })
    assert.equal((await flakyStore.metadata('rec_retry')).state, 'saved')
    // Unique temp names carry pid + random hex suffix (never bare .partial).
    for (const name of tempNames) assert.match(name, /\.\d+\.[0-9a-f]{12}\.partial$/)

    // Permanent failure cleans up the temp file instead of leaving orphaned .partial files.
    const failingStore = recordingStore(root, {
      retryDelaysMs: [1],
      renameFn: async () => {
        const err = new Error('locked forever')
        err.code = 'EBUSY'
        throw err
      },
    })
    await assert.rejects(() => failingStore.finish('rec_retry', { stopReason: 'manual' }), /locked forever/)
    const leftover = (await fs.readdir(path.join(root, 'rec_retry'))).filter((name) => name.endsWith('.partial'))
    assert.deepEqual(leftover, [], 'failed atomic write removes its temporary file')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
