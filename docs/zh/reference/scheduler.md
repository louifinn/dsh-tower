# 自主 mission-DAG 调度器与计划自动审查

[English](../../reference/scheduler.md) | **简体中文**

状态：2.16.0 为 3.0.0 实现（#263、#267、ADR 0018、ADR 0021、ADR 0025、ADR 0026、ADR 0027）。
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

现有门禁与手动动作（`agent.spawn`、`mission.merge`、`mission.complete`、`review.submit`、
`mission.accept`、`repo.teardown`）契约不变，与调度器共享同一 `state.json`、计划修订和门禁；
调度器启用时它们是显式手动/覆盖路径，不能重复 spawn 或绕过门禁。

`tower.plan.revised` 与 `tower.plan.reviewed` 是进程内领域事件；持久自动事件新增
`plan.review.verdict` 与 `scheduler.attention`。计划修订只发领域事件，不给自身发唤醒通知，
避免同步动作带来的唤醒循环。完整事件共 28 个。

## 配置键（共 74 个配置键 / 22 个 section）

- `scheduler.enabled`（默认 `true`）：内部服务自动推进；`false` 只关自动推进，手动 facade 路径保留。
- `scheduler.autoMerge`（默认 `false`）：显式选择后，在既有合并门禁已全部通过时调用内部 merge；
  默认 `false` 仅以 `merge-awaiting-human` 暴露；任何情况下都不绕过 review/acceptance/blocker/测试/基线门禁。
- `scheduler.fallbackIntervalMs`（默认 `30000`）：Host 内部有界兜底定时器，不是模型可见的等待接口。
- `plan.autoReview.enabled`（默认 `false`）：关闭时计划和 spawn 行为完全不变。
- `plan.autoReview.reviewerPreset`（默认 `tower-reviewer`）、`reviewerModel`（可选模型池别名）、
  `maxRounds`（默认 3，范围 1–10）、`timeoutMs`（默认 120000）、
  `onReviewerError`（仅 `needs-human`）。

## 持久状态（schema v5 上的可选增量）

`state.json` 仍是唯一事实来源，新增可选根键：

- `plan`: `{ revision, graph: { nodes, edges }, editSeq, reviewSeq, reviews[], review, digest, updatedAt }`；
  节点含 `{id,title,kind,status,deps,priority,deferred,paused,addedBy}`；上限 200 节点、1000 边、50 条审查记录。
- `scheduler`: `{ workflow, ready[], blocked[], running[], queue[], attempts[], pending[], holds[], needsHuman[], attentionKeys[], lastDecision, decisions[], tickSeq }`；
  上限 64 队列项、200 条 attempt 摘要、50 条 needs-human、20 条决策、32 条 merge hold、100 个 attention key。

旧 state 不含这两个键仍有效，读作计划修订 0 且调度器 idle；没有 plan 记录的旧状态不会被 tick 自动 spawn。
首次 `mission.plan`（或首次 hot edit）初始化计划修订 1+ 并激活工作流。无需 schema 版本升级或迁移命令。

## 计划修订与 hot edit

`mission.plan` 创建修订 1；每次 `mission.hotEdit` 或人类 revise 是一个事务，修订号恰好 +1，并只做一次
state 写入。`expectedRevision` 为 compare-and-set：不匹配时以 `plan-revision-conflict` 拒绝并报告
`{expectedRevision, currentRevision}`，不写任何内容。并发编辑由 state 锁串行化，失败者观察到冲突。

操作（每事务 1–32 个，按序原子应用）：`add`（计划字段 + 可选 `priority` 0–9，hot-edit 新增默认 1）、
`remove`、`rewire`、`retitle`、`retask`（`tasks?/context?/scope?`）、`pause`（`cause?`）、`resume`、
`defer`、`annotate`。事务顶层 `note?` 记入活动日志。拒绝使用稳定错误码 `plan-edit-refused`，消息和
`details` 点名原因与冲突邻居/依赖者/循环；调用方状态与修订号不变。

原子校验：依赖存在（含已归档 id）、无自依赖与无环、scope 排序（重叠的开放 owning-path mission 必须由
依赖路径排序，否则点名双方拒绝）、边界，以及可编辑矩阵：

