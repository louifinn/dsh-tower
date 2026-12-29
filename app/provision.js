// `tower_provision` use case, split into three phases (#51):
//
//   prepare — mission/base commit/worktree identity, all lock-free.
//   act     — revalidate the prepared revision, then the git mutation (and its
//             supporting exclude/canonical reads) under the git mutex.
//   commit  — one short state lock revalidates the revision and that the
//             mission still has no worktree, then records it. A rejected
//             commit rolls the created worktree/branch (or survey sandbox)
//             back outside the lock.
//
// #148 W2: a survey resolves its placement through its shape. `shared` keeps the
// old no-provisioning path; `detached` creates a disposable detached worktree at
// the recorded readCommit (no branch, no baseCommit, never merged).
import path from 'node:path'
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import { provisioningFor } from '../domain/shapes/index.js'
import { linkTargetIdentity, linkTargetKeepReason, releaseRosterReservation } from './spawn.js'
import { cleanupSandbox } from './sandbox.js'
import { resolveBaseTip } from './landing.js'
import {
  baseCommitChoice,
  createdWorktreeResult,
  detachedSandboxResult,
  existingWorktreeResult,
  hasMissionId,
  provisionActivityText,
  sandboxActivityText,
  sandboxPath,
  sharedProvisionResult,
  worktreeBranch,
  worktreePath,
  worktreeRecord,
  worktreeRoot,
} from '../domain/integration/provision.js'

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * Resolve the parent directory for mission checkouts and refuse an unsafe one.
 * @param {any} tower
 * @param {any} input
 * @returns {string}
 */
export function resolveCheckoutRoot(tower, input) {
  const root = worktreeRoot({
    worktreeRoot: input.worktreeRoot,
    configuredRoot: tower.config.worktrees.root,
    repoRoot: tower.root,
    commonDirHash: tower.deps.ids.shortHash(tower.commonDir),
  })
  if (!path.isAbsolute(root)) fail('worktreeRoot must be an absolute path')
  tower.assertOutside(root)
  return root
}

/**
 * True when `mission.sandbox` is a worktree registered with git and still at the
 * recorded readCommit. A recorded path that git no longer knows is treated as
 * gone so a failed cleanup does not wedge a re-provision; a registered sandbox
 * whose HEAD moved is a refusal (its contents are the worker's work, not ours
 * to discard silently).
 * @param {any} tower
 * @param {import('../types/index.js').Mission} mission
 * @returns {Promise<boolean>}
 */
async function sandboxIsCurrent(tower, mission) {
  const sandbox = /** @type {any} */ (mission).sandbox
  if (typeof sandbox !== 'string' || sandbox.length === 0) return false
  const entries = await tower.deps.vcs.listWorktrees(tower.root)
  const registered = entries.some((entry) => path.resolve(entry.path) === path.resolve(sandbox))
  if (!registered) return false
  const head = await tower.revParse(sandbox, 'HEAD')
  if (head !== mission.readCommit) {
    fail(
      `detached sandbox ${sandbox} is at ${String(head).slice(0, 12)}, not the recorded readCommit ${String(mission.readCommit).slice(0, 12)}; inspect it or remove it before provisioning again`,
    )
  }
  return true
}

