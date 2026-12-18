// Mission test discovery (#121/#245, #260): the host-side pipeline both
// tower_test / tower_complete (sync and background jobs) share.
//
// `inspectMissionDiscovery` performs every validation before repository code
// runs: the tower-tests component switch, the package-discovery opt-out, the
// worktree, and the declared tower.testDiscovery shape. `runMissionDiscovery`
// then executes the configured commands and binds the child to the supplied
// cancellation signal. #260/F298-2: an abort kills/prevents commands and stops
// a receipt write that has not begun; a receipt transaction that already
// landed while the abort raced it is real evidence returned to the caller.
// Extracted from tool-observers.js so #260's async acceptance can pre-validate
// without a second copy.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import { readDiscoveryConfig, normalizeDiscovery, runDiscovery } from '../adapters/tests.js'
import { fsp } from '../adapters/store-fs.js'
import { componentEnabled, disabledReason } from './capability-registry.js'
import { asCancelled, assertNotCancelled, cancelledError, isCancelled } from './tool-deadline.js'

/**
 * Validate discovery for one mission without running repository code.
 * Returns `{unavailable}` (the existing configured:false answer) when the
 * component is off, package discovery is opted out, the mission has no
 * worktree, package.json is absent, or no testDiscovery block is declared;
 * throws the existing invalid-argument for malformed tower.testDiscovery.
 * Otherwise `{plan}` names the worktree, declared config and tests settings
 * the runner consumes. Async callers use this before minting a job row.
 * @param {any} tower
 * @param {{ id?: string, worktree?: { path?: string } }} mission
 */
export async function inspectMissionDiscovery(tower, mission) {
  // #121: test discovery is the tower-tests component. With the row off there is
  // no tower_test tool and no receipt; never execute repository code silently
  // because a config key still says admission complete/spawn.
  if (!componentEnabled('tower-tests')) {
    return { unavailable: { configured: false, disabledBy: 'tower-tests', reason: disabledReason('tower-tests') } }
  }
  const testsConfig = tower.config.tests ?? {}
  // #136: there is no second switch. The `tower-tests` row decided above; the
  // only remaining reason to skip discovery is an explicit opt-out of repository
  // package discovery.
  if (testsConfig.allowPackageDiscovery === false) {
    return { unavailable: { configured: false, error: 'test discovery is disabled by tests.allowPackageDiscovery:false' } }
  }
  const worktreePath = mission?.worktree?.path
  if (!worktreePath) return { unavailable: { configured: false, error: 'mission has no worktree' } }
  let packageText
  try {
    packageText = await fsp.readFile(path.join(worktreePath, 'package.json'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { unavailable: { configured: false } }
    throw error
  }
  const read = readDiscoveryConfig(packageText)
  if (!read.configured) {
    if (read.error) throw new TowerToolError('invalid-argument', `package.json test discovery is invalid: ${read.error}`)
    return { unavailable: { configured: false, error: null } }
  }
  const normalized = normalizeDiscovery(read.config)
  if (!normalized.ok) {
    throw new TowerToolError('invalid-argument', `invalid tower.testDiscovery: ${normalized.error}`)
  }
  return { unavailable: null, plan: { worktreePath, config: read.config, testsConfig } }
}

/**
 * Read `package.json tower.testDiscovery` and run it for one mission worktree.
 * Returns `{configured:false}` when the repository has no discovery block.
 * #245/#260 F298-2: `options.signal` bounds the child process. Cancellation
 * observed before the receipt write begins records no receipt and throws the
 * catalogued `cancelled` outcome; a receipt transaction already in flight that
 * lands stays real evidence returned to the caller (a cancelled job never
 * claims `passed`; the job outcome follows what actually landed).
 * @param {any} tower
 * @param {{ id?: string, worktree?: { path?: string } }} mission
 * @param {{ signal?: any, tool?: string }} [options]
 */
export async function runMissionDiscovery(tower, mission, options = {}) {
  const startedAt = Date.now()
  const signal = options?.signal
  const cancelled = { tool: options?.tool ?? 'tower_test', phase: 'discovery', startedAt }
  const inspected = await inspectMissionDiscovery(tower, mission)
  if (inspected.unavailable) return inspected.unavailable
  const { worktreePath, config, testsConfig } = /** @type {{ worktreePath: string, config: any, testsConfig: any }} */ (inspected.plan)
  let receipt
  try {
    receipt = await runDiscovery({
      worktreePath,
      config,
      timeoutMs: Number(testsConfig.timeoutMs) || 60000,
      maxBytes: Number(testsConfig.maxBytes) || 16 * 1024 * 1024,
      missionId: mission.id,
      diagnosticsDir: path.join(tower.paths.dir, 'test-runs', `${mission.id}-${Date.now()}`),
      signal,
    })
  } catch (error) {
    // #245 R233 F2: the adapter kills the child and rethrows the abort reason
    // (which may be a plain Host Error). The phase is known here, so the caller
    // gets the catalogued `cancelled` instead of `tool-internal`. A duck-typed
    // `{ aborted }` stub that raised something else still classifies through
    // the aborted fact.
    if (isCancelled(signal)) throw cancelledError({ ...cancelled, reason: error })
    throw asCancelled(error, cancelled)
  }
  // A listenable signal is asserted too: the child may have closed without the
  // adapter observing the abort. If the abort is observed here, before the
  // receipt write begins, no receipt is recorded. #260/F298-2: the same signal
  // travels into recordTestRun so the lock wait and the pre-write boundary are
  // cancellable too. A receipt write already in flight is allowed to land and
  // returned as real evidence; no follow-up write starts after the abort, and
  // the caller decides the outcome by the commit-boundary rule (tower_test
  // settles the real result when this was the final write; tower_complete stops
  // before the completion write and settles cancelled with the receipt kept).
  assertNotCancelled(signal, cancelled)
  const stored = await tower.recordTestRun({
    missionId: mission.id,
    receipt,
    ...(signal ? { signal, tool: options?.tool ?? 'tower_test', phase: 'record-receipt' } : {}),
  })
  // #149 W4: the recorded receipt is the only evidence shape. Consumers read it
  // through domain/evidence.js; there is no separate `check` projection.
  return { configured: true, receipt: stored }
}
