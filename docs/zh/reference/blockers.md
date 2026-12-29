# blocker 与失败码

> 由 `npm run docs:generate:blockers` 从 `domain/shapes/blockers.js` 生成，请勿手工编辑。

[English](../../reference/blockers.md) | **简体中文**

在 `tower_script` 内调用 `tower.mission.preflight({ missionId })` 返回 `{ok:false, blockers:[{code, detail}]}`。`tower.mission.merge` 与 `tower.mission.rebase`
在操作失败时返回相同结构。code 稳定；detail 面向人。下表共定义 49 个稳定 blocker/failure code。

`survey-stale` 比较特殊：默认只是 `plan`/`preflight` 的稳定警告；当 `gates.requireFreshSurvey` 为 `true` 时才会
变成合并 blocker。其警告对象带有 `{code, missionId, depId, readCommit, baseCommit, message}`，调用方无需解析散文即可处理。

`broad-scope` 只出现在 `tower.mission.plan`：它是一个非阻塞的 `warnings[]` 条目，永远不会成为合并 blocker。
其警告对象带有 `{code, missionId, missionIds, message}`，调用方无需解析散文即可处理。

下列审查 blocker（`no-review`, `review-mission-mismatch`, `not-clean`, `findings-open`, `review-hold`, `review-not-approved`, `tip-moved`, `review-exemption-invalid`）只在 `review.mode` 为 `required`
时产生。`off` 或 `optional` 不会产生审查 blocker；`off` 还会省略 `tower.review.submit` facade 绑定并拒绝 reviewer spawn。

## 门禁 blocker（33 个）

