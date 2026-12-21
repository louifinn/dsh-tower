// dsh-tower — Host entry.
//
// Tower mode is a session-level stance. It is intentionally operable by both
// sides: the `/tower` command (bare `/tower`, `/tower on [message]`, `/tower
// off [message]`, and `/tower <message>`; trailing text is forwarded to the
// model as the next user message) and, when config.allowAgentControl is true
// (the default), the model through `tower_mode` writes. Every change is recorded
// with its actor and reason; set allowAgentControl:false for human-only mode
// control.
//
// `/tower reload` asks DSH HMR to reconcile this profile and reload the Tower
// plugin from disk when the HMR service is present (dev/linked installs).
//
// W5-A: this file is the Cordis apply/effect glue only. The mode state and
// transitions live in `host/mode-state.js`, the `/tower` command in
// `host/mode-command.js`, and the two session-tool bodies in
// `host/session-tools.js`.
import fs from 'node:fs'
import path from 'node:path'
import { authorizeSessionCall, registerCoreTowerTools, recordToolRegistration } from './host/tool-registry.js'
import { createDefaultDeps } from './adapters/default.js'
import { exists, withCallContext } from './adapters/store.js'
import { installExposureGate } from './host/exposure.js'
import { Config as ConfigSchema, configureRuntime } from './host/config.js'
import {
  agentCwd,
  agentKey,
  configSection,
  createWorkspaceHook,
  deniedToolNames,
  describeWorkspaceLockHolder,
  isDeniedTool,
  isWorkspaceDeniedTool,
  loadModes,
  modeOn,
  modeState,
  openTowerFor,
  planModeState,
  releaseOwnedLocks,
  setDenyTools,
} from './host/mode-state.js'
import { installTowerUiService } from './host/tower-ui-service.js'
import { installDshGoNative } from './host/dsh-go-native.js'
import { registerTowerCommand } from './host/mode-command.js'
import { registerTasksCommand } from './host/tasks-command.js'
import { runTowerControl, runTowerMode } from './host/session-tools.js'
import { isRoleOwnedTool, roleAllowsTool, roleDenialHint } from './host/tool-profiles.js'
import { configureTiming, timedGuard, timedTool } from './host/tool-timing.js'
import { attachDshGoCard } from './domain/dsh-go-cards.js'
import { cancelledError, declareToolDeadline, isCancelled } from './host/tool-deadline.js'
import { TowerToolError } from './domain/errors.js'
import { timingEnvelopeSchema } from './domain/contracts/outputs.js'
import {
  inspectWorkspaceLockSync,
  touchWorkspaceLock,
  workspaceLockCapability,
  workspaceLockStatus,
} from './adapters/workspaceLock.js'
import { resolveCommonDirSync } from './adapters/git.js'
import { assertHostPtcRuntime } from './host/ptc-floor.js'
import { readHostModelSelection } from './host/model-routing.js'
import { RALPH_ROUND_REFUSAL,
  ensureStanceCommands,
  normalizeWorkspace,
  observeRalphStance,
  ralphRoundRejection,
  workspaceContains,
} from './host/ralph-stance.js'

export const name = 'dsh-tower'
export const inject = ['tools', 'systemPrompt']
export const Config = ConfigSchema

// The plugin version is read by the composition entry because `host/` modules
// may not touch `fs` (architecture `fs-surface`); it is passed into the
// `tower_mode` body. The value and its failure behavior are unchanged.
let pluginVersion = null
function readPluginVersion() {
  if (pluginVersion !== null) return pluginVersion
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    pluginVersion = typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    pluginVersion = null
  }
  return pluginVersion
}

