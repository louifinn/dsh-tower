// Mission briefings: pure text builders for worker/reviewer prompts.
import { shapeFor } from '../domain/shapes/index.js'

function clip(text, max = 2000) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max)}\n… truncated` : value
}

/**
 * #282: render one review row's findings. A structured row names the id,
 * severity, status, location and requirement; a legacy row's prose is printed
 * verbatim under the old `findings:` label and is never backfilled with ids.
 * @param {any} review
 * @returns {string[]}
 */
function reviewFindingLines(review) {
  if (Array.isArray(review?.findings)) {
    return review.findings.map((finding) => {
      const where = finding.file ? `${finding.file}${finding.line !== undefined ? `:${finding.line}` : ''} ` : ''
      const note = finding.note ? ` — ${finding.note}` : ''
      return `  - ${finding.id} [${finding.severity}/${finding.status}] ${where}${finding.requirement}${note}`
    })
  }
  if (typeof review?.findings === 'string' && review.findings) {
    return [`  findings: ${clip(review.findings, 1200).replaceAll('\n', '\n  ')}`]
  }
  return []
}

/**
 * #191: a delegated child has no approval prompt, so an open question must be
 * reported instead of becoming a silent stall. Both briefings carry the same
 * limitation the worker and reviewer protocols state; the tower decides.
 */
const NO_ASK_RULE =
  '- You cannot ask the user: there is no approval prompt, so an approval-gated call fails closed; put an open question in your final report or the tower inbox, and never stall silently.'

/**
 * #233: a child that was told to read a mission with `tower_inspect view:
 * "status"` got the whole state table — 104 missions and 422 roster rows, a few
 * hundred KB — and could lose its turn before reporting. The narrow reads
 * existed all along; the briefing never taught them. This is one rule, always in
 * the Rules block of both briefings, naming the concrete bounded calls and the
 * cost of ignoring them.
 * @param {string} missionId
 * @returns {string}
 */
function boundedReadRule(missionId) {
  return `- Read narrowly through tower_script, never the whole table: await tower.mission.get({missionId:"${missionId}"}) for this mission, limit/offset paging in tower.mission.list({limit,offset}) when a listing is unavoidable (the reply's total and nextOffset say what is left), tower.agent.get({agent:"<name>",tail:N}) for one agent's recent activity, tower.mission.findings({missionId:"${missionId}"}) for finding ids and the rounds that opened and closed them, and tower.inbox.list({}) for your messages. An unbounded status, roster or doctor dump costs hundreds of KB of context and can end your turn before you report.`
}

/**
 * #396: shell commands alone leave no receipt, so a worker that only reported
 * `{name, command, exitCode, evidence}` made preflight warn `checks-unverified`.
 * Make a tip-bound `tower.verify.run` receipt the default evidence, teach the
 * `runId` citation on completion, and describe `tower.verify.record`
 * truthfully for outside runs (declared name, tip/commit binding).
 * @param {string} missionId
 * @returns {string[]}
 */
function verificationRules(missionId) {
  return [
    `- Make tip-bound receipts your default evidence, on worktree missions (build, artifact): commit your work first, then call tower.verify.run({missionId:"${missionId}",checks:[{kind:"tests",files:["tests/<name>.test.mjs"]}]}) inside tower_script, or [{kind:"tsc"}], [{kind:"shards",batch:N}] or [{kind:"red",files:[one tests file]}]. The whitelist is fixed and read-only: it runs in this mission's worktree, never an arbitrary shell, and each executed check is recorded as a receipt in the mission's testRuns ledger at the commit it ran on. It defaults to a durable async job ({ok:true,detached:true,fields:{jobId}}); pass async:false for the synchronous result, whose checks each carry the receipt id as runId (for example "run-1"), or read the settled job with tower.job.get({jobId}) and use result.runIds.`,
    `- Cite those receipts when you complete: tower.mission.complete({missionId:"${missionId}",report:"<full handoff>",checks:[{name:"<your check name>",runId:"run-1"}]}) names each claim and the passing receipt that backs it; the name is your label and the runId must belong to a passing receipt recorded on this mission. Any commit after the run, including a fix or a rebase, moves the tip past the receipt, so re-run tower.verify.run at the new tip and cite the new runId.`,
    `- Shell commands alone create no receipt: a check that reports only command, exitCode or evidence is an uncorroborated claim, and tower.mission.preflight({missionId:"${missionId}"}) reports it as the advisory checks-unverified warning (never a blocker; it never flips ok). A claimed check clears only when it resolves to a passing receipt or outside run recorded at the mission tip.`,
    `- tower.verify.record({missionId:"${missionId}",name:"<declared check name>",ok:true,commit:"<40-character sha>",detail:"..."}) is for an outside run (a hand or CI command the whitelist cannot run), not a substitute for receipts or runIds. It is synchronous, limited to the tower, the owning worker and the assigned reviewer, and only corroborates a name already declared in this mission's completion report: an undeclared name is refused and records nothing. ok is required (true or false). commit is optional: pass the full 40-character lowercase sha the run actually executed on, or omit it to bind to the current mission branch tip. Only a passing run whose commit equals the tip preflight reads clears checks-unverified; a failed run stays failed and a run at an older commit stays stale. verify.record writes no runId and no testRuns receipt.`,
  ]
}