/** Phase 1 of `Tower.provision` (#51). An existing checkout returns here. */
async function prepareProvision(tower, input) {
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === input.missionId)
  if (!mission) fail(`unknown mission "${input.missionId}"`, 'mission-not-found')
  const provisioning = provisioningFor(mission.kind, tower.config, mission)
  // A shared-checkout shape reads one commit in the main checkout: no branch,
  // no directory, no recorded worktree (#148 D1/D2).
  if (provisioning === 'shared') {
    return { early: sharedProvisionResult(mission, tower.root) }
  }
  // #148 W2: a detached survey owns a disposable checkout, not a mission
  // branch. The recorded readCommit is the only base it has.
  if (provisioning === 'detached') {
    const readCommit = mission.readCommit
    if (typeof readCommit !== 'string' || readCommit.length === 0) {
      fail('a detached survey needs the commit it reads (readCommit); re-plan the survey from a resolved base', 'invalid-argument')
    }
    if (await sandboxIsCurrent(tower, mission)) {
      return { early: detachedSandboxResult(mission, /** @type {string} */ (mission.sandbox), false) }
    }
    const root = resolveCheckoutRoot(tower, input)
    await tower.deps.store.ensureDir(root)
    const wtPath = sandboxPath(root, mission.id)
    if (await tower.deps.store.exists(wtPath)) fail(`sandbox path already exists: ${wtPath}`)
    return { stateRevision: state.revision, missionId: mission.id, mode: 'detached', readCommit, wtPath }
  }
  if (mission.worktree) {
    await tower.assertWorktree(mission.worktree)
    return { early: existingWorktreeResult(mission, mission.worktree) }
  }
  const needsSnapshot = !input.baseCommit && input.includeDirtyBase !== false
  const snapshotCommitValid =
    needsSnapshot && state.snapshotCommit
      ? (await tower.tryGit(tower.root, ['cat-file', '-e', `${state.snapshotCommit}^{commit}`])) !== null
      : false
  const choice = baseCommitChoice({
    baseCommit: input.baseCommit,
    includeDirtyBase: input.includeDirtyBase,
    snapshotCommit: state.snapshotCommit,
    snapshotCommitValid,
  })
  /** @type {{ commit: string, source: string, ref: string, base: string } | null} */
  let baseSource = null
  const baseCommit =
    'commit' in choice
      ? choice.commit
      : (baseSource = await resolveBaseTip(tower, state)).commit
  const branch = worktreeBranch(mission)
  const root = resolveCheckoutRoot(tower, input)
  await tower.deps.store.ensureDir(root)
  const wtPath = worktreePath(root, mission.id)
  if (await tower.deps.store.exists(wtPath)) fail(`worktree path already exists: ${wtPath}`)
  if ((await tower.tryGit(tower.root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) !== null) {
    fail(`branch already exists: ${branch}`)
  }
  return {
    stateRevision: state.revision,
    missionId: mission.id,
    baseCommit,
    branch,
    wtPath,
    ...(baseSource ? { baseSource } : {}),
  }
}

/** Phase 2 of `Tower.provision` (#51): no state lock, git work under the mutex. */
async function actProvision(tower, prepared) {
  return tower.deps.store.withGitLock(tower.paths, async () => {
    let fresh
    try {
      fresh = await tower.load()
    } catch (error) {
      return { phase: 'stale', detail: String(error?.message ?? error) }
    }
    if (fresh.revision !== prepared.stateRevision) {
      return { phase: 'stale', detail: `state revision changed from ${prepared.stateRevision} to ${fresh.revision}` }
    }
    const mission = fresh.missions.find((entry) => entry.id === prepared.missionId)
    if (!mission) return { phase: 'missing' }
    if (prepared.mode === 'detached') {
      if (await sandboxIsCurrent(tower, mission)) {
        return { phase: 'existing-sandbox', mission, sandbox: /** @type {any} */ (mission).sandbox }
      }
      if (await tower.deps.store.exists(prepared.wtPath)) fail(`sandbox path already exists: ${prepared.wtPath}`)
      // `--detach` creates no branch: the sandbox is a read-only commit checkout
      // that the agent may dirty, and it never participates in merge/stale-base.
      // The add itself is inside the rollback path: git can create and register
      // the checkout and still fail (a post-checkout hook, a checkout error),
      // and a leftover path would wedge every re-provision on the existence
      // check above (#M65 R1 P1).
      try {
        await tower.git(tower.root, ['worktree', 'add', '--detach', prepared.wtPath, prepared.readCommit])
        await tower.ensureExcluded(prepared.wtPath)
      } catch (error) {
        // The sandbox may exist but its creation/supporting workflow failed.
        // Remove only the checkout this call just created (the path existence
        // check ran immediately above, under the git mutex) so a failure never
        // wedges a re-provision.
        await removeCreatedCheckout(tower, prepared)
        throw error
      }
      return { phase: 'created-sandbox', sandbox: prepared.wtPath }
    }
    if (mission.worktree) {
      await tower.assertWorktree(mission.worktree)
      return { phase: 'existing', mission, worktree: mission.worktree }
    }
    if (await tower.deps.store.exists(prepared.wtPath)) fail(`worktree path already exists: ${prepared.wtPath}`)
    if ((await tower.tryGit(tower.root, ['show-ref', '--verify', '--quiet', `refs/heads/${prepared.branch}`])) !== null) {
      fail(`branch already exists: ${prepared.branch}`)
    }
    // The add itself is inside the rollback path: git creates the branch and
    // the registered checkout before its final steps, so an add failure can
    // leave either behind (#M65 R1 P1). The precheck above ran under the git
    // mutex, so whatever this call finds afterwards is its own.
    try {
      await tower.git(tower.root, ['worktree', 'add', '-b', prepared.branch, prepared.wtPath, prepared.baseCommit])
      await tower.ensureExcluded(prepared.wtPath)
      const worktree = worktreeRecord({
        path: prepared.wtPath,
        branch: prepared.branch,
        baseCommit: prepared.baseCommit,
        createdAt: Date.now(),
        realPath: await tower.deps.ownership.canonicalPath(prepared.wtPath),
      })
      return { phase: 'created', worktree }
    } catch (error) {
      // A partial creation must not leave an unrecorded worktree/branch behind.
      await removeCreatedCheckout(tower, prepared)
      throw error
    }
  }, tower.gitMutexOptions({ phase: 'provision' }))
}

