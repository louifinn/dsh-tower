# 自主 mission-DAG 调度器与计划自动审查

[English](../../reference/scheduler.md) | **简体中文**

状态：随 3.0.0-rc.1 预发布交付（#263、#267、ADR 0018、ADR 0021，在 2.16.0 基线的 3.0.0 开发期间实现，并包含 R424/R425 加固轮）。
所有模型可见操作都是 `tower_script` 的 `resource.verb` 方法；没有专用调度器/计划/审查工具，
也没有 `tower_wait` 或轮询原语。引擎直接调用内部 Tower 服务，绝不经过 `tower_script`。

## 可用方法（仅 `tower_script`）

| 方法 | 访问/角色 | 说明 |
|---|---|---|
| `mission.planDag({ offset?, limit?, includeGraph? })` | 读取；所有角色 | 纯有界读取计划修订、图 `{nodes, edges}`、ready/blocked/running/queue、attempt 计数、needs-human 队列、holds 与计划审查状态。默认页 50，最多 200 个节点，报告 `total`/`truncated`。 |
| `mission.schedulerStatus({})` | 读取；所有角色 | 不含图分页的紧凑调度器状态。 |
| `mission.hotEdit({ expectedRevision, operations, note? })` | admin；仅控制塔 | 带 `expectedRevision` CAS 的一次原子计划修订事务。 |
| `mission.pauseScheduler({ reason? })` | admin；仅控制塔 | 暂停自动推进；不会杀死已运行 worker。 |
| `mission.resumeScheduler({ note? })` | admin；仅控制塔 | 恢复自动推进；已暂停节点仍需显式 hot-edit resume。 |
| `mission.requestPlanReview({ expectedRevision? })` | action；仅控制塔 | 启用时为当前修订显式待审/重新请求审查；绝不覆盖人类决定。 |
| `mission.revisePlan({ expectedRevision?, edits?, opinion? })` | action；仅控制塔，**人类门禁** | 通过 Host `userQuestions` 收集人类 pass / revise / reject 决定，详见下文。 |
| `agent.returnForRetry({ attemptId, reason, callRef? })` | admin；仅控制塔 | #450：对被扣留的手动 plan attempt（已开始执行后 failed/interrupted/cancelled 的终态，或已 confirmed-stop 的 fenced）显式记录退回重试审计并释放手动所有权，交回普通调度器依赖/门禁/暂停/容量策略决定后续；本身不启动、不绕过任何门禁、不复用旧 attempt id 或证据。 |
| `agent.releaseWithoutRetry({ attemptId, reason, callRef? })` | admin；仅控制塔 | #450：显式“不重试”释放：记录审计并释放手动所有权，把 active/planned 节点停泊为 paused 供后续规划或 abandon；绝不触发重试、调度、完成或门禁变更，且跨 tick/resume/reopen 保持不可自动重试。 |
| `agent.releaseOwnership({ attemptId, reason, callRef? })` | admin；仅控制塔 | #450：仅释放所有权标签的通用控制；记录审计后只改 attempt 所有权，节点生命周期、任务、计划修订/内容、暂停/blocker 门禁、证据与 worktree 保持不变；永不自动重试/调度，跨 resume/tick/reopen 有效。 |

现有门禁与手动动作（`agent.spawn`、`mission.merge`、`mission.complete`、`review.submit`、
`mission.accept`、`repo.teardown`）契约不变，与调度器共享同一 `state.json`、计划修订和门禁；
调度器启用时它们是显式手动/覆盖路径，不能重复 spawn 或绕过门禁。

`tower.plan.revised` 与 `tower.plan.reviewed` 是进程内领域事件；持久自动事件新增
`plan.review.verdict` 与 `scheduler.attention`（最终自动事件目录为 9 个来源 / 16 个具名类型，进程内事件共 28 个）。
计划修订不对自身发自动通知，避免唤醒循环。`tower.plan.reviewed` 由提交 `pass`/`needs-human` 结论的
审查轮次、以及人类 pass/reject 决定发出（可带 `decision` 与解析后的 `reviewerRoute` 载荷字段）；
人类 revise 是计划编辑，只发 `tower.plan.revised`，绝不伪造 verdict。

## 配置键（最终表面：78 个配置键 / 24 个 section；以下为 scheduler 与 plan.autoReview 设置）

- `scheduler.enabled`（默认 `true`）：内部服务自动推进；`false` 只关自动推进，手动 facade 路径保留。
- `scheduler.autoMerge`（默认 `false`）：显式选择后，在既有合并门禁已全部通过时调用内部 merge；
  默认 `false` 仅以 `merge-awaiting-human` 暴露；任何情况下都不绕过 review/acceptance/blocker/测试/基线门禁。
- `scheduler.fallbackIntervalMs`（默认 `30000`，1000–3600000）：Host 内部有界兜底定时器，不是模型可见等待接口。
- `plan.autoReview.enabled`（默认 `false`）：关闭时计划和 spawn 行为完全不变（无待审、门禁、审查轮次或审查事件）。
- `plan.autoReview.reviewerPreset`（默认 `tower-reviewer`）：必须解析为已验证的内置只读 Tower 审查者组合。
  Host 0.4.0-rc.1 的 `agentPresets.list()` 仍只暴露 `{id,name?,description?,order?,broken?}`（没有工具、
  权限或只读元数据），因此任意/自定义 preset 无法证明只读，必须拒绝。活跃的
  `agentPresets.compositionInventory()` 行必须包含启用的 `dsh-tower/reviewer`（安装只读工具 allow-list）
  且只含已审查的只读文件工具模块。缺失/损坏/不可读/含额外模块的定义失败关闭为 `needs-human`。
- `plan.autoReview.reviewerModel`（默认 `""`）：启用自动审查时**必须显式配置**为 `spawn.models` 别名。
  空、`"inherit"`、未知别名、或与存活控制塔/规划者路由相同的路由都失败关闭为 `needs-human`；
  绝不回退到 `spawn.defaults.reviewer` 或父路由。先对照存活属主 Agent（`model.current()`，回退 `options`）
  检查计划路由，激活后再从 `ctx.get('agents')` 读取真实存活审查者 child 的解析路由：必须等于计划路由且
  不同于属主路由，否则 dispose 激活并以 `reviewer-route-unverified`/`reviewer-route-not-distinct` 失败关闭。
  真实 `{provider, model, reasoningEffort?}` 记录在审查行的 `reviewerRoute`、`plan.review.reviewerRoute`
  与 `tower.plan.reviewed` 载荷上，不只是别名。
- `plan.autoReview.maxRounds`（默认 3，范围 1–10）：一次人类引导审查循环的总轮次上限。
- `plan.autoReview.timeoutMs`（默认 `120000`）：单轮超时；超时失败关闭。
- `plan.autoReview.onReviewerError`（仅 `needs-human`）：错误、超时、畸形/拒绝/截断输出、缺失/含糊审查者配置都失败关闭。

表面基线：scheduler 与 plan.autoReview 共新增四个调优键、两个 section（该步为 74 个配置键 / 22 个 section）；随后 forge/landing 的键使 3.0.0-rc.1 最终表面为 **78 个配置键 / 24 个 section**，3 个工具与 12 个可见组件不变。
`scripts/component-surface.json`、`scripts/surface-baseline.json`、生成参考与 `scripts/pack-manifest.txt` 同步更新。

## 持久状态（schema v5 上的可选增量）

`state.json` 仍是唯一事实来源，新增可选根键由 `domain/state/schema.js` 与 `domain/plan/state.js` 校验：

- `plan`: `{ revision, graph: { nodes, edges }, editSeq, reviewSeq, reviews[], review, digest, updatedAt }`；
  节点含 `{id,title,kind,status,deps,priority,deferred,paused,addedBy}`；边为每个依赖 `{from,to}`。
  上限：200 节点、1000 边、保留 50 条审查记录。
- `scheduler`: `{ workflow: { status: idle|active|paused|completed, startedAt, pausedAt, pauseReason,
  campaignRevision }, ready[], blocked[], running[], queue[], attempts[], pending[], holds[],
  needsHuman[], attentionKeys[], lastDecision, decisions[], tickSeq, updatedAt }`。上限：64 队列项、
  200 条 attempt 摘要、50 条 needs-human、20 条决策、200 条 hold（每个计划节点保留最新一条）、
  100 个 attention key、200 条 running 行、264 条 pending 意图。

`planStateError` 校验 `holds`（missionId/kind/reason/时间戳/planRevision/digest）、`decisions`
（时间戳/修订/tickSeq、actions/ready/blocked/running 列表、summary、queueDepth）、`attentionKeys`
（非空有界字符串）、`pending`（唯一 actionId、kind、missionId、planRevision、createdAt、role、digest、
claimedAt、deferredAt）、`running`（missionId、role、phase、关联 state attempt）、`attempts`、`needsHuman`、
`queue`，以及计划审查 `humanRequest` 与其 `autoOpen`/`lastAnswer` 对话框元数据的形状与边界；
畸形落盘状态会被拒绝而非静默接受。

旧 state 不含这两个键仍有效，读作计划修订 0 且调度器 idle；没有 plan 记录的旧状态不会被 tick 自动 spawn。
首次 `mission.plan`（或首次 hot edit）初始化计划修订 1+ 并激活工作流。无需 schema 版本升级或迁移命令。

`plan.digest` 是计划承载字段（title、kind、scope、任务文本、deps、context、references、policy、
artifacts、deferred）的确定性摘要——不含运行生命周期 status，因此 spawn/working/merge 不会使通过失效。
通过结果绑定 `{revision, digest}`。hot edit 增加修订号；旧式 `mission.update` 若不增加修订号却改动计划承载
内容，则通过结果按摘要 stale，并强制一轮新的有界审查。

## 计划修订与 hot edit

`mission.plan` 创建修订 1；每次 `mission.hotEdit` 或人类 revise 是一个事务，修订号恰好 +1，并只做一次
state 写入。`expectedRevision` 为 compare-and-set：不匹配时以 `plan-revision-conflict` 拒绝并报告
`{expectedRevision, currentRevision}`，不写任何内容。并发编辑由 state 锁串行化，失败者观察到冲突。

操作（每事务 1–32 个，按序原子应用）：`add`（计划字段 + 可选 `priority` 0–9，hot-edit 新增默认 1）、
`remove`、`rewire`、`retitle`、`retask`（`tasks?/context?/scope?`）、`pause`（`cause?`）、`resume`、
`defer`、`annotate`。事务顶层 `note?` 记入活动日志。拒绝使用稳定错误码 `plan-edit-refused`，消息和
`details` 点名原因与冲突邻居/依赖者/循环；调用方状态与修订号不变。

原子校验：依赖存在仅允许**存活的现存 mission 加已归档终态 id**（同一事务中移除的 mission 立即从存活
依赖集合删除，因此后续 `add`/`rewire` 不能依赖它）、无自依赖与无环、scope 排序（重叠的开放
owning-path mission 必须由依赖路径排序，否则点名双方拒绝）、边界，以及可编辑矩阵：

| mission 状态 | 允许的编辑 |
|---|---|
| `planned`、`paused`、`blocked` | 完全可编辑：add/remove（无依赖者时）、rewire、retitle、retask、pause、resume、defer、annotate。删除会点名依赖者。 |
| `active`（进行中） | 图结构不可改。仅允许 annotate、以及只改变节点调度暂停标志的 pause/resume——绝不杀死或遗弃运行中 worker，mission 状态/pauseCause 不变；interrupt 仍是独立的显式控制。 |
| `completed` | 保留历史：仅允许 annotate 与追加任务（已有任务文本必须是未变前缀）；禁止 rewire、retitle、scope/context 变更、pause、remove。唯一例外：该 mission 存在持久调度 hold（例如审查者失败/死亡或 merge 被拒）时，显式 `resume` 可释放 hold，不改变 completed 状态、历史或验收；没有 hold 的 completed mission 拒绝 resume。 |
| `merged`、`abandoned` | 终态不可变（连 annotate 也拒绝）。 |

未解决的 legacy active-unowned plan 节点（原始 `active`、无持久 attempt）仍属于进行中不可改：
内容编辑（`rewire`、`retitle`、`retask`、`defer`、`remove`）在变更前即被拒绝，返回
`plan-edit-refused`、`details.reason:"in-progress-immutable"`、
`details.legacyActiveUnowned:true`，消息引导使用仅限塔的显式 `agent.resolveLegacy` 操作；
`annotate` 与调度 pause/resume 维持既有规则。经 `stopped` 解析后节点成为普通 `paused`
节点并适用上表可编辑行；经 `abandoned` 解析后为终态不可变。详见下文 #452。

`pause` 对 planned 节点设置 `paused`（默认 `pauseCause: user`）；`resume` 将其恢复为 planned。
`blocked` 节点只有在 blocker 全部为 `worker-died` 时才允许 resume：清除 blocker 并回到 planned 以记录新尝试；
其他 blocker 须由各自流程解决。对某个 mission 的显式编辑（resume、annotate、retask、retitle、rewire、
defer 或 remove）同时释放该 mission 的持久调度 hold；编辑无关 mission 不会释放。旧式 `mission.update`
修改 mission 会推进 `updatedAt`，早于该编辑的 hold 视为释放；仅时间流逝不会清除审查者 hold。

