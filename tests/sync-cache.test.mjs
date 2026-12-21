import './helpers/ptc-stub.mjs'
// #349 deterministic cache tests: every cross-call cache is revision-correct.
// A cached read is re-used only while its filesystem/revision facts agree; a
// workspace, ref, index, config or state change between calls must be observed
// by the next read, and a failed read can never leave a stale entry behind.
// These tests count cache hits/misses and compare real results, never wall time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { diffChanges, git as gitAdapter, listWorktrees, resolveRepo, worktreeChanges } from '../adapters/git.js'
import {
  __testResetRepoResolutionCache,
  repoResolutionCacheStats,
} from '../adapters/repo-cache.js'
import {
  __testResetWorktreeListCache,
  worktreeListCacheStats,
} from '../adapters/worktree-cache.js'
import {
  __testResetWorktreeChangeCache,
  worktreeChangeCacheStats,
} from '../adapters/worktree-change-cache.js'
import {
  __testResetRangeFactCache,
  rangeFactCacheStats,
  rangeUsesCommitIds,
} from '../adapters/range-cache.js'
import { __testResetStateSnapshots, loadStateFile, stateSnapshotStats } from '../adapters/stateFile.js'
import { pathsFor, writeJsonAtomic } from '../adapters/store.js'
import { createDefaultDeps } from '../adapters/default.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-sync-cache-', branch = 'main') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init', '-q', '-b', branch])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  return { root, repo }
}

test('repo resolution cache re-validates HEAD, worktree pointers and disappears on deletion', async () => {
  const { root, repo } = seedRepo()
  try {
    __testResetRepoResolutionCache()
    const first = await resolveRepo(repo)
    assert.equal(first.branch, 'main')
    assert.equal(repoResolutionCacheStats().stores, 1)
    const second = await resolveRepo(repo)
    assert.deepEqual(second, first)
    assert.equal(repoResolutionCacheStats().hits, 1, 'second call answers from the validated cache')

    // A checkout changes HEAD: the cached branch must not leak into the next call.
    git(repo, ['checkout', '-q', '-b', 'topic'])
    const switched = await resolveRepo(repo)
    assert.equal(switched.branch, 'topic', 'the new branch is observed, not the cached main')
    assert.notEqual(switched.branch, first.branch)
    assert.equal(repoResolutionCacheStats().hits, 1, 'a changed stamp is a miss, not a hit')
    assert.equal(repoResolutionCacheStats().stores, 2)
    const switchedAgain = await resolveRepo(repo)
    assert.equal(switchedAgain.branch, 'topic')
    assert.equal(repoResolutionCacheStats().hits, 2)

    // A linked worktree resolves to its own root/branch and the shared common dir.
    const wt = path.join(root, 'linked')
    git(repo, ['worktree', 'add', '-q', '-b', 'wt-branch', wt])
    const linked = await resolveRepo(wt)
    assert.equal(path.resolve(linked.root), path.resolve(wt))
    assert.equal(path.resolve(linked.commonDir), path.resolve(repo, '.git'))
    assert.equal(linked.branch, 'wt-branch')
    assert.deepEqual(await resolveRepo(wt), linked)
    git(repo, ['worktree', 'remove', '--force', wt])
    await assert.rejects(() => resolveRepo(wt), (error) => error.code === 'repo-invalid', 'a removed worktree is not answered from cache')
    // The failed resolution is not cached: recreating it resolves fresh.
    git(repo, ['worktree', 'add', '-q', '-b', 'wt-again', wt])
    const recreated = await resolveRepo(wt)
    assert.equal(recreated.branch, 'wt-again')
  } finally {
    removeTemp(root)
  }
})