/** Phase 3 of `Tower.provision` (#51): record the checkout under a short lock. */
async function commitProvision(tower, prepared, acted) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === prepared.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${prepared.missionId}"`)
    // Revision revalidation: the plan was built from prepared.stateRevision.
    if (state.revision !== prepared.stateRevision) return { phase: 'stale', revision: state.revision }
    const now = Date.now()
    if (prepared.mode === 'detached') {
      // Never overwrite a sandbox another writer recorded while git ran.
      if (mission.sandbox) return { phase: 'existing-sandbox', mission, sandbox: mission.sandbox }
      mission.sandbox = acted.sandbox
      mission.updatedAt = now
      state.revision += 1
      state.updatedAt = now
      try {
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
      } catch (error) {
        return { phase: 'persist-error', error }
      }
      await tower.appendActivity({
        at: now,
        type: 'sandbox',
        missionId: prepared.missionId,
        text: sandboxActivityText(acted.sandbox, prepared.readCommit),
      }).catch(() => {})
      return { phase: 'committed-sandbox', mission, sandbox: acted.sandbox }
    }
    // Never overwrite a worktree another writer recorded while git ran.
    if (mission.worktree) return { phase: 'existing', mission, worktree: mission.worktree }
    mission.worktree = acted.worktree
    mission.baseCommit = prepared.baseCommit
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    try {
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
    } catch (error) {
      return { phase: 'persist-error', error }
    }
    await tower.appendActivity({
      at: now,
      type: 'worktree',
      missionId: prepared.missionId,
      text: provisionActivityText(prepared.branch, prepared.wtPath, prepared.baseSource ? prepared.baseSource.source : null),
    }).catch(() => {})
    return { phase: 'committed', mission, worktree: acted.worktree }
  })
}

/**
 * Remove a checkout this provision call created. No lock is taken here: both
 * callers already hold the git mutex and ran the path/branch existence checks
 * immediately before creating, so every artifact found here belongs to this
 * call. It is also the rollback for a failed `git worktree add` itself, which
 * can fail after creating the branch or registering the checkout (#M65 R1 P1).
 * Each step is best-effort so a failure in one does not strand the other; the
 * caller still rethrows the original error.
 *
 * The branch is deleted only when it still points at the prepared base commit.
 * The existence precheck ran under the mutex, but git cannot prove who created a
 * same-named branch that appears in between, so a branch at another commit is
 * left untouched rather than discarded.
 * @param {any} tower
 * @param {{ mode?: string, wtPath: string, branch?: string, baseCommit?: string }} prepared
 */