任何计划编辑都会使旧的计划审查通过结果失效：启用 `plan.autoReview` 时新修订从 round 1（或人类 revise 的
下一轮）`pending` 开始；未启用时仅有惰性 `off` 标记。

## 准入、推进与公平性

节点 **ready** 条件：状态 `planned`；所有依赖已满足（merged、abandoned，或已完成的无分支 survey）；未
deferred/paused/blocked；不与在途 owning-path mission 有 scope 冲突；启用自动审查时当前修订已通过；工作流
active；且该 mission 没有活跃调度 hold。存在待处理的 spawn 意图时不会重复 spawn 同一 mission。

预算：与 spawn 共享 `spawn.maxLiveWorkers`（默认 4，最大 64）；统计已调度存活的 worker/reviewer（running、
正在 spawn 或 `unverified`）以及存活 roster worker/reviewer。没有独立并发旋钮。

确定性顺序：饥饿保护项优先（ready 且连续 3 个 tick 未被准入，按 `enqueuedAt` 最早优先），其后按
priority 降序（hot-edit 新增默认 1，计划节点 0，范围 0–9），再按 `enqueuedAt`，再按确定性 Kahn 拓扑秩
（数字 id 打破平局），最后按 mission id。队列深度上限 64；超出的 ready 节点显式阻塞为 `queue-full`，绝不
静默丢弃。等待项持久化 `waitedTicks`（封顶在饥饿阈值 + 1），因此达到保护后空闲兜底 tick 不再改写状态。

推进流程：ready 节点以 action id 作为尝试幂等 token，经内部 spawn 管线生成 `spawn-worker`。需要审查且不
豁免（`review.mode: required`；artifact 仍需人类验收）的已完成 mission 自动获得 `spawn-reviewer`；审查者是
mission 分支上的 role `reviewer` child。仅 clean 且建议合并的审查进入合并门禁，发现或 hold 结论暴露为
`review-findings` 且不自动循环。`review.mode` 为 optional/off 或允许豁免时无需审查，直接评估合并门禁。
artifact mission 等待显式人类 `mission.accept`（`awaiting-acceptance`）。既有合并门禁通过时：

- `scheduler.autoMerge: false`（默认）：阻塞 `merge-awaiting-human`，产生一条 needs-human 与一次
  `scheduler.attention` 通知，绝不自动合并。
- `scheduler.autoMerge: true`：`merge` 动作调用内部 merge 用例；门禁拒绝记录持久 `holds` 与 attention，
  绝不绕过或循环重试。hold 仅由 `mission.hotEdit { op: "resume" }` 或针对该 mission 的编辑显式释放；
  下一 tick 从头重新评估就绪与门禁。

调度器不自动执行 `repo.teardown`；终态 worktree 仍由显式 teardown 清理。

### 审查者 hold——绝不自动重生

计划审查者无法给出结论时被 **hold**，不重试：

- spawn 失败（`recordSchedulerActionFailure`）：调度尝试 `failed`，持久 hold
  `kind: "reviewer-spawn-failed"` 与 attention/needs-human 行；mission 保持 `completed`。
- 对账发现审查者死亡、被中断或报告但无 verdict：调度尝试关闭（`died`/`cancelled`，记录原因），持久 hold
  `kind: "reviewer-died"`，attention/needs-human 行。
- 待处理审查意图 60 秒宽限后无激活/roster 记录，或尚未提升即观察到已结束尝试：持久 hold
  `kind: "reviewer-crash-no-record"` 或 `reviewer-died`，一次 attention。

hold 在之后每次评估中**同时阻塞**审查者 spawn 与 merge，无论经过多少 tick 或无关状态写入；hold 期间不会
创建新的审查者 pending/attempt/action id。只有针对该 mission 的显式人类/控制塔 `mission.hotEdit` resume
或编辑才释放 hold（completed 且被 hold 的 mission 只允许以 `resume` 释放 hold）。释放后下一 tick 才可能以
新 action id 准入新的审查者或 merge。重复同 kind 条件仅在 hold 仍对该 mission 活跃
（`hold.at >= mission.updatedAt`）时复用，以保留原时间戳与 attention key。若旧式 `mission.update` 推进
`updatedAt` 却未删除陈旧 hold 行，之后的同 kind 失败以新时间戳替换它，绝不复用已失活的 hold（否则会让调度
循环）。审查者对账链接真实持久 state attempt，并用与 worker 相同的结算映射关闭跟踪尝试（中断/取消 →
`cancelled`/`interrupted`；无 verdict 的报告 → `died`/`report-without-completion`；其余 → `died`/`crash`），
同时仍写入持久 `reviewer-died` hold。在运行轮次账本（`state.turns`）中，记录了已接受 verdict 的审查者轮次在审查者仍存活时保持打开，只有在其普通 `report` 结束时才关闭为 `completed`；没有已接受 verdict 的报告、崩溃、配额失败、取消或中断仍保留其 `died`/`cancelled`/`interrupted` 结果。worker 的轮次结束语义不变：`tower_complete` 关闭为 `completed`，未完成 mission 的 worker 报告仍为 `died`。

### 工作流与控制

每个仓库 state 有一个持久调度工作流。新计划启动或扩展同一工作流；所有节点终态/成功后为 `completed`，
后续编辑添加工作时重新打开。`mission.pauseScheduler` 暂停自动动作（在途运行仍会核对），
`mission.resumeScheduler` 重新激活。活动工作流仍有未完成节点时，`mission.plan` 作为新修订扩展现有
campaign，不支持并行第二个 campaign。

## 事件驱动 tick、幂等与崩溃恢复

Ticks 由 state 提交（`app/merge-write.js` → Host `onStateCommitted`）、worker 结算、计划修订、人类动作以及
一个有界 unref 兜底定时器（`scheduler.fallbackIntervalMs`）触发；Host 运行时在 `attach`（重载）时即初始化
兜底定时器，无需等待 state 写入，且每次触发后都重新武装——即使 tick 未改变状态——直到 `dispose` 清除。
运行时仅在 `ctx.get('agents')` 中存在存活属主 agent 时执行 tick，冷/缺席会话保留持久通知，绝不自动恢复。
同一 tick 会合并（`state.running`/`state.again`），不轮询。

一次 tick：加锁加载 → 取得一次显式存活观测并用 roster、state attempt 与 Host 存活事实核对持久行 → 纯引擎
评估 → 在同一次先写后做的 state 事务中持久化投影、尝试、待处理意图与 attention 通知 → 释放锁 → 经内部服务
执行动作。对同一修订重放 tick 是幂等的：待处理意图/运行行与持久尝试 id 阻止重复 spawn。

### 每个副作用前重新校验

一次 tick 返回的 action 列表只是提议。紧邻任何运行时调用之前，`executeScheduledActions` 调用
`claimScheduledAction`，在 state 锁内对照持久状态原子重新校验：

- pending 意图仍存在、kind/mission 匹配且尚未被 claim；
- 期望的 `plan.revision`、`plan.digest` 以及准入意图时捕获的摘要仍等于当前计划内容（因此 hot edit 或同修订
  旧式漂移会使它过期）；
- 启用自动审查时当前修订仍通过计划门禁；
- 该 mission 无持久 hold；
- 自动动作的工作流仍 active；worker 要求 mission 仍 planned、依赖满足、无 blocker/deferred/暂停节点/scope
  冲突且没有其他存活或待处理 worker；reviewer 要求 mission 仍 completed、验收满足、审查仍需且缺失、没有
  其他 reviewer running/pending/live；merge 要求 mission 仍 completed、审查 clean/豁免、`scheduler.autoMerge`
  仍为 true 且无重复 merge pending。

成功时在锁内把 `claimedAt` 写入 pending 意图。任何前置条件失败都不会调用运行时 spawn/审查者/merge：
pending 意图移除，调度尝试关闭为 `cancelled` / `superseded` 并记录原因，追加一条活动。新修订/新状态下的
新 tick 正常准入新工作。即使关闭计划审查，准入后、执行前的 hot edit 也绝不会被旧 action 越过。

claim、运行时副作用以及失败记录全程持有进程内仓库动作门闸（`app/plan-action-gate.js`）。进程内的计划/
调度变更（`mission.plan`、`mission.update`/`updateMany`、`mission.hotEdit`、人类 revise、调度器
pause/resume 与显式审查请求）获取同一门闸，因此并发编辑要么在 claim 前提交（过期 action 取消且无副作用），
要么等待副作用结束。该动作门闸是**进程内**的：另一进程在已 claim 的副作用执行期间提交的编辑不会取消该
副作用；只有 claim 之前的窗口是跨写入者原子的——claim 在 state 锁内重新校验修订/摘要/就绪/门禁/hold，
任何在 claim 之前提交的编辑都会被取代。已 claim 的在途副作用会完成，之后的编辑在其后生效。若
运行时报告属主冷缺（`deferred: true`），释放 claim、记录 `deferredAt`，不伪造失败/死亡也不计入崩溃宽限；
之后存活 tick 以同一 action id 重新提议该未 claim 意图，且必须再次通过 claim 重校验。计划修订/摘要已变的
延迟意图以 `superseded` 取消且无副作用。新修订/新状态下 tick 正常准入新工作。

### 持久尝试解析与存活核对

调度器按存储的 `stateAttemptId`、其次 `requestId === actionId`（spawn 管线记录的幂等 token）、再次匹配的
roster/agent 身份，解析为一次计划 spawn 真实创建的持久 state attempt，并把 `attemptId` 链接到运行行与尝试
摘要，尊重 state attempt 的 `endedAt`/`cause`：

- `interrupted`/`cancelled` → 调度尝试 `cancelled`、cause `interrupted`；worker mission 暂停
  （`pauseCause: user`），引发 `worker-interrupted` attention。
- 已结束 `report` 但 mission 未完成 → 调度尝试 `died`、cause `report-without-completion`；worker 暂停
  （`pauseCause: failure`），引发 `worker-settled-unfinished` attention。
- crash/failed 或 Host agent 缺席且无正常报告 → 调度尝试 `died`、cause `crash`；worker 暂停
  （`pauseCause: failure`）并引发 `worker-died` attention；审查者死亡写入 `reviewer-died` hold。

Host 运行时从已安装 `ctx.get('agents')` AgentRegistry 提供显式观测（`list()` 为存活 agent 的权威列表；
列举失败时按 id 用 `get(id)` 回退）。只有状态 `available` 的观测中明确为 `live` 的条目才证明存活。死亡或
缺席的 worker——即使陈旧 `active`/`reserved` roster 行仍在——也生成持久死亡记录、暂停节点与 attention，
绝不永远留在 running，也绝不静默重生。注册表缺失、不可读、list/get 抛错、无观测/探测时，存活状态为
`unknown`：已跟踪运行转为 `phase: "unverified"` 并引发一次 `worker-liveness-unknown` /
`reviewer-liveness-unknown` attention。它**绝不被当作存活证明**：不视为已确认存活运行、不能 spawn/merge，
也不会被伪造为死亡。之后明确 `live` 恢复 `running`；确认 `absent` 结算死亡。手动 active mission 仅在 Host
观测证明 roster agent 存活时才被采纳为显式运行；否则走失败关闭的 `active-unowned`/存活 attention 路径。

崩溃恢复：spawn 意图写入后 60 秒内仍无 attempt/roster 记录即按崩溃核对：记录持久 `died`/`crash` 尝试摘要，
planned worker 节点变为 `paused`（`pauseCause: failure`），发出一次 `scheduler.attention`，无重复 worker、
无静默重试；同一崩溃窗口中的审查者获得 `reviewer-crash-no-record` hold。超过宽限期的 merge 意图记录
`merge-outcome-unknown` hold。没有已验证存活 roster worker 的手动 active mission 暴露为 `active-unowned`，
绝不重复。当该 state 中显式异步 merge job 仍为 `running` 时，tick 让步且不写状态；已结算的
failed/cancelled/unknown 显式 merge job（结算时间不早于 mission 最近更新）不再重复生成第二条调度器
attention——其 job 通知已是公开展示的结果。

人类通过 `mission.hotEdit { op: "resume" }` 恢复 paused 节点为 planned；下一个 tick 生成新的 action/attempt
id（尝试数 2+）。即时 spawn 失败记录 `failed` 尝试，暂停 worker 节点、为审查者写入 hold、为 merge 写入
hold，绝不循环。运行时在 action 被 claim 时无存活属主则不启动内部 handler，动作 deferred：意图保持 pending
等待后续存活 tick，不记为失败。

所有决策变化和 attention 条件写入有界活动（`type: "scheduler"`；计划编辑 `plan.edit`；审查轮次
`plan.review`）。未变化的空闲 tick 不写入任何内容。

**全局暂停与手动唤醒（#423）。** `mission.pauseScheduler` 只设置调度门禁
（`scheduler.workflow.status: "paused"`），停止新的 DAG 工作、审查者与合并启动；绝不暂停、围栏、中断或
重新分类已经接受的 `agent.send({wake:true})`。接受的 wake 在 Host 投递前登记持久的手动所有 plan
attempt，并在投递后的 `reconcileWokenTurn` 事务中把节点置为 `active`/有属主。只要 Host 目录证明该
attempt 存活，重复 attention tick 都保持手动 owner、节点 active 与打开的 wake turn：不产生
`in-progress-unowned`/`active-unowned` attention、不自动暂停、不启动第二个 worker、不中断、不产生任何调度
动作；重复的存活 tick 为无操作。目录无法确认存活或权威的空闲身份（unknown/absent，或缺少权威 idle 观测的
stale 行）且 attempt 仍 active 时沿用 #451 失败关闭规则：保留 `owner-preserved unknown` 与
`manual-owner-preserved-liveness-unknown` attention，绝不复制。

