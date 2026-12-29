// The stable blocker/failure vocabulary (#M62 W2-A).
//
// Every blocker code a gate, merge, rebase, or batch operation can report lives
// here exactly once, with the two languages the reference pages ship. Generated
// docs (`scripts/generate-blockers-reference.mjs`) and the static emission check
// (`scripts/check-blockers.mjs`) derive from this module; `scripts/check-docs.mjs`
// imports it instead of keeping a second hand-written list. Emitters call
// `blocker(code, detail)` so an unknown code fails closed at runtime as well.
//
// Kinds are the reference sections, not ownership: `worker-busy` is shared by
// the gate and rebase paths, so it appears in both tables and is counted once.
// @ts-check
import { TowerToolError } from '../errors.js'

/** @typedef {'gate' | 'merge' | 'rebase'} BlockerKind */
/** @typedef {{ en: string, zh: string }} BlockerSummary */
/**
 * @typedef {object} BlockerDefinition
 * @property {string} code
 * @property {readonly BlockerKind[]} kinds
 * @property {BlockerSummary} summary
 * @property {boolean} [reviewOnly] only produced when `review.mode` is `required`
 * @property {boolean} [warningByDefault] a stable warning unless a gate promotes it
 * @property {BlockerSummary} [warningNote] per-row warning narrative for the generated reference; required when `warningByDefault` is true
 */
/**
 * The source rows; optional flags default to false when the frozen registry is
 * built, so a plain gate row does not have to spell them out.
 * @typedef {{ code: string, kinds: BlockerKind[], summary: BlockerSummary, reviewOnly?: boolean, warningByDefault?: boolean, warningNote?: BlockerSummary }} BlockerDefinitionInput
 */

export const BLOCKER_KINDS = Object.freeze(/** @type {BlockerKind[]} */ (['gate', 'merge', 'rebase']))