async function removeCreatedCheckout(tower, prepared) {
  // Removing a registered checkout also deletes its directory. A worktree add
  // that failed before registration leaves no directory (git removes its own
  // target), so this step is a no-op for that case.
  await tower.git(tower.root, ['worktree', 'remove', '--force', prepared.wtPath]).catch(() => {})
  if (prepared.mode === 'detached' || !prepared.branch) return
  const tip = await tower.tryGit(tower.root, ['rev-parse', '--verify', '--quiet', `refs/heads/${prepared.branch}^{commit}`])
  if (tip === null) return
  const base = await tower.tryGit(tower.root, ['rev-parse', '--verify', '--quiet', `${prepared.baseCommit}^{commit}`])
  if (base === null || tip !== base) return
  await tower.git(tower.root, ['branch', '-D', prepared.branch]).catch(() => {})
}

/** Undo a created checkout outside the state lock (git mutex only). */
async function rollbackProvision(tower, prepared) {
  await tower.deps.store.withGitLock(tower.paths, async () => {
    await removeCreatedCheckout(tower, prepared)
  }, tower.gitMutexOptions({ phase: 'provision' }))
}

/**
 * #237 R2 P1: remove a recorded `node_modules` link before git deletes the
 * checkout. `git worktree remove --force` recurses into the checkout, and on
 * Windows a junction into the baseline checkout would make that recursion delete
 * the *target's* contents. Only the link this repository recorded is unlinked; a
 * link it did not create keeps the whole removal honest by refusing it.
 * @param {any} tower
 * @param {{ path: string, nodeModulesLink?: any }} worktree
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
async function unlinkRecordedDependencyLink(tower, worktree) {
  const store = tower.deps.store
  const registration = worktree?.nodeModulesLink
  if (!registration || typeof registration.path !== 'string') return { ok: true }
  let info = null
  try {
    info = await store.lstat(registration.path)
  } catch (error) {
    // A link that is already gone (ENOENT/ENOTDIR) needs nothing; an unreadable
    // one is kept rather than passed to the recursive git removal (fail closed).
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { ok: true }
    return {
      ok: false,
      reason: `the recorded dependency link ${registration.path} could not be inspected: ${String(error?.message ?? error).slice(0, 160)}`,
    }
  }
  if (!info || info.isSymbolicLink?.() !== true) return { ok: true }
  const resolved = path.resolve(registration.path)
  const expected = path.resolve(worktree.path, 'node_modules')
  if (resolved !== expected) {
    return { ok: false, reason: `the recorded dependency link ${resolved} is not inside ${worktree.path}` }
  }
  // #345: only unlink when the link provably resolves to the recorded target;
  // a retargeted or unresolvable/dangling link is kept and the record survives.
  const identity = await linkTargetIdentity(tower.deps?.ownership?.canonicalPath, registration.path, registration.target)
  if (identity.status !== 'match') {
    return { ok: false, reason: linkTargetKeepReason(identity, registration.target) }
  }
  try {
    await store.unlink(registration.path)
    delete worktree.nodeModulesLink
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      reason: `the recorded dependency link ${resolved} could not be unlinked: ${String(error?.message ?? error).slice(0, 160)}`,
    }
  }
}

/**
 * #237 R2 P1: roll back a checkout this spawn's pre-flight created but never
 * handed to a worker. A pre-flight that is refused (deadline or cancellation)
 * after `provision` used to leave the mission pointing at a worktree for a spawn
 * that never happened, so the caller retried into "worktree path already exists"
 * or a mission that looked staffed. This removes exactly the checkout the caller
 * was told about: the recorded path, the recorded link, and the branch only while
 * it still sits on the recorded base commit.
 *
 * Refuses (and says so) when the recorded worktree is no longer the one the
 * caller saw, so a concurrent writer's checkout is never discarded.
 *
 * #237 R3 P1: the path alone cannot prove ownership — a review spawn reports the
 * mission's own checkout as its worktree, so a path check against the recorded
 * record passes trivially and deletes a checkout the spawn only borrowed. The
 * caller therefore has to prove *when* the record was created (`createdAt`, a
 * stamp `worktreeRecord` always mints) and that the placement is one that really
 * creates worktrees; a mismatch is a `kept`, never a removal.
 * @param {any} tower
 * @param {{
 *   missionId: string,
 *   worktree: { path: string, branch?: string | null, baseCommit?: string | null },
 *   createdAt?: number | null,
 *   provisioning?: string | null,
 * }} input
 * @returns {Promise<{ state: 'removed' | 'none' | 'kept', path?: string, reason?: string, branchRemoved?: boolean }>}
 */
