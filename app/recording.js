// State recording use cases for test receipts and imported legacy snapshots.
import { TowerToolError, cancelledBeforeWriteError } from '../domain/errors.js'
import { checkResolutions } from '../domain/gate.js'
import { MAX_RED_PROOFS, isRedProofReceipt, missionBaseCommit } from '../domain/evidence-red.js'
import { validateState } from '../domain/state.js'
import { appendEvidenceRunEvidence, evidenceRunBindingForState } from '../domain/plan/evidence.js'
import { restoreClosedPlanAuthorityForNodes } from './plan-cycle.js'

/** A receipt binds to a full lowercase sha; anything else is not evidence (#310). */
const RECORDED_COMMIT = /^[0-9a-f]{40}$/

/** Keep the outside-run ledger bounded the same way test receipts are. */
const MAX_CHECK_RUNS = 50

/** @param {unknown} value @returns {string} */
function commitOf(value) {
  if (typeof value !== 'string') return ''
  const sha = value.trim()
  return RECORDED_COMMIT.test(sha) ? sha : ''
}

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * The commit a mission worktree is checked out at, read through the git adapter
 * (never node:child_process) so a receipt records the tip it actually ran on.
 * @param {any} tower
 * @param {any} mission
 * @returns {Promise<string>}
 */
async function worktreeHead(tower, mission) {
  const worktreePath = typeof mission?.worktree?.path === 'string' ? mission.worktree.path : ''
  if (!worktreePath || typeof tower.revParse !== 'function') return ''
  try {
    return commitOf(await tower.revParse(worktreePath, 'HEAD'))
  } catch {
    return ''
  }
}

/**
 * #252: the provenance fields a receipt carries when its caller names the
 * actor that produced it. The fields are optional strings; an absent source
 * (legacy receipts and tower_test discovery, which records no actor) is kept
 * as-is rather than invented.
 * @param {unknown} value
 * @returns {{ by?: string, role?: string, agentId?: string } | null}
 */
function receiptSource(value) {
  if (!value || typeof value !== 'object') return null
  const raw = /** @type {Record<string, any>} */ (value)
  const byRaw = typeof raw.by === 'string' ? raw.by : typeof raw.name === 'string' ? raw.name : ''
  const by = byRaw.trim()
  const role = typeof raw.role === 'string' ? raw.role.trim() : ''
  const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : ''
  if (!by && !role && !agentId) return null
  return {
    ...(by ? { by } : {}),
    ...(role ? { role } : {}),
    ...(agentId ? { agentId } : {}),
  }
}

/** @param {any} mission @returns {string[]} */
function declaredCheckNames(mission) {
  const checks = Array.isArray(mission?.completionReport?.checks) ? mission.completionReport.checks : []
  const names = []
  for (const check of checks) {
    const name = typeof check?.name === 'string' ? check.name.trim() : ''
    if (name && !names.includes(name)) names.push(name)
  }
  return names
}

