import './helpers/ptc-stub.mjs'
// #405: low-level disposable cleanup is physical only.
//
// A survey sandbox or review checkout is removed by a caller that already holds
// the repository Git operation right. The low-level capability never acquires
// the Git lock again, writes no state, appends no activity, and sets no legacy
// cleanup-error fields; it returns a structured outcome (`removed`,
// `already-gone`, `refused`, `failed`). The existing manual wrappers still take
// the Git lock themselves, one bounded attempt at a time.
//
// Run with: node --test tests/disposable-cleanup.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { removeDisposableReviewCheckout, removeDisposableWorktree } from '../app/disposableCleanup.js'
import { removeReviewCheckout } from '../app/reviewCheckout.js'
import { cleanupSandbox, removeSandbox } from '../app/sandbox.js'

const ZERO_WRITES = Object.freeze({
  gitLockReentry: 0,
  stateLock: 0,
  writeState: 0,
  appendActivity: 0,
  stateCommitted: 0,
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function writeRepoConfig(repo, config) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`)
}

async function setup(prefix, config = null) {
  const { root, repo } = seedRepo(prefix)
  if (config) writeRepoConfig(repo, config)
  const tower = await Tower.open(repo)
  await tower.init({})
  return { root, repo, tower }
}

async function provisionSandbox(tower) {
  const planned = await tower.plan({ missions: [{ title: 'Inspect the seed commit', kind: 'survey' }] })
  const mission = planned.missions[0]
  const provisioned = await tower.provision({ missionId: mission.id })
  assert.equal(typeof provisioned.sandbox, 'string', 'detached survey provisioning returns a sandbox path')
  return { mission, sandbox: provisioned.sandbox }
}

function addDetachedCheckout(tower, name) {
  const parent = path.join(path.dirname(tower.root), 'checkouts')
  fs.mkdirSync(parent, { recursive: true })
  const checkout = path.join(parent, name)
  git(tower.root, ['worktree', 'add', '--detach', checkout, 'HEAD'])
  return checkout
}

async function isRegistered(tower, target) {
  const entries = await tower.deps.vcs.listWorktrees(tower.root)
  return entries.some((entry) => entry.path && path.resolve(entry.path) === path.resolve(target))
}

function fileText(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

function snapshot(tower) {
  const state = fileText(tower.paths.state)
  return {
    state,
    activity: fileText(tower.paths.activity),
    revision: JSON.parse(state).revision,
  }
}

function assertUnchanged(tower, before) {
  const after = snapshot(tower)
  assert.equal(after.state, before.state, 'state.json bytes must be unchanged')
  assert.equal(after.revision, before.revision, 'the state revision must be unchanged')
  assert.equal(after.activity, before.activity, 'the activity log must be unchanged')
}

/**
 * Arm every write path the automatic cleanup runtime will later own. If the
 * low-level capability tries to take a lock or record a result, it throws or
 * bumps a counter instead of silently writing. A state commit hook would be the
 * self-trigger, so `onStateCommitted` is counted explicitly.
 */
function instrumentNoWrites(tower) {
  const calls = { ...ZERO_WRITES }
  const restores = []
  const replace = (target, key, replacement) => {
    const hadOwn = Object.hasOwn(target, key)
    const original = target[key]
    target[key] = replacement
    restores.push(() => {
      if (hadOwn) target[key] = original
      else delete target[key]
    })
  }
  // The real store port is frozen, so substitute a shallow copy for the low-level call.
  const originalDeps = tower.deps
  tower.deps = {
    ...originalDeps,
    store: {
      ...originalDeps.store,
      withGitLock: async () => {
        calls.gitLockReentry += 1
        throw new Error('low-level disposable cleanup re-entered the repository Git lock')
      },
    },
  }
  restores.push(() => {
    tower.deps = originalDeps
  })
  replace(tower, 'withStateLock', async () => {
    calls.stateLock += 1
    throw new Error('low-level disposable cleanup took the state lock')
  })
  replace(tower, 'writeState', async () => {
    calls.writeState += 1
    throw new Error('low-level disposable cleanup wrote state')
  })
  replace(tower, 'appendActivity', async () => {
    calls.appendActivity += 1
    throw new Error('low-level disposable cleanup appended activity')
  })
  replace(tower, 'schedulerRuntime', {
    onStateCommitted() {
      calls.stateCommitted += 1
    },
  })
  return {
    calls,
    restore() {
      while (restores.length > 0) restores.pop()()
    },
  }
}

/** Run `fn` as a caller that already holds the real repository Git lock. */
async function underHeldGitLock(tower, fn) {
  assert.equal(fs.existsSync(tower.paths.gitLock), false, 'the Git lock starts released')
  const value = await tower.deps.store.withGitLock(
    tower.paths,
    async () => {
      assert.equal(fs.existsSync(tower.paths.gitLock), true, 'the caller holds the real repository Git lock')
      return fn()
    },
    { timeoutMs: 5000, phase: 'test-disposable-cleanup' },
  )
  assert.equal(fs.existsSync(tower.paths.gitLock), false, 'the caller releases the Git lock afterwards')
  return value
}

/** Call a low-level removal while the spy is armed and return both result and counts. */
async function observedLowLevel(tower, call) {
  return underHeldGitLock(tower, async () => {
    const spy = instrumentNoWrites(tower)
    try {
      const result = await call()
      return { result, calls: { ...spy.calls } }
    } finally {
      spy.restore()
    }
  })
}

/** Replace `tower.git` so `worktree remove` fails with a non-Git error for every bounded attempt. */
function overrideGitRemove(tower, onRemove) {
  const hadOwn = Object.hasOwn(tower, 'git')
  const original = tower.git
  tower.git = async (cwd, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'remove') return onRemove()
    return original.call(tower, cwd, args, options)
  }
  return () => {
    if (hadOwn) tower.git = original
    else delete tower.git
  }
}

test('held Git lock: sandbox removal succeeds, is idempotent, and writes nothing (#405)', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-sandbox-', { survey: { sandbox: 'detached' } })
  try {
    const { mission, sandbox } = await provisionSandbox(tower)
    const before = snapshot(tower)

    const { first, second, calls } = await underHeldGitLock(tower, async () => {
      const spy = instrumentNoWrites(tower)
      try {
        const first = await removeDisposableWorktree(tower, sandbox, { delayMs: 0 })
        const second = await removeDisposableWorktree(tower, sandbox, { delayMs: 0 })
        return { first, second, calls: { ...spy.calls } }
      } finally {
        spy.restore()
      }
    })

    assert.deepEqual(first, { ok: true, removed: true, attempts: 1, outcome: 'removed' })
    assert.deepEqual(second, { ok: true, removed: false, attempts: 1, outcome: 'already-gone' }, 'a second removal is an idempotent no-op')
    assert.deepEqual(calls, ZERO_WRITES, 'the low-level capability neither re-entered the Git lock nor wrote state/activity or self-triggered')
    assert.equal(fs.existsSync(sandbox), false, 'the physical checkout is gone')
    assert.equal(await isRegistered(tower, sandbox), false, 'git no longer registers the sandbox')
    assertUnchanged(tower, before)

    // The caller owns the record: low-level success leaves sandbox recorded and
    // invents neither a cleanup error nor the manual success stamp.
    const recorded = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal(recorded.sandbox, sandbox, 'the low-level removal leaves the state record to its caller')
    assert.equal(recorded.sandboxCleanupError, undefined, 'no legacy cleanup-error field is written')
    assert.equal(recorded.sandboxRemovedAt, undefined, 'the manual success stamp is written only by the manual wrapper')

    // The explicit manual wrapper still records its exact success fields and activity.
    const manual = await cleanupSandbox(tower, mission.id)
    assert.equal(manual.ok, true)
    assert.equal(manual.outcome, 'already-gone')
    assert.equal(manual.removed, false)
    assert.equal(manual.path, sandbox)
    const after = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal('sandbox' in after, false)
    assert.equal(typeof after.sandboxRemovedAt, 'number')
    assert.equal(after.sandboxCleanupError, undefined)
    const activity = fs
      .readFileSync(tower.paths.activity, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
    assert.ok(
      activity.some((entry) => entry.type === 'sandbox' && entry.missionId === mission.id && entry.text === `removed detached sandbox at ${sandbox}`),
      'manual cleanup keeps its original success activity wording',
    )
  } finally {
    removeTemp(root)
  }
})

test('held Git lock: sandbox refusal and non-Git failure retry boundedly, retain the path, and write nothing (#405)', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-sandbox-fail-', { survey: { sandbox: 'detached' } })
  try {
    const { mission, sandbox } = await provisionSandbox(tower)
    const before = snapshot(tower)

    // A real git refusal: `worktree remove --force` fails while the worktree is locked.
    git(tower.root, ['worktree', 'lock', sandbox])
    let refused
    try {
      refused = await observedLowLevel(tower, () => removeDisposableWorktree(tower, sandbox, { delayMs: 0 }))
    } finally {
      git(tower.root, ['worktree', 'unlock', sandbox])
    }
    assert.equal(refused.result.ok, false)
    assert.equal(refused.result.removed, false)
    assert.equal(refused.result.attempts, 3, 'the bounded retry budget is unchanged')
    assert.equal(refused.result.outcome, 'refused', 'a non-zero Git refusal is distinguishable from an infrastructure failure')
    assert.match(refused.result.error, /locked working tree/)
    assert.deepEqual(refused.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(sandbox), true, 'the refused checkout is retained')
    assert.equal(await isRegistered(tower, sandbox), true)
    assertUnchanged(tower, before)
    let recorded = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal(recorded.sandbox, sandbox)
    assert.equal(recorded.sandboxCleanupError, undefined)
    assert.equal(recorded.sandboxRemovedAt, undefined)

    // A non-Git failure exhausts the same bounded budget and is labelled `failed`.
    let attempts = 0
    const restoreGit = overrideGitRemove(tower, () => {
      attempts += 1
      throw new Error('simulated busy sandbox')
    })
    let failed
    try {
      failed = await observedLowLevel(tower, () => removeDisposableWorktree(tower, sandbox, { delayMs: 0 }))
    } finally {
      restoreGit()
    }
    assert.equal(attempts, 3, 'a non-Git failure is retried within the same bound')
    assert.equal(failed.result.ok, false)
    assert.equal(failed.result.removed, false)
    assert.equal(failed.result.attempts, 3)
    assert.equal(failed.result.outcome, 'failed')
    assert.match(failed.result.error, /simulated busy sandbox/)
    assert.deepEqual(failed.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(sandbox), true)
    assertUnchanged(tower, before)
    recorded = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal(recorded.sandbox, sandbox)
    assert.equal(recorded.sandboxCleanupError, undefined)
  } finally {
    removeTemp(root)
  }
})

test('held Git lock: review checkout and empty-shell removal work without writes or lock re-entry (#405)', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-review-')
  try {
    const checkout = addDetachedCheckout(tower, 'M1-review-reviewer-a')
    const before = snapshot(tower)

    const removed = await observedLowLevel(tower, () => removeDisposableReviewCheckout(tower, checkout, { delayMs: 0 }))
    assert.deepEqual(removed.result, { ok: true, removed: true, attempts: 1, outcome: 'removed' })
    assert.deepEqual(removed.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(checkout), false)
    assert.equal(await isRegistered(tower, checkout), false)
    assertUnchanged(tower, before)

    const again = await observedLowLevel(tower, () => removeDisposableReviewCheckout(tower, checkout, { delayMs: 0 }))
    assert.deepEqual(again.result, { ok: true, removed: false, attempts: 1, outcome: 'already-gone' })
    assert.deepEqual(again.calls, ZERO_WRITES)
    assertUnchanged(tower, before)

    // #214: a registration already removed but an empty directory shell left behind.
    const shellParent = path.join(path.dirname(tower.root), 'checkouts')
    const shell = path.join(shellParent, 'M2-review-shell')
    fs.mkdirSync(shell, { recursive: true })
    const shellRemoved = await observedLowLevel(tower, () => removeDisposableReviewCheckout(tower, shell, { delayMs: 0 }))
    assert.deepEqual(shellRemoved.result, { ok: true, removed: true, attempts: 1, outcome: 'removed' })
    assert.deepEqual(shellRemoved.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(shell), false, 'an unregistered empty shell is removed physically')
    assertUnchanged(tower, before)

    // A non-empty directory is still kept: the low-level review capability keeps the old advisory behavior.
    const keptShell = path.join(shellParent, 'M3-review-nonempty')
    fs.mkdirSync(keptShell, { recursive: true })
    fs.writeFileSync(path.join(keptShell, 'notes.txt'), 'operator notes\n')
    const kept = await observedLowLevel(tower, () => removeDisposableReviewCheckout(tower, keptShell, { delayMs: 0 }))
    assert.deepEqual(kept.result, { ok: true, removed: false, attempts: 1, outcome: 'already-gone' })
    assert.deepEqual(kept.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(path.join(keptShell, 'notes.txt')), true)
    assertUnchanged(tower, before)
  } finally {
    removeTemp(root)
  }
})

test('held Git lock: review checkout refusal and non-Git failure retain the checkout and write nothing (#405)', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-review-fail-')
  try {
    const checkout = addDetachedCheckout(tower, 'M1-review-locked')
    const before = snapshot(tower)

    git(tower.root, ['worktree', 'lock', checkout])
    let refused
    try {
      refused = await observedLowLevel(tower, () => removeDisposableReviewCheckout(tower, checkout, { delayMs: 0 }))
    } finally {
      git(tower.root, ['worktree', 'unlock', checkout])
    }
    assert.equal(refused.result.ok, false)
    assert.equal(refused.result.removed, false)
    assert.equal(refused.result.attempts, 3)
    assert.equal(refused.result.outcome, 'refused')
    assert.match(refused.result.error, /locked working tree/)
    assert.equal(refused.result.emptyDirectoryCheck, undefined, 'a refused worktree never reaches shell cleanup')
    assert.deepEqual(refused.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(checkout), true, 'the refused review checkout is retained')
    assert.equal(await isRegistered(tower, checkout), true)
    assertUnchanged(tower, before)

    let attempts = 0
    const restoreGit = overrideGitRemove(tower, () => {
      attempts += 1
      throw new Error('simulated review checkout busy')
    })
    let failed
    try {
      failed = await observedLowLevel(tower, () => removeDisposableReviewCheckout(tower, checkout, { delayMs: 0 }))
    } finally {
      restoreGit()
    }
    assert.equal(attempts, 3)
    assert.equal(failed.result.ok, false)
    assert.equal(failed.result.removed, false)
    assert.equal(failed.result.attempts, 3)
    assert.equal(failed.result.outcome, 'failed')
    assert.match(failed.result.error, /simulated review checkout busy/)
    assert.deepEqual(failed.calls, ZERO_WRITES)
    assert.equal(fs.existsSync(checkout), true)
    assert.equal(await isRegistered(tower, checkout), true)
    assertUnchanged(tower, before)
  } finally {
    removeTemp(root)
  }
})

test('manual removeSandbox and removeReviewCheckout still acquire the Git lock per bounded attempt (#405)', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-manual-lock-')
  try {
    const first = addDetachedCheckout(tower, 'sandbox-one')
    const lockedSandbox = addDetachedCheckout(tower, 'sandbox-two')
    const review = addDetachedCheckout(tower, 'M1-review-manual')
    const lockedReview = addDetachedCheckout(tower, 'M2-review-manual')

    const originalDeps = tower.deps
    const realWithGitLock = originalDeps.store.withGitLock
    const lockCalls = []
    tower.deps = {
      ...originalDeps,
      store: {
        ...originalDeps.store,
        withGitLock: async (paths, fn, options) => {
          lockCalls.push(options?.phase ?? null)
          return realWithGitLock(paths, fn, options)
        },
      },
    }
    try {
      const removed = await removeSandbox(tower, first, { delayMs: 0 })
      assert.equal(removed.ok, true)
      assert.equal(removed.removed, true)
      assert.equal(removed.outcome, 'removed')
      assert.equal(fs.existsSync(first), false)
      assert.deepEqual(lockCalls, ['sandbox-cleanup'], 'manual removeSandbox acquires its original Git lock phase')

      const gone = await removeSandbox(tower, first, { delayMs: 0 })
      assert.equal(gone.ok, true)
      assert.equal(gone.removed, false)
      assert.equal(gone.outcome, 'already-gone')
      assert.deepEqual(lockCalls, ['sandbox-cleanup'], 'an unregistered path still needs no lock, as before')

      git(tower.root, ['worktree', 'lock', lockedSandbox])
      let refused
      try {
        refused = await removeSandbox(tower, lockedSandbox, { delayMs: 0 })
      } finally {
        git(tower.root, ['worktree', 'unlock', lockedSandbox])
      }
      assert.equal(refused.ok, false)
      assert.equal(refused.attempts, 3)
      assert.equal(refused.outcome, 'refused')
      assert.match(refused.error, /locked working tree/)
      assert.deepEqual(
        lockCalls,
        ['sandbox-cleanup', 'sandbox-cleanup', 'sandbox-cleanup', 'sandbox-cleanup'],
        'manual removeSandbox re-acquires the Git lock for each bounded attempt, as before',
      )
      assert.equal(fs.existsSync(lockedSandbox), true)

      const reviewRemoved = await removeReviewCheckout(tower, review, { delayMs: 0 })
      assert.equal(reviewRemoved.ok, true)
      assert.equal(reviewRemoved.removed, true)
      assert.equal(reviewRemoved.outcome, 'removed')
      assert.equal(fs.existsSync(review), false)
      assert.equal(lockCalls.length, 5, 'manual removeReviewCheckout acquires the Git lock itself for the physical removal')
      assert.deepEqual(lockCalls.slice(-1), ['sandbox-cleanup'])

      git(tower.root, ['worktree', 'lock', lockedReview])
      let reviewRefused
      try {
        reviewRefused = await removeReviewCheckout(tower, lockedReview, { delayMs: 0 })
      } finally {
        git(tower.root, ['worktree', 'unlock', lockedReview])
      }
      assert.equal(reviewRefused.ok, false)
      assert.equal(reviewRefused.attempts, 3)
      assert.equal(reviewRefused.outcome, 'refused')
      assert.equal(lockCalls.length, 8, 'manual removeReviewCheckout also locks each bounded attempt')
      assert.equal(fs.existsSync(lockedReview), true)
    } finally {
      tower.deps = originalDeps
    }
  } finally {
    removeTemp(root)
  }
})

test('R443 F337-1: a failed registration read is a failure, never observed absence', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-list-fail-')
  try {
    const target = addDetachedCheckout(tower, 'sandbox-list-fail')
    const originalDeps = tower.deps
    const originalVcs = originalDeps.vcs
    let probes = 0
    tower.deps = {
      ...originalDeps,
      vcs: {
        ...originalVcs,
        listWorktrees: async () => {
          probes += 1
          throw new Error('git worktree list unavailable')
        },
      },
    }
    let result
    try {
      result = await underHeldGitLock(tower, () =>
        removeDisposableWorktree(tower, target, { attempts: 2, delayMs: 0 }),
      )
    } finally {
      tower.deps = originalDeps
    }
    assert.equal(result.ok, false, 'an unreadable Git catalog cannot be an idempotent success')
    assert.equal(result.removed, false)
    assert.equal(result.attempts, 2)
    assert.equal(result.outcome, 'failed')
    assert.match(result.error, /cannot read the Git worktree registration.*git worktree list unavailable/)
    assert.equal(probes, 2, 'both bounded attempts failed at the initial registration probe')
    assert.equal(fs.existsSync(target), true, 'the still-registered directory was not touched')
    assert.equal(await isRegistered(tower, target), true)
  } finally {
    removeTemp(root)
  }
})

test('R443 F337-1: a removal refusal stays refused when the follow-up registration read fails', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-refusal-read-fail-')
  try {
    const target = addDetachedCheckout(tower, 'sandbox-refusal-read-fail')
    const originalDeps = tower.deps
    const originalVcs = originalDeps.vcs
    const originalList = originalVcs.listWorktrees
    let probes = 0
    tower.deps = {
      ...originalDeps,
      vcs: {
        ...originalVcs,
        listWorktrees: async (rootPath) => {
          probes += 1
          if (probes === 1) return originalList.call(originalVcs, rootPath)
          throw new Error('registration proof unavailable after refusal')
        },
      },
    }
    const refusal = Object.assign(new Error('fatal: locked working tree at sandbox-refusal-read-fail'), {
      name: 'GitError',
      code: 128,
    })
    let result
    try {
      result = await underHeldGitLock(tower, () =>
        removeDisposableWorktree(tower, target, {
          attempts: 2,
          delayMs: 0,
          removeStep: async () => {
            throw refusal
          },
        }),
      )
    } finally {
      tower.deps = originalDeps
    }
    assert.equal(result.ok, false)
    assert.equal(result.removed, false)
    assert.equal(result.attempts, 2)
    assert.equal(result.outcome, 'refused', 'the original Git refusal is not overwritten by a read failure')
    assert.match(result.error, /locked working tree/)
    assert.equal(probes, 3, 'one initial probe plus the failed follow-up and retry probes')
    assert.equal(fs.existsSync(target), true)
    assert.equal(await isRegistered(tower, target), true)
  } finally {
    removeTemp(root)
  }
})

test('R443 F337-1: a successful removal is not reported as removed when registration cannot be confirmed', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-verify-read-fail-')
  try {
    const target = addDetachedCheckout(tower, 'sandbox-verify-read-fail')
    const originalDeps = tower.deps
    const originalVcs = originalDeps.vcs
    const originalList = originalVcs.listWorktrees
    const originalGit = tower.git
    let probes = 0
    let failReads = false
    tower.deps = {
      ...originalDeps,
      vcs: {
        ...originalVcs,
        listWorktrees: async (rootPath) => {
          probes += 1
          if (failReads) throw new Error('post-removal registration list unavailable')
          return originalList.call(originalVcs, rootPath)
        },
      },
    }
    tower.git = async (cwd, args, options) => {
      const output = await originalGit.call(tower, cwd, args, options)
      if (args[0] === 'worktree' && args[1] === 'remove') failReads = true
      return output
    }
    let result
    try {
      result = await underHeldGitLock(tower, () =>
        removeDisposableWorktree(tower, target, { attempts: 2, delayMs: 0 }),
      )
    } finally {
      tower.git = originalGit
      tower.deps = originalDeps
    }
    assert.equal(result.ok, false, 'physical deletion alone does not confirm the registration is gone')
    assert.equal(result.removed, false)
    assert.equal(result.attempts, 2)
    assert.equal(result.outcome, 'failed')
    assert.match(result.error, /cannot read the Git worktree registration.*post-removal registration list unavailable/)
    assert.equal(probes, 3, 'initial, post-success verification and retry probes all ran')
    assert.equal(fs.existsSync(target), false, 'the bounded removal step did physically remove the checkout')
    assert.equal(await isRegistered(tower, target), false)
  } finally {
    removeTemp(root)
  }
})

test('R444 F337-2: an earlier refusal does not contaminate a later successful removal with an unconfirmed read', async () => {
  const { root, tower } = await setup('dsh-tower-disposable-retry-read-fail-')
  try {
    const target = addDetachedCheckout(tower, 'sandbox-retry-read-fail')
    const originalDeps = tower.deps
    const originalVcs = originalDeps.vcs
    const originalList = originalVcs.listWorktrees
    const originalGit = tower.git
    let probes = 0
    let failReads = false
    let removeCalls = 0
    tower.deps = {
      ...originalDeps,
      vcs: {
        ...originalVcs,
        listWorktrees: async (rootPath) => {
          probes += 1
          if (failReads) throw new Error('post-removal registration list unavailable after a later success')
          return originalList.call(originalVcs, rootPath)
        },
      },
    }
    const firstRefusal = Object.assign(new Error('fatal: locked working tree on the first attempt'), {
      name: 'GitError',
      code: 128,
    })
    const removeStep = async () => {
      removeCalls += 1
      if (removeCalls === 1) throw firstRefusal
      await originalGit.call(tower, tower.root, ['worktree', 'remove', '--force', target])
      failReads = true
    }
    let result
    try {
      result = await underHeldGitLock(tower, () =>
        removeDisposableWorktree(tower, target, { attempts: 2, delayMs: 0, removeStep }),
      )
    } finally {
      tower.git = originalGit
      tower.deps = originalDeps
    }
    assert.equal(result.ok, false)
    assert.equal(result.removed, false)
    assert.equal(result.attempts, 2)
    assert.equal(result.outcome, 'failed', 'the final diagnostic is a read failure after the later removal succeeded')
    assert.match(result.error, /cannot read the Git worktree registration.*post-removal registration list unavailable after a later success/)
    assert.doesNotMatch(result.error, /locked working tree on the first attempt/, 'the stale attempt-1 refusal is discarded')
    assert.equal(removeCalls, 2, 'attempt 1 refused, attempt 2 removed')
    assert.equal(probes, 4, 'before/after attempt 1, before attempt 2 and the failed post-removal probe')
    assert.equal(fs.existsSync(target), false)
    assert.equal(await isRegistered(tower, target), false)
  } finally {
    removeTemp(root)
  }
})