/**
 * #231: a worker that dies mid-mission used to leave no trace, so the next
 * worker started blind and the tower had to run `git status` by hand. The
 * watchdog sweep records a bounded residue record ({at, filesChanged, branch,
 * tip, dirty, cause}) on the roster row and on the mission; this renders the
 * mission copy for the successor's briefing. A clean tree renders nothing:
 * "the predecessor left nothing behind" is not worth a paragraph.
 * @param {any} mission
 * @returns {string[]}
 */
function predecessorResidueLines(mission) {
  const residue = mission?.predecessorResidue
  if (!residue || typeof residue !== 'object') return []
  const files = Number(residue.filesChanged) || 0
  if (files <= 0) return []
  const lines = []
  lines.push('')
  lines.push('A previous worker on this mission died before completing:')
  const where = residue.branch ? ` on ${residue.branch}` : ''
  const tip = typeof residue.tip === 'string' && residue.tip.length > 0 ? ` at ${residue.tip.slice(0, 12)}` : ''
  lines.push(`- ${residue.name ?? 'that worker'} left ${files} file(s) changed${where}${tip}; the worktree was ${residue.dirty ? 'dirty' : 'clean'}.`)
  if (residue.cause) lines.push(`- Recorded cause: ${clip(residue.cause, 200)}`)
  lines.push(
    '- Inspect that work before you write anything: keep what is right, redo what is wrong, and commit on this branch. Residue counts are a snapshot, not a diff.',
  )
  return lines
}

/**
 * #222: the completion footprint is the reviewer's answer to "what did this
 * completion actually cover?". It renders only the parts a reviewer must act on
 * — files the fence did not allow, and declarations the diff contradicts — so a
 * clean in-fence completion adds nothing to the prompt.
 * @param {any} footprint
 * @returns {string[]}
 */
function footprintLines(footprint) {
  if (!footprint || typeof footprint !== 'object') return []
  const lines = []
  const outside = Array.isArray(footprint.outsideScope) ? footprint.outsideScope : []
  if (outside.length > 0) {
    lines.push('')
    lines.push(`Outside the mission scope (${outside.length} ${outside.length === 1 ? 'file' : 'files'}):`)
    for (const file of outside.slice(0, 20)) lines.push(`- ${file}`)
    if (outside.length > 20) lines.push(`- … ${outside.length - 20} more (see the completion record)`)
    lines.push(
      '- The completion was accepted with these paths changed. Judge whether each one is deliberate: a missing widen is a finding, not something to fix here.',
    )
  }
  const mismatch = Array.isArray(footprint.mismatch) ? footprint.mismatch : []
  if (mismatch.length > 0) {
    lines.push('')
    lines.push(`Footprint mismatch (${mismatch.length} ${mismatch.length === 1 ? 'file' : 'files'}):`)
    for (const entry of mismatch.slice(0, 20)) lines.push(`- ${entry}`)
    lines.push(
      '- The worker\'s declared files and the branch diff disagree. A declaration the diff lacks was never committed; a change the worker did not declare is unreviewed surface.',
    )
  }
  if (Number.isInteger(footprint.scopeGeneration) && footprint.scopeGeneration > 1) {
    const scope = Array.isArray(footprint.scope) ? footprint.scope.join(', ') : ''
    const when = footprint.widenAt ? `widenAt ${footprint.widenAt}` : 'widenAt not recorded'
    lines.push('')
    lines.push(`Widened after planning: ${when}, scope at completion: ${scope}`)
    lines.push('- The fence was widened after the plan; confirm the widening itself was the tower\'s decision.')
  }
  return lines
}

/**
 * Dependency lines shared by the worker and reviewer briefings. A survey
 * dependency carries its recorded result (#148 D6) alongside its status, with
 * bounded formatting so a large evidence set cannot crowd out the mission.
 * @param {any[]} deps
 * @returns {string[]}
 */