export async function recordTestRun(tower, input = {}) {
  // #260/F298-2: when a caller threads its turn/job signal, cancellation stops
  // the receipt before the state lock wait and before the durable write. A
  // transaction already in flight when the abort arrives is allowed to land;
  // its receipt is real evidence and no later write begins from here.
  const signal = input.signal
  const facts = {
    tool: typeof input.tool === 'string' && input.tool.length > 0 ? input.tool : 'tower',
    phase: typeof input.phase === 'string' && input.phase.length > 0 ? input.phase : 'record-receipt',
    startedAt: Date.now(),
  }
  const throwIfCancelled = (message = `${facts.tool} was cancelled before the test receipt write began; no receipt was written`) => {
    if (signal?.aborted === true) throw cancelledBeforeWriteError(signal, { ...facts, message })
  }
  throwIfCancelled()
  const work = async (_paths, held) => {
    const state = await tower.load()
    throwIfCancelled(`${facts.tool} was cancelled after acquiring the state lock and before the test receipt write began; no receipt was written`)
    // #453: a plan-node receipt binds to the authoritative attempt and appends
    // immutable evidence-run evidence. A closed cycle reloads/reopens its
    // archived authority under this lock before binding or append.
    await restoreClosedPlanAuthorityForNodes(tower, state, { now: Date.now() }, input.missionId)
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    if (!mission) fail(`unknown mission "${input.missionId}"`)
    // #206: receipts carry a durable id so `tower_complete` checks can cite the
    // run that backs them. Callers may supply an id; otherwise mint the next
    // `run-N` in this mission (ids are only unique within a mission).
    const existingRuns = Array.isArray(mission.testRuns) ? mission.testRuns : []
    const supplied = input.receipt && typeof input.receipt.id === 'string' ? input.receipt.id.trim() : ''
    const highest = existingRuns.reduce((max, run) => {
      const match = /^run-(\d+)$/.exec(String(run?.id ?? ''))
      return match ? Math.max(max, Number(match[1])) : max
    }, 0)
    const receiptId = supplied || `run-${highest + 1}`
    // #310: a receipt is evidence for one commit. Record the worktree HEAD at
    // run time (the git adapter, not a child process) unless the caller already
    // named the commit the run happened on. #252 keeps `commit` as the
    // compatibility field and writes the same sha to `tip`.
    const recordedCommit =
      commitOf(input.receipt?.commit) || commitOf(input.receipt?.tip) || await worktreeHead(tower, mission)
    // #252: the receipt names its source (by, role) when the caller supplies an
    // actor; the caller cannot smuggle a conflicting value past it.
    const source = receiptSource(input.source ?? input.actor)
    const binding = evidenceRunBindingForState(state, mission, input.source ?? input.actor)
    const rawReceipt = {
      id: receiptId,
      missionId: mission.id,
      ...input.receipt,
      ...(source ?? {}),
      // #445: bind the receipt to the plan attempt/revision/digest that actually
      // ran/examined it; stamped after caller fields so they cannot be overridden.
      ...(binding ? { planRevision: binding.planRevision, inputDigest: binding.inputDigest, attemptId: binding.attemptId } : {}),
      recordedAt: Date.now(),
    }
    rawReceipt.missionId = mission.id
    if (recordedCommit) {
      rawReceipt.commit = recordedCommit
      rawReceipt.tip = recordedCommit
    }
    // Keep state bounded even when a repository reports a huge suite.
    const tests = Array.isArray(rawReceipt.tests) ? rawReceipt.tests : []
    const receipt = tests.length > 100
      ? { ...rawReceipt, tests: tests.slice(0, 100), testsTotal: rawReceipt.count ?? tests.length, testsTruncated: true }
      : rawReceipt
    // Last cancellation boundary, immediately before the state mutation and
    // durable write. A cancellation observed after this point raced an
    // already-started write: if writeState returns, the receipt landed.
    throwIfCancelled(`${facts.tool} was cancelled before the test receipt state write began; no receipt was written`)
    if (!mission.testRuns) mission.testRuns = []
    mission.testRuns.push(receipt)
    if (mission.testRuns.length > 50) mission.testRuns = mission.testRuns.slice(-50)
    const MAX_RUNS_BYTES = 512 * 1024
    while (mission.testRuns.length > 1 && Buffer.byteLength(JSON.stringify(mission.testRuns), 'utf8') > MAX_RUNS_BYTES) {
      mission.testRuns.shift()
    }
    if (binding) {
      // #445: immutable evidence metadata bound to the same attempt tuple; the
      // receipt stays the payload carrier and bounded projection.
      appendEvidenceRunEvidence(state, mission, receipt, binding, {
        runKind: typeof receipt.kind === 'string' && receipt.kind.length > 0 ? receipt.kind : facts.tool,
        ...(typeof receipt.id === 'string' ? { runId: receipt.id } : {}),
      })
    }
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    // The receipt is durable: never roll it back or report failure after this
    // point. Stop the follow-up activity write if an abort was observed during
    // the landing write; otherwise preserve the existing activity evidence.
    if (signal?.aborted !== true) {
      await tower.appendActivity({
        at: Date.now(),
        type: 'test',
        missionId: mission.id,
        text: receipt.ok === true ? `passed ${receipt.tests?.length ?? 0} test(s)` : `failed: ${String(receipt.error ?? 'unknown').slice(0, 200)}`,
      })
    }
    return receipt
  }
  return signal ? tower.withStateLock(work, { signal, tool: facts.tool, phase: facts.phase }) : tower.withStateLock(work)
}

/**
 * #342: record a red-proof receipt. The caller (tower_verify's red kind) has
 * already run the named test at the mission tip and in a clean temporary
 * checkout of the mission base. This transaction re-checks that the receipt is
 * a red one (base failed a named test and the tip passed), binds it to this
 * mission, its recorded base commit and the tip that ran, assigns the stable
 * per-mission id red-N, keeps the ledger bounded and writes it once.
 * @param {any} tower
 * @param {any} input
 */