/** @type {BlockerDefinitionInput[]} */
const DEFINITIONS = [
  {
    code: 'mission-missing',
    kinds: ['gate'],
    summary: {
      en: 'Unknown mission id. Check `tower.repo.doctor` with view: status.',
      zh: '未知 mission id。用 `tower.repo.doctor` 的 view: status 查看。',
    },
  },
  {
    code: 'mission-not-completed',
    kinds: ['gate'],
    summary: {
      en: 'Mission is not `completed`; only a completed mission (ready for preflight/merge) merges.',
      zh: 'mission 不是 `completed`；只有 `completed`（可进入 preflight/合并）的 mission 才能合并。',
    },
  },
  {
    code: 'tasks-open',
    kinds: ['gate'],
    summary: {
      en: 'Open tasks remain; the worker must finish or `taskDrop` with a reason.',
      zh: '仍有未完成任务；worker 必须先完成，或带理由 `taskDrop`。',
    },
  },
  {
    code: 'tasks-in-progress',
    kinds: ['gate'],
    summary: {
      en: 'A task is `in_progress`; finish it with `taskDone`, or `taskStop` it back to `open`, before completing.',
      zh: '有任务处于 `in_progress`；完成前先用 `taskDone` 完成它，或用 `taskStop` 退回 `open`。',
    },
  },
  {
    code: 'blockers-present',
    kinds: ['gate'],
    summary: {
      en: 'The mission has blockers; clear them after resolving.',
      zh: 'mission 仍有 blocker；解决后清除。',
    },
  },
  {
    code: 'no-check-evidence',
    kinds: ['gate'],
    summary: {
      en: '`gates.requireChecks` is enabled and the completion report has no `checks`. Return the completed mission to `active`, re-run `tower.mission.complete` with checks, then review again.',
      zh: '启用了 `gates.requireChecks` 且完成报告没有 `checks`。把 completed mission 退回 `active`，带 checks 重新调用 `tower.mission.complete`，然后重新审查。',
    },
  },
  {
    code: 'branch-missing',
    kinds: ['gate'],
    summary: {
      en: 'No worktree/branch yet: spawn a worker first.',
      zh: '还没有 worktree/分支：先 spawn worker。',
    },
  },
  {
    code: 'stale-base',
    kinds: ['gate'],
    summary: {
      en: 'The branch does not contain the base tip: run `tower.mission.rebase`. When the base already contains the branch tip (`details.landed:true`) the work landed and only the record is missing — call `tower.mission.merge({ missionId, record: { reason, commits } })` instead; `tower.mission.rebase` would answer `alreadyMerged`.',
      zh: '分支不包含基线 tip：执行 `tower.mission.rebase`。若基线已包含分支 tip（`details.landed:true`），工作已落地、只缺记录——改调 `tower.mission.merge({ missionId, record: { reason, commits } })`；`tower.mission.rebase` 只会回答 `alreadyMerged`。',
    },
  },
  {
    code: 'out-of-scope',
    kinds: ['gate'],
    summary: {
      en: 'Changed files outside the mission scope; widen scope deliberately or revert. On a case-sensitive checkout a case-only mismatch is still rejected and the detail names the scope entry it would match if case were folded.',
      zh: '改动文件超出 mission scope；有意为之就扩大 scope，否则回退。在大小写敏感的检出上，仅大小写不同的路径仍会被拒绝，detail 会指出折叠大小写后本可匹配的 scope 条目。',
    },
  },
  {
    code: 'base-dirty',
    kinds: ['gate'],
    summary: {
      en: 'The main checkout has uncommitted changes the merge would overwrite.',
      zh: '主检出存在未提交改动，合并会覆盖它们。',
    },
  },
  {
    code: 'deps-unmerged',
    kinds: ['gate'],
    summary: {
      en: 'A dependency mission is not satisfied: a build dependency must be `merged`/`abandoned`, while a survey dependency is satisfied at `completed` (archived entries included).',
      zh: '依赖 mission 尚未满足：build 依赖须 `merged`/`abandoned`；survey 依赖在 `completed` 即视为满足（含归档记录）。',
    },
  },
  {
    code: 'survey-stale',
    kinds: ['gate'],
    warningByDefault: true,
    summary: {
      en: 'A build dependency on a survey whose `readCommit` is not ancestor-or-equal of the build base. Default: a `warnings[]` entry, plan and preflight only. With `gates.requireFreshSurvey:true` the same code blocks the merge; re-plan the survey against the current base, or record why the read is still valid.',
      zh: 'build 依赖的 survey 的 `readCommit` 不是 build base 的祖先或同一提交。默认只是 `plan`/`preflight` 的 `warnings[]` 条目；`gates.requireFreshSurvey:true` 时同一 code 阻止合并。针对当前 base 重新规划 survey，或记录为何该读取仍然有效。',
    },
    // F96: the generator prints this row's narrative verbatim, so a warning
    // whose promotion rule differs cannot inherit survey-stale's paragraph.
    warningNote: {
      en: '`survey-stale` is special: it is reported as a stable warning in `plan`/`preflight` by default and\nbecomes a merge blocker only when `gates.requireFreshSurvey` is `true`. Its warning object carries\n`{code, missionId, depId, readCommit, baseCommit, message}` so a caller can act without parsing prose.',
      zh: '`survey-stale` 比较特殊：默认只是 `plan`/`preflight` 的稳定警告；当 `gates.requireFreshSurvey` 为 `true` 时才会\n变成合并 blocker。其警告对象带有 `{code, missionId, depId, readCommit, baseCommit, message}`，调用方无需解析散文即可处理。',
    },
  },
  {
    code: 'broad-scope',
    kinds: ['gate'],
    warningByDefault: true,
    summary: {
      en: 'A plan-time ordering advisory, not a gate verdict: a mission claims the whole repository (`**`) while another owning mission is planned or active, so a later planned edit or widening would overlap it. Default: a non-blocking `warnings[]` entry from `tower.mission.plan`; unlike `survey-stale` it never becomes a merge blocker and its object carries `{code, missionId, missionIds, message}`. Plan the release-preparation mission last, or defer or pause it before another mission widens.',
      zh: '规划阶段的排序提示，不是门禁判定：某个 mission 声明整个仓库（`**`），而另一个拥有路径的 mission 仍处于 planned 或 active，之后的规划编辑或扩大就会与它重叠。默认只是 `tower.mission.plan` 返回的非阻塞 `warnings[]` 条目；与 `survey-stale` 不同，它永远不会成为合并 blocker，其对象带有 `{code, missionId, missionIds, message}`。把 release 准备 mission 放到最后规划，或在其他 mission 扩大前将它 defer 或暂停。',
    },
    warningNote: {
      en: '`broad-scope` is plan-only: `tower.mission.plan` reports it as a non-blocking `warnings[]` entry, and it\nnever becomes a merge blocker. Its warning object carries `{code, missionId, missionIds, message}` so\na caller can act without parsing prose.',
      zh: '`broad-scope` 只出现在 `tower.mission.plan`：它是一个非阻塞的 `warnings[]` 条目，永远不会成为合并 blocker。\n其警告对象带有 `{code, missionId, missionIds, message}`，调用方无需解析散文即可处理。',
    },
  },
  {
    code: 'no-review',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and no review exists on the branch: spawn a reviewer (or disable the review gate).',
      zh: '`review.mode:required` 且分支上没有审查：spawn reviewer（或关闭审查门禁）。',
    },
  },
  {
    code: 'review-mission-mismatch',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and the latest review belongs to another mission.',
      zh: '`review.mode:required` 且最新审查属于另一个 mission。',
    },
  },
  {
    code: 'not-clean',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and latest review is `p1-Nitems`/`p2-Nitems`; another round is required. Verdicts from later routes of the same round are appended to it instead of flipping the mission again.',
      zh: '`review.mode:required` 且最新审查是 `p1-Nitems`/`p2-Nitems`；需要再来一轮（同一轮的各 route 结论会追加记录，不会让状态反复翻转）。',
    },
  },
  {
    code: 'findings-open',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and the latest review leaves one or more p1 findings open at the reviewed tip; the detail names their ids. Fix each one and record a later review that closes every id with `status:"fixed"` (or `wontfix` plus a note).',
      zh: '`review.mode:required` 且最新审查在被审查的 tip 上留下一个或多个 p1 finding；detail 会列出这些 id。修复后记录一轮后续审查，用 `status:"fixed"` 逐个关闭（或 `wontfix` 加 note）。',
    },
  },
  {
    code: 'review-hold',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and latest review recommends hold; a later clean review must supersede it.',
      zh: '`review.mode:required` 且最新审查建议 hold；必须由后续的干净审查取代。',
    },
  },
  {
    code: 'review-not-approved',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and latest clean review says `fix-then-merge` or `hold`; only `merge` approves.',
      zh: '`review.mode:required` 且最新干净审查给出的是 `fix-then-merge` 或 `hold`；只有 `merge` 才算批准。',
    },
  },
  {
    code: 'tip-moved',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and the branch changed after review; review again (or use a clean rebase waiver).',
      zh: '`review.mode:required` 且审查之后分支发生变化；重新审查（或使用干净 rebase 的免审豁免）。',
    },
  },
  {
    code: 'acceptance-missing',
    kinds: ['gate'],
    summary: {
      en: 'An artifact mission merges only after a human accepted the whole committed tip. Record the acceptance (tower.mission.accept({ missionId })); no agent may self-accept and no run auto-accepts.',
      zh: 'artifact mission 只有在人类接受整个已提交 tip 后才能合并。记录接受（tower.mission.accept({ missionId })）；任何 agent 不能自批，也不会自动接受。',
    },
  },
  {
    code: 'acceptance-stale',
    kinds: ['gate'],
    summary: {
      en: 'The human acceptance binds an older tip: new commits or a rebase moved the branch. The human must accept the new tip; the gate names the accepted sha and the current one.',
      zh: '人类接受绑定的是旧 tip：新提交或 rebase 移动了分支。需要人类重新接受新 tip；门禁会给出已接受的 sha 和当前 sha。',
    },
  },
  {
    code: 'worker-busy',
    kinds: ['gate', 'rebase'],
    summary: {
      en: 'A roster agent for this mission is running; wait or retire it.',
      zh: '该 mission 的 roster agent 正在运行；等待或让其退役。',
    },
  },
  {
    code: 'worker-status-unknown',
    kinds: ['gate'],
    summary: {
      en: 'The parent catalog is unavailable, so a live roster agent cannot be proven stopped; retry after the catalog recovers, or retire the row with `tower.repo.adopt({ retireUnreadable: true, confirm: "RETIRE_UNREADABLE_CATALOG" })` (or `retireUnreadable:"<name>"` for one row) instead of hand-editing state.json.',
      zh: '父目录不可用，无法证明 live roster agent 已停止；等目录恢复后重试，或用 `tower.repo.adopt({ retireUnreadable: true, confirm: "RETIRE_UNREADABLE_CATALOG" })`（单行可用 `retireUnreadable:"<name>"`）retire 该行，不要手工修改 state.json。',
    },
  },
  {
    code: 'base-wrong-branch',
    kinds: ['gate'],
    summary: {
      en: 'The main checkout is not on the recorded base branch.',
      zh: '主检出不在记录的基线分支上。',
    },
  },
  {
    code: 'branch-owned-by-closed-missions',
    kinds: ['gate'],
    summary: {
      en: 'The mission is already merged/abandoned; re-plan under a new title.',
      zh: 'mission 已 merged/abandoned；用新标题重新 plan。',
    },
  },
  {
    code: 'worker-stale',
    kinds: ['gate'],
    summary: {
      en: 'A roster worker for this mission has no catalog activity beyond `spawn.staleMs`; adopt it (or interrupt it only if it is actually running) before merge.',
      zh: '该 mission 的 roster worker 超过 `spawn.staleMs` 没有目录活动；合并前 adopt（只有确实还在运行时才 interrupt）。',
    },
  },
  {
    code: 'worker-died',
    kinds: ['gate'],
    summary: {
      en: 'The mission\'s only worker reached a terminal death while the mission was `active`; the blocker detail names the cause, the attempt id and the remedies: spawn a replacement (recording it clears this blocker) or clear it manually with `tower.mission.update({ missionId, clearBlockers: true })`.',
      zh: 'mission 的唯一 worker 以终态死亡，而 mission 仍为 `active`；blocker 详情给出死因、attempt id 和补救：生成替代 worker（记录替代者会清除此 blocker），或用 `tower.mission.update({ missionId, clearBlockers: true })` 手动清除。',
    },
  },
  {
    code: 'tests-missing',
    kinds: ['gate'],
    summary: {
      en: '`gates.requireTests` is enabled and there is no passing discovery receipt for the current branch tip; run `tower.test.run` or `tower.mission.complete`.',
      zh: '启用了 `gates.requireTests` 且没有针对当前分支 tip 的通过测试回执；运行 `tower.test.run` 或 `tower.mission.complete`。',
    },
  },
  {
    code: 'tests-failed',
    kinds: ['gate'],
    summary: {
      en: 'The latest discovery receipt failed or did not meet minCount/required checks. Fix the tests and re-run.',
      zh: '最新测试发现回执失败，或不满足 minCount/required 检查。修复测试并重跑。',
    },
  },
  {
    code: 'review-exemption-invalid',
    kinds: ['gate'],
    reviewOnly: true,
    summary: {
      en: '`review.mode:required` and the mission requests `reviewPolicy:"none"` while `gates.allowReviewExemption` is off (or the reason is missing).',
      zh: '`review.mode:required` 且 mission 请求 `reviewPolicy:"none"`，但 `gates.allowReviewExemption` 关闭（或缺少理由）。',
    },
  },
  {
    code: 'merge-intent-pending',
    kinds: ['gate'],
    summary: {
      en: 'A merge intent was recorded before a crash/failure; run `tower.mission.merge` to reconcile before another gate.',
      zh: '崩溃/失败前记录了合并意图；先运行 `tower.mission.merge` 对账，再进行其他门禁。',
    },
  },
  {
    code: 'merge-conflict',
    kinds: ['merge'],
    summary: {
      en: 'Real index conflict; the mission is `blocked`. Resolve the conflict, then `tower.mission.update({ missionId, clearBlockers: true })` resumes the mission to `active`; retry.',
      zh: '真实的 index 冲突；mission 变为 `blocked`。解决后把 mission 恢复为 `active`/`completed`，再重试。',
    },
  },
  {
    code: 'merge-hook-failed',
    kinds: ['merge'],
    summary: {
      en: 'A hook/process failed before a commit existed; repository restored, mission stays `completed`. Retry; `timeout: true` means the git process timed out. Raise `timeoutMs` for slow hooks.',
      zh: '在产生提交之前钩子/进程失败；仓库已恢复，mission 保持 `completed`。重试；`timeout: true` 表示 git 进程超时，慢钩子请调大 `timeoutMs`。',
    },
  },
  {
    code: 'merge-shape',
    kinds: ['merge'],
    summary: {
      en: 'Git produced unexpected merge parents; inspect the repository, do not force.',
      zh: 'Git 产生了意外的合并父提交；检查仓库，不要强推。',
    },
  },
  {
    code: 'batch-invalid',
    kinds: ['merge'],
    summary: {
      en: 'A batch id/member/receipt/check reference is invalid or close evidence is incomplete.',
      zh: 'batch id/成员/回执/检查引用无效，或 close 证据不完整。',
    },
  },
  {
    code: 'plan-attempt-fenced',
    kinds: ['gate', 'merge'],
    summary: {
      en: 'The worker attempt for this plan node is durably fenced: mutation rights were revoked before Host cancellation, so late output cannot authorize review, acceptance or merge. The node stays terminating/draining with no replacement until agent.confirmStop records fresh authoritative Host evidence bound to the attempt that the old execution stopped or can no longer write; after confirmation a fresh attempt with a new id is eligible.',
      zh: '该 plan 节点的 worker attempt 已被持久 fence：在 Host 取消之前已撤销写入权，迟到输出不能授权 review、acceptance 或 merge。节点保持 terminating/draining 且禁止替换，直到 agent.confirmStop 记录与该 attempt 绑定的全新权威 Host 证据证明旧执行已停止或无法继续写入；确认后才可启动新的 attempt（新 id）。',
    },
  },
  {
    code: 'review-stale',
    kinds: ['merge'],
    summary: {
      en: 'The reviewed commit is contained in the base but the branch tip is not: the branch was partially landed or moved. Re-review or repair the branch manually; `tower.mission.merge` does not force.',
      zh: '已审查的提交包含在基线中，但分支 tip 不在：分支被部分合入或移动过。重新审查或手工修复分支；`tower.mission.merge` 不会强制合并。',
    },
  },
  {
    code: 'landed-unrecorded',
    kinds: ['merge'],
    summary: {
      en: 'The work is already in the base, but the record cannot be reconciled from the review alone: the latest review is not clean because the tower fixed its finding afterwards, or the work landed as a cherry-pick so the tip is not an ancestor. Record it with `tower.mission.merge({ missionId, record: { reason, commits } })` stating who resolved what; that call writes `merged` only for commits that already landed.',
      zh: '工作已在基线中，但仅凭审查无法完成记录对账：最新审查不是 clean（因为控制塔在此后自行修复了它的发现），或工作以 cherry-pick 方式落地使分支 tip 不再是祖先。用 `tower.mission.merge({ missionId, record: { reason, commits } })` 说明谁解决了什么即可记录；该调用只对已落地的提交写 `merged`。',
    },
  },
  {
    code: 'worktree-dirty',
    kinds: ['rebase'],
    summary: {
      en: 'Commit or discard worktree changes, then retry.',
      zh: '提交或丢弃 worktree 改动后重试。',
    },
  },
  {
    code: 'rebase-conflict',
    kinds: ['rebase'],
    summary: {
      en: 'A real conflict; the mission is `blocked`. Resolve manually, then `tower.mission.update({ missionId, clearBlockers: true })` resumes it to `active`; retry.',
      zh: '真实冲突；mission 变为 `blocked`。手工解决后把 mission 恢复为 `active`，再重试。',
    },
  },
  // #266 (M327, ADR 0020): Tower-owned forge / PR landing classifications.
  {
    code: 'forge-unavailable',
    kinds: ['merge'],
    summary: {
      en: 'PR landing was requested but its prerequisites are missing or inconsistent (forge provider/remote/config, credential seam, PR identity, or the Tower review gate). Configure them or explicitly choose `landing: "branch"`; Tower never falls back automatically.',
      zh: '请求了 PR landing，但前置条件缺失或不一致（forge provider/remote/config、凭据接缝、PR 身份或 Tower review gate）。请补齐配置或明确选择 `landing: "branch"`；Tower 不会自动回退。',
    },
  },
  {
    code: 'unauthenticated',
    kinds: ['merge'],
    summary: {
      en: 'The forge credential is missing, rejected or lacks permission. Configure a token through the DSH credential seam or `gh auth login`, then retry; tokens are never stored or logged.',
      zh: 'forge 凭据缺失、被拒绝或权限不足。请通过 DSH credential seam 配置 token 或执行 `gh auth login` 后重试；token 不会被保存或记录。',
    },
  },
  {
    code: 'unreachable',
    kinds: ['merge'],
    summary: {
      en: 'The forge provider or network is unreachable, rate-limited, or a previous mutating call had an unknown outcome. Re-run `landing.sync` or the same call: recorded intents reconcile with the provider before any resubmission.',
      zh: 'forge provider 或网络不可达、被限流，或上一次变更调用结果未知。重新运行 `landing.sync` 或同一调用：已记录的意图会先与 provider 对账，再决定是否重试。',
    },
  },
  {
    code: 'stale-head',
    kinds: ['merge'],
    summary: {
      en: 'The reviewed/accepted SHA differs from the provider head (or local branch tip) at merge time. Both SHAs are named; push/review the new head and retry. Existing `tip-moved` semantics for local review drift are preserved.',
      zh: '评审/接受的 SHA 与合并时 provider head（或本地分支 tip）不一致。blocker 会同时列出两个 SHA；请推送并重新评审新的 head 后重试。本地评审漂移仍保留原有 `tip-moved` 语义。',
    },
  },
  {
    code: 'protected',
    kinds: ['merge'],
    summary: {
      en: 'GitHub branch protection, required reviews/checks or mergeability rejected the merge. Satisfy the named checks/reviews or relax the rule, then retry; nothing was merged.',
      zh: 'GitHub 分支保护、必需评审/检查或可合并性拒绝了合并。满足所列检查/评审或放宽规则后重试；未发生任何合并。',
    },
  },
  {
    code: 'method-not-allowed',
    kinds: ['merge'],
    summary: {
      en: 'The configured `landing.mergeMethod` (merge/squash/rebase) is not allowed by this repository. Choose a provider-supported method or enable it in repository settings; nothing was merged.',
      zh: '仓库不允许配置的 `landing.mergeMethod`（merge/squash/rebase）。请选择 provider 支持的方法或在仓库设置中启用；未发生任何合并。',
    },
  },
  {
    code: 'pr-closed',
    kinds: ['merge'],
    summary: {
      en: 'The PR was closed without merging. Tower records the closed state and never marks the mission merged or falls back to branch mode. Tower has no method to reopen it or to create a replacement PR for the recorded closed PR: reopen it on GitHub (for example `gh pr reopen <number>`) and run `landing.sync` before retrying, or abandon this mission and plan a new one.',
      zh: 'PR 在未合并的情况下被关闭。Tower 记录 closed 状态，绝不把 mission 标记为 merged，也不回退到 branch 模式。Tower 没有重新打开它或为已记录关闭 PR 创建替代 PR 的方法：请在 GitHub 上重新打开（例如 `gh pr reopen <number>`）并运行 `landing.sync` 后再重试，或放弃此 mission 并规划新的 mission。',
    },
  },
  {
    code: 'forge-intent-pending',
    kinds: ['merge'],
    summary: {
      en: 'Another forge operation (or an unreconciled intent for this mission) is recorded. Run `landing.sync` or the pending operation to reconcile it before starting another forge mutation.',
      zh: '已记录另一个 forge 操作（或本 mission 尚未对账的意图）。请先运行 `landing.sync` 或待处理操作完成对账，再发起新的 forge 变更。',
    },
  },
]

