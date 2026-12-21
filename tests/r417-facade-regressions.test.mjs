// R417 production facade regressions (F323-1..8, N417.1..3).
// These tests mount the REAL production registration (`host/tool-registry.js`,
// never the legacy test bridge) and drive generated tower.* bindings through
// the isolated tower_script runtime wherever the contract is model-facing.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'
import { dispatchFacadeCall } from '../host/facade-runtime.js'
import { actionOutcome } from '../domain/facade/results.js'
import { validateFacadeInput, toLegacyArgs } from '../domain/facade/input.js'
import { createJobRow } from '../domain/jobs.js'
import { validateState } from '../domain/state.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'
import { buildDshGoToolView } from '../domain/dsh-go-cards.js'

const PTC_STUB = Object.freeze({ language: 'typescript', programFormat: 'function-body', resolve() {}, run() {} })

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-r417-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function makeCtx(services = {}) {
  const tools = new Map()
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return services.ptcRuntime === undefined ? PTC_STUB : services.ptcRuntime
      return services[name]
    },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    emit() {},
    logger: { warn() {} },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() { return () => {} },
    },
    systemPrompt: { section() {} },
  }
  return { ctx, tools, disposers }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

async function script(tools, code, exec, extra = {}) {
  return tools.get('tower_script').execute({ code, ...extra }, exec)
}

