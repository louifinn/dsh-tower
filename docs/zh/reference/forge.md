# Tower 自有 forge 与 PR landing（#266，ADR 0020）

[English](../../reference/forge.md) | **简体中文**

Tower 可以在保留与本地 `--no-ff` 合并相同的 review、acceptance、依赖与证据门禁的前提下，通过 pull request 落地 mission。forge 实现位于 Tower 内部（`domain/forge/**`、`adapters/forge-github.js`、`app/forge-*.js`），不依赖实验性 DSH forge 包。**branch landing 仍是默认，forge-by-default 关闭。**

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `forge.provider` | `none` | `none` 保持仅 branch 行为。`github` 启用 Tower GitHub 适配器（有 token 时走 REST，否则走 `gh api` 并使用 gh CLI 自己的认证）。 |
| `forge.remote` | `origin` | PR landing 推送的 git remote。其 URL 必须是无凭据的 GitHub `owner/repo` 地址；携带 userinfo 的 URL 被拒绝且绝不回显。 |
| `landing.default` | `branch` | 对省略 `landing` 的新 mission 应用的仓库默认值。任何 `pr` 默认或显式 PR 选择都会在规划时预先探测，缺前提立即拒绝；既有 mission 保持已存模式。 |
| `landing.mergeMethod` | `merge` | `merge`、`squash` 或 `rebase`，随接受的 head SHA 一起传给 provider。 |

**配置里没有 token/凭据键。** `TOKEN`、`credentials` 之类的键是未知键，以 `config-unknown-key` 拒绝。适配器每次请求按以下顺序解析固定内部凭据引用 `GITHUB_TOKEN`（不是可配置键）：

1. 若可选 Host Cordis 服务可通过 `ctx.get('credentials')` 取得且提供 `resolve` 函数，则调用 `resolve('GITHUB_TOKEN')`。返回的非空字符串 `value` 只用于本次 REST 请求（`Authorization: Bearer`）。若该服务存在但 `resolve` 抛出，本次请求立即以 `unauthenticated` 失败关闭，此时绝不回退到环境变量或 `gh`。
2. 若未取得可用 token（服务在组合时缺席/不可读、没有 `resolve` 函数，或返回 `undefined`/空白值），读取 Host 进程环境变量 `process.env.GITHUB_TOKEN`。测试可注入 `env`；Tower 没有用于 token 或环境变量名的配置键。
3. 若 token 仍为空，探测 `gh auth status`。成功则该次请求走 `gh api`，使用 `gh` CLI 自己的凭据存储；`gh` 二进制缺失或 CLI 认证失败则以 `unauthenticated` 拒绝。

解析出的 token 只用于当次请求，绝不缓存在适配器上。token 绝不写入状态、活动、blocker、argv 或日志；错误文本与 details 经过脱敏（token 形状、Bearer 头、URL userinfo）。

## 每个 mission 的 landing 模式

build 或 artifact mission 可携带 `landing: "branch" | "pr"`。

- `mission.plan` 在省略 `landing` 时应用仓库 `landing.default`；默认 `branch` 且省略时不在 mission 上落字段（legacy 字节形状不变），显式或默认解析为 `pr` 时写入 mission。
- survey 只读取 commit，不能选择 landing 模式。
- `landing` 在 `mission.update`（单条、批量 `missions[]` 与 `tower_script` `mission.update`）上是**仅塔可用的编辑**：worker 在任何 provider/凭据/review 前置探测或写入之前即得到 `not-authorized`，因此不能 `pr → branch` 以放弃 PR 模式强制审查，也不能 `branch → pr` 以强制后续 review/forge/push。
- `mission.update({ missionId, landing })` 只能在 mission 尚未进行时修改：`planned`、`paused`、`blocked`，且必须在记录任何 PR 身份或 forge intent 之前。`active`、`completed`、`merged`、`abandoned` 以 `invalid-transition` 拒绝。切到 `pr` 与规划运行相同前置探测；显式切回 `branch` 是人为选择，绝不自动回退。
- 构建 mission 的 PR 模式始终要求 Tower review gate，即使 `review.mode` 为 `optional`。`review.mode:off` 或 `reviewPolicy:"none"` 无法满足 review 时，规划/修改到 `pr` 预先拒绝；合并门禁强制 PR head 上有 `clean` + `merge` 的 review。artifact mission 保持绑定同一 head SHA 的人类 acceptance 门禁。