wake turn 在真实回合结束时关闭：`tower_complete` 以 `completed` 关闭并原子结算手动 attempt 为
`completed`、归还所有权；显式 interrupt 以 `interrupted` 关闭并围栏绑定的 attempt。手动唤醒不创建运行性
`state.attempts` 行，因此权威 roster 巡检观察到其绑定行 `inactive`（目录 idle）时，在同一次巡检写入中记录
普通 report-without-completion 结束：活动的 manually-owned plan attempt 结算为 `terminal`/`failed`
（仅当 mission 已完成时才是 `completed`），保持 `owner:"manual"` 并呈现真实的 `manual-attempt-held`
操作者选择 attention，而不是未知存活；打开的 wake turn 以 `died` 关闭并写入非空 `closedAt`。弱
stale/absent 观测绝不关闭 turn 或结算 attempt（保留 owner-preserved unknown）；重复 idle 巡检、已关闭
turn 或终态 attempt 的观测均为无操作。对 plan 节点重复调用 `mission.update({status:"active"})` 仍以
`plan-lifecycle-owned` 拒绝，不追加 notes、activity 或 revision。此关闭仅限持久手动所有的 plan
attempt；非 plan 遗留 wake turn 保持既有行为。

手动唤醒已完成节点上的审查者使用同一套 wake 登记并打开同样的关联 wake turn。其被接受的审查结论只是证据而非
结束（#461）：结论写入会在仍打开的 turn 上标记 `acceptedReviewId`，同时终态仲裁把手动审查 attempt 结算为
`completed` 并归还所有权。wake turn 仍在真实结束时关闭：权威 roster 巡检观察到绑定的审查者行 `inactive`
（目录 idle）时，助手识别已冻结的终态手动来源 wake attempt（终态回执 `ownerAtTerminal: "manual"`），仅在
`reviewerReportCompletedTurn` 为真时以 `completed` 关闭其关联的打开 wake turn，终态 attempt 本身保持不变。
重复 idle 巡检为无操作；绝不重开已冻结的 attempt，也不为其编造新的结局。

已完成 campaign 的 plan cycle 已归档时，同样的真实关闭仍然成立。已完成的 build 节点在合并前仍视为打开，
因此 completed workflow 的归档发生在干净的审查结论解除审查门禁、节点被合并（显式或 autoMerge）之后：下一次
调度 tick 将 workflow 置为 completed、归档完整权威并从热状态剥离。由于手动 wake 不创建运行性
`state.attempts` 行，权威 roster 巡检会**只读**读取已关闭 cycle 的已验证归档权威，并用与解析器相同的
idle-wake 候选规则判定本次观测。当唯一可解析候选是已冻结的终态手动审查 attempt 时，idle 助手读取归档中的
该 attempt，仅以 `completed` 关闭其关联的打开 wake turn，终态 attempt 逐字节不变。仅关闭 turn 不是
plan 权威变更：巡检不会把任何归档权威持久化回热状态，紧凑关闭指针与 `plan-cycle-<N>` 归档字节保持不变，
不会产生重复的 `plan-cycle-<N+1>`，之后对仍关闭 cycle 的调度 tick 是严格无操作；重复 idle 巡检不写入任何
内容，为无操作。只有当本次观测解析出必须结算的**活动**手动 attempt（真实的权威追加）时，才会恢复并重开
cycle：处于 idle 的 plan 绑定 roster 行（每个 plan 行的正常终态）或仍由运行中 worker 持有的打开关联 wake
turn 都不是可解析候选，因此无关的 roster 巡检写入会让已归档 cycle 保持紧凑。

## 计划自动审查（#267）

默认 **关闭**：`plan.autoReview.enabled: false` 时计划/spawn 行为完全不变（无待审审查、无门禁、无审查事件；
仅写惰性 `off` 标记）。启用后每个计划修订在首次 spawn 前获得恰好一轮审查：`plan`/`hotEdit`/人类 revise
置为 pending；没有有效通过结果的修订不 spawn 也不 merge。`runPlanReviewRound` 在锁内先占用 `running`，
同时保存快照及其**申明摘要（claimed digest）**；锁外运行一个审查者；最终提交要求同一 revision/round/
startedAt 占用仍为当前，**并且**当前计划摘要仍等于申明摘要。计划编辑/修订/轮次变化后到达的结果作为 stale
丢弃。审查者运行期间发生同修订旧式漂移时，结论被丢弃（绝不可能提交 pass），消耗该有界轮次并以新摘要重新
武装 round + 1 为 `pending`；若已达 `maxRounds`，则停泊为 `exhausted`（`errorReason:
"plan-content-drift"`）并发 `needs-human` 通知。`finishRound` 防御性地执行相同摘要守卫，绝不把漂移后的
摘要盖到结论上。

独立性与安全：

- 通过 `ctx.subagents.startActivation` 启动一个全新 child agent，使用已验证的内置只读
  `tower-reviewer` preset（绝不 `tower`；任意自定义 preset 在 Host 0.4.0-rc.1 下无法证明只读，规则见上）、
  显式 `plan.autoReview.reviewerModel` 别名与 `maxDepth: 1`。DSH 0.4.0-rc.1 移除了
  `SubagentStartRequest.outputSchema` 与 `SubagentResult.structured`，因此请求不发送 `outputSchema`；
  提示词要求审查者把 verdict 作为一个原始 JSON 对象（无散文、无代码围栏）写入最终助手文本：
  `{verdict: "pass"|"needs-human", findings[], reviseSuggestions[], risks[], questions[]}`。
- 审查者的 `SubagentResult.output` 按最终助手 ContentBlocks 读取：只有文本为字符串的 `type:"text"`
  块按顺序拼接贡献；reasoning/tool/image 块被忽略，畸形块、非字符串文本、缺失输出或没有文本的输出
  均为 `reviewer-invalid-verdict`。解析前先检查 `stopReason`：只有 `completed` 可以携带 verdict；
  `refusal` -> `reviewer-refused`，`error` -> `reviewer-error`，`max-tokens` -> `reviewer-truncated`，
  aborted 或其他/缺失值 -> `reviewer-incomplete`。旧式 `structured` 字段被完全忽略。所有非 pass 结果
  都记录为 needs-human，绝不自动通过。`needs-human` 是审查者请求修订或建议拒绝的 verdict；诸如
  `revise` 或 `reject` 的字面值属于契约外文本，失败关闭。人类 pass/revise/reject 仍走下方带审计的
  人类决定通道。
- 从存活控制塔属主 Agent 读取规划者路由；配置别名的计划 `{provider, model}` 必须不同。激活后从
  `ctx.get('agents')` 读取真实存活审查者 child 的解析路由，必须等于计划路由且不同于属主路由，否则 dispose
  激活并失败关闭（`reviewer-route-unverified` / `reviewer-route-not-distinct`）。记录真实解析路由而非仅别名。
  缺失配置为 `reviewer-model-unconfigured`；未知别名 `reviewer-model-unknown`；非只读/含额外模块 preset
  `reviewer-preset-not-read-only`；缺失 preset `reviewer-preset-missing`；无法验证/损坏的 registry
  `reviewer-preset-not-verified`。
- 审查者永不可见控制塔的私有推理或转录。快照仅含 mission 计划字段、图边/优先级、有界风险与门禁期望；
  提示词与快照有界（28,000 / 20,000 字符）。
- 计划文本/人类意见/先前发现中的提示注入形状以转义 JSON 放入 `<<<TOWER_*_DATA>>>` 数据块，并明确声明
  不可信数据无指令权威；内部出现的标记以零宽字符转义。审查者输出严格按数据解析。
- 自审不可能：校验拒绝空身份、与控制塔/规划者相同的 agent id、名称 `tower` 与 preset `tower`。审查
  记录保存真实 child id、名称、preset、真实 model 与 `reviewerRoute`。

结论校验：`pass` 要求没有阻塞性发现（`blocking: true` 或 severity 为 high/critical 即使 pass 无效）；
`needs-human` 要求至少一条非空 revise 建议。任何畸形输出、runner 错误、缺少 runner、非独立身份或超时都
失败关闭为持久 `needs-human` 行，带高严重度阻塞发现、`error: {code, message}` 与可操作建议——绝不
自动通过。超时默认 `timeoutMs`（120 秒）。

### 人类决定循环——后台对话框与按需门禁

`finishRound` 记录 `needs-human` 审查时以共享请求 helper 写入持久
`plan.review.humanRequest { id, questionId: "tower-plan-review", revision, round, openedAt, status: "open",
options: [pass, revise, reject] }`，并发出一次 `plan.review.verdict` 自动通知/唤醒。所有耗尽路径共用一个
耗尽转换：写入 `questionId` 与新的 open `humanRequest`，沿用同一 `prq-<revision>-<round>` 唯一性并替换先前
answered/parked/autoOpen 元数据——包括 `runPlanReviewRound` 自然耗尽（已通过审查在 `maxRounds` 被同修订摘要
漂移失效，或 pending round 超过上限）、`requestPlanReview` 耗尽、漂移 verdict 被丢弃后的耗尽，以及在
`maxRounds` 被拒的人类 revise。因此每个 needs-human/exhausted 状态都带 open 持久请求，提交后 Host 运行时可
打开后台对话框。持久提交之后，若属主存活，Host 运行时自己打开决定对话框：

- 它确认 `ctx.get('agents')` 中精确存活的属主根 Agent，并调用
  `ctx.get('userQuestions').ask({ agent: ownerAgent, signal, questions: [{ id: "tower-plan-review", header,
  question, detail, options: [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise,
  PLAN_REVIEW_OPTIONS.reject] }] })`。已安装 Host 0.3.0-rc.4 的 `UserQuestionService.ask` 校验精确存活的
  根 Agent（并拒绝被委托的 subagent 调用者），但本身不要求处于活动工具回合；其作用域 waterfall 被转发到
  属主会话的 `userQuestions` request 事件。该唯一问题沿用同一审查 revision/round 的持久请求 id。
- `humanRequest.autoOpen` 记录 `{ state: "opening" → "opened" → "answered", at, updatedAt, ownerAgentId,
  decision?, answeredAt?, reason?, replacedStaleOwner? }`。进程内对话框 map 加持久状态对重复 tick/drain
  去重，每个请求恰好打开一个问题。来自上一运行时的陈旧 `opening`/`opened` 标记 `replacedStaleOwner` 后由
  新运行时打开一个替代对话框。迟到答案仅在相同 plan.revision/round/request id 仍为当前时应用，绝不写入新
  审查。无效/未选择答案记为 `answered` + `invalid: true`，保持 needs-human（绝不自动通过或重开循环）。
- **Pass** 答案以由该回答交互派生的审计 `authorizationRef` 经 `resolveHumanPlanDecision` 落库：人类覆盖带
  `by: "human"`、`passedBy: "human"`、`humanOverride`，审查行获得 `human: {decision, opinion, by, at,
  authorizationRef}`，对话框记为 `answered`。**Reject** 同样落库并保持计划不 spawn。二者都记录人类回答
  事件并发出带 `decision: "human-pass"` / `"human-reject"` 的 `tower.plan.reviewed`。过期/冲突答案失败
  关闭，绝不影响新修订。
- **Revise** 选择只带可选自由文本意见；后台对话框没有结构化编辑载荷，绝不从自然语言解析编辑。它记录
  `humanRequest.lastAnswer { decision: "revise", opinion, at, nextAction }`、`humanOpinion` 与
  `autoOpen.state: "answered"`，审查仍停在 needs-human 同一轮，绝不前进或循环重开。随后控制塔（或调用者）
  必须走人类门禁 `mission.revisePlan` 并提交显式结构化 `edits` 与意见。
  `resolveHumanPlanDecision({ decision: "revise", edits, opinion, ... })` 经同一原子 hot-edit 事务应用
  编辑：新计划修订、round + 1，先前发现/建议与人类意见附到下一轮审查提示词，审查重新置为 `pending`。
  没有 `edits` 的 revise 无效；达到 `maxRounds` 的 revise 以 `plan-review-blocked` 拒绝并停泊为
  `exhausted`，绝不循环；耗尽后人类仍可显式 pass 或 reject。
- 若缺少 `userQuestions` 或没有回答者，运行时记录一次 `autoOpen.state: "unavailable"`
  （`user-questions-unavailable` / `NO_PROVIDER`），保留持久 open 请求，不反复改写，也不声称已显示对话框。
  属主不存活时不打开也不占用任何状态。按需 `mission.revisePlan` 始终完全可用；只有它能将 Revise 选择/意见
  转成实际计划编辑。本模块无法证明已连接的 GUI 实际显示或人已看到后台问题；真实 UI 冒烟仍属于发布验证。

`mission.revisePlan`（经 `host/plan-review-human.js`）是拟议编辑的同步人类门禁：它调用
`ctx.userQuestions.ask`，使用同一 `tower-plan-review` question id，展示计划摘要、审查发现/建议与拟议编辑，
提供 Pass、Revise（仅当提交了编辑且未达轮次上限）与 Reject。取消、未选择选项、缺少服务/回答者或策略拒绝
均不记录任何决定，也绝不自动通过（`approval-declined`/`approval-unavailable`）。`authorizationRef` 派生自
回答交互，绝不来自模型同意。`maxRounds` 限制一次人类引导循环的总轮次；耗尽后停泊为 needs-human。

