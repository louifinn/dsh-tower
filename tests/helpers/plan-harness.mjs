// In-memory Tower harness for plan/scheduler/plan-review tests (#263/#267, M326).
// Uses the shipped in-memory store and scripted VCS doubles, never disk/git.
import { Tower } from '../../app/tower.js'
import * as archive from '../../adapters/archive.js'
import { loadStateFile } from '../../adapters/stateFile.js'
import { resolveTowerConfig } from '../../domain/config/schema.js'
import { createMemoryStore } from '../support/memory-store.js'
import { createScriptedVcs } from '../support/scripted-vcs.js'
import { beginAttempt } from '../../app/attempts.js'

export const PLAN_REPO_ROOT = '/virtual/repo'
export const PLAN_COMMON_DIR = '/virtual/repo/.git'
export const PLAN_WORKTREES = '/virtual/worktrees'

/**
 * @param {Record<string, any>} [overrides]
 * @param {{ init?: boolean, towerAgentId?: string }} [options]
 */
export async function createPlanTower(overrides = {}, options = {}) {
  const raw = {
    plan: { autoReview: { enabled: false, ...(overrides.plan?.autoReview ?? {}) } },
    scheduler: { enabled: true, autoMerge: false, fallbackIntervalMs: 30000, ...(overrides.scheduler ?? {}) },
    review: { mode: 'required', maxRoundsPerReviewer: 5, ...(overrides.review ?? {}) },
    gates: { requireChecks: false, requireTests: false, allowReviewExemption: false, requireFreshSurvey: false, ...(overrides.gates ?? {}) },
    spawn: { maxLiveWorkers: 4, staleMs: 0, ...(overrides.spawn ?? {}) },
    ...(overrides.git ? { git: overrides.git } : {}),
    ...(overrides.merge ? { merge: overrides.merge } : {}),
  }
  const CONFIG = { ...resolveTowerConfig(raw), components: { enabled: (id) => id !== 'tower-board' && id !== 'tower-archive', reason: (id) => `disabled by component ${id}` }, worktrees: { root: PLAN_WORKTREES }, init: { autoExclude: false } }
  const store = options.storeHooks ? createMemoryStore({ hooks: options.storeHooks }) : createMemoryStore()
  const vcs = createScriptedVcs({ repoRoot: PLAN_REPO_ROOT })
  vcs.seed({ branch: 'main', message: 'seed' })
  let uuidSeq = 0
  const emitted = []
  const deps = {
    store,
    vcs,
    ownership: {
      async assertOwnership(input) {
        const storedPath = String(input.storedPath)
        const virtualPath = storedPath.replace(/\\/g, '/')
        if (vcs.worktreePaths().includes(virtualPath)) return { path: storedPath, realPath: input.storedRealPath ?? storedPath }
        return { path: storedPath, realPath: input.storedRealPath ?? storedPath }
      },
      async canonicalPath(target) {
        return target
      },
    },
    caseSensitivity: { detect: async () => false },
    archive: { readIndex: archive.readArchiveIndex, readEntry: archive.readArchivedEntry, writeEntries: archive.writeArchiveEntries, readPlanCycle: archive.readPlanCycle, writePlanCycle: archive.writePlanCycle },
    state: { loadStateFile },
    config: { runtimeConfig: () => CONFIG, resolveRepoConfig: async () => CONFIG },
    clock: { now: () => Date.now() },
    ids: { uuid: () => `uuid-${(uuidSeq += 1)}`, shortHash: (text) => String(text).slice(-8) },
    events: { emit(name, payload) { emitted.push({ name, payload }) } },
  }
  const tower = new Tower({ root: PLAN_REPO_ROOT, commonDir: PLAN_COMMON_DIR, branch: 'main' }, CONFIG, deps)
  if (options.init !== false) await tower.init({ base: 'main', towerAgentId: options.towerAgentId ?? 'agent-tower' })
  return { tower, store, vcs, config: CONFIG, emitted, deps }
}

/**
 * A deterministic fake scheduler runtime that records internal spawn calls as
 * roster + attempt facts (the same durable facts the real spawn pipeline
 * writes) and never starts a real agent. Tests drive worker settlement through
 * the returned controls.
 */
