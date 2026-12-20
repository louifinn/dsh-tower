// Deterministic temporary local Git fixtures for the #347 tool-latency harness.
//
// Six shapes are produced from exact declared sizes (see BASE_SHAPES and
// docs/reference/testing.md). Every repository is created under os.tmpdir()
// with fixed local Git config, fixed author/committer dates, fixed file
// contents and no network. Tower state is seeded through the real
// tower_init / tower_plan tools and then stamped into its target shapes; active
// worktree missions are real linked git worktrees with real commits.
//
// The injected-slow-disk fixture wraps the real StorePort adapter seam (the
// object createStorePort() returns, injected through createDefaultDeps) with an
// explicit async delay per disk call. It never edits a timing sample; the
// self-check evaluates the envelopes actually returned by the real handlers and
// fails when the configured injection is a no-op or never engaged.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { removeTemp } from '../../tests/helpers/cleanup.mjs'
import { benchDeps, callRegisteredTool, createBenchHarness, resetBenchTiming, towerExecFor } from './harness.mjs'

export const FIXTURE_VERSION = 1

/** Fixed wall-clock instant used for every git commit and stamped state field. */
export const FIXTURE_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0)
const FIXED_GIT_DATE = '2026-01-01T00:00:00Z'

/** Default delay added to every wrapped StorePort I/O call (milliseconds). */
export const SLOW_DISK_DELAY_MS = 10
/** Human-readable name of the real adapter seam the slow-disk shim wraps. */
export const SLOW_DISK_SEAM = 'StorePort (createStorePort) injected via createDefaultDeps({ store })'

/** StorePort methods that perform disk I/O and are safe to wrap asynchronously. */
export const SLOW_DISK_IO_METHODS = Object.freeze([
  'acquireCommitLock',
  'appendJsonl',
  'appendLockHold',
  'appendText',
  'clearStateCommitLock',
  'copyFileExclusive',
  'ensureDir',
  'exists',
  'inspectActivityLog',
  'lstat',
  'readActivityTail',
  'readGitLock',
  'readJson',
  'readStateCommitLock',
  'readStateLock',
  'readText',
  'readTextTail',
  'readdir',
  'releaseCommitLock',
  'rename',
  'renameWithRetry',
  'rmdir',
  'stat',
  'symlink',
  'unlink',
  'writeJsonAtomic',
  'writeStateLocked',
  'writeText',
])

/**
 * Declared fixture shapes. Every count is exact and repeatable; the only
 * non-medium dimension of injected-slow-disk is the store-port delay.
 */
export const BASE_SHAPES = Object.freeze({
  small: {
    missions: 4,
    tasksPerMission: 2,
    activeWorktrees: 1,
    mergedMissions: 1,
    completedMissions: 1,
    plannedMissions: 1,
    rosterEntries: 2,
    reviewRounds: 3,
    reviewFindings: 2,
    activityLines: 10,
    diff: { files: 1, bytesPerFile: 96 },
  },
  medium: {
    missions: 12,
    tasksPerMission: 4,
    activeWorktrees: 3,
    mergedMissions: 4,
    completedMissions: 3,
    plannedMissions: 2,
    rosterEntries: 6,
    reviewRounds: 9,
    reviewFindings: 12,
    activityLines: 40,
    diff: { files: 10, bytesPerFile: 1024 },
  },
  large: {
    missions: 60,
    tasksPerMission: 8,
    activeWorktrees: 10,
    mergedMissions: 20,
    completedMissions: 16,
    plannedMissions: 14,
    rosterEntries: 20,
    reviewRounds: 42,
    reviewFindings: 72,
    activityLines: 300,
    diff: { files: 24, bytesPerFile: 1024 },
  },
  'many-worktree': {
    missions: 24,
    tasksPerMission: 3,
    activeWorktrees: 20,
    mergedMissions: 2,
    completedMissions: 2,
    plannedMissions: 0,
    rosterEntries: 24,
    reviewRounds: 8,
    reviewFindings: 12,
    activityLines: 120,
    diff: { files: 8, bytesPerFile: 512 },
  },
  'large-diff': {
    missions: 16,
    tasksPerMission: 4,
    activeWorktrees: 2,
    mergedMissions: 4,
    completedMissions: 4,
    plannedMissions: 6,
    rosterEntries: 6,
    reviewRounds: 10,
    reviewFindings: 12,
    activityLines: 60,
    diff: { files: 120, bytesPerFile: 2048 },
  },
})