const seen = new Set()
for (const entry of DEFINITIONS) {
  if (!/^[a-z][a-z0-9-]+$/.test(entry.code)) throw new Error(`blocker registry: invalid code "${entry.code}"`)
  if (seen.has(entry.code)) throw new Error(`blocker registry: duplicate code "${entry.code}"`)
  seen.add(entry.code)
  if (!entry.kinds.every((/** @type {string} */ kind) => BLOCKER_KINDS.includes(/** @type {BlockerKind} */ (kind)))) {
    throw new Error(`blocker registry: unknown kind for "${entry.code}"`)
  }
  for (const locale of /** @type {const} */ (['en', 'zh'])) {
    if (typeof entry.summary?.[locale] !== 'string' || entry.summary[locale].trim().length === 0) {
      throw new Error(`blocker registry: "${entry.code}" is missing a ${locale} summary`)
    }
  }
  // F96: every warning row documents its own promotion rule and payload; the
  // generated reference may not reuse another row's narrative.
  if (entry.warningByDefault === true) {
    for (const locale of /** @type {const} */ (['en', 'zh'])) {
      if (typeof entry.warningNote?.[locale] !== 'string' || entry.warningNote[locale].trim().length === 0) {
        throw new Error(`blocker registry: warning row "${entry.code}" is missing a ${locale} warningNote`)
      }
    }
  } else if (entry.warningNote !== undefined) {
    throw new Error(`blocker registry: "${entry.code}" has a warningNote but is not warningByDefault`)
  }
}

