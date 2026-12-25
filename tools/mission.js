// tower_mission: mission lifecycle updates.
import { recordCheckRun } from '../app/recording.js'
import { assertCheckpointSingleForm } from '../app/checkpoints.js'
import { TowerToolError } from '../domain/errors.js'
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { MissionInput } from '../domain/contracts/tool-inputs/index.js'
import { changedTokens, fullMission, missionBatchSummary, missionUpdateSummary } from '../domain/summary.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * #268: `task_start`/`task_stop` touch the task list, but the shared change
 * vocabulary in domain/summary.js predates them. Extend its token here, in the
 * same order the summary renders, rather than editing that shared module.
 * @param {any} args
 * @returns {string[]}
 */
const MISSION_CHANGE_ORDER = ['status', 'landing', 'note', 'tasks', 'scope', 'blockers', 'deferred', 'pause', 'authorization', 'accept', 'folded_notes', 'request', 'checkpoint']
function missionChanged(args) {
  const tokens = changedTokens(args)
  if (args.task_start === undefined && args.task_stop === undefined) return tokens
  if (tokens.includes('tasks')) return tokens
  const index = tokens.findIndex((token) => MISSION_CHANGE_ORDER.indexOf(token) > MISSION_CHANGE_ORDER.indexOf('tasks'))
  if (index === -1) return [...tokens, 'tasks']
  return [...tokens.slice(0, index), 'tasks', ...tokens.slice(index)]
}
/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireKnownActor: any, requestHumanAcceptance?: any }} deps
 */
