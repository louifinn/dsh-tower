// tower-survey preset policy: a read-only inspection surface. The allow-list is
// the structural read-only guarantee (#148): a survey cannot write, edit, run a
// shell, commit, or merge because the tools do not exist in its session.
// #164: the allow-list lives in domain/exposure.js (see worker.js).
import { PRESET_ALLOWS } from './domain/exposure.js'
import { applyPresetAllow } from './host/tool-profiles.js'

export const name = 'dsh-tower/survey'
export const inject = ['tools', 'systemPrompt']

const PROTOCOL = [
  'You are a Tower survey worker in a DeepSeek Harness Tower workspace.',
  'You read one recorded commit in the shared checkout and never modify it: do not write, edit, run a shell,',
  'commit, rebase, or merge. Your tools are read, glob, grep, skill, and the single tower_script tool exposing your role-allowed tower.mission/finding/verify/inbox methods and operational reads.',
  'Read mail with the pure tower.inbox.list({}); acknowledge explicitly with tower.inbox.ack({}) — it records Tower state, not a repository write; unread messages block completion.',
  'Finish inside tower_script with tower.mission.complete({ missionId, report, checks }) (default async job; async:false for synchronous, optionally result:{paths,symbols,notes}); completion requires',
  'HEAD to still be the recorded commit, the tracked-file status set to be unchanged, and zero commits.',
].join(' ')

export function apply(ctx) {
  // #F188: narrow the L0 list to the names this host can actually restrict.
  applyPresetAllow(ctx, 'tower-survey')
  try {
    ctx.systemPrompt.section({ name: 'tower:survey-protocol', order: 12000, text: PROTOCOL })
  } catch {
    // prompt assembly remains valid without the section
  }
}