/** @type {ReadonlyArray<Readonly<BlockerDefinition>>} */
export const BLOCKER_DEFINITIONS = Object.freeze(
  DEFINITIONS.map((entry) =>
    Object.freeze({
      ...entry,
      kinds: Object.freeze([...entry.kinds]),
      summary: Object.freeze({ en: entry.summary.en, zh: entry.summary.zh }),
      reviewOnly: entry.reviewOnly === true,
      warningByDefault: entry.warningByDefault === true,
      ...(entry.warningNote === undefined
        ? {}
        : { warningNote: Object.freeze({ en: entry.warningNote.en, zh: entry.warningNote.zh }) }),
    }),
  ),
)

/** @type {Readonly<Record<string, Readonly<BlockerDefinition>>>} */
export const BLOCKER_CODES = Object.freeze(
  Object.fromEntries(BLOCKER_DEFINITIONS.map((entry) => [entry.code, entry])),
)

/** @type {ReadonlyArray<string>} */
export const BLOCKER_CODE_VALUES = Object.freeze(BLOCKER_DEFINITIONS.map((entry) => entry.code))

export const BLOCKER_COUNT = BLOCKER_CODE_VALUES.length

/**
 * @param {string} code
 * @returns {boolean}
 */
export function isBlockerCode(code) {
  return Object.prototype.hasOwnProperty.call(BLOCKER_CODES, code)
}