缺少 provider、remote、适配器、凭据（`unauthenticated` 类）或 review gate 时以前置错误码 `forge-unavailable` 拒绝，不写入任何 mission、intent 或 PR 身份。对 `mission.plan`，当失败集合**仅包含** `kind:"forge"` 问题时抛出 `forge-unavailable`，同时保留全部聚合问题、每条问题的 forge `class`/`code` 与 `nextAction`；错误的 `details.class` 即该 forge 类（如 `unauthenticated`、`unreachable`，普通前提缺失为 `forge-unavailable`）。若计划还包含非 forge 问题，则保持聚合的 `invalid-argument` 错误，但 forge 问题行及其 class 仍保留在 `details.problems` 中。`mission.update`/`mission.updateMany` 切到 `pr` 直接使用 `forge-unavailable`；worker 的 landing 编辑更早以 `not-authorized` 拒绝。

## 仅通过 `tower_script` 方法暴露

没有专用 forge/landing 工具。单一 ACL 矩阵暴露：

| 方法 | 访问/角色 | 行为 |
|---|---|---|
| `tower.landing.status({ missionId })` | `read`，所有角色 | 纯持久状态读取：landing 模式、PR 身份 `{provider, repo, number, url, headSha, baseRef}`、checks、stale 记录、landing origin、merged commit 与待决 intent；从不调用 provider 或读取凭据。 |
| `tower.landing.open({ missionId, title?, body? })` | `action`，仅塔 | 幂等 push + find-or-create PR。 |
| `tower.landing.sync({ missionId })` | `action`，仅塔 | 从 provider 刷新 PR：checks/head、外部或人工合并、关闭、移动的 head；若 merge intent 对应的 provider 观察仍为 open 则清除该 intent。 |
| `tower.landing.land({ missionId })` | `action`，仅塔 | 共享 Tower 门禁 + head-SHA 保护的 provider 合并；branch 模式 mission 请用 `mission.merge`。 |
| `tower.mission.merge({ missionId })` | 既有 `mission.merge` | PR 模式 mission 路由到同一 landing 用例，并运行在既有持久 `merge` job 中（默认异步，`async:false` 同步），通知/唤醒语义不变。 |

`landing.status` 是纯读取；三个动作同步。默认异步仍只有 `verify.run`、`test.run`、`mission.complete`、`mission.merge`；landing 方法不接受 `async` 或 `repoRoot`。调度器 `autoMerge` 调用同一内部 merge 用例，绝不绕过门禁；`landing.land` 与 `mission.merge` 一样经过 plan auto-review 门禁。landing 动作的实际状态变更仍是显式手动操作，走单一 revision/CAS 状态锁。

## 身份、写前意图与幂等

schema v5 上的可选增字段（无迁移，旧文档原样加载）：`mission.landing`、`mission.pr`、`mission.landingOrigin`（`pr-tower` 或 `pr-external`）、根 `forgeIntent` 与 `forgeSeq`。PR URL 必须是匹配 `repo`/`number` 的无凭据 `https://github.com/<repo>/pull/<n>`；SHA 为 40 位小写十六进制；分支 ref 经验证。

**打开 PR。** 前置检查后，在仓库 git 互斥锁与短状态锁内先写 `forgeIntent {op:"open"}`，然后才 push 或调用 provider。已有 intent 时先 `findByHead`，再用 `ls-remote` 判断远端分支是否已在记录的 tip 上；远端分支移动以 `stale-head` 拒绝（绝不 force-push），本地 tip 移动不静默推送。仅远端分支不存在时 push，然后 `createChangeRequest`；创建冲突（`already exists`）或丢失响应通过 `findByHead` 对账后再决定，绝不盲目重建。成功后在同一个状态写入中保存校验后的身份、清除 intent 并发出 `tower.mission.pr-opened`。仓库级 git 互斥锁串行化 forge 变更，因此并发调用只产生一个 PR。

**刷新已打开的 PR（`landing.open`）。** 已打开于提交 A 的 PR 可以在不离开 Tower、不重建 PR 的情况下更新到新的 mission tip B：