export async function recordRedProof(tower, input = {}) {
  // #260/F298-2: same cancellation boundaries as recordTestRun. A red-proof
  // write may not begin after the signal aborts; a write already in flight is
  // allowed to land and remains real evidence, and no follow-up activity write
  // begins after that abort.
  const signal = input.signal
  const facts = {
    tool: typeof input.tool === 'string' && input.tool.length > 0 ? input.tool : 'tower',
    phase: typeof input.phase === 'string' && input.phase.length > 0 ? input.phase : 'record-red-proof',
    startedAt: Date.now(),
  }
  const throwIfCancelled = (message = `${facts.tool} was cancelled before the red-proof write began; no red proof was recorded`) => {
    if (signal?.aborted === true) throw cancelledBeforeWriteError(signal, { ...facts, message })
  }
  throwIfCancelled()
  const work = async (_paths, held) => {
    const state = await tower.load()
    throwIfCancelled(`${facts.tool} was cancelled after acquiring the state lock and before the red-proof write began; no red proof was recorded`)
    // #453: red-proof evidence binds to the authoritative attempt; a closed
    // cycle reloads/reopens its archived authority before the append.
    await restoreClosedPlanAuthorityForNodes(tower, state, { now: Date.now() }, input.missionId)
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    if (!mission) fail(`unknown mission "${input.missionId}"`)
    const source = receiptSource(input.source ?? input.actor)
    if (!source || !source.by || !source.role) fail('a red-proof receipt needs an attributable source (by and role)')
    const test = typeof input.test === 'string' ? input.test.trim() : ''
    if (!/^tests\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.test\.mjs$/.test(test)) {
      fail('red-proof test must be one tests/*.test.mjs path')
    }
    const baseCommit = commitOf(input.baseCommit)
    const tipCommit = commitOf(input.tipCommit)
    if (!baseCommit || !tipCommit) fail('red-proof receipts bind to full lowercase base and tip commit shas')
    const missionBase = missionBaseCommit(mission)
    if (!missionBase || baseCommit !== missionBase) {
      fail(`red-proof baseCommit ${baseCommit} is not the base of mission ${mission.id} (${missionBase || 'none recorded'})`)
    }
    const base = input.baseResult && typeof input.baseResult === 'object' ? input.baseResult : {}
    const tip = input.tipResult && typeof input.tipResult === 'object' ? input.tipResult : {}
    const draft = {
      missionId: mission.id,
      test,
      baseCommit,
      tipCommit,
      baseResult: {
        exitCode: Number.isInteger(base.exitCode) ? base.exitCode : null,
        summary: typeof base.summary === 'string' ? base.summary.replace(/[\r\n]+/g, ' ').slice(0, 240) : '',
        failed: Array.isArray(base.failed) ? base.failed.filter((/** @type {unknown} */ name) => typeof name === 'string' && name.trim()).map((/** @type {string} */ name) => name.slice(0, 200)).slice(0, 20) : [],
      },
      tipResult: {
        exitCode: Number.isInteger(tip.exitCode) ? tip.exitCode : null,
        passed: tip.passed === true,
        ...(Number.isInteger(tip.count) ? { count: tip.count } : {}),
      },
    }
    if (!isRedProofReceipt(draft)) {
      fail('refusing to record a non-red receipt: the base run must fail a named test and the tip run must pass')
    }
    // Last cancellation boundary immediately before mutating state.json.
    throwIfCancelled(`${facts.tool} was cancelled before the red-proof state write began; no red proof was recorded`)
    const record = /** @type {any} */ (mission)
    if (!Array.isArray(record.redProofs)) record.redProofs = []
    const highest = record.redProofs.reduce((max, entry) => {
      const match = /^red-(\d+)$/.exec(String(entry?.id ?? ''))
      return match ? Math.max(max, Number(match[1])) : max
    }, 0)
    const receipt = /** @type {Record<string, any>} */ ({
      id: `red-${highest + 1}`,
      ...draft,
      at: Date.now(),
      ...(source ?? {}),
    })
    const redBinding = evidenceRunBindingForState(state, mission, source)
    if (redBinding) {
      receipt.planRevision = redBinding.planRevision
      receipt.inputDigest = redBinding.inputDigest
      receipt.attemptId = redBinding.attemptId
    }
    record.redProofs.push(receipt)
    if (record.redProofs.length > MAX_RED_PROOFS) record.redProofs = record.redProofs.slice(-MAX_RED_PROOFS)
    if (redBinding) {
      appendEvidenceRunEvidence(state, mission, { ...receipt, recordedAt: receipt.at, ok: true, tipCommit: receipt.tipCommit }, redBinding, {
        runKind: 'red-proof',
        runId: receipt.id,
        name: receipt.test,
        reviewedCommit: receipt.tipCommit,
      })
    }
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    // The red proof is durable: never roll it back. Skip the follow-up activity
    // write only when the abort was observed during that landing write.
    if (signal?.aborted !== true) {
      await tower.appendActivity({
        at: Date.now(),
        type: 'test',
        missionId: mission.id,
        text: `red proof ${receipt.id}: ${test} failed at base ${baseCommit.slice(0, 12)} and passed at tip ${tipCommit.slice(0, 12)}`,
      })
    }
    return receipt
  }
  return signal ? tower.withStateLock(work, { signal, tool: facts.tool, phase: facts.phase }) : tower.withStateLock(work)
}