test('repo resolution cache never stores failures: repo created after an error resolves, deleted repo rejects', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-sync-repo-errors-'))
  try {
    __testResetRepoResolutionCache()
    const repo = path.join(root, 'later')
    await assert.rejects(() => resolveRepo(repo), (error) => error.code === 'repo-invalid')
    await assert.rejects(() => resolveRepo(repo), (error) => error.code === 'repo-invalid')
    assert.equal(repoResolutionCacheStats().size, 0, 'a rejected resolution leaves no cache entry')
    fs.mkdirSync(repo)
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.email', 'tower@test'])
    git(repo, ['config', 'user.name', 'Tower Test'])
    fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'seed'])
    const resolved = await resolveRepo(repo)
    assert.equal(path.resolve(resolved.root), path.resolve(repo))
    assert.deepEqual(await resolveRepo(repo), resolved)
    fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true, maxRetries: 3 })
    await assert.rejects(() => resolveRepo(repo), (error) => error.code === 'repo-invalid', 'deleting the repository invalidates a cached success')
    assert.equal(repoResolutionCacheStats().size, 0)
  } finally {
    removeTemp(root)
  }
})

test('worktree registry cache invalidates on add, branch switch and removal', async () => {
  const { root, repo } = seedRepo()
  try {
    __testResetWorktreeListCache()
    const initial = await listWorktrees(repo)
    assert.equal(initial.length, 1)
    assert.equal(worktreeListCacheStats().stores, 1)
    assert.deepEqual(await listWorktrees(repo), initial)
    assert.equal(worktreeListCacheStats().hits, 1)

    const wt = path.join(root, 'wt')
    git(repo, ['worktree', 'add', '-q', '-b', 'branch-one', wt])
    const added = await listWorktrees(repo)
    assert.equal(added.length, 2)
    assert.equal(added.some((entry) => path.resolve(entry.path) === path.resolve(wt) && entry.branch === 'branch-one'), true)
    assert.equal(worktreeListCacheStats().hits, 1, 'an added worktree is a cache miss')
    assert.deepEqual(await listWorktrees(repo), added)
    assert.equal(worktreeListCacheStats().hits, 2)

    git(wt, ['checkout', '-q', '-b', 'branch-two'])
    const switched = await listWorktrees(repo)
    const row = switched.find((entry) => path.resolve(entry.path) === path.resolve(wt))
    assert.equal(row.branch, 'branch-two', 'a checkout in one worktree invalidates the registry answer')
    assert.equal(worktreeListCacheStats().hits, 2)
    assert.deepEqual(await listWorktrees(repo), switched)
    assert.equal(worktreeListCacheStats().hits, 3)

    git(repo, ['worktree', 'remove', '--force', wt])
    const removed = await listWorktrees(repo)
    assert.equal(removed.length, 1)
    assert.equal(removed.some((entry) => path.resolve(entry.path) === path.resolve(wt)), false)
    assert.equal(worktreeListCacheStats().hits, 3, 'a removed worktree is a cache miss')
  } finally {
    removeTemp(root)
  }
})