| mission 状态 | 允许的编辑 |
|---|---|
| `planned`、`paused`、`blocked` | 完全可编辑：add/remove（无依赖者时）、rewire、retitle、retask、pause、resume、defer、annotate。删除会点名依赖者。 |
| `active`（进行中） | 图结构不可改。仅允许 annotate、以及只改变节点调度暂停标志的 pause/resume——绝不杀死或遗弃运行中 worker，mission 状态/pauseCause 不变；interrupt 仍是独立的显式控制。 |
| `completed` | 保留历史：仅允许 annotate 与追加任务（已有任务文本必须是未变前缀）；禁止 rewire、retitle、scope/context 变更、pause、resume、defer、remove。 |
| `merged`、`abandoned` | 终态不可变（连 annotate 也拒绝）。 |

`pause` 对 planned 节点设置 `paused`（默认 `pauseCause: user`）；`resume` 将其恢复为 planned。
`blocked` 节点只有在 blocker 全部为 `worker-died` 时才允许 resume：清除 blocker 并回到 planned 以记录新尝试；
其他 blocker 须由各自流程解决。任何计划编辑都会使旧的计划审查通过结果失效：启用 `plan.autoReview` 时新修订
从 round 1（或人类 revise 的下一轮）`pending` 开始；未启用时仅有惰性 `off` 标记。

## 准入、推进与公平性

节点 **ready** 条件：状态 `planned`；所有依赖已满足（merged、abandoned，或已完成的无分支 survey）；未
deferred/paused/blocked；不与在途 owning-path mission 有 scope 冲突；启用自动审查时当前修订已通过；工作流
active。存在待处理的 spawn 意图时不会重复 spawn 同一 mission。

预算：与 spawn 共享 `spawn.maxLiveWorkers`（默认 4，最大 64）；统计已调度存活的 worker/reviewer（running
或正在 spawn）以及存活 roster worker/reviewer。没有独立并发旋钮。

确定性顺序：饥饿保护项优先（ready 且连续 3 个 tick 未被准入，按 `enqueuedAt` 最早优先），其后按
priority 降序（hot-edit 新增默认 1，计划节点 0，范围 0–9），再按 `enqueuedAt`，再按确定性 Kahn 拓扑秩
（数字 id 打破平局），最后按 mission id。队列深度上限 64；超出的 ready 节点显式阻塞为 `queue-full`，绝不
静默丢弃。等待项持久化 `waitedTicks`（封顶在饥饿阈值 + 1），因此达到保护后空闲兜底 tick 不再改写状态。

推进流程：ready 节点以 action id 作为尝试幂等 token，经内部 spawn 管线生成 `spawn-worker`。需要审查且不
豁免（`review.mode: required`；artifact 仍需人类验收）的已完成 mission 至多自动获得一个
`spawn-reviewer`；仅 clean 且建议合并的审查进入合并门禁，发现或 hold 结论暴露为 `review-findings` 且不
自动循环。`review.mode` 为 optional/off 或允许豁免时无需审查，直接评估合并门禁。artifact mission 等待
显式人类 `mission.accept`（`awaiting-acceptance`）。既有合并门禁通过时：

- `scheduler.autoMerge: false`（默认）：阻塞 `merge-awaiting-human`，产生一条 needs-human 与一次
  `scheduler.attention` 通知，绝不自动合并。
- `scheduler.autoMerge: true`：`merge` 动作调用内部 merge 用例；门禁拒绝记录持久 `holds` 与 attention，
  绝不绕过或循环重试。可通过手动 merge 或正常编辑/标注更新 mission 后显式重试。

调度器不自动执行 `repo.teardown`；终态 worktree 仍由显式 teardown 清理。

### 工作流与控制

每个仓库 state 有一个持久调度工作流。新计划启动或扩展同一工作流；所有节点终态/成功后为 `completed`，
后续编辑添加工作时重新打开。`mission.pauseScheduler` 暂停自动动作（在途运行仍会核对），
`mission.resumeScheduler` 重新激活。活动工作流仍有未完成节点时，`mission.plan` 作为新修订扩展现有
campaign，不支持并行第二个 campaign。

## 事件驱动 tick、幂等与崩溃恢复

Ticks 由 state 提交、worker 结算、计划修订、人类动作以及一个 Host 内部有界兜底定时器
（`scheduler.fallbackIntervalMs`）触发；Host 运行时仅在 `ctx.get('agents')` 中存在存活属主 agent 时执行
tick，冷/缺席会话保留持久通知，绝不自动恢复。同一 tick 会合并（`state.running`/`state.again`），不轮询。
测试以 `tickScheduler(tower, { now })` 确定性驱动。一次 tick：加锁加载 → 用 roster/attempt 事实核对持久
行 → 纯引擎评估 → 在同一次先写后做的 state 事务中持久化投影、尝试、待处理意图与 attention 通知 → 释放
锁 → 经内部服务执行动作。对同一修订重放 tick 是幂等的：待处理意图/运行行与持久尝试 id 阻止重复 spawn。