- 先观察已记录的 PR。若已 **merged 或 closed**，Tower 对账该终态（按 landing origin 记录 merged，或返回 closed/`pr-closed` 拒绝），且**绝不 push**。
- 对 open PR，保留同一身份/number/URL，并用 `ls-remote` 比较本地 mission tip 与远端分支 head。若远端已在本地 tip，则不 push：观察未变化时是真正的幂等 no-op（不写状态、不发新事件）；provider 观察发生变化时对账入状态。
- push 前先确认本地 tip **是**远端 head 的后代（`git merge-base --is-ancestor`）。本地领先时执行普通**非强制** push，再次读取 provider 观察并在短状态锁内对账进 `mission.pr`（PR number 不变，不再发 `pr-opened`）。checks/head 更新并保留 `acceptedHeadOf` 语义：之前在 A 接受的 review/acceptance 仍是 accepted head，因此新的 tip B 记为 stale `{acceptedSha: A, landedSha: B}`，并对该对发出一次 `tower.mission.pr-stale`。
- 刷新**不会**绕过合并门禁：在 B 获得干净 review 之前，`landing.land`/`mission.merge` 以 `stale-head` 拒绝（本地评审漂移时同时保留 `tip-moved`）；B 获得干净 review 后 accepted head 变为 B，stale 清除，head-SHA 保护的合并发送 `expectedHeadSha: B`。
- 若远端领先/分叉（或其 commit 不在本地对象库中，无法证明祖先关系），`landing.open` 不 push，并返回可操作的**可重试** `stale-head` blocker，同时命名两个完整 SHA（`details {localTip, remoteSha, acceptedSha: localTip, landedSha: remoteSha, retryable: true}`）。若远端在检查与 push 之间移动导致非强制 push 因 non-fast-forward 被拒，Tower 重新读取远端 head，命名实际竞速 SHA 并返回同样的拒绝。所有拒绝情形都不修改状态、活动或远端 ref；请先在本地对账远端提交（例如 rebase/merge 并重新 review），再重试 `landing.open`。
- 若已记录的 PR 为 open 但其**远端 head ref 缺失**，`landing.open` 返回可重试的 `stale-head` blocker（`details {localTip, remoteSha: null, acceptedSha: localTip, landedSha: null, retryable: true}`），命名本地 tip 与缺失的远端分支；不运行祖先探测、不 push/重建分支、观察后不再刷新 provider 状态，且不修改状态、活动或远端 ref。请在该刷新之外恢复缺失的远端分支（或以其他方式对账），再重试 `landing.open`。
- 若该 mission 有 pending merge intent，`landing.open` 以 `forge-intent-pending` 拒绝，避免 head 刷新与未对账的合并状态竞态。

**合并 PR。** 先对账待决 intent：provider 已 merged 则记录落地；仍 open 说明上次未落地，清除 intent 后才以新的 head 保护重试。读取 readiness（只对瞬态 `unreachable` 读取做有界重试），并用 PR 语义运行 Tower 门禁：完成/任务/blocker、scope、依赖、测试门禁、绑定本地分支 tip 的 review 或 acceptance；`base-wrong-branch`、`base-dirty`、`stale-base` 等本地目标检查仅属于本地合并路径。head-SHA 守卫要求接受的 SHA（最新 review 的 reviewedCommit 或 artifact acceptance tip，否则记录的 PR head）等于 provider head；移动时返回 code/class 为 `stale-head` 的 blocker，detail 与 `details {acceptedSha, landedSha}` 同时列出两个完整 SHA，记录 `mission.pr.stale`，并对每个 accepted/landed 对只发出一次 `tower.mission.pr-stale`。本地分支在 review 后移动仍发出原有 `tip-moved` blocker；两者可同时出现。readiness 映射为 `protected`：draft、未满足的必需 review/check（`blocked`）、`behind`、冲突或 `mergeReady !== true`，携带 checks 计数/原因与 remedy，且不调用 merge。配置方法不在仓库支持列表时返回 `method-not-allowed` 并列出可用方法。随后在短状态锁中写入 `forgeIntent {op:"merge", expectedHeadSha, method, prNumber}` 与刷新的 checks，再调用 `merge({repo, number, method, headSha})`，映射 GitHub 的 `merge`/`squash`/`rebase`。provider 返回的 landed commit 写入 `mission.mergedCommit` 与 `mission.pr.mergedCommit`（squash/rebase 与 reviewed head 不同），同时记录 `landingOrigin:"pr-tower"`、`status:"merged"`，清除 intent，只发一次 `tower.mission.pr-merged`。再次调用返回 `alreadyMerged`，不重复调用 provider。intent 写入是对评估门禁与 provider 观察时所在状态 revision 的 compare-and-set：若期间状态已推进（例如迟到的 review、hold 或 blocker 落地），Tower 不记录 intent、绝不用旧门禁调用 `provider.merge`，并返回可重试的 `stale-base` blocker，同时命名两个 revision（`details {expectedRevision, actualRevision, retryable}`）；下一次调用从最新状态重新评估完整门禁与 provider 观察。