/**
 * Record one completion-check run performed outside Tower (#310): a hand gate,
 * a CI job, a command the discovery config does not own. The check name must
 * already be declared by the mission's completion report, and the run binds to
 * the mission tip unless the caller names the commit it ran on.
 * @param {any} tower
 * @param {{ missionId?: string, record?: { name?: string, ok?: boolean, commit?: string, detail?: string } }} input
 */
export async function recordCheckRun(tower, input = {}) {
  const missionId = typeof input.missionId === 'string' ? input.missionId.trim() : ''
  if (!missionId) {
    fail('record_check is only available on the single-mission form: pass tower_mission({ id, record_check: { name, ok } })')
  }
  const requested = input.record && typeof input.record === 'object' ? input.record : {}
  const name = typeof requested.name === 'string' ? requested.name.trim() : ''
  if (!name) fail('record_check.name must be the declared name of a completion check')
  if (typeof requested.ok !== 'boolean') {
    fail(`record_check.ok must be true or false for check "${name}" (did the outside run pass?)`)
  }
  const explicitCommit = typeof requested.commit === 'string' ? requested.commit.trim() : ''
  if (explicitCommit && !RECORDED_COMMIT.test(explicitCommit)) {
    fail(`record_check.commit must be a full 40-character lowercase sha, got ${JSON.stringify(explicitCommit)}; pass the commit the check ran on, or omit it to bind to the mission branch tip`)
  }
  const detail = typeof requested.detail === 'string' ? requested.detail.trim().slice(0, 4000) : ''
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: an outside check-run receipt binds to the authoritative attempt and
    // appends immutable evidence; a closed cycle reloads/reopens its archive.
    await restoreClosedPlanAuthorityForNodes(tower, state, { now: Date.now() }, missionId)
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) fail(`unknown mission "${missionId}"`)
    const declared = declaredCheckNames(mission)
    if (!declared.includes(name)) {
      const known = declared.length > 0
        ? `the report declares: ${declared.map((entry) => JSON.stringify(entry)).join(', ')}`
        : 'the completion report declares no checks yet'
      fail(`check "${name}" was never declared on mission ${missionId}, so there is no claim to corroborate it; ${known}. Declare it in checks on tower_complete first, then record the run`)
    }
    let commit = explicitCommit
    if (!commit) {
      try {
        commit = commitOf(await tower.branchTip(mission))
      } catch {
        commit = ''
      }
    }
    if (!commit) {
      fail(`mission ${missionId} has no branch tip to bind check "${name}" to; pass record_check.commit with the 40-character sha the check ran on`)
    }
    const record = /** @type {any} */ (mission)
    if (!Array.isArray(record.checkRuns)) record.checkRuns = []
    const checkRun = { name, ok: requested.ok, commit, recordedAt: Date.now() }
    if (detail) checkRun.detail = detail
    // #445: a plan-node outside check binds to the current worker attempt tuple.
    const checkBinding = evidenceRunBindingForState(state, mission, { name: 'tower', role: 'tower' })
    if (checkBinding) {
      checkRun.planRevision = checkBinding.planRevision
      checkRun.inputDigest = checkBinding.inputDigest
      checkRun.attemptId = checkBinding.attemptId
    }
    record.checkRuns.push(checkRun)
    if (record.checkRuns.length > MAX_CHECK_RUNS) record.checkRuns = record.checkRuns.slice(-MAX_CHECK_RUNS)
    if (checkBinding) {
      appendEvidenceRunEvidence(state, mission, checkRun, checkBinding, { runKind: 'check', runId: `check:${name}`, name })
    }
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: Date.now(),
      type: 'check',
      missionId,
      text: `${name} ${checkRun.ok ? 'passed' : 'failed'} at ${commit.slice(0, 12)}`,
    })
    const resolution = checkResolutions(mission, commit).find((entry) => entry.name === name) ?? null
    return { revision: state.revision, mission, checkRun, resolution }
  })
}

export async function recordLegacySnapshot(tower, snapshot) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!Array.isArray(state.legacySnapshots)) state.legacySnapshots = []
    const existing = state.legacySnapshots.find((entry) => entry.sourceHash === snapshot.sourceHash)
    if (existing) return { snapshot: existing, duplicate: true }
    state.legacySnapshots.push(snapshot)
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { snapshot, duplicate: false }
  })
}

export async function recordLegacyMap(tower, map) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!Array.isArray(state.legacyMaps)) state.legacyMaps = []
    const existing = state.legacyMaps.find(
      (entry) => entry.sourceHash === map.sourceHash && entry.oldId === map.oldId,
    )
    if (existing) return { map: existing, duplicate: true }
    state.legacyMaps.push(map)
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { map, duplicate: false }
  })
}