test('status cache invalidates on workspace edit, untracked file and commit', async () => {
  const { root, repo } = seedRepo()
  try {
    __testResetWorktreeChangeCache()
    // Rework F293-4: the store now compares the pre-probe fingerprint with the
    // post-probe fingerprint. The probe uses --no-optional-locks so it does not
    // rewrite the index stat cache; should a probe still see a moved
    // fingerprint (or a concurrent change), storage is skipped and the next
    // stable probe stores. `settle` bounds that retry and proves the unchanged
    // follow-up answers from cache without spawning.
    const settle = async (cwd) => {
      let result
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const before = worktreeChangeCacheStats()
        result = await worktreeChanges(cwd)
        const after = worktreeChangeCacheStats()
        if (after.stores > before.stores) {
          // Stored: the unchanged follow-up must answer from cache.
          const hit = await worktreeChanges(cwd)
          assert.deepEqual(hit, result)
          assert.equal(worktreeChangeCacheStats().hits, after.hits + 1, 'a stable cached status answers without a new probe')
          return result
        }
        if (after.hits > before.hits) return result
      }
      throw new Error('status probe never reached a stable pre/post fingerprint')
    }

    const clean = await settle(repo)
    assert.deepEqual(clean, [])

    fs.writeFileSync(path.join(repo, 'README.md'), 'changed in place\n')
    const beforeEdit = worktreeChangeCacheStats().hits
    const modified = await worktreeChanges(repo)
    const readme = modified.find((entry) => entry.path === 'README.md')
    assert.ok(readme, 'a modified tracked file is observed after the cached clean answer')
    assert.match(readme.status, /M/)
    assert.equal(worktreeChangeCacheStats().hits, beforeEdit, 'a workspace edit is a miss')
    assert.deepEqual(await settle(repo), modified)

    fs.writeFileSync(path.join(repo, 'new file.txt'), 'new\n')
    const beforeUntracked = worktreeChangeCacheStats().hits
    const untracked = await worktreeChanges(repo)
    assert.equal(untracked.some((entry) => entry.path === 'new file.txt' && entry.status === '??'), true, 'an added untracked file invalidates and is reported')
    assert.equal(worktreeChangeCacheStats().hits, beforeUntracked, 'an untracked file is a miss')
    assert.deepEqual(await settle(repo), untracked)

    git(repo, ['add', '-A'])
    const beforeStaged = worktreeChangeCacheStats().hits
    const staged = await worktreeChanges(repo)
    assert.equal(staged.some((entry) => entry.path === 'new file.txt' && entry.status.startsWith('A')), true, 'index changes invalidate')
    assert.equal(worktreeChangeCacheStats().hits, beforeStaged, 'a staged change is a miss')
    assert.deepEqual(await settle(repo), staged)

    git(repo, ['commit', '-q', '-m', 'change and add'])
    const beforeCommit = worktreeChangeCacheStats().hits
    assert.deepEqual(await worktreeChanges(repo), [], 'a commit changes HEAD and invalidates the staged/untracked answer')
    assert.equal(worktreeChangeCacheStats().hits, beforeCommit, 'a commit is a miss')
    assert.deepEqual(await settle(repo), [])

    // A linked worktree has its own worktree bytes but shares the repository cache.
    const wt = path.join(root, 'wt')
    git(repo, ['worktree', 'add', '-q', '-b', 'dirty-wt', wt])
    assert.deepEqual(await settle(wt), [])
    fs.writeFileSync(path.join(wt, 'worker-change.txt'), 'wip\n')
    const dirty = await worktreeChanges(wt)
    assert.equal(dirty.some((entry) => entry.path === 'worker-change.txt' && entry.status === '??'), true)
    assert.deepEqual(await settle(wt), dirty)
  } finally {
    removeTemp(root)
  }
})