function dependencyLines(deps) {
  const lines = []
  for (const dep of deps) {
    lines.push(`- ${dep.id} ${dep.title ?? ''} (${dep.status}${dep.kind ? `, ${dep.kind}` : ''})`)
    const result = dep.result
    if (!result || typeof result !== 'object') continue
    const evidence = []
    if (Array.isArray(result.paths) && result.paths.length > 0) evidence.push(`paths: ${result.paths.slice(0, 20).join(', ')}`)
    if (Array.isArray(result.symbols) && result.symbols.length > 0) evidence.push(`symbols: ${result.symbols.slice(0, 20).join(', ')}`)
    if (Array.isArray(result.plan) && result.plan.length > 0) evidence.push(`plan: ${clip(result.plan.slice(0, 20).join('; '), 1200)}`)
    if (typeof result.notes === 'string' && result.notes.trim()) evidence.push(`notes: ${clip(result.notes.trim(), 1200)}`)
    if (evidence.length > 0) lines.push(`  evidence: ${evidence.join(' | ')}`)
  }
  return lines
}

/**
 * @param {{ repoRoot: string, base: string, mission: any, deps: any[],
 *   worktree: any, instructions?: string | null, towerSummary?: string | null,
 *   reviews?: any[], findings?: any[], completionReport?: any }} input
 */