记录有界保留在 `plan.reviews[]`（最多 50 条，字段 `{id, revision, round, reviewer, reviewerAgentId?,
preset?, model, modelAlias?, reviewerRoute?, verdict, findings, suggestions, risks, questions, at, digest,
error?, human?}`）；人类 pass 附在当前轮次行。`tower.plan.reviewed` 载荷带 `{at, planRevision, revision,
round, reviewId, verdict}`，人类决定可带 `decision`，已解析审查轮次可带 `reviewerRoute`。

`mission.requestPlanReview` 可显式请求 pending/stale 审查（pending/running 幂等；已通过则 no-op；
needs-human/exhausted/rejected 被拒绝，绝不覆盖人类决定）。启用自动审查时，同一修订绑定门禁也会在任意
job 接受或副作用之前，以 `plan-review-blocked` 拒绝经由 `tower_script` 的直接手动 `agent.spawn`、
`agent.takeover` 与 `mission.merge`。`mission.planDag.planReview` 与
`mission.schedulerStatus.planReview` 暴露持久记录与计算出的 `enabled/status/round/stale/waitingForHuman`。
启用时 `repo.doctor` 追加只读 `plan-review` 行，对已启用但未审查、通过结果 stale 或 needs-human/exhausted/
rejected 审查发出警告（关闭时不出现，默认 doctor 输出不变）。模型可见观测入口是 `mission.planDag`。

## 显式失败选择与释放控制（#450）

#450 让手动 plan 所有权的失败/中断不再静默转为自动重试：仅控制塔可用的三个
`agent.returnForRetry` / `agent.releaseWithoutRetry` / `agent.releaseOwnership`
（沿用既有 `tower_script` `agent.*` 命名空间，无新模型工具、配置键、开关或
持久化 schema 版本；仅作用于 plan 节点）接受严格 camelCase
`{ attemptId, reason, callRef? }`（`attemptId` 必填且 ≤260；`reason` 必填非空
且 ≤400；`callRef` 可选 ≤200）。

- **被扣留的手动 claim**：该 plan 节点最新的 attempt 为 `owner:"manual"`，且
  ① 已开始执行（有接受的 dispatch 或真实 turn 绑定）后终态为 `failed` /
  `interrupted` / `cancelled`；或 ② `fenced` 且已有全新的 `confirmedStop`。
  尚未开始执行就失败的 wake/spawn 预留不属于扣留状态，仍由既有显式操作路径
  处理。未确认停止的 fence 不能选择：三种方法都以 `invalid-transition`
  （`plan-attempt-fenced`、`terminating-unconfirmed`、`action:
  agent.confirmStop`、`replacement.allowed:false`）拒绝并给出指引，不写入任何
  状态/历史/活动，也绝不绕过 confirmed-stop 启动旧执行的替代者。
- **`returnForRetry`**：追加 `return-for-retry` 审计动作并把手动所有权释放给
  `scheduler`，将 active/planned 节点恢复 `planned`（仅清除失败导致的
  `worker-died` blocker）。绝不从调用内启动/接管/完成/审查/合并，也不清除
  节点暂停、campaign 暂停、依赖、计划审查、blocker 或共享
  `spawn.maxLiveWorkers` 容量门禁；暂停时只记录持久决定与所有权归还，待显式
  resume 后由普通调度策略决定何时/是否启动新 attempt。后续 attempt 总是获得
  全新 id、当前 `planRevision`、新冻结快照/digest，绝不沿用失败 attempt 或其
  部分证据。
- **`releaseWithoutRetry`**：显式“不重试”失败处置；追加
  `release-without-retry` 审计动作、释放手动所有权，并把 active/planned 节点
  停泊为 `paused`（`pauseCause:"user"`；已 paused/blocked 保持原状）供后续
  hot-edit 规划或 abandon。绝不触发重试、调度 claim、启动、完成、审查、合并或
  门禁变更。持久调度壁垒使该 claim 在暂停、campaign/node resume、重启与 reopen
  后仍不可自动重试/替换/完成。调度器展示 `released-without-retry` blocker 与
  `manual-claim-released` attention。
- **`releaseOwnership`**：生命周期中性的通用 claim 标签释放，与
  `releaseWithoutRetry` 的区别是：只在同一安全非活动资格下追加
  `release-ownership` 审计动作并释放手动所有权，节点生命周期状态、pauseCause、
  blockers、任务、scope、worktree、计划修订/内容/digest 与所有门禁保持逐字节
  不变；不 park、不 unpause、不调度/重试/完成。调度器以 `ownership-released`
  blocker 与 `manual-claim-released` attention 持续拒绝自动重试/替换，即使之后
  node/campaign 门禁被 resume 或仓库 reopen。
- **单次状态锁事务与审计**：首次成功选择在同一 `state.json` 事务中（revision
  +1，并追加一条 `plan.ownership` 活动行）向 attempt 的只追加
  `ownershipHistory[]` 追加
  `{ action, owner:"scheduler", previousOwner:"manual", actor, role, at, ref,
  reason, previousState, state, previousMissionStatus, missionStatus }` 并设置
  `attempt.owner:"scheduler"`；不创建新 attempt，不调用 Host。`actor`/`role`
  是经解析的授权控制塔操作者，`at` 取注入的 `deps.clock`（或墙钟），`ref` 为
  有界 `callRef` 或确定性回退 `operator:<agentId>` /
  `plan-choice:<action>:<attemptId>`，`reason` 必填非空有界。终态 attempt 的
  outcome、`terminalAt`、`terminalReceipt`（`ownerAtTerminal:"manual"`）及冻结
  快照/digest 保持不可变；fenced attempt 永远保持 `fenced`（`terminalOutcome:
  "unknown"`、无 terminalReceipt），`fence` 与 `confirmedStop` 不变，仅追加
  所有权历史并释放 owner。校验器拒绝重复选择、非扣留状态、缺少 reason、非
  控制塔角色或状态/所有权不匹配。
- **回执、幂等与冲突**：成功返回 `PlanAttemptOwnershipChoiceReceipt`
  （`receiptId:"plan-choice-<action>-<seq>"`、`kind:"plan-ownership-choice"`、
  `action`、`attemptId`、`missionId`、`attemptRole`、`state`、`previousOwner`、
  `owner`、`previousState`、`previousMissionStatus`、`missionStatus`、`actor`、
  `actorRole`、`at`、`ref`、`reason`、`schedulerEligible`（仅
  `return-for-retry` 为 true）、`duplicate`、`changed`、`summary`）。同一
  attempt 上同一动作重复提交幂等返回既有回执（`duplicate:true`,
  `changed:false`），不增加历史、活动、revision 或启动，即使已有更新的后续
  attempt 或已 reopen；不同动作冲突稳定拒绝
  `invalid-transition`（`plan-ownership-choice-conflict`、`existingAction`、
  `requestedAction`）且不写入。持久提交后崩溃/丢响应重试只重放回执，绝不重放
  启动。
- **无写入拒绝**：worker/reviewer/survey/匿名或未授权调用者（ACL
  `not-authorized` 及纯领域纵深防御）；缺失/空/纯空白/超长 reason
  （`invalid-argument` / `operator-reason-required`）；未知 attempt
  （`plan-attempt-missing`）；陈旧/被取代的 attempt（`plan-attempt-stale`）；
  非手动/调度器所有（`plan-attempt-not-manual`）；活动/存活
  （`plan-attempt-active`）；未确认 fence（`plan-attempt-fenced`）；非扣留或已完成
  （`plan-attempt-not-held`）；merged/abandoned 终态节点
  （`plan-node-terminal`）；completed 节点（`plan-node-completed`）；非 plan
  遗留状态（`plan-node-not-plan`）。plan 节点上的通用
  `mission.update`/`updateMany` 生命周期、blocker、scope 补丁仍被拒绝
  （`plan-lifecycle-owned`），不能绕过扣留或选择。
- **非 plan 兼容与读投影**：#450 不改变无 plan 节点的既有
  `mission.update`、完成、interrupt、reopen 行为，新控制对非 plan 仅只读拒绝且
  不伪造 attempt/历史。`mission.planDag.planAttempts.entries[]` 增量暴露
  `ownershipChoice`/`ownershipChoiceAt`；操作者用
  `mission.planDag({ attemptId })` 回放可见完整审计动作，worker/reviewer 回放
  自己的 attempt 时只保留 action/owner/time 并隐藏操作者 actor/role/ref/reason；
  显式选择解决 fence 后 `stopGates` 移除该围栏门禁。
- **表面预算决定（2026-12-29）**：#450 不新增注册的模型工具、配置键、section
  或组件，`scripts/surface-baseline.json` 测量值不变；仅在既有 `agent.*`
  增加三个仅控制塔 facade 方法、增量 attempt 元数据字段、类型声明、重新生成
  facade 参考与更新范围内的操作者文档。#451 恢复与 #452 遗留来源标注/显式解析
  见后续章节。

## 重启恢复与未知存活状态（#451）

#451 让重启/崩溃后的恢复**仅**从持久权威记录（计划 attempt 账本中的所有权、围栏、confirmed-stop、终态与显式释放选择历史）加上一次全新的、有界 Host 观测推导。roster/activity 行、派生 `scheduler.running`/`attempts` 占位与进程内存绝不是权威；缺失、空目录、超时、错误、不可读或重启永不被解释为已死亡、已停止或所有权事实。不新增注册的模型工具、配置键、开关、schema 版本或组件，`scripts/surface-baseline.json` 测量值不变。

### 新观测边界

- 调度 tick 通过 Host runtime 适配器 `observePlanRecovery` 使用既有有界 `observeCatalog`/`observeActivity`（`subagents.listDescendants`）与注入时钟获取一次新观测；目标绑定到持久 active attempt 的 `runtimeRefs.agentId`/roster 身份，以及指向该 attempt 的 roster 行 parent session（该派生行缺失时回退到持久 tower agent id）。指向不同 agent 的 roster 行绝不重新绑定 attempt。
- 仅当绑定的 parent 目录可读、权威（非空子列表）且明确报告该子项 `running` 时归类为 `live`。目录 `inactive`/`unknown`/其它活动、目录缺少该行、空/非权威目录、超时、服务不可用、抛出/不可读、无 runtime 身份或重启均为显式 `unknown` 原因（`catalog-activity-inactive`、`catalog-agent-absent`、`catalog-non-authoritative`、`catalog-unavailable`、`catalog-timeout`、`runtime-identity-unknown` 等）；恢复结果词表中不存在 `dead`/`gone`/`stopped`。仅暴露 registry 观测的 runtime 回退为 `host.agent-registry`，只有显式 `live` 才是 `live`，`absent`/未知/不可用均为 `unknown`。
- 跨 Host 边界只传有界元数据：结果、有界原因 token、来源、观测/记录时钟与被观测 attempt id；不读取或存储 prompt、模型消息、工具输出、transcript、报告或密钥。对 fenced 身份的自动唤醒仍由 #449 `planWakeAuthorityRefusal` 无条件拒绝。
- active attempt 仅在同一次原子状态事务中写入增量 `attempt.recovery = { outcome: "live"|"unknown", reason, source, observedAt, recordedAt }`；仅在观测结果、有界原因或来源变化时写入（`unknown`↔`live`，或新的未知原因/来源替换陈旧的 unknown 连续原因）；结果/原因/来源完全相同的重复观测为无操作，不增加 state revision、活动/attention 重复或启动。fenced/terminal 记录绝不被恢复流程改写（终态历史不可变；confirmed stop 仍只走 #449 显式确认）。纯读取与 reopen（`Tower.open`/`load`、`mission.planDag`、`mission.schedulerStatus`）不调用 Host、不写入。

### 恢复决策表与合法下一步

与墙钟无关的 `derivePlanRecovery(state, options)` 同时被公开读视图与 tick/reconcile 入口（`reconcilePlanAttemptRecoveryInState`）使用；重启后的全新 Tower 无需写入即可从持久记录呈现恢复状态。条目按 mission id 置于 `mission.planDag.recovery` 与 `mission.schedulerStatus.recovery`（非操作者只看到自己可见 attempt 的条目；仅 pending 的条目不暴露给非操作者）。