export async function removeProvisionedWorktree(tower, input) {
  const target = input?.worktree
  if (!target || typeof target.path !== 'string' || target.path.length === 0) return { state: 'none' }
  if (input?.provisioning === 'review-checkout') {
    // A review spawn borrows the completed mission's branch checkout for its
    // briefing; the only thing it creates is the detached review checkout, and
    // rolling that back is `removeReviewCheckout`'s job, not this one.
    return {
      state: 'kept',
      path: target.path,
      reason: 'a review spawn borrows the mission worktree instead of creating it',
    }
  }
  const removed = await tower.deps.store.withGitLock(tower.paths, async () => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    const recorded = mission?.worktree
    if (!recorded || typeof recorded.path !== 'string') return { state: 'none' }
    if (path.resolve(recorded.path) !== path.resolve(target.path)) {
      return {
        state: 'kept',
        path: recorded.path,
        reason: `the mission records a different worktree (${recorded.path}) than this pre-flight created`,
      }
    }
    // The record must be the one this pre-flight minted: its creation stamp is
    // the only fact a borrowed checkout cannot borrow as well.
    const claimed = Number(input?.createdAt)
    if (!Number.isFinite(claimed) || claimed <= 0) {
      return {
        state: 'kept',
        path: recorded.path,
        reason: 'this call did not record when it created the worktree, so it cannot prove the record is its own',
      }
    }
    if (recorded.createdAt !== claimed) {
      return {
        state: 'kept',
        path: recorded.path,
        reason: 'the mission records a worktree created at a different time, so this rollback leaves it alone',
      }
    }
    const link = await unlinkRecordedDependencyLink(tower, recorded)
    if (!link.ok) return { state: 'kept', path: recorded.path, reason: link.reason }
    // `removeCreatedCheckout` is the same bounded removal provision's own
    // rollback uses: the checkout, and the branch only while it is still the
    // base commit this call created it at.
    await removeCreatedCheckout(tower, {
      wtPath: recorded.path,
      branch: recorded.branch,
      baseCommit: recorded.baseCommit,
    })
    return { state: 'removed', path: recorded.path, branch: recorded.branch }
  }, tower.gitMutexOptions({ phase: 'provision' }))
  if (removed.state !== 'removed') return removed
  // The filesystem is clean again: only now drop the record, so a crash in
  // between leaves a worktree the tower still knows about (recoverable) instead
  // of an untracked directory (not).
  const cleared = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    const recorded = mission?.worktree
    if (!recorded || typeof recorded.path !== 'string') return false
    if (path.resolve(recorded.path) !== path.resolve(target.path)) return false
    // Re-prove ownership: the record may have been replaced between the two
    // locks, and this one is the write that forgets it.
    if (recorded.createdAt !== Number(input?.createdAt)) return false
    delete mission.worktree
    delete mission.baseCommit
    const now = Date.now()
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'worktree',
      missionId: input.missionId,
      text: `rolled back unclaimed worktree at ${target.path} after a refused spawn`,
    }).catch(() => {})
    return true
  })
  return { ...removed, state: cleared ? 'removed' : 'kept', reason: cleared ? undefined : 'the worktree record changed while the rollback ran' }
}