/** The six fixture ids in matrix order. */
export const FIXTURE_DEFINITIONS = Object.freeze([
  { id: 'small' },
  { id: 'medium' },
  { id: 'large' },
  { id: 'many-worktree' },
  { id: 'large-diff' },
  { id: 'injected-slow-disk', baseShape: 'medium', injected: true },
])

export const FIXTURE_IDS = Object.freeze(FIXTURE_DEFINITIONS.map((definition) => definition.id))

/**
 * Resolve one fixture definition to its complete declared shape.
 * @param {{ id: string, baseShape?: string, injected?: boolean }} definition
 * @param {{ slowDiskDelayMs?: number }} [options]
 */
export function shapeForFixture(definition, options = {}) {
  const base = BASE_SHAPES[definition.baseShape ?? definition.id]
  if (!base) throw new Error(`unknown fixture shape for ${definition.id}`)
  if (
    base.activeWorktrees + base.mergedMissions + base.completedMissions + base.plannedMissions !== base.missions
  ) {
    throw new Error(`fixture ${definition.id}: status counts do not add up to missions`)
  }
  const shape = {
    missions: base.missions,
    tasksPerMission: base.tasksPerMission,
    totalTasks: base.missions * base.tasksPerMission,
    activeWorktrees: base.activeWorktrees,
    mergedMissions: base.mergedMissions,
    completedMissions: base.completedMissions,
    plannedMissions: base.plannedMissions,
    rosterEntries: base.rosterEntries,
    reviewRounds: base.reviewRounds,
    reviewFindings: base.reviewFindings,
    activityLines: base.activityLines,
    diff: {
      files: base.diff.files,
      bytesPerFile: base.diff.bytesPerFile,
      addedBytes: base.diff.files * base.diff.bytesPerFile,
    },
  }
  if (definition.injected) {
    shape.injection = {
      delayMs: options.slowDiskDelayMs ?? SLOW_DISK_DELAY_MS,
      seam: SLOW_DISK_SEAM,
      wrappedMethods: [...SLOW_DISK_IO_METHODS],
    }
  }
  return shape
}

export function fixtureDefinition(id) {
  const definition = FIXTURE_DEFINITIONS.find((entry) => entry.id === id)
  if (!definition) throw new Error(`unknown fixture ${JSON.stringify(id)}; expected one of ${FIXTURE_IDS.join(', ')}`)
  return definition
}

/**
 * Wrap a real StorePort with an explicit per-I/O async delay and a hit counter.
 * Non-I/O helpers (pathsFor, stateLockToken, classifyLandedState, ...) stay
 * synchronous and unwrapped. A zero delay is a deliberate no-op injection: it
 * still counts hits so the self-check can prove the counter alone is not proof.
 * @param {Record<string, any>} baseStore the object createStorePort() returns
 * @param {{ delayMs?: number, sleep?: (ms: number) => Promise<void> }} [options]
 */
export function createSlowDiskStore(baseStore, options = {}) {
  if (!baseStore || typeof baseStore !== 'object') throw new TypeError('createSlowDiskStore requires a store port')
  const delayMs = options.delayMs ?? SLOW_DISK_DELAY_MS
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
    throw new TypeError(`slow-disk delayMs must be a finite non-negative number (got ${JSON.stringify(delayMs)})`)
  }
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? (() => Date.now())
  // hits: wrapped StorePort I/O calls; delayedMs: wall-clock time actually spent
  // inside the awaited shim delay, measured on the same clock as the #271
  // envelope. A shim that counts but does not really wait reports delayedMs ~ 0.
  const counter = { hits: 0, delayedMs: 0, callsByMethod: Object.create(null) }
  const store = { ...baseStore }
  for (const method of SLOW_DISK_IO_METHODS) {
    const original = baseStore[method]
    if (typeof original !== 'function') continue
    store[method] = async (...args) => {
      counter.hits += 1
      counter.callsByMethod[method] = (counter.callsByMethod[method] ?? 0) + 1
      if (delayMs > 0) {
        const startedAt = now()
        await sleep(delayMs)
        counter.delayedMs += Math.max(0, now() - startedAt)
      }
      return await original.apply(baseStore, args)
    }
  }
  return { store, counter, delayMs }
}