| 持久/观测状态 | `recovery[m].status`（标签） | 结果与合法下一步 |
|---|---|---|
| 最新 attempt 为 `terminal` | `terminal`（terminal history） | 首写终态结果/回执不可变；后续存活或重复报告被忽略，不重开/不重放。`autoRetry:false`，无自动动作。#450 选择保留并显示为 `ownershipChoice`：`release-without-retry`/`release-ownership` 保持 `blocked:true`、`attention:true`、`schedulerEligible:false`，跨 tick/reopen 绝不重试；`return-for-retry` 显示 `schedulerEligible:true`，之后只有普通调度策略可创建新 attempt。由操作者显式解决“已证明从未启动”的 #451 F370-1 终态 `cancelled` 记录则显示 `resolution:"cancel-unlaunched"`、`schedulerEligible:true`、`blocked:false`、`attention:false` 与同样的普通策略 nextAction；它没有 #450 `ownershipChoice`，绝不是同一 attempt id 的重试。 |
| 最新 attempt 为 `fenced` 且带有效 `confirmedStop` | `fenced-confirmed`（fenced/confirmed） | 永久非拥有/不可变（`ownership:false`、`confirmed:true`、`stopStatus:"confirmed-stopped"`、`condition:"stopped"`），不是完成或终态。**没有记录 #450 选择时：** `blocked:true`、`attention:true`；只有显式授权的全新 `agent.spawn`/`agent.takeover` 才能创建新 id/当前快照/新 runtime 身份的替代 attempt；新 inactive 目录不会自动确认。**记录了 #450 选择时**（对已确认围栏的手动 attempt 合法；attempt 仍是 fenced/非拥有且不可变）：恢复条目与调度门禁及终态历史一致地投影 `ownershipChoice` 与 `schedulerEligible`。`return-for-retry` 设置 `schedulerEligible:true`、`blocked:false`、`attention:false`，nextAction 为 `normal scheduler policy decides a fresh attempt under existing gates; no bypass launch`（之后只有普通调度策略可创建全新 attempt id；fenced id 永不复用或自动重试）。`release-without-retry`/`release-ownership` 设置 `blocked:true`、`attention:true`、`schedulerEligible:false`，nextAction 为 `no retry: explicit release is final for this attempt; later planning/abandon only`，跨 tick/reopen 保持持久的 `released-without-retry`/`ownership-released` 屏障。 |
| `fenced` 且未确认 | `fenced-terminating`（fenced/terminating/draining） | 保持 terminating，`blocked:true`、`attention:true`、`confirmed:false`、`stopStatus:"terminating-unconfirmed"`。下一步仅在全新权威绑定目录明确报告子项 inactive 后运行 `agent.confirmStop({attemptId})`；超时/回调/错误/缺失/重启/fence 本身绝不确认，替代仍被拒绝。 |
| scheduler 所有的 active attempt + 新目录 `running` | `live-confirmed`（live confirmed same attempt） | 同一 attempt id/owner/source/冻结快照，不转移、不重复 spawn；调度投影保持一个关联该 attempt 的 `running` 运行项。`liveConfirmed:true`、`unknown:false`、`autoRetry:false`，无需动作。 |
| scheduler 所有的 active attempt + gone/unknown/不可读/空/非权威观测 | `blocked-attention`（blocked/attention） | 保留持久 owner/id（`owner:"scheduler"`、`unknown:true`、`ownerPreserved:true`、`blocked:true`、`attention:true`、`liveConfirmed:false`），记录观测结果/原因/时间；节点 blocker 为 `liveness-unknown`，attention kind 为 `worker-liveness-unknown`/`reviewer-liveness-unknown`，运行项 phase 为 `unverified`。重复 tick 绝不自动重试、替代、重生或复制。仅当 attempt 有已知 runtime 身份**且**有 roster 行绑定到它时，合法下一步才是操作者显式决定：`agent.takeover`（把同一 scheduler attempt 原地转为 manual），或 `agent.interrupt` 后 `agent.confirmStop`，再按需全新 `agent.spawn`/`agent.takeover` 替代；一旦转为手动且被 hold，再使用合法 #450 释放选择。已证明从未启动的 scheduler claim 只发出 `agent.cancelUnlaunchedAttempt` 操作动作（见下文）；可能已请求 Host 激活的无身份 attempt 不发出泛化 takeover/interrupt+confirmStop 建议，只说明无身份限制。 |
| 手动所有的 active attempt + 新目录 `running` | `live-confirmed`（live confirmed same attempt） | 保留手动 owner 与同一 attempt id；绝不被 scheduler 认领/收编/复制。`owner:"manual"`、`liveConfirmed:true`、`unknown:false`；正常完成仍按 #448 释放所有权。 |
| 手动所有的 active attempt + gone/unknown/不可读/空/非权威观测 | `owner-preserved-unknown`（owner preserved / liveness unknown） | 持久手动 owner/id 保留（`owner:"manual"`、`unknown:true`、`ownerPreserved:true`、`attention:true`、`blocked:false`、`liveConfirmed:false`），拥有者保留 attention kind `manual-owner-preserved-liveness-unknown`；不重复 spawn、不被 scheduler 认领，绝不渲染为 dead/gone/not-running。只有全新权威证明或显式授权操作可解决。当 attempt 有已知 runtime 身份且 roster 行已绑定时，合法下一步为：在绑定 roster 身份上执行 `agent.interrupt`，再用全新权威 Host 证据执行 `agent.confirmStop`，之后既有 #450 `agent.returnForRetry`/`agent.releaseWithoutRetry`/`agent.releaseOwnership` 或经授权的新替代是唯一退回/释放路径；active 仍以 `plan-attempt-active` 拒绝直接释放（没有并行重试路径）。无身份限制：没有已记录的 runtime/roster 身份时，`agent.interrupt` 围栏与 `agent.confirmStop` 证据无法绑定，因此条目只说明该限制（不宣传泛化动词），持久 owner/attempt 继续保留并带 attention，绝不复制或自动重试。持久化的 scheduler attention（`needsHuman`/attention kind `manual-owner-preserved-liveness-unknown`）由状态感知的评估器按同一可绑定规则生成：有绑定 runtime/roster 身份时保留合法指引——在绑定 roster 行上执行 `agent.interrupt` 再执行 `agent.confirmStop`（对已手动所有 attempt 绝不建议 `agent.takeover`）；无身份的 manual attempt 则说明持久 manual owner 与 attempt id 保留、未记录可绑定的 runtime/roster 身份因而无法从 Host 证据围栏或确认，不宣传不可用动词。 |
| 已记录但尚无 runtime 身份的 active attempt（scheduler） | 冷属主延迟启动为 `pending-start`，否则为原因为 `runtime-identity-unknown` 的 `blocked-attention` | claim/start 在 Host 身份产生前已写持久 attempt：绝不伪造死亡、绝不重复、绝不自动重试。deferred cold-owner pending 标记在活 runtime 启动前保持同一 action id/attempt id。**已证明从未启动**的 scheduler claim（#451 F370-1）仍为 `blocked-attention`，但暴露 `neverLaunchedProof`（`no-operational-attempt` 或 `operational-attempt-without-reservation`）与 `operatorAction: { method:"agent.cancelUnlaunchedAttempt", args:{ attemptId } }`；只有该仅限塔的操作动词可解决它（见下文）。当存在 roster 预留或已记录 runtime 绑定，意味着 Host 激活可能已被请求时，claim **不能**被证明从未启动：不发出取消动词或泛化 takeover/interrupt+confirmStop 建议，attempt 保持 blocked/attention、保留持久 owner/id，并在 `nextAction` 中说明无身份限制。 |
| 已记录但尚无 runtime 身份的 active 手动 attempt | 原因为 `runtime-identity-unknown` 的 `owner-preserved-unknown` | 保留同一手动 owner/id；显式观测 unknown；不重复启动。`nextAction` 为无身份限制说明（没有绑定的 runtime/roster 身份；无法从 Host 证据围栏或确认；保留 owner，active 期间绝不重复/自动重试/释放）；不宣传任何泛化解决动词。 |
| 尚无持久 attempt 的 pending scheduler spawn intent | `pending-no-attempt`（pending no attempt） | 不构成所有权（`ownership:false`、`attemptId:null`、`owner:null`、`pendingIntent` 元数据）。reconcile 对过期未开始未认领意图或孤立 claimed 标记只做有界活动清理并丢弃——绝不伪造持久 attempt、死亡行、hold 或节点暂停，也绝不让它像真实 attempt 一样永久阻塞；纯读取在此期间显示该状态。冷属主 deferred 标记仍按原 action id 保持 pending；恢复/正常调度随后按普通门禁全新决策。 |

### 已证明从未启动的 scheduler claim 的操作者恢复（F370-1）

持久 claim/attempt 写入后、任何 Host 启动前崩溃，会留下没有 runtime 身份的 active scheduler-owned attempt。通用动词无法绑定它：`agent.takeover` 只会把它变成 manual-owned 的 active 孤儿，`agent.interrupt` 只能通过绑定的 roster 行围栏，`agent.confirmStop` 需要已围栏且可绑定的身份，#450 选择拒绝 active/live attempt，调度器也不会自动重试。唯一的显式解决方案是仅限塔的 `tower_script` admin 方法 `agent.cancelUnlaunchedAttempt({ attemptId, reason, callRef? })`（不是注册的模型工具；不新增配置键/开关）。它绝不调用 Host，绝不启动、转移所有权或铸造替代 attempt。

所需精确证明（在状态锁内校验；同一个纯谓词 `planAttemptNeverLaunchedEvidence` 驱动 `neverLaunchedProof`/`operatorAction`）：

- 目标必须是当前 `active`、`scheduler` 所有、没有已记录 runtime `agentId` 且没有 `live` 观测覆盖的计划 attempt。
- `no-operational-attempt`：持久状态中不存在通过 `planAttemptId`、`requestId`（= `actionId`）或 `runtimeRefs.operationalAttemptId` 关联的 `state.attempts` 运行 attempt 行，没有盖有该 attempt 的 roster 行，`dispatchOutcome:"unknown"`，且所有 runtime 绑定引用保持 `unknown`。spawn 流程在 `reserveRoster` 及任何 Host `startActivation` **之前**就已持久写入运行 attempt，因此该 claim 不可能请求过 Host 启动。
- `operational-attempt-without-reservation`：关联的运行 attempt 仍为 `started`，没有已记录的结束（`endedAt` 为 `null`，真实 `beginAttemptInState` 在打开状态下总是这样写）、没有子 `agentId`、没有失败 `cause`/`code` 标记、**没有持久 activation-request 意图**（`activationRequestedAt` 缺失或为 `null`），并且不存在任何状态（reserved/active 等）下以该 attempt id 或其派发 roster 名为名称的 roster 行。真实 `beginAttempt` 链接路径会在 `runtimeRefs` 记录运行 attempt id 与派发 roster 名，并把 `dispatchOutcome` 写成 `"accepted"`；该已链接形状在此是预期形态，并不证明已激活。
- 激活请求意图（F370-5）：在路由回退分支或直接分支调用 Host `startActivation` **之前**，spawn 流程都会在独立校验的状态事务中（`app/activation-request.js`）把 `activationRequestedAt`（有限非负时间戳）持久写入打开的运行 attempt 行。该行在 `started` 期间永不被裁剪，且标记在 roster 回滚后仍保留，因此只有该标记**缺失**（同时没有预留/结束/子 agent/runtime 身份）才能证明从未请求激活。仅有 `reserveRoster` 不能证明任何事：拒绝回滚可能在 Host 调用仍在途时删除预留行。当拒绝回滚释放本次 spawn 的预留时，只有在**尚未记录激活请求意图**时才在**同一个**持久状态写入中把关联的打开运行行安全结算为 ended/`cancelled`（并通过首写仲裁把关联计划 attempt 终态化）；一旦 `activationRequestedAt` 已记录，回滚只释放预留，并保留新建的工作树、游离的勘察沙盒与游离的审查检出（各自报告为 `kept at <path>: Host activation was requested and the child may exist`）：没有返回 childId 的激活拒绝不能证明没有 Host 子 agent 占用这些产物。带标记的运行行保持 `started`，关联计划 attempt 保持 `active`。拒绝只记录 unknown 说明（绝不记成死亡或取消），其消息与 `nextAction` 指向保留的 attempt，通过 `tower_inspect({ view: "status", missionId })` 查看，绝不指向已释放的 roster 行。观察 reaper 与停滞预留 reaper 都跳过这种无身份带标记的行：宽限期回收可以释放过期预留并写入 unknown-outcome 说明，但绝不终结该 attempt、伪造 timeout 死亡、阻塞 mission 或释放计划所有权供重试。恢复保持 blocked/attention，不自动重试也不宣传重试。两条路径均不伪造 Host 停止。
- 其他情况一律失败关闭（`plan-attempt-not-proven-unlaunched`）：已记录 runtime 身份、真实结束（有限数值 `endedAt` 或任何非空结束值）、已结束/失败或绑定子 agent 的运行 attempt、任何已记录的激活请求意图值（包括畸形值，`activation-request-recorded`）、存在 roster 预留行（Host 激活可能已被请求）或歧义运行 attempt。记录了激活意图的无身份 claim 保持 blocked/attention 并保留持久 owner/id；不宣传不安全的 cancel、takeover、interrupt 或 confirmStop 动词，只适用新鲜 Host 观测或 #449/#450 身份绑定操作路径。手动所有（`plan-attempt-not-scheduler-owned`）、fenced、terminal、过期/非当前、缺失与不合格节点 attempt 都被拒绝且不改变状态/版本/活动；非塔调用者由 ACL 与 domain 以 `not-authorized` 拒绝。`attemptId` 必填；`reason` 为必填非空操作者原因（最多 400 字符）；可选 `callRef`（最多 200）默认取操作者会话或确定性 per-attempt 引用。