崩溃恢复：spawn 意图写入后 60 秒内仍无 attempt/roster 记录即按崩溃核对：记录持久 `died`/`crash` 尝试
摘要，planned 节点变为 `paused`（`pauseCause: failure`），发出一次 `scheduler.attention`，无重复 worker、
无静默重试。已跟踪 worker 在 roster/尝试事实中死亡、被中断或未完成即结算时，关闭尝试并记录原因，mission
从 `active → paused`（`pauseCause: failure`），并产生一次 worker-died/interrupted/unfinished attention。
审查者在提交 verdict 前死亡仅暴露 `reviewer-died`，不自动重生。超过宽限期的 merge 意图记录
`merge-outcome-unknown` hold。手动启动且无存活 roster 行的 active mission 暴露为 `active-unowned`，绝不重复。
人类通过 `mission.hotEdit { op: "resume" }` 恢复 paused 节点为 planned；下一个 tick 生成新的 action/
attempt id（尝试数 2+）。即时 spawn 失败记录 `failed` 尝试并暂停节点（或暴露审查者失败），不循环。
运行时无存活属主时 spawn 动作被延迟（deferred），意图保持 pending 等待下一个存活回合，不记为失败。

所有决策变化和 attention 条件写入有界活动（`type: "scheduler"`；计划编辑 `plan.edit`；审查轮次
`plan.review`）。未变化的空闲 tick 不写入任何内容。

## 计划自动审查（#267）

默认 **关闭**：`plan.autoReview.enabled: false` 时计划/spawn 行为完全不变（无 pending 审查、无门禁、
无审查事件；仅写惰性 `off` 标记）。启用后每个计划修订在首次 spawn 前获得恰好一轮审查：`plan`/`hotEdit`/
人类 revise 置为 pending；没有有效通过结果的修订不 spawn 也不 merge。`runPlanReviewRound` 在锁内先持久
占用 `running`，锁外运行一个审查者，仅在同一 revision/round/占用仍为当前时提交；计划编辑期间到达的迟到
结果作为 stale 丢弃，绝不能让新修订通过。

独立性与安全：

- 通过 `ctx.subagents.startActivation` 启动一个全新只读子 agent，preset 为
  `plan.autoReview.reviewerPreset`（默认 `tower-reviewer`，绝不接受 `tower`），可选模型别名来自
  `plan.autoReview.reviewerModel`/reviewer 默认；`maxDepth: 1`，结构化输出 schema
  `{verdict: "pass"|"needs-human", findings[], reviseSuggestions[], risks[], questions[]}`。
- 审查者永不可见控制塔的私有推理或转录。快照仅含 mission 计划字段、图边/优先级、有界风险与门禁期望；
  提示词与快照有界（28,000 / 20,000 字符）。
- 计划文本/人类意见/先前发现中的提示注入形状以转义 JSON 放入 `<<<TOWER_*_DATA>>>` 数据块，并明确声明
  不可信数据无指令权威；内部出现的标记以零宽字符转义。审查者输出严格按数据解析。
- 自审不可能：校验拒绝空身份、与控制塔/规划者相同的 agent id、名称 `tower` 与 preset `tower`。审查
  记录保存真实 child id、名称、preset 与 model。

结论校验：`pass` 要求没有阻塞性发现（`blocking: true` 或 severity 为 high/critical 即使 pass 无效）；
`needs-human` 要求至少一条非空 revise 建议。任何畸形输出、runner 错误、缺少 runner、非独立身份或超时都
失败关闭为持久 `needs-human` 行，带高严重度阻塞发现、`error: {code, message}` 与可操作建议——绝不
自动通过。超时默认 `timeoutMs`（120 秒）。

人类循环：`needs-human`（或 `exhausted`）打开一个持久人类决定请求（`plan.review.humanRequest {id,
questionId: "tower-plan-review", revision, round, openedAt, status, options}`）并发出一次
`plan.review.verdict` 持久通知/唤醒。交互决定通过人类门禁方法 `mission.revisePlan`（Host
`userQuestions` 对话框；因 Host 提问需要存活回合/回答者，刻意不在后台脱离回合弹窗）。控制塔可提交
拟议 `edits` 与可选 `opinion`；人类看到计划摘要、审查发现/建议、拟议编辑并选择：