test('range cache uses commit ids, never symbolic ranges, and invalidates repository config', async () => {
  const { root, repo } = seedRepo()
  try {
    const base = git(repo, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(repo, 'first.txt'), 'first\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'first'])
    const tip = git(repo, ['rev-parse', 'HEAD'])
    assert.equal(rangeUsesCommitIds(`${base}..${tip}`), true)
    assert.equal(rangeUsesCommitIds(`${base}..HEAD`), false, 'a symbolic range is never a cache key')

    __testResetRangeFactCache()
    const first = await diffChanges(repo, `${base}..${tip}`)
    assert.deepEqual(first.map((entry) => entry.path), ['first.txt'])
    assert.equal(rangeFactCacheStats().stores, 1)
    const second = await diffChanges(repo, `${base}..${tip}`)
    assert.deepEqual(second, first)
    assert.notStrictEqual(second, first, 'cached entries are returned as fresh copies')
    assert.notStrictEqual(second[0], first[0])
    assert.equal(rangeFactCacheStats().hits, 1)

    // The same symbolic text denotes a different pair after a commit: no stale [].
    const symbolicBefore = await diffChanges(repo, `${base}..HEAD`)
    assert.equal(symbolicBefore.length, 1)
    fs.writeFileSync(path.join(repo, 'second.txt'), 'second\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'second'])
    const tip2 = git(repo, ['rev-parse', 'HEAD'])
    const symbolicAfter = await diffChanges(repo, `${base}..HEAD`)
    assert.deepEqual(symbolicAfter.map((entry) => entry.path).sort(), ['first.txt', 'second.txt'], 'symbolic range observed the new HEAD')
    assert.equal(rangeFactCacheStats().hits, 1, 'symbolic reads do not touch the range cache')

    // Immutable old range keeps its old answer; the new tip id is a fresh key.
    const newRange = await diffChanges(repo, `${base}..${tip2}`)
    assert.deepEqual(newRange.map((entry) => entry.path).sort(), ['first.txt', 'second.txt'])
    assert.equal(rangeFactCacheStats().stores, 2)
    const oldAgain = await diffChanges(repo, `${base}..${tip}`)
    assert.deepEqual(oldAgain.map((entry) => entry.path), ['first.txt'])

    const display = await gitAdapter(repo, ['diff', '--name-status', `${base}..${tip2}`])
    assert.match(display, /second\.txt/)
    assert.equal(await gitAdapter(repo, ['diff', '--name-status', `${base}..${tip2}`]), display)
    assert.ok(rangeFactCacheStats().hits >= 2, 'display git range facts are cached too')

    // A changed repository config file changes the validation stamp.
    const beforeConfig = rangeFactCacheStats()
    fs.appendFileSync(path.join(repo, '.git', 'config'), '\n# cache-invalidating config edit\n')
    assert.deepEqual(await diffChanges(repo, `${base}..${tip2}`), newRange)
    const afterConfig = rangeFactCacheStats()
    assert.equal(afterConfig.misses > beforeConfig.misses, true, 'config edit is a miss')
    assert.equal(afterConfig.stores > beforeConfig.stores, true)

    // A failed probe is never cached.
    const storesBeforeFailure = rangeFactCacheStats().stores
    await assert.rejects(() => diffChanges(repo, `${'0'.repeat(40)}..${tip2}`))
    assert.equal(rangeFactCacheStats().stores, storesBeforeFailure, 'failed git diff stores nothing')
  } finally {
    removeTemp(root)
  }
})

test('F293-4: status probe racing a workspace edit is not cached under the post-probe stamp', async () => {
  const { root, repo } = seedRepo()
  try {
    __testResetWorktreeChangeCache()
    let hookCalls = 0
    // The probe answers from the pre-edit checkout; the hook then edits
    // README before the cache's post-probe validation runs.
    const raced = await worktreeChanges(repo, {
      __testAfterProbe: ({ kind }) => {
        if (kind !== 'worktree-changes') return
        hookCalls += 1
        fs.writeFileSync(path.join(repo, 'README.md'), 'edited while status was in flight\n')
      },
    })
    assert.equal(hookCalls, 1, 'the probe completed and the concurrent edit ran before validation')
    assert.deepEqual(raced, [], 'the probe itself observed the pre-edit checkout')
    let stats = worktreeChangeCacheStats()
    assert.equal(stats.stores, 0, 'an answer whose fingerprint changed during the probe is never stored')
    assert.equal(stats.skipped, 1)
    assert.equal(stats.size, 0)
    // The poisoned-cache failure mode: the edited checkout's stamp would be
    // stored with the old clean answer, so a follow-up read would wrongly
    // return [] from a cache hit. The fixed code keeps re-probing until a
    // stable probe stores the dirty answer; every single read must see it.
    let next = null
    let stored = false
    for (let attempt = 0; attempt < 10; attempt += 1) {
      next = await worktreeChanges(repo)
      assert.equal(next.some((entry) => entry.path === 'README.md' && /M/.test(entry.status)), true, 'every read must observe the concurrent edit, never a poisoned []')
      stats = worktreeChangeCacheStats()
      assert.equal(stats.hits, 0, 'no raced or unsettled answer was served as a hit')
      if (stats.stores === 1) {
        stored = true
        break
      }
    }
    assert.equal(stored, true, 'a stable follow-up probe stores its verified dirty answer')
    assert.deepEqual(await worktreeChanges(repo), next)
    assert.equal(worktreeChangeCacheStats().hits, 1)
  } finally {
    removeTemp(root)
  }
})

test('F293-4: worktree registry probe racing a worktree add is not cached under the post-probe stamp', async () => {
  const { root, repo } = seedRepo()
  try {
    __testResetWorktreeListCache()
    const wt = path.join(root, 'raced-worktree')
    let hookCalls = 0
    const raced = await listWorktrees(repo, {
      __testAfterProbe: ({ kind }) => {
        if (kind !== 'worktree-list') return
        hookCalls += 1
        git(repo, ['worktree', 'add', '-q', '-b', 'race-branch', wt])
      },
    })
    assert.equal(hookCalls, 1)
    assert.equal(raced.length, 1, 'the probe observed the registry before the add')
    let stats = worktreeListCacheStats()
    assert.equal(stats.stores, 0, 'the pre-add registry answer is not stored under the post-add stamp')
    assert.equal(stats.skipped, 1)
    assert.equal(stats.size, 0)
    // With the old post-as-before stamp the stale single-entry registry would
    // be a cache hit here and hide the added worktree indefinitely.
    const after = await listWorktrees(repo)
    assert.equal(after.length, 2)
    assert.equal(after.some((entry) => path.resolve(entry.path) === path.resolve(wt) && entry.branch === 'race-branch'), true, 'the added worktree is observed on the next read')
    stats = worktreeListCacheStats()
    assert.equal(stats.hits, 0)
    assert.equal(stats.stores, 1)
    assert.deepEqual(await listWorktrees(repo), after)
    assert.equal(worktreeListCacheStats().hits, 1)
  } finally {
    removeTemp(root)
  }
})

test('F293-4: git range-fact probe racing a repository config edit is not cached under the post-probe stamp', async () => {
  const { root, repo } = seedRepo()
  try {
    const base = git(repo, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(repo, 'first.txt'), 'first\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'first'])
    const tip = git(repo, ['rev-parse', 'HEAD'])
    const range = `${base}..${tip}`
    __testResetRangeFactCache()
    let hookCalls = 0
    const raced = await gitAdapter(repo, ['diff', range], {
      __testAfterProbe: ({ kind }) => {
        if (kind !== 'range-fact') return
        hookCalls += 1
        // A diff-affecting repository config edit racing the patch probe.
        fs.appendFileSync(path.join(repo, '.git', 'config'), '\n[diff]\n\tnoprefix = true\n')
      },
    })
    assert.equal(hookCalls, 1)
    assert.match(raced, /^diff --git a\/first\.txt b\/first\.txt/m, 'the probe rendered the patch under the old config')
    let stats = rangeFactCacheStats()
    assert.equal(stats.stores, 0, 'the old-config patch is not stored under the new config stamp')
    assert.equal(stats.skipped, 1)
    assert.equal(stats.size, 0)
    // A poisoned cache would answer with the old a/ b/ header here; the fixed
    // cache misses, re-probes under the new config and then stores that answer.
    const fresh = await gitAdapter(repo, ['diff', range])
    assert.doesNotMatch(fresh, /^diff --git a\/first\.txt b\/first\.txt/m, 'the next read re-probes under the edited config')
    assert.match(fresh, /^diff --git first\.txt first\.txt/m)
    stats = rangeFactCacheStats()
    assert.equal(stats.hits, 0)
    assert.equal(stats.stores, 1)
    assert.equal(await gitAdapter(repo, ['diff', range]), fresh)
    assert.equal(rangeFactCacheStats().hits, 1, 'a stable probe answer is cached and reused')
  } finally {
    removeTemp(root)
  }
})

test('F293-4: diffChanges probe racing a repository config edit is not cached under the post-probe stamp', async () => {
  const { root, repo } = seedRepo()
  try {
    const base = git(repo, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(repo, 'first.txt'), 'first\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'first'])
    const tip = git(repo, ['rev-parse', 'HEAD'])
    const range = `${base}..${tip}`
    __testResetRangeFactCache()
    let hookCalls = 0
    const raced = await diffChanges(repo, range, {
      __testAfterProbe: ({ kind }) => {
        if (kind !== 'range-entries') return
        hookCalls += 1
        fs.appendFileSync(path.join(repo, '.git', 'config'), '\n# raced config edit\n')
      },
    })
    assert.equal(hookCalls, 1)
    assert.deepEqual(raced.map((entry) => entry.path), ['first.txt'])
    let stats = rangeFactCacheStats()
    assert.equal(stats.stores, 0, 'structured range entries from a raced probe are not stored')
    assert.equal(stats.skipped, 1)
    assert.equal(stats.size, 0)
    const fresh = await diffChanges(repo, range)
    assert.deepEqual(fresh, raced)
    stats = rangeFactCacheStats()
    assert.equal(stats.hits, 0, 'the raced answer was not a cache hit')
    assert.equal(stats.stores, 1)
    assert.deepEqual(await diffChanges(repo, range), fresh)
    assert.equal(rangeFactCacheStats().hits, 1)
  } finally {
    removeTemp(root)
  }
})

test('F293-4: repo resolution probes racing a branch switch are not cached under the post-probe stamp', async () => {
  const { root, repo } = seedRepo()
  try {
    __testResetRepoResolutionCache()
    let hookCalls = 0
    const raced = await resolveRepo(repo, {
      __testAfterProbe: ({ kind }) => {
        if (kind !== 'repo-resolution') return
        hookCalls += 1
        git(repo, ['checkout', '-q', '-b', 'raced-branch'])
      },
    })
    assert.equal(hookCalls, 1)
    assert.equal(raced.branch, 'main', 'the probes observed the branch before the concurrent switch')
    let stats = repoResolutionCacheStats()
    assert.equal(stats.stores, 0)
    assert.equal(stats.skipped, 1)
    assert.equal(stats.size, 0)
    const next = await resolveRepo(repo)
    assert.equal(next.branch, 'raced-branch', 'the next resolution observes the switched branch')
    stats = repoResolutionCacheStats()
    assert.equal(stats.hits, 0)
    assert.equal(stats.stores, 1)
  } finally {
    removeTemp(root)
  }
})

test('read-only state snapshot cache is invalidated by writes and errors never leak a stale document', async () => {
  const { root, repo } = seedRepo()
  try {
    const deps = createDefaultDeps()
    const paths = pathsFor(path.join(repo, '.git'))
    fs.mkdirSync(paths.dir, { recursive: true })
    const valid = {
      schemaVersion: 5,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
      base: 'main',
      towerAgentId: 'tower-test',
      missions: [],
      roster: [],
      reviews: [],
      findings: [],
    }
    fs.writeFileSync(paths.state, `${JSON.stringify(valid, null, 2)}\n`, 'utf8')
    __testResetStateSnapshots()
    // Rework N372.1: an in-memory/synthetic store whose stat has only a zero
    // mtime cannot prove a rewrite is a different file. Snapshots must be
    // disabled for it: two read-only loads parse fresh and never share a
    // snapshot object even though the path and zero mtime are identical.
    const zeroMtimeStore = {
      ...deps.store,
      stat: async () => ({ mtimeMs: 0, isDirectory: () => false }),
    }
    const zeroFirst = await loadStateFile({ store: zeroMtimeStore, paths, readOnly: true })
    assert.equal(zeroFirst.state.revision, 1)
    fs.writeFileSync(paths.state, `${JSON.stringify({ ...valid, revision: 1, updatedAt: 9 }, null, 2)}\n`, 'utf8')
    const zeroSecond = await loadStateFile({ store: zeroMtimeStore, paths, readOnly: true })
    assert.notStrictEqual(zeroSecond.state, zeroFirst.state, 'zero-mtime stores never receive a stale snapshot')
    assert.equal(zeroSecond.state.updatedAt, 9, 'the rewritten document is parsed fresh')
    assert.equal(stateSnapshotStats().hits, 0, 'no snapshot hit is possible without a real stat identity')
    assert.equal(stateSnapshotStats().stores, 0, 'no snapshot is stored for a zero-identity stat')
    // Restore the canonical document and counters before the real-store checks.
    fs.writeFileSync(paths.state, `${JSON.stringify(valid, null, 2)}\n`, 'utf8')
    __testResetStateSnapshots()
    // If this seed shape is not a valid current document, the test must say so
    // rather than silently exercise another path.
    const first = await loadStateFile({ store: deps.store, paths, readOnly: true })
    assert.equal(first.state.revision, 1)
    assert.equal(stateSnapshotStats().stores, 1)
    const second = await loadStateFile({ store: deps.store, paths, readOnly: true })
    assert.strictEqual(second.state, first.state, 'unchanged read-only load reuses the validated snapshot')
    assert.equal(stateSnapshotStats().hits, 1)

    // A mutation load never opts into the read-only snapshot.
    const mutation = await loadStateFile({ store: deps.store, paths })
    assert.notStrictEqual(mutation.state, first.state)
    assert.equal(stateSnapshotStats().hits, 1, 'mutation load does not add a snapshot hit')

    // A persisted revision change must be visible to the very next read. Use
    // the production atomic writer: on Windows an in-place overwrite of the
    // same length can land inside the filesystem timestamp granularity tick
    // with the same inode and size, so its stat identity is not a new file.
    const revised = { ...valid, revision: 2, updatedAt: 2 }
    await writeJsonAtomic(paths.state, revised)
    const third = await loadStateFile({ store: deps.store, paths, readOnly: true })
    assert.equal(third.state.revision, 2, 'a state write invalidates the cached snapshot')
    assert.equal(stateSnapshotStats().hits, 1)
    assert.equal(stateSnapshotStats().stores, 2)

    // Corrupt state: the error is reported, the old snapshot is dropped, and a
    // restored document (different revision again) is loaded fresh.
    fs.writeFileSync(paths.state, '{"broken":', 'utf8')
    await assert.rejects(
      () => loadStateFile({ store: deps.store, paths, readOnly: true }),
      (error) => error.code === 'state-corrupt',
      'corrupt state is reported, never masked by the older snapshot',
    )
    assert.equal(stateSnapshotStats().size, 0, 'the failed read removed the stale entry')
    const restored = { ...valid, revision: 3, updatedAt: 3 }
    fs.writeFileSync(paths.state, `${JSON.stringify(restored, null, 2)}\n`, 'utf8')
    const afterError = await loadStateFile({ store: deps.store, paths, readOnly: true })
    assert.equal(afterError.state.revision, 3, 'the restored document is observed after the error path')

    // A newer unsupported schema rejects and also cannot leave leakage behind.
    const newer = { ...valid, schemaVersion: 999, revision: 4 }
    fs.writeFileSync(paths.state, `${JSON.stringify(newer, null, 2)}\n`, 'utf8')
    await assert.rejects(
      () => loadStateFile({ store: deps.store, paths, readOnly: true }),
      (error) => error.code === 'state-version-unsupported',
    )
    assert.equal(stateSnapshotStats().size, 0)
    const final = { ...valid, revision: 5, updatedAt: 5 }
    fs.writeFileSync(paths.state, `${JSON.stringify(final, null, 2)}\n`, 'utf8')
    const last = await loadStateFile({ store: deps.store, paths, readOnly: true })
    assert.equal(last.state.revision, 5)
  } finally {
    removeTemp(root)
  }
})