/**
 * The registry entry for a code, or `undefined` for an unknown code.
 * @param {string} code
 * @returns {Readonly<BlockerDefinition> | undefined}
 */
export function blockerEntry(code) {
  return isBlockerCode(code) ? BLOCKER_CODES[code] : undefined
}

/**
 * Fail closed: an emitter that names a code outside the registry gets an
 * `invalid-argument` error naming the registry, not a silently undocumented
 * blocker. Keeping this check at the emitter is what makes the registry
 * load-bearing at runtime, not only in the docs/gate scripts.
 * @param {string} code
 * @returns {string}
 */
export function assertBlockerCode(code) {
  if (!isBlockerCode(code)) {
    throw new TowerToolError('invalid-argument', `unknown blocker code "${code}"`, {
      nextAction: 'add the code to domain/shapes/blockers.js before emitting it',
    })
  }
  return code
}

/**
 * Build one blocker record. This is the only constructor the gate and shapes
 * use, so every emitted code passes the registry check.
 * @param {string} code
 * @param {string} detail
 * @returns {{ code: string, detail: string }}
 */
export function blocker(code, detail) {
  assertBlockerCode(code)
  return { code, detail }
}

/**
 * Registry codes in declaration order for one reference section.
 * @param {BlockerKind} kind
 * @returns {ReadonlyArray<Readonly<BlockerDefinition>>}
 */
export function blockersOfKind(kind) {
  if (!BLOCKER_KINDS.includes(kind)) throw new Error(`blocker registry: unknown kind "${kind}"`)
  return BLOCKER_DEFINITIONS.filter((entry) => entry.kinds.includes(kind))
}

/**
 * Codes that appear in more than one reference section (`worker-busy`).
 * @returns {ReadonlyArray<string>}
 */
export function sharedBlockerCodes() {
  return BLOCKER_DEFINITIONS.filter((entry) => entry.kinds.length > 1).map((entry) => entry.code)
}

/** Codes gated behind `review.mode: required`. */
export const REVIEW_BLOCKER_CODES = Object.freeze(
  BLOCKER_DEFINITIONS.filter((entry) => entry.reviewOnly).map((entry) => entry.code),
)

/** Codes reported as a stable warning by default rather than a blocker. */
export const WARNING_BLOCKER_CODES = Object.freeze(
  BLOCKER_DEFINITIONS.filter((entry) => entry.warningByDefault).map((entry) => entry.code),
)