export function workerBriefing({
  repoRoot,
  base,
  mission,
  deps,
  worktree,
  instructions,
  towerSummary = null,
  reviews = [],
  findings = [],
  completionReport = null,
}) {
  const completion = /** @type {import('../types/index.js').CompletionReport | null} */ (completionReport)
  const shape = shapeFor(mission.kind)
  // #264 Phase 2 / ADR 0019: `context:"tower"` puts the bounded caller-authored
  // summary in its own section and never repeats it as Extra tower instructions.
  const hasTowerSummary = typeof towerSummary === 'string' && towerSummary.length > 0
  // The checkout the worker actually runs in: a recorded detached sandbox wins
  // over the (absent) worktree, then a build worktree, then the shared main
  // checkout. The spawn cwd uses the same precedence, so the prompt matches the
  // process the agent is started in.
  const cwd = mission.sandbox ?? worktree?.path ?? repoRoot
  const lines = []
  lines.push(`# Tower mission ${mission.id} — ${mission.title}`)
  lines.push('')
  lines.push(`You are the tower worker for mission ${mission.id} in repository ${repoRoot}.`)
  lines.push('')
  lines.push(
    ...shape.briefing(mission, {
      repoRoot,
      base,
      worktree,
      readCommit: /** @type {string | undefined} */ (mission.readCommit),
      readDirty: mission.readDirty,
    }),
  )
  lines.push('')
  lines.push(`Kind: ${mission.kind}`)
  // The empty scope means different things by shape: a build still owns its
  // worktree, a detached survey owns a disposable writable sandbox, and only a
  // shared survey is strictly read-only.
  const emptyScope = shape.fields.worktree
    ? '(none declared — stay inside your worktree)'
    : shape.fields.sandbox && mission.sandbox
      ? '(none declared — the detached survey sandbox is disposable: write and run commands inside it, but never commit or leave it)'
      : '(none — survey is read-only)'
  lines.push(`Scope (only files you may touch): ${mission.scope.length > 0 ? mission.scope.join(', ') : emptyScope}`)
  if (mission.tasks.length > 0) {
    lines.push('Tasks:')
    for (const task of mission.tasks) lines.push(`- [${task.status}] ${task.text}`)
  }
  if (deps.length > 0) {
    lines.push('Dependencies:')
    lines.push(...dependencyLines(deps))
  }
  if (mission.context) {
    lines.push('Context (verbatim from the user):')
    lines.push(mission.context)
  }
  if ((mission.references ?? []).length > 0) {
    lines.push('References (read-only pointers; read them before deciding):')
    for (const reference of mission.references) lines.push(`- ${reference}`)
  }
  if (mission.reviewPolicy === 'none') {
    lines.push(`Review policy: none (user exemption: ${mission.reviewExemptionReason ?? 'missing reason'})`)
  }
  if (completion) {
    lines.push('')
    lines.push(`Previous completion report (by ${completion.by ?? 'worker'}):`)
    lines.push(clip(completion.report, 1500))
    if ((completion.checks ?? []).length > 0) {
      lines.push('Previous checks:')
      for (const check of completion.checks ?? []) lines.push(`- ${check.name}${check.exitCode !== undefined ? ` (exit ${check.exitCode})` : ''}`)
    }
  }
  if (mission.result) {
    lines.push('')
    lines.push('Recorded evidence (from a previous completion):')
    lines.push(`- ${JSON.stringify(mission.result)}`)
  }
  if (reviews.length > 0) {
    lines.push('')
    lines.push('Previous review rounds for this branch (newest first) — address every finding:')
    for (const review of reviews) {
      lines.push(`- R${review.round} by ${review.reviewer}: ${review.status} / ${review.mergeVerdict}`)
      lines.push(...reviewFindingLines(review))
      if (review.decision) lines.push(`  decision: ${clip(review.decision, 600)}`)
    }
  }
  if (findings.length > 0) {
    lines.push('')
    lines.push('Findings related to this mission:')
    for (const finding of findings) lines.push(`- ${finding.id} [${finding.status}] ${finding.severity ?? 'severity?'} ${finding.title}`)
  }
  lines.push(...predecessorResidueLines(mission))
  if (hasTowerSummary) {
    lines.push('')
    lines.push('Tower-authored context summary (a bounded summary written by the Tower for this worker — NOT an old transcript, not a forked or inherited session, and no hidden conversation was copied):')
    lines.push(towerSummary)
  }
  lines.push('')
  lines.push('Rules:')
  if (shape.fields.worktree) {
    lines.push(`- Pass workdir="${cwd}" on every shell command; never edit the main checkout.`)
    lines.push('- Stay inside the declared scope; out-of-scope changes are rejected later.')
    lines.push('- Commit your work on the mission branch. Do not merge, push, or spawn other agents.')
  } else if (shape.fields.sandbox && mission.sandbox) {
    lines.push(`- Pass workdir="${mission.sandbox}" on every shell command; that checkout is a disposable detached sandbox, not the main checkout.`)
    lines.push('- You may write files and run commands inside the sandbox, but never commit: completion requires the sandbox HEAD to still equal the recorded commit and zero new commits.')
    lines.push(`- Stay inside the sandbox; never edit the main checkout ${repoRoot}. Do not merge, push, or spawn other agents.`)
  } else {
    lines.push(`- Read the shared checkout at ${cwd}; it is the main checkout, not your own worktree.`)
    lines.push(
      '- Make no commits: this mission reads one fixed commit. Do not write, edit, merge, push, rebase, or spawn other agents.',
    )
  }
  if (shape.fields.worktree) lines.push(...verificationRules(mission.id))
  lines.push(boundedReadRule(mission.id))
  lines.push(NO_ASK_RULE)
  lines.push(
    `- Update progress: tower.mission.update({missionId:"${mission.id}",taskDone:"..."}) or blocker:"...".`
  )
  const resultHint = shape.acceptsResult
    ? ' Optionally record evidence as result:{paths?:string[],symbols?:string[],plan?:string[],notes?:string}.'
    : ''
  const checksHint = shape.fields.worktree
    ? 'checks:[{name:"<check name>",runId:"<runId from tower.verify.run>"}]'
    : 'checks:[{name,command,exitCode,evidence}]'
  lines.push(
    `- When the work is finished and every task is closed, call tower.mission.complete({missionId:"${mission.id}",report:"<full handoff>",${checksHint}}) inside tower_script.${resultHint} It defaults to a durable async job ({ok:true,detached:true,fields:{jobId}}); pass async:false for the synchronous result, and read job status with tower.job.get({jobId}). Unread inbox messages block completion, so read them with tower.inbox.list({}) and acknowledge explicitly with tower.inbox.ack({}) first.`,
  )
  lines.push(
    shape.fields.worktree
      ? '- Your final message is the full handoff: files changed, how you verified, what remains.'
      : '- Your final message is the full handoff: what you inspected, how you verified it, what remains.',
  )
  if (instructions && !hasTowerSummary) {
    lines.push('')
    lines.push('Extra tower instructions:')
    lines.push(instructions)
  }
  return lines.join('\n')
}

/**
 * @param {{ repoRoot: string, base: string, mission: any, deps: any[],
 *   worktree: any, review?: { commit: string, path: string } | null,
 *   instructions?: string, reviews?: any[], findings?: any[],
 *   completionReport?: any }} input
 */