/**
 * Pure self-check over the real measured envelopes and the shim's own measured
 * wait time. It is a causal check, not a load-sensitive control-vs-injected
 * comparison: the shim records how many milliseconds it actually spent waiting
 * inside each probe, and the probe's returned #271 envelope durationMs must
 * contain that measured wait. It passes only when the configured delay is
 * positive, the wrapped StorePort was actually engaged on every probe, the
 * measured in-shim delay reaches at least half the nominal delay for each
 * probe, and each measured envelope contains the measured in-shim delay.
 * A no-op injection (delay 0, zero hits, or a shim that counts but returns
 * without waiting) therefore fails.
 * @param {{ delayMs: number, injected: Array<{ durationMs: number, hits: number, delayedMs: number }> }} evidence
 */
export function evaluateSlowDiskInjection({ delayMs, injected }) {
  /** @param {string} reason @param {Record<string, any>} [extra] */
  const failure = (reason, extra = {}) => ({
    ok: false,
    reason,
    delayMs,
    hits: Array.isArray(injected) ? injected.reduce((sum, sample) => sum + (Number(sample?.hits) || 0), 0) : 0,
    minHitsPerProbe: null,
    measuredDelayMs: Array.isArray(injected)
      ? injected.reduce((sum, sample) => sum + (Number(sample?.delayedMs) || 0), 0)
      : 0,
    nominalDelayMs: null,
    requiredMeasuredDelayMs: null,
    injectedSamples: [],
    ...extra,
  })
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs <= 0) {
    return failure(`no-op injection: delayMs ${JSON.stringify(delayMs)} is not a positive number of milliseconds`)
  }
  if (!Array.isArray(injected) || injected.length === 0) {
    return failure('slow-disk self-check has no measured injected samples')
  }
  for (const sample of injected) {
    for (const key of ['durationMs', 'hits', 'delayedMs']) {
      if (!sample || typeof sample[key] !== 'number' || !Number.isFinite(sample[key]) || sample[key] < 0) {
        return failure(`slow-disk self-check sample.${key} is not a measured non-negative value`)
      }
    }
  }
  const hits = injected.reduce((sum, sample) => sum + sample.hits, 0)
  const measuredDelayMs = injected.reduce((sum, sample) => sum + sample.delayedMs, 0)
  const samples = injected.map((sample) => ({ durationMs: sample.durationMs, hits: sample.hits, delayedMs: sample.delayedMs }))
  if (hits <= 0) return failure('injection was never engaged: zero wrapped StorePort I/O calls were observed', { injectedSamples: samples })
  const minHitsPerProbe = Math.min(...injected.map((sample) => sample.hits))
  if (minHitsPerProbe <= 0) return failure('an injected self-check probe made zero wrapped StorePort I/O calls', { injectedSamples: samples })
  const nominalDelayMs = delayMs * hits
  const requiredMeasuredDelayMs = Math.max(1, Math.floor(delayMs * minHitsPerProbe * 0.5))
  const evidence = {
    delayMs,
    hits,
    minHitsPerProbe,
    measuredDelayMs,
    nominalDelayMs,
    requiredMeasuredDelayMs,
    injectedSamples: samples,
  }
  for (const [index, sample] of injected.entries()) {
    const requiredForProbe = Math.max(1, Math.floor(delayMs * sample.hits * 0.5))
    if (sample.delayedMs < requiredForProbe) {
      return {
        ok: false,
        reason: `injection ineffective: probe ${index + 1} measured only ${sample.delayedMs}ms of real in-shim delay for ${sample.hits} hit(s), below the required ${requiredForProbe}ms`,
        ...evidence,
      }
    }
    // The envelope wraps the whole handler, so every millisecond the shim
    // really waited inside it must be present in the returned measured duration.
    if (sample.durationMs + 1 < sample.delayedMs) {
      return {
        ok: false,
        reason: `injection ineffective: probe ${index + 1} returned a measured envelope of ${sample.durationMs}ms that does not contain the ${sample.delayedMs}ms spent inside the shim`,
        ...evidence,
      }
    }
  }
  return { ok: true, reason: null, ...evidence }
}