/**
 * #264 Phase 1: remove a brand-new recreated checkout that was never recorded on
 * the mission (activation refused/failed before recordSpawn). Unlinks the
 * dependency junction Tower itself created first, so a recursive git removal
 * never reaches the baseline target; removes the branch only while it still
 * points at the checkpoint tip it was created from. Callers hold the git mutex.
 * @param {any} tower
 * @param {{ path: string, branch: string, baseCommit: string }} worktree
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function removeUnrecordedWorktree(tower, worktree) {
  if (!worktree || typeof worktree.path !== 'string') return { ok: false, reason: 'no worktree record' }
  const link = await unlinkRecordedDependencyLink(tower, worktree)
  if (!link.ok) return link
  await removeCreatedCheckout(tower, { wtPath: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit })
  return { ok: true }
}

/** #51 two-phase provision: prepare/act/commit with rollback on rejection. */
export async function provision(tower, input = {}) {
  const missionId = input.missionId
  if (!hasMissionId(missionId)) {
    fail('tower_spawn requires missionId in this version')
  }
  const prepared = await prepareProvision(tower, input)
  if (prepared.early) return prepared.early

  const acted = await actProvision(tower, prepared)
  if (acted.phase === 'existing') return existingWorktreeResult(acted.mission, acted.worktree)
  if (acted.phase === 'existing-sandbox') {
    return detachedSandboxResult(acted.mission, acted.sandbox, false)
  }
  if (acted.phase === 'missing') fail(`unknown mission "${prepared.missionId}"`, 'mission-not-found')
  if (acted.phase === 'stale') {
    throw new TowerToolError(
      'stale-base',
      `tower state changed while the worktree was being prepared (${acted.detail}); no worktree was created — retry`,
    )
  }

  let committed
  try {
    committed = await commitProvision(tower, prepared, acted)
  } catch (error) {
    // The checkout already exists. A commit that cannot even take the state
    // lock must not leave the mission wedged with an unrecorded checkout.
    await rollbackProvision(tower, prepared)
    throw error
  }
  if (committed.phase === 'stale') {
    await rollbackProvision(tower, prepared)
    throw new TowerToolError(
      'stale-base',
      `tower state changed while the worktree was being created (${prepared.stateRevision} -> ${committed.revision}); the new worktree was rolled back — retry`,
    )
  }
  if (committed.phase === 'existing' || committed.phase === 'existing-sandbox') {
    // Another writer recorded a checkout for this mission while git ran; the
    // one created here is orphaned, so remove it and report the recorded one.
    await rollbackProvision(tower, prepared)
    if (committed.phase === 'existing-sandbox') {
      return detachedSandboxResult(committed.mission, committed.sandbox, false)
    }
    await tower.assertWorktree(committed.worktree)
    return existingWorktreeResult(committed.mission, committed.worktree)
  }
  if (committed.phase === 'persist-error') {
    // Preserve the single-phase rollback: a failed state write must not leave
    // an untracked worktree/branch (or survey sandbox) behind.
    await rollbackProvision(tower, prepared)
    throw committed.error
  }
  if (committed.phase === 'committed-sandbox') {
    return detachedSandboxResult(committed.mission, committed.sandbox, true)
  }
  return createdWorktreeResult(committed.mission, committed.worktree)
}

/**
 * #237 R2 P1: attach the rollback facts to the refusal the caller already holds.
 * The caller was told "no worker was started and details.rollback reports what the
 * pre-flight released" — this is where that promise is kept. `details` may be a
 * frozen object on a TowerToolError built elsewhere, so the object is rebuilt
 * rather than mutated in place.
 * @param {any} refusal
 * @param {Record<string, string>} rollback
 */
export function refundRollbackFacts(refusal, rollback) {
  if (!refusal || typeof refusal !== 'object') return
  const previous = refusal.details && typeof refusal.details === 'object' ? refusal.details : {}
  refusal.details = { ...previous, rollback }
}

/**
 * #237 R2 P1: undo the writes a refused pre-flight made, and report what was
 * released and what was kept. The caller was told the spawn failed, so the
 * state must agree with that: a `reserved` roster row and a worktree created for
 * a worker that never started would otherwise turn the honest retry into
 * `a live worker already owns this mission` or `worktree path already exists`.
 *
 * Everything here is best-effort and individually reported: a rollback that
 * cannot finish names the artifact it kept, so the caller learns what to clean
 * up instead of being told "no cleanup".
 * @param {any} tower
 * @param {{
 *   missionId: string,
 *   name: string,
 *   reservationId?: string,
 *   attemptId?: string,
 *   placement?: { created?: boolean, worktree?: any, sandbox?: any, provisioning?: string, worktreeCreated?: boolean, worktreeCreatedAt?: number | null } | null,
 *   preserveArtifacts?: boolean,
 *   reviewCheckout?: string | null,
 * }} input
 * @returns {Promise<Record<string, string>>}
 */