| Code | 含义 / 下一步 |
|---|---|
| `mission-missing` | 未知 mission id。用 `tower.repo.doctor` 的 view: status 查看。 |
| `mission-not-completed` | mission 不是 `completed`；只有 `completed`（可进入 preflight/合并）的 mission 才能合并。 |
| `tasks-open` | 仍有未完成任务；worker 必须先完成，或带理由 `taskDrop`。 |
| `tasks-in-progress` | 有任务处于 `in_progress`；完成前先用 `taskDone` 完成它，或用 `taskStop` 退回 `open`。 |
| `blockers-present` | mission 仍有 blocker；解决后清除。 |
| `no-check-evidence` | 启用了 `gates.requireChecks` 且完成报告没有 `checks`。把 completed mission 退回 `active`，带 checks 重新调用 `tower.mission.complete`，然后重新审查。 |
| `branch-missing` | 还没有 worktree/分支：先 spawn worker。 |
| `stale-base` | 分支不包含基线 tip：执行 `tower.mission.rebase`。若基线已包含分支 tip（`details.landed:true`），工作已落地、只缺记录——改调 `tower.mission.merge({ missionId, record: { reason, commits } })`；`tower.mission.rebase` 只会回答 `alreadyMerged`。 |
| `out-of-scope` | 改动文件超出 mission scope；有意为之就扩大 scope，否则回退。在大小写敏感的检出上，仅大小写不同的路径仍会被拒绝，detail 会指出折叠大小写后本可匹配的 scope 条目。 |
| `base-dirty` | 主检出存在未提交改动，合并会覆盖它们。 |
| `deps-unmerged` | 依赖 mission 尚未满足：build 依赖须 `merged`/`abandoned`；survey 依赖在 `completed` 即视为满足（含归档记录）。 |
| `survey-stale` | build 依赖的 survey 的 `readCommit` 不是 build base 的祖先或同一提交。默认只是 `plan`/`preflight` 的 `warnings[]` 条目；`gates.requireFreshSurvey:true` 时同一 code 阻止合并。针对当前 base 重新规划 survey，或记录为何该读取仍然有效。 |
| `broad-scope` | 规划阶段的排序提示，不是门禁判定：某个 mission 声明整个仓库（`**`），而另一个拥有路径的 mission 仍处于 planned 或 active，之后的规划编辑或扩大就会与它重叠。默认只是 `tower.mission.plan` 返回的非阻塞 `warnings[]` 条目；与 `survey-stale` 不同，它永远不会成为合并 blocker，其对象带有 `{code, missionId, missionIds, message}`。把 release 准备 mission 放到最后规划，或在其他 mission 扩大前将它 defer 或暂停。 |
| `no-review` | `review.mode:required` 且分支上没有审查：spawn reviewer（或关闭审查门禁）。 |
| `review-mission-mismatch` | `review.mode:required` 且最新审查属于另一个 mission。 |
| `not-clean` | `review.mode:required` 且最新审查是 `p1-Nitems`/`p2-Nitems`；需要再来一轮（同一轮的各 route 结论会追加记录，不会让状态反复翻转）。 |
| `findings-open` | `review.mode:required` 且最新审查在被审查的 tip 上留下一个或多个 p1 finding；detail 会列出这些 id。修复后记录一轮后续审查，用 `status:"fixed"` 逐个关闭（或 `wontfix` 加 note）。 |
| `review-hold` | `review.mode:required` 且最新审查建议 hold；必须由后续的干净审查取代。 |
| `review-not-approved` | `review.mode:required` 且最新干净审查给出的是 `fix-then-merge` 或 `hold`；只有 `merge` 才算批准。 |
| `tip-moved` | `review.mode:required` 且审查之后分支发生变化；重新审查（或使用干净 rebase 的免审豁免）。 |
| `acceptance-missing` | artifact mission 只有在人类接受整个已提交 tip 后才能合并。记录接受（tower.mission.accept({ missionId })）；任何 agent 不能自批，也不会自动接受。 |
| `acceptance-stale` | 人类接受绑定的是旧 tip：新提交或 rebase 移动了分支。需要人类重新接受新 tip；门禁会给出已接受的 sha 和当前 sha。 |
| `worker-busy` | 该 mission 的 roster agent 正在运行；等待或让其退役。 |
| `worker-status-unknown` | 父目录不可用，无法证明 live roster agent 已停止；等目录恢复后重试，或用 `tower.repo.adopt({ retireUnreadable: true, confirm: "RETIRE_UNREADABLE_CATALOG" })`（单行可用 `retireUnreadable:"<name>"`）retire 该行，不要手工修改 state.json。 |
| `base-wrong-branch` | 主检出不在记录的基线分支上。 |
| `branch-owned-by-closed-missions` | mission 已 merged/abandoned；用新标题重新 plan。 |
| `worker-stale` | 该 mission 的 roster worker 超过 `spawn.staleMs` 没有目录活动；合并前 adopt（只有确实还在运行时才 interrupt）。 |
| `worker-died` | mission 的唯一 worker 以终态死亡，而 mission 仍为 `active`；blocker 详情给出死因、attempt id 和补救：生成替代 worker（记录替代者会清除此 blocker），或用 `tower.mission.update({ missionId, clearBlockers: true })` 手动清除。 |
| `tests-missing` | 启用了 `gates.requireTests` 且没有针对当前分支 tip 的通过测试回执；运行 `tower.test.run` 或 `tower.mission.complete`。 |
| `tests-failed` | 最新测试发现回执失败，或不满足 minCount/required 检查。修复测试并重跑。 |
| `review-exemption-invalid` | `review.mode:required` 且 mission 请求 `reviewPolicy:"none"`，但 `gates.allowReviewExemption` 关闭（或缺少理由）。 |
| `merge-intent-pending` | 崩溃/失败前记录了合并意图；先运行 `tower.mission.merge` 对账，再进行其他门禁。 |
| `plan-attempt-fenced` | 该 plan 节点的 worker attempt 已被持久 fence：在 Host 取消之前已撤销写入权，迟到输出不能授权 review、acceptance 或 merge。节点保持 terminating/draining 且禁止替换，直到 agent.confirmStop 记录与该 attempt 绑定的全新权威 Host 证据证明旧执行已停止或无法继续写入；确认后才可启动新的 attempt（新 id）。 |

## 合并失败（15 个）