export function apply(ctx, rawConfig) {
  // ADR 0026 hard Host floor: DSH 0.3.0-rc.2+ with ctx.ptcRuntime. Fail before
  // registering anything; there is no fallback to the removed tower_* tools.
  assertHostPtcRuntime(ctx)
  // ADR 0027: load-time allowed-route validation reads the live Host
  // subagentModelSelection service when the composition exposes it.
  const config = configureRuntime(rawConfig, { hostPolicy: () => readHostModelSelection(ctx) })
  // #271: one process-local switch for every registration path in this apply —
  // the define() tools, the two guards below and tower_mode's direct register.
  configureTiming(config)
  const allowAgentControl = config.mode.allowAgentControl === true
  const reminder = configSection(config, allowAgentControl)
  const loadedModes = loadModes(config)
  if (loadedModes.status === 'corrupt') {
    console.warn(
      `[dsh-tower] the mode store is corrupt and was not loaded (${loadedModes.file}): ${loadedModes.error}; sessions start with Tower mode off until the file is repaired`,
    )
  }
  if (typeof ctx.provide === 'function') ctx.provide('tower', modeState)
  // #269: the read-only `towerUi` projection lives for this apply effect only;
  // HMR/unload withdraws the service (and with it the Gateway's SRC claims)
  // and cancels in-flight reads. A Host without `ctx.provide`, or a conflicting
  // provision, skips it without affecting the Tower tools below.
  ctx.effect(() => installTowerUiService(ctx))
  // ADR 0023 / #360: read-only DSH Go native surfaces register only when the
  // optional `dshGo` bridge is present; Web hosts and bridge-less hosts keep
  // the ordinary plugin behavior and register no native callbacks.
  ctx.effect(() => installDshGoNative(ctx))
  setDenyTools(config.mode.denyTools)

  // #164 stage 2/4: install the step-time exposure gate before any tower
  // registration, so every `define()` call captures its `when` condition. The
  // gate subtracts only for host sessions: agents composed with a Tower role
  // preset keep their preset allow-list as L0, and every probe failure fails
  // open (exposure only subtracts, so the fallback is yesterday's surface,
  // never a hidden way out). tower_mode is registered below without a
  // condition: after #163 Phase 4 it is the single mode-off entry affordance
  // (read, enter/leave and takeover share one schema; ADR 0009).
  ctx.effect(() =>
    installExposureGate({
      modeOn,
      presetOf: (agent) => {
        const presets = ctx.get('agentPresets')
        return presets && typeof presets.composedPreset === 'function'
          ? (presets.composedPreset(agent?.ctx) ?? null)
          : null
      },
      stateExists: async (agent) => {
        try {
          const tower = await openTowerFor(agent)
          return await exists(tower.paths.state)
        } catch {
          return true
        }
      },
    }),
  )

  const workspace = createWorkspaceHook()

  // #F87: the workspace-busy refusal names the lock file, its size and mtime,
  // so a torn record is diagnosable from the error alone instead of only from
  // the generic "unreadable lock" sentence a closed gate used to print.
  const describeBusy = async (repoRoot, error) => {
    try {
      const commonDir = resolveCommonDirSync(repoRoot)
      const facts = commonDir ? await workspaceLockStatus(commonDir) : null
      if (!facts?.exists) return error
      const note = `; lock ${facts.path} (${facts.bytes ?? 'unknown'} bytes, mtime ${facts.mtime ?? 'unknown'})`
      const rendered = String(error.message).replace(/^\[tower:[a-z-]+\]\s*/, '')
      const message = rendered.includes(' — next:') ? rendered.replace(' — next:', `${note} — next:`) : `${rendered}${note}`
      return new TowerToolError('workspace-busy', message, {
        cause: error,
        retryable: error.retryable,
        nextAction: error.nextAction,
        details: {
          ...(error.details ?? {}),
          workspaceLock: { path: facts.path, bytes: facts.bytes, mtime: facts.mtime, torn: facts.torn, unreadable: facts.unreadable },
        },
      })
    } catch {
      // Diagnostics must never replace the gate's own refusal.
      return error
    }
  }

  // #F87: tower_recover is the documented way out of a torn workspace lock, so
  // it runs before the gate (and only it — every other tool keeps the gate).
  // The tool still applies the actor/owner check before it touches a record.
  const gatedWorkspace = {
    ...workspace,
    async ensure(repoRoot, exec, toolName) {
      if (toolName === 'tower_recover') return undefined
      try {
        return await workspace.ensure(repoRoot, exec, toolName)
      } catch (error) {
        if (error?.code !== 'workspace-busy') throw error
        throw await describeBusy(repoRoot, error)
      }
    },
  }

  // #69: the host entry is the composition root — the adapters are constructed
  // once here and injected into the tool layer and every Tower instance.
  // #121: only the mandatory host surface is registered here. The optional
  // capability rows (batch/import/leases/tests/hmr) are separate loader entries
  // and register their own tools, so a disabled row removes exactly one
  // capability. #F87: the workspace-lock capability rides through deps so
  // tower_recover can report and clear the record without a tools→adapter
  // import (composition-root).
  registerCoreTowerTools(ctx, {
    workspace: gatedWorkspace,
    deps: { ...createDefaultDeps(), workspaceLock: workspaceLockCapability },
  })

  // #118/#121: the session tool is registered directly here instead of through
  // define(), so record it through the same recorder the registry uses. The
  // concept budget measures the surface this build can register, not only the
  // tools one profile exposes (#84). Together with the capability-tool names the
  // registry records before row gating, these are the shipped #163 Phase 4 set.
  recordToolRegistration('tower_mode')

  // On dispose (including an HMR reload) release advisory workspace locks this
  // process still owns; a reloaded plugin restores the entries from modes.json.
  ctx.effect(() => () => releaseOwnedLocks())

  // #161/#238: the deny set is owned, not named — the predicates answer from
  // the component-owner registry (domain/deny-owners.js). Two scopes deny:
  // a Tower-mode session loses every foreign-orchestration tool, and a session
  // blocked only by another session's workspace lock (a teammate spawned before
  // entry, or a second session on the same checkout) loses the orchestration
  // scope only — its session-local goal and todo tools stay usable (#238). An
  // unreadable or ambiguous lock fails closed: the orchestration scope stays
  // denied. Every refusal names the holder and a runnable next step.
  const workspaceTowerHolder = (agent) => {
    try {
      const cwd = agentCwd(agent)
      if (!cwd) return null
      const commonDir = resolveCommonDirSync(cwd)
      if (!commonDir) return null
      const info = inspectWorkspaceLockSync(commonDir)
      // The locked root is named when the holding session's mode entry is not
      // in this process; the entry itself names the holder's worktree.
      return info.held ? { ...info, root: path.dirname(commonDir) } : null
    } catch {
      // #238: a lock we cannot read is not a free repository — keep the
      // orchestration scope denied instead of letting a read error become an
      // allow (fail closed).
      return { held: true, corrupt: true, unreadable: true, holder: null }
    }
  }

  const workspaceRefusal = (toolName, holder) => {
    // #238: state the scope that stays usable, so the blocked session knows its
    // todo list and goal are not part of the refusal.
    const sessionLocal = deniedToolNames().filter((name) => !isWorkspaceDeniedTool(name))
    const scope = sessionLocal.length > 0 ? `; session-local tools (${sessionLocal.join(', ')}) stay available` : ''
    return `tower mode: ${toolName} is disabled because this repository is under Tower mode (${describeWorkspaceLockHolder(holder.holder, { repoRoot: holder.root, unreadable: holder.unreadable === true })})${scope}; run /tower off in that session first, or /tower takeover <reason> here once it is gone`
  }

  // #162: the Ralph-stance sensor is observe-only (workflow meta, round-agent
  // labels, agent disposal); it feeds entry reconciliation, the round refusal
  // and tower_doctor's environment fact.
  ctx.effect(() => observeRalphStance(ctx))
  ctx.effect(() =>
    ctx.tools.guard(timedGuard((execution) => {
      const key = agentKey(execution.agent)
      if (key && modeOn(key)) {
        if (!isDeniedTool(execution.name)) return undefined
        return `tower mode: ${execution.name} is disabled while Tower mode is active; use the Tower tools or run /tower off`
      }
      if (!isWorkspaceDeniedTool(execution.name)) return undefined
      const holder = workspaceTowerHolder(execution.agent)
      return holder ? workspaceRefusal(execution.name, holder) : undefined
    })),
  )

  // #163 Phase 5: a role-owned tool called from the wrong profile is a role
  // error with a concrete next step, never a bare unknown-tool failure.
  ctx.effect(() =>
    ctx.tools.guard(timedGuard((execution) => {
      if (!isRoleOwnedTool(execution.name)) return undefined
      if (roleAllowsTool(execution.agent, execution.name)) return undefined
      return roleDenialHint(execution.name)
    })),
  )

  // Plan mode and Tower mode are mutually exclusive. Clearing at entry covers
  // the normal path; this pre-step listener also clears a plan activated later
  // in the same session, before the next step can run plan-policy tooling.
  // #162: the same listener refuses steps of Ralph round agents while their
  // workspace is under Tower mode (a fresh round agent has a new key, so the
  // per-agent mode entries can never see it), and re-mounts the command
  // shadows after a restart restored an on entry.
  ctx.effect(() =>
    typeof ctx.on === 'function'
      ? ctx.on('agent/pre-step', (payload, next) => {
          const key = agentKey(payload?.agent)
          if (key && modeOn(key)) {
            // Once Tower is active, Tower wins regardless of entry policy: clear
            // any plan state so the two policies cannot coexist.
            const state = planModeState(ctx, payload.agent)
            if (state.available && (state.active || state.pending)) state.service.set(payload.agent, false)
            ensureStanceCommands(payload.agent, key)
          }
          const rejection = ralphRoundRejection(payload?.agent, (workspace) => {
            for (const entry of modeState.values()) {
              if (!entry || entry.on !== true) continue
              // The entry's workspace is the repository root when resolvable;
              // entries persisted before #162 may only have the workspace
              // lock's common git dir, whose parent is the main checkout.
              const owned = normalizeWorkspace(
                entry.workspace ?? (entry.lock ? path.dirname(entry.lock.commonDir) : null),
              )
              if (workspaceContains(owned, workspace)) return true
            }
            return false
          })
          if (rejection) {
            // A rejected PreStepDecision carries no reason, so the cause is
            // logged here — a rejected first step ends the round's turn, so in
            // practice this fires once per round agent.
            console.warn(`[dsh-tower] ${RALPH_ROUND_REFUSAL} (agent ${String(key ?? 'unknown')})`)
            return rejection
          }
          return next()
        })
      : () => {},
  )

  // #139: same leak as the skills provider — the section belongs to the plugin
  // lifetime, so registration goes through `ctx.effect`.
  ctx.effect(() =>
    ctx.systemPrompt.section({
      name: 'tower:mode',
      order: 15000,
      text: (context) => (context && modeOn(agentKey(context.agent)) ? reminder : ''),
    }),
  )

  // Workspace-lock heartbeat; only sessions holding a lock do I/O.
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const entry of modeState.values()) {
        if (!entry?.lock) continue
        touchWorkspaceLock(entry.lock.commonDir, { token: entry.lock.token }).catch(() => {})
      }
    }, Math.max(1000, Number(config.mode.heartbeatMs) || 10000))
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  })

  // #163 Phase 4: stance read, mode change and ownership takeover share one
  // tool. `active` being absent is the read; its presence is a write, so the
  // matrix row, mode.allowAgentControl and the handler gates keep deciding a
  // write while a broken repository stays diagnosable. The session handler
  // authorizes first through the same default-deny kernel
  // (host/authorization.js); the post-authorization body lives in
  // host/session-tools.js.
  ctx.effect(() =>
    ctx.tools.register(timedTool(declareToolDeadline({
      name: 'tower_mode',
      description:
        'Read the calling session\'s Tower mode (omit active), or enter (active true), leave (active false), or take over repository ownership (active "takeover", needs authorization). Writes require mode.allowAgentControl. Details: docs/reference/tools.md.',
      parameters: {
        type: 'object',
        properties: {
          active: {
            type: ['boolean', 'string'],
            enum: [true, false, 'takeover'],
            description: 'Omit to read the current entry; true enters, false leaves, "takeover" transfers ownership after user approval.',
          },
          reason: { type: 'string', description: 'Why this mode change or ownership transfer is warranted (user intent or task state).' },
          authorization: {
            type: 'string',
            description: 'Audit reference for a takeover (ticket, approval id, or decision link). Required with active:"takeover".',
          },
        },
        additionalProperties: false,
      },
      output: attachDshGoCard({
        schema: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['on', 'off', 'unknown'] },
            agentId: {},
            allowAgentControl: { type: 'boolean' },
            lastChange: {},
            pausedGoal: {},
            releasedTeam: {},
            deniedWhileActive: { type: 'array', items: { type: 'string' } },
            persistedAt: { type: 'string' },
            pluginVersion: {},
            hotReload: {},
            workspaceLock: {},
            ralph: {},
            ok: { type: 'boolean' },
            action: { type: 'string', enum: ['enter', 'exit', 'takeover'] },
            changed: { type: 'boolean' },
            changedBy: { type: 'string', enum: ['agent', 'user'] },
            reason: { type: 'string' },
            notice: { type: 'string' },
            authorization: { type: 'string' },
            approved: { type: 'boolean' },
            transferred: { type: 'boolean' },
            alreadyOwner: { type: 'boolean' },
            owner: { type: 'string' },
            previousOwner: {},
            unreadMessages: { type: 'number' },
            goalNote: {},
            teamNote: {},
            ralphReleased: {},
            error: { type: 'string' },
            timing: timingEnvelopeSchema,
          },
          required: ['mode'],
          additionalProperties: true,
        },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      }, 'tower_mode'),
      async execute(args = {}, exec) {
        await authorizeSessionCall('tower_mode', exec, agentCwd(exec.agent))
        if (isCancelled(exec?.signal)) throw cancelledError({ tool: 'tower_mode', phase: 'entry', startedAt: Date.now() })
        return withCallContext({ signal: exec?.signal, tool: 'tower_mode' }, async () => {
          if (args.active === undefined) {
            return runTowerMode(ctx, exec, { config, allowAgentControl, workspace, pluginVersion: readPluginVersion() })
          }
          if (!allowAgentControl) {
            throw new TowerToolError('not-authorized', 'tower_mode writes are disabled: mode.allowAgentControl is false')
          }
          return runTowerControl(ctx, args, exec, { config })
        })
      },
    }))),
  )

  registerTowerCommand(ctx, { config, allowAgentControl })
  // #160: the read-only `/tasks` panel registers only when the host profile
  // has no other `tasks` command; `/tower tasks` always carries the same view.
  registerTasksCommand(ctx)
}