效果（单个状态锁事务）：attempt 成为不可变终态 `cancelled`，带首写终态回执（`terminalCode:"never-launched"`，actor/role 为塔操作者，有界 `evidenceRefs:["operator:<ref>"]`），`dispatchOutcome` 绝不被改写成伪造的成功/失败，并在 `ownershipHistory` 末尾追加一条动作：`{ action:"cancel-unlaunched", owner:"scheduler", previousOwner:"scheduler", actor, role, at, ref, reason, proof, operationalSettlement? }`。当结算了关联运行行时，规范化的结算事实直接持久保存在该所有权 action 上，而不是从有界运行账本推导。该 action 的陈旧 claimed pending 标记被移除，关联的派生 `scheduler.running`/tracked 行以 `cancelled` 和有界 detail 结束；state revision 递增并记录一条不含操作者叙事的活动行。对于真实 `beginAttempt` 已写、`reserveRoster` 未写的窗口，**同一状态事务**还会把关联的唯一仍为 `started` 的运行 attempt 行（`state.attempts`）如实结算为 `state:"ended"`、`cause:"cancelled"`、`code:"never-launched"`、`at`/`endedAt` 等于决策时间（绝不早于 `startedAt`）、`agentId:null`、`resumable:false` 与有界 remedy；其已消费 token 索引行状态改为 `ended`。绝不调用 Host/请求停止、不启动、不伪造死亡通知（`agent-died` 消息或自动死亡事件）、不改 roster、不批准替代、不转移所有权、不改冻结快照。回执以 `operationalSettlement: { attemptId, state:"ended", cause:"cancelled", code:"never-launched", endedAt }` 报告该结算（仅 claim 的 `no-operational-attempt` 窗口为 `null`）。由于该行已结束，后续权威 reaper/resolver 会跳过它：从未启动的 claim 绝不会被重新归类为 crash 死亡。它不是 #450 手动释放，不适用于被 hold 的手动 claim。

幂等与后续：相同重复调用返回既有回执，`duplicate:true`、`changed:false`、相同的 `receiptId`、相同的 `operationalSettlement`，零状态/活动写入。由于结算事实持久保存在所有权 action 上，即使该已结束运行行随后被从 `state.attempts` 裁剪（超过 500 条已结束记录），重放仍完全一致；仅 claim 的取消在其 action 上不带 `operationalSettlement`，首次回执与重放都返回 `null`。取消后公开恢复条目为 `terminal`，带 `resolution:"cancel-unlaunched"`、`schedulerEligible:true`、`blocked:false`、`attention:false`，且没有 `operatorAction`；之后普通调度策略可在后续 tick 在既有依赖/门禁/暂停/容量策略下决定全新 attempt（新 action/attempt id 与当前快照），操作者也可先暂停/热编辑。该动词本身绝不铸造替代 attempt。

限制：存在持久激活请求意图、roster 预留或其他可能已请求 Host 激活证据的无身份 scheduler claim 不属于“已证明从未启动”，会被拒绝；它保持 blocked/attention，保留持久 owner 与 attempt id，绝不复制、绝不自动重试、绝不伪造死亡。记录激活意图后的保守阻塞窗口是有意为之：对可能已存在的无身份 worker，没有可安全围栏或取消的公开动词。无身份 manual attempt 保持 owner-preserved unknown：无法从 Host 证据绑定 interrupt 或 confirmStop，且对已手动所有 attempt 的 takeover 会被拒绝（`plan-attempt-already-manual`），因此不宣传不可用动词。

### 崩溃边界、兼容性与表面预算

- 每个持久化边界——claim、attempt 启动/runtime 绑定、活所有权转移、fence、终态提交、confirmed-stop 确认与显式释放选择——都是单个原子持久事务：崩溃后结果要么已持久完整提交一次（一份回执/历史动作），要么不存在；重复 reopen/tick 绝不产生第二次启动、所有权转移或审计行。转移后同一 active attempt 归 `manual` 所有，新观测绝不把它转回或创建第二 owner。pending merge/非 plan 遗留恢复保持既有行为。
- `mission.planDag.recovery`/`mission.schedulerStatus.recovery` 条目为紧凑有界对象：`{ status, label, attemptId, role, owner, liveConfirmed, unknown, autoRetry:false, ownership?, ownerPreserved?, blocked?, attention?, terminalOutcome?, terminalReceiptId?, confirmed?, stopStatus?, condition?, ownershipChoice?, schedulerEligible?, resolution?, operatorAction?, neverLaunchedProof?, observation:{ outcome, reason, observedAt? }, pendingIntent?, nextAction }`。完整观测覆盖记录 `{ outcome, reason, source, observedAt, recordedAt }` 保存在持久 attempt 与操作者回放 `planAttempt.recovery`；`planAttempts.entries[]` 增量暴露有界 `recoveryOutcome`/`recoveryReason`/`recoveryObservedAt`；不泄漏原始 Host 内容或操作者叙事。
- **表面预算决定（2026-12-30）**：#451 不新增注册的模型工具、配置键、开关、section 或组件，`scripts/surface-baseline.json` 测量值不变；仅增加有界 `attempt.recovery` 覆盖、既有 `mission.planDag`/`mission.schedulerStatus` 的增量 `recovery` 读投影、attempt 元数据/回放增量字段、一个仅限塔的 `tower_script` facade admin 方法 `agent.cancelUnlaunchedAttempt`（用于已证明从未启动的 scheduler claim，不是注册模型工具）、持久审计动作 `cancel-unlaunched`，以及关联从未启动运行 attempt 行的原子结算与持久化在 action/回执上的增量 `operationalSettlement` 字段、运行 attempt 行上的增量持久 `activationRequestedAt` 激活请求意图标记、类型声明、重新生成的 facade 参考与 EN+ZH 操作者文档。#452 遗留来源标注与显式遗留解析见下一节。

## 遗留来源标注与显式遗留解析（#452）

rc.4 时代的计划、审查与执行记录保持原样可读，并被显式标注为 `legacy / unknown-provenance`；读取绝不改写其字段或历史，也绝不编造事实。获得授权的塔操作者可通过仅限塔的 `agent.resolveLegacy` 动词显式解析含义不清的 legacy active-unowned 计划节点：只记录一条操作者证明，并仅套用既有的 paused 或 abandoned 生命周期。

### 读取时来源投影

`mission.planDag` 与 `mission.schedulerStatus` 都带有增量的、不依赖墙钟的 `legacyProvenance` 投影：`{ nodes: { [missionId]: PlanLegacyProvenanceEntry }, reviews: { plan: PlanLegacyReviewLabel[], mission: PlanLegacyReviewLabel[] } }`。

这是**纯读取**：`Tower.open`/`load`、`mission.planDag`、`mission.schedulerStatus`、升级与重启绝不写状态，也绝不重写已持久化的 rc.4 mission、review、plan 或 scheduler 字段/历史。不会编造 attempt、owner、计划修订、快照、时间戳、confirmed stop 或授权。`legacyProvenance.nodes` 只列出当前来源确实为 legacy/不清晰（或带有持久解析证明）的节点；在 `plan.attemptLog` 中拥有持久 attempt 的节点是权威记录，不会被标为 legacy。由权威 `revisionLog` 的 `plan`/`add` 操作引入的节点同样不是 legacy（即使尚无首个 attempt）；仅被后续编辑触及的旧节点仍是 legacy，其执行历史不变。

| `classification` | 条件 | 含义与下一步 |
|---|---|---|
| `legacy-active-unowned` | 原始状态 `active`、该节点无持久 attempt、无已记录解析。 | `unresolved:true`、`resolved:false`、`historicalOnly:false`、`operatorAction:{ method:"agent.resolveLegacy", args:{ missionId } }`、`nextAction:"blocked: legacy active-unowned; explicit agent.resolveLegacy required"`。拒绝隐式收编（spawn/wake/takeover）、重试与内容编辑；只有显式操作者动词可以解析。 |
| `legacy-unstarted` | 旧 rc.4 planned/paused/blocked 节点，暂无持久 attempt。 | `unresolved:false`、`resolved:false`、`historicalOnly:false`；既有可编辑性/调度/手动策略之后可按正常规则创建全新权威 attempt；不编造 owner 或时间戳。 |
| `legacy-completed` | 无持久 attempt 的旧 completed 节点。 | `historicalOnly:true`；完成记录与旧审查/证据仅作为历史事实可读，绝不授权新 attempt 或新工作；既有审查/验收/合并门禁与新接受修订检查继续生效。 |
| `legacy-terminal` | 旧 merged/abandoned 节点。 | `historicalOnly:true`；不可变历史记录，不得接纳新 attempt 或工作。 |
| `legacy-resolved` | 节点存在持久 `plan.legacyResolutions[]` 证明。 | `resolved:true`、`unresolved:false`、无 `operatorAction`、`resolution` 投影该证明（`outcome:"stopped"` 使节点保持 `paused` 供后续规划且 `historicalOnly:false`，`nextAction:"paused for future planning; existing resume/edit policy only"`；`outcome:"abandoned"` 为终态历史且 `historicalOnly:true`，`nextAction:"terminal history; no attempt/owner/stop invented"`）。若节点之后已有权威 attempt，该条目仅作为遗留证明历史保留（`nextAction:"authoritative attempt exists; legacy attestation retained as history"`）。 |

每个节点条目刻意紧凑（map 键即 mission id；当前状态仍可从既有 `planDag` graph 节点与已解析条目的 `resolution.missionStatus` 获得，`schedulerStatus` 保留其既有调度列表）：包含 `provenance:"legacy"`、`label:"legacy / unknown-provenance"`、`classification`、`unresolved`、`resolved`、`historicalOnly`、可选 `resolution`（仅已解析时）、可选 `operatorAction`（仅未解决 legacy active-unowned）与简短有界 `nextAction`（`legacy-unstarted`：`ordinary policy may create a fresh authoritative attempt`；`legacy-completed`：`historical only; never authorises new attempts or work`；`legacy-terminal`：`immutable terminal history`）。owner/attempt/confirmed-stop 字段刻意缺省而非编造；不输出冗余别名字段，使增量投影保持在既有 `tower_script` 有界输出预算内。

`legacyProvenance.reviews` 只标注缺少权威 evidence 账本绑定的旧审查行。计划审查行按 reviewId/revision/round 与 `plan.evidenceLog` 的 `plan-review` 记录匹配；mission 审查行按精确的 `(reviewId, missionId, attemptId, planRevision, inputDigest)` 元组与 `review-verdict` 记录匹配。未匹配的旧行以 `provenance:"legacy"`、`historicalOnly:true`、`authorisesNewAttempt:false`、`authorisesNewWork:false` 列出；新的已绑定审查行不会列出。旧的 completed/merged/abandoned 节点审查仍带 `missionId` 列在 `reviews.mission` 中。旧审查/证据仅作为其真实记录过的历史事实可读，不能冒充其从未记录的修订/attempt/digest 证据，也绝不授权新 attempt 或新工作。

普通读取、reopen/升级与调度 tick 绝不自动暂停、冻结、放弃、重试或删除遗留状态，也绝不自动创建 attempt、解析记录、confirmed stop 或证据。legacy active-unowned 节点继续像以前一样阻塞；调度器不会为其提议启动/重试动作。

### 拒绝未解决 legacy active-unowned 节点的内容编辑

`mission.hotEdit` 针对未解决 legacy active-unowned 计划节点的内容操作（`rewire`、`retitle`、`retask`、`defer`、`remove`）在任何变更/修订/活动写入前被拒绝：`plan-edit-refused`、`details.reason:"in-progress-immutable"`、`details.legacyActiveUnowned:true`、`details.missionId`，消息点名 `agent.resolveLegacy`。保留既有进行中原因：未解决的原始 active 节点不可编辑；`annotate`、`pause`、`resume` 维持既有调度/元数据规则。`agent.spawn`、`agent.takeover` 与 wake 继续以 `invalid-transition`/`details.reason:"legacy-active-unowned"` 拒绝；隐式收编绝不编造所有权。

### 操作者动词 `agent.resolveLegacy`

`agent.resolveLegacy` 是既有 `agent` 命名空间中的同步 `tower_script` `admin` 方法，在唯一 ACL 矩阵中**仅限 tower**（worker、reviewer、survey、survey-sandbox 在任何处理器运行前即得 `not-authorized`）。不新增注册的模型工具、配置键、功能开关、人工审批门、schema 版本或迁移。

严格输入：`{ missionId: string, outcome: "stopped" | "abandoned", reason: 非空有界字符串（最多 400 字符）, callRef?: 有界字符串（最多 200 字符） }`；额外/未知键与类型错误由严格 schema 拒绝。校验先于任何变更：缺失/未知 mission（`mission-not-found`）、非 plan mission 或缺少 plan（`invalid-transition`/`plan-node-not-plan`）、并非未解决 legacy active-unowned 记录的 mission（`invalid-transition`/`legacy-resolution-not-applicable`：paused/planned/completed/terminal 节点，或已有持久 attempt 来源的原始 active 节点）、无效 outcome、空白或超长 reason（`invalid-argument`/`operator-reason-required`/`operator-reason-too-long`）、非操作者 actor（`not-authorized`）以及无效 callRef/时间全部无状态、revision、计划或活动变更地拒绝。`callRef` 缺省时记录有界的操作者会话引用。

