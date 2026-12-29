// #447 live ownership transfer harness: real temp Git repo + real tower_script
// + controllable fake Host/catalog + the real Host scheduler runtime adapter.
// The adapter calls the same internal tower_spawn handler production uses, so
// scheduler-claimed plan attempts actually go live for transfer tests.
import {
  makeHarness,
  disposeHarness,
  callFacade,
  facadeRejects,
  waitFor,
  waitForWorkerSettled,
  workerRow,
  git,
} from './manual-ownership-harness.mjs'
import { createSchedulerRuntime } from '../../host/scheduler-runtime.js'
import { runtimeState } from '../../host/tool-runtime.js'
import { tickScheduler } from '../../app/scheduler.js'

/**
 * Extend the #446 harness with an agent registry fake and the real scheduler
 * runtime adapter. `harness.tower` and the tool calls share the same state file.
 * @param {Record<string, any>} [config]
 */
export async function makeTransferHarness(config = {}) {
  const harness = await makeHarness(config)
  // The legacy test bridge mounts the production scheduler runtime with real
  // timers attached to every opened Tower. Transfer tests drive ticks explicitly
  // through the deterministic adapter below, so detach that background timer
  // source before any state write can arm a detached tick.
  if (runtimeState.schedulerRuntime && typeof runtimeState.schedulerRuntime.dispose === 'function') {
    try { runtimeState.schedulerRuntime.dispose() } catch { /* best effort */ }
  }
  runtimeState.schedulerRuntime = null
  harness.tower.schedulerRuntime = null
  harness.tower.planReviewRunner = null
  /** @type {Map<string, { id: string, status: string }>} */
  const liveAgents = new Map([['owner-1', { id: 'owner-1', status: 'running' }]])
  const originalStart = harness.subagents.startActivation.bind(harness.subagents)
  harness.subagents.startActivation = async (input) => {
    const out = await originalStart(input)
    if (harness.subagents.state.hold) {
      liveAgents.set(String(out.childId), { id: String(out.childId), status: 'running' })
    } else if (out.result && typeof out.result.then === 'function') {
      liveAgents.set(String(out.childId), { id: String(out.childId), status: 'running' })
      const drop = () => { liveAgents.delete(String(out.childId)) }
      out.result.then(drop, drop)
    }
    return out
  }
  harness.services.agents = {
    get(id) { return liveAgents.get(String(id)) },
    list() { return [...liveAgents.values()] },
  }
  const runtime = createSchedulerRuntime(harness.ctx, { getHandlers: () => runtimeState.facadeHandlers })
  harness.scheduler = runtime
  harness.liveAgents = liveAgents
  harness.tick = (options = {}) => tickScheduler(harness.tower, { runtime: runtime.adapter, ...options })
  harness.disposeAll = () => {
    runtime.dispose()
    disposeHarness(harness)
  }
  return harness
}

/** Exec identity for a roster row / arbitrary Host agent id in the temp repo. */
export function execForAgent(harness, agentId) {
  return { agent: { id: String(agentId), session: { header: { cwd: harness.repo } } }, signal: new AbortController().signal }
}

/** Real public-facade harness functions re-exported for the transfer suite. */
export const transferHarness = {
  callFacade,
  facadeRejects,
  waitFor,
  waitForWorkerSettled,
  workerRow,
  git,
}

/** Plan a set of missions through the public facade. */
export async function planMissions(harness, missions) {
  const result = await callFacade(harness.tools, `tower.mission.plan({ missions: ${JSON.stringify(missions)} })`, harness.exec)
  if (result.ok !== true) throw new Error(`mission.plan failed: ${result.output}`)
  return result
}
