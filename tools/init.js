// tower_init: repository initialization and roster adoption (#163 Phase 4).
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { INIT_OP, isTowerRole, isUnknownRole } from '../domain/vocabulary.js'
import { InitInput } from '../domain/contracts/tool-inputs/index.js'
import { runAdoptView } from './views/adopt.js'
import { agentCwd, clearIdentityNoticeAfterInit } from '../host/mode-state.js'
import { finalizeInitAuthorization, prepareAuthorizedInit } from '../host/git-init-authorization.js'
import { flushPendingAutomaticWakes } from '../host/auto-event-wake.js'
import { beginForeground, endForeground } from '../app/foreground-gate.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, workspaceHook: any, ensureRepository: any, resolveRepo: any, runtimeConfig: any }} deps
 */
export function registerInitTool(ctx, deps) {
  const { define, actorFor, requireTowerActor, workspaceHook, runtimeConfig } = deps
  define(ctx, {
    name: 'tower_init',
    description:
      'Initialize Tower state under <git-common-dir>/dsh-tower for the session cwd (op: init, default), or reconcile the roster with the durable subagent catalog (op: adopt). Tower-only; initializes only the session cwd; git init needs human approval. Details: docs/reference/tools.md.',
    parameters: InitInput,
    aliases: {
      auto_git_init: ['autoGitInit'],
      snapshot_dirty: ['snapshotDirty'],
      retire_missing: ['retireMissing'],
      // #239 operator action: both spellings are declared on InitInput, and the
      // alias map keeps the camelCase spelling reachable for older clients that
      // only know the docs row.
      retire_unreadable: ['retireUnreadable'],
    },
    board: true,
    output: output(SCHEMAS.initAdopt),
    async execute(args, exec) {
      if (args.op === INIT_OP.adopt) {
        return runAdoptView(ctx, args, exec, { openTower: deps.openTower, actorFor, requireTowerActor })
      }
      const profileInit = runtimeConfig().init ?? {}
      // #274/#275/#277: tower_init has no repository selector. It initializes
      // only the session cwd: the authorization helper canonicalizes that cwd,
      // refuses a broken .git, unborn HEAD, subdirectory, linked worktree or
      // foreign state first, then asks the human through userQuestions before
      // any lock or state write.
      const prepared = await prepareAuthorizedInit(ctx, exec, { args, profileInit, cwd: agentCwd(exec?.agent) })
      const tower = await deps.openTower(prepared.repoRoot)
      // #470: an autoGitInit approval opens its Tower only after authorization
      // (the define() wrapper authorized with no Tower yet). Hold the shared
      // foreground section across the bootstrap commit and its pending-wake
      // flush so the default-on scheduler/cleanup/watchdog writers cannot race
      // this first state transaction or steal its pending automatic event.
      let foregroundHeld = false
      try {
        await beginForeground(tower)
        foregroundHeld = true
      } catch {
        foregroundHeld = false
      }
      try {
        const initConfig = tower.config.init ?? {}
        const snapshotDirty =
          args.snapshot_dirty === true || (args.snapshot_dirty === undefined && initConfig.snapshotDirty === true)
        const agentId = exec?.agent?.id !== undefined ? String(exec.agent.id) : null
        if (!agentId) {
          throw new TowerToolError('not-authorized', 'tower_init requires a caller agent id; refusing to treat an unidentified caller as the tower')
        }
        let state = null
        try {
          state = await tower.load()
        } catch {
          state = null
        }
        if (state?.towerAgentId) {
          const actor = await actorFor(tower, exec)
          requireTowerActor(actor, 'initialize Tower state')
        } else if (state) {
          // Legacy state predating owner binding: an explicit tower_init may
          // claim ownership once. Other tools remain fail-closed until then.
          const actor = await actorFor(tower, exec)
          if (!isTowerRole(actor.role) && !isUnknownRole(actor.role)) {
            requireTowerActor(actor, 'claim Tower ownership')
          }
        }
        const base = args.base ?? workspaceHook?.basePreference?.(exec) ?? undefined
        const result = await tower.init({
          base,
          snapshotDirty,
          reanchor: args.reanchor,
          towerAgentId: agentId,
          ...(prepared.authorization ? { authorization: prepared.authorization } : {}),
          ...(prepared.humanAnswer ? { humanAnswer: prepared.humanAnswer } : {}),
        })
        // Only a successful tower_init folds the pending marker into state and
        // removes it; a failure keeps the repository and marker for the retry.
        await finalizeInitAuthorization(prepared)
        await clearIdentityNoticeAfterInit(exec.agent, prepared.repoRoot)
        // ADR 0025: the bootstrap commit queued its human.answer event while this
        // direct Host entry holds no define() wrapper. Drain the one best-effort
        // wake now that the lock is released; absent/cold agents stays notice-only.
        if (prepared.humanAnswer) {
          await flushPendingAutomaticWakes(ctx, tower)
          // The marker write is a second short transaction when a live owner was
          // actually woken; report the state revision after that attempt.
          if (result && typeof result === 'object' && typeof result.revision === 'number') {
            result.revision = (await tower.load()).revision
          }
        }
        return result
      } finally {
        if (foregroundHeld) {
          try {
            endForeground(tower)
          } catch {
            // leaving foreground mode is advisory; the init result is already final
          }
        }
      }
    },
  })
}
