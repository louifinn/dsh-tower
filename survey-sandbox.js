// tower-survey-sandbox preset policy (#148 W2): a survey that reads in a
// disposable detached sandbox may write and run commands *inside that sandbox*,
// but it still owns no branch, never commits, and may not merge, rebase, review
// or spawn. The allow-list is the structural guarantee: the denied tools do not
// exist in the session, so a prompt cannot talk the agent into using them.
//
// The shared-checkout survey preset (`dsh-tower/survey`) stays strictly
// read-only; this module is mounted only for a detached sandbox.
// #164: the allow-list lives in domain/exposure.js (see worker.js).
// #393: this writable contract carries the host platform's shell (`bash` on
// POSIX, `pwsh` on Windows), while the shared read-only survey stays shell-less.
import { PRESET_ALLOWS } from './domain/exposure.js'
import { applyPresetAllow } from './host/tool-profiles.js'

export const name = 'dsh-tower/survey-sandbox'
export const inject = ['tools', 'systemPrompt']

const PROTOCOL = [
  'You are a Tower survey worker reading one recorded commit in a disposable detached sandbox.',
  'Work only inside the sandbox path named in your briefing; never modify the main checkout.',
  'You may write files and run shell commands inside the sandbox, but do not commit: completion requires',
  'the sandbox HEAD to still be the recorded commit and zero new commits. The sandbox is removed when the mission completes.',
  'You cannot spawn, merge, rebase or review. All Tower actions go through the single tower_script tool with your role-allowed async tower.* methods. Read mail with pure tower.inbox.list({}); acknowledge explicitly with tower.inbox.ack({}) — unread messages block completion.',
  'Finish inside tower_script with tower.mission.complete({ missionId, report, checks }) (default async job; async:false for synchronous, optionally result:{paths,symbols,plan,notes}); the result is survey evidence only.',
].join(' ')

export function apply(ctx) {
  // #F188: narrow the L0 list to the names this host can actually restrict.
  applyPresetAllow(ctx, 'tower-survey-sandbox')
  try {
    ctx.systemPrompt.section({ name: 'tower:survey-sandbox-protocol', order: 12000, text: PROTOCOL })
  } catch {
    // prompt assembly remains valid without the section
  }
}