async function expectReject(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

function install(t, services = {}, options = undefined) {
  __testResetToolSurface()
  __testResetComponentRegistry()
  configureRuntime({})
  const harness = makeCtx(services)
  registerTowerTools(harness.ctx, options)
  t.after(() => {
    for (const dispose of harness.disposers.reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
  })
  return harness
}

function snapshotGitDir(repo) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  if (!fs.existsSync(dir)) return {}
  const out = {}
  const walk = (current, prefix = '') => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = path.join(current, entry.name)
      // lock-holds.jsonl is the bounded advisory timing diagnostic, not state,
      // activity, events, notices or wakes; read-only handlers may still time a
      // state-lock read there. Everything else must stay byte-identical.
      if (entry.name === 'lock-holds.jsonl') continue
      if (entry.isDirectory()) walk(full, rel)
      else out[rel] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

test('F323-1 real facade: a child tower_script result carries the bounded ADR 0015 inbox note; tower and inbox.* scripts do not', async (t) => {
  const { ctx, tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-inbox-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-inbox', cwd: repo, session: { header: { cwd: repo } } }
  try {
    assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
    assert.equal((await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Inbox', scope: ['README.md'], tasks: ['read mail'] }] })`, execFor(owner))).ok, true)
    const tower = await Tower.open(repo)
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-inbox', role: 'worker', agentId: 'agent-worker-inbox', parentSessionId: owner.id, cwd: null, branch: null })
    const sent = await script(tools, `return await tower.agent.send({ to: 'worker-inbox', subject: 'Review the bounded cache decision', body: 'SECRET_BODY_NOT_FOR_NOTE' })`, execFor(owner))
    assert.equal(sent.ok, true)
    const worker = { id: 'agent-worker-inbox', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }
    const childResult = await script(tools, `return 'child executed'`, execFor(worker))
    assert.equal(childResult.ok, true)
    assert.deepEqual(childResult.inbox, {
      unread: 1,
      latest: [{ from: 'tower', subject: 'Review the bounded cache decision', at: childResult.inbox.latest[0].at, broadcast: false }],
    })
    assert.equal(typeof childResult.inbox.latest[0].at, 'number')
    assert.equal(JSON.stringify(childResult.inbox).includes('SECRET_BODY'), false, 'the note never carries the message body')
    assert.ok(buildDshGoToolView('tower_script', {}, childResult), 'the native script card still renders a result carrying inbox metadata')
    // Reading mail through the facade advertises messages itself; no duplicate note field.
    const ownMail = await script(tools, `return await tower.inbox.list({})`, execFor(worker))
    assert.equal(ownMail.ok, true)
    assert.equal(Object.hasOwn(ownMail, 'inbox'), false)
    assert.match(ownMail.output, /Review the bounded cache decision/)
    // The note is read-only: unread mail is still unread afterwards.
    const state = await tower.load({ persist: false })
    assert.equal(state.messages.filter((message) => message.to === 'worker-inbox' && message.ackAt === undefined).length, 1)
    // Tower callers never receive a child note.
    const towerResult = await script(tools, `return 'tower executed'`, execFor(owner))
    assert.equal(towerResult.ok, true)
    assert.equal(Object.hasOwn(towerResult, 'inbox'), false)
  } finally {
    await ctx
  }
})

test('F323-2 real facade: dry-run/externalTip/read-only and recover skipReconcile never reconcile stale jobs or write; a genuine mutation does', async (t) => {
  const { tools } = install(t, {}, { jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const { root, repo } = seedRepo('dsh-tower-r417-readonly-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-readonly', cwd: repo, session: { header: { cwd: repo } } }
  const tower = await Tower.open(repo)
  // Seed through Tower's direct internal services so this plugin instance has
  // not reconciled yet: the first authorized facade mutation must be the one
  // that settles the stale rows seeded below.
  await tower.init({ towerAgentId: owner.id })
  await tower.plan({ missions: [{ title: 'Existing', scope: ['README.md'], tasks: ['x'] }] })
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  const digest = (ch) => ch.repeat(64)
  state.jobs = [
    createJobRow({ seq: 1, kind: 'merge', missionId: 'M1', agentId: 'agent-a', agentName: 'tower', inputDigest: digest('a'), host: { pid: process.pid, boot: 'old-plugin-boot' }, now: 10 }),
    createJobRow({ seq: 2, kind: 'verify', missionId: 'M2', agentId: 'agent-b', agentName: 'worker-a', inputDigest: digest('b'), host: { pid: 987654321, boot: 'boot-live' }, now: 20 }),
    createJobRow({ seq: 3, kind: 'verify', missionId: 'M1', agentId: 'agent-c', agentName: 'worker-c', inputDigest: digest('c'), host: { pid: process.pid, boot: 'boot-live' }, now: 30 }),
  ]
  state.jobSeq = 3
  state.messages = []
  state.messageSeq = 0
  state.events = []
  state.eventSeq = 0
  validateState(state)
  fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
  const before = snapshotGitDir(repo)
  // Preview/create plans: dryRun is a read-only mode.
  const preview = await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Preview only', scope: ['src/**'], tasks: ['nope'] }], dryRun: true })`, execFor(owner))
  assert.equal(preview.ok, true)
  const teardownPreview = await script(tools, `return await tower.repo.teardown({ dryRun: true })`, execFor(owner))
  assert.equal(teardownPreview.ok, true)
  // externalTip inspection may refuse a branchless planned mission; either way it is not a reconciling mutation.
  try {
    const rebase = await script(tools, `return await tower.mission.rebase({ missionId: 'M1', externalTip: true })`, execFor(owner))
    assert.equal(rebase.ok, true)
  } catch (error) {
    assert.notEqual(error.code, 'tool-internal')
  }
  // tower_recover clear-stale-lock is a self-repair mutation with skipReconcile.
  const clear = await script(tools, `return await tower.lock.clearStale({ confirm: 'CLEAR_STALE_LOCK' })`, execFor(owner))
  assert.equal(clear.ok, true)
  const afterPreviews = snapshotGitDir(repo)
  assert.deepEqual(afterPreviews, before, 'dryRun, externalTip, lock status/clear self-repair leave every dsh-tower file byte-identical')
  const jobsStillRunning = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).jobs
  for (const id of ['job-1', 'job-2', 'job-3']) assert.equal(jobsStillRunning.find((job) => job.id === id).status, 'running', `${id} was not reconciled by a read-only mode`)
  assert.equal(JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).messages.length, 0, 'no job notices were appended')
  // A genuine authorized mutation is still the first reconciler.
  const mutated = await script(tools, `const r = await tower.mission.update({ missionId: 'M1', note: 'genuine mutation' }); return r.ok`, execFor(owner))
  assert.equal(mutated.ok, true)
  assert.match(mutated.output, /true/)
  const after = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  const byId = Object.fromEntries(after.jobs.map((job) => [job.id, job]))
  assert.equal(byId['job-1'].status, 'unknown', 'old boot is reconciled by a real mutation')
  assert.equal(byId['job-2'].status, 'unknown', 'dead pid is reconciled by a real mutation')
  assert.equal(byId['job-3'].status, 'running', 'trusted live boot stays running')
  assert.equal(after.messages.filter((message) => message.from === 'tower-jobs').length, 2, 'one job notice per untrusted running row')
})

test('F323-3/F323-4: VM timeout cancels the in-flight handler signal, waits for settlement, and spends one total wall-clock budget', async (t) => {
  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-timeout-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-timeout', cwd: repo, session: { header: { cwd: repo } } }
  assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
  assert.equal((await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Slow', scope: ['README.md'], tasks: ['x'] }] })`, execFor(owner))).ok, true)
  const original = runtimeState.facadeHandlers.get('tower_mission')
  let observedAbort = false
  let committedAt = 0
  let completedAt = 0
  let sawSignal = null
  try {
    runtimeState.facadeHandlers.set('tower_mission', {
      ...original,
      async execute(_args, exec) {
        sawSignal = exec.signal
        return await new Promise((resolve) => {
          exec.signal.addEventListener('abort', () => {
            observedAbort = true
            // Deliberately slow/late commit: the provider must not report the
            // interruption until this in-flight handler has actually settled.
            setTimeout(() => {
              committedAt = Date.now()
              resolve({ ok: true, summary: 'late commit happened before timeout report' })
            }, 70)
          }, { once: true })
        })
      },
    })
    const result = await script(tools, `return await tower.mission.update({ missionId: 'M1', note: 'slow mutation' })`, execFor(owner), { timeoutMs: 45 })
    completedAt = Date.now()
    assert.equal(result.ok, false)
    assert.equal(result.error.kind, 'timeout')
    assert.equal(observedAbort, true, 'the VM controller abort reached the in-flight handler through exec.signal')
    assert.ok(sawSignal && typeof sawSignal.addEventListener === 'function', 'handler receives a real composite signal')
    assert.ok(committedAt > 0, 'handler completed its late work')
    assert.ok(completedAt >= committedAt, 'the provider reported timeout only after the handler settled; nothing can commit after the report')
    assert.ok(completedAt - committedAt < 100, 'report follows handler settlement promptly')

    // Normal Host turn cancellation still reaches the handler too.
    let externalObserved = false
    runtimeState.facadeHandlers.set('tower_mission', {
      ...original,
      async execute(_args, exec) {
        return await new Promise((resolve) => {
          exec.signal.addEventListener('abort', () => { externalObserved = true; resolve({ ok: true, summary: 'cancelled cleanly' }) }, { once: true })
        })
      },
    })
    const controller = new AbortController()
    const exec = { agent: owner, signal: controller.signal }
    const pendingUpdate = script(tools, `return await tower.mission.update({ missionId: 'M1', note: 'slow' })`, exec)
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort(new Error('turn cancelled'))
    const cancelled = await pendingUpdate
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.error.kind, 'abort')
    assert.equal(externalObserved, true, 'the normal Host turn signal still cancels in-flight handlers')
  } finally {
    runtimeState.facadeHandlers.set('tower_mission', original)
  }
})

test('R418 F323-3: a synchronous VM timeout aborts and drains queued unawaited tower.* calls before reporting; no mutation lands', async (t) => {
  // Production facade path: the unawaited call is queued in a microtask, then
  // the script busy-loops past timeoutMs so vm.Script.runInContext itself throws.
  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r418-sync-timeout-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-sync-timeout', cwd: repo, session: { header: { cwd: repo } } }
  assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
  assert.equal((await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Queued', scope: ['README.md'], tasks: ['x'] }] })`, execFor(owner))).ok, true)
  const tower = await Tower.open(repo)
  const stateBefore = fs.readFileSync(tower.paths.state, 'utf8')
  const activityBefore = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').filter(Boolean).length
  const result = await script(
    tools,
    `tower.mission.update({ missionId: 'M1', note: 'R418-MUST-NOT-LAND' }); const end = Date.now() + 220; while (Date.now() < end) {}`,
    execFor(owner),
    { timeoutMs: 45 },
  )
  assert.equal(result.ok, false)
  assert.equal(result.error.kind, 'timeout')
  assert.equal(JSON.stringify(result).includes('R418-MUST-NOT-LAND'), false)
  assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore, 'the queued unawaited mutation did not write state before timeout was reported')
  assert.equal(JSON.parse(stateBefore).missions[0].notes.length, 0)
  // The pending dispatch still ran during the provider's drain, but with the
  // VM controller already aborted: the facade entry guard refused it and
  // recorded a cancellation row (activity only), never entering the mutation.
  const activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').filter(Boolean).slice(activityBefore).map((line) => JSON.parse(line))
  assert.equal(activity.length, 1, JSON.stringify(activity))
  assert.equal(activity[0].type, 'cancelled')
  assert.equal(activity[0].tool, 'mission.update')
  assert.equal(activity[0].phase, 'entry')
  // Nothing may land after the caller already has the timeout result.
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore, 'no delayed post-report mutation committed')

  // Provider-level drain: a custom dispatch ignores the abort and finishes a
  // late write; runVmProgram still waits for settlement before returning timeout.
  const { runVmProgram } = await import('../adapters/ptc-vm.js')
  let sawAborted = false
  let committedAt = 0
  const providerResult = await runVmProgram({
    code: `tower.mission.update({ missionId: 'M1', note: 'queued-unawaited' }); const end = Date.now() + 160; while (Date.now() < end) {}`,
    timeoutMs: 45,
    allowedMethods: ['mission.update'],
    knownMethods: ['mission.update'],
    namespaces: ['mission'],
    dispatch: async (_method, _args, signal) => {
      sawAborted = signal.aborted === true
      await new Promise((resolve) => setTimeout(resolve, 70))
      committedAt = Date.now()
      return { ok: true }
    },
  })
  const reportedAt = Date.now()
  assert.equal(providerResult.error?.kind, 'timeout')
  assert.equal(sawAborted, true, 'the queued dispatch received the already-aborted VM controller signal')
  assert.ok(committedAt > 0, 'the simulated in-flight handler completed during drain')
  assert.ok(reportedAt >= committedAt, 'timeout was reported only after the late handler settled; it cannot commit after the report')
  assert.ok(reportedAt - committedAt < 80, 'the provider returned promptly once the drained handler settled')
})

test('F323-4: synchronous burn plus async tail shares one timeout budget', async () => {
  const { runVmProgram } = await import('../adapters/ptc-vm.js')
  const timeoutMs = 260
  const started = Date.now()
  const result = await runVmProgram({ code: `const until = Date.now() + 170; while (Date.now() < until) {} await new Promise(() => {}); return 'never'`, timeoutMs, allowedMethods: [], knownMethods: [], namespaces: [], dispatch: async () => null })
  const elapsed = Date.now() - started
  assert.equal(result.error?.kind, 'timeout')
  assert.ok(elapsed >= timeoutMs - 25, `did not fire early (${elapsed}ms)`)
  assert.ok(elapsed < timeoutMs + 95, `sync burn + async suffix respected one ${timeoutMs}ms budget (observed ${elapsed}ms; an uncapped second timer would take ~430ms)`)
})

test('F323-5: already-aborted turns are refused at tower_script and facade entry with one phase entry receipt; rule.set handler observes mid-flight abort', async (t) => {
  const settings = { mutations: [], async describe() { return [{ ns: 'tower-host', revision: 7 }] }, async mutate(...args) { this.mutations.push(args) } }
  const { ctx, tools } = install(t, { settings })
  const { root, repo } = seedRepo('dsh-tower-r417-cancel-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-cancel', cwd: repo, session: { header: { cwd: repo } } }
  assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
  const tower = await Tower.open(repo)
  const stateBefore = fs.readFileSync(tower.paths.state, 'utf8')
  const controller = new AbortController()
  controller.abort(new Error('turn already ended'))
  await expectReject(script(tools, `return 'must not run'`, { agent: owner, signal: controller.signal }), 'cancelled', /phase entry/)
  const stateAfter = fs.readFileSync(tower.paths.state, 'utf8')
  assert.equal(stateAfter, stateBefore, 'entry-cancelled tower_script writes no state')
  let activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  let last = activity.at(-1)
  assert.equal(last.type, 'cancelled')
  assert.equal(last.tool, 'tower_script')
  assert.equal(last.phase, 'entry')
  // Shared facade guard also refuses a direct method with its own tool name.
  await expectReject(dispatchFacadeCall(ctx, { exec: { agent: owner, signal: controller.signal }, method: 'lock.clearStale', args: [{ confirm: 'CLEAR_STALE_LOCK' }] }), 'cancelled', /phase entry/)
  activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  last = activity.at(-1)
  assert.equal(last.type, 'cancelled')
  assert.equal(last.tool, 'lock.clearStale')
  assert.equal(last.phase, 'entry')
  assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore, 'no lock/state change was written by the cancelled facade call')

  // Mid-flight abort of rule.set(requireApproval:false): settings.describe is
  // in flight when the turn aborts; the handler must not start settings.mutate.
  configureRuntime({ spawn: { agentCanEditRule: true, rule: { requireApproval: false } } })
  let startedDescribe
  const describeStarted = new Promise((resolve) => { startedDescribe = resolve })
  let releaseDescribe
  const gate = new Promise((resolve) => { releaseDescribe = resolve })
  settings.describe = async () => { startedDescribe(); await gate; return [{ ns: 'tower-host', revision: 7 }] }
  const ruleController = new AbortController()
  const rulePending = dispatchFacadeCall(ctx, { exec: { agent: owner, signal: ruleController.signal }, method: 'rule.set', args: [{ text: 'must not persist' }] })
  await describeStarted
  ruleController.abort(new Error('turn aborted while settings were read'))
  releaseDescribe()
  await expectReject(rulePending, 'cancelled')
  assert.equal(settings.mutations.length, 0, 'aborted rule.set never started Host settings.mutate')
  activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(activity.at(-1).type, 'cancelled')
  assert.equal(activity.at(-1).tool, 'rule.set')
  assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore, 'rule.set cancellation changed no Tower state')

  // Handler checks for lock clears are independently load-bearing even when
  // invoked through the collected internal definition with an aborted signal.
  const recover = runtimeState.facadeHandlers.get('tower_recover')
  assert.ok(recover && typeof recover.execute === 'function')
  const abort = new AbortController()
  abort.abort(new Error('cancelled before lock repair'))
  const rawExec = { agent: owner, signal: abort.signal }
  for (const [args, tool] of [
    [{ action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK', [RESOLVED_REPO_ROOT]: repo }, 'lock.clearStale'],
    [{ action: 'clear-workspace-lock', confirm: 'CLEAR_WORKSPACE_LOCK', [RESOLVED_REPO_ROOT]: repo }, 'lock.clearWorkspace'],
  ]) {
    await assert.rejects(() => recover.execute(args, rawExec), (error) => error.code === 'cancelled' && error.details?.tool === tool)
  }
  assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore)
})

test('F323-6: declined or cancelled mission.accept is an approval-declined refusal, never ok:true', async (t) => {
  for (const cancelled of [false, true]) {
    const raw = { revision: 3, accepted: false, mission: { id: 'M1', status: 'completed' }, ...(cancelled ? { cancelled: true } : {}) }
    const outcome = actionOutcome('mission.accept', raw)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.fields.code, 'approval-declined')
    assert.equal(outcome.fields.accepted, false)
    assert.equal(outcome.fields.cancelled === true, cancelled)
    assert.match(outcome.output, /not approved/)
    assert.match(outcome.output, cancelled ? /cancelled/i : /declined/i)
  }
  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-accept-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-accept', cwd: repo, session: { header: { cwd: repo } } }
  assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
  assert.equal((await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Artifact', scope: ['README.md'], tasks: ['x'] }] })`, execFor(owner))).ok, true)
  const original = runtimeState.facadeHandlers.get('tower_mission')
  try {
    for (const cancelled of [false, true]) {
      runtimeState.facadeHandlers.set('tower_mission', {
        ...original,
        async execute() { return { revision: 1, accepted: false, ...(cancelled ? { cancelled: true } : {}), mission: { id: 'M1' } } },
      })
      const result = await script(tools, `const r = await tower.mission.accept({ missionId: 'M1' }); return { ok: r.ok, code: r.fields && r.fields.code, accepted: r.fields && r.fields.accepted, cancelled: r.fields && r.fields.cancelled === true, output: r.output }`, execFor(owner))
      assert.equal(result.ok, true, 'script itself ran')
      assert.match(result.output, /ok: false/)
      assert.match(result.output, /code: 'approval-declined'/)
      assert.match(result.output, /accepted: false/)
      assert.match(result.output, new RegExp(`cancelled: ${cancelled}`))
      assert.match(result.output, cancelled ? /cancelled or did not answer/i : /human declined acceptance/i)
    }
  } finally {
    runtimeState.facadeHandlers.set('tower_mission', original)
  }
})

test('F323-7: production mission.diff enforces the F104 participant boundary for worker/reviewer/survey; participant and tower remain allowed', async (t) => {
  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-diff-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-diff', cwd: repo, session: { header: { cwd: repo } } }
  assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
  assert.equal((await script(tools, `return await tower.mission.plan({ missions: [{ title: 'One', scope: ['README.md'], tasks: ['x'] }, { title: 'Two', scope: ['README.md'], tasks: ['y'] }] })`, execFor(owner))).ok, true)
  const tower = await Tower.open(repo)
  const head = git(repo, ['rev-parse', 'HEAD'])
  await tower.recordSpawn({ missionId: 'M1', name: 'worker-one', role: 'worker', agentId: 'agent-worker-one', parentSessionId: owner.id, cwd: null, branch: null })
  await tower.recordSpawn({ missionId: 'M1', name: 'reviewer-one', role: 'reviewer', agentId: 'agent-reviewer-one', parentSessionId: owner.id, cwd: null, branch: null, reviewCommit: head })
  await tower.recordSpawn({ missionId: 'M1', name: 'survey-one', role: 'survey', agentId: 'agent-survey-one', parentSessionId: owner.id, cwd: null, branch: null })
  const original = runtimeState.facadeHandlers.get('tower_inspect')
  assert.ok(original)
  runtimeState.facadeHandlers.set('tower_inspect', {
    ...original,
    async execute(args) { return { view: 'diff', missionId: args.missionId, patch: 'fake participant-authorized patch' } },
  })
  try {
    const workerOne = { id: 'agent-worker-one', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }
    const reviewerOne = { id: 'agent-reviewer-one', session: { header: { cwd: repo, agentPreset: 'tower-reviewer' } } }
    const surveyOne = { id: 'agent-survey-one', session: { header: { cwd: repo, agentPreset: 'tower-survey' } } }
    for (const who of [workerOne, reviewerOne, surveyOne]) {
      await expectReject(script(tools, `return await tower.mission.diff({ missionId: 'M2' })`, execFor(who)), 'not-authorized', /does not participate in mission M2/)
      const own = await script(tools, `return await tower.mission.diff({ missionId: 'M1' })`, execFor(who))
      assert.equal(own.ok, true)
      assert.match(own.output, /missionId: 'M1'/)
      assert.match(own.output, /fake participant-authorized patch/)
    }
    for (const id of ['M1', 'M2']) {
      const asTower = await script(tools, `return await tower.mission.diff({ missionId: ${JSON.stringify(id)} })`, execFor(owner))
      assert.equal(asTower.ok, true)
      assert.match(asTower.output, new RegExp(`missionId: '${id}'`))
    }
  } finally {
    runtimeState.facadeHandlers.set('tower_inspect', original)
  }
})

test('F323-8/N417.3: updateMany nested items are strict camelCase only, text is required, detailFields/task lists are bounded; no-argument empty-input methods remain usable', async (t) => {
  assert.throws(() => validateFacadeInput('mission.updateMany', { missions: [{ id: 'M1', task_done: 'a' }] }), (e) => e.code === 'invalid-argument' && /legacy "id" alias/.test(e.message))
  assert.throws(() => validateFacadeInput('mission.updateMany', { missions: [{ missionId: 'M1', task_done: 'a' }] }), (e) => e.code === 'invalid-argument' && /snake_case inputs/.test(e.message))
  for (const key of ['clear_blockers', 'task_done', 'task_drop', 'task_drop_reason', 'task_add', 'task_start', 'task_stop', 'pause_cause']) {
    assert.throws(() => validateFacadeInput('mission.updateMany', { missions: [{ missionId: 'M1', [key]: 'a' }] }), (e) => e.code === 'invalid-argument')
  }
  for (const bad of [
    { missions: [{ missionId: 'M1', task_done: 'a' }] },
    { missions: [{ missionId: 'M1', unknownField: true }] },
    { missions: [{ missionId: 'M1', full: true }] },
    { missions: [{ missionId: 'M1', widen: { mode: 'defer-conflicts' } }] },
    { missions: [{ missionId: 'M1', checkpoint: { note: 'x' } }] },
    { missions: [{ note: 'missing id' }] },
    { missions: [{ missionId: '  ', note: 'blank id' }] },
    { missions: [{ missionId: 'M1', taskAdd: [''] }] },
    { missions: [] },
  ]) assert.throws(() => validateFacadeInput('mission.updateMany', bad), (e) => e.code === 'invalid-argument', JSON.stringify(bad))
  const valid = validateFacadeInput('mission.updateMany', { missions: [{ missionId: 'M1', note: 'ok', taskDone: 'a', clearBlockers: true, taskAdd: ['b'], taskStart: 'b' }, { missionId: 'M2', taskStop: 'c' }] })
  assert.deepEqual(toLegacyArgs('mission.updateMany', valid).missions, [
    { note: 'ok', task_done: 'a', clear_blockers: true, task_add: ['b'], task_start: 'b', id: 'M1' },
    { task_stop: 'c', id: 'M2' },
  ])
  assert.throws(() => validateFacadeInput('rule.set', {}), (e) => e.code === 'invalid-argument' && /requires text/.test(e.message))
  assert.deepEqual(validateFacadeInput('rule.set', { text: '' }), { text: '' })
  assert.throws(() => validateFacadeInput('mission.get', { missionId: 'M1', detailFields: [] }), (e) => e.code === 'invalid-argument' && /at least 1/.test(e.message))
  assert.throws(() => validateFacadeInput('mission.update', { missionId: 'M1', taskAdd: [] }), (e) => e.code === 'invalid-argument' && /at least 1/.test(e.message))
  assert.throws(() => validateFacadeInput('mission.update', { missionId: 'M1', taskAdd: Array.from({ length: 21 }, (_, i) => `t${i}`) }), (e) => e.code === 'invalid-argument' && /at most 20/.test(e.message))

  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-input-')
  t.after(() => removeTemp(root))
  const owner = { id: 'owner-input', cwd: repo, session: { header: { cwd: repo } } }
  assert.equal((await script(tools, 'return await tower.repo.init({})', execFor(owner))).ok, true)
  assert.equal((await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Strict', scope: ['README.md'], tasks: ['a', 'b'] }] })`, execFor(owner))).ok, true)
  const ok = await script(tools, `const r = await tower.mission.updateMany({ missions: [{ missionId: 'M1', taskDone: 'a', note: 'camel batch' }] }); return { ok: r.ok, output: r.output }`, execFor(owner))
  assert.equal(ok.ok, true)
  assert.match(ok.output, /ok: true/)
  const after = await (await Tower.open(repo)).load({ persist: false })
  assert.equal(after.missions[0].tasks[0].status, 'done')
  assert.ok(JSON.stringify(after.missions[0]).includes('camel batch'), 'the camelCase note landed on the mission')
  await expectReject(script(tools, `return await tower.mission.updateMany({ missions: [{ id: 'M1', task_done: 'b' }] })`, execFor(owner)), 'invalid-argument', /legacy "id" alias/)
  await expectReject(script(tools, `return await tower.mission.updateMany({ missions: [{ missionId: 'M1', task_done: 'b' }] })`, execFor(owner)), 'invalid-argument', /snake_case inputs/)
  await expectReject(script(tools, `return await tower.rule.set({})`, execFor(owner)), 'invalid-argument', /requires text/)
  // Zero-argument calls are intentionally valid for methods whose schema has no required keys (README examples use tower.repo.doctor()).
  const zeroArg = await script(tools, `const mail = await tower.inbox.list(); return { mail: mail && typeof mail === 'object' }`, execFor(owner))
  assert.equal(zeroArg.ok, true)
  assert.match(zeroArg.output, /mail: true/)
})
