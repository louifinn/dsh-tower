// `tower_init` use case, split into three phases (#51):
//
//   prepare — dirty/committed/base/snapshot decisions, all lock-free (no state
//             lock and no git lock; git reads only).
//   act     — the only Git mutations (stash/update-ref/for-each-ref) run under
//             the repo-scoped git mutex, never under the state lock.
//   commit  — one short state lock writes/claims/reanchors, revalidating the
//             state revision captured by prepare.
import { validateState } from '../domain/state.js'
import { appendAutomaticEventInState, humanAnswerEvent } from '../domain/automatic-events.js'
import { captureAutomaticSnapshot } from './auto-events.js'
import { TowerToolError } from '../domain/errors.js'
import { shapeFor } from '../domain/shapes/index.js'
import { landedMissionIds, recreateBaseSteps, recordBaseAnchor } from './landing.js'
import { sameInitAuthorization } from '../domain/authorization.js'
import {
  SNAPSHOT_REF_PREFIX,
  caseProbeActivityText,
  claimCaller,
  createdInitResult,
  existingInitResult,
  existingInitWriteResult,
  explicitBase,
  fallbackBase,
  initActivityText,
  initAuthorizationActivityText,
  initialState,
  invalidBaseMessage,
  ownedByOther,
  ownerClaimActivityText,
  reanchorActivityText,
  reanchorBlockedMessage,
  shouldReanchor,
  shouldSnapshot,
  snapshotRefFor,
} from '../domain/integration/init.js'

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * Probe the checkout's own filesystem through the injected case-sensitivity
 * port. tower_init probes once and records the answer in state (#90).
 * @param {any} tower
 * @returns {Promise<boolean | null>}
 */
function detectCaseMode(tower) {
  return tower.deps.caseSensitivity.detect(tower.root)
}

/**
 * Whether a mission's shape still considers its status open (neither merged nor
 * abandoned). Those are the only missions a reanchor has to judge (#248).
 * @param {any} mission
 * @returns {boolean}
 */
function isOpenMission(mission) {
  return !shapeFor(mission?.kind).isTerminal(mission?.status)
}

/** Phase 1 of `Tower.init` (#51). A read-only init returns its result here. */
async function prepareInit(tower, input) {
  const dirty = !(await tower.isClean(tower.root))
  const committed = ((await tower.tryGit(tower.root, ['rev-list', '-n', '1', '--all'])) ?? '').trim().length > 0

  const resolveBase = async () => {
    const explicit = explicitBase(input.base)
    if (explicit) {
      const message = invalidBaseMessage(explicit)
      if (message) fail(message)
      if (committed && (await tower.tryGit(tower.root, ['show-ref', '--verify', '--quiet', `refs/heads/${explicit}`])) === null) {
        fail(`base branch "${explicit}" does not exist locally`)
      }
      return explicit
    }
    const fallback = fallbackBase({ branch: tower.branch, committed })
    if ('error' in fallback) fail(fallback.error)
    return /** @type {{ base: string }} */ (fallback).base
  }

  if (await tower.deps.store.exists(tower.paths.state)) {
    const state = await tower.load()
    // #275: a pending human authorization (from the marker) is folded into the
    // existing state only on this successful init; an identical record is a
    // no-op so a plain re-init keeps its revision and activity quiet.
    const authorization = input.authorization && !sameInitAuthorization(state.authorization, input.authorization)
      ? input.authorization
      : null
    const owner = state.towerAgentId ? String(state.towerAgentId) : null
    const caller = input.towerAgentId ? String(input.towerAgentId) : null
    if (ownedByOther(owner, caller)) {
      fail(`tower state is owned by another agent; ${caller} is not the tower`, 'not-authorized')
    }
    // "Detect once": a state that already carries a boolean is never re-probed,
    // so a transient probe failure cannot silently flip the comparison mode.
    const known = state.caseInsensitive === true || state.caseInsensitive === false
    const caseInsensitive = known ? null : await detectCaseMode(tower)
    let reanchorBase = null
    let reanchorAnchor = null
    if (input.reanchor === true) {
      reanchorBase = await resolveBase()
      // #249: record the tip the name points at now. The anchor is refreshed on
      // every reanchor, and a state that predates it is backfilled by the same
      // write; reads never write the anchor.
      reanchorAnchor = await recordBaseAnchor(tower, reanchorBase)
      // #249 review p2-3: a reanchor without an explicit base reads the current
      // `tower.branch`. If release cleanup deleted that branch and no tag or
      // origin ref survives, recordBaseAnchor answers nulls; writing that answer
      // would delete the one durable name the state has left. Refuse instead and
      // print the same runnable recovery as the resolver.
      if (reanchorAnchor.baseCommit === null) {
        fail(
          `base "${reanchorBase}" does not resolve to a local branch or annotated tag, so tower_init cannot ` +
            `record an anchor for it; the recorded anchor is unchanged. Recreate the branch, then re-record the base:\n` +
            recreateBaseSteps({
              base: reanchorBase,
              baseCommit: typeof state.baseCommit === 'string' ? state.baseCommit : null,
              baseTag: typeof state.baseTag === 'string' ? state.baseTag : null,
            }),
          'git-failed',
        )
      }
      // #248: a completed mission whose work already reached the target base
      // does not block the reanchor. The expensive answer is only computed for
      // a reanchor that is refused on paper, so the common path stays one
      // string comparison and one filter.
      const paperRefusal = reanchorBlockedMessage(state.missions)
      if (paperRefusal) {
        const landed = await landedMissionIds(tower, state, reanchorBase, isOpenMission)
        const refusal = reanchorBlockedMessage(state.missions, landed)
        if (refusal) fail(refusal, 'invalid-transition')
      }
    }
    const claim = claimCaller(owner, caller) !== null
    const reanchor = shouldReanchor({
      reanchor: input.reanchor,
      reanchorBase,
      currentBase: state.base,
      reanchorCommit: reanchorAnchor ? reanchorAnchor.baseCommit : null,
      reanchorTag: reanchorAnchor ? reanchorAnchor.baseTag : null,
      currentCommit: typeof state.baseCommit === 'string' ? state.baseCommit : null,
      currentTag: typeof state.baseTag === 'string' ? state.baseTag : null,
    })
    if (!claim && !reanchor && caseInsensitive === null && authorization === null) {
      return { early: existingInitResult({ state, statePath: tower.paths.state, dirty }) }
    }
    return {
      stateRevision: state.revision,
      claim,
      reanchor,
      base: reanchorBase,
      anchor: reanchorAnchor,
      dirty,
      caseInsensitive,
      authorization,
    }
  }

  const base = await resolveBase()
  return {
    create: true,
    base,
    baseAnchor: await recordBaseAnchor(tower, base),
    snapshot: shouldSnapshot({ snapshotDirty: input.snapshotDirty, dirty }),
    dirty,
    caseInsensitive: await detectCaseMode(tower),
    authorization: input.authorization ?? null,
  }
}

/**
 * Phase 2a of `Tower.init` (#51): create the dirty snapshot and its keeping ref
 * under the git mutex. The prepared "no state file yet" decision is
 * revalidated first so a concurrent init cannot leave an unreferenced snapshot.
 */
async function actInitCreate(tower, prepared) {
  return tower.deps.store.withGitLock(tower.paths, async () => {
    if (await tower.deps.store.exists(tower.paths.state)) return { stale: true }
    if (!prepared.snapshot) return { snapshotCommit: null, snapshotRef: null }
    const snapshotCommit = ((await tower.tryGit(tower.root, ['stash', 'create'])) ?? '').trim() || null
    if (!snapshotCommit) {
      fail('snapshotDirty was requested but no snapshot commit could be created; commit or stash the working tree first')
    }
    // A dangling commit can be pruned by git gc; keep a ref so the mission
    // baseline stays reachable for the life of the state.
    const snapshotRef = snapshotRefFor(snapshotCommit)
    await tower.git(tower.root, ['update-ref', snapshotRef, snapshotCommit])
    return { snapshotCommit, snapshotRef }
  }, tower.gitMutexOptions({ phase: 'init' }))
}

/** Phase 2b of `Tower.init` (#51): snapshot-ref cleanup for a base reanchor. */
async function actInitReanchor(tower, prepared) {
  return tower.deps.store.withGitLock(tower.paths, async () => {
    const state = await tower.load()
    if (state.revision !== prepared.stateRevision) return { staleRevision: state.revision }
    if (state.base === prepared.base) return { deleted: [] }
    const refs =
      (await tower.tryGit(tower.root, ['for-each-ref', '--format=%(refname) %(objectname)', SNAPSHOT_REF_PREFIX])) ?? ''
    const deleted = []
    for (const line of refs.split('\n').map((entry) => entry.trim()).filter(Boolean)) {
      const [ref, sha] = line.split(' ')
      if (!ref) continue
      try {
        await tower.git(tower.root, ['update-ref', '-d', ref])
        deleted.push({ ref, sha })
      } catch {
        // best effort: the single-phase code never failed init on a stale snapshot ref
      }
    }
    return { deleted }
  }, tower.gitMutexOptions({ phase: 'init' }))
}

/** Restore snapshot refs when the reanchor commit is rejected after phase 2. */
async function restoreInitRefs(tower, deleted) {
  const entries = deleted.filter((entry) => typeof entry.sha === 'string' && entry.sha.length > 0)
  if (entries.length === 0) return
  await tower.deps.store.withGitLock(tower.paths, async () => {
    for (const entry of entries) {
      await tower.git(tower.root, ['update-ref', entry.ref, entry.sha]).catch(() => {})
    }
  }, tower.gitMutexOptions({ phase: 'init' }))
}

/** Phase 3a of `Tower.init` (#51): write the initial state under a short lock. */
async function commitInitCreate(tower, prepared, acted, input) {
  return tower.withStateLock(async (_paths, held) => {
    // Revision revalidation for the create path: prepare saw "absent", so a
    // state file that appeared meanwhile must never be overwritten.
    if (await tower.deps.store.exists(tower.paths.state)) {
      throw new TowerToolError('stale-base', 'tower state appeared while init was being prepared; retry')
    }
    const now = Date.now()
    const anchor = prepared.baseAnchor ?? { baseCommit: null, baseTag: null }
    const authorization = prepared.authorization ?? null
    const state = initialState({
      repoRoot: tower.root,
      commonDir: tower.commonDir,
      base: prepared.base,
      dirty: prepared.dirty,
      towerAgentId: input.towerAgentId ? String(input.towerAgentId) : null,
      snapshotCommit: acted.snapshotCommit,
      snapshotRef: acted.snapshotRef,
      caseInsensitive: prepared.caseInsensitive,
      baseCommit: anchor.baseCommit,
      baseTag: anchor.baseTag,
      authorization,
      now,
    })
    // ADR 0025: the approved git-init answer and newly bound tower identity
    // commit as one automatic event + notice with the bootstrap state. Capture
    // the empty baseline first so the write gateway queues this event for the
    // Host's one post-commit best-effort wake. Approval is the only answer
    // recorded here; decline/cancel/unavailable never create a repository or
    // Tower state (and the retry that adopts a pending marker asks nothing).
    const human = input?.humanAnswer
    if (human && typeof human === 'object' && typeof state.towerAgentId === 'string') {
      const answerAt = Number.isFinite(human.at) ? Number(human.at) : now
      const draft = humanAnswerEvent(state, {
        questionerAgentId: state.towerAgentId,
        questionId: human.questionId,
        answer: human.answer,
        answerId: human.answerId,
        at: answerAt,
      })
      if (draft) {
        tower.loadedSnapshot = captureAutomaticSnapshot(state)
        appendAutomaticEventInState(state, draft, answerAt)
      }
    }
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'init',
      text: initActivityText({
        base: prepared.base,
        snapshotCommit: acted.snapshotCommit,
        dirty: prepared.dirty,
        caseInsensitive: prepared.caseInsensitive,
        authorization,
      }),
    })
    return createdInitResult({
      repoRoot: tower.root,
      commonDir: tower.commonDir,
      statePath: tower.paths.state,
      base: prepared.base,
      dirty: prepared.dirty,
      snapshotCommit: acted.snapshotCommit,
      snapshotRef: acted.snapshotRef,
      caseInsensitive: prepared.caseInsensitive,
      baseCommit: anchor.baseCommit,
      baseTag: anchor.baseTag,
      authorization,
    })
  })
}