export function registerMissionTool(ctx, deps) {
  const { define, actorFor, requireKnownActor } = deps
  define(ctx, {
    name: 'tower_mission',
    description:
      'Update missions (id or missions/ids shorthand): status, note, blocker, tasks, scope edit/widen, defer, accept; worker request/resolveWiden; tower-only single form checkpoint records a bounded tip checkpoint. Bulk atomic default true; merges only by tower_merge.',
    parameters: MissionInput,
    aliases: {"id":["missionId"],"task_done":["taskDone"],"task_drop":["taskDrop"],"task_drop_reason":["taskDropReason"],"task_add":["taskAdd"],"clear_blockers":["clearBlockers"]},
    board: true, readOnly: (args) => args?.resolveWiden?.dryRun === true, // R451/F340-1: pure preview never arms.
    output: output(SCHEMAS.mission),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      requireKnownActor(actor, 'tower_mission')
      // #290: the default reply is the compact summary; `full:true` opts into
      // the mission objects this tool returned before the split.
      const full = args.full === true
      const changed = missionChanged(args)
      // #251: request and resolveWiden are single-purpose single-mission actions;
      // refuse any companion mutation before accept can prompt or any write.
      const widenAction = args.request !== undefined || args.resolveWiden !== undefined
      if (widenAction) {
        if (args.request !== undefined && args.resolveWiden !== undefined) {
          throw new TowerToolError('invalid-argument', 'tower_mission accepts request or resolveWiden, not both')
        }
        const allowed = new Set(['id', 'missionId', 'actor', 'request', 'resolveWiden', 'full'])
        const companions = Object.keys(args).filter((key) => !allowed.has(key) && args[key] !== undefined)
        if (companions.length > 0) {
          throw new TowerToolError(
            'invalid-argument',
            'tower_mission ' + (args.request !== undefined ? 'request' : 'resolveWiden') +
              ' is only available on the single-mission form and cannot be combined with other updates (' + companions.join(', ') + ')',
          )
        }
      }
      // #159 D3: acceptance is the one update that must pass through the human
      // approval channel before it may touch state. The ask resolves the tip,
      // shows the deliverables, and only a human selection of the accept
      // option continues; a profile without the channel is refused rather than
      // auto-accepted.
      let accept = undefined
      // #264 Phase 1: checkpoint is a tower-only single-mission action, like fold_notes.
      assertCheckpointSingleForm(args)
      if (args.fold_notes !== undefined && (args.missions !== undefined || args.ids !== undefined)) {
        throw new TowerToolError('invalid-argument', 'tower_mission fold_notes is only available on the single-mission form')
      }
      // #221: the same honest refusal for a bulk item that carries the field.
      // The batch normalizer would otherwise report `unknown field "fold_notes"`,
      // which reads like a typo when the real reason is the single form.
      if (Array.isArray(args.missions) && args.missions.some((item) => item && item.fold_notes !== undefined)) {
        throw new TowerToolError('invalid-argument', 'tower_mission fold_notes is only available on the single-mission form')
      }
      if (args.accept === true && (args.missions !== undefined || args.ids !== undefined)) {
        throw new TowerToolError('invalid-argument', 'tower_mission accept is only available on the single-mission form')
      }
      if (args.accept === true) {
        // aliases normalize missionId to id before execute, so only id is read.
        const missionId = typeof args.id === 'string' ? args.id.trim() : ''
        if (missionId.length === 0) {
          throw new TowerToolError('invalid-argument', 'tower_mission requires id')
        }
        if (typeof deps.requestHumanAcceptance !== 'function') {
          throw new TowerToolError(
            'approval-unavailable',
            'artifact acceptance needs the DSH userQuestions service, which this profile does not expose; an acceptance is never auto-recorded',
          )
        }
        const decision = await deps.requestHumanAcceptance(ctx, exec, {
          tower,
          missionId,
          note: args.accept_note,
        })
        if (!decision.approved) {
          // A declined answer records no acceptance (the human-answer event is
          // recorded separately); a cancelled question records nothing. Return
          // the unchanged mission so the caller sees acceptance is still open.
          const state = await tower.load()
          const mission = state.missions.find((entry) => entry.id === missionId)
          if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${missionId}"`)
          const declined = {
            revision: state.revision,
            mission: fullMission(mission),
            accepted: false,
            ...(decision.cancelled ? { cancelled: true } : {}),
          }
          return full ? declined : missionUpdateSummary(declined, changed)
        }
        accept = { tip: decision.tip, note: args.accept_note }
      }
      // #310: a run performed outside Tower (a hand gate, a CI job) binds the
      // check's evidence to a commit. State lives on the mission (checkRuns), so
      // this path writes through the recording use case instead of tower.mission.
      if (args.record_check !== undefined) {
        if (args.missions !== undefined || args.ids !== undefined) {
          throw new TowerToolError('invalid-argument', 'tower_mission record_check is only available on the single-mission form; it records one outside run for one declared check')
        }
        const missionId = typeof args.id === 'string' ? args.id.trim() : ''
        if (missionId.length === 0) {
          throw new TowerToolError('invalid-argument', 'tower_mission record_check requires id: pass the mission whose completion report declared the check')
        }
        if (changed.length > 0) {
          throw new TowerToolError('invalid-argument', `tower_mission record_check cannot be combined with other updates (${changed.join(', ')}); record the outside run in its own call`)
        }
        const recorded = await recordCheckRun(tower, { missionId, record: args.record_check })
        const detail = recorded.resolution
        const payload = {
          revision: recorded.revision,
          mission: fullMission(recorded.mission),
          changed: ['record_check'],
          record_check: {
            name: recorded.checkRun.name,
            ok: recorded.checkRun.ok,
            commit: recorded.checkRun.commit,
            resolution: detail ? detail.resolution : null,
            state: detail ? detail.state : null,
          },
        }
        if (full) return payload
        const summaryOut = missionUpdateSummary(payload, ['record_check'])
        summaryOut.record_check = payload.record_check
        return summaryOut
      }
      const result = await tower.mission({
        actor,
        id: args.id,
        status: args.status,
        note: args.note,
        blocker: args.blocker,
        clear_blockers: args.clear_blockers,
        task_done: args.task_done,
        task_drop: args.task_drop,
        task_drop_reason: args.task_drop_reason,
        task_add: args.task_add,
        task_start: args.task_start,
        task_stop: args.task_stop,
        scope: args.scope,
        allowMissingScope: args.allowMissingScope,
        deferred: args.deferred,
        widen: args.widen,
        pause_cause: args.pause_cause,
        authorization: args.authorization,
        landing: args.landing,
        fold_notes: args.fold_notes,
        checkpoint: args.checkpoint,
        missions: args.missions,
        ids: args.ids,
        atomic: args.atomic,
        request: args.request,
        resolveWiden: args.resolveWiden,
        ...(accept !== undefined ? { accept } : {}),
      })
      if (full) return result
      if (widenAction) {
        return missionUpdateSummary(result, Array.isArray(result.changed) ? result.changed : changed)
      }
      // #290: a bulk item names its own fields; the ids shorthand applies the
      // top-level lifecycle fields to every id.
      if (args.missions !== undefined || args.ids !== undefined) {
        /** @type {Map<string, string[]>} */
        const byId = new Map()
        if (Array.isArray(args.missions)) {
          for (const item of args.missions) byId.set(item.id, missionChanged({ ...args, ...item }))
        }
        const shared = missionChanged(args)
        return missionBatchSummary(result, (id) => byId.get(id) ?? shared)
      }
      return missionUpdateSummary(result, changed)
    },
  })
}