export function reviewerBriefing({
  repoRoot,
  base,
  mission,
  deps,
  worktree,
  review = null,
  instructions,
  reviews = [],
  findings = [],
  completionReport = null,
}) {
  const completion = /** @type {import('../types/index.js').CompletionReport | null} */ (completionReport)
  const lines = []
  lines.push(`# Tower review — mission ${mission.id} — ${mission.title}`)
  lines.push('')
  lines.push(`You are the independent reviewer for mission ${mission.id} in repository ${repoRoot}.`)
  lines.push('')
  lines.push(`Review branch: ${worktree.branch}`)
  lines.push(`Worktree: ${worktree.path}`)
  lines.push(`Reviewed base: ${base} @ ${String(worktree.baseCommit).slice(0, 12)}`)
  if (review) {
    lines.push(`Review commit: ${String(review.commit).slice(0, 12)} (the evidence your verdict is stamped with)`)
    lines.push(`Checkout: ${review.path}`)
    lines.push('')
    lines.push(`Read and inspect the review commit in ${review.path}; that checkout is removed after your verdict.`)
  }
  lines.push('')
  lines.push(`Kind: ${mission.kind}`)
  if (mission.tasks.length > 0) {
    lines.push('The worker was asked to complete:')
    for (const task of mission.tasks) lines.push(`- [${task.status}] ${task.text}`)
  }
  if (deps.length > 0) {
    lines.push('Dependencies:')
    lines.push(...dependencyLines(deps))
  }
  if (mission.context) {
    lines.push('Context (verbatim from the user):')
    lines.push(mission.context)
  }
  if ((mission.references ?? []).length > 0) {
    lines.push('References (read-only pointers):')
    for (const reference of mission.references) lines.push(`- ${reference}`)
  }
  if (completion) {
    lines.push('')
    lines.push(`Completion report (by ${completion.by ?? 'worker'}):`)
    lines.push(clip(completion.report, 2000))
    if ((completion.checks ?? []).length > 0) {
      lines.push('Completion checks the worker ran:')
      for (const check of completion.checks ?? []) {
        lines.push(
          `- ${check.name}${check.exitCode !== undefined ? ` (exit ${check.exitCode})` : ''}${check.evidence ? ` — ${clip(check.evidence, 400)}` : ''}`,
        )
      }
    }
  }
  if (reviews.length > 0) {
    lines.push('')
    lines.push('Prior review rounds for this branch (newest first):')
    for (const review of reviews) {
      lines.push(`- R${review.round} by ${review.reviewer}: ${review.status} / ${review.mergeVerdict}`)
      lines.push(...reviewFindingLines(review))
    }
  }
  if (findings.length > 0) {
    lines.push('')
    lines.push('Related findings:')
    for (const finding of findings) lines.push(`- ${finding.id} [${finding.status}] ${finding.severity ?? 'severity?'} ${finding.title}`)
  }
  // #222: the footprint is not in the published CompletionReport type yet
  // (types/index.d.ts is outside this mission's fence; #222 follow-up owns it).
  lines.push(...footprintLines(completion ? /** @type {any} */ (completion).footprint : null))
  lines.push('')
  lines.push('Rules:')
  lines.push('- Read-only: do not modify files, commit, or merge.')
  lines.push(boundedReadRule(mission.id))
  lines.push(NO_ASK_RULE)
  if (review) {
    lines.push(`- Pass workdir="${review.path}" on every command: the checkout is a detached read of commit ${String(review.commit).slice(0, 12)}, not the mutable mission worktree.`)
    lines.push('- tower.mission.diff({missionId}) shows the recorded commit your verdict will stamp; do not review anything newer.')
  }
  lines.push('- Inspect the diff from the reviewed base to the branch tip and map every task to the diff.')
  lines.push('- Check scope, correctness, tests, and security. Report severity and concrete evidence.')
  lines.push(
    `- Submit the formal verdict through tower_script with tower.review.submit({missionId:"${mission.id}",status:"clean",merge:"merge",findings:[],checks:["..."],decision:"..."}). Use status "p1-Nitems"/"p2-Nitems" and merge "fix-then-merge"/"hold" for problems; a non-clean verdict returns the mission to active.`,
  )
  lines.push(
    '- Findings are structured (#282): omit `id` for a new finding (Tower assigns F<mission>-<n>); copy every id still open from the rounds above and close it with `status:"fixed"` (or `"wontfix"` plus a note) or the verdict is refused by name. A clean verdict requires every finding closed; a p1 finding blocks the merge by id until a later review closes it.',
  )
  lines.push(
    `- File out-of-scope issues with tower.finding.report({type:"bug",title:"...",summary:"...",details:"...",suggestedFix:"..."}) inside tower_script instead of fixing them.`,
  )
  lines.push('- Your final message is the review report; the tool call above is the formal verdict.')
  if (instructions) {
    lines.push('')
    lines.push('Extra tower instructions:')
    lines.push(instructions)
  }
  return lines.join('\n')
}