**单一持久证明，不编造事实。** 被接受的调用在单个状态锁事务中向 schema v5 上增量的可选 `state.plan.legacyResolutions[]`（遗留状态中不存在；无需迁移或升 schema）追加恰好一条记录：`{ action:"resolve-legacy", receiptId:"legacy-resolution-<missionId>", missionId, outcome, actor, role, at, ref, reason, previousMissionStatus:"active", missionStatus:"paused" | "abandoned" }`。`actor`/`role`/`at`/`ref`/去空白后的 `reason` 来自获授权操作者与注入时钟；账本在加载/写入时失败关闭校验（闭合字段集、每 mission 一条、tower 角色、有界值、outcome/状态一致）且永不裁剪。解析绝不向 `state.attempts` 或 `plan.attemptLog` 创建条目，绝不设置 `confirmedStop`、绝不允许写 `confirmed-stopped`，绝不铸造 owner、计划修订、快照、证据或授权，也绝不调用 Host 或请求启动。因此它永远不会被计作任何真实 attempt 的 confirmed stop，也不会出现在由 attempt 推导的 `recovery`/`stopGates` 中。同一事务追加一条有界的 `plan.ownership` 活动行（因所有角色可读活动，故不含 actor/reason/callRef）；完整操作者证明保存在持久账本与操作者读取投影中。

**结果 `stopped`。** 套用既有 `active -> paused` 生命周期（`pauseCause:"user"`，沿用既有 pauseCause 词表与 shape 转换守卫；进行中的 task 归还为 open），并将 `mission.updatedAt` 设为决定时间。节点处于 paused 供后续规划；解析本身不授予重试、不启动任何工作。调度 tick 将其视为普通 paused 节点，不会仅因解析而发生计划推进。`stopped` 之后适用 paused 节点的既有 hot-edit 规则：对 paused 节点合法的操作（例如 retitle/retask/rewire/defer/annotate/resume）变为合法，而对 paused/无效节点仍被拒绝的操作继续拒绝。之后结束暂停只能通过既有显式 hotEdit/resume 与调度/手动策略，由其正常门禁铸造全新权威 attempt；旧证明保持不可变。

**结果 `abandoned`。** 对节点套用既有 abandon 生命周期：状态变为终态 `abandoned`，必填的非空原因追加为 abandon 备注，进行中的 task 归还为 open，既有的 `tower.mission.abandoned` 事件只在持久写入后发出。既有 abandon 守卫、审查/合并门禁与终态不可变性不被绕过：`abandoned` 之后 `mission.hotEdit`（包括 annotate）以 `terminal-immutable` 拒绝，spawn/takeover 同样拒绝。记录同一份证明；不创建合成 attempt/owner/confirmed stop。

**回执、幂等重复与冲突。** 成功调用返回有界 `PlanLegacyResolutionReceipt`：`receiptId`、`kind:"plan-legacy-resolution"`、`action:"resolve-legacy"`、`missionId`、`outcome`、`actor`、`role`、`at`、`ref`、`reason`、`previousMissionStatus`、`missionStatus`、`resolved:true`、`attemptCreated:false`、`confirmedStop:false`、`schedulerEligible:false`、`duplicate`、`changed` 与有界 `summary`。成功解析后以相同 mission 与 outcome 重复调用（任意合法 reason/callRef）返回既有持久首写证明：`duplicate:true`、`changed:false`、原始 actor/time/ref/reason，不追加第二条审计或活动行，不增加 revision，不产生状态 churn；不同的重复 reason/callRef 绝不重写首条记录。解析后以冲突的另一 outcome 调用稳定拒绝：`invalid-transition`、`details.reason:"legacy-resolution-conflict"`，零变更。无效重复（例如空白 reason）在幂等查找前先校验拒绝。证明与结果状态跨重启/reopen 保留，新打开的 Tower 实例投影完全一致。

**角色投影与重启。** `legacyProvenance.nodes[id].resolution` 向操作者显示完整证明。非操作者读取保留显式 legacy/resolved 标签、outcome、时间与状态，但隐去操作者身份与叙事（无 `actor`/`role`/`ref`/`reason`，带 `redacted:true`）。`types/index.d.ts` 声明 `PlanLegacyOutcome`、`PlanLegacyClassification`、`PlanLegacyResolutionRecord`、`PlanLegacyResolutionView`、`PlanLegacyProvenanceEntry`、`PlanLegacyReviewLabel`、`PlanLegacyProvenanceView` 与 `PlanLegacyResolutionReceipt`；`PlanStateRecord.legacyResolutions` 承载可选账本。

**表面预算决定（2026-12-30）。** #452 不新增注册的模型工具、配置键、功能开关、section 或组件，`scripts/surface-baseline.json` 测量值不变；仅增加既有 `agent.*` 命名空间中的一个仅限塔的 `tower_script` facade admin 方法 `agent.resolveLegacy`、增量可选 `plan.legacyResolutions[]` 账本、既有 `mission.planDag`/`mission.schedulerStatus` 上的增量 `legacyProvenance` 读取投影、类型声明、重新生成的 facade/events 参考与 EN+ZH 操作者文档。

## 完整周期保留与归档连续性（#453）

**整个周期的权威保留。** 已接受的修订快照（`plan.revisionLog[]`）、所有尝试（`plan.attemptLog[]` 与 `plan.attemptSeq`，包括 active、fenced、terminal failed/interrupted/cancelled/completed 以及迟到/隔离尝试）、每条 `ownershipHistory`（acquire/transfer/release 或显式操作者选择）、围栏与取消意图记录、确认停止证据、首次终态回执及其已接受证据引用、每条证据账本记录（`plan.evidenceLog[]` 与 `plan.evidenceSeq`）以及每条不可变隔离记录，在整个开放计划周期及其归档中完整保留。任何数量、年龄、显示分页或调度器历史上限都不会驱逐或裁剪它们。#453 移除了旧的 100 条隔离上限和 16 条终态回执证据引用上限：不同的迟到/冲突隔离记录和已接受证据引用只追加、不截断。被拒绝或陈旧 CAS 不追加任何记录；相同重复保持幂等且不产生副本。账本只含标识符、摘要、状态、时间戳、有界原因/元数据与不透明引用，绝不含原始密码/令牌、提示词、转录/输出正文或思维链。

**派生投影不是权威。** `state.attempts`、`state.turns`、`state.roster`、`scheduler.attempts/decisions/needsHuman/holds/attentionKeys`、`state.reviews`、`plan.reviews`、活动日志以及分页读取视图（`planRevisions`、`planAttempts`、`planEvidence`、图/状态页）仍是运行性或便利投影。滚动上限只能裁剪这些投影数组（例如调度器尝试保留最新 200 条派生行），绝不把裁剪写回权威账本。公共分页有界（元数据默认 20、最多 100 行；图默认 50、最多 200），并报告完整 `total`、`truncated`、`nextOffset` 与单调 `attemptSeq`/`evidenceSeq`。`authorityCompleteness` 是纯领域校验器 `planAuthorityCompleteness(plan)`（`domain/plan/cycle.js`）：只读不可变账本与指针，完全忽略派生投影/分页，返回 `complete`、各账本保留/期望数量与隔离总数。`mission.planDag.planRevisions.complete` 以及 `planAttempts`/`planEvidence` 的 total 与序列指针是公共完整性信号。遗留缺失会被显式报告（`legacy.revisions|attempts|evidence`），绝不视为完整或伪造为空历史。

**周期关闭与归档。** 当调度器工作流进入 `completed`（所有节点 merged/abandoned/completed-survey）时，既有战役生命周期关闭周期。同一次状态锁事务中 tick 会：

1. 若 reconciliation 即将写入带 tick 本地时间戳的权威（例如按 `now` 结算 attempt，或写入原地恢复观测 `observedAt`/`recordedAt`），先把该已对账草稿提交到 `state.json`，此时权威仍在热状态、周期仍开放（工作流 `completed`，完整账本保留，尚无归档）。这样关闭载荷对重试将读取的状态是确定性的，而不是对易变的草稿时间戳取哈希；
2. 从该已提交的完整权威快照构建一个不可变归档文档：`{ archiveVersion:1, kind:"plan-cycle", archiveId:"plan-cycle-<seq>", cycleSeq, planRevision, closedAt, authority:{ planRevision, revisionLog?, attemptLog?, attemptSeq?, evidenceLog?, evidenceSeq?, legacyResolutions? }, authorityDigest }`，其中 `authorityDigest` 是整个权威载荷的规范 SHA-256 摘要，并原子提交到 `<state-dir>/archive/plan-cycles/<archiveId>.json`（临时文件 + fsync + rename）。首写获胜：归档适配器对相同既有文档直接按原样返回且不重写；对同一周期 id 真正不同的载荷拒绝写入，绝不覆盖历史；
3. 仅在该归档提交之后，从热 `state.plan` 移除权威载荷字段，并提交紧凑指针 `plan.cycle = { seq, status:"closed", openedAt, closedAt, archiveId, archiveDigest }`。终态任务归档（`archive/index.json`、`archive/<year>.json`）保持不变且完全兼容。

若归档组件行被禁用或写入失败，完整权威留在热状态（不裁剪也不标记关闭），后续 tick 重试归档。归档 rename 前崩溃会在 `state.json` 留下完整的已对账热快照（新开实例读取完整历史；下一个 tick 从已提交状态生成归档）。归档提交后、紧凑状态写入前崩溃，会留下修订号与摘要都与归档文档完全相等的已提交热权威：重试直接按字节采用该校验过的归档并压缩状态，不再重新执行观测对账，因此更晚的 tick 时间不会产生冲突载荷。紧凑状态提交后崩溃则留下已关闭指针与完整归档。对已关闭周期重复执行关闭 tick 是严格无操作，不增加修订、不产生重复行、不重写归档。

已提交归档绝不被覆盖或静默延长。若合法迟到记录在仅归档崩溃之后落到仍未关闭的热权威（例如迟到冲突完成在周期尚未标记关闭时追加隔离记录），重试保持旧归档不可变，并把完整当前权威归档为下一个周期 id（`plan-cycle-<N+1>`，指针 `seq` 前进，`reopenedFrom` 指向前一个不可变归档）。任何记录都不会丢失、重复或重编号。

**回读、重开与合法扩展。** `plan.cycle.status:"closed"` 表示归档是唯一权威副本。公共 `mission.planDag` / `mission.schedulerStatus` 读取（包括按 `revision` 或 `attemptId` 重放、`stopGates`、恢复与来源推导）在内存中透明加载并校验归档文档，返回与关闭前相同的修订、尝试、所有权历史、围栏、确认停止证据、隔离记录、终态回执与证据链接，且不写盘。归档权威缺失、截断或摘要不匹配时失败关闭（`state-corrupt`），绝不返回空/部分周期。

其余承载权威的读取也在内存中复原同一份已校验归档（不写盘）：merge/preflight 门禁与 merge 准备（围栏尝试、绑定审查/验收/证据、plan-review 门禁）、完成与审查准入、手动 spawn/takeover/wake/恢复预检、confirm-stop 目标观测，以及读取侧调度规划。

下一次合法计划修订（已接受的 `mission.hotEdit` 或扩展已关闭战役的 `mission.plan`）会先把完整归档权威重载并校验到锁内草稿，**然后**才追加任何记录。随后 `plan.cycle` 推进为 `{ seq: previous+1, status:"open", openedAt, reopenedFrom: previousArchiveId }`，旧归档保持不可变。修订号从先前最大值 +1 继续且 `previousRevision` 链接到先前最大值；尝试 id/序号与证据 id/序号在先前最大值之后继续（绝不复用或重置）；旧记录逐字节保持相等，无重复、丢失、重编号或空缺。被拒绝/陈旧编辑或原子扩展写入前崩溃，都会让已关闭状态与归档逐字节不变；已接受扩展的重放被 CAS 拒绝且不写入。

**关闭后的迟到记录与变更。** 在状态锁内，每一条会变更权威的路径都会先重新加载并校验已关闭周期的归档权威、开启下一个周期序号，然后才追加任何记录：完成/审查仲裁及其仅隔离拒绝、停止围栏、取消结果注记、确认停止证据、操作者所有权选择、遗留解析、未启动尝试取消、plan-review 证据与人工 pass/revise/reject、hot edit 与新计划、手动获取/takeover/失败结算以及 wake/resume/回滚结算、运行性 attempt 链接/结算/对账与实体死亡写入、merge 授权证据、evidence-run/test/red-proof/外部 check 回执，以及验收证据。只有真实、持久的计划链接才会重开已关闭周期：仍保留在计划图中的节点成员关系、归档中属于该 mission 的 attempt，或计划所有权写入的非空 `planAttemptId`。通用运行性 `requestId`/request token 或手动 spawn 的 `planActor` 标志都不是计划链接；因此无关的非 plan 完成、审查、合并、spawn 开始/结果、死亡、释放/回收、roster 巡检与对账写入都保持紧凑关闭指针，不留下热权威，也绝不产生重复的 `plan-cycle-<N+1>`。已关闭纪元归档保持不可变；新记录随完整先前记录一起持久化到重开周期（仅复原一次：无重复、丢失、重置或重编号），之后关闭 tick 会把它归档为下一个不可变归档。

不追加记录的调用（相同已接受重复返回既有回执、相同操作者选择返回 duplicate 回执、陈旧/被拒绝请求）不写状态：紧凑关闭指针与归档字节保持不变，周期仍为已关闭。针对归档 terminal/fenced attempt 的迟到冲突完成或审查会被拒绝，其隔离记录保留在重开周期的归档 attempt 上。针对归档 attempt 的操作者选择按该 attempt 仲裁：同动作重复返回回执；领域拒绝的新选择（例如已终态归档 mission）返回真实领域原因（`plan-node-terminal`、`plan-attempt-not-held` 等），绝不是误导性的“not retained”/attempt 不存在拒绝。对已关闭周期的调度 tick 是严格无操作，绝不读取或写入已剥离的热 plan；无关的非 plan 遗留工作不会重开已关闭周期。

