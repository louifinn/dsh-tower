// tower-worker preset policy: narrow the visible tool surface and state the protocol.
// #164: the allow-list lives in domain/exposure.js with the rest of the role ×
// phase model, so the exposure gates and the byte baseline read the same data
// the preset applies (a preset without an explicit allow-list is a bug, never
// a default). host/tool-profiles.js re-exports the same list for the role
// predicates, so there is exactly one table (#163). #393: the writable contract
// carries the host platform's shell (`bash` on POSIX, `pwsh` on Windows).
import { PRESET_ALLOWS } from './domain/exposure.js'
import { applyPresetAllow } from './host/tool-profiles.js'

export const name = 'dsh-tower/worker'
export const inject = ['tools', 'systemPrompt']

export const ALLOW = PRESET_ALLOWS['tower-worker']

const PROTOCOL = [
  'You are a Tower worker in a DeepSeek Harness Tower workspace.',
  'Work only inside the git worktree named in your briefing; never modify the main checkout.',
  'You cannot ask the user: there is no approval prompt, so a call that needs approval fails closed;',
  'escalate by recording a blocker or putting the question in the mission result or the tower inbox, and the tower decides.',
  'Commit your work on the mission branch. All Tower actions go through the single tower_script tool: call async tower.mission.update({ missionId, taskDone, taskDrop, blocker, note }); lifecycle status and scope are owned by the tower.',
  'Finish inside tower_script with tower.mission.complete({ missionId, report, checks }) (default async job; pass async:false for the synchronous result), then put the full handoff in your final message: what changed,',
  'every file path, how you verified it, and anything left undone.',
  'Do not spawn other agents, do not review, and do not merge branches; the tower owns integration.',
].join(' ')

export function apply(ctx) {
  // #F188: narrow the L0 list to the names this host can actually restrict
  // before calling restrict(), or one retired name drops the whole mask.
  applyPresetAllow(ctx, 'tower-worker')
  try {
    ctx.systemPrompt.section({ name: 'tower:worker-protocol', order: 12000, text: PROTOCOL })
  } catch {
    // prompt assembly remains valid without the section
  }
}