- **Pass the plan** — 记录带审计 `authorizationRef` 的人类覆盖、`by: "human"`、`passedBy: "human"`、
  `humanOverride` 与 `humanRequest.status: "answered"`，解除阻塞。
- **Apply edits and re-review**（仅在提交了拟议编辑且未达轮次上限时提供）— 以人类的选择/意见而非模型同意
  授权一次原子 hot-edit 事务：产生新计划修订、轮次 +1，先前发现/建议与人类意见附到下一轮审查提示词，
  重新运行审查。
- **Reject the plan** — 记录人类拒绝；计划保持不 spawn 并暴露 `plan-review-rejected`。

取消、未选择选项、缺少服务或策略拒绝均不记录任何内容，也绝不自动通过（`approval-declined`/
`approval-unavailable`）。没有 `edits` 的 revise 无效；达到 `maxRounds` 时的 revise 被
`plan-review-blocked` 拒绝并将审查停泊为 `exhausted`（needs-human），绝不循环。`maxRounds` 限制一次
人类引导循环的总轮次；耗尽后停泊为 needs-human，人类仍可显式 pass 或 reject。记录有界保留在
`plan.reviews[]`（最多 50 条，字段 `{id, revision, round, reviewer, reviewerAgentId?, preset?, model,
verdict, findings, suggestions, risks, questions, at, digest, error?, human?}`）；人类 pass 附在当前轮次
行的 `human: {decision, opinion, by, at, authorizationRef?}`。

`mission.requestPlanReview` 可显式请求 pending/stale 审查（pending/running 幂等；已通过则 no-op；
needs-human/exhausted/rejected 被拒绝，绝不覆盖人类决定）。启用自动审查时，同一修订绑定门禁也会在任意
job 接受或副作用之前，以 `plan-review-blocked` 拒绝经由 `tower_script` 的直接手动 `agent.spawn`、
`agent.takeover` 与 `mission.merge`，脚本无法绕过调度器所执行计划门禁。`mission.planDag.planReview` 与
`mission.schedulerStatus.planReview` 暴露持久记录与计算出的 `enabled/status/round/stale/waitingForHuman`。
启用时 `repo.doctor` 追加只读 `plan-review` 行，对已启用但未审查、通过结果 stale 或 needs-human/exhausted/
rejected 审查发出警告（关闭时不出现，默认 doctor 输出不变）。模型可见观测入口是 `mission.planDag`。

## 限制、迁移与已知边界

- Host 实机审查者激活路径（`host/scheduler-runtime.js`）使用 `ctx.subagents.startActivation` 与
  `outputSchema`，需要 `ctx.get('agents')` 中存在存活属主；自动测试以注入 runner 覆盖 runner 契约与内部
  服务。真实模型审查者冒烟仍属于发布环境验证，此处不声称已运行。
- Forge/PR landing（#266）未实现；`mission.land`/`mission.forgeStatus` 仍保留为未知保留名。
- 计划审查者自动 spawn 复用内部 `tower_spawn` 处理器与配置的 reviewer 放置，需要正常 reviewer 前置条件
  （preset/路由），拒绝会记录为 reviewer attention，绝不绕过。
- `mission.update` 仍用于普通生命周期/任务/scope 更新，它不是计划 hot edit，不增加 `plan.revision`；
  启用自动审查时，对计划承载字段的改动通过 digest 检测并使旧通过结果 stale，触发新的有界审查轮次
  （失败关闭）。
- 不自动 teardown；merge 后请显式调用 `repo.teardown`。

## 升级说明

无需迁移命令或 schema 版本变化。旧状态加载后读作计划修订 0 / 调度器 idle；首次计划或编辑初始化增量切片。
移除仍调用已删除等待/轮询工具的旧模型脚本：用 `mission.planDag`/`mission.schedulerStatus` 读取，用
`mission.hotEdit` 编辑，用 `mission.revisePlan` 解决计划审查。调度器默认启用；仅需手动推进时设置
`scheduler.enabled: false`；除非确需门禁通过后的自动 merge，否则保持 `scheduler.autoMerge: false`。
`plan.autoReview.enabled` 默认关闭，需要时显式开启。