/** Phase 3b of `Tower.init` (#51): owner claim and reanchor writes under a short lock. */
async function commitInitExisting(tower, prepared, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== prepared.stateRevision) {
      throw new TowerToolError(
        'stale-base',
        `tower state changed while init was being prepared (${prepared.stateRevision} -> ${state.revision}); retry`,
      )
    }
    const now = Date.now()
    const owner = state.towerAgentId ? String(state.towerAgentId) : null
    const caller = input.towerAgentId ? String(input.towerAgentId) : null
    if (ownedByOther(owner, caller)) {
      fail(`tower state is owned by another agent; ${caller} is not the tower`, 'not-authorized')
    }
    const claimant = claimCaller(owner, caller)
    if (claimant) {
      state.towerAgentId = claimant
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'init',
        text: ownerClaimActivityText(claimant),
      })
    }
    let reanchored = false
    // Record the one-time case-sensitivity probe (#90). An unknown result is
    // not persisted, so a later init can retry it without bumping the revision
    // on every call.
    if (prepared.caseInsensitive !== null && state.caseInsensitive !== prepared.caseInsensitive) {
      state.caseInsensitive = prepared.caseInsensitive
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'init',
        text: caseProbeActivityText(prepared.caseInsensitive),
      })
    }
    if (prepared.reanchor) {
      // #249: a reanchor writes the durable anchor even when the base name did
      // not change (legacy-state backfill or a branch that moved). Only a name
      // change invalidates the snapshot baseline; an anchor-only write leaves
      // it alone.
      const anchor = prepared.anchor ?? { baseCommit: null, baseTag: null }
      const nameChanged = state.base !== prepared.base
      const anchorChanged =
        (typeof state.baseCommit === 'string' ? state.baseCommit : null) !== anchor.baseCommit ||
        (typeof state.baseTag === 'string' ? state.baseTag : null) !== anchor.baseTag
      if ((nameChanged || anchorChanged) && !anchor.baseCommit) {
        // #249 review p2-3: never let a write drop the last durable anchor. A
        // name change without a resolved commit would point state.base at a
        // branch that is not there; prepareInit already refuses that, so this is
        // the fail-closed backstop. An anchor-only "change" to null is ignored:
        // the existing baseCommit/baseTag stay as they are.
        if (nameChanged) {
          fail(
            `base "${prepared.base}" does not resolve to a commit, so the recorded anchor is unchanged; ` +
              `recreate the branch first and then run tower_init({ base: "${prepared.base}", reanchor: true })`,
            'git-failed',
          )
        }
      } else if (nameChanged || anchorChanged) {
        if (nameChanged) {
          state.base = prepared.base
          state.baseChangedAt = now
          delete state.snapshotCommit
          delete state.snapshotRef
        }
        if (anchor.baseCommit) state.baseCommit = anchor.baseCommit
        if (anchor.baseTag) state.baseTag = anchor.baseTag
        else delete state.baseTag
        reanchored = true
        state.revision += 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({
          at: now,
          type: 'init',
          text: reanchorActivityText(prepared.base, anchor.baseCommit),
        })
      }
    }
    // #275: fold a pending human authorization (recovered from the marker after
    // a failed tower_init, or supplied on a retry) into the existing state once.
    let foldedAuthorization = null
    if (prepared.authorization && !sameInitAuthorization(state.authorization, prepared.authorization)) {
      state.authorization = prepared.authorization
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'init',
        text: initAuthorizationActivityText(prepared.authorization),
      })
      foldedAuthorization = prepared.authorization
    }
    return existingInitWriteResult({
      state,
      statePath: tower.paths.state,
      dirty: prepared.dirty,
      reanchored,
      authorization: foldedAuthorization,
    })
  })
}

/** #51 two-phase init: prepare/act/commit with stale-state retries. */
export async function init(tower, input = {}) {
  await tower.deps.store.ensureDir(tower.paths.dir)
  const prepared = await prepareInit(tower, input)
  if (prepared.early) return prepared.early
  if (prepared.create) {
    const acted = await actInitCreate(tower, prepared)
    if (acted.stale) {
      throw new TowerToolError('stale-base', 'tower state appeared while init was being prepared; retry')
    }
    return commitInitCreate(tower, prepared, acted, input)
  }
  const acted = prepared.reanchor ? await actInitReanchor(tower, prepared) : { deleted: [] }
  if (acted.staleRevision !== undefined) {
    throw new TowerToolError(
      'stale-base',
      `tower state changed while init was being prepared (${prepared.stateRevision} -> ${acted.staleRevision}); retry`,
    )
  }
  try {
    return await commitInitExisting(tower, prepared, input)
  } catch (error) {
    if (acted.deleted.length > 0) await restoreInitRefs(tower, acted.deleted)
    throw error
  }
}