export async function rollbackSpawnWrites(tower, input) {
  /** @type {Record<string, string>} */
  const facts = {}
  const reservation = await releaseRosterReservation(tower, {
    missionId: input.missionId,
    name: input.name,
    reservationId: input.reservationId,
    ...(typeof input.attemptId === 'string' && input.attemptId.length > 0 ? { attemptId: input.attemptId } : {}),
  }).catch((error) => ({ released: false, reason: String(error?.message ?? error).slice(0, 160) }))
  facts.reservation = reservation.released === true ? 'released' : `kept: ${reservation.reason ?? 'unknown reason'}`

  const placement = input.placement ?? null
  const worktree = placement?.worktree ?? null
  if (!worktree?.path) {
    facts.worktree = 'none'
  } else if (input.preserveArtifacts === true) {
    // #451 F370-8 R494: after Host activation intent, a child may exist in
    // this checkout. Rollback releases the reservation only; teardown, not a
    // speculative unwind, later decides what happens to the artifacts.
    facts.worktree = `kept at ${worktree.path}: Host activation was requested and the child may exist`
  } else if (placement?.worktreeCreated !== true) {
    // #237 R3 P1: the worktree branch reads the fact minted for the worktree,
    // never `placement.created` — for a reviewer that flag describes the detached
    // review checkout while `worktree` names the mission's own completed
    // checkout, and one flag cannot speak for both. A checkout the mission
    // already owned before this spawn is not ours to delete: the caller saw a
    // reused worktree and a retry reuses it again.
    facts.worktree = placement?.provisioning === 'review-checkout'
      ? 'kept: the mission worktree, which the review checkout only borrowed'
      : 'kept: reused by the mission before this pre-flight'
  } else {
    const removal = await removeProvisionedWorktree(tower, {
      missionId: input.missionId,
      worktree: { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit },
      createdAt: placement?.worktreeCreatedAt ?? null,
      provisioning: placement?.provisioning ?? null,
    }).catch((error) => ({ state: 'kept', path: worktree.path, reason: String(error?.message ?? error).slice(0, 160) }))
    facts.worktree =
      removal.state === 'removed'
        ? 'removed'
        : removal.state === 'none'
          ? 'none'
          : `kept at ${removal.path ?? worktree.path}: ${removal.reason ?? 'the rollback could not prove ownership'}`
  }

  // #237 R4 P2: a detached survey's sandbox fact is a bare path string
  // (`detachedSandboxResult`), not a `{ path }` record, so shape-testing the
  // value reported `none` for every real sandbox while it was still on disk and
  // the mission still recorded it — and the honest retry then failed
  // `sandbox path already exists`. Normalise the one thing both shapes agree on
  // before branching on it.
  const sandbox = placement?.sandbox ?? null
  const sandboxPath = typeof sandbox === 'string' ? sandbox : (sandbox?.path ?? sandbox?.id ?? null)
  if (!sandboxPath) {
    facts.sandbox = 'none'
  } else if (input.preserveArtifacts === true) {
    facts.sandbox = `kept at ${sandboxPath}: Host activation was requested and the child may exist`
  } else if (placement?.created !== true) {
    facts.sandbox = 'kept: reused by the mission before this pre-flight'
  } else {
    // The worktree arm above reports `kept at <path>: <reason>`, and both
    // `docs/reference/tools.md` and `docs/reference/config.md` promise the same
    // for the sandbox — so name the path here too instead of only the reason.
    // The catch arm carries it because the failure it reports is about that path.
    const cleanup = await cleanupSandbox(tower, input.missionId).catch((error) => ({
      ok: false,
      path: sandboxPath,
      error: String(error?.message ?? error).slice(0, 160),
    }))
    const cleanupPath = cleanup?.path ?? sandboxPath
    facts.sandbox =
      cleanup?.ok === true
        ? 'removed'
        : cleanup === null
          ? 'none'
          : `kept at ${cleanupPath}: ${String(cleanup?.error ?? 'the sandbox cleanup did not complete').slice(0, 160)}`
  }
  // #451 F370-8 R495: a reviewer's detached checkout is its own artifact, not
  // the borrowed mission worktree. Once activation was requested it may contain
  // a live reviewer, so report its path beside the other preserved artifacts.
  if (input.preserveArtifacts === true && typeof input.reviewCheckout === 'string' && input.reviewCheckout.length > 0) {
    facts.reviewCheckout = `kept at ${input.reviewCheckout}: Host activation was requested and the child may exist`
  }
  return facts
}