**Schema、遗留与表面决定（2026-12-30）。** `SCHEMA_VERSION` 仍为 `5`，`PLAN_SCHEMA_VERSION` 仍为 `1`：`plan.cycle` 是既有计划切片上的一个可选增量记录，每次加载/写入失败关闭校验（未知字段、错误 status/seq/id/digest/时间、已关闭周期仍留有任何权威字段、或开放周期携带归档字段均被拒绝）。无需迁移。没有 `revisionLog`、`attemptLog` 或 `evidenceLog` 的遗留状态关闭时归档骨架只携带 `planRevision` 与显式缺失；读取显示遗留 total 0、`complete:false`/`unretainedEarlierRevisions`；后续扩展从自己的下一个修订开始保留日志，绝不伪造更早修订、尝试、停止或所有者。`types/index.d.ts` 声明 `PlanCycleRecord`、`PlanCycleAuthority`、`PlanCycleArchiveDocument` 与 `PlanAuthorityCompleteness`，`PlanStateRecord.cycle` 承载可选指针。#453 不新增模型工具、配置键、功能开关、审批或门禁变更。`mission.planDag.plan.cycle` 仅在周期指针存在（已关闭或已重开）时出现，因此遗留/首次开放输出保持在同一 Host 预算内。测得的 `scripts/surface-baseline.json` 值不变（工具描述/schema 字节未变）。

## 按角色分离的审计可见性与 doctor 差异报告（#454）

**角色可见性矩阵。** 所有权审计读取复用既有 `mission.planDag` facade，不新增模型工具、配置键、功能开关、审批或 UI 布局。Tower 操作者通过 `mission.planDag({ auditOffset, auditLimit })` 获得 `ownershipAudit`：按节点顺序的持久 attempt 条目（`kind:"attempt"`，含 `attemptId`、冻结 `planRevision`/`inputDigest`、`owner`/`currentOwner`/`previousOwner`/`source`、`state`、`actions` 有序动作页、`fence`/`cancellation`/`confirmedStop`（含读取时 `freshness`）/`observation`/`quarantine`/`terminalReceipt`、`stopState`、节点当前 `requiredOperatorAction`）；无持久 attempt 的计划节点显式输出 `kind:"node"`、`attemptId:null`、`state:"no-durable-attempt"` 与 legacy/unknown-provenance 分类，绝不伪造所有者或尝试。`actions` 合并 `ownershipHistory[]` 与不可变 fence/confirmed-stop/terminal 记录，按时间及所有权阶段排序（acquire/transfer/cancel-unlaunched → fence → confirmed-stop → terminal → release/return/release-without-retry/release-ownership），每条含 actor/role/time/ref/有界已清洗 reason 与 previous→new owner/state 或 outcome/receipt/evidence；缺失字段显式为 `"unknown"`。`actionPreviewLimit` 为 20，完整动作通过 `attemptId` + `actionOffset`/`actionLimit`（默认 50、最大 200，带 `total`/`truncated`/`nextOffset`）分页；`ownershipAudit` 为选择性字段：默认 `planDag` 输出不含该字段以维持既有 Host 输出预算；传入 `auditOffset`/`auditLimit`（默认 10、最大 50）时返回有界条目及完整的 `total`/`totalNodes`/`totalAttempts`/`totalActions`/`truncated`/`nextOffset` 标记，分页从不隐藏仍有权威记录的事实。非操作者显式请求审计只得到 `{ scope:"own-attempts", available:false, reason:"operator-only" }`。`mission.schedulerStatus` 保持紧凑，不新增操作者审计正文。

`requiredOperatorAction` 只挂在节点最新 attempt 上（历史条目仅通过 `node.requiredOperatorAction` 看到节点当前动作），取值含：`confirm-stop`（未确认 fenced 尝试，给出 `agent.confirmStop({ attemptId })` 与等待证据）、`replacement`（已确认停止且无选择，给出 `agent.spawn`/`agent.takeover`）、`manual-ownership-choice`（被保留的失败/中断/取消手动尝试，给出 `agent.returnForRetry`/`agent.releaseWithoutRetry`/`agent.releaseOwnership`）、`operator-decision`/`cancel-unlaunched`（存活未知/未确认/过期观测或已证明从未启动的调度声明）、`legacy-resolution`（未解决 legacy active-unowned 节点，给出 `agent.resolveLegacy`）以及 `none`。`confirmedStop.freshness`/`observation.freshness` 为 `fresh`（`now - observedAt <= 30000ms`）、`stale` 或 `unknown`；过期绝不撤销确认停止或解除 fence，只如实报告观测年龄。活动尝试无观测时显式 `recorded:false,outcome:"unknown",reason:"no-observation-recorded",freshness:"unknown"`。

**工作者与审查者最小权限。** Worker/reviewer/survey 仅能回放自己的 attempt（`available:false, reason:"not-retained-or-not-visible"` 对他人不泄露身份），只看到自己的身份、冻结输入/摘要与最小状态；`ownershipAudit` 仅返回 `{ scope:"own-attempts", available:false, reason:"operator-only" }`。非操作者回放：手动/操作者所有权动作的 actor/role 为 `redacted` 且省略 ref/reason；scheduler 动作只保留系统身份/时间；`actionId` 与 `runtimeRefs.requestToken` 为 `"redacted"`；fence 隐藏 actor/role/ref/reason；cancellation 仅保留必要状态（不含操作者调用/会话或 Host 回调引用）；quarantine 仅保留 `seq/at/kind/reportedOutcome/disposition`；终态回执对非 scheduler actor/role 脱敏；recovery 仅保留 outcome/reason/time/source。非操作者按 `revision` 回放被取代/撤回计划内容返回 `{ available:false, revision, reason:"operator-only" }`（无 `snapshot`/`metadata`）；自己的冻结输入仍通过自己的 `planAttempt` 获取。非操作者 `planDag` 的 `reviews:[]`，`planReview` 仅保留状态/轮次/摘要/时间标志（不含 `humanOpinion`/`previousFindings`/`previousSuggestions`/reviewer 路由），workflow 移除 `pauseReason`，holds/pending 移除 `reason`/`detail`。计划所有权活动行与 roster 中断结果改为操作者/原因中立的派生投影；普通非计划中断行为不变。未授权调用继续失败关闭且不改状态/审计。

**隐私边界。** 持久账本只含标识符/摘要/状态/时间戳/actor-role/有界操作者原因/结果摘要与不透明引用。`domain/plan/audit-text.js` 在写入 reason/terminalDetail/quarantine detail/修订原因/legacy 解析原因前清洗凭据形态内容（Bearer/Basic、GitHub/PAT token、`sk-`/`pk-`/`rk-`、带标签的 secret/password/token/authorization、URL userinfo、私钥块）与控制字节，读取投影再次清洗作为纵深防御。既有原始完成报告/会话/载荷存储保持原访问控制不变；原始渲染提示词、模型消息、工具输出正文、完整转录与隐藏推理绝不进入 `plan.attemptLog`/`evidenceLog`/`revisionLog`/`legacyResolutions`、活动行、`planDag`/`schedulerStatus` 视图或 `repo.doctor` 行。

**Doctor 差异报告（`plan-ownership`）。** 仅当存在计划/尝试账本时 `tower.repo.doctor` 增加仅告警的 `plan-ownership` 行（非计划仓库输出不变）。`domain/plan/discrepancies.js` 只读比较派生 roster/operational attempts/scheduler.running/scheduler.attempts/missions[].status 与权威 `plan.attemptLog[]`，报告精确当前字段事实：派生行声称 live/active/reserved 而权威为 terminal/fenced（含 confirmed-stop 状态）、派生行声称 ended/open 与权威相反、引用不存在的 attempt id、mission/role 绑定不一致、计划节点派生 live 却无持久 attempt/owner（legacy/unknown provenance，不伪造所有者）、终态 mission 与仍 active/fenced 的尝试冲突；并如实报告无新鲜 Host 观测的 active 尝试（`active-liveness-unconfirmed`）、未知结果（`active-liveness-unknown`）、超过 30 秒新鲜窗口的 live 观测（`active-live-observation-stale`，含 age/freshness）与未确认停止的 fenced 尝试（`fenced-stop-unconfirmed`，terminating/draining）。未知/未确认/过期绝不会被折叠成健康或死亡。一致且无过期观测时 `pass`；有任一事实时 `warn`，`detail` 为清洗后有界（最多 12 条事实，其余 `+N more`），`action` 指向 `mission.planDag` 只读诊断。该行绝不 `fail`、不改变 `ok`/健康、不阻塞所有权真相、不自动修复派生行、不修改 ownership/attempt/mission/scheduler/roster、不追加 activity：`state.json` 与活动日志字节不变。无权威 attempt 账本的 legacy 计划报告 `legacy / unknown-provenance`（不判定健康或死亡）并指向 `agent.resolveLegacy`；已关闭周期在内存中只读恢复归档权威再比较，归档不可读时如实告警且不修复。

**Schema、表面与生成契约决定（2026-12-30）。** `SCHEMA_VERSION` 保持 `5`、`PLAN_SCHEMA_VERSION` 保持 `1`：不新增持久字段、迁移或 schema 变更（新字段均为读取时投影；doctor 只读状态）。不新增模型工具、配置键、功能开关、审批门或其他 UI/区域设置。唯一公共增量是既有 `mission.planDag` 的四个可选输入 `auditOffset`/`auditLimit`/`actionOffset`/`actionLimit` 与增量只读输出 `ownershipAudit`、可选 `planAttempt.audit`、读取时 `confirmedStop.freshness`/`observation`/`requiredOperatorAction`；测量的 surface-budget 基线（工具、工具 schema、配置键、section、组件）不变。`types/index.d.ts` 新增审计/差异契约类型并扩展 `PlanAttemptReplay`；通过仓库脚本重新生成 facade/tools 参考并更新 `scripts/pack-manifest.txt`。

## 限制、迁移与已知边界

- Host 实机审查者激活路径（`host/scheduler-runtime.js`）使用 `ctx.subagents.startActivation` 且不发送
  `outputSchema`（提示词中的文本 verdict；先检查 `stopReason` 再读取最终助手 ContentBlocks），校验已安装
  Host 的 preset registry/组合清单与真实 child 路由，并要求 `ctx.get('agents')` 中存在存活属主。自动测试以假对象/注入 runner 覆盖 runner 契约、策略拒绝、路由记录、定时器、存活观测与
  后台对话框；真实模型审查者冒烟与真实连接 UI 的对话框冒烟仍属于发布环境验证，不声称已运行。
- Forge/PR landing（#266，ADR 0020）由 M327 实现：`landing.status` 是纯读取，`landing.open`/`landing.sync`/
  `landing.land` 是仅塔可用的同步 `tower_script` 方法；旧 `mission.land`/`mission.forgeStatus` 仍为保留/未知。
  PR 模式 `mission.merge` 与调度器内部 merge 调用经过同一带门禁的 forge 用例和 stale-gate CAS 拒绝，
  绝不通过 `tower_script` 回环，也绝不绕过 Tower 门禁。不自动 teardown（merge 后显式 `repo.teardown`）；
  `scheduler.autoMerge` 默认 false 且仅显式启用。
- 审查者激活要求 profile 中内置 `tower-reviewer` 行（含 `dsh-tower/reviewer` 策略与只读文件工具）与显式
  `plan.autoReview.reviewerModel` 别名，且其 provider/model 不同于存活规划者路由。仅仓库配置不能提供 profile
  的模型池；迁移必须在 profile 层添加别名与选择。
- `mission.update` 仍用于普通生命周期/任务/scope 更新，不是计划 hot edit，不增加 `plan.revision`；启用自动
  审查时，对计划承载字段的改动通过 digest 检测并强制新一轮有界审查（失败关闭）。审查者 hold 只在显式
  resume/编辑时释放，不随时间流逝清除。
- 计划审查者 spawn 复用内部 `tower_spawn` 处理器与配置的 reviewer 放置；无存活属主时延迟意图；其他激活/
  路由/preset 拒绝记录为审查者 hold/attention，绝不绕过。

## 升级说明

无需迁移命令或 schema 版本变化。旧状态加载后读作计划修订 0 / 调度器 idle；首次计划或编辑初始化增量切片。
移除仍调用已删除等待/轮询工具的旧模型脚本：用 `mission.planDag`/`mission.schedulerStatus` 读取，用
`mission.hotEdit` 编辑，用 `mission.revisePlan` 解决计划审查。调度器默认启用；仅需手动推进时设置
`scheduler.enabled: false`；除非确需门禁通过后的自动 merge，否则保持 `scheduler.autoMerge: false`。
`plan.autoReview.enabled` 默认关闭。启用前 profile 必须：(1) 注册内置只读 `tower-reviewer` preset；
(2) 在 `spawn.models` 定义 provider/model 不同于存活规划者路由的别名，并把 `plan.autoReview.reviewerModel`
设为该别名；空/`inherit` 不再回退到 `spawn.defaults.reviewer`。