| Code | 含义 / 下一步 |
|---|---|
| `merge-conflict` | 真实的 index 冲突；mission 变为 `blocked`。解决后把 mission 恢复为 `active`/`completed`，再重试。 |
| `merge-hook-failed` | 在产生提交之前钩子/进程失败；仓库已恢复，mission 保持 `completed`。重试；`timeout: true` 表示 git 进程超时，慢钩子请调大 `timeoutMs`。 |
| `merge-shape` | Git 产生了意外的合并父提交；检查仓库，不要强推。 |
| `batch-invalid` | batch id/成员/回执/检查引用无效，或 close 证据不完整。 |
| `plan-attempt-fenced` | 该 plan 节点的 worker attempt 已被持久 fence：在 Host 取消之前已撤销写入权，迟到输出不能授权 review、acceptance 或 merge。节点保持 terminating/draining 且禁止替换，直到 agent.confirmStop 记录与该 attempt 绑定的全新权威 Host 证据证明旧执行已停止或无法继续写入；确认后才可启动新的 attempt（新 id）。 |
| `review-stale` | 已审查的提交包含在基线中，但分支 tip 不在：分支被部分合入或移动过。重新审查或手工修复分支；`tower.mission.merge` 不会强制合并。 |
| `landed-unrecorded` | 工作已在基线中，但仅凭审查无法完成记录对账：最新审查不是 clean（因为控制塔在此后自行修复了它的发现），或工作以 cherry-pick 方式落地使分支 tip 不再是祖先。用 `tower.mission.merge({ missionId, record: { reason, commits } })` 说明谁解决了什么即可记录；该调用只对已落地的提交写 `merged`。 |
| `forge-unavailable` | 请求了 PR landing，但前置条件缺失或不一致（forge provider/remote/config、凭据接缝、PR 身份或 Tower review gate）。请补齐配置或明确选择 `landing: "branch"`；Tower 不会自动回退。 |
| `unauthenticated` | forge 凭据缺失、被拒绝或权限不足。请通过 DSH credential seam 配置 token 或执行 `gh auth login` 后重试；token 不会被保存或记录。 |
| `unreachable` | forge provider 或网络不可达、被限流，或上一次变更调用结果未知。重新运行 `landing.sync` 或同一调用：已记录的意图会先与 provider 对账，再决定是否重试。 |
| `stale-head` | 评审/接受的 SHA 与合并时 provider head（或本地分支 tip）不一致。blocker 会同时列出两个 SHA；请推送并重新评审新的 head 后重试。本地评审漂移仍保留原有 `tip-moved` 语义。 |
| `protected` | GitHub 分支保护、必需评审/检查或可合并性拒绝了合并。满足所列检查/评审或放宽规则后重试；未发生任何合并。 |
| `method-not-allowed` | 仓库不允许配置的 `landing.mergeMethod`（merge/squash/rebase）。请选择 provider 支持的方法或在仓库设置中启用；未发生任何合并。 |
| `pr-closed` | PR 在未合并的情况下被关闭。Tower 记录 closed 状态，绝不把 mission 标记为 merged，也不回退到 branch 模式。Tower 没有重新打开它或为已记录关闭 PR 创建替代 PR 的方法：请在 GitHub 上重新打开（例如 `gh pr reopen <number>`）并运行 `landing.sync` 后再重试，或放弃此 mission 并规划新的 mission。 |
| `forge-intent-pending` | 已记录另一个 forge 操作（或本 mission 尚未对账的意图）。请先运行 `landing.sync` 或待处理操作完成对账，再发起新的 forge 变更。 |

已经落地的合并不是 blocker：`tower.mission.merge` 会记录它（`reconciled`、`alreadyLanded`），或从失败调用中恢复
（`recoveredFromFailure`、`warnings`）。

## rebase 失败（3 个；`worker-busy`, `plan-attempt-fenced` 与门禁共用）

| Code | 含义 / 下一步 |
|---|---|
| `worktree-dirty` | 提交或丢弃 worktree 改动后重试。 |
| `rebase-conflict` | 真实冲突；mission 变为 `blocked`。手工解决后把 mission 恢复为 `active`，再重试。 |
| `worker-busy` | 该 mission 的 roster agent 正在运行；等待或让其退役。 |

分支已包含在基线中时，`tower.mission.rebase` 返回 `alreadyMerged: true`；此时调用 `tower.mission.merge` 记录这次
已落地的合并。

稳定的 blocker code 共 49 个（33 个门禁 + 14 个合并失败 + 2 个 rebase 专属；`worker-busy`, `plan-attempt-fenced` 与门禁共用）。