**未知结果与失败。** `unreachable`（网络、5xx、有界重试后的限流、畸形 merge 响应）：变更调用保留 `forgeIntent`；下次 `landing.sync` 或 merge 先读取 provider，已合并则直接记录 `pr-tower` 不再提交，仍 open 则先对账清除 intent 再允许显式重试；create/merge 绝不盲目重发。`unauthenticated`、`protected`、`method-not-allowed`、`stale-head` 是确定性拒绝：清除 intent、绝不标记 merged，并返回带 remedy 的 blocker；stale-head 响应后刷新 readiness 命名实际 landed SHA 并记录 stale 事件。**未合并即关闭的 PR** 如实对账为 `pr.state:"closed"`、清除 intent、发出一次 `tower.mission.pr-closed` 并返回 `pr-closed` blocker；mission **不会**被标记 merged，也不回退到 branch。Tower 不提供重新打开方法，`landing.open` 也拒绝替换或推送这个已记录的关闭 PR；受支持的恢复方式是在 GitHub 上重新打开该 PR（例如 `gh pr reopen <number>`）并运行 `landing.sync` 后再重试，或放弃此 mission 并规划新的 mission。**外部/人工合并**：`landing.sync`（或 merge 调用）在无 Tower merge intent 时看到 `merged`，记录 provider commit 与 `mergedBy`、`landingOrigin:"pr-external"`，清除 forge/本地 merge intent，只发一次 `tower.mission.pr-merged` 并标记 merged；后续 sync/merge 返回 `alreadyMerged`，绝不双重合并。

## 事件与可观测性

自动事件（有限目录，每个事件一条持久通知加一次尽力唤醒，按关系路由给塔）：`tower.mission.pr-opened`、`tower.mission.pr-merged`、`tower.mission.pr-stale`、`tower.mission.pr-closed`。去重键使用 PR 身份（opened/merged/closed）或 accepted+landed SHA 对（stale）；没有通用 PR 流。合并写入后仍发出领域 `tower.mission.merged`。

`landing.status`、mission 详情/状态/看板摘要携带 `landing`、`landingOrigin` 与公开 PR 视图（身份、head、checks、stale、merged commit）。`repo.doctor` 仅在 forge/PR 状态活跃时增加 `forge` 行，并始终返回 `forge {provider, remote, defaultLanding, mergeMethod, active, recordedPrs, openPrs, unbound[], externallyMerged[], movedHead[], pendingIntent}`。`docs/reference/deny.md` 说明与实验性原始 forge 插件的关系：Tower 拥有带门禁的路径；foreign 插件仅被报告（warn+allow）且绝不静默禁用，Tower PR 运行期间请保持其未挂载或一次只走一条路径。

## 提供商端口与 GitHub 适配器

端口方法：`capabilities`、`findByHead`、`getChangeRequest`、`readiness`、`diff`、`fileText`、`createChangeRequest`、`updateChangeRequest`、`closeChangeRequest`、`submitReview`、`merge`。测试通过 `tower.deps.forge` 或 `options.forge` 注入 fake provider；branch 模式从不接触它。真实推送认证依赖 git credential helper 或 `gh` 认证；`tests/forge-github-adapter.test.mjs` 中可选 live smoke 仅在 `TOWER_FORGE_LIVE` 恰为 `1` 且已设置 `GITHUB_TOKEN` 时启用（否则干净跳过），启用后必须提供并通过断言 `TOWER_FORGE_LIVE_REPO=owner/repo`（只读调用）；fake-remote 端到端套件不访问网络。

## 当前边界（未验证/未实现）

- 只实现了 GitHub 适配器；其他 provider 未实现。
- 默认行保留 `gh api`/REST 的 PR/check/repo 读取与 merge/review 路径；真实 GitHub 上分支保护、rulesets 与必需 checks 的完整组合仅通过分类单测覆盖，尚无真实网络端到端验证。
- 关闭且未合并的 PR 按现实对账为 closed + `pr-closed` blocker，不伪造 merged；ADR 0020 中“closed 即标记 merged”的简写按“已合并而关闭”的 PR 处理。
- 不自动 push review 之后的新本地提交，不自动标记 draft PR ready；不实现其他 provider，也不以 provider 侧 review submission 替代 Tower 门禁（Tower 仍以本地 `review.submit` 为准）。
- 实验性原始 forge 插件不会被自动停用。