function gitEnv(root) {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    // A nonexistent global config is empty, so the host operator's git config
    // cannot change dates, hooks, signing or line endings.
    GIT_CONFIG_GLOBAL: path.join(root, 'no-global-gitconfig'),
    GIT_AUTHOR_NAME: 'Tower Bench',
    GIT_AUTHOR_EMAIL: 'bench@tower.local',
    GIT_COMMITTER_NAME: 'Tower Bench',
    GIT_COMMITTER_EMAIL: 'bench@tower.local',
    GIT_AUTHOR_DATE: FIXED_GIT_DATE,
    GIT_COMMITTER_DATE: FIXED_GIT_DATE,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    LANG: 'C',
  }
}

function git(root, cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: gitEnv(root),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
}

function initSeedRepo(root, repo) {
  fs.mkdirSync(repo, { recursive: true })
  git(root, repo, ['init', '-q', '-b', 'main'])
  for (const [key, value] of [
    ['user.name', 'Tower Bench'],
    ['user.email', 'bench@tower.local'],
    ['core.autocrlf', 'false'],
    ['core.safecrlf', 'false'],
    ['core.fsmonitor', 'false'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
    ['gc.auto', '0'],
    ['maintenance.auto', 'false'],
    ['protocol.file.allow', 'always'],
  ]) {
    git(root, repo, ['config', key, value])
  }
  fs.writeFileSync(path.join(repo, 'README.md'), '# dsh-tower tool-latency bench fixture\n')
  git(root, repo, ['add', '-A'])
  git(root, repo, ['commit', '-q', '-m', 'chore: seed bench fixture'])
  return git(root, repo, ['rev-parse', 'HEAD'])
}

function diffFileContent(fileIndex, bytes) {
  const prefix = `bench-diff M1 file ${String(fileIndex).padStart(3, '0')} `
  const filler = '0123456789abcdef'.repeat(Math.ceil(bytes / 16) + 1)
  return (prefix + filler).slice(0, Math.max(0, bytes - 1)) + '\n'
}

function writeDiffFiles(dir, files, bytesPerFile) {
  fs.mkdirSync(dir, { recursive: true })
  for (let index = 1; index <= files; index += 1) {
    const name = `file-${String(index).padStart(3, '0')}.txt`
    fs.writeFileSync(path.join(dir, name), diffFileContent(index, bytesPerFile))
  }
}

/** Split `total` items as evenly as possible across `buckets`; the first remainder buckets get one more. */
export function distributeCounts(total, buckets) {
  if (!Number.isInteger(buckets) || buckets <= 0) throw new RangeError('buckets must be a positive integer')
  if (!Number.isInteger(total) || total < 0) throw new RangeError('total must be a non-negative integer')
  const base = Math.floor(total / buckets)
  const remainder = total % buckets
  return Array.from({ length: buckets }, (_, index) => base + (index < remainder ? 1 : 0))
}

/**
 * Build one deterministic fixture under os.tmpdir().
 * @param {{ id: string, baseShape?: string, injected?: boolean }} definition
 * @param {{ slowDiskDelayMs?: number }} [options]
 */
export async function buildFixture(definition, options = {}) {
  const shape = shapeForFixture(definition, options)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-tower-bench-${definition.id}-`))
  try {
    const repo = path.join(root, 'repo')
    const baseCommit = initSeedRepo(root, repo)
    resetBenchTiming()
    const build = createBenchHarness(benchDeps(), { timing: false })
    try {
      await callRegisteredTool(build.tools, 'tower_init', {}, towerExecFor(repo))
      const missions = Array.from({ length: shape.missions }, (_, index) => {
        const number = index + 1
        return {
          title: `Bench mission M${number}`,
          scope: [`src/m${number}/**`],
          tasks: Array.from({ length: shape.tasksPerMission }, (_unused, taskIndex) => `task ${taskIndex + 1} of M${number}`),
          allowMissingScope: true,
        }
      })
      await callRegisteredTool(build.tools, 'tower_plan', { missions }, towerExecFor(repo))
    } finally {
      // The seeding harness registers the same watchdog interval as every other
      // harness; dispose it so it never ticks against the fixture repository.
      build.dispose()
    }

    const branchTips = new Map()
    const worktreePaths = new Map()
    for (let number = 1; number <= shape.activeWorktrees; number += 1) {
      const branch = `tower/bench-m${number}`
      const worktreePath = path.join(root, 'worktrees', `m${number}`)
      fs.mkdirSync(path.dirname(worktreePath), { recursive: true })
      git(root, repo, ['worktree', 'add', '-q', '-b', branch, worktreePath, baseCommit])
      if (number === 1) {
        writeDiffFiles(path.join(worktreePath, 'src', 'm1'), shape.diff.files, shape.diff.bytesPerFile)
      } else {
        const dir = path.join(worktreePath, 'src', `m${number}`)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'change.txt'), `mission ${number} change\n`)
      }
      git(root, worktreePath, ['add', '-A'])
      git(root, worktreePath, ['commit', '-q', '-m', `bench: mission ${number} change`])
      branchTips.set(`M${number}`, git(root, worktreePath, ['rev-parse', 'HEAD']))
      worktreePaths.set(`M${number}`, fs.realpathSync(worktreePath))
    }
    const mergedEnd = shape.activeWorktrees + shape.mergedMissions
    const completedEnd = mergedEnd + shape.completedMissions
    for (let number = shape.activeWorktrees + 1; number <= completedEnd; number += 1) {
      const branch = `tower/bench-r${number}`
      git(root, repo, ['branch', branch, baseCommit])
      branchTips.set(`M${number}`, baseCommit)
    }

    const towerDir = path.join(repo, '.git', 'dsh-tower')
    const statePath = path.join(towerDir, 'state.json')
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    for (let index = 0; index < state.missions.length; index += 1) {
      const number = index + 1
      const id = `M${number}`
      const mission = state.missions[index]
      const branchTip = branchTips.get(id)
      if (number <= shape.activeWorktrees) {
        mission.status = 'active'
        mission.updatedAt = FIXTURE_EPOCH_MS + number
        mission.worktree = {
          path: worktreePaths.get(id),
          realPath: worktreePaths.get(id),
          branch: `tower/bench-m${number}`,
          missionId: id,
          baseCommit,
          createdAt: FIXTURE_EPOCH_MS,
        }
        mission.branchTip = branchTip
      } else if (number <= mergedEnd) {
        // Terminal missions keep the reviewed branch ref (reviews bind to its
        // tip) but no registered worktree: their checkout is already gone.
        mission.status = 'merged'
        mission.mergedAt = FIXTURE_EPOCH_MS + number
        mission.updatedAt = FIXTURE_EPOCH_MS + number
      } else if (number <= completedEnd) {
        mission.status = 'completed'
        mission.completedAt = FIXTURE_EPOCH_MS + number
        mission.updatedAt = FIXTURE_EPOCH_MS + number
      }
    }

    // Deterministic activity lines appended after the tool-written init/plan lines.
    const activityPath = path.join(towerDir, 'activity.jsonl')
    let activityText = ''
    for (let index = 0; index < shape.activityLines; index += 1) {
      activityText += `${JSON.stringify({
        at: FIXTURE_EPOCH_MS + index * 1000,
        type: 'bench',
        text: `fixture activity line ${index + 1}`,
      })}\n`
    }
    fs.appendFileSync(activityPath, activityText, 'utf8')

    state.roster = Array.from({ length: shape.rosterEntries }, (_, index) => {
      const number = index + 1
      return {
        name: `bench-worker-${number}`,
        agentId: `bench-agent-${number}`,
        role: 'worker',
        state: 'inactive',
        parentSessionId: 'bench-tower',
        missionId: `M${((index % shape.missions) + 1)}`,
        activatedAt: FIXTURE_EPOCH_MS + number,
        updatedAt: FIXTURE_EPOCH_MS + number,
        lastSeenAt: FIXTURE_EPOCH_MS + number,
      }
    })

    const findingRounds = shape.reviewRounds - shape.mergedMissions
    const reviews = []
    let reviewSeq = 0
    for (let number = shape.activeWorktrees + 1; number <= mergedEnd; number += 1) {
      reviewSeq += 1
      reviews.push({
        id: `R${reviewSeq}`,
        missionId: `M${number}`,
        branch: `tower/bench-r${number}`,
        round: 1,
        status: 'clean',
        mergeVerdict: 'merge',
        reviewer: 'bench-reviewer',
        reviewerRole: 'reviewer',
        reviewedCommit: branchTips.get(`M${number}`),
        at: FIXTURE_EPOCH_MS + reviewSeq * 1000,
        findings: [],
      })
    }
    if (findingRounds > 0) {
      if (findingRounds > shape.reviewRounds) throw new Error(`fixture ${definition.id}: reviewRounds must cover merged reviews and finding rounds`)
      const completedIds = []
      for (let number = mergedEnd + 1; number <= completedEnd; number += 1) completedIds.push(`M${number}`)
      const otherActiveIds = []
      for (let number = 2; number <= shape.activeWorktrees; number += 1) otherActiveIds.push(`M${number}`)
      const eligible = [...completedIds, ...otherActiveIds]
      if (eligible.length === 0) throw new Error(`fixture ${definition.id}: no mission can carry finding rounds`)
      const findingCounts = distributeCounts(shape.reviewFindings, findingRounds)
      const roundsByMission = new Map()
      const findingCounterByMission = new Map()
      let findingIndex = 0
      for (let roundIndex = 0; roundIndex < findingRounds; roundIndex += 1) {
        const missionId = eligible[roundIndex % eligible.length]
        const number = Number(missionId.slice(1))
        const round = (roundsByMission.get(missionId) ?? 0) + 1
        roundsByMission.set(missionId, round)
        reviewSeq += 1
        const findings = []
        for (let k = 0; k < findingCounts[roundIndex]; k += 1) {
          const findingNumber = (findingCounterByMission.get(missionId) ?? 0) + 1
          findingCounterByMission.set(missionId, findingNumber)
          findings.push({
            id: `F${number}-${findingNumber}`,
            severity: ['p1', 'p2', 'p3'][findingIndex % 3],
            requirement: `bench requirement ${findingIndex + 1}`,
            status: findingIndex % 3 === 2 ? 'fixed' : 'open',
            file: `src/m${number}/file-${findingIndex + 1}.js`,
            line: findingIndex + 1,
          })
          findingIndex += 1
        }
        const openCount = findings.filter((finding) => finding.status === 'open').length
        reviews.push({
          id: `R${reviewSeq}`,
          missionId,
          branch: `tower/bench-r${number}`,
          round,
          status: openCount > 0 ? `p2-${openCount}items` : 'clean',
          mergeVerdict: openCount > 0 ? 'fix-then-merge' : 'merge',
          reviewer: 'bench-reviewer',
          reviewerRole: 'reviewer',
          reviewedCommit: branchTips.get(missionId) ?? baseCommit,
          at: FIXTURE_EPOCH_MS + reviewSeq * 1000,
          findings,
        })
      }
    }
    state.reviews = reviews
    const stateText = `${JSON.stringify(state, null, 2)}\n`
    fs.writeFileSync(statePath, stateText)

    const activityActual = fs.readFileSync(activityPath, 'utf8')
    const completedMissionId = `M${mergedEnd + 1}`
    const findingsMissionId = completedMissionId
    const actual = {
      stateBytes: Buffer.byteLength(stateText),
      activityBytes: Buffer.byteLength(activityActual),
      activityLinesTotal: activityActual.split('\n').filter(Boolean).length,
      missions: state.missions.length,
      tasks: state.missions.reduce((sum, mission) => sum + (mission.tasks?.length ?? 0), 0),
      reviews: state.reviews.length,
      reviewFindings: state.reviews.reduce((sum, review) => sum + (Array.isArray(review.findings) ? review.findings.length : 0), 0),
      rosterEntries: state.roster.length,
      linkedWorktrees: shape.activeWorktrees,
      baseCommit,
      diffBranchTip: branchTips.get('M1'),
      diffAddedBytes: shape.diff.files * shape.diff.bytesPerFile,
    }
    return {
      id: definition.id,
      definition,
      shape,
      actual,
      root,
      repo,
      paths: { state: statePath, activity: activityPath },
      // Host-boundary catalog rows (agentId/parentSessionId/activity) used by
      // the deterministic in-process subagents catalog for the roster view.
      rosterCatalog: state.roster.map((entry) => ({
        agentId: entry.agentId,
        parentSessionId: entry.parentSessionId,
        activity: entry.state,
      })),
      missionIds: {
        diff: 'M1',
        statusDetail: findingsMissionId,
        findings: findingsMissionId,
        preflight: 'M1',
        completed: completedMissionId,
      },
    }
  } catch (error) {
    try {
      removeTemp(root)
    } catch {
      // keep the original build failure
    }
    throw error
  }
}

/** Remove a built fixture's temporary root with the shared bounded retry helper. */
export function removeFixture(fixture) {
  if (fixture && typeof fixture.root === 'string') removeTemp(fixture.root)
}