export function createFakeSchedulerRuntime() {
  const spawned = []
  const liveFor = (tower) => {
    if (!(tower.__planFakeLiveAgents instanceof Set)) tower.__planFakeLiveAgents = new Set()
    return tower.__planFakeLiveAgents
  }
  return {
    spawned,
    /** Explicit fake-Host liveness: only agents this runtime actually spawned and has not settled are live. */
    observeAgentLiveness(tower, agentIds) {
      const live = liveFor(tower)
      /** @type {Record<string, any>} */
      const agents = {}
      for (const id of Array.isArray(agentIds) ? agentIds : []) {
        agents[String(id)] = live.has(id) ? { state: 'live', status: 'running' } : { state: 'absent' }
      }
      return { status: 'available', checkedAt: Date.now(), agents }
    },
    async spawnScheduledAgent(tower, action) {
      spawned.push({ ...action })
      const state = await tower.load()
      const mission = state.missions.find((entry) => entry.id === action.missionId)
      if (!mission) return { ok: false, error: { code: 'mission-not-found', message: action.missionId } }
      const role = action.role ?? 'worker'
      const name = `${role}-${action.missionId}-${spawned.length}`
      // The idempotency token is the action id; the attempt ledger records it
      // as requestId, so a repeated tick on the same revision cannot spawn twice.
      const duplicate = (state.roster ?? []).some((row) => row.missionId === action.missionId && row.role === role && !['inactive', 'failed', 'missing', 'interrupted', 'retired', 'stale'].includes(row.state))
      if (duplicate) return { ok: false, error: { code: 'worker-limit', message: `a live ${role} already exists for ${action.missionId}` } }
      const fakeReview = role === 'reviewer' ? { reviewCommit: 'c'.repeat(40), reviewCheckout: '/virtual/review-checkouts/' + action.missionId } : {}
      // A real spawn provisions a branch worktree; the fake records the same
      // mission facts so review gate classification sees a branch.
      const fakeWorktree = mission.worktree ?? { path: `${PLAN_WORKTREES}/${action.missionId}`, branch: `tower/${action.missionId}-fake`, baseCommit: 'a'.repeat(40) }
      await beginAttempt(tower, { missionId: action.missionId, rosterName: name, agentId: `agent-${name}`, lastEvent: 'activation requested', requestId: action.actionId })
      await tower.reserveRoster({ missionId: action.missionId, name, role, parentSessionId: String(state.towerAgentId ?? 'agent-tower'), ...fakeReview })
      await tower.recordSpawn({ missionId: action.missionId, name, role, agentId: `agent-${name}`, parentSessionId: String(state.towerAgentId ?? 'agent-tower'), cwd: PLAN_WORKTREES, requestId: action.actionId, worktree: fakeWorktree, baseCommit: fakeWorktree.baseCommit, ...fakeReview })
      liveFor(tower).add(`agent-${name}`)
      return { ok: true }
    },
  }
}

/**
 * Test driver: settle a scheduled fake worker as a healthy inactive report by
 * recording an attempt ending through the durable attempt ledger, mirroring
 * what the Host outcome observer does after a child finishes.
 * @param {any} tower
 * @param {string} rosterName
 * @param {{ cause?: string, state?: string, missionStatus?: string, code?: string }} [outcome]
 */
export async function settleFakeWorker(tower, rosterName, outcome = {}) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const row = (state.roster ?? []).find((entry) => entry.name === rosterName)
    if (!row) throw new Error(`no roster row ${rosterName}`)
    const mission = state.missions.find((entry) => entry.id === row.missionId)
    const now = Date.now()
    const attempts = Array.isArray(state.attempts) ? state.attempts : (state.attempts = [])
    let attempt = attempts.find((entry) => entry.rosterName === rosterName && entry.endedAt === undefined)
    if (!attempt) {
      attempt = { attemptId: `att-${attempts.length + 1}`, missionId: row.missionId, rosterName, agentId: row.agentId ?? null, startedAt: now - 10, state: 'open', requestId: row.requestId ?? null }
      attempts.push(attempt)
    }
    const cause = outcome.cause ?? 'report'
    attempt.cause = cause
    attempt.state = 'ended'
    attempt.endedAt = now
    attempt.at = now
    attempt.code = outcome.code ?? null
    row.state = outcome.state ?? (cause === 'report' ? 'inactive' : cause === 'interrupted' ? 'interrupted' : 'failed')
    if (tower.__planFakeLiveAgents instanceof Set && row.agentId) tower.__planFakeLiveAgents.delete(row.agentId)
    if (mission && outcome.missionStatus) {
      mission.status = outcome.missionStatus
      mission.updatedAt = now
    }
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = now
    const { validateState } = await import('../../domain/state.js')
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { attempt, row, mission }
  })
}

/** Mark a completed build mission's worktree bits for gate evaluation in memory. */
export async function completeMissionLocally(tower, missionId) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) throw new Error(`unknown mission ${missionId}`)
    const now = Date.now()
    mission.status = 'completed'
    mission.updatedAt = now
    // A completed build must carry a worktree record so the scheduler's gate
    // evaluation can run; the fake gate is injected in tests that need one.
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = now
    const { validateState } = await import('../../domain/state.js')
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return mission
  })
}
