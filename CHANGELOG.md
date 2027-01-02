# Changelog

> 自 2.0.0 起，每个版本按 **新增 / 变更 / 修复** 三类组织；更早的版本保留原始流水式记录。

## 未发布（Unreleased）

## 3.0.0-rc.7（2027-01-02）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选在 `3.0.0-rc.6` 之后只包含缺陷修复与仅测试的守卫加固（#469、#459、#461、#464、#423，对应 M379–M383），以及仅文档的 ADR 0030 记录更新（#472），不重新罗列 3.0 功能。发布渠道仅为 npm `next`（`--tag next`，**绝不**使用 `latest`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。按 ADR 0024，任何新的 RC 都会重置 72 小时 soak：计时从 `rc.7` 发布起重新计算，经过至少 72 小时、门禁全绿并验证真实挂载与升级迁移路径后才可发布 3.0.0 稳定版。**此前 rc.1 的全部 3.0 破坏性变更与迁移说明仍然适用**（见下方 3.0.0-rc.1 段与升级指南）；rc.7 没有数据迁移，状态 schema 仍为 **v5**，不新增运行时配置键。<!-- release-prep-caveat:begin -->本准备提交不声称 rc.7 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。<!-- release-prep-caveat:end -->

> **升级警告——自动清理仍默认开启，且不设宽限期。** rc.7 继续包含 rc.4 引入的自动清理（#405–#413），五个 `worktrees.autoCleanup` 键及其默认值不变。从 rc.4、rc.5 或 rc.6 升级的已 attach 部署沿用既有设置；从 rc.3 或更早版本升级、或尚未 attach 过包含该功能构建的用户，下方 rc.4 段与[自动清理指南](docs/guide/automatic-cleanup.md)的首次 attach 前警告完整适用：升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即回收**升级前已存在**的合格记录，没有迁移标记、宽限期或既有标记要求。若要保留旧 checkout，必须在**启动并首次 attach 包含该功能的构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`；已被清理删除的干净检出无法由 Tower 恢复。

### 变更

- **仅测试/开发者守卫：共享属性测试 harness 与文档输入计数算术（#464，M382）**：新增 `tests/property-harness.test.mjs` 与源码分析器 `tests/property/helpers/harness-guard.mjs`，在每次离线测试中扫描全部 `tests/property/**/*.prop.mjs`：每个属性都必须经共享 `runProperty` harness 注册并遵循分层计划（PR 层 3 个固定种子 × 每种子 100 个生成输入，long 层 1 个种子 × 2,000 个输入），任何未列入允许列表的 `numRuns` 覆盖都被拒绝；只有三个带版本的旧 `plan-*` 条目可继续直接调用 `fc.assert`/`fc.check`（各自固定其预期 `numRuns` 列表与固定输入总数），其他直接调用或 `fc.check` 一律使守卫红灯；守卫同时把 `docs/architecture/hot-edit-ownership-closure.md` 与 `tests/README.md` 中记录的字面计数与从源码重新计算的计数比对，目前没有任何 harness `numRuns` 覆盖在允许列表中。该变更只涉及测试与文档，不改变任何生产代码、运行时行为、配置、状态、工具或 UI。
- **仅文档：ADR 0030 记录 G3 行动清单与 G5 对话框证据（#472）**：只更新架构决策记录 `docs/adr/0030-dsh-go-native-controls-and-settings.md` 及 EN/ZH 的 DSH Go 参考；不新增或改变任何运行时功能、配置键、工具或 UI。

### 修复

- **`tower.*` 命名空间字符串化不再派发 facade RPC 或杀死 Host（#469，M379）**：`adapters/ptc-vm.js` 中的命名空间 Proxy 现在本地回答语言级探测。`String(tower.verify)`、模板字符串、`+ ""`、`toLocaleString()` 与 `Symbol.toPrimitive` 返回 `tower.<命名空间>`；`valueOf()` 返回命名空间自身；`JSON.stringify` 视其为空对象；`Object.prototype` 的 `hasOwnProperty`、`isPrototypeOf`、`propertyIsEnumerable`、`__defineGetter__`、`__defineSetter__`、`__lookupGetter__`、`__lookupSetter__` 等反射辅助直接由原型回答；`__proto__` 与既有的 `then`/`toJSON`/`inspect`/`constructor`/`prototype` 一样返回 `undefined`。这些语言操作不再进入 `__makeCall`，因此不会派发 `verify.toString`/`test.toString` 之类不存在的 facade 方法，也不会把由此产生的未知方法拒绝升级为 Host 致命退出；真正的未知方法名（如 `tower.test.nonexistent({})`）仍照常派发并以 `unknown-method` 拒绝，脚本失败但 Host 保持存活并可继续执行后续脚本。不新增或删除任何 facade 方法。
- **带证明地恢复撕裂的 `state.commit.lock`，保留备份与持久恢复审计（#459，M380）**：Host 重启可能把短命的提交互斥留成零字节或截断字节，过去这会让所有普通状态写入卡在 `state-commit-busy` 直到人工强制清理。现在下一次状态写入（包括通过 `tower.repo.init` 进行的首次写入）只在证明前一个写者已消失时自动回收：本次写入已在磁盘持有带自身 token 与 PID 的新鲜 `state.lock`，撕裂字节中可恢复的 PID 不存活，且提交记录的墙钟 mtime 至少已过 5000 ms 撕裂宽限期并早于本次 state 锁的获取。坏字节被移到唯一的数字后缀 `.recovered-<timestamp><tick>` 备份（绝不删除），并追加一条操作者可见的 `type:"lock-recovered"` 活动行，记录 `lockPath`、`backup`、`bytes`、`mtime`、`pid` 与证明。恢复审计以“待写入意图”先于移动落盘：若追加失败，本次写入以 `state-io-failed`（`details.reason:"commit-lock-recovery-audit-pending"`，点名备份与待写入意图）失败关闭，下一次状态写入在提交任何内容前先补写该行，期间出现的新存活提交互斥只被记录、字节保持不变。存活持有者（包括撕裂字节中命名了存活 PID 的情况）、没有可证明 PID 的可解析记录、尚新鲜的撕裂记录、以及在本会话取得 state 锁之后产生的记录一律不被自动回收：`state-commit-busy` 继续失败关闭，在消息/详情给出锁的 `path`、`bytes`、`mtime`、`details.recovery` 与 `nextAction` 中的确切恢复调用，并在 `details.autoRecovery.reason` 报告拒绝自动恢复的原因（`torn-fresh`、`not-torn`、`holder-alive`、`no-state-lock-proof`）。显式恢复仍是 `tower_script` 内通过 Tower 脚本接口发起的 `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` 调用：不带 `force` 时不可读记录以 `state-commit-lock-unreadable` 拒绝并给出路径、字节数、mtime 与该调用；带 `force` 时其原始字节移至备份。`tower.repo.doctor({})` 保持只读并在 `commitLock` 报告中给出 `bytes`/`mtime`/`mtimeMs`；`tower.lock.status({})` 同样只读但不暴露这些提交互斥字节/mtime 事实，两者都绝不移动记录。不新增配置键、状态字段或迁移命令。
- **成功结束的审查者轮次不再在 `state.turns` 中记为 `died`（#461，M381）**：被接受的审查者裁决现在只在该审查者仍打开的轮次上记下 `acceptedReviewId`/`acceptedReviewAt`（schema v5 turn 记录上的可加可选字段）作为证据，不关闭轮次；轮次保持打开，直到审查者真正的普通 `report` 结束由 `endAttemptInState` 关闭为 `completed`。只有同一打开轮次记录了已接受裁决时，普通报告才关闭为 `completed`；没有已接受裁决的报告、崩溃、配额失败、取消与中断仍分别为 `died`/`cancelled`/`interrupted`，worker 的轮次结束语义不变（`tower.mission.complete` 仍关闭为 `completed`，未完成 mission 的 worker 报告仍为 `died`）。对于没有该标记的旧行或直接种子状态，回退为在该打开轮次时间窗内查找同一 mission、同一 roster 名称的 `reviewerRole:"reviewer"` 已接受审查记录；前一轮的裁决绝不会完成后来被唤醒的新轮次。运行轮次账本之外的持久 `reviewer-died` 保留与调度对账语义不变。
- **全局暂停调度器时手工唤醒的归属、注意与轮次收尾（#423，M383）**：全局调度器暂停（`mission.pauseScheduler`、`scheduler.workflow.status:"paused"`）只是调度门禁：它停止新的 DAG 准入、审查者与合并启动，绝不暂停、fence、中断或重新归类已被接受的手工唤醒。调查确认，一旦 `agent.send({wake:true})` 登记了持久的 manual-owned 计划尝试且投递后的 `reconcileWokenTurn` 事务已把 worker 节点置为 `active`/有属主，Host 目录证明该尝试存活期间反复的 attention tick 会保留手工属主、active 节点状态与打开的唤醒轮次——没有 `in-progress-unowned`/`active-unowned` 注意、没有自动暂停、没有第二个 worker、没有中断也没有调度器动作，重复的存活 tick 是空操作；目录无法证明存活或权威空闲时沿用 #451 的失败关闭规则，持久手工属主保持 `owner-preserved unknown` 与 `manual-owner-preserved-liveness-unknown` 注意且绝不复用。实际交付的代码修复在收尾一侧：手工唤醒的 worker 不创建运行态 `state.attempts` 行，运行态解析器看不到它的结束，唤醒轮次可能一直打开或停在未知存活注意。新增的 `resolveObservedIdleWakeAttemptsInState`（`app/plan-ownership.js`，经 `resolveObservedAttempts` 接入 roster 扫描）只在权威 roster 观察确认绑定行 `inactive`（目录空闲）且没有运行态尝试行时动作：活动的 manual-owned 计划尝试在同一扫描写入中结算为 `terminal`/`failed`（仅当 mission 已完成、已合并或已放弃时才为 `completed`），保留 `owner:"manual"` 并给出真实的 `manual-attempt-held` 操作者选择注意，同时把打开的唤醒轮次关闭为 `died` 并写入非空 `closedAt`；弱、缺失或陈旧观察绝不关闭轮次或结算尝试。对已记录被接受裁决的手工唤醒审查者，裁决结算已把尝试冻结为 `terminal`/`completed` 并归还属主，权威空闲观察只把仍打开的关联唤醒轮次关闭为 `completed`，冻结的终态尝试保持不变，重复空闲扫描是空操作。campaign 已归档时，扫描先只读水化并校验归档权威再分类：仅有可解的终态手工审查者尝试时只关闭其关联轮次，热状态保持紧凑关闭指针、归档字节不变、不产生重复的 `plan-cycle-<N+1>`；只有需要结算的活动手工尝试才会恢复并重开归档周期。`tower.mission.complete` 仍关闭轮次 `completed` 并原子归还属主；显式中断仍关闭为 `interrupted` 并 fence 绑定尝试；对计划节点的 `mission.update({status:"active"})` 仍以 `plan-lifecycle-owned` 拒绝且不追加任何记录。非计划旧式唤醒轮次语义不变。

**契约表面未变（仅新增可选/派生字段）。** 本次候选不新增或删除配置键、section、`tower_script` 方法、注册工具、可见组件、进程内事件、持久自动事件或稳定工具错误码：配置仍为 **83** 个键 / **24** 个 section，`tower_script` facade 仍为 **71** 个严格 camelCase 方法 / **15** 个命名空间（tower 71、worker 28、reviewer 26、survey 25、survey-sandbox 25），注册工具仍为 **3** 个（默认挂载 **2** 个），可见组件仍为 **12** 个，进程内事件仍为 **28** 个，持久自动事件仍为 **16** 个具名类型、来自 **9** 个来源，稳定工具错误码仍为 **60** 个，blocker/failure 注册表仍为 **49** 个 code（33 gate、15 merge、3 rebase）。状态 schema 仍为 **v5**；#461 只在既有 turn 记录上新增可选的 `acceptedReviewId`/`acceptedReviewAt`，#459 的 `commitLock` 字节/mtime 字段是 doctor 的只读派生报告，二者都不提升 schema 版本、不要求数据迁移。包版本 **3.0.0-rc.7**（Node.js `>=24.9`；DSH 硬性下限 `0.3.0-rc.2+` 且必须提供 `ctx.ptcRuntime`，已安装并实测的验证宿主为 `0.4.0-rc.1`）。实测总数与证据见 [COMPATIBILITY.md](COMPATIBILITY.md) 最新行与[测试说明的发布证据](tests/README.md#release-evidence)。

## 3.0.0-rc.6（2026-12-31）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选在 `3.0.0-rc.5` 之后合入 #443（hot-edit 时间域、持久执行归属与恢复，子票 #444–#455，对应 M363–M374）以及仅测试的 CI 稳定性加固提交，不重新罗列 3.0 功能。发布渠道仅为 npm `next`（`--tag next`，**绝不**使用 `latest`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。按 ADR 0024，任何新的 RC 都会重置 72 小时 soak：计时从 `rc.6` 发布起重新计算，经过至少 72 小时、门禁全绿并验证真实挂载与升级迁移路径后才可发布 3.0.0 稳定版。**此前 rc.1 的全部 3.0 破坏性变更与迁移说明仍然适用**（见下方 3.0.0-rc.1 段与升级指南）；rc.6 没有数据迁移，状态 schema 仍为 **v5**，不新增运行时配置键。本准备提交不声称 rc.6 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。

> **升级警告——自动清理仍默认开启，且不设宽限期。** rc.6 继续包含 rc.4 引入的自动清理（#405–#413），五个 `worktrees.autoCleanup` 键及其默认值不变。从 rc.4 或 rc.5 升级的已 attach 部署沿用既有设置；从 rc.3 或更早版本升级、或尚未 attach 过包含该功能构建的用户，下方 rc.4 段与[自动清理指南](docs/guide/automatic-cleanup.md)的首次 attach 前警告完整适用：升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即回收**升级前已存在**的合格记录，没有迁移标记、宽限期或既有标记要求。若要保留旧 checkout，必须在**启动并首次 attach 包含该功能的构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`；已被清理删除的干净检出无法由 Tower 恢复。

### 新增

- **权威计划修订、完整快照与可重放历史（#444，M363）**：`tower.mission.hotEdit({ expectedRevision, operations })` 继续以 compare-and-set 保护；每个被接受的编辑单调推进 `plan.revision` 一次，并在 `plan.revisionLog[]` 追加一条不可变的完整修订记录（完整归一化操作、actor/role/时间/有界原因、结果摘要与可重放快照）；拒绝、陈旧 CAS 与无效编辑不占用修订号也不留日志。`mission.planDag` 可按 `revision` 读取保留的修订元数据、规范快照与重放结果，缺失或 legacy 修订报告 `available:false`，不为读取编造历史。编辑只作用于尚未开始且经声明依赖边可达的节点，旧修订的待领取自动意图被永久作废；失败的入参/授权检查在写入前脱敏，既有修订、尝试快照与历史记录永不被改写或滚动裁剪。
- **调度器尝试在启动前冻结输入，证据绑定到实际执行的尝试（#445，M364）**：调度器 claim 在状态锁内先持久写入一个 scheduler-owned 尝试（不复用的 `attemptId`、owner/source、冻结的 `planRevision`、节点输入摘要 `inputDigest` 与完整输入快照及 acquire/dispatch 审计），提交之后才调用 Host；陈旧或被取代、门禁不再满足的 pending intent 不产生尝试、不启动也不重复派发。每次重执行都是新尝试 ID 与新快照；节点 review/evidence 与 landed-merge 证据绑定到 `(planRevision, inputDigest, attemptId, reviewedCommit)`（即实际接受的那次尝试与提交），旧 verdict 保留为真实历史但新修订或新尝试必须重新取得自身适用的证据，不能继承旧尝试的通过；worker-less reviewer 仍走其既有 legacy 路径。
- **手工执行统一登记与归属约束（#446，M365）**：plan-bearing 节点上的 `agent.spawn`、暖恢复与 `agent.send({ wake: true })` 等凡创建或重新唤醒执行的手工入口，都先登记独立、非复用的 manual-owned 尝试与冻结的当前修订快照并记录带 actor/role/时间/call ref/有界原因的 acquire 审计，然后才允许 Host 启动；向正在运行的属主发送普通消息或 steer 不改变归属。未开始的调度 pending intent 在登记时被原子取代作废，节点只在自身层级离开调度器自动路径，其他节点照常运行。对 plan 节点直接 `mission.update`/`mission.updateMany` 生命周期或 plan-bearing scope 补丁会被拒绝并给出改用 `mission.hotEdit`、调度器门禁或归属感知操作的指引；手工/接管尝试与调度器共用 `spawn.maxLiveWorkers` 容量预算，在线转移不释放槽位；review/evidence/acceptance/merge 门禁不因归属放宽，非 plan 的旧手工与 legacy 语义保留。
- **在线归属转移与显式 takeover（#447，M366）**：`agent.takeover` 在 plan 节点成为显式归属操作：对运行中的 scheduler-owned 尝试做原地转移（同一 attemptId、worker 继续运行，不 stop、不 fence、不重启），追加 actor/role/时间/call ref/有界 reason 与 previous→new owner 审计，调度器只停止推进该节点，其他节点不受影响，完成仍走自动归还；对未开始的 planned 节点原子作废该节点全部未领取 pending intent，新建当前修订快照的 manual-owned 尝试并记录 acquire；对已 fenced 尝试仅在新确认停止证据齐备后允许新尝试 ID、新快照与新运行身份。`merged`/`abandoned` 等终态与不满足门禁/角色的目标拒绝且零写入；worker/reviewer 不得转移或自领；非 plan 旧 mission 的陈旧 roster 替换语义不变。响应与摘要新增可加的归属/尝试/审计回执字段。
- **先落栅栏再取消，首个终态写入胜出，完成自动归还（#448，M367）**：对绑定计划尝试的 `agent.interrupt` 现在在状态锁内先持久化 `fenced` 与 fence/动作记录（actor/role/时间/call ref/有界原因/previous→new 与取消请求意图），提交后才请求 Host 取消；Host 错误、超时、回调返回或重启既不恢复写权也不构成停止证明。fenced 尝试永久保持 fenced，迟到的 completion/failure/review verdict/evidence/merge 只能在该尝试上追加隔离（quarantine）记录，绝不改写节点状态、证据接受、合并、归属或调度推进。只有当前拥有且未 fenced 的尝试可提交终态：首个状态锁写入胜出并记录不可变 terminal receipt；相同结果的重试幂等返回原 receipt 且零新写入/活动/证据，冲突结果拒绝且仅隔离。manual-owned 尝试的完成被接受时在同一事务自动释放归属回调度器（节点/活动暂停时持久保留但不自动推进），失败则保持 held 等待显式操作者选择。
- **新鲜确认停止才允许替换（#449，M368）**：新增仅 tower 可调用的 `agent.confirmStop({ attemptId })`：只有新鲜、权威的 Host 子代理目录观察绑定到该尝试的 agent/roster/parent-session 身份与观察时间，并明确报告子进程 inactive 时，才向该 fenced 尝试追加不可变 `confirmedStop` 证据；超时、回调返回/错误、roster/catalog 缺失、目录不可读、重启或仅凭 fence 本身一律拒绝且不写证据。确认不会解封或终结旧尝试，重复确认幂等无操作；确认前节点保持 `terminating/draining` 与 attention，替换或新 `agent.spawn` 被拒；确认后新尝试取得新 attemptId、当前修订的新冻结快照与新运行身份，旧记录跨编辑、替换与重开保持字节不变，迟到旧输出不能改变替换后的 Git、状态、证据或门禁。未经证明的缺席不当作停止；被 fenced 的计划身份不再被自动事件唤醒。
- **失败的手工归属使用显式释放选择（#450，M369）**：新增仅 tower 可调用的 `agent.returnForRetry({ attemptId, reason })`、`agent.releaseWithoutRetry({ attemptId, reason })` 与 `agent.releaseOwnership({ attemptId, reason })`（均可选 `callRef`）。已开始执行后进入 failed/interrupted/cancelled 的 held manual 尝试，或带 confirmedStop 的 fenced manual 尝试，绝不静默重排：`returnForRetry` 追加经审计的归还重试选择并释放手工归属，使节点由正常调度器依赖/门禁/暂停/容量/重试策略决定未来准入，调用本身不启动、不 spawn、不接管、不清除暂停或门禁，也不复用旧 attemptId 或其证据；`releaseWithoutRetry` 追加经审计的禁止重试释放并把 active/planned 节点停为 paused 供后续规划（已有 paused/blocked 保留），持久调度屏障跨 tick、resume 与 reopen 阻止自动重试；`releaseOwnership` 只释放归属声明标签，不改 mission 生命周期、任务、计划、门禁、证据或 worktree，同样写入持久不自动重试屏障。三者均要求非空有界 `reason`，在一个状态锁事务中首胜记录回执，同选择重复幂等、冲突选择稳定拒绝；active/live、未确认 fenced、scheduler-owned/stale/unknown、terminal/completed、缺 reason 与非 tower 调用拒绝且零变更，普通 release 从不隐含重试。
- **重启恢复与未知存活（#451，M370）**：恢复只从持久尝试权威与新鲜观察派生，不由 roster、活动或派生投影猜测；Host 不可读、缺席、超时、部分观察或重启后的事实记录为显式 `unknown`/观察记录，覆盖层保留持久 owner、冻结快照与容量并提升 attention，绝不伪造停止、完成、死亡或自动重试。scheduler-owned 尝试未确认存活或已消失时保持 active scheduler-owned 并 blocked/attention，不重试也不重复 spawn；手工拥有且未知时保留 owner，仅由显式操作者动作解决。新增仅 tower 可调用的 `agent.cancelUnlaunchedAttempt({ attemptId, reason })`，只用于已证明从未请求 Host 启动的当前 scheduler-owned 尝试（无持久激活请求意图，且无关联运行身份或关联行仍在真实 `beginAttempt` 窗口内为 started/endedAt:null、无 child/cause 且无 roster 预留；激活请求意图在每次 `startActivation` 前持久写入并在 roster 回滚后保留）；它在一个状态锁事务中记录首胜终态 `cancelled` 回执、审计的 cancel-unlaunched 动作、清除陈旧 claimed pending 标记，并原子结算仍 open 的关联运行行为 ended/cancelled（不调用 Host、不伪造死亡事件或运行身份），随后由正常调度策略决定是否以新 ID 重试。已记录激活意图或可能已启动的尝试失败关闭为 blocked/attention。`mission.planDag`/`mission.schedulerStatus` 新增 `stopGates`、`recovery` 观察/派生与所需操作者下一步提示，重开保持同一权威。
- **旧版来源明确标注，显式解决而非编造事实（#452，M371）**：升级前（例如 rc.4/rc.5）没有新权威账本的计划记录继续原样可读，仅在读取时投影为 `legacy / unknown-provenance`，不自动冻结、不改写字节，不为读取或解决合成 attempt、owner、revision、snapshot、confirmedStop、时间戳或证据。未解决的 legacy active-unowned 节点拒绝内容编辑与隐式 spawn/自动接管；新增仅 tower 可调用的 `agent.resolveLegacy({ missionId, outcome, reason })` 只接受显式操作者证明：`stopped` 应用既有 `active → paused`（`pauseCause:"user"`）生命周期，`abandoned` 应用既有 abandon 生命周期（运行任务回 open、附 reason 注记、进入终态，且不绕过 abandon 守卫或 review/merge 门禁）。它在一个状态锁事务中向可加的 `plan.legacyResolutions[]` 账本追加首胜、持久、经审计的 attestation（actor/role/时间/必填有界 reason/call ref/前后状态）与 actor-neutral 活动行；同结果重复幂等返回原回执，冲突结果稳定拒绝，本身不授予重试或启动新工作。非 plan 旧记录语义不变。
- **完整周期保留与归档连续性（#453，M372）**：每个计划周期的全部修订、尝试、证据、归属/fence/confirmedStop/隔离/终态回执完整保留，取消此前对隔离与终态回执的有界滚动裁剪；显示分页或活动轮转从不删除权威。campaign 关闭时把完整热权威原样复制到不可变的 `archive/plan-cycles/plan-cycle-N.json` 并校验摘要，热计划压缩为仅归档指针；关闭周期的读取会还原/水化完整历史，合法的热编辑或继续执行先重载归档、按顺序开启下一周期并继续单调的修订与尝试序列，保留全部旧记录且归档字节不变；陈旧重放 CAS 拒绝，已关闭周期上的调度 tick 为空操作。schema 仍为 **v5**，新账本与 `plan.cycle` 均为可选增量，畸形、倒序或重复记录失败关闭。
- **按角色分离的审计可见性与 doctor 差异报告（#454，M373）**：`mission.planDag` 保持有界读取；tower/操作者可用 `auditOffset`/`auditLimit` 选择性获取完整、分页的 `ownershipAudit`（每节点/尝试的冻结修订与摘要、owner 历史、有序 acquire/transfer/fence/confirmedStop/release/return/terminal 动作及 actor/role/时间/ref/有界 reason、fence/confirmedStop 来源与新鲜度、隔离记录、首终态 receipt、尚未解决项所需操作者动作），并可按 `attemptId` 或 `revision` 重放任意保留记录；worker/reviewer 只能看到自己的尝试身份、冻结输入快照/摘要与必要状态，永远得不到操作者审计、他人 reason/ref 或已撤回修订快照，`mission.schedulerStatus`/恢复投影同样按角色脱敏。账本与投影只保存受限身份、摘要、状态、时间、sanitize 后的有界原因等元数据；凭据、Bearer、原始 prompt、原始 tool 输出、转录、推理与报告哨兵不进入计划账本、角色视图、活动或 doctor（既有受访问控制的原始 mission completion 存储保持不变）。`tower.repo.doctor({})` 新增只读 `plan-ownership` 差异行，报告权威与派生视图的不一致及所需操作者动作，绝不自动修复或从派生数据写回权威。
- **对抗性闭包与可验证的持久性属性（#455，M374）**：新增 `tests/ownership-adversarial.test.mjs`（13 个跨公共 `tower_script`/调度器边界的真实临时 Git 仓库/可注入 Host·catalog·clock/崩溃重开场景）、`tests/property/ownership-durability.prop.mjs`（7 个时间域持久性属性，经共享 `runProperty` harness 参与有界 PR 与 long 层）以及 `docs/architecture/hot-edit-ownership-closure.md`（ADR 0031–0033 与 #444–#455 决策到执行点/测试的映射、9 项临时红证变异的实际记录与最终门禁记录；未提交任何变异，生产代码已恢复）。属性层现为 **16** 个文件 / **150** 个用例（119 个 harness 属性 + 13 个既有直接 `fc.assert` + 18 个确定性静态/冻结断言）；`tests/README.md` 的测试/属性清单与 `scripts/pack-manifest.txt` 已随合并工作更新，本准备不重新罗列测试运行数。

### 修复

- **仅测试的 CI 稳定性加固（不改变生产代码）**：`tests/helpers/ownership-transfer-harness.mjs` 与 `tests/helpers/manual-ownership-harness.mjs` 在 `repo.init` 可能武装兜底定时器之前先分离插件创建的调度器运行时；共享 `tower_script` facade helper 只序列化一次结果，不再同时打印并返回同一大回执（Windows 路径反斜杠转义会放大文本）；失败的手工 spawn/归属选择断言在作出“无写入”观察前等待已分离运行时的自动事件唤醒标记，移除了 Windows 专属时序竞态。仅调整测试 helper/断言，没有生产行为变更。
- **手工 provisioning 与 Tower 自身自动后台写入的完整串行化（#470，M377）**：Windows CI/release 红例的真实写入者是默认开启的 roster watchdog 心跳轮：它在手工 `tower_spawn` 执行两阶段 Git provisioning 期间记录存活 worker 的观察与进度并推进状态 revision；有 live owner 时，默认开启的调度器 `setTimeout(0)` 自动 tick 也会在同一窗口写入（并已在确定性回归中复现 `[tower:stale-base] ... (1 -> 3)` 回滚）。第二轮修复把 `app/foreground-gate.js` 建成每仓库单一串行模型：变更型前台调用（**包括经唯一模型入口 `tower_script` 的 `tower.agent.spawn`/`agent.takeover` 等全部变更型 facade 方法**，由 `host/facade-runtime.js` 改用共享包装 `host/foreground-work.js`；传统工具包装、`host/job-runtime.js` 的持久前台 job 以及 `app/tower.js` 的直接 merge/teardown 同样进入）在读取 revision 前同步进入共享前台区段并等待已在执行的 Tower 自身后台区段结算，直到调用结束才离开。Tower 拥有的自动后台写入——调度器 drain（含自动 spawn、reviewer spawn 与 autoMerge）、roster watchdog 进度轮和 `host/cleanup-runtime.js` 的自动清理轮——全部经 `runInBackground` 每仓库一次只运行一个：已有后台区段时排队，前台区段活跃时跳过并延迟。调度器在最后一个前台区段结束后重新武装（延迟而不丢失），watchdog 在下一次心跳重试，cleanup 记录延后并在前台空闲后按 250 ms 窗口重排。调度器 drain 把自己的不透明所有权令牌交给内部 `tower.merge`：已在自身后台区段内的工作不会等待自身（修复 `scheduler.autoMerge:true` 下的永久自死锁），同时仍被该活跃后台区段保护，与独立前台调用及其他自动写入互斥。外部写入者不受影响，仍以既有失败关闭的 `stale-base` 拒绝；手工/调度归属、fencing、终态回执与历史不变量不变；正常生产核心注册的调度器、watchdog 与 cleanup 仍全部默认开启，未新增运行时配置键或模型可见接口。同轮审计还封闭了 autoGitInit 的首个状态事务：授权阶段尚无 Tower 的 `tower_init` 在打开新仓库 Tower 后，现在于 `tools/init.js` 持有共享前台区段直到 bootstrap 提交、pending-wake 刷新及其摘要 revision 读取结束，因此默认开启的调度器 drain 等自动写入不能抢走其 pending 自动事件或抢先推进首个 revision（已知 F205 的 `result.revision` 0/1 竞态随之稳定；真实全量诊断中该用例曾因此红灯，修复后单独重复运行与受影响的 focused 套件均通过）。普通 Host 测试聚合新增显式 `scheduler: false`、`watchdog: false` 退出接缝（与既有 `cleanup: false` 并列），`tests/protocol.e2e.test.mjs` 与 `tests/tool-schemas.test.mjs` 的手工驱动路径显式使用它们。证据：`tests/spawn-scheduler-race.test.mjs` 的 3 个用例（真实自动挂载调度器与 fake timers/真实 Git barrier、真实 watchdog 心跳、显式接缝与默认开启）在原始 base 上失败、修复后通过；新增 `tests/foreground-facade-automerge.test.mjs` 的 5 个用例经真实生产 `registerCoreTowerTools()` 与真实 `tower_script` VM/facade（不经仅测试的 legacy-registry `define()` 桥）驱动：默认开启调度器 tick 下的 facade `tower.agent.spawn`、真实心跳下默认开启 watchdog 与 facade provisioning、真实自动 drain 的 `scheduler.autoMerge:true` 真 Git 合并（有界超时且检查门禁未卡死）、并发后台区段串行化及前台优先、自动 cleanup 轮排在活跃后台区段之后。该 5 个用例在上一轮修复 tip（`06ec2da3` + `37688d5c`）上 5/5 失败/超时（facade spawn 返回 `stale-base`、watchdog 在 parked facade provisioning 期间把 revision 从 6 推进到 8、autoMerge drain 5 秒有界超时自死锁、并发与 cleanup 断言红），修复后 5/5 通过；受影响的 focused 套件、property、静态/类型门禁、真实挂载冒烟与最终干净 tip 有界全量分片证据见 [COMPATIBILITY.md](COMPATIBILITY.md) 最新行与[测试说明的发布证据](tests/README.md#release-evidence)。

**契约表面变更。** 本候选向 `tower_script` 新增六个严格 camelCase、仅 tower 可调用的 facade 方法：`agent.confirmStop`、`agent.returnForRetry`、`agent.releaseWithoutRetry`、`agent.releaseOwnership`、`agent.cancelUnlaunchedAttempt`、`agent.resolveLegacy`；既有的 `mission.hotEdit`、`mission.planDag`、`mission.schedulerStatus`、`mission.update`/`mission.updateMany`、`mission.complete`、`agent.spawn`、`agent.takeover`、`agent.interrupt`、`agent.send` 与 `review.submit` 扩展了归属/快照/审计/回执语义和可加字段。facade 现为 **71** 个方法 / **15** 个命名空间（tower 71、worker 28、reviewer 26、survey 25、survey-sandbox 25）；配置仍为 **83** 个键 / **24** 个 section，注册工具仍为 **3** 个（默认挂载 **2** 个），可见组件仍为 **12** 个，进程内事件仍为 **28** 个，持久自动事件仍为 **16** 个具名类型、来自 **9** 个来源，稳定工具错误码仍为 **60** 个，blocker/failure 注册表为 **49** 个 code（33 gate、15 merge、3 rebase）。不新增模型可见工具、运行时配置键、审批门或 UI 布局。状态 schema 仍为 **v5**，新增的 `plan.revisionLog[]`、`plan.attemptLog[]`、`plan.evidenceLog[]`、`plan.legacyResolutions[]`、`plan.cycle` 等权威账本均为可选增量；包版本 **3.0.0-rc.6**（Node.js `>=24.9`；DSH 硬性下限 `0.3.0-rc.2+` 且必须提供 `ctx.ptcRuntime`，已安装并实测的验证宿主为 `0.4.0-rc.1`）。实测总数与证据见 [COMPATIBILITY.md](COMPATIBILITY.md) 最新行与[测试说明的发布证据](tests/README.md#release-evidence)。

## 3.0.0-rc.5（2026-12-29）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选在 `3.0.0-rc.4` 之后只包含稳定性与宿主兼容波次（#416–#422、#442，对应 M356–M361），不重新罗列 3.0 功能。发布渠道仅为 npm `next`（`--tag next`，**绝不**使用 `latest`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。按 ADR 0024，任何新的 RC 都会重置 72 小时 soak：计时从 `rc.5` 发布起重新计算，经过至少 72 小时、门禁全绿并验证真实挂载与升级迁移路径后才可发布 3.0.0 稳定版。**此前 rc.1 的全部 3.0 破坏性变更与迁移说明仍然适用**（见下方 3.0.0-rc.1 段与升级指南）；rc.5 没有数据迁移，状态 schema 仍为 **v5**，不新增运行时配置键。本准备提交不声称 rc.5 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。

> **升级警告——自动清理仍默认开启，且不设宽限期。** rc.5 继续包含 rc.4 引入的自动清理（#405–#413），五个 `worktrees.autoCleanup` 键及其默认值不变。从 rc.4 升级的已 attach 部署沿用既有设置；从 rc.3 或更早版本升级、或尚未 attach 过包含该功能构建的用户，下方 rc.4 段与[自动清理指南](docs/guide/automatic-cleanup.md)的首次 attach 前警告完整适用：升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即回收**升级前已存在**的合格记录，没有迁移标记、宽限期或既有标记要求。若要保留旧 checkout，必须在**启动并首次 attach 包含该功能的构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`；已被清理删除的干净检出无法由 Tower 恢复。

### 变更

- **按 runner 类别比对的性能门禁、完整捕获校验与确定性复判（#417，M357）**：`scripts/perf-baseline.json` 升级为 `dsh-tower.bench-tools.baseline` v2，每次捕获在 `provenance.runner` 中记录一个连贯的测量环境（provider、runner 标签、规范化镜像家族/版本、OS/架构、Node 主版本，以及记录得到的 CPU/负载上下文），并为每行标注相同 `runnerClass`；其他类别只作为 `additionalCaptures` 单独保存，各自携带完整 `measurement`（含实测 reference 校准与逐行 `referenceMs`），绝不与主捕获拼接或互比。门禁只与同类别捕获比较：报告缺少 runner 类别或跨类别时显式报错，不进行外部主机计时比较；`parseBaseline` 拒绝缺失 provenance、混主机行/重复行和版本/schema 不符；每个捕获（主捕获与额外捕获）的 `measurement` 都单独校验；输入报告与所匹配捕获的行集、重复次数、预热、慢盘延迟、fixture 集合由 `evaluatePerfGate` 校验必须一致。正容差下，当逐行计时参照样本 `referenceMs` 达到同类基线参照的 1.25 倍时，门禁按该比值显式放缩基线 p99/p50（上限 8 倍），并在输出中报告 `[runner-load]`/`loadAdjustments` 及违规文本中的系数，绝不静默缩放；容差 0 仍为严格模式，不含噪声底、median 约束或负载放缩。新增确定性复判模式 `node scripts/perf-gate.mjs --reports <run1>,<run2>,...`（`--reports` 可重复或逗号分隔）：用同一生产门禁、同类基线、阈值与豁免文件评估两个或更多独立实测报告文件，发布 `stable-pass`、`stable-fail` 或 `flipped` 及逐次运行判定/错误/违规，遇稳定失败或判定翻转以非零退出；它不运行基准、不新增重复运行的 CI 步骤。证据：新增 `tests/perf-runner-class.test.mjs`，扩展 `tests/perf-gate.test.mjs`、`tests/bench-tools.test.mjs`、`tests/perf-config.test.mjs` 与 `tests/perf-latency.test.mjs`。
- **DSH `0.4.0-rc.1` 适配与计划自动审查的原始文本 JSON 裁决（#442，M361）**：`scripts/support.json`、`scripts/mount-smoke/host.json`、夜间 live CI 矩阵（`live (0.4.0-rc.1)`，仅矩阵钉住，不声称已运行）以及最新 `COMPATIBILITY.md` 行一致指向已安装并实测的宿主 `0.4.0-rc.1`；3.0.0 硬性宿主下限仍为 **`0.3.0-rc.2`+ 且提供 `ctx.ptcRuntime`**，Node 下限仍为 **`>=24.9`**。DSH `0.4.0-rc.1` 移除了子代理 `outputSchema` 请求与 `structured` 结果字段；计划自动审查（仍由 `plan.autoReview.enabled: false` 默认关闭）现在向只读审查者提示要求在其最终助手文本中给出**一个原始 JSON 对象**作为裁决，不再发送 `outputSchema`/`verdictSchema`，也不读取任何旧 `structured` 字段——即使它存在且会给出 pass。`app/plan-review.js` 与 `host/scheduler-runtime.js` 先按 `stopReason` 分类再读取文本：只有 `completed` 可以携带裁决；`refusal` 记为 `reviewer-refused`，`error` 记为 `reviewer-error`，`max-tokens` 记为 `reviewer-truncated`，`aborted`、缺失或任何未知原因记为 `reviewer-incomplete`；仅拼接最终输出中 `type:"text"` 的字符串块，畸形块、非字符串文本、缺失输出或无文本记为 `reviewer-invalid-verdict`。这些非 pass、非 `needs-human` 结果与文本外契约字面值（例如 `revise`/`reject`）全部失败关闭为持久 `needs-human` 并附阻塞 finding，mission 不 spawn，绝不自动放行；人类 pass/revise/reject 仍走经审计的 `userQuestions` 渠道。在已安装的 `0.4.0-rc.1` 包上重新实测了受保护的 Host 读取（PTC 运行时契约、`llmRetry`/session projection 读取、子代理模型路由、Agent/预设注册表与 `compositionInventory`、Typert Gateway 0.4 SRC 规则）；`tower-ui-service` 的 fake Gateway 对齐 0.4 规则。该适配不新增工具、`tower_script` 方法、配置键、状态字段、事件或错误码；证据：扩展 `tests/plan-review.test.mjs`、`tests/plan-r424-runtime.test.mjs`、`tests/tower-ui-service.test.mjs`、`tests/support-manifest.test.mjs` 与 `tests/workflow-contract.test.mjs`。

### 修复

- **非 TTY 终端的 profile 升级自动恢复且只报告实际使用的参数（#416，M356）**：`scripts/upgrade-profile.mjs` 在既有的一次有界恢复重试上新增两类已知安装状态的恢复：旧锁文件/过期锁文件（`ERR_PNPM_OUTDATED_LOCKFILE`，例如锁文件仍钉住上一个 `dsh-tower` 预发布版）与非 TTY 的依赖目录清理拒绝（`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`）会显式以 `--no-frozen-lockfile` 重试一次，并在 pnpm 子进程环境中设置 `CI=true`、移除继承的 `npm_config_frozen_lockfile`，使普通非 TTY Windows 终端无需手工导出环境变量即可重建 `node_modules` 并刷新锁文件；既有的 #308 损坏锁文件恢复仍只在继承环境中以 `--fix-lockfile` 单独重试。绝不启动第三次尝试；release-age/解析策略拒绝绝不视为可恢复、绝不重试，并保留原有策略拒绝路径。成功输出、失败头与策略报告只列出实际运行过的 pnpm 参数与实际设置的 `CI=true`；自动恢复耗尽时不再把同一脚本调用当作唯一后续步骤，而是如实点名需要修复的条件并给出 PowerShell 与 bash 手工 `pnpm install --prefer-offline` 命令，参数与环境与重试实际使用的一致（#308 损坏锁文件不额外带 `--no-frozen-lockfile`）。任何失败（包括恢复重试后的策略拒绝）仍按字节回滚 `package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml`（或移除重试创建的锁文件），不留下任何 exclude 写入。证据：扩展 `tests/upgrade-profile.test.mjs` 与 `docs/operations/runbook.md`。
- **前台工具工作与自动清理协调，延后而不丢失待处理扫描（#418，M358）**：`host/cleanup-runtime.js` 新增每仓库前台区段计数：每个真正变更型的 facade 调用通过 `withForegroundCleanup`、后台 job 执行由 `host/job-runtime.js` 直接调用 `beginForeground`/`endForeground`，共同持有该仓库的前台区段直到处理器、唤醒刷新与看板/武装工作结算，纯读取、dryRun 与不触发清理的跳过恢复路径不进入。进入前台区段时先等待该仓库已在运行的清理轮及其有界排队重跑完全结算，再读取状态 revision；前台区段活跃期间，到点的定时器与状态提交通知不再启动新轮或提交竞争 revision，而是合并进每仓库唯一 `deferred` 标志（包括已在武装窗口或排队重跑中的工作）。最后一个前台区段结束时若存在被延后的工作，重新按固定 250 ms 去抖窗口排一轮，因此真实并发变化仍会被处理，待处理扫描不丢失；已 dispose 的运行时不重新武装。证据：新增 `tests/cleanup-race.test.mjs`，并扩展 `tests/cleanup.test.mjs` 与运行时相关覆盖。
- **已落地的合并即使状态 revision 在操作中途推进也如实对账记录（#419，M358）**：`app/merge.js` 与 `domain/integration/merge.js` 不再把“Git 已成功落地但状态 revision 已被其他写入者推进”一律当作陈旧失败。最终状态锁阶段用 `landedMergeRecordingResult`/对账决策按新鲜持久 state 判定：若合并意图仍活跃且新鲜 mission 尚未 merged，则把经记录的 base/branch 父提交验证的已落地提交记录到当前 state（`reconciled: true`）；若新鲜 state 已记录完全相同的合并提交，则返回成功且 `alreadyMerged`/`reconciled`，不重复写入；若记录意图已不在或新鲜 state 已记录另一合并提交，则绝不覆盖，返回可重试的恢复结果，携带 `mergeLanded: true`、已落地提交与精确的 `reconcile` 调用，提示调用对账而不要再次合并。未产生已落地提交的冲突/失败在丢失 CAS 时仍失败关闭，不伪造成功。这使“提交已落地但尚未记账”的可重试恢复与操作前拒绝/普通失败保持区分。证据：新增 `tests/merge-reconcile-landed.test.mjs`，扩展 `tests/merge-dirty.test.mjs`、`tests/merge-two-phase.test.mjs`。
- **inspect 视图的生产可达性契约与不静默遗漏的基准覆盖（#420，M360）**：`tower_inspect` 仍是仅由 Host 内部收集的只读投影，不是 3.0 模型可见工具；现在 `INSPECT_VIEWS` 中声明的每个视图必须通过生产 facade/注册表至少一个已注册只读 `tower_script` 方法可达，或在 `domain/vocabulary.js` 的显式 `INTERNAL_ONLY_INSPECT_VIEWS` 中逐项声明并校验为内部专用，二者皆非即失败关闭。`tools/inspect.js` 的 `execute` 只通过真实的 `INSPECT_VIEW_RUNNERS` 路由表分派，未知视图以 `invalid-argument` 拒绝，不再静默落回另一个 runner；生产表面由 `FACADE_ACL`、`toLegacyArgs` 与该 runner 表共同推导（`domain/facade/input.js` 的 `inspectViewSurface`）。DSH Go 原生只读卡目录改为由视图词汇表派生；开发者基准覆盖必须经由真实 facade 路由命中每个已声明视图，不能悄悄遗漏某个视图。EN/ZH 工具参考新增声明视图到生产 `tower_script` 方法的映射表；不新增模型工具或 facade 方法。证据：新增 `tests/inspect-view-reachability.test.mjs`，扩展基准/组件相关测试与文档。
- **跨平台路径泄漏判定覆盖取消运行，doctor 与拒绝替代项只报告可调用的 3.0 工具/路径（#421、#422，M359）**：诊断泄漏 oracle 抽为共享的 `tests/helpers/path-leak.mjs`，按解析后的叶子字段检查场景原始错误（`rawErrors`）而非平台相关字符串形状，使 Windows/POSIX 路径与对象/数组叶子同样受检；清理计划证据的取消分支（cancelled cleanup-evidence）现在也执行 `assertNoDiagnosticLeaks`，每个场景（含被取消的场景）都使用其原始错误，取消即跳过泄漏检查的缺口被关闭。`host/doctor.js`、`host/doctor-identity.js`、`host/doctor-perf.js`、`host/doctor-acceptance.js`、`host/doctor-worktrees.js`、`tools/views/doctor.js`、`tools/send.js`、`app/spawn.js`、`app/teardown.js`、`host/tool-observers.js` 与 `domain/integration/liveness.js` 等可达诊断/操作者指引不再点名已退役的直接 `tower_*` 工具，而是只给已注册的 3.0 工具或可调用的 `tower_script` facade 调用（如在 `tower_script` 内运行 `tower.repo.doctor({})`、`tower.repo.status({})`、`tower.agent.roster({})`，以及 teardown 的先预览后清理路径：`tower.repo.teardown({ dryRun: true })` 预览，再 `tower.repo.teardown({})`；孤儿清理用 `tower.repo.teardown({ orphans: true, dryRun: true })` 预览后去掉 `dryRun`）。`mode.denyTools` 的十个旧名称（`tower_control`、`tower_adopt`、`tower_findings`、`tower_import_legacy`、`tower_legacy_map`、`tower_status`、`tower_roster`、`tower_diff`、`tower_preflight`、`tower_doctor`）现在按配置索引报告，并给出对应的 `tower_mode` 或经实时 ACL 与严格输入 schema 校验的精确 facade 调用（如 `tower.repo.status({})`、`tower.repo.doctor({})`、`tower.repo.adopt({})`、`tower.agent.roster({})`、`tower.finding.list({})`、`tower.mission.diff({ missionId: "M1" })`、`tower.mission.preflight({ missionId: "M1" })`、`tower.import.snapshot({ sourcePath: "/path/to/legacy-state.json" })`、`tower.import.map({ oldId: "M1", newMissionId: "M2" })`），绝不把已退役的配置值或旧工具名重新当作建议。新增零容忍的确定性 doctor-guidance 守卫覆盖所有可达的行生成指引范围，并校验映射只指向已注册工具或实时 ACL/严格 schema 接受的调用。证据：新增 `tests/path-leak.test.mjs`、`tests/doctor-guidance.test.mjs` 与 `tests/helpers/{path-leak,doctor-guidance}.mjs`，扩展 `tests/doctor-ownership.test.mjs`、`tests/doctor-perf.test.mjs`、`tests/model-routing-doctor.test.mjs`、`tests/cleanup-plan.test.mjs`、`tests/interrupt.test.mjs`、`tests/death-record.test.mjs`。

**契约表面未变。** 本次波次不新增或删除配置键、section、`tower_script` 方法、注册工具、可见组件、进程内事件、稳定工具错误码或 blocker 码：配置仍为 **83** 个键 / **24** 个 section，`tower_script` facade 仍为 **65** 个严格 camelCase 方法 / **15** 个命名空间（tower 65、worker 28、reviewer 26、survey 25、survey-sandbox 25），注册工具仍为 **3** 个（默认挂载 **2** 个），可见组件仍为 **12** 个，进程内事件仍为 **28** 个，稳定工具错误码仍为 **60** 个，blocker/failure 注册表仍为 **48** 个 code（32 gate、14 merge、3 rebase）；状态 schema 仍为 **v5**，包版本 **3.0.0-rc.5**（Node.js `>=24.9`；DSH 硬性下限 `0.3.0-rc.2+` 且必须提供 `ctx.ptcRuntime`，已安装并实测的验证宿主为 `0.4.0-rc.1`）。实测总数与证据见 [COMPATIBILITY.md](COMPATIBILITY.md) 最新行与[测试说明的发布证据](tests/README.md#release-evidence)。

## 3.0.0-rc.4（2026-12-26）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选在 `3.0.0-rc.3` 之后合入自动清理（#405–#413，父规格 #403）与打包检查的 npm 12 兼容修复（#414），不重新罗列 3.0 功能。发布渠道仅为 npm `next`（`--tag next`，**绝不**使用 `latest`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。按 ADR 0024，任何新的 RC 都会重置 72 小时 soak：计时从 `rc.4` 发布起重新计算，经过至少 72 小时、门禁全绿并验证真实挂载与升级迁移路径后才可发布 3.0.0 稳定版。**此前 rc.1 的全部 3.0 破坏性变更与迁移说明仍然适用**（见下方 3.0.0-rc.1 段与升级指南）；rc.4 没有数据迁移，状态 schema 仍为 **v5**。本准备提交不声称 rc.4 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。

> **升级警告——自动清理默认开启，且不设宽限期。** 升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发（一次持久的 Tower 状态提交，或首次成功、已授权、确实非读取且非 dryRun 的 Tower 操作——不是纯读取）就可能立即回收**升级前已存在**且满足同一套证据规则的已合并工作树及其他记录。没有迁移标记、没有宽限期，也不要求已有标记。若要保留旧 checkout，必须在**启动并首次 attach `3.0.0-rc.4` 之前**，在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`；已被清理删除的干净检出无法由 Tower 恢复。对 A/B 主工作树，dirty、HEAD 已移动、合并证据不可证明或未知的项都会保留；默认 `includeAbandoned: false` 只排除 abandoned A/B/D，已结束（`completed` 或 `abandoned`）survey 的 sandbox 仍在 `includeSandboxes: true` 作用域内可回收，dirty 或 detached 的 review checkout 仍可丢弃。可在 `tower_script` 内用只读的 `await tower.repo.cleanup({})` 查看生效设置、库存、决定与最近真实活动；它绝不清理、写入或武装清理。完整说明见[自动清理指南](docs/guide/automatic-cleanup.md)、[配置参考](docs/reference/config.md)与[安装、升级与迁移指南](docs/guide/install-upgrade-migration.md)。

### 新增

- **自动清理的五个配置键与只读清理报告（#406，M338；#407，M339；#413，M345）**：`worktrees` 下新增嵌套 `optional-config` 分组 `worktrees.autoCleanup`，包含五个互相独立的严格布尔键：`enabled`（默认 `true`，自动清理总开关）、`includeAbandoned`（默认 `false`，仅显式 opt-in abandoned A/B/D）、`includeSandboxes`（默认 `true`，仅控制 C）、`includeReviewCheckouts`（默认 `true`，仅控制 D）与 `includeLeftovers`（默认 `true`，仅控制 F）。它允许出现在 profile 配置与仓库配置（`<git-common-dir>/dsh-tower/config.json`），逐键按代码默认 < profile < 仓库分层：缺失/`{}`/部分对象只继承省略的键，显式 `false` 保留，仓库显式值可覆盖 profile；`autoCleanup` 非普通对象或任一键非布尔值（含 `null`、`"true"`、`0`、`1`、数组、对象）以 `config-invalid` 拒绝，未知嵌套键以 `config-unknown-key` 拒绝，不做类型转换，也没有环境变量、CLI 或按次调用覆盖。`enabled: false` 只停自动工作：自动运行时不加锁、不写 state/activity、不删除；显式手动 `tower.repo.teardown({})`、手动 review 清理、merge、状态提交与调度器保持原有行为。`tower_script` 向五种角色暴露只读的 `tower.repo.cleanup({})`（严格空输入 `{}` 或无参数，传入 `enabled`/`view` 等其他键以 `invalid-argument` 拒绝；无默认异步、无人类门禁、无需写能力），返回生效 `settings`、只由 state 得出的按 mission 状态分组的剩余 `inventory`（含 `unlinked` 桶，开关关闭时仍显示）、E 类未记录已注册 worktree 的只读 `advisory`、纯预览 `plan`（类别 `worktree`/`sandbox`/`review-checkout`/`leftover` 的逐项 `action`/稳定 `reason`/`advisories` 与聚合计数）以及有界（`tailLimit: 200`）的最近真实清理 `activity` 窗口（只有 `type:"cleanup"` 实际结果，带显式 `truncated` 与仅窗口内计数）。该调用绝不清理、删除、写 state/activity、加锁、修改 Git/文件、武装定时器或调用运行时。`tower_script` facade 现为 **65** 个严格 camelCase 方法 / **15** 个命名空间（tower 65、worker 28、reviewer 26、survey 25、survey-sandbox 25），配置为 **83** 个键 / **24** 个 section（在原有 78 键上新增上述五键），注册工具仍为 **3** 个（默认挂载 **2** 个），可见组件仍为 **12** 个，事件、错误码与 blocker 码不变。EN/ZH [自动清理指南](docs/guide/automatic-cleanup.md)、[中文指南](docs/zh/guide/automatic-cleanup.md)、配置/工具参考与安装升级迁移指南同步记录默认值、升级警告、边界与只读报告（#413，M345）。

### 变更

- **默认开启的去抖自动清理运行时（#405，M337；#408，M340；#409，M341；#410，M342；#411，M343；#412，M344）**：Host 为每个插件实例创建一个清理运行时，按仓库解析后的 Git common dir 独立计时并让同一仓库严格串行；它不是模型可调用工具，也绝不启动 mission 调度器。生产的 `openTower` attach 是被动的：只安装状态提交钩子而不武装定时器；纯读取（`tower.repo.cleanup({})`、`repo.status`、doctor、roster、gate 视图）、dryRun 预览与被拒绝或未授权调用绝不武装或执行清理。每个仓库的首个自动轮由首次**持久的 Tower 状态提交**（经钩子的任何已提交状态写入）或首次**成功、已授权、确实非读取且非 dryRun 的 Tower 操作**武装（每仓库/运行时至多一次），与调度器暂停/启用及是否有存活 mission owner 无关；后台 job 与获批 takeover 的 Tower 也到达同一钩子。需要已 attach 且运行中的 Host 进程，没有后台 daemon。首轮在固定 **250 ms** 去抖窗口后运行：窗口内后续通知合并进同一轮、不重置或延长窗口；同仓库同一时刻至多一轮，运行期间到达的提交只置位一个布尔排队重跑标志（不是增长的队列），结束后至多排空一轮有界重跑，成功状态写入经钩子可再排一次最终收敛轮，该轮发现已标记/已清空记录后不再写入。有效配置在轮开始时快照，运行中修改在下一正常轮生效。停止、HMR reload 或重启取消未来定时器并协作中止可中止的在途工作；重启后新运行时被动等待下一次正常触发并从持久 state 与新鲜 Git/文件系统事实重算，没有跨重启的内存待办日志。#405 把可丢弃 checkout 的物理移除提取为调用方持有 Git 锁的 `removeDisposableWorktree`/`removeDisposableReviewCheckout` 无锁能力（保留有界重试；绝不自行获取 Git/state 锁、不写 state/activity、不触发状态提交钩子），手动 sandbox/review 清理包装与自动运行时共用它。
  - **A/B 类——已合并 mission 的主工作树**：只有状态为 `merged`、仍记录存活 worktree 的记录进入 A 类；仅在记录归属与规范路径（严格位于生效 worktree 根内、是总共记录且无其他 state 声明/重复目标/活动预留、是记录分支上真实 Git 注册的该 worktree）、工作区经证明干净、合并 tip 证据可信（本地分支合并的 `mergedCommit` 恰有两个真实父提交且记录的 baseline 位于第一父提交谱系，或 Tower PR landing 的 `merged` 观察字段完整一致且非 stale，期望 tip 为 PR head；否则 `merge-evidence-missing`）且完整 40 位十六进制 worktree HEAD 等于期望 tip（可读但不同为 `head-moved`）时，才移除 checkout 并写 `worktreeRemovedAt`/`updatedAt`/`revision`；只尝试普通安全 `git branch -d`，绝不 `-D`。分支删除被拒或失败时顶层结果仍为 `removed`，在 state 记 `branchDeleteError`、事件带 `branch:{outcome:"retained",error}`，不把结果降级为 `failed`；之后成功删分支会清除陈旧 `branchDeleteError`。B 类只负责已记录且 `lstat` 证明目录缺失（ENOENT）的已合并主工作树：在归属/根内位置有效且 Git catalog 可读时无需逐记录注册匹配、干净或 HEAD 探测，写 `worktreeRemovedAt`（对账）`/updatedAt`/`revision` 并只尝试 `git branch -d`，不重建目录也不修改 Git 注册；存在但未注册的目录不属于 B。A 类任何未提交/未跟踪改动都绝不被强制移除；`dirty`、`head-moved`、`merge-evidence-missing`、`not-registered`、`path-outside-root`、`ownership-unclear` 或不可用观测都保留并给出稳定理由。
  - **C 类——已结束 survey 的可丢弃 sandbox（#409）**：仅处理状态为 `completed` 或 `abandoned` 且仍记录非空绝对 `sandbox`、尚无 `sandboxRemovedAt` 的 survey mission。需要记录归属/根内规范位置/无其他声明或活动预留有效，并依既有 liveness 规则证明无 live owner（无任何非终态 roster 行才是 `gone`；权威 `live`/`quiet` 或 `unknown` 为 `live-owner`，缺失/不可读/非权威/未知 catalog 为 `liveness-unavailable`，绝不当作 `gone`）；存在目录必须是规范目标处真实 Git 注册 checkout（不要求分支、合并状态、干净、HEAD 或合并 tip 证据），证明缺失的目录仅在 catalog 可读时对账。C 不读取 `includeAbandoned`，由 `includeSandboxes` 单独控制；dirty sandbox 仍可丢弃。成功写 `sandboxRemovedAt`、清除 `sandbox` 与陈旧 `sandboxCleanupError` 并推进 `updatedAt`/`revision`，提交后才追加一条 `category:"sandbox"` 的 `removed`/`reconciled` 事件；真实物理失败不写任何 state 字段（特别不写 `sandboxCleanupError` 或 `revision`），只追加一条真实 `failed` 事件并继续处理同一轮其他独立候选。
  - **D 类——已记录的 roster review checkout（#410）**：对 `merged` mission（忽略 `includeAbandoned` 与 liveness）或显式 opt-in 的 abandoned mission（另见下），仍记录非空 `reviewCheckout` 且属于该 mission 的 roster 条目必须是已知非活跃状态——`active` 保留为 `review-checkout-active`，`reserved` 保留为 `active-reservation`，未知/缺失为 `ownership-unclear`；还须无活动 provision 预留或其他 state 声明占用其路径/规范目标、规范位置严格在生效根内、存在目录是规范目标处唯一 Git 注册 worktree（零匹配 `not-registered`，重复 `ownership-unclear`，catalog 不可用/畸形保留），证明缺失的目录仅在 catalog 可读时对账。dirty 文件与 detached HEAD 从不阻止 D，D 绝不删除分支。成功只清除该 owning roster 条目的 `reviewCheckout`，保留 `reviewCommit` 与所有其他行/mission 字段，`revision` 与顶层 `updatedAt` 推进一次，提交后追加一条 `category:"review-checkout"` 的 `removed`/`reconciled` 事件；物理失败不写 state，只追加一条真实 `failed` 事件。`includeReviewCheckouts` 只控制 D。
  - **F 类——worktree 根目录下的空壳与只含 Tower 链接的遗留目录（#411）**：候选仅是生效（规范化）worktree 根的直接真实子目录；根自身、普通文件、根处符号链接、嵌套目录和根外路径永不参与。F 不依赖 mission 状态、合并状态、干净、HEAD 或 liveness，也不读取 `includeAbandoned`，由 `includeLeftovers` 单独控制。被存活 state 引用的候选（活动 worktree、已记录 sandbox 或 roster review checkout，含配置根/规范根别名拼写）保留为 `state-referenced`；活动 provision 预留保留为 `active-reservation`；任何在该路径 Git 注册的 worktree（包括未记录的 E 类孤儿）保留为 `registered-worktree`——Git 注册本身绝不是 F 的删除授权。真正为空的目录只用非递归 `rmdir` 删除；非空壳只有在每个直接条目都是 `<shell>/node_modules` 处某个符号链接/junction、恰由该确切 worktree 壳的一条 Tower `worktree.nodeModulesLink` 记录登记、记录指向绝对基线目标、链接解析到现存目录且规范目标身份等于记录的基线目标时才符合条件：逐个在注销前立即重验后仅解除链接本身（绝不跟随或递归删除链接目标），再用新鲜的目录读取证明壳为空后才 `rmdir`。任何其他内容（`leftover-file`、`leftover-directory`、`leftover-unregistered-link`、`leftover-link-*` 不匹配/不可解析/不可验证等、`leftover-unknown-entry`）保留整个壳；未知或部分不可读内容绝不被当作空。F 成功不写任何 mission/roster state、不触犯状态钩子、不自我触发下一轮，只尽力追加一条 `category:"leftover"` 的 `removed` 事件；物理失败或部分失败不写 state，只追加一条 `failed`（`reason:"removal-failed"` 或有界的部分工作说明），之后正常触发可把剩余空/仅链接壳重新分类并清理一次。
  - **Abandoned A/B/D 仅显式 opt-in（#412）**：默认 `includeAbandoned: false` 下，原本安全且 liveness 合格的 abandoned A/B/D 行保留为 `status-not-merged`，不采取行动、不写 state 或 activity；`enabled: false` 优先并报告 `auto-cleanup-disabled`。设为 `true` 是明确决定可回收这些 checkout，且仅在 `enabled: true` 时生效，D 还需 `includeReviewCheckouts: true`；abandoned A/B/D 只有在既有 liveness 规则证明该 mission 每个非终态 roster 行均为 `gone`（权威 `live`/`quiet`/`unknown` 保留 `live-owner`，catalog 不可用/非权威保留 `liveness-unavailable`，未知绝不视为 gone；state 锁下还会比较新鲜的非终态行键与已在 Git 权威下证明 gone 的键，新出现的行保留该项）后才符合条件。abandoned A（build/artifact 主工作树）仍须真实、干净、归属明确、根内、Git 注册且在记录分支上的 checkout；不要求 HEAD 等于合并 tip 或合并证据，dirty 仍是 `dirty` 绝不被强制删除；成功写 `worktreeRemovedAt`/`updatedAt`/`revision` 并只尝试安全 `git branch -d`。abandoned B 只对账经 `lstat` 证明缺失且归属/根位置有效、catalog 可读的记录并只尝试安全 `git branch -d`，不重建任何内容。abandoned D 须 mission 唯一 abandoned、roster 条目记录 `reviewCheckout` 且已知非活跃（非 `active`/`reserved`/未知）且未预留、归属/根内位置清晰并通过 liveness 门禁；dirty 或 detached 仍可丢弃，成功只清除该条目的 `reviewCheckout`、保留 `reviewCommit` 及其他字段，不删除分支。**C 与 F 从不读取 `includeAbandoned`**：`completed` 与 `abandoned` survey 的 sandbox 只受 `includeSandboxes` 控制，遗留壳只受 `includeLeftovers` 控制；因此默认 `includeAbandoned: false` 只保留原本符合条件的 abandoned A/B/D，既不保护也不阻止 abandoned survey sandbox 在 `includeSandboxes: true` 且安全/liveness 条件满足时被回收。
  - **真实结果、失败与崩溃对账**：只有真实结果才写清理历史。成功写 state（A/B/C/D 在 state 提交落地之后）才尽力追加对应类别的 `removed`（真实删除）或 `reconciled`（对证明已缺失目录的补偿，不再次删除）事件；A/B 成功事件可带 `branch` 注记，分支保留绝不把顶层结果从 `removed`/`reconciled` 改为 `failed`。物理拒绝/失败或 `already-gone` 竞态不写任何 state 成功（无标记、无字段清除、无旧错误字段、无 revision 推进），只追加一条带稳定 `reason`（`removal-refused`、`removal-failed`、`removal-already-gone`）与有界 `error` 的真实 `failed` 事件；一个失败不阻止同轮其他独立候选。真实破坏性尝试之前的失败（如锁/Git 权威错误或 dispose 中止）只记录或不产生结果，绝不伪造成功/失败。没有重试队列、退避、重试计时器、最大尝试策略、后台 daemon 或周期性 fallback 扫描：失败候选只会在之后一次正常触发（持久状态提交或成功授权的非读取/非 dryRun 操作）按新鲜证据重新评估，同一轮排空内唯一可能的再次访问是成功兄弟的状态提交引起的正常有界排队重跑。若物理删除成功但 state 记账失败或进程在写入前停止，则无标记/成功事件；下一次正常触发从已提交 state 与 Git/文件系统事实重算：消失的 A（在 opt-in 仍成立时含 abandoned A）按 B 对账为 `reconciled`，消失的 C sandbox 或 D checkout 对账为 `reconciled`，遗留 F 壳重新分类并只清理一次；没有内存 outbox、待办日志或跨触发的 write-ahead 标记，不会重复删除。**State 是库存权威**：`state.json` 只通过既有字段记录剩余（A/B 的 `worktreeRemovedAt`、C 的 `sandboxRemovedAt` 与清除 `sandbox`/`sandboxCleanupError`、D 仅清除 owning roster `reviewCheckout`，以及常规修订/时间戳与 A/B 的 `branchDeleteError`；F 不写 state），不新增计数、`lastCleanup`、`pending`、失败字段或迁移标记。`activity.jsonl` 的 `type:"cleanup"` 行是有界、尽力而为的历史（沿用既有轮转策略），不是库存账本；纯保留、禁用轮与纯预览绝不写 state/activity、不推进 `revision`、不自我延续。清理器从不创建备份、快照、回收站或自动归档，一旦删除干净 checkout 便无法由 Tower 恢复；它绝不调用 archive 或更改归档策略，仅既有字段变化可在 archive 自身正常路径上满足其原有资格。
- **同批合入主线的其他变更（自 rc.3 标签之后）**：显式升级脚本现在识别并迁移旧独立 UI profile 残留（`dsh-tower-ui`/`tower-ui` 依赖、`dsh.profile.bundles` 条目与 profile `cordis.patch.yml` 行；干跑以 `PENDING LEGACY UI MIGRATION` 警告列出，`--apply` 带备份清理或安全停止并给出修复命令，#390，PR #394）；移除不可达的旧 2.x DSH Go 工具卡片构建器（#391，PR #392，内部清理，无用户可见新增）；ADR 0030 的文档与证据更新（PR #400/#401/#404，仅文档）。它们不改变上述 rc.4 契约表面计数，也不构成额外产品修复。

### 修复

- **`pack:check` 接受 npm 12 的按键输出，不再把空结果当作通过（#414）**：`scripts/check-pack.mjs` 新增 `packEntry` 规范化 `npm pack --dry-run --json` 的输出形状：兼容旧版数组、单条扁平条目对象，以及 npm 12 按包名作键的对象（`{"dsh-tower":{...,"files":[...]}}`，亦接受恰含一个带 `files` 数组条目的对象），并从 `package.json` 读取预期包名。缺失包条目、没有 `files` 列表或存在多个歧义条目时现在抛出错误并退出 1，而不是把 `files` 当作空数组让清单比较空转。包身份、必需文件守卫与已审核的 `scripts/pack-manifest.txt` 文件集不变；`tests/packaging.test.mjs` 覆盖数组、扁平、按键、单一条目对象以及空/歧义形状的拒绝。

## 3.0.0-rc.3（2026-12-24）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选只包含针对 `3.0.0-rc.2` 及更早候选的三项修复：#395（M332）完成检查不再把 Tower 自己记录的完整 `node_modules` 链接误判为脏工作区、#396（M333）worker briefing 默认要求绑定任务 tip 的验证回执、#398（M334）stress 测试清单在运行前拒绝缺失文件。不重新罗列 3.0 功能，也没有其他产品行为变更。发布渠道仅为 npm `next`（`--tag next`，**绝不**使用 `latest`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。按 ADR 0024，任何新的 RC 都会重置 72 小时 soak：计时从 `rc.3` 发布起重新计算，经过至少 72 小时、门禁全绿并验证真实挂载与升级迁移路径后才可发布 3.0.0 稳定版。**此前 rc.1 的全部 3.0 破坏性变更与迁移说明仍然适用**（见下方 3.0.0-rc.1 段与升级指南）；rc.3 没有数据迁移。本准备提交不声称 rc.3 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。

### 修复

- **完成检查不再把 Tower 自己记录的 `node_modules` 链接当作未提交改动（#395，M332）**：`app/checkCompletion.js` 在工作区干净不变量不满足时，改为通过 `app/dependency-links.js` 的 `onlyRecordedDependencyLinkUntracked` 判断 Git 变更是否**仅**由该工作区自己记录的 `node_modules` 链接这一条未跟踪条目构成。只有记录位于 `<worktree>/node_modules`、路径仍是符号链接/junction（不是真实目录或文件）、规范化目标仍等于记录的目录且目标当前仍存在时，`recordedDependencyLinkIsIntact` 才判定完整，完成检查才把该条未跟踪项视为干净；缺失、未记录、被替换、悬空、被改指向、无法读取记录或无法规范化解析都失败关闭为脏。完成检查优先读取结构化的 `tower.deps.vcs.worktreeChanges`（NUL 分隔、不被引号转义），在端口不提供该方法或探测失败时回退到 `git status --porcelain`；脏路径报告保持当前路径（重命名还包含来源路径）。这是仅限完成检查的豁免：通用 `isClean`、teardown 与 doctor 仍保持严格，任何其他暂存/已跟踪/未跟踪/重命名条目、额外文件或沙箱 cwd 仍判脏。新增 `tests/completion-link-clean.test.mjs`（修复前红证为 `[tower:worktree-dirty] mission M1 worktree has uncommitted changes (node_modules/)`，覆盖两种读取路径、链接状态矩阵与边界）并扩展 `tests/worktree-links.test.mjs`。
- **worker briefing 默认要求绑定当前 tip 的验证回执（#396，M333）**：`app/briefing.js` 为带工作区的 build/artifact mission 增加验证规则，默认引导 worker 先提交，再在 `tower_script` 内调用 `tower.verify.run({missionId,checks})`（固定只读白名单：`tests`、`tsc`、`shards` 或单文件的 `red`，在本任务工作区运行），每次实际执行的检查都记录为该提交上的回执；默认异步，同步调用时 `fields.checks[]` 带 `runId`（如 `"run-1"`），异步作业结算后用 `result.runIds`。完成时以 `tower.mission.complete({missionId,report,checks:[{name,runId}]})` 用 `runId` 引用通过的、属于本任务且在最终 tip 上记录的检查；任何后续提交（包括修复或 rebase）都会使旧回执过期，必须在新 tip 重跑并引用新的 `runId`。只报告 `command`/`exitCode`/`evidence` 而不带回执的检查仍是未经佐证的声明，`tower.mission.preflight` 会给出建议性的 `checks-unverified` 警告（不是 blocker，不改变 `ok`）。`tower.verify.record` 只用于白名单无法执行的外部运行（手动或 CI 命令），不是回执或 `runId` 的替代品：它只佐证完成报告中已经声明的检查名，拒绝未声明的名称且不写任何记录；`commit` 可省略以绑定当前分支 tip，只有通过且提交等于 preflight 所读 tip 的外部运行才清除警告。`skills/tower-worker-protocol.md` 同步更新；扩展 `tests/briefing.test.mjs` 与 `tests/verify.test.mjs`。不新增工具、方法、配置键、状态字段、事件或错误码。
- **stress 测试清单在启动任何子进程前校验，缺失文件是配置错误而非产品红灯（#398，M334）**：`scripts/stress.mjs` 从 `LOAD_SENSITIVE_FILES` 移除已随 `tower_wait` 表面删除而不存在的陈旧条目 `tests/wait.test.mjs`，并新增 `validateStressFiles` 与具名 `StressInventoryError`。无论是默认清单还是 `--files` 覆盖，`stressLane` 都在打印运行行或启动任何 `node --test` 子进程之前检查每个条目是否为仓库内存在的常规文件；缺失、路径不存在或不是常规文件的条目会在打印运行行或启动任何测试之前一次性全部列出，并以具名的 `StressInventoryError` 配置错误退出 1，绝不进入 `load-sensitive`/`real` 分类器。由于 `runMain` 对任何非 `UsageError` 都设退出码 1，退出码 1 表示两种失败之一：单独重跑后仍可复现的真实产品失败，或无效的清单配置；仅负载敏感（单独重跑通过）的失败绝不会让泳道失败。`docs/reference/testing.md`、`docs/zh/reference/testing.md` 与 `tests/README.md` 如实记录退出码契约；扩展 `tests/test-shards.test.mjs`，钉住默认清单、缺失/非文件的前置拒绝以及负载敏感与真实失败的分类。

## 3.0.0-rc.2（2026-12-22）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选是针对已发布 `3.0.0-rc.1` 候选 shell 策略的修正，只包含 #393（M330）的平台感知 preset-shell 修复，不重新罗列 3.0 功能，也没有其他产品行为变更。发布渠道仅为 npm `next`（`--tag next`，**绝不**使用 `latest`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。按 ADR 0024，任何新的 RC 都会重置 72 小时 soak：计时从 `rc.2` 发布起重新计算，经过至少 72 小时、门禁全绿并验证真实挂载与升级迁移路径后才可发布 3.0.0 稳定版。**此前 rc.1 的全部 3.0 破坏性变更与迁移说明仍然适用**（见下方 3.0.0-rc.1 段与升级指南）；rc.2 没有数据迁移。本准备提交不声称 rc.2 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。

### 修复

- **平台感知的 writable preset shell 契约与条件挂载行（#393，M330）**：`tower-worker` 与可写的 `tower-survey-sandbox` 改为跟随宿主机平台——Windows（`win32`）声明并启用 `pwsh`，POSIX（非 `win32`）声明并启用 `bash`；只读 `tower-reviewer` 与共享只读 `tower-survey` 在任一平台上仍不声明、不启用任何 shell。`domain/exposure.js` 新增 `PRESET_SHELL_TOOLS`/`PRESET_ALLOWS_BY_PLATFORM` 与纯函数 `presetShellFor`/`presetAllowsFor`，`PRESET_ALLOWS` 保持为当前平台的冻结表；`narrowPresetAllow`、`planPresetMask`、`host/tool-profiles.js` 的 `presetToolAllow`/`applyPresetAllow` 及工具变更监听均使用同一平台契约，legacy/allow 与 0.3.0-rc.2 deny 形状在平台表下行为一致，迟到注册的 shell 仍只保留该平台声明的 shell、并以增量 deny 排除另一平台 shell。`cordis.patch.yml` 为 `tower-worker` 与 `tower-survey-sandbox` 各声明一对带 `!!js process.platform` 条件的 bash/pwsh 行（与 DSH Web preset 自身的平台条件同极性：`pwsh` 行在非 Windows 禁用，`bash` 行在 Windows 禁用）；条件行是补丁的一部分，使挂载模块与角色 allow-list 一致，不再把错误平台的 shell 带入 composition。不新增或删除配置键、section、工具、`tower_script` 方法、状态字段、事件或错误码：配置仍为 **78 键 / 24 section**，注册工具仍为 **3** 个（默认挂载 **2** 个），schema 仍为 **v5**，包版本 **3.0.0-rc.2**。
- **真实挂载冒烟校验宿主机报告的 preset composition（#393，M330）**：`scripts/mount-smoke/probe.mjs` 通过 `agentPresets.compositionInventory()` 采集四个 Tower preset 的组合行，`checkPresetShellComposition` 断言两个可写 preset 恰好启用匹配平台的 shell 模块（Windows 为 `@deepseek-ai/dsh-tool-pwsh`，POSIX 为 `@deepseek-ai/dsh-tool-bash`），两个只读 preset 不启用任何 shell；宿主不提供或无法读取该 API 时如实报告 `unavailable`，不把无法观测当作通过，也不阻止旧 pin 启动。`scripts/mount-smoke/fixtures.mjs` 新增共享变异种子 `seedShellGuardsRemoved`：移除四条平台守卫后 composition oracle 必须报红。新增 `tests/preset-shell-platform.test.mjs`（两个平台的冻结策略、legacy/allow/deny 规划与应用、迟到 shell 注册、补丁条件极性与变异红证），并扩展 `tests/mount-smoke.test.mjs`、`tests/exposure.test.mjs`、`tests/preset-allow-rc2.test.mjs`、`tests/preset-modules.test.mjs`、`tests/presets.test.mjs`、`tests/tool-masks-preset.test.mjs`。验证边界：本次发布准备的真实挂载冒烟在 Windows 主机上运行，只实证 Windows 的 `pwsh` 组合；POSIX `bash` 路径由离线平台测试与 Linux CI 矩阵覆盖，不声称在本地 POSIX 宿主实测；挂载冒烟不调用模型或浏览器。详见 [COMPATIBILITY.md](COMPATIBILITY.md) 最新行与升级迁移指南。

## 3.0.0-rc.1（2026-12-22）

> **预发布候选（`next`），不是稳定版 3.0.0。** 本候选功能完备，包含 3.0.0 的全部十项实现：#263、#266、#267、#274、#275、#276、#277、#357、#358、#359。按 ADR 0024，预发布只发布到 npm `next`（**绝不**使用 `latest`）并创建标记 Pre-release 的 GitHub Release（`--latest=false`）；`latest` 在 3.0.0 稳定版发布前保持 2.16.0。最后候选需完成至少 72 小时 soak、门禁全绿并验证真实挂载与升级迁移路径后才发布 3.0.0 稳定版；本候选发布后如发现需修改的问题才切 rc.2 并重置 soak。
>
> **最终契约表面：** 状态 schema **v5**；注册工具 **3** 个（默认挂载 **2** 个：`tower_script`、`tower_mode`；可选 `tower_reload` 仅在 `tower-hmr` 开启时注册）；`tower_script` 全局 `tower.*` 共 **64** 个严格 camelCase 方法、15 个命名空间（tower 64 / worker 27 / reviewer 25 / survey 24 / survey-sandbox 24）；配置 **78** 个键 / **24** 个 section（包括 legacy 顶层 `section`/`allowAgentControl` 别名）；可见组件 **12** 个；进程内事件 **28** 个（其中 7 个稳定领域事件：5 个 mission + 2 个 plan）；持久自动事件 **16** 个具名类型、来自 **9** 个来源；稳定工具错误码 **60** 个；blocker/failure 注册表 **48** 个 code（32 gate、14 merge、3 rebase）；包版本 **3.0.0-rc.1**（Node.js `>=24.9`；DSH 硬性下限 `0.3.0-rc.2+` 且必须提供 `ctx.ptcRuntime`，已安装并实测的验证宿主为 `0.3.0-rc.4`）。

### 新增

- **Tower 自有 forge 与一等 PR landing（#266，M327，ADR 0020）**：默认行为不变——`forge.provider:"none"`、`landing.default:"branch"`、`landing.mergeMethod:"merge"`、`forge.remote:"origin"`，未配置 provider 即仅 branch landing，forge-by-default 关闭；旧 mission 省略 `landing` 读作 `branch`，状态 schema 仍为 **v5**（无迁移）。新增两个配置 section / 四个键（`forge.provider`: `none|github`、`forge.remote`: 默认 `origin`、`landing.default`: `branch|pr` 为仓库默认、`landing.mergeMethod`: `merge|squash|rebase`）；配置**没有任何 token/凭据键**，`forge.token`/`landing.tokens` 以 `config-unknown-key` 拒绝。GitHub 适配器（`adapters/forge-github.js`，无实验性 forge 依赖）每次请求先经可选 Host `ctx.get('credentials').resolve('GITHUB_TOKEN')` 解析 token；该服务缺席/不可读时回退到 Host 进程 `process.env.GITHUB_TOKEN`，仍为空时使用 `gh` CLI 自身认证；`resolve` 抛错即 `unauthenticated` 失败关闭。错误/详情/argv/状态/活动全部脱敏。`mission.plan`/`mission.update`（单条、批量与 `tower_script`）支持可选 `landing:"branch"|"pr"`；仓库默认仅填充新规划且省略的 mission；仅 `planned`/`paused`/`blocked` 且尚无 PR 身份或 forge intent 时可改，且 landing 编辑**仅塔可用**（其他角色在 provider/凭据/review 探测与任何写入前以 `not-authorized` 拒绝）；survey 不可选。缺少 provider/remote/适配器/凭据或 review gate 不可用时以稳定错误 `forge-unavailable` 预先拒绝（凭据类带 `unauthenticated`），不写任何 mission/intent/PR 身份，绝不自动回退；纯 forge 问题的规划拒绝抛出 `forge-unavailable` 并保留 `details.problems` 与 class，混合非 forge 问题仍为聚合 `invalid-argument` 且保留 forge 行。构建 mission 的 PR 模式即使 `review.mode:optional` 也强制干净的 Tower review（推荐 `merge`）绑定 PR head；artifact 保持绑定 head 的人类 acceptance。唯一模型面入口是 `tower_script`：ACL 新增 `landing.status`（纯持久状态读取，所有角色）、`landing.open`/`landing.sync`/`landing.land`（仅塔、同步动作、不默认异步）；无专用工具；默认异步仍只有 `verify.run`/`test.run`/`mission.complete`/`mission.merge`，PR 模式的 `mission.merge` 在既有持久 merge job 内路由到同一 forge 用例并沿用结算通知/唤醒，`landing.land` 同样受 plan auto-review 门禁约束。状态增量：`mission.landing`、`mission.pr`（校验后的 `{provider,repo,number,url,headSha,baseRef}` 加 state/checks/stale/merged 等观察事实）、`mission.landingOrigin`（`pr-tower`/`pr-external`）、根 `forgeIntent`/`forgeSeq`。`landing.open` 在仓库 git 互斥锁与短状态锁内先写 `forgeIntent {op:"open"}`，以 `findByHead`/`ls-remote` 对账后决定是否 push（远端分支移动或缺失以 `stale-head` 拒绝、绝不 force-push）；仅在缺失时 push，create 冲突或丢响应先对账；重试/瞬态/并发只创建一个 PR 且只发一次 `tower.mission.pr-opened`。已打开 PR 再次 `landing.open` 时保持同一 PR number：仅在本地 mission tip 是远端 head 后代（或相等）时非强制 fast-forward push 并重新对账，未评审的新提交记为 stale 并只发一次 `tower.mission.pr-stale`；远端领先/分叉/缺失或 non-fast-forward 竞速返回带双方完整 SHA 的可重试 `stale-head` 且不改状态/远端；合并 intent 待决时以 `forge-intent-pending` 拒绝刷新。合并提交前以完整 accepted 与 landed SHA 守卫 head，移动返回 `stale-head`（`details {acceptedSha, landedSha}`）；write-ahead `forgeIntent {op:"merge", expectedHeadSha, method}` 是对门禁与 provider 观察所基于状态 revision 的 compare-and-set，状态在通过后推进则返回可重试 `stale-base`，零 intent、零 provider 调用、零写入；写入 intent 后才以该 SHA 调用 provider `merge`（`merge`/`squash`/`rebase`），把 provider 返回的落地 commit 记为 `mergedCommit` 与 `landingOrigin:"pr-tower"`；再次调用返回 `alreadyMerged`，绝不双重合并。外部/人工合并经 `landing.sync` 或合并调用对账为 `merged`、provider commit、`mergedBy`、`landingOrigin:"pr-external"`，清除 forge/本地 merge intent 并只发一次 `tower.mission.pr-merged`；未合并即关闭的 PR 如实记录 `pr.state:"closed"` + 一次 `tower.mission.pr-closed` + `pr-closed` blocker，绝不伪造 merged 或回退 branch。失败分类与 remedy：`unauthenticated`、`unreachable`（仅只读探测对瞬态类做有界重试；变更类未知结果保留 intent 并先对账 provider，绝不盲目重发 create/merge）、`stale-head`、`protected`（分支保护/必需检查/不可合并）、`method-not-allowed`（列出支持方法）；另有 `forge-unavailable`、`pr-closed`、`forge-intent-pending`、`stale-base`。自动事件目录新增显式来源 `forge` 的四个类型：`tower.mission.pr-opened`、`tower.mission.pr-merged`、`tower.mission.pr-stale`、`tower.mission.pr-closed`（塔关系路由、同一状态写入内一条持久通知、既有至多一次尽力唤醒、按 PR 身份或 SHA 对去重、无通用流）；mission 摘要/详情/看板与 `landing.status` 展示 PR 身份/head/checks/landing origin；doctor 新增仅在 forge/PR 状态活跃时出现的 `forge` 行与报告。`docs/reference/deny.md` 说明实验性原始 forge 插件仍为 `warn+allow` 且仅报告、绝不静默禁用；Tower PR 运行期间应保持它未挂载或一次只走一条带门禁的路径。证据：`tests/forge-domain.test.mjs`、`tests/forge-github-adapter.test.mjs`（含 fake `gh` 可执行回退与默认跳过的凭据门控 live smoke）、`tests/forge-landing-e2e.test.mjs`（本地 bare fake remote + fake provider 的 open/并发/重试/未知结果/门禁/三种 merge 方法/stale-head/外部合并/关闭/分类失败/脱敏）、`tests/forge-facade.test.mjs`、`tests/forge-public-tools.test.mjs`。真实 GitHub 分支保护/必需 checks/推送认证组合与 live smoke 仍属发布环境验证（默认不访问网络）。

- **自主 mission-DAG 调度器（#263，M326，ADR 0018）与计划自动审查（#267，M326，ADR 0021）**：两者共享同一计划修订/hot-edit 执行契约与同一内部执行权威，默认不改变既有仓库与旧状态行为。`state.json` 新增可选增量 v5 根切片 `plan`（`revision`、`graph {nodes, edges}`、`reviews[]`、`review`、`digest` 等）与 `scheduler`（`workflow`、`ready/blocked/running/queue`、`attempts`、`pending`、`holds`、`needsHuman`、`lastDecision`、`attentionKeys`、`decisions` 等），旧状态无需迁移并读作修订 0 / idle，绝不因升级自动 spawn 旧任务；有界验证：200 节点、1000 边、50 条审查记录、64 队列项、200 attempt 摘要等。**调度器默认启用**（`scheduler.enabled: true`）：`mission.plan` 创建修订 1，`mission.hotEdit({expectedRevision, operations})` 以一次原子事务 + compare-and-set 执行 add/remove/rewire/retitle/retask/pause/resume/defer/annotate（也支持整数 priority）；进行中图结构不可改，pause 只是节点调度暂停、绝不杀死 worker；已完成仅可标注/追加任务（带持久 hold 时显式 resume 只释放 hold）；merged/abandoned 终态不可变；循环/scope 冲突/未知依赖原子拒绝且修订不变。事件驱动幂等 tick（state 提交、worker 结算、计划修订、人类动作与 Host 内部有界兜底定时器 `scheduler.fallbackIntervalMs`）使用 `spawn.maxLiveWorkers` 预算、确定性拓扑顺序、priority、饥饿保护（3 tick）与 64 队列上限（超出显式 `queue-full`）；按 review mode 至多自动生成一个 reviewer，artifact 等待人类验收，合并只走既有门禁；`scheduler.autoMerge` 默认 false（门禁通过仅暴露 `merge-awaiting-human`），显式开启也只调用同一内部 merge 且拒绝记为 hold，绝不绕过门禁；不自动 teardown。要纯手动推进可在 profile 或仓库配置设 `scheduler.enabled:false`。崩溃对账：意图后 60 秒无记录、worker 死亡/中断/未完成结算均记录死亡或失败尝试并暂停节点（`pauseCause: failure`）与一次 `scheduler.attention`，绝不重复 spawn 或静默重试；无存活属主时 spawn 延迟保持 pending。**计划自动审查默认关闭**（`plan.autoReview.enabled: false`，不影响计划/spawn 行为）；开启后每个计划修订首次 spawn 前获得独立只读子审查者恰好一轮审查（`reviewerPreset` 默认 `tower-reviewer`、`reviewerModel` 启用时必填 profile `spawn.models` 别名且不得为 `inherit`、`maxRounds: 3`、`timeoutMs: 120000`、`onReviewerError: "needs-human"`），`pass` 须无阻塞发现且绑定修订与摘要；任何畸形输出、错误、超时、非独立身份、不可验证只读 preset 或与存活规划者相同/无法验证的路由都失败关闭为 `needs-human`；真实 child 路由记录为 `reviewerRoute`。Host 运行时在存活属主会话上为 `needs-human`/exhausted 至多打开一个后台 `tower-plan-review` `userQuestions` 对话框（Pass / Revise / Reject）；Revise 只记录选择与意见并保持等待显式 `mission.revisePlan` 结构化编辑；人类 pass/reject 审计 `authorizationRef` 并发出 `tower.plan.reviewed`（`decision: human-pass|human-reject`），任何计划编辑使旧通过结果失效。**加固**：审查者 spawn 失败、死亡、崩溃或无记录写入持久 `scheduler.holds`，阻止重生与 merge 直到显式 resume/编辑；同修订摘要漂移丢弃迟到 verdict（绝不计为 pass）并消耗有界轮次；每个已准入动作在副作用前经 state 锁内 claim/revalidate，过期动作 `cancelled/superseded` 无副作用；进程内仓库动作门闸跨 claim、运行时副作用与结果写入持有，仅保证 claim 前窗口原子（另一进程在已 claim 副作用执行期间提交的编辑不会取消它）；冷属主 `deferred` 不伪造失败/死亡；未知存活显示 `unverified` 且不作为存活证明。新增仅 `tower_script` 方法：`mission.planDag`、`mission.schedulerStatus`（所有角色有界只读）、`mission.hotEdit`、`mission.pauseScheduler`、`mission.resumeScheduler`、`mission.requestPlanReview`、人类门禁 `mission.revisePlan`（均仅塔），无专用工具、无 `tower_inspect view:"plan"`、无 `tower_wait`/轮询；调度引擎直接调用内部服务，绝不经过 `tower_script`。新增领域事件 `tower.plan.revised`/`tower.plan.reviewed`、自动事件 `plan.review.verdict`/`scheduler.attention`、稳定错误码 `plan-revision-conflict`/`plan-edit-refused`/`plan-review-blocked`/`scheduler-paused`，配置键 `scheduler.{enabled,autoMerge,fallbackIntervalMs}` 与 `plan.autoReview`（+2 section、+4 键）。证据：`tests/plan-scheduler.test.mjs`、`tests/plan-review.test.mjs`、`tests/plan-facade.test.mjs`、`tests/plan-r424-scheduler.test.mjs`、`tests/plan-r424-review.test.mjs`、`tests/plan-r424-runtime.test.mjs`、`tests/property/plan-scheduler.prop.mjs`。真实模型审查者与真实连接 UI 对话框冒烟仍属发布环境验证，未在本次离线准备中声称已运行。

### 破坏性变更

- **3.0.0 facade：`tower_script` 取代模型可见的 Tower 工具（#358、#278，ADR 0026）**：全部旧 `tower_*` 模型工具注册/定义/角色暴露移除，无兼容别名或回退；五种角色（tower、worker、reviewer、survey、survey-sandbox）都只看到同一个 `tower_script({ code, timeoutMs? })`，另有仅塔可用的直接 `tower_mode` 与可选 `tower_reload`（仍只在 `tower-hmr` 行开启时注册）。硬性宿主下限为 DSH **`0.3.0-rc.2+`** 且必须提供 Host PTC 服务 `ctx.ptcRuntime`（已安装验证 `0.3.0-rc.4` 的 `dsh-ptc-runtime` 契约：`language`、`isolation`、`programFormat`、`timeout`、`executionInstructions`、`resolve(request)`、`run(spec)`、`release(owner)` 等）；缺失或不支持时插件启动以新错误码 `host-unsupported` 失败，doctor 新增 `ptc-runtime` 失败行并附升级 remedy，绝不回退旧工具。Tower 自有隔离 VM PTC 运行时（`adapters/ptc-vm.js`）以 `node:vm` 新建上下文、禁用字符串/Wasm 代码生成与动态 import 加载器，只注入按角色 ACL 生成的 `tower.*` 绑定及 ECMAScript/标准定时器/`console`/`inspect`/`Image`，无 Node API、`process`、`require`、`module`、`Buffer`、`fetch`、`fs`；强制预算为每脚本最多 **64** 次 `tower.*` 调用、默认 **60000 ms** / 最大 **120000 ms**、输出最多 **12,000 字符 / 500 行**、`code` 最多 **12,000 字符 / 500 行**，超限中断；无 sleep、poll、wait 或 subscribe，也**不是安全边界**。全局 `tower` 提供 15 个命名空间：`repo`、`mission`、`agent`、`inbox`、`review`、`finding`、`verify`、`test`、`job`、`lock`、`rule`、`landing` 与启用时的 `batch`、`lease`、`import`，共 **64** 个严格 camelCase 方法（旧 `op`/`ids`、批量 `ids` 简写、snake_case、历史别名与 `repoRoot` 整段拒绝；`inherit` 为路由保留，不是方法或真实别名）。单一 ACL 矩阵 `domain/facade/acl.js` 同时驱动执行、每角色生成绑定与 `docs/reference/tower-script.generated.md`：角色禁止的方法不出现在该角色的 `tower.*` 键中，直接调用以稳定 `not-authorized` 失败；未知方法名或所属可选组件关闭的方法从所有角色绑定中缺失，直接调用以 `unknown-method` 失败；每角色可用方法数为 tower **64**、worker **27**、reviewer **25**、survey **24**、survey-sandbox **24**。操作读取对所有角色开放，`job.list/get` 仅塔或 job 所有者，`lock.status`/`batch.status`/`lease.status`/`import.status` 仅塔，管理/全局方法仅塔，`verify.record` 仅 tower+所属 worker+指派 reviewer 并校验所有权/指派，`agent.send` 的 `preempt`（取代 `interrupt`）仅塔可用且只抢占投递回合、绝不停止 agent 或写 roster `interrupted`。返回契约：读取返回结构化对象，动作返回 `{ok,output,fields,detached?}`，业务/操作拒绝返回 `ok:false` 不抛出，参数/schema/ACL/未知方法/读取失败整段抛出且不创建 job。仅 `verify.run`、`test.run`、`mission.complete`、`mission.merge` 默认异步复用既有 job 层，接受句柄 `{ok:true,detached:true,fields:{jobId}}`，`async:false` 同步；接受后失败只落在 job/事件/通知上，不抛回已返回的脚本。`mission.accept`、`rule.set`、需要 #275 授权的 `repo.init` 与 `mission.revisePlan`（以及直接 `tower_mode` takeover）保持同步人类门禁，approved 的真实 `userQuestions` 回答以稳定 id 记录一次 `human.answer`。新增 profile 配置键 `spawn.rule`（`enabled`/`text`/`requireApproval`）与 `spawn.agentCanEditRule`（默认 false）；`rule.set` 仅塔、仅改 `text`，默认需人类批准，缺失/被策略阻止/不可用返回 `approval-unavailable`，拒绝/取消返回 `approval-declined`，拒绝零配置/审计写入；获批仅通过 Host settings API 持久化 volatile `spawn.rule.text` 并追加结构化 `type:"rule"` 审计活动。`tower_wait` 及 sleep/poll/watch/subscribe/通用 any-change 面已由 #357 移除；自动事件与 job 通知继续生效。表面最终为 3 个注册工具（默认挂载 2）、78 个配置键 / 24 个 section、60 个错误码（含新增 `unknown-method`、`host-unsupported`、`model-*` 等，最终计数见上）；包版本 **3.0.0-rc.1**；表面基线、生成工具/方法/错误/类型/组件/配置参考、中英文 README、工具参考、quickstart、升级指南、skills、briefings 与 pack manifest 同步更新。

- **3.0.0 模型路由：profile 模型池、角色默认值、逐次 `spawnModel` 覆盖与有界直接 fallback（#359，ADR 0027）**：profile 新增 `spawn.models`（别名 → `{ provider, model, description?, reasoningEffort?, maxTokens?, fallback?: [别名...] }`；provider/model 必填非空，未知键拒绝，`inherit` 保留不得作别名）、`spawn.defaults.{worker,reviewer,survey}`（已定义别名或 `inherit`；省略继承父/塔当前模型）、`spawn.followMain`（默认 false，仅决定运行时上下文是否列出 `inherit`）；仓库 `dsh-tower/config.json` 只能选择 `spawn.defaults.{worker,reviewer,survey}`，设置 `spawn.models`/`followMain`/`rule`/`agentCanEditRule` 以 `config-invalid` 拒绝。较旧的 `spawn.workerModel`/`reviewerModel`/`surveyModel` 键移除：任何 profile/仓库配置仍含其一时加载、保存、spawn 均以 `config-unknown-key` 显式迁移错误失败并点名 `spawn.models` + `spawn.defaults.<slot>`，绝不静默回退。仅 `tower.agent.spawn` 与 `tower.agent.takeover` 新增可选严格 camelCase `spawnModel`（池别名或 `inherit`）；`mission.plan` 的任务项及其他方法均不接受、绝不绑定模型。解析来源记录为 `default`/`override`/`fallback`；fallback 仅读取主别名的直接有序列表，去重且含主别名最多 4 个候选，绝不递归，每个候选必须存在并满足实时 Host `subagentModelSelection.allowedRoutes()`；Host 设置启用且允许列表非空时，每个池别名/默认路由在配置加载/保存、doctor `model-routing` 行与 spawn 时均被校验并拒绝违规。`ctx.llm` 目录仅作尽力而为的提示（doctor warn，spawn 为权威），绝不使用 Host `defaultModel`/`defaultRoute()`。仅 spawn 时模型解析/路由/预启动错误（如 provider 不可用、配额、模型未找到）推进 fallback；分类针对已安装 Host 错误码正向判定，`UNSUPPORTED_CAPABILITY`、`CONTINUATION_UNAVAILABLE`、`UNAUTHORIZED`、`INVALID_REQUEST`、`MODEL_SELECTION_DISABLED`、`INVALID_MODEL_SELECTION_SETTINGS` 等已类型化的非路由能力/校验/准入失败端到端保留自身 code（原始 Host 错误作为 cause），绝不推进 fallback，也绝不被改写为模型路由错误或 `tool-internal`；参数/ACL/域校验失败、取消或启动后失败绝不推进，已启动 child 永不被切换。每次 spawn 在 roster `modelAssignment`、mission `latestAssignment` 与有界 activity 记录请求别名、来源、经 Host 父选项合并后的实际生效 child provider/model/reasoningEffort/maxTokens（继承父 `agent.options.maxTokens`、同路由继承父 `model.current()` effort、显式别名覆盖）、每次尝试与失败 code（错误文本脱敏且有界）和结果 `started|failed`；失败的 `inherit` 尝试仍持久化合法的 `inherited:true` 失败 provenance（route 为 null、带尝试 code），不会被当作畸形字段丢弃；最终错误列出全部尝试，多次尝试失败为 `model-fallback-exhausted`，单次为 `model-route-unavailable`/`model-route-not-allowed`，未知别名为 `model-alias-unknown`；全部加入错误目录与生成参考。Host 已存在但启用配置无效的 `subagentModelSelection`（rc.4 `allowedRoutes()` 对空/格式错误/重复 `allowedModels` 抛 `INVALID_MODEL_SELECTION_SETTINGS`，或返回畸形/空/重复列表）以稳定错误码 `model-selection-invalid` 在配置加载、仓库打开、真实 spawn（任何候选激活前）与 doctor 失败中 fail closed，仅有效 disabled 或真正缺失服务才不受限。可选字段只增不改：旧状态行保持有效并在检查视图中读作 `{known:false,status:"unknown"}`；原地续跑不切换且保留先前真实分配，若显式传入不同 `spawnModel` 则在回执中追加 `modelWarning` 说明未应用及需新 spawn。`tower_script` 稳定方法 schema 之外新增有界、易变的 Host 运行时上下文：当前池别名/描述/reasoning effort（池段落最多 3,500 字符，仅 `followMain:true` 时标题才提及且在池中列出 `inherit`，为 false 时渲染上下文完全不出现 `inherit`）与启用规则原文（最多 12,000 字符），总计最多 16,384 字符、`interpolate:false`，下一次请求读到易变规则更新。`rule.set` 为同步、仅塔、仅 `text`、需 `spawn.agentCanEditRule:true`；`requireApproval` 默认 true 时经 `userQuestions` 收集人类批准。Doctor 新增 `model-routing` 只读行，并把已存在但无效的 Host 模型选择配置报告为 fail-closed `model-selection-invalid` 失败。配置最终共 78 个键 / 24 个 section（详见顶部最终表面）；`tower_script` 方法 schema 与输入字节不变；包版本 **3.0.0-rc.1**。

- **3.0.0 基线：Tower 仅以会话 cwd 作为仓库身份（#274，ADR 0028）**：主会话只有在 cwd 规范化后正好是拥有 `<git-common-dir>/dsh-tower/state.json` 的 Tower 仓库根目录（主 checkout）时才能使用仓库级工具；子目录、作为主会话的 linked worktree、外来仓库、损坏的 `.git`、以及和 cwd 不一致的 Tower 状态或 workspace 锁绑定都会以 `repo-invalid` 拒绝，并列出当前与所需的规范化路径，拒绝调用不写入任何状态或活动日志。workspace 锁绑定只能确认 cwd 所在仓库，不能再选择另一个仓库；显式 `repoRoot` 参数由 #277 完全移除（见下条）。`repo.init`（原 `tower_init`）只初始化会话 cwd；非 Git cwd 仍可走 `auto_git_init`/`init.autoGitInit` 路径，但严格限于该 cwd，且自 #275 起必须获得明确的人类授权（见下一条），损坏的 `.git` 一律拒绝且绝不执行 `git init`，已有 Git 仓库但当前 HEAD 尚无提交（unborn/orphan HEAD）时要求先自行创建初始提交，不弹提示也不自动提交。`tower_mode` 从非 Git cwd 进入仍被允许，并在结果中附带 `notice` 提示在该目录运行 `repo.init({})`；仓库级工具在非 Git cwd 保持暴露并返回点名 `repo.init({})` 的 `repo-invalid`；`tower_reload` 保留无仓库逃生通道。被 spawn 的 worker/reviewer 仍可在 mission worktree 中运行，但其 cwd 必须解析到父仓库的同一 Git common dir：roster 行新增可选增量字段 `expectedCommonDir`（状态 schema 仍为 v5，旧行继续有效），子代理在工具执行前校验，跨仓库子代理以 `repo-invalid` 拒绝。Doctor 新增只读的 `workspace-identity` 检查行，核对会话 cwd、状态 `repoRoot`/`commonDir` 与生效中的 workspace 锁绑定，以 pass/warn/fail 和可执行补救报告。迁移方式：在主 checkout 根目录启动新会话并移除所有 `repoRoot` 参数；详见 [迁移说明](docs/guide/install-upgrade-migration.md) 与 [ADR 0028](docs/adr/0028-cwd-only-workspace-identity.md)。本项不改变状态 schema。

- **3.0.0 基线：`autoGitInit` 必须由人类通过 `userQuestions` 明确授权（#275，ADR 0029）**：`repo.init`（原 `tower_init`）只初始化规范的会话 cwd；当 cwd 不是 Git 仓库且 `init.autoGitInit:true` 时，Host 在取得任何 workspace/state/git 锁或执行 `git init` 之前通过 DSH `userQuestions` 服务询问人类。对话框给出规范化 cwd、现有文件数量、现有文件保持未跟踪且不会出现在 mission worktree 中的警告，以及确切步骤（在该 cwd 执行不带额外参数的 `git init`，遵循用户 `init.defaultBranch`；使用已配置 `user.name`/`user.email` 创建一次空的初始提交，否则回退为 `dsh-tower <dsh-tower@localhost>`；然后执行 `repo.init`），按钮为 `Initialize anyway`（稳定 id `initialize`）与 `Cancel`（`cancel`），只有单个不带自定义文本的 `initialize` 回答才算授权。模型参数、字符串、环境变量或配置都不能代替该授权：`init.autoGitInit` 仍是策略总开关，未启用时以 `repo-invalid` 拒绝且不弹提示；`auto_git_init:false` 总是拒绝且不弹提示；`auto_git_init:true` 只能确认已启用的策略，绝不能覆盖 `init.autoGitInit:false`。拒绝、取消、关闭/超时或未回答都返回新错误码 `approval-declined`（可在后续回合重试）且零副作用（不创建 `.git`、状态、marker 或目录改动），同一回合重复调用直接失败且不再弹窗，后续回合可重新询问；没有 `userQuestions` 服务（或通道失败）时以 `approval-unavailable` 失败关闭。损坏的 `.git`、子目录、作为主会话的 linked worktree、外来仓库/状态、任何携带 `repoRoot` 的调用（#277 起该参数在提示前即被拒绝），以及 HEAD 为 unborn/orphan 的 Git 根目录都在提示或初始化之前拒绝（unborn HEAD 要求先自行创建初始提交）。获批的 `git init` 在提交后原子写入权限 `0600` 的待决 marker `<git-common-dir>/dsh-tower/init-authorization.json`；若随后 `repo.init` 失败，保留已初始化仓库、报告底层错误且不创建 Tower 状态，在新会话重试时无需再次询问并完成 `repo.init`，将结构化授权折叠进可选顶层 `state.authorization`（`{at, method:"userQuestions", channel:"userQuestions", cwd, gitInit:true, answer:"initialize", sessionId, actorId, headCommit}`，状态 schema 仍为 **v5**，旧状态原样加载、旧构建忽略该增量字段），成功后删除 marker；与 cwd 不匹配、畸形或损坏的 marker 绝不被信任或消费，重复折叠相同记录是幂等的。授权仅在成功时记录，并通过现有 `tower/init` 结果/事件与一条 init 活动行审计（无新事件名、无新工具、无新配置键）；doctor 不为缺少授权记录的旧仓库新增检查。迁移方式：在主 checkout 根目录启动会话；新目录需启用 `init.autoGitInit` 后在目录中运行 `tower.repo.init({})`（`tower_script` 内）并明确批准，或先自行创建 Git 仓库与初始提交再启动 Tower。不改变状态 schema。

- **3.0.0 基线：移除显式 `repoRoot` 参数，工具契约只认会话 cwd（#277，ADR 0028）**：任何 Tower 工具/方法都不再接受、广告、文档化或读取 `repoRoot`。`repo.init` 不再要求或接受该参数，只初始化会话 cwd；所有仓库级工具只从会话 cwd 加 #274 的相等性校验解析仓库，删除 `explicitRepoRoot`、`boundRepoRoot` 选择分支与运行时 `repoRoot` 接受例外，workspace 锁绑定只作为 #274 的相等性确认。向任意工具（包括 `tower_mode`、`tower_reload`、`tower_script` 内方法与 `repo.init`）传入 `repoRoot` 都会经现有未声明顶层键检查以 `invalid-argument` 拒绝，并附带 3.0.0 迁移消息，点名该参数已移除、会话 cwd 是唯一仓库身份、必须从仓库根目录运行并省略 `repoRoot`；即使值等于 cwd 或为 `undefined` 也同样拒绝，且拒绝发生在授权、任何人类询问或任何状态/活动/看板/锁写入之前，也不会在传入路径创建任何文件。不存在替代的仓库选择参数。`tower_reload` 保留仓库可选的逃生通道（不再接受 `repoRoot`），`tower_mode` 与非 Git cwd 行为以及 #275 的人类授权流程保持不变。`repoRoot` 仅作为已存储的状态字段 `state.repoRoot`（状态 schema 仍为 v5）和 `tower/*` 事件 payload 字段存在。生成工具参考、`types/index.d.ts` 的 `DefineTool`、`InitInput` 以及 EN/ZH 工具参考、quickstart、安装升级迁移说明、README、示例与 ADR 均已同步；该基线本身未新增工具、配置键、组件、事件或错误码（最终表面见顶部）。迁移方式（含 headless 与嵌入式调用方）：从 cwd 为仓库根目录的会话或进程运行并省略 `repoRoot`；嵌入式宿主必须提供调用 agent 的会话 cwd（或 `agent.cwd`），不能再指定另一个仓库。详见 [迁移说明](docs/guide/install-upgrade-migration.md) 与 [ADR 0028](docs/adr/0028-cwd-only-workspace-identity.md)。

- **3.0.0 UI 合并：Tower Web UI 并入 `dsh-tower` 主包，新增 `ui.enabled` 与旧独立 UI 包一个次版本兼容警告（#276，M325，ADR 0005/0011/0022）**：不再存在独立的 `dsh-tower-ui` bundle/包身份、自己的 0.3.0 版本、`ui-bundle/cordis.patch.yml` 的 `tower-ui` 行、`ui-bundle/package.json`、`ui-bundle/index.js`、icon 或包级 `meta` locale；根 `client.js` 成为唯一 Client 入口，保留插件页审查策略设置区并合入全部 UI 注册/生命周期，根 manifest 的 `dsh.client` 合并 `external`（`@deepseek-ai/dsh-client-ui-primitives`）与 `inject`（conversation/tool/layout）。十个内部 UI 分块（`client.locales.js`、`client.styles.js`、`client.helpers.js`、`client.cards.js`、`client.toolview.js`、`client.denied.js`、`client.mode.js`、`client.dock.js`、`client.overlay.js`、`client.section.js`）保持内部模块身份与 namespaced 文件名，移到包根紧邻 `client.js` 以符合 DSH 的 package-local chunk 解析（`dirname(exports["./client"])`），统一以根模块 id `dsh-tower` 注册；UI locale 命名空间从 `tower-ui` 迁至 `dsh-tower` 并与设置表单词典合并，注入样式标签身份改为 `dsh-tower/*.css`，原生 0.3.0 会话面板 Tower 区段与既有工具卡片/denied 行/dock/overlay/mode chip 行为、CSS token 与无障碍契约保持不变。新增仅限 profile 的严格布尔配置键 `ui.enabled`（默认 `true`，位于新 `ui` section；该变更本身使 profile 键 69 → 70、sections 19 → 20，3.0.0-rc.1 最终为 78 个键 / 24 个 section，见顶部）：`false` 时不注册任何已渲染 Tower UI 表面或 UI 词典条目（工具卡片、composer dock、denied 行、mode chip、overlay 状态条、只读会话面板区段），但插件页审查策略表单、配置校验与全部 Host 工具/任务线/门禁/状态路径继续工作；`null`/字符串/数字等非布尔值以 `config-invalid` 拒绝而不强制转换，且该键仅限 profile（仓库 `config.json` 含 `ui` 会以 `config-invalid` 拒绝）。Host 通过 volatile 顶层 `ui` section 同步该键到 Client，可在不重挂载插件的情况下即时开关表面。可见组件行随 `tower-ui` 退役从 13 → 12（`scripts/component-surface.json`、生成组件参考、根 locale 与词表同步；`ui.enabled` 分类为带 2026-12-21 豁免的 `optional-config`，不是新组件行），`scripts/surface-baseline.json` 记录三条日期为 2026-12-21 的决策。旧 profile 若仍列出独立 `dsh-tower-ui`/`tower-ui` loader 行，doctor 新增只读 `legacy-ui-bundle` 检查在 3.0.x 一个次版本兼容窗口内发出 `warn` 并给出明确移除命令（如在该 profile 中 `pnpm remove dsh-tower-ui` 或 `dsh plugin --profile <name> remove dsh-tower-ui`，再重载 profile；3.1.0 前必须移除），Tower 绝不自动改 profile；同时根入口检测已注册的旧 `dsh-tower-ui` 模块 id 并跳过自身重复 UI 注册，确保两个包并存时表面绝不重复注册。逻辑行预算按 ADR 0011 的 2026-12-21 修订从 3,300 调至 **3,600**（该次实测 **3,471**：根 `client.js` 792 行受 800 行客户端架构上限约束，九个内部逻辑分块每文件 ≤400 行，`client.locales.js` 258 行/211 键对数据排除与数据守卫不变），`scripts/types-coverage.mjs` 与 `scripts/architecture.mjs` 把根 `client.js`/`client.*.js` 纳入原 Web Client 浏览器层规则，`scripts/domain-metrics.mjs` 统计同一客户端层；root manifest `files` 改为显式 `client.*.js` 与 `ui-bundle/README.md`，pack 清单/必需的发布文件校验同步且排除陈旧 `ui-bundle` 配置。英文与中文 README、配置/doctor/组件/表面预算/架构参考、安装升级迁移指南、CHANGELOG 与 `ui-bundle/README.md` 同步更新；包版本 **3.0.0-rc.1**。

### 变更

- **3.0.0 契约层：自动事件取代等待面（#357、#278，ADR 0025）**：移除 `tower_wait`（工具注册、输入/输出 schema、角色暴露、授权行、预算规则、取消归因、原生卡片、生成引用与文档），移除旧 `tower_inbox` 的 `minWaitMs` 与旧 `tower_spawn` 的 `wait`/`waitMs` 等待行为（对应新方法 `inbox.list`、`agent.spawn` 等）：残留参数以 `invalid-argument` 拒绝，契约层不提供 sleep、poll、watch、subscription 或通用 any-change 原语，state 中拒绝 `watches`/`watchSeq`。新增有限的系统持久自动事件目录：最终 **16** 个具名类型、来自 **9** 个来源——`job.settled`（job）；`subagent.settled`（subagent）；`review.verdict`（review）；`mission.completed`/`merged`/`blocked`/`abandoned`（mission）；`agent.inactive`/`died`（agent）；`human.answer`（human）；`plan.review.verdict`（planReview）；`scheduler.attention`（scheduler）；`tower.mission.pr-opened`/`pr-merged`/`pr-stale`/`pr-closed`（forge）。只由 persisted 关系推导收件人（任务→提交 owner；子代理→父会话；审查结论→控制塔；mission/agent 状态→相关 tower/worker；人类回答→提问者；计划/调度与 PR 通知→控制塔）；备注、任务、scope、pause、planned→active 等普通变更不发出事件。每个事件在导致它的同一 state 写入中提交为可选增量 `state.events` 行（`evt-<n>`，`eventSeq`，按来源身份键去重，保留最新 200 行）并配对恰好一条持久 inbox 通知（`noticeId`，`eventId`/`eventType`）；schema 仍为 v5，旧 state 原样加载，`watches`/`watchSeq` 被校验拒绝。写入提交并释放锁后，仅通过 `ctx.get('agents')?.get(ownerId)` 接缝做至多一次尽力唤醒：空闲属主 `followup`，忙碌属主 `steer`（不再有 `inject`，不开第二个并发回合），缺席/冷会话/未知属主/服务缺失仅保留持久通知且绝不自动恢复；没有重试循环，唤醒失败不回收已提交状态；`event.wake` 与任务 `notifiedAt` 如实记录该次尝试。所有任务终态（`completed`/`failed`/`cancelled`/`unknown`）各有恰好一条结算事件、一条通知与至多一次尽力唤醒尝试（缺席或冷会话跳过且不记标记），崩溃对账的 `unknown` 也一样。真实同步人类提问路径已接入 `human.answer`：artifact acceptance 的批准/明确拒绝记录给提问的控制塔且绝不自动接受，获批的所有权 takeover 记录给新 owner，获批的 `autoGitInit` 与新 bootstrap state 原子提交；取消、不可用及没有已记录提问者的拒绝路径不发事件。`recordHumanAnswer` 要求调用方稳定的 `answerId`，重试幂等且只追加一次事件/通知/唤醒；`markAutomaticEventWake` 仅以已提交事件行为凭据，不接收虚假的 boot 参数。`inbox.list` 为纯读（无锁、无写入、不附带确认），`inbox.ack` 写入持久的 `ackAt`/`readBy`/`readAt`；广播只按读者记录已读且绝不作为直投邮件回答；未确认直投邮件仍阻止 `mission.complete`。有界读取服务包括 `job.list`（status/kind/missionId 过滤、limit 默认 20 最大 100、offset、total、nextOffset）、`job.get`（完整有界记录，仅控制塔或任务 owner）、`inbox.list`/`inbox.ack`，均由最终 64 方法 `tower_script` facade 暴露；内部还有纯游标读取服务 `event.list`（`domain/event-views.js`、`domain/facade-contract.js` 中描述符），但 **不是** `3.0.0-rc.1` 的 `tower_script` 方法，模型通过自动 inbox 通知（带 `eventId`/`eventType`）与 `inbox.list`/`job.list`/`job.get` 读取。稳定错误码与生成参考、事件参考（EN/ZH）、工具/升级文档、表面基线、pack manifest 同步更新；包版本 **3.0.0-rc.1**。测试覆盖闭合目录、各关系路由、排除的普通变更、每个事件恰好一条通知与一次唤醒、空闲 followup/忙碌 steer/缺席仅通知、抛出隔离、重复与并发发送、崩溃对账、确认竞态、未读阻止完成、job 读取 ACL 与等待面缺失。

- **M326/M327 加固与发布准备修正（#263、#266、#267）**：
  - **forge 公开入口与失败关闭**：`PlanInput.missions[]`/`MissionInput` 及其公开 schema 声明可选 `landing:"branch"|"pr"`，单条/批量/`tower_script` 统一执行编辑性、仅塔与前置探测；已打开的 PR 可安全刷新到新 tip（fast-forward 非强制；远端领先/分叉/缺失或竞速返回同时命名双方完整 SHA 的可重试 `stale-head`；相同远端 tip 且观察未变是真正 no-op；不重复发 `tower.mission.pr-opened`，保留既有 accepted head 使未评审 B 记为 stale 直到获干净 review）。缺远端 ref 的 open PR 不再视为可 fast-forward，而是可重试 `stale-head`（`remoteSha:null`），零 push、零祖先探测、零替代 PR。纯 forge 规划问题抛出 `forge-unavailable`；混合问题仍 `invalid-argument` 且保留 forge 行与 class。PR 合并 write-ahead intent 的 revision CAS 竞态返回 `stale-base`，零 intent/写入/provider 调用。
  - **scheduler/plan-review 加固**：持久 `reviewer-spawn-failed`/`reviewer-died`/`reviewer-crash-no-record` holds；同修订摘要漂移丢弃迟到 verdict；副作用前 state 锁内 claim/revalidate 与进程内仓库动作门闸（仅保证 claim 前窗口）；`addSchedulerHold` 只复用仍活跃（`hold.at >= mission.updatedAt`）的既存 hold，避免陈旧行循环；运行中审查者对账按 state-attempt 结算映射记录 `cancelled`/`interrupted`/`died` 并保留持久 hold；所有耗尽路径共享 `exhaustedPlanReviewState` 并打开/复用唯一 `tower-plan-review` 人类决定请求；审查者只接受经 Host registry/inventory 验证的只读内置 `tower-reviewer` 及显式 `spawn.models` 别名、激活后验证真实 child 路由等于计划且不同于规划者；`needs-human`/exhausted 后 Host 运行时打开至多一个后台对话框，Revise 仅记录意见并等待显式 `mission.revisePlan`。
  - **属性测试与文档一致性**：`tests/property/config-resolution.prop.mjs` 的 `SURFACES` 表补齐 `ui`、`plan`、`scheduler`、`forge`、`landing`，覆盖全部 **25** 个顶层解析面（24 个 section 加 legacy 顶层 `section`；`allowAgentControl` 折叠入 `mode`），属性测试恢复全绿；文档中 `event.list` 暴露范围和自动事件 9 来源/16 类型计数、最终 78 键/24 section、64 方法计数已校正。证据：`tests/forge-landing-e2e.test.mjs`、`tests/forge-facade.test.mjs`、`tests/forge-public-tools.test.mjs`、`tests/property/config-resolution.prop.mjs`、`tests/plan-r424-scheduler.test.mjs`、`tests/plan-r424-review.test.mjs`、`tests/plan-r424-runtime.test.mjs`、`tests/plan-review.test.mjs`、`tests/property/plan-scheduler.prop.mjs`。

## 2.16.0（2026-12-20）

### 新增

- **roster 推理健康（#365）**：`tower_inspect({view:"roster"})` 为每条 roster 行以及非 compact 的单代理 roster 回复附加三个可选的只读字段：`health`（`working` / `retrying` / `idle` / `unknown`）、`modelRetries`（当前步骤 `llmRetry` 投影各条目中最高的 `retry`；`health` 已知时存在，`unknown` 时省略）与 `healthReason`（只在 `unknown` 时给出说明原因的有界稳定 token，绝不携带 Host 错误文本）。观测只对选中行各同步探测一次，来源是存活 Host 的 `agents` 注册表与 `sessionProjections.stateOf(agent.session, 'llmRetry')` 会话投影；不读取会话日志、转录或 base64，不启动辅助进程、定时器或轮询。存活 agent 的 `status` 是权威的：存活且 `idle` 的 agent 即使投影缺失、不可读或畸形也仍为 `idle`（可读时报告残留的 `retry`，否则 `modelRetries:0`）；存活且 `running` 的 agent 在投影查询失败或畸形时降级为省略 `modelRetries` 的 `unknown`。`agents` 缺失或不可用、句柄不存活、状态无法判定，或 running agent 的投影失败时降级为 `unknown`，绝不猜测或编造；`modelRetries` 为非负整数，`retrying` 表示当前步骤已记录过 provider 重试（不证明此刻正在退避或休眠）。字段只在读取时计算，不写 state 或活动日志，不新增配置键、状态 schema 字段、工具参数或工具；`compact:true` 与 `status` 视图形状不变，`stalled`/`progress` 仍按 #309 的 worktree 规则独立判定。证据见 `tests/model-health.test.mjs`。(#365)
- **结构化发布证据与占位符守卫（#366）**：新增 dev-only 的 `scripts/release-evidence.mjs`（含 `scripts/lib/release-evidence.mjs`、`scripts/lib/release-evidence-measure.mjs`，均不进入 npm 包，不改变运行时行为）。`--emit` 从真实的 `scripts/test-shards.mjs --summary` JSON、原始离线日志与属性测试日志生成放在受跟踪树之外的 facts JSON，拒绝非 plain-green 的 summary、失败批次、非零 cancelled/todo、算术漂移或与实时测试文件不符的计划，且从不计算或编造耗时；`--render` 输出最新 `COMPATIBILITY.md` 行所需的规范条款；`--check` 离线校验全部结构化类别（测试总数与文件数、分片批次计划、属性测试计数、打包文件数）与支撑 pin，最新 `COMPATIBILITY.md` 行 fail-closed，最新 `tests/README.md` 证据块 optional-by-presence（只核对其实际写出的数字），挂载耗时文本须逐字出现。`npm run docs:check` 同时常开占位符守卫：在最新 `COMPATIBILITY.md` 行、`CHANGELOG.md` 的 Unreleased 与最新版本段、最新 `tests/README.md` 证据块及发布指南中，拒绝未完成的大写占位标记与 `@NAME@` 模板并指出文件、行与 token；历史行/块与普通小写文字不受影响，内联代码在最新兼容行与证据块中照常扫描。证据见 `tests/release-evidence.test.mjs`、`tests/release-evidence-strict.test.mjs`。(#366)

### 变更

- **紧凑的监督读取（#368）**：`tower_inspect({view:"doctor", compact:true})` 现在返回有界摘要 `{ok, total, counts, checks}`：`total` 是完整检查行数，`counts` 按状态计数（`pass`/`warn`/`fail`/`skip` 始终存在，报告中出现的其他状态也计入，总和等于 `total`），`checks` 只列出未通过的行并完整保留原有字段（`id`、`status`、`detail`、`action` 及文案）；通过行被省略，数量即 `counts.pass`，更小的报告绝不隐藏失败或警告。单独使用 `checks:true` 仍返回不含诊断的全部检查行，二者同时给出时 compact 优先；默认的完整 doctor 报告与 `{ok, checks}` 形态不变。`tower_finding` 的 `list` 新增可选 `compact:true`：列表行只保留白名单字段 `id`、`title`、`type`、`severity`、`status`、存在时的 `missionId`/`location`、`fixCommit`、`resolvedBy` 与 fixed 时的 `fixedAt`，省略 `summary`/`details`/`suggested_fix`/`notes` 等正文与簿记元数据，同时保留 `counts`、`total`、`filtered`、`action` 与过滤条件并标出 `compact:true`；`full:true` 是默认完整行的显式写法，`compact:true` 与 `full:true` 同时给出会以 `invalid-argument` 拒绝。默认列表、按 `id` 的单条完整读取、过滤与 `limit` 均不变。证据见 `tests/compact-reads.test.mjs`。(#368)
- **PowerShell 安全的文档命令与检查（#355）**：当前文档中的带参命令改用直接 `node scripts/...` 形式（例如 `node scripts/test-shards.mjs -- --test-concurrency=1`、`node scripts/bench-tools.mjs ...`、`node scripts/perf-gate.mjs ...`），因为 Windows PowerShell 在 `npm run <script> -- --flag` 中会丢掉 `--` 分隔符，随后 npm 把 `--flag` 当作自身配置消费。仅明确点名 PowerShell 并同时给出直接 node 替代命令的陷阱示例，或明确限定 bash/CI 的说明，才可引用该 npm 写法。`npm run docs:check` 通过 `scripts/lib/doc-shell.mjs` 扫描文档树（不含 ADR）、两个 README、`CONTRIBUTING.md` 与 `tests/README.md` 的非冻结区域，拒绝任何未加限定的 `npm run <script> -- --flag` 示例（包括跨行折行的写法）并指出起始文件与行；CI 在 bash 上运行，因此无法替代这项本地守卫。证据见 `tests/docs-truth.test.mjs`。(#355)
- **受守卫的文档数值常量（#367）**：已接受的 ADR 与参考文档在引用由导出常量拥有的数值时，使用在同一行内联于正文之后的成对 `<!-- tower-const:NAME -->值<!-- /tower-const -->` 标记（标记不能位于行首，否则会成为 HTML 块并割裂段落）。`npm run docs:check` 扫描 `docs/` 下所有 Markdown 页面（含已接受 ADR 与中文镜像）、两个 README、`CONTRIBUTING.md` 与 `tests/README.md`，从被检查的树导入所属模块并逐一比较声明的数值；漂移时指出文件、行、常量、所属模块、期望值与实际值。注册表 `scripts/lib/doc-constants.mjs` 只记录常量名到模块的映射、不保存数值；未知、畸形、非数字或未闭合的标记 fail-closed，内联或围栏代码中的示例不参与检查。当前注册表守卫 12 个导出常量（DSH Go 概览上限、刷新间隔、状态条宽度、视图预算与 ADR 0019 检查点边界等），`tests/docs-truth.test.mjs` 以篡改用例证明检查不会空转；`CONTRIBUTING.md` 与 `docs/reference/testing.md` 记录了该约定。(#367)
- **契约表面不变（#365、#366、#367、#368）**：状态 schema 仍为 **v5**；注册工具仍为 **23** 个（默认挂载 **18** 个），配置面仍为 **67 个键 / 19 个 section**，可见组件仍为 **13** 个，进程内事件仍为 **26** 个，blocker 注册表仍为 **40** 个 code，工具错误码仍为 **47** 个；支持宿主 pin 移至 DSH `0.3.0-rc.4`（Node.js `>=24.9`），独立 `dsh-tower-ui` / `ui-bundle` 不变。不新增工具、配置键、section、可见组件、事件、错误码或状态字段，不改变默认工具输出形状；`health`/`modelRetries`/`healthReason` 与 compact 模式都是可选增量。`scripts/release-evidence.mjs` 及其库是 dev-only，随包发布的只是既有发布文件与重新打包的清单（`scripts/pack-manifest.txt`）。 (#365, #366, #367, #368)
- **支持宿主 pin 移至 DSH `0.3.0-rc.4`（#329）**：`scripts/support.json`、`scripts/mount-smoke/host.json`、live CI 矩阵、`DENY_INVENTORY_REVIEWED_PIN` 与重新生成的 deny 清单头、支持清单测试及当前文档同步到 `0.3.0-rc.4`（Node.js `>=24.9`）；包版本仍为 2.16.0，不改变其余契约表面。发布前已用真实 `node scripts/mount-smoke.mjs` 在 `@deepseek-ai/dsh@0.3.0-rc.4` 上验证：首次尝试在安装宿主时超时且未打包，单次重试通过，装载 18/18 个 Tower 工具、3 个 skill、4 个 preset、`/tower` 与 1 个 bundle 行；逐字输出、耗时与重试记录见 `COMPATIBILITY.md` 最新行。

### 修复

- **ADR 0023 的概览任务行上限更正为 20（#367）**：文档此前把 DSH Go 桥接快照与概览面板的任务行上限误写为 50，与导出的 `DSH_GO_SNAPSHOT_LIMIT` 和 `DSH_GO_MAX_MISSIONS`（均为 20）不符；现已更正 ADR 0023 与中英文参考页 `docs/reference/dsh-go.md`、`docs/zh/reference/dsh-go.md`，并用受守卫的 `tower-const` 标记锁定，后续导出值或文档漂移都会让 `npm run docs:check` 失败。这是文档更正，不改变运行时行为，也不声称任何 3.0 功能。 (#367)
- **性能诊断建议改用 PowerShell 安全的直接 node 形式（#355、#368，F202）**：`host/doctor-perf.js` 的运行时建议现在打印直接 `node scripts/bench-tools.mjs ...` 与 `node scripts/perf-gate.mjs ...` 命令，不再给出在 PowerShell 上会吞掉参数的 npm 形式；`tests/doctor-perf.test.mjs` 固定该建议文本。 (#355, #368)

## 2.15.0（2026-12-19）

### 新增

- **DSH Go 原生只读清单与概览界面（#360，ADR 0023，M309）**：`package.json` 新增可选的 `dshGo` 清单
  （协议 `v: 1`，`minApp: "2.1.0"`，所有可见文字均为中英双语），贡献一个输入框动作 `tower-open`
  （静态 `open` 效果，仅在 App 本地打开 `panel:tower-overview`，不调用任何 Tower 命令或处理函数）、
  一条输入框上方状态条 `tower-strip`（单行、最多 **24** 个 Unicode 码点：开启时显示本地化的状态与
  任务线计数，关闭或不可用时给出对应状态，点按打开概览面板）以及一个只读概览面板 `tower-overview`
  （放在 `session.tab` 与 `chat.panel`，显示本地化标题、任务线/进行中任务/执行中/已完成四项指标与
  最多 **20** 条最近任务线）。中文只在 App 语言以 `zh` 开头时启用，其余语言确定性地回退英文。清单
  不声明 `wants`、`assets` 或额外能力，不携带 HTML、CSS、客户端脚本或静态视图文件；原有 `dsh` Web
  声明保持不变。(#360)
- **可选 `ctx.dshGo` Host 桥接与有界只读数据源（#360，ADR 0023，M309）**：只有宿主提供 `dshGo`
  桥接时，插件才通过 `ctx.inject(['dshGo'], ...)` 注册状态条与面板的数据回调；`dshGo` 从不加入顶层
  `inject`，因此 DSH Web 与无桥接宿主的加载、注册和行为完全不变。原生界面只读取既有的只读
  `towerUi` Host 服务/投影：每次读取惰性解析 `ctx.get('towerUi')`，只用当前订阅自身的
  `scope.sessionId` 调用 `snapshot({sessionId, limit:20}, signal)`，不打开第二套状态读取器、不读取
  对话历史，也绝不写 `state.json`、活动日志、锁、roster 或模式存储。订阅建立后立即读取一次，订阅
  期间按固定约 **2 秒** 间隔重读且不与在途读取重叠，只在完整序列化载荷发生变化时发出数据；取消
  订阅或卸载插件会清除定时器、经 `AbortSignal` 中止在途读取并丢弃迟到结果。缺少 `towerUi`、快照
  被拒绝或快照畸形时一律降级为明确的不可用模型，绝不向桥接抛出异常。预算为面板数据模型
  ≤**32 KiB**、静态 v1 视图 ≤**32 KiB / 120 个组件 / 深度 8**、状态条文字 ≤**24** 个码点；不新增
  配置键、状态 schema 字段、事件或组件。证据为纯构建器测试、注入调度器与假 `towerUi` 源的 feed
  测试及假桥接生命周期测试（`tests/dsh-go-native.test.mjs`、`tests/dsh-go-native-feed.test.mjs`、
  `tests/dsh-go-native-bridge.test.mjs`）。(#360)
- **12 个 Tower 工具的原生 `dsh-go/view` 工具卡片（#360，ADR 0023，M310）**：`tower_mode`、
  `tower_init`、`tower_inspect`、`tower_plan`、`tower_spawn`、`tower_mission`、`tower_review`、
  `tower_verify`、`tower_test`、`tower_complete`、`tower_merge` 与 `tower_wait` 通过
  `output.presentationMeta(args, value)` 附加只读的原生工具卡片元数据 `{"dsh-go/view": <view>}`。
  每张卡片都是对已返回结果的纯函数、确定性、有界摘要（如模式/版本、创建或重锚状态、视图名与计数、
  任务线状态或裁决、缩写提交号、回执计数、有界缺陷 ID、等待状态与耗时），并遵守已发布协议预算：
  视图 JSON ≤**8 KiB**（8192 个 UTF-8 字节）、≤**40** 个组件节点、≤**6** 层组件深度，仅使用只读
  v1 组件（带短标题的根 `stack`、指标 `row` 与至多一个小的 `keyValue` 或 `list` 明细块），没有
  动作、按钮、选项、输入、数据绑定、HTML、CSS 或客户端代码。卡片不读取文件、环境、Tower 状态或
  日志，不修改参数或结果，也不包含指令/提示词、原始输出、git 补丁、缺陷说明或报告正文、绝对路径、
  令牌或密钥。由于 `presentationMeta(args, value)` 没有语言参数，卡片标题与指标标签使用语言无关的
  字段键、ID、布尔值、数字和短技术字面量（如 `mode`、`status`、`ok`、`mergedCommit`、`role`、
  `checks`），不在工具结果里自行生成翻译句子；文字本地化仍由清单、状态条和概览面板承担。未知、
  畸形、抛错、循环、超大或无法表示的形状不产生视图，由 App 回退到原生通用工具行，构建器故障绝不
  传播到工具调用。卡片元数据不依赖 `ctx.dshGo`、不占清单条目；DSH Web 忽略它并保持既有渲染，工具
  输出 schema、Web 渲染器与其余工具的原生通用行均不变。证据为全部 12 个选中工具的确定性夹具及
  篡改/超大/抛错/循环/Proxy 等用例（`tests/dsh-go-cards.test.mjs`），其中真实 `apply()` 与能力
  注册证明恰好 12 个（共 23 个）工具被附加卡片。(#360)
- **DSH Go 只读支持文档与有意省略项（#360，ADR 0023）**：新增已接受的 ADR 0023
  （`docs/adr/0023-dsh-go-native-read-only-adaptation.md`）与中英文参考页（`docs/reference/dsh-go.md`、
  `docs/zh/reference/dsh-go.md`），并接入 `README.md`、`README.en.md`、`docs/README.md`、
  `docs/zh/README.md`、架构概览与 `scripts/pack-manifest.txt`。页面说明清单贡献、渲染内容、原生
  工具卡片、数据来源/作用域/刷新与预算，并明确列出 2.15.0 的只读范围与有意省略项：不移植原生设置
  或任何写操作/模式切换，不渲染被拒绝工具行、临时悬浮层或 toast、回合脚注、消息/会话动作与输入框
  工具；这些操作仍以 Host 工具/配置和 DSH Web 界面为权威。(#360)

### 变更

- **契约表面与支持 pin 不变（#360）**：状态 schema 仍为 **v5**，注册工具数仍为 **23**（默认挂载
  **18**），配置面仍为 **67 个键 / 19 个 section**，可见组件仍为 **13**，进程内事件仍为 **26**，
  blocker 注册表仍为 **40** 个 code，错误码注册表仍为 **47** 个。不新增工具、配置键、组件、section、
  事件或错误码；`dshGo` 清单与 `ctx.dshGo` 桥接都是可选增量，不改变工具输出 schema 或 Web 渲染，
  不改变独立 `ui-bundle`/`dsh-tower-ui` 版本，也不改变支持宿主 pin（DSH `0.3.0-rc.2`，Node.js
  `>=24.9`）。 (#360)
- **只读适配的验证边界**：2.15.0 的验收是已发布 DSH Go 协议/manifest 与 view schema 校验、确定性
  构建器测试、假桥接/假调度器/假 `towerUi` 测试，以及普通 DSH 桌面 mount smoke 与离线测试套件；
  协议/schema 与假桥接验收已通过，实测的运行证据记录在 `COMPATIBILITY.md` 的最新行。**真实 DSH Go
  2.1.0 上的渲染与交互验证仍待完成（pending）**：本地没有可用的 DSH Go 2.1.0 运行时，本次发布不
  声称、也不得被引用为已在真实 DSH Go 2.1.0 上实测；实机证据须待有该宿主时单独观察并记录。 (#360)

## 2.14.0（2026-12-19）

### 新增

- **工作上下文恢复、检查点与幂等尝试（#264 阶段一，ADR 0019）**：`tower_spawn` 新增三个可选增量输入，
  全部省略时保持原有的 `fresh` 冷启动与结果字节不变。`context:"worker:<roster-name>"` 只接受同一
  mission、分支 worktree 的 build 形状（build/artifact）mission 上一个**已停止**的 Tower 属主
  worker 行；reviewer、survey、其它角色/形状、跨 mission、运行中/active/保留、`retired`/被取代及
  未知目标在任何写入前被拒绝（`invalid-argument`/`invalid-transition`），被取代的旧子代理绝不被唤醒，
  应改用该 mission 当前属主 worker 行或 `fresh`。`environment:"auto" | "reuse" | "recreate"`
  （默认 `auto`）只能与 `worker:<name>` 同用，与 `fresh`/`tower` 同用或显式指定时以
  `invalid-argument` 拒绝且不写入。`auto` 仅在复用谓词证明已记录环境仍有效时原地恢复：目标行为该
  mission 已停止的 worker、目录是仍是本仓库注册 worktree 的真实目录、所有权/真实路径与分支匹配且未
  detached、roster 的 `cwd`/`branch` 与 mission 一致、目录观察权威地报告子代理未运行、没有仍打开的旧
  attempt，且 HEAD 是完整提交并自前一 attempt 记录末端（`lastTip ?? startTip`）下降；脏文件与未跟踪
  文件允许并原地保留。原地恢复通过恰好一次受保护的 `sendMessage(exec.agent, target.agentId,
  [briefing], {signal})`（与 `tower_send(wake:true)` 相同的已安装消息驱动路径）完成，保留原
  roster 行/`agentId`，记录新的 attempt/turn/generation，并把先前结果保存为 `previousOutcome` 等
  字段；它在投递时返回（`resumed:true`、`environment:"reused"`，`wait:true` 报告
  `waitUnsupported:true`），后续由完成/看门狗、中断或死亡写入者关闭新 attempt。`sendMessage` 未投递
  时该行保持 `failed`（绝不 active），新 attempt 以分类后的原因、`resumable` 与 `remedy` 关闭，调用者
  需用**新**令牌再发起一次显式调用。环境缺失、失效、属于他人或无法验证时绝不唤醒旧子代理：`auto`
  与显式 `recreate` 会选择最新检查点中 `tip` 为可取回完整提交且是前一 attempt 记录末端祖先（或相等）
  的检查点，将旧行退休（保留 `previousOutcome`），在**新的**分支/worktree（`<branch>-r2`、`-r3`…，
  绝不覆盖或接管旧 checkout/分支）上于该检查点末端启动全新 worker，并附上有界（≤6000 字符）检查点
  简报：检查点 id/序号/末端、任务快照计数、最多 20 条未完成任务、上次 worker 报告/残差摘录（≤1200
  字符）与 `git diff --stat`（≤1200 字符），明确说明未复制任何 transcript 且新 checkout 不含旧
  checkout 的未提交改动；没有有效检查点时以 `no-valid-checkpoint`（`resumable:false`）拒绝并给出记录
  检查点或改用 `context:"fresh"` 的补救，绝不静默回退。显式 `reuse` 在环境无效时拒绝，不回退且不
  写入。检查点持久化在 schema **v5** 的可选 `mission.checkpoints`，每项
  `{id, seq, at, tip, tasks, note, source, attemptId?, rosterName?}`：`id` 为单调且不复用的
  `ckpt-<missionId>-<seq>`，`source` 为 `explicit` 或 `task_done`。塔属主通过新增的仅塔可用的单
  mission 形式 `tower_mission({id, checkpoint:{note?}})` 显式记录当前分支末端与任务快照（worker/
  reviewer 得到 `not-authorized`，批量形式拒绝，无有效分支/提交末端时干净拒绝）；`task_done`（单个
  及原子批量形式）自动在同一状态修订中记录检查点，备注为 `task done: <text>`，没有有效分支/提交末端时
  任务仍完成、不写入伪造 sha，并追加一条 `checkpoint skipped after task_done: …` 活动行。每个 mission
  最多保留 **24** 条 / **32,768 个 UTF-8 字节**，超出时先裁最旧条目；每个任务快照最多 **40** 条任务，
  文本裁剪到 **160** 字符，备注 ≤**500** 字符；`mission.checkpointSeq` 记录最后分配的序号。
  检查点来源只指向 mission 的 **worker** attempt/roster 行（当前 worker 属主，否则最新非退休 worker
  行），reviewer attempt 即使更新也绝不会被选中；无 worker attempt 时省略来源且不移动 `lastTip`。
  `lastTip` 只在检查点末端自该 attempt 已记录末端下降时，通过状态锁内的比较并交换推进；迟到的较旧
  检查点仍会被追加，但绝不回退 `lastTip`，有效候选选择也优先采用最前进的有效祖先末端，而不是序号
  更高但较旧的末端。survey 不携带检查点。`tower_inspect` 在单 mission 的 `status` 详情以
  `detail.mission.checkpoints` 与 `detail.checkpoints`（有界、最旧在前）显示检查点，不增加 dashboard
  行体积；attempt 投影包含 `requestId`、`environment`、`context`、`checkpointId`、`resumeOf`、
  `priorCause`、`priorResumable`、`startTip`、`lastTip` 与 `tip`，按 agent 的 roster/status 行
  暴露 `environment`、`context`、`checkpointId`、`resumeOf`、`lastAttemptId` 与先前结果字段。
  `attemptId` 是可选调用方幂等令牌：1–120 个字符，取自 `[A-Za-z0-9._:-]` 且以字母数字开头；存于
  attempt 的 `requestId`（区别于 Tower 生成的 `attempt-<uuid>` `attemptId`）。第一次持久 attempt
  写入在状态锁内原子消费该令牌，同一令牌跨所有 mission/roster 名称至多启动/激活一个 worker；重试
  同一令牌（或把它用于不同 mission/目标）以确定的 `invalid-transition`
  （`details.reason:"duplicate-attempt-token"`、`details.existing`、`details.attemptId`，以及
  `details.mismatch` 或补救说明）拒绝，绝不进行第二次激活或 `sendMessage`。已消费令牌同时镜像到
  schema v5 可选的持久根索引 `state.attemptTokens`
  （`{requestId, attemptId, missionId, rosterName, environment, context, agentId, state}`）；普通
  `state.attempts` 台账仍只保留最新 500 条已结束记录，但该索引**刻意永不裁剪**，所以所属 attempt
  行被裁掉后旧令牌仍会被确定性拒绝。在第一次 attempt 写入之前就被拒绝的调用（校验错误、写入前的
  环境/停止状态拒绝）不消费任何令牌。该能力的证据为本仓库真实临时 Git 仓库与假 Host 目录/激活/
  `sendMessage` 服务的单元与集成测试（`tests/spawn-context.test.mjs` 及 `tests/briefing.test.mjs`
  的新增用例）；本次发布没有在真实已安装宿主上执行恢复/重建探测。已安装 DSH `0.3.0-rc.4` 的静态
  核对（M302）表明原生托管 API 没有 fork/resume/source/seed 参数，因此 Tower 只承诺上述消息驱动的
  命名已停止子代理原地恢复与检查点引导的新建，不声称克隆或继承原 transcript。(#264)
- **有界 Tower 编写摘要 `context:"tower"`（#264 阶段二，ADR 0019）**：`tower_spawn` 新增
  `context:"tower"`，启动一个**新** worker，并从既有 `instructions` 输入取得唯一且有界的
  Tower 编写摘要；没有第二个摘要字段，也不调用任何 transcript/fork API。此时 `instructions` 为
  必填、非空白，且最多 **8,000 个 Unicode 字符**（按码点计，`summaryChars` 报告同一计数）；缺失、
  非字符串、仅空白或超长在任何预检、预留、attempt 或写入之前以 `invalid-argument` 拒绝，携带
  `details.reason:"tower-summary-missing"|"tower-summary-invalid"|"tower-summary-blank"|
  "tower-summary-too-long"`、`field:"instructions"`、`length` 与 `max:8000` 并附 `nextAction`。
  reviewer/survey 角色与形状、`op:"takeover"` 及显式 `environment` 同样在写入前拒绝，被拒调用不改变
  状态修订、roster 行、attempt、属主 generation 或子代理激活。有效调用只走普通 fresh 冷启动路径：
  配置新 checkout，并以 `worker` preset 调用一次 `subagents.startActivation`，带着通常的 worker 协议；
  绝不调用 `sendMessage`/唤醒，不恢复、复用或附着旧子代理，也不读取 Tower 或 worker 的会话日志。简报
  保留仓库、mission、worktree 与规则段，新增一个专用 **Tower-authored context summary** 段，其标题
  说明这是 Tower 编写的有界摘要、**不是旧 transcript**、也不是 fork 或继承的会话；摘要正文即
  `instructions` 原文，且不会作为 `Extra tower instructions` 重复出现（该块只留给 `fresh` 与
  `worker:<name>`）。摘要中省略的决定不会到达 worker。spawn 结果、roster 行与 attempt 记录
  `context:"tower"`、`environment:"fresh"`、`summarySource:"tower"` 与 `summaryChars:<N>`，持久
  attempt 令牌行与 spawn 活动行也携带相同来源与长度；摘要正文本身绝不写入状态。`attemptId` 适用同一
  幂等规则：重复令牌不再激活。状态 schema 仍为 v5，`summarySource`/`summaryChars` 是经过状态语义
  校验的可选增量 attempt/roster/token 来源字段（`summarySource:"tower"` 仅可配 `context:"tower"`，
  `summaryChars` 为 1–8,000 的整数）。证据为真实注册工具/真实临时仓库与假 Host 的离线单元及集成
  测试（`tests/spawn-context.test.mjs`、`tests/briefing.test.mjs`），没有实机调用记录。(#264)
- **只读 `towerUi` 会话投影与 Gateway Remote（#269，ADR 0022，M306）**：Host 入口在 `apply`
  的 effect 内提供只读 Cordis 服务 `towerUi`；它是投影而非工具，不注册任何工具、提示词、事件、配置键、
  错误码、状态字段或活动记录。已安装 DSH `0.3.0-rc.4` 的 Typert Gateway 通过通用 SRC 路径发现它：
  服务实例冻结 `typertRemote` `{service, serviceKey:"towerUi", namespace:"towerUi"}`，类原型携带冻结
  的 `"@deepseek-ai/dsh-typert-protocol/remote-methods"` 描述符，两个方法 `snapshot` 与
  `taskDetail` 各自声明冻结的 `resources` reader 映射 `{towerUi: <返回空列表的冻结函数>}`；Gateway
  把空 reader 列表视为无效资源，在任何 `remoteAccess` 策略判定之前以 `remote-access/denied` 原因
  `resource-invalid` 拒绝非属主 Peer，属主 Peer 跳过资源解析而被允许（若完全不声明 reader 会回退到
  全局资源并由策略决定，因此必须声明 reader 才能保证仅属主）。客户端通过仅属主的 `/api` 通道调用
  `towerUi/snapshot` 与 `towerUi/taskDetail`，收到 Gateway 信封 `{ok:true, value}` 或
  `{ok:false, error}`；`signal` 是 Gateway 注入的最后一个 Host 参数，从不是线上字段。`snapshot` 以
  `limit`（默认 **40**，接受 1–100，越界/类型错误以 `invalid-argument` 拒绝）分页返回
  `{active:true, available:true, revision, totals:{missions,done,open,inProgress,executing}, missions:
  [{id,title,kind,status,execution,owner,tasks:{total,done,open,dropped,inProgress},updatedAt}],
  nextCursor, cursorReset?}`：任务行按 `updatedAt` 降序、`id` 升序的稳定顺序；`totals` 始终是工作区
  全量（不限于当前页），`inProgress` 从 `open` 中单列且不计入 `open`；`nextCursor` 是绑定会话与
  仓库状态文件的不透明游标，跨会话/跨仓库复用或格式错误以 `invalid-argument` 拒绝，同一修订继续分页
  无缺口/重复，若期间状态修订改变则以新修订第一页加 `cursorReset:true` 响应。`taskDetail`
  （`{sessionId, missionId, taskIndex?}`）只查实时 `state.missions`，按需展开 mission（`scope` 与
  `blockers` 各最多 **20** 条、带总数与 `truncated`；任务最多 **200** 行并带 `tasksTruncated`，按原始
  0 起 `index`）或单个任务；所有投影字符串按 Unicode 码点裁剪到最多 **500** 字符并以 `…` 结尾、
  绝不拆开代理对。返回字段只包含上述真实契约：当前状态模型没有逐任务时间戳、证据、检查或 blocker
  原因字段，因此投影绝不编造 `evidence`/`checks`/`testRuns`/`notes`/`reviews` 等字段；归档与历史
  从不读取，未知/归档 mission 返回 `mission:null`。会话门通过惰性 `ctx.get('agents')?.get(sessionId)`
  与 Tower 模式检查决定可用性：模式关闭或会话不可用时返回 `active:false, available:false` 及
  `reason:"mode-off"|"session-unavailable"`，且不读取状态；缺少状态文件时如实返回空投影（修订 0），
  从不创建目录、状态或锁；损坏或撕裂的状态读取显式失败并丢弃缓存条目。缓存是以状态文件路径为键、
  最多 **16** 个文件的有界 LRU，命中要求 stat 签名一致，未命中在读取前后各取一次签名，只有两次一致
  才缓存；缓存文档深度冻结，每次响应都是新的纯 JSON 安全对象（缺失可选值为 `null`）。调用感知
  `signal`，已中止或中途中止以 `cancelled` 拒绝；`dispose()` 取消生命周期、清空缓存并让在途/后续
  调用以 `cancelled` 拒绝；HMR/卸载撤回 Cordis 提供并释放服务，没有 `ctx.provide` 的 Host 静默跳过，
  只有既有冲突提供才告警跳过，均不影响插件应用与 Tower 工具。类型声明见 `types/index.d.ts` 的
  `TowerUi*`。证据为经真实投影域与假 Gateway/Host 驱动的离线测试
  （`tests/tower-ui-projection.test.mjs`、`tests/tower-ui-service.test.mjs`）。发布负责人另外在真实
  已安装的 Desktop DSH `0.3.0-rc.4` 上以 HMR 加载合并候选 `8bcbf3e` 后，在 Web 外壳的原生会话
  面板中打开了 Tower 区段并展开 M307 详情，确认只读 Gateway 通道驱动了区段显示（见 COMPATIBILITY）。(#269)
- **原生会话面板内的 Tower 区段与独立 UI bundle 0.3.0（#269，ADR 0022，M307）**：可选且私有的独立
  Client bundle `dsh-tower-ui` 由 **0.2.2** 升至 **0.3.0**，在原生 0.3.0 会话面板卡片**内部**新增
  Tower 区段，而不是替换、克隆或 fork 原生卡片。它只向 `conversation.session.panel.section`
  （list/session）注册一个 `id:"tower"`、`order:150`、`locale:"tower-ui"` 的条目，以及向带键
  `conversation.session.panel.section.actions`（key `tower`）注册尾部进度内容；不注册
  `conversation.chat.aside`、Environment 行、活动行或除既有表面外的 toolview。可见性以 Host 探针为
  准：每个挂载区段与 actions 共享按 `sessionId` 的控制器，首次有界 `towerUi/snapshot` 请求即模式检查，
  模式关闭或会话不可用时两个组件都返回 `null`、清空正文、取消计时器并不再请求，原生面板保持纯原生
  状态与布局；同一面板保持打开期间切换模式只会在区段重新挂载（重新打开面板或刷新页面）时被察觉。
  原生面板头部是唯一的全局折叠控制：区段沿用原生 `DisclosureRow` 一行一个 mission/任务，带有原生
  键盘 Enter/Space 与 `aria-expanded`，不添加第二个标题卡、标题壳或切换按钮；已安装原生语义在折叠
  时隐藏已挂载正文且使其不可聚焦。数据路径仅只读调用
  `connection.rpc.call('/api', 'towerUi/snapshot', {args:{request}}, signal)` 与 `towerUi/taskDetail`，
  并惰性解析 `ctx.get('connection')`；新区块没有状态/活动/锁写入、工具调用、`localStorage`/
  `sessionStorage`/cookie、`fetch`、WebSocket 或额外 DOM 写入（整个 bundle 唯一的 DOM 写入仍是既有的
  受保护 style 标签注入）。加载、空（有活动快照但无 mission，头部仍显全量 totals）、错误（本地化
  错误加重试，绝不渲染原始 Host/RPC 错误文本、代码或路径）、不可用与陈旧状态均有本地化呈现：陈旧
  只在已有较早实时投影数据时一次刷新失败发生，保留旧行并明确标注已过时，下一次成功刷新即清除，
  绝不把陈旧数据称为实时；没有实现历史推导的回退快照。轮询是单飞递归 `setTimeout`，间隔 **1,500
  ms**，只有当前一次 snapshot 完成后才安排下一次；每个挂载生命周期一个 `AbortController`，卸载时
  中止、清计时器并忽略迟到结算。分页使用 `limit:40` 与 `nextCursor` 本地化“加载更多”按钮，按 mission
  id 去重；`cursorReset:true` 或修订改变时用新修订第一页替换列表并清理消失节点的展开状态。mission
  与任务详情仅在首次展开时按需加载并按修订缓存，只显示投影真实字段（含诚实的“未记录备注”文案）。
  展开状态只存在于控制器内存（按 mission id 与 `(missionId, taskIndex)`），不写入任何浏览器存储；
  折叠 mission 保留任务展开与详情缓存，同修订实时更新保留缓存，新修订清除详情缓存只为仍展开的节点
  重新取数，新出现节点从折叠开始，页面刷新全部重置。可见文本、按钮与 aria-label 全部来自
  `tower-ui` 的 EN/ZH 词典（目录 **211** 个键对，`client.locales.js` 258 行，en/zh 键集一致）。
  bundle 文件列表从 9 个 chunk 增至 **10** 个，新增 `ui-bundle/client.section.js`（377 行）；在属主
  批准的 2026-12-18 #269 修订（ADR 0011 同日修正案）下逻辑行数上限从 2,600 升至 **3,300**，实测逻辑
  总计 **3,073** 行，每个 `.js` 文件（含 `client.locales.js`）仍 ≤**400** 行，1,782 行下限、locale
  数据守卫（133–260 键对、值 ≤240 字符、无可执行结构）与独立 bundle 均不变；#276（合并进主 bundle）
  仍搁置且未启用。没有新增配置键或功能开关，区段由该会话的 Tower 模式开启决定。证据为经伪造模块
  加载器、有状态假 hooks、假计时器、假原语与录制连接驱动的离线渲染测试（`tests/ui-bundle.test.mjs`
  新增用例及预算负向变异证明）。发布负责人另外从合并候选 `8bcbf3e` 打包安装并在已安装的 Desktop
  DSH `0.3.0-rc.4` 真实 Web 外壳中检查了原生面板区段显示与 mission 展开（见 COMPATIBILITY）；
  像素级几何验收、折叠/键盘、分页与任务详情的实机交互仍未逐项演练。(#269)

### 变更

- **契约表面、schema 与生成参考（#264、#269）**：`tower_spawn` 输入新增可选 `context`、`environment`
  与 `attemptId` 并更新描述；`tower_mission` 新增仅塔可用的单 mission 形式 `checkpoint:{note?}`。
  注册工具数仍为 **23**（默认挂载 **18**），配置面仍为 **67 个键 / 19 个 section**，可见组件仍为
  **13**，进程内事件仍为 **26**，blocker 注册表仍为 **40** 个 code，错误码注册表仍为 **47** 个
  （其中 43 个带 next action），状态 schema 仍为 **v5**：不新增工具、配置键、组件、section、事件或
  错误码。新增状态字段均为可选增量：mission 的 `checkpoints`/`checkpointSeq`；attempt 的
  `requestId`、`environment`、`context`、`summarySource`、`summaryChars`、`resumeOf`、
  `priorCause`、`priorResumable`、`startTip`、`lastTip`；roster 行的
  `environment`、`context`、`lastAttemptId`、`resumeOf`、`checkpointId`、`previousOutcome` 等来源与
  先前结果字段；以及根 `attemptTokens` 索引。旧状态文档无需迁移并按原样加载。`types/index.d.ts`
  与生成的 tools/types/shapes 等参考同步重新生成；profile 输入 schema 字节变化已记录在
  `scripts/surface-baseline.json` 的日期决策、`docs/reference/surface-budget.md`、生成的 tools 参考
  以及同步的 `README.md`/`README.en.md` 中并重钉基线：默认宿主准入表面 `host:active` 现为
  **40,616 B / 15 tools**，全开构建表面 **54,605 B / 23 tools**，`preset:worker` **27,931 B / 7**，
  `preset:survey` 与 `preset:survey-sandbox` 各 **24,294 B / 5**，`preset:reviewer` 保持
  **13,948 B / 6**。`scripts/pack-manifest.txt` 纳入新增的运行时与文档文件；独立 UI bundle 版本为
  **0.3.0**、十个 chunk。 (#264, #269)
- **ADR 与运维文档实现记录（#264、#269）**：ADR 0019 记录阶段一与阶段二在已安装 DSH `0.3.0-rc.4`
  上的静态实现证据（原生托管 API 无 fork/resume 原语；Tower 采用消息驱动的命名已停止子代理恢复与
  检查点引导的新建，绝不声称原生 transcript 克隆）；ADR 0011 增加 2026-12-18 #269 属主批准的
  3,300 行上限与单新增 chunk 修正案及实测表格；ADR 0022 记录原生扩展点、头部折叠、只读数据路径、
  生命周期与未实机验证范围；`docs/operations/runbook.md` 新增“从检查点恢复或重建已停止 worker”操作
  段；`docs/reference/tools.md` 及中文参考同步新增 `towerUi`、`tower_spawn` 上下文与 `tower_mission`
  检查点契约。 (#264, #269)

### 修复

- **取消记录回归测试的接缝随 #264 重构更新（仅测试）**：`tests/cancel-record.test.mjs` 中
  `#285` 的 `phase:"roster"` 注入原先按调用栈文本 `tools/spawn.js:114` 识别处理器自己的 roster
  读取；#264 把该读取移入 `app/spawn-flow.js` 的 `dispatchSpawnInQueue` 后该行号指向退避检查，
  注入不再触发，真实取消因而未被断言。发布准备只把这一测试接缝的调用栈谓词改为
  `app/spawn-flow.js:47`（不改任何生产代码与断言）；该文件单独重跑 23 项全部通过，证明生产取消
  记录行为未回归。 (#264)
- **`towerUi` 类型注释与实现对齐（N391.1）**：`types/index.d.ts` 中 `TowerUiService` 的文档注释此前
  写成“owner-only, no resources are declared for non-owner peers”，与实际交付机制不符。现已改为
  真实机制：两个远程方法声明冻结的 `resources` reader 映射，其 reader 刻意返回空列表，Gateway 据此
  在任何 `remoteAccess` 策略之前以 `remote-access/denied` 原因 `resource-invalid` 拒绝非属主；
  属主 Peer 跳过资源解析而被允许。仅文档注释变更，类型表面与运行时行为不变。 (#269)

## 2.13.0（2026-12-18）

### 新增

- **持久任务台账与可选异步 `tower_merge`（#259，ADR 0013）**：`tower_merge` 新增可选布尔参数
  `async`（默认 `false`）。缺省或为 `false` 时仍走原有的同步路径，返回与之前相同的结果字节；
  非布尔值在写入任何任务行之前以 `invalid-argument` 拒绝。`async:true` 在受理前完整执行既有授权与
  校验（仅 tower 可合并、`timeoutMs` 与 `record` 校验、无 worktree 的 `branch-missing` 等），
  随后返回受理句柄 `{accepted:true, job:{id:"job-<n>", kind:"merge", status:"running", missionId,
  requestedAt}, deduplicated, nextAction}`（没有 `ok` 字段），并在新的分离 async-local 帧中用自己的
  Tower 实例、独立的 AbortController 与同一合并管线在后台运行。`state.json` 在 schema **v5** 下新增
  可选根字段 `jobs` 与 `jobSeq`，旧状态无需迁移；`jobSeq` 单调递增，`job-<n>` 永不复用。任务行记录
  `kind`（`merge|verify|test|complete`）、`status`（`running|completed|failed|cancelled|unknown`）、
  `missionId`、捕获的提交者 `agentId`/`agentName`、输入摘要 `inputDigest`、`requestedAt`/`startedAt`/
  `settledAt`、`host:{pid,boot}`、`result`、`error`、`noticeId` 与 `notifiedAt`；每个仓库只保留最新
  100 条终态或 `unknown` 行，`running` 行从不裁剪；结果与错误摘要各限制在 8 KiB 内，超限以确定性的
  `… [truncated]` 标记截断，完整证据仍留在合并记录与 mission 记录中，不复制到台账。`(kind, missionId,
  inputDigest)` 是幂等键（摘要为剔除 `async`、`repoRoot`、`full`、`signal` 后实质输入的规范 JSON
  sha256）：同一键在任务仍 `running` 时返回该任务并带 `deduplicated:true`，不重复启动；已结算的
  匹配行不阻止新调用，新调用取得下一个 id。每个仓库最多允许一个活动 `merge` 任务，`verify`/`test`/
  `complete` 三类合计每个 mission 最多一个活动任务；活动期间的其它异步键或类型，以及持有者存在时的
  同步 `tower_merge`（合并任务活动）或 `tower_verify`/`tower_test`/`tower_complete`（仓库代码任务
  持有该 mission），均以新编目的 `job-active` 错误拒绝，消息与 `details.holder` 点名持有者；任务不
  排队。没有持有者时同步调用的行为与之前完全相同。 (#259)
- **后台 `tower_verify`、`tower_test` 与 `tower_complete` 及其取消边界（#260，ADR 0013）**：
  `tower_verify`、`tower_test`、`tower_complete` 也接受可选的 `async` 布尔参数（默认 `false`），
  受理前照旧完成各自授权、mission 参与、封闭白名单与路径规则、超时边界、worktree 检查、
  `tower-tests` 组件开关与 `towerDiscovery` 校验（禁用/未配置仍返回同步的 `configured:false`
  载荷且不建行），以及 `checkCompletion` 的完整准入（拒绝抛既有错误且不建行）。`async:true` 共享
  与 `tower_merge` 相同的受理句柄、台账、幂等与单飞规则，在后台复用同一条既有管线：`verify` 逐项
  运行全部白名单检查（失败/超时/出错/不可用/inconclusive/非红检查不阻止后续检查），全部通过才结算
  `completed` 且 `ok:true`，否则 `failed` 并带 `tests-failed`；`test` 保持“零测试为 inconclusive
  而非通过”的规则，按实际配置与结论结算 `completed` 或 `failed`；`complete` 保留准入→发现→再次
  准入并在结算事务写入的顺序。按属主决定，**`merge` 任务不绑定提交回合的信号，提交回合被中断也
  继续运行**（由合并超时与已记录的 merge intent 约束）；**`verify`/`test`/`complete` 任务随提交
  回合取消**：受理后工具把该调用的 `exec.signal` 链接到后台控制器，回合中止会终止正在运行的子进程，
  并在显式边界处以首次胜出结算为 `cancelled`、`error.code:"cancelled"`、`result:null`，写一条
  `tower-jobs` 通知且不唤醒。取消只在边界生效，不改写已经落地的事实：终止前不再启动新命令、新回执
  或红证明写入；已经提交（包括与中止竞态但在途落地）的回执/红证明仍是 `mission.testRuns`/
  `mission.redProofs` 中的真实证据且不回滚。若被中止的是最后一个写入且它已落地，任务按实际结果结算
  `completed`/`failed`；否则结算 `cancelled`，点名已落地回执，绝不声称通过。`tower_complete` 的
  关联信号贯穿其 state-lock 等待与写入前边界：完成状态尚未持久落地时取消不写完成报告、mission
  保持 active；一旦完成写入已落地，即使在写入期间或之后收到中止，仍结算真实的 `completed`、写
  `completed` 通知并照常唤醒。后台失败（例如门禁 `stale-base`、合并/钩子失败、未通过的 verify
  检查、失败或 inconclusive 的 test discovery、被拒绝的 complete 准入或抛出的已编目错误）结算为
  `failed`、`result:null`，在 `error.code` 保留底层已编目 code 与消息，不成为工具调用错误；失败或
  取消均不改变 mission 状态。 (#260)
- **持久结算通知与尽力而为的属主唤醒（#262，ADR 0013）**：后台任务只通过一个首次胜出的 state
  锁事务结算：只有 `running` 能进入一个终态，写入有界的 `result` 或 `error`，并由合成发送者
  `tower-jobs` 经既有消息存储向受理时捕获的提交属主（根会话为 `tower`，子代理为其 roster 地址）
  追加恰好一条持久通知，其 id 存为 `noticeId`；终态事务本身不唤醒任何人，`notifiedAt` 留为
  `null`。迟到或重复结算不能覆盖终态行或追加第二条通知；通知存储失败时终态行仍持久保留且
  `noticeId:null`。通知是持久信号，在 `tower_inbox` 中可见，沿用既有未读计数与确认规则，未读通知
  仍阻止 `tower_complete`。仅在该终态事务提交**并且** Tower state 锁释放之后，执行首次胜出结算的
  后台运行器才对真实的终态 `completed` 或 `failed` 做一次尽力而为的唤醒交接；`cancelled`（含回合
  中止取消）、`unknown`、崩溃/reload 对账、重复或迟到结算、teardown、通知存储失败，以及结算在途时
  已释放的运行器都不唤醒。受理时捕获的 `agentId`（Host Agent/Session id）与 `agentName` 在结算时
  重新解析：只通过已安装 Host 的可选惰性接缝 `ctx.get('agents')?.get(ownerId)` 查找同一属主，不
  新增注入依赖、不广播、不代理缺失的子代理、不伪造发送者。属主存活且状态为 `idle` 时调用
  `owner.followup(message)` 启动一个新回合；其它任何存活状态调用 `owner.inject(message)` 作为当前
  回合的下一步输入，不开启新回合。唤醒消息是来源 `{kind:"tower-jobs", form:"notice", summary}` 的
  `UserMessage`，正文只点名任务 id、类型、`completed`/`failed` 状态、mission id 与通知 id。唤醒
  调用在所有 Tower 锁之外进行，读取状态或调用时的抛出被收容为 `skipped`/`wake-threw` 的内存诊断，
  不使任务失败；没有重试队列、重试计数、新配置键、新事件或任务查询界面。只有实际调用了
  `followup` 或 `inject`（包括调用抛出）后，才以一次短暂的尽力而为第二事务把 `notifiedAt` 写成
  尝试时间戳；它只证明尝试过，不证明新回合已开始、消息被接纳或模型已回复，跳过查找、取消、对账
  与 teardown 行保持 `null`。属主不再存活时（冷会话、DSH 退出、HMR reload、会话关闭或子代理自然
  释放），持久 inbox 通知等待下一次回合，不恢复冷会话。**实机验证范围：** 发布负责人在真实已安装
  的 Desktop DSH `0.3.0-rc.3` 上对候选提交 `e2f6824` 记录的 go/no-go 为 **GO（仅限所观测的空闲根
  会话合并完成路径）**：根会话提交 `tower_merge({missionId:"M299", async:true})` 得到受理的
  `job-1`（`running`，无 `ok`），根回合 376 于 `2026-12-18T02:51:32.964Z` 正常结束；任务于
  `02:52:13.485Z` 结算 `completed` 并将 M299 合并为 `62cb05c15c9d1b40fd570baaf3fa0cae5ba6cf6b`，
  留下持久 `tower-jobs` 通知 `msg-206`，随后记录 `notifiedAt`；根会话在没有人工输入的情况下于
  `02:52:13.591Z` 自动启动回合 377，`02:52:13.727Z` 的 `user/message` 来源为
  `{kind:"tower-jobs", form:"notice", summary:"job job-1 completed (merge) for mission M299; notice
  msg-206"}`。该实机观测没有覆盖繁忙属主的 `inject`、失败任务的唤醒、实机的取消/`unknown`/
  reload 对账、HMR/disposal 或无属主冷路径；这些由 fake-Host 单元测试、真实异步工具集成测试或
  原因核对的静态覆盖证明，不能读作实机已验证。 (#262)
- **#272 门禁的 2.13.0 实测证据档案**：新增 `docs/operations/jobs-2.13.0-evidence.md`，在共享
  Windows 宿主（Node `v25.8.1`）上以进程内 Node 驱动仓库真实已注册 handler 与
  `diagnostics.timing` 信封，对四条同步慢尾路径各测 20 次（无丢弃样本，慢 fixture 为刻意构造）。
  **完全优化（fully-optimized）结论**：四条路径的同步 p95 都越过 `>120,000 ms` 这一条腿，实测
  分别为 merge `135356 ms`、verify `140290 ms`、test `141063 ms`、complete `175201 ms`；merge
  仅在刻意强制争用下另外越过 git-mutex 等待 `>60,000 ms` 的腿（4/20=20%，成功合并中 0/16，
  基线 0/5）。**接近声明截止时间（`>5%`）的腿在所有四条路径上均未越过：每项 0/20（0%）**，
  最大声明截止时间占比为 complete 的 8.85%。日常快基线（N=5，不作门禁评分）的 p95 为
  merge `3927 ms`、verify `4649 ms`、test `6978 ms`、complete `7965 ms`，因此该证据不能被读作
  “所有合并/测试都慢”。它证明外部钩子/测试运行的实际墙钟使慢尾同步调用长期占住调用者回合，而
  Tower 自身开销已无可同步削减，从而在实测的 p95 腿上满足门禁条件且不需要所有者豁免；它不衡量
  生产频率、不是针对已安装 Host 的测量，也不证明唤醒机制或实机行为。 (#272)

### 变更

- **契约表面、错误码与生成参考（#259、#260、#262）**：`tower_merge`、`tower_verify`、
  `tower_test`、`tower_complete` 的输入 schema 新增可选布尔 `async` 并更新描述，输出 schema 新增
  受理句柄分支；`types/index.d.ts` 与生成的 tools/types/shapes 参考同步。注册工具数仍为 **23**，
  配置面仍为 **67 个键 / 19 个 section**，可见组件仍为 **13**，进程内事件仍为 **26**，blocker
  注册表仍为 **40** 个 code，状态 schema 仍为 **v5**，均不新增工具、配置键、组件、section 或
  事件。错误码注册表因新的 `job-active` 从 46 增至 **47** 个（其中 43 个带 next action），
  `docs/reference/errors.md`、生成错误目录与工具参考列出该错误及触发场景。新增的 profile 输入
  schema 字节数与描述长度变化已记录在 `scripts/surface-baseline.json` 的日期决策及
  `docs/reference/surface-budget.md`、生成的 tools 参考中，并重钉基线；`npm pack` 清单纳入新的
  运行时文件。 (#259, #260, #262)

### 修复

- **性能配置文档说明当前真实状态（#348 后续）**：2.13.0 新增异步工具后，`perf.asyncAcceptanceP99TargetMs`
  的配置说明、生成参考、配置/测试/doctor 文档与 ADR 0017 状态修订不再声称“当前没有异步工具”。文档现明确：
  #347 基准框架仍只记录同步调用行，不测量异步受理延迟，因此该目标仍被校验并报告为不适用，且没有门禁拿它
  比较；异步执行由 ADR 0013 治理。运行时行为与 doctor 行文案不变。

## 2.12.0（2026-12-17）

### 新增

- **开发者工具延迟基准框架（#347）**：新增仅开发者使用的 `npm run bench:tools`，通过真实的已注册 Tower
  handler 与 `diagnostics.timing` 计时信封，在 `small`、`medium`、`large`、`many-worktree`、`large-diff`、
  `injected-slow-disk` 六个夹具的矩阵上测量工具与 `tower_inspect` 视图，输出 JSON 报告
  （`dsh-tower.bench-tools.report` v1）和稳定的基线投影（`dsh-tower.bench-tools.baseline` v1）。
  每行记录 p50/p95/p99、样本与降级标记；`injected-slow-disk` 夹具必须通过自检证明被测路径确实变慢。
  该框架、夹具和基线不进入 npm 包，也不在 `npm test` 或 `npm run check` 中运行。 (#347)
- **可调的 `perf` 配置、延迟体检与双重性能闸门（#348）**：新增 `perf` 配置段，四个自然数调优键均为可选：
  `perf.syncP99TargetMs`（默认 `1000`，范围 `1..600000`，同步调用 SLO 提示目标）、
  `perf.asyncAcceptanceP99TargetMs`（默认 `200`，未来异步受理目标，目前只校验并报告为不适用）、
  `perf.ciCoarseCeilingMs`（默认 `30000`，CI 粗粒度绝对上限）和
  `perf.baselineRegressionTolerancePct`（默认 `200`，范围 `0..1000`，相对基线回归容差）。
  它们归类为 `optional-config` 调优键，不新增组件行或工具；配置面因此为 **67 个键 / 19 个 section**。
  doctor 新增仅提示的 `perf-latency` 行，最多读取 512 KiB 的已记录最新报告，报告同步目标、最多三条最差项和
  报告路径；只有 `pass` 或 `warn`，绝不改变 doctor 的 `ok`。缺少、空、超大、格式错误或缺少可用来源信息的
  报告都如实给出 `warn`，绝不伪造通过。独立的有界 `perf` CI 作业运行同配置基准并执行
  `npm run perf:gate -- --report <report> --record-latest`；它不进入 `npm run check` / `npm test`。 (#348)
- **双重性能闸门与具名豁免（#348）**：`perf:gate` 同时检查粗粒度绝对上限和相对已提交基线的回归。
  默认容差下只有**持续性**变慢才判为回归：实测 p99 **与**实测中位数 p50 都必须超过各自按对应基线统计量算出的
  余量 `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`。因此单毫秒基线上的共享 runner 抖动
  （例如 `4 ms → 18 ms`）不会误红，真正越过下限的跳变仍会失败；而五个样本算出的 p99 只是行最大值，单次调度
  打嗝（CI 实测 `[5, 5, 362, 5, 5]` 对 28 ms 基线）会通过并以具名 `[tail-spike]` 提示说明它被忽略，同时推动
  中位数的变慢仍会失败。容差 `0` 对 p99 保持严格无下限且不应用中位数约束，零基线出现任何正测量值均判为无界
  回归。违规默认失败，除非调用显式引用 `scripts/perf-waivers.json`
  （当前为空）或 `--waivers` 文件中的具名记录（CI 只传递仓库变量 `PERF_WAIVER_IDS` 中的 id）；
  记录必须有字面 id、负责人、授予日期、含当天的到期日期、非空原因以及精确的
  tool/view/fixture/variant/breach 范围，只抑制那一行的那一类违规。通配符、空或整批豁免、不完整、已过期
  或未被引用的记录都不抑制任何违规，未知 id 本身是错误；没有自动豁免或“忽略全部”。 (#348)
- **同步快路径与有界 `diff`/`doctor` 视图（#349）**：仓库解析、worktree 列表与状态、分支/基线/远端引用、
  提交范围与 diff 事实按受校验的文件系统/revision 指纹缓存，探针前后指纹不一致的条目被丢弃；只读
  `tower_inspect` 复用按 state 文件 stat 身份失效的单次解析/校验快照；活动日志尾部按从新到旧的 8 KiB
  窗口跨轮转段读取并以 1 MiB 上限约束单行，不再解析整个日志；连接工作树上的普通引用读取优先走文件系统，
  特殊布局回退 Git。`tower_inspect` 的 `diff` / `doctor` 共用 10000 ms 读预算、中止信号和并发上限，
  只在降级时给出明确的 `truncated`、`degraded` 或 `budgetExceeded` 标记，正常结果形状不变。
  读路径不写 state、不重写看板、不取锁（preflight 仅保留其既有的 `gate.aggregate` 活动行）。
  本次不把任何工具改成异步。测量前后数字、剩余项和 90 行提交基线（clean `dad096a`，最差 p99 252 ms）
  记录在 `docs/operations/perf-349.md`；报告中的八个热点目标均在全部夹具上达到 p99 ≤ 300 ms，
  `diff` / `doctor` 保持有界降级。 (#349)

### 变更

- **配置面与表面预算（#348）**：配置从 63 个键 / 18 个 section 增至 **67 个键 / 19 个 section**；
  注册工具仍为 23 个，可见组件仍为 13 个，状态 schema 仍为 v5，无需状态迁移。新增的 `perf` 键、提示文本与
  工具描述变更反映在生成的配置、工具与表面预算参考及已重钉的基线中；状态 schema 没有因本版改动。 (#348)

### 修复

- **基准报告来源与小基线抖动的诚实性（#348、#349）**：缺少可用 `meta.source.commit`（完整 40 位小写十六进制）
  或 ISO-8601 `generatedAt` 的可解析报告，doctor 只报 `warn` 并称其测量未经验证，`perf:gate` 明确拒绝；
  `--record-latest` 仍复制 schema/版本有效的报告供诊断，包括违规或格式错误的行，但绝不把它们变成通过。
  `perf.baselineRegressionTolerancePct` 为正时加入 50 ms 绝对噪声底并要求中位数同时超限，既消除单毫秒基线
  在共享主机上的相对容差误报，也消除五个样本 p99 把单次调度打嗝判成回归的误报；超出预算的 `doctor` 不再对
  被跳过的 worktree-links 审计报告 `pass`，而是给出带已检查/总数和已知问题的
  部分 `warn`；带 `stat:true` 的 `diff` 把 `--numstat` 放在同一预算内，降级时不再发起后续 Git 调用。 (#348, #349)
- **缓存与读取路径的失效与展示（#349）**：所有探针缓存的条目门控在探针前后指纹相等之上，分支切换、工作树
  增删、配置或引用变化都会让旧值失效；`Tower.revParse` 的 VCS 端口拦截与活动日志尾部窗口在特殊布局下也保持
  正确；`tower_inspect` 的有界预算会释放计时器。相关回归测试与 ADR 0017 的实现状态已同步。 (#349)

## 2.11.5（2026-12-16）

### 新增

- **待处理的 widen 请求（#251）**：worker 可用 `tower_mission({ id, request: { scope, reason, allowMissingScope? } })`
  为本 mission 申请更宽范围；已指派的 reviewer 可在 `tower_review` 裁决中附带同一 `request`，请求与评审在同一
  revision 写入。写入前校验范围形状、非空 `reason`、目录展开与已跟踪文件存在性（`allowMissingScope: true` 时跳过后者），
  仅拥有路径的 build/artifact mission 可在非终态提出。记录包含 `id`（`wreq-<mission>-<n>`）、`scope`、`reason`、
  `requestedBy`、`requestedRole`、`requestedAt`、`status:"pending"` 以及可选 `allowMissingScope`，存入 `mission.widenRequests`（每 mission 最多 50 条；
  裁剪只删除最旧的已裁决记录，待处理记录绝不丢弃，全为待处理时拒绝新请求；`widenRequestSeq` 永不复用）。
  请求不改变 `scope`、`scopeGeneration`、状态、`deferred` 或 owner，不启动状态迁移；它占一个 revision，追加一条
  `mission` 活动行，并向 `tower` 收件箱投递一条点名请求 id 的消息。请求待处理期间，worker 再尝试 `scope`、`widen`、
  `deferred` 或 `resolveWiden` 会被拒绝，错误点名该请求 id。 (#251)
- **单次调用原子裁决 `resolveWiden`（#251）**：tower 用 `tower_mission({ id, resolveWiden: { requestId, approve, mode?, status?, dryRun? } })`
  原子批准或拒绝一条请求；仅 tower 可用，只能用于单个 mission，不能与其它更新、`request` 或批量形式合并。
  `approve:false` 将请求标为 `declined`，记录 `resolvedAt`、`resolvedBy` 与 `outcome:{decision:"declined", scopeChanged:false}`，
  不改范围、代次、状态或任何邻居，占一个 revision 并向请求者投递一条 `from:"tower"` 的结果消息。
  `approve:true` 应用请求的路径：完整数组按新增处理并保留现有范围，`{add, remove}` 显式增删；`scopeGeneration` 加一，
  状态保持不变（planned 仍为 planned、active 仍为 active、completed 仍为 completed，`status:"keepStatus"` 为默认且唯一取值）。
  默认 `mode:"defer-conflicts"` 在同一 revision 内临时让出所有冲突的 planned/active/blocked 路径所有者并当场恢复，
  不留下 `deferred` 标志、`deferralsCreated` 或第二次恢复调用；`mode:"refuse"` 在任一冲突时点名全部冲突邻居并拒绝。
  结果在 `outcome` 报告 `scopeBefore`、`scopeAfter`、`added`、`removed`、`conflicts`、`deferred`、`restored`、`statusBefore`、
  `statusAfter`、`scopeGenerationBefore`、`scopeGenerationAfter` 等；回复另带 `widen:{mode, deferred, restored, statusKept}`。
  未带 `allowMissingScope:true` 的审批会重新校验已跟踪文件存在性，失败时点名请求 id、保持请求 pending 且不写状态；
  带该标志且实际新增了路径的审批只为这些实际新增条目追加一条 `scope.unverified` 活动行，不把删除项或已持有路径误记为未验证新增。
  `dryRun:true` 执行相同校验并返回计算出的 `outcome` 与顶层 `scope`、`conflicts`、`deferred`、`restored`、`statusKept`、`widen`，
  不写状态、不升 revision、不投递消息也不写活动。未知请求 id 被拒绝并点名；对已裁决请求重复同一决定幂等返回
  `{ ok:true, requestId, status, alreadyResolved:true, changed:[], outcome }`，不写状态、不升 revision、不投消息也不写活动；
  相反的后续决定被拒绝并点名请求 id 与当前状态。批准或拒绝均在同一事务内向请求者投递点名请求 id 的结果消息，
  使等待中的 worker 在同一回合收到结果。 (#251)
- **加法式 `scope`、待处理队列摘要与有界 `tower_inbox` 等待（#251）**：tower 直接编辑 `scope` 时除历史完整数组外
  还接受 `{ add?: string[], remove?: string[] }`；加法形式以当前存储范围为基础，只追加 `add` 中尚未存在的条目、删除 `remove`
  点名的现有条目，不会丢掉未列出的路径。未知键、空对象、`{add:[],remove:[]}`、同一路径同时出现在两个列表、删除不存在的条目
  或删除后范围为空均以 `invalid-argument` 拒绝且不写入；`add` 适用相同的目录展开与已跟踪文件校验（`allowMissingScope:true`
  亦然），planned mission 仍是计划编辑并保持 `planned`，active/completed 则扩展范围。对 widen 请求，完整数组表示批准时要新增的路径
  （保留当前范围），`{add, remove}` 显式给出增删，存储规范化后的请求形状。`tower_inspect({view:"status"})` 在仪表盘与单 mission
  回复顶层新增 `pendingWidenRequests:{count, oldestAgeMs}`（无待处理时均为 0），带 `missionId` 的状态详情还返回该 mission 有界的
  `widenRequests` 历史。`tower_inbox` 新增可选整数 `minWaitMs`（0–60000，默认 0）；大于 0 且调用者没有未读邮件时，
  调用在不持有状态锁的情况下只读轮询（约每 25ms）直到有新邮件到达或超时，然后返回常规收件箱负载外加 `waitedMs` 与 `timedOut`
  （收到邮件或未请求等待时为 `false`）。超时不写任何内容；只有实际返回的消息照旧被确认，超时如实报告有界等待。 (#251)

### 变更

- **既有回复的增量字段与不变的外围契约（#251）**：`tower_inbox` 的每次回复（包括 `minWaitMs` 为 0 或不等待的读取）
  现在都带 `waitedMs` 与 `timedOut`；`tower_inspect({view:"status"})` 的常规与降级回复都带 `pendingWidenRequests`；
  mission 的完整对象（`fullMission`、`tower_mission` 回复等）新增默认空数组的 `widenRequests`，`tower_mission` 摘要的
  `changed` 可含 `request`，请求/裁决回复可带 `request`、`requestId`、`outcome`、`widen` 等字段。只新增了输入/输出 schema 字段
  （tower、worker、reviewer 的输入 schema 字节数随之变化并记录在 `docs/reference/surface-budget.md` 与
  `scripts/surface-baseline.json`）；注册工具数仍为 23，没有新增工具、配置键、错误码或 blocker code；状态 schema 仍为 v5，
  `widenRequests` 与 `widenRequestSeq` 是 build/artifact mission 上可选的增量字段（survey 不允许携带），旧状态无需迁移。 (#251)

### 修复

- **记录过的 worktree 依赖链接验证实际目标（#345）**：`spawn.nodeModules:"link"` 记录的 `node_modules` junction 不再仅凭
  “路径上仍是链接”就被当作 Tower 自己的链接。doctor 的 `worktree-links` 检查现在比较链接解析后的规范目标与记录的
  `target`（Windows 上大小写折叠）：不一致报告为 `retargeted` 警告并点名 mission、记录路径、记录目标与实际目标；
  规范路径解析器不可用或解析失败则按 `unverifiable` 失败关闭为警告；既有的 `dangling`、`missing`、`replaced` 与
  `unrecorded` 读取不变，doctor 从不创建或删除链接。teardown、残留清理与 provision 回滚只有在规范目标仍与记录的
  `target` 匹配时才解除该记录链接；被改指向其它目标（retargeted）或无法验证身份的记录链接一律保留原处并按未记录链接处理，
  因此持有它们的 checkout 也会保留并说明原因；`spawn.nodeModules` 默认仍是 `"none"`。顶层目录枚举或 `lstat` 不可用、
  失败（`ENOENT`/`ENOTDIR` 之外）时 teardown 同样失败关闭：保留 checkout 并点名无法检查的条目或路径，不再假定其中没有链接；
  残留清理保留未知或不可检查的条目。 (#345)

## 2.11.4（2026-12-16）

### 新增

- **被取消的 Tower 调用留下结构化记录并按 mission 计数（#285）**：工具包装层把每一次被取消的调用恰好记为一条
  `cancelled` 活动行 `{at, type:"cancelled", tool, phase, elapsedMs, missionId?}`——只写活动日志，不持状态锁，
  不写 mission、收据、roster 或 blocker，也不属于注册的 26 个进程内事件；非取消错误不产生记录。入口守卫在被
  拒绝的已中止调用上记录 `phase:"entry"`；`phase` 取错误自身的阻塞阶段，原始中止的 git 子进程记为 `git`，
  通用竞态记为 `handler`；`elapsedMs` 取错误携带的耗时，缺失时回退到调用起点。`missionId` 只来自显式
  `missionId`/`mission_id`；通用 `id` 仅在它本身就是 mission id 的工具（`tower_mission`、`tower_complete`、
  `tower_inspect`、`tower_merge`、`tower_rebase`、`tower_review`、`tower_spawn`、`tower_test`、
  `tower_verify`、`tower_wait`）上读取，`tower_finding` 的 `id` 是 finding id，绝不归到 mission。`tower_inspect`
  的 `status` 投影给每个 mission 行以及带 `missionId` 的 `detail.mission` 增加 `cancellationsLastHour`（无取消
  时为 0）：统计该 mission 最近一小时内带 mission id 的 `cancelled` 行，零值路径不额外读盘，出现取消时只读一次
  最新的最多 500 条活动尾部，因此是**有界**计数而不是穷尽——窗口内更早的记录可能未被计入。被取消的 `tower_send`
  仍保留原有的 `{type:"send", outcome:"cancelled"}` 行（类型是 `send`，不参与计数）。这是运行期输出与活动日志的
  增量，不改变对外公布的工具 schema 字节数或状态 schema。
- **红转绿的回归证明收据（#342）**：`tower_verify` 的检查联合新增 `kind:"red"`，只接受恰好一个
  `tests/*.test.mjs` 文件，不接受 `batch`、命令或 shell 文本。它先在 mission worktree 的 tip 上运行该测试，
  再在 mission base 提交的干净临时分离 worktree 中运行同一测试（把 tip 的那份测试文件覆盖进去，依赖链接尽力
  而为，临时 worktree 总在 finally 中移除）；两次运行共用该检查的 `timeoutMs` 截止时间与取消信号，运行期间
  tip 移动则判为 `inconclusive`。只有 tip 通过且 base 以非零退出并点名至少一个失败的测试点时才记录收据；测试
  在 base 也通过是 `not-red`，base 只是加载/导入崩溃或没有具名失败点、零测试、超时都是 `inconclusive`，均不
  记录收据。通过的红证明在 `mission.redProofs` 中保存 `{id:"red-N", missionId, test, baseCommit, tipCommit,
  baseResult:{exitCode, summary, failed:[…]}, tipResult:{exitCode, passed, count?}, at, by, role, agentId?}`：每个
  mission 最多保留 50 条（更旧的先丢弃），base 失败名最多 20 个（每个不超过 200 字符），摘要为单行最多
  240 字符；同时照常写一条 `kind:"red"` 的 `testRuns` 收据。`tower_verify` 结果新增 `redProofId`（已记录时）
  与 `redProof`（无论是否记录都带结果、两次运行与原因），`red` 检查的 `status` 还可以是 `not-red`。
  `tower_complete.checks[]` 接受可选的 `redProofId` 来引用收据；未知 id、属于其他 mission 的 id、形状/来源/
  base 不可采纳的收据在完成阶段任何发现运行或状态写入之前以 `invalid-argument` 拒绝，而 tip 已过期的收据仍可
  引用，只会在 preflight 与 completion 的 `warnings[]` 中告警。文本中声称红证明（`red proof`/`fails at base`
  等固定短语）却没有已验证收据时给出 `red-proof-unverified`，引用不可采纳时给出 `red-proof-inadmissible`
  （`state` 可为 `stale`/`unknown`/`foreign`/`base-mismatch`/`not-red`/`malformed`/`inadmissible`）；两者都只是
  建议性警告，绝不是 blocker code，从不进入 `blockers[]`。状态 schema 仍为 v5，`redProofs` 是可选的增量数组。

### 变更

- **fixing mission 可在合并时原子关闭它解决的 finding（#343）**：`tower_finding report` 现在盖来源
  `by`（上报者名称）、`reportedByRole`（角色），`missionId` 默认取拥有该调用的 mission（显式已知的
  `missionId` 可覆盖），历史字段 `reportedBy` 保留；`list` 的每条 finding 行经 `findingView` 投影统一带 `by`、
  `reportedByRole`、`fixedAt`、`fixCommit`、`resolvedBy`（未修复时显示 `null`；旧记录缺 `by` 时回退到 `reportedBy`）；`read` 返回
  存储记录本身，未修复的 finding 没有 `fixedAt`/`fixCommit`/`resolvedBy` 键，旧记录也保持原样。
  `list` 新增 `resolvedBy` 过滤（按修复它的 mission），与既有的 `status`、`missionId`（finding 所关系的 mission）并列。
  `tower_complete` 接受可选的 `resolves: ["F…"]`（最多 100 个 id）：未知 id 在完成阶段以 `finding-not-found`
  拒绝，已关闭（`fixed`/`wontfix`）的 id 被报告并跳过；声明的 id 存入 `completionReport.resolves`，完成本身
  不关闭任何 finding。只有 `tower_merge` 真正记录该 mission 已合并时，同一份带锁令牌校验的状态写入才把每个
  仍开放的声明 finding 标为 `fixed`，盖章完整合并提交 `fixCommit`、`resolvedBy`（该 mission）与
  `fixedAt`/`closedAt`/`updatedAt`，mission 持久化 `resolvedFindings` 收据
  `{at, commit, closed, alreadyClosed, unknown?}`；正常合并、对已落地合并的核对记录以及
  `record:{reason, commits}` 路径共用这一持久化网关，被拒绝或失败的合并不关闭任何东西，收据存在使后续写入
  幂等（之后手工重开的 finding 不会被无关写入再次关闭）。合并回复携带 `resolvedFindings:{missionId,
  mergedCommit, declared, closed:[{id,status,resolvedBy,fixCommit,fixedAt}], alreadyClosed:[{id,status}], unknown?}`，
  每个新关闭的 finding 在写入成功后追加一条 `finding` 活动行（如 `F188 fixed (merged M252 <提交前缀>)`）。
  `tower_finding({op:"update"})` 也可显式记录同一链接：随 `status:"fixed"` 给出 `fixCommit`（7–40 位十六进制，
  存为小写）和/或 `resolvedBy`（必须是本仓库已知 mission，活动或已归档；否则 `mission-not-found`），也可为已
  是 `fixed` 的 finding 补录而不再走状态边；非 fixed 的 finding 上拒绝，重开时清空这些字段。tower 与 worker
  可变更，reviewer 只读。`doctor` 新增仅警告的 `findings` 行：列出仍为 open/triaged 的 high/critical finding 中
  被已合并 mission 的 `resolves` 声称修复的（遗留不一致数据）或超过 14 天未更新的；它从不影响健康结论，也
  从不阻塞合并。finding 账本由 `tower_finding` 的 `list`/`read` 与 `tower_inspect view:"status"` 展示；
  `tower_inspect view:"findings"` 仍是 #282 的评审 finding 投影，不读取 `state.findings` 账本。
- **dock、模式 chip 与状态条的交互形态对齐原生控件（#256）**：dock 提示与最新摘要改用原生 `Tooltip` 形态
  （顶部、body portal、200 ms 延迟；提示支持点击固定，摘要只在被裁剪时显示），摘要成为带
  `aria-haspopup="dialog"`/`aria-expanded` 的 `DialogPill` 形按钮，打开经 portal 的原生 `primitives.Modal`
  详情对话框，带可用的 Copy summary 动作，关闭后焦点回到触发按钮；复制结果（成功或错误色调的失败提示，
  `role="status"`/`aria-live="polite"`）显示在打开的对话框内部并在关闭/重开时重置，不再发隐藏的 strip
  toast。模式 chip 与未知状态成为 `PlanChip` 形按钮：悬停着色、仅 `:focus-visible` 显示焦点环；on 状态占
  PlanChip 大小的图标槽，悬停/聚焦时把静止圆点换成 `×` 动作图标并复制诚实可执行的 `/tower off`（未知状态
  复制 `/tower`，保留静止的 idle 圆点、无图标槽也不换 `×`）；Web bundle 仍没有改变 Host 模式 stance 的
  Client RPC，因此不伪造退出。overlay toast 获得原生 Toast 形的 Copy 与 Dismiss 动作，共享剪贴板助手优先用
  原生 `primitives.writeClipboard`。交互态移到注入的第三个样式表 `dsh-tower-ui/dock-pill.css`，文档存在时
  静止背景/前景色也由该表拥有（内联表只作无文档回退），所有 `:focus-visible` 选择器用 `:is(...)` 逐个限定，
  修复了内联样式压过悬停/展开态以及静止时常驻轮廓的级联缺陷。九个 UI chunk 与清单不变，翻译目录 180 对键；
  ADR 0011 的修订把客户端逻辑上限从 2,420 行调整到 2,600 行（修订后实测 2,578 行，仍受每文件 400 行与下限
  约束；交互层由离线状态 hook、伪状态级联与负向变异测试覆盖，未做真实浏览器验证）。
- **文档记录 agent 面向的工具调用形状与 Windows shell 陷阱（#313）**：`docs/agents/workflow.md` 新增
  `tower_spawn`、`tower_mission`、`tower_wait`、`tower_finding`、`tower_teardown`、`tower_review` 等工作
  形态及原因（`instructions` 与 `role:"reviewer"`、`ids` 与 `missions` 的区别、`task_add` 的长度界限、
  `timeoutMs` 范围、report 的必填字段、actor 形状、仅 tower 可用的 `fold_notes`/`widen`、`tower_teardown` 的
  `exclude`/`dry_run`/手工 junction 处理、用 `note` 而非 `reason`、`preflight` 检查以及结构化
  `tower_review.findings`），并逐条给出常见调用形状笔误的正确写法；Windows shells 与 `gh` 一节说明
  PowerShell 中 `node -e` 与 bash heredoc 的引号/正则/非 ASCII 陷阱及写临时脚本文件的办法，`gh issue close`
  没有 `--body-file`（先 `gh issue comment --body-file` 再关闭）以及 `gh pr view`/`gh pr checks` 的 `--jq`
  引号与单行写法。纯文档变更，不改变运行时行为。

### 修复

- **记录过的 worktree 依赖链接经 spawn、doctor、teardown 全链路校验（#284）**：选择加入的
  `spawn.nodeModules: "link"` 仍把 worktree 的 `node_modules` 建为指向基线 checkout 已安装依赖的 junction
  并记录到 `worktree.nodeModulesLink`；默认仍是 `"none"`，配置面与字段不变。spawn 现在先用 `lstat`
  不跟随地检查链接路径：重试的 spawn 只有在记录过的路径仍是链接且解析到记录的基线目标时才沿用记录；链接
  消失会重新创建，而占据该路径的手工/外部链接（包括悬空链接）一律按占用拒绝，绝不覆盖或认领。doctor 的
  `worktree-links` 警告现在点名 mission id 与该陈旧链接路径（仍带原因和目标）；teardown 解除记录路径上的
  junction（目标内容保留），未记录路径上的手工链接保留；记录路径上被换成另一个现存目标的 junction 目前
  不会因目标不符而被识别，仍会被当作记录过的链接解除（见 #345）。`tests/worktree-links.test.mjs` 用真实仓库、真实
  junction 与真实 teardown/doctor 覆盖：选定链接让依赖可解析且一次 teardown 同时移除链接与 worktree 而目标
  哨兵仍在；重试 spawn 对手工/悬空/被替换的链接按占用拒绝且不触碰它们；目标消失时 doctor 点名 mission；消失的记录链接被重建。
- **卸载路径按实测结果写进指南，并纠正包管理器删除的遗留状态（#304）**：在一次性 profile 上用发布的
  `dsh-tower` 2.11.3 与 DSH 0.3.0-rc.2 自带的 CLI 实测（先退出 DSH）：`dsh plugin --profile <profile> remove
  dsh-tower` 退出 0，删除 `dependencies` 与 `dsh.profile.bundles` 中的条目，删除
  `node_modules/dsh-tower`，并让 `pnpm-lock.yaml` 不再含任何 `dsh-tower` 条目；`minimumReleaseAgeExclude`
  里已有的排除项原样保留且无害。直接手工改 profile 再跑 `pnpm install --prefer-offline` 虽能清掉依赖文件与
  lockfile 条目，却会留下过期的 `dsh.profile.bundles`，DSH 随后警告 `dsh: skipping profile bundle
  "dsh-tower"`，因此指南指向会同时完成两处编辑的 CLI 路径。`remove_bundle` 在 Host 插件加载期间的
  `bundle-in-use` 拒绝仍只是对照已安装 0.3.0-rc.2 的 `removeBundle` 源码确认（其贡献行仍有 live loader
  条目时抛出），并非本次实测。两份 README、EN/ZH 安装升级迁移指南、运维 runbook 与 `upgrade-profile` 注释的
  卸载说明随实测结果一起更新并撤回未经证实的 `remove_bundle` 建议；纯文档与注释变更。
- **状态锁持有耗时归属到持锁操作，doctor 不再只报分位数（#303）**：每次释放状态锁写入的
  `lock-holds.jsonl` 采样新增 `op` 与 `phase`（`at`、`ms`、`pid` 不变）：`op` 取调用者显式的工具选项，
  否则取环境中的工具帧，两者都没有时诚实记为 `unknown`，绝不猜成真实工具；`phase` 取调用者的阶段选项，
  状态锁缺省为 `state`。git 互斥锁的持有记录也带 `op` 并保留 `kind`/`phase`/`budgetMs`/`waitedMs`，但仍被排除
  在状态锁分位数之外。doctor 的 `lock-holds` 行继续在新近有界的 64 KiB 采样窗口（最新至多 200 条状态锁
  持有）报告 p50/p95、轮转与慢持有警告，并在能够归因时点名持有 p95 最坏情况的操作与阶段，例如
  `p95 22463ms held by tower_teardown (mutate) across 12 samples`。归因规则确定且保守：p95 尾部是所有
  `ms >= p95` 的状态锁采样；恰好等于 p95 的每条采样必须携带同一操作标签，且该操作至少拥有 p95 尾部的一半；
  计数是该操作在采样窗口内的全部状态锁持有数，阶段取自 p95 那条采样。否则行文为
  `no single operation dominates`；旧版或无标签采样绝不被猜成某操作，p95 持有全无标签时明确写出
  `p95 <ms> is unlabelled (legacy or unknown holder: no operation was recorded)`。原始 JSONL 样本除新增
  `op`/`phase` 外不改写，仍可逐条下钻。

## 2.11.3（2026-12-15）

### 新增

- **`tower_wait({until:"verdict"})`：有界等待一条评审裁决（#300）**：新增 mission 专用的 `until:"verdict"`
  （`agent` 目标以 `invalid-argument` 拒绝；`settled`/`completed`/`inactive`/`any-change` 原有模式不变）。
  `reached` 只认被等待的评审者——该 mission 最新的 reviewer 激活（按 `spawnedAt`/`wokeAt`/`reservedAt`
  的最新起点排序，唤醒算一次新激活）——自己的轮次：同一 mission、`reviewer` 等于该 roster 行自己的
  `name`、`at` 不早于激活起点、不是 `reviewerRole:"tower"` 的 break-glass 轮次，且在该行记录了非空
  `reviewCommit` 时 `reviewedCommit` 必须与之相等；没有 `reviewCommit` 的旧 roster 行退化为评审者身份 +
  激活时间。多个匹配轮次取最新记录的一轮；等待开始前已记录的裁决在首次轮询即返回（即使 mission 已是
  `completed`）。被等待的评审者结束却没有属于自己的裁决时返回 `died`：证据是尝试账本中结束时间不早于
  激活起点的 `ended` 尝试，和/或已终止的 roster 行（`inactive`/`retired`/`failed`/`interrupted`/
  `missing`，等待中消失的行按 `missing`）；`stale` 不是确认的结束，继续等待；早于当前激活的旧尝试
  结束被忽略。评审者仍存活或尚未 spawn 而预算到期时返回 `timeout`。`reached`/`died` 携带 `detail`
  （mission 摘要加有界的 `verdict` 裁决头，或 `reviewer`/`cause`/`reason`/`lastActivity` 及账本有记录时的
  `attempt`）；`timeout` 携带 `last`（含 `last.reviewer`，已知时 `last.attempt`）。等待仍只读、不持锁、
  不写 state 或 activity。`WaitInput` 最终为 1,316 B（#300 与 R340 两轮描述共 +430 B），`tower_wait`
  仍只挂在 tower profile 与 `host:active`，worker/reviewer/survey preset 不挂载它。
- **任务所有者 worker 也能记录验证收据（#252）**：`tower_verify` 的授权角色从仅 reviewer 扩为
  `worker` + `reviewer`，worker preset 的 allow-list 与 `ROLE_TOOLS` 加入该工具（worker profile 从 6 个
  工具变为 7 个，并多出 1,535 B 的 `VerifyInput`）；工具仍由 mission-participation 守卫限制为该 mission 的
  参与者可调用（所有者 worker 或被指派的 reviewer，其他 worker/reviewer 被拒绝），也仍不在 tower profile
  与 survey preset 上暴露，白名单仍只有 `tests`/`tsc`/`shards` 三种只读检查。收据写入
  `mission.testRuns` 时盖章 `by`/`role`/`agentId`，并把同一完整 worktree HEAD sha 同时写入 `commit` 与
  `tip`；工具结果行回显 `by`/`role`/`tip`，顶层带 `by`/`role`，来源字段由记录者（调用者）写入，调用方
  无法传入冲突的 `by`/`role`。门禁的检查解析行新增 `by`/`role`，裁决措辞区分为
  `passed at <sha> (worker receipt by <name>)` / `(reviewer receipt by <name>)`、`failed at <sha> …`、
  `no recorded run` / `no recorded run at <tip>`，以及新增的 `inadmissible` 状态：只有属于本 mission、
  在 mission tip 上通过、来源为所有者 worker 或（非所有者的）reviewer 的收据才能佐证检查；属于其他
  mission 的收据、非所有者 worker、其他角色、只有 `by` 或只有 `role` 的残缺来源，以及来源不可采纳的
  收据一律 `inadmissible` 并给出原因与补救命令。旧版无来源收据与 `tower_test` 发现收据（本来就不带来源
  字段）保持可采纳，外部 `record_check` 运行不变；`checks-unverified` 仍只是建议、不阻塞合并。

### 变更

- **`tower_inspect({view:"status",missionId})` 的评审默认改为有界的 `reviews:"verdicts"`（#250）**：默认每个
  关联评审行只保留裁决小头 `{id, seq, round, status, mergeVerdict, reviewer, reviewerRole, reviewedCommit, at}`，
  不再携带 `notes`/`findings`/`decision`/`checks` 等正文字段；`reviews:"none"` 返回 `reviews: []`。
  `verdicts` 与 `none` 都在 `detail` 上附带 `reviewCount`：已加载进 detail 窗口的关联评审行数（最多最新
  十轮，不代表历史上全部轮次）。`reviews:"full"` 返回与之前相同的完整评审行数组，且不出现
  `reviewCount`。新增 `detailFields`：在评审投影与 `turns`/`attempts`/worktree 诊断/任务执行状态等补全
  之后，按顶层键裁剪 `detail`（未知键省略）；`fields` 仍然只裁剪 `missions` 行，两者不跨层。`reviews`
  与 `detailFields` 在所有 view 上都被接受，但只在 `status` + `missionId` 生效。带 `missionId` 的读取只为
  被请求的那个 mission 做补全，仍读取紧凑归档索引以保留历史顶层数字 `archivedMissions` 与 `archive`
  视图（索引不可读时保留原有诊断），绝不再调用组装整张 mission 索引的 `status()`；归档 mission 的
  detail 遵循同一套投影规则。`InspectInput` 增加 683 B，`tower_inspect` 的工具描述改为 300 字符以在预算内
  点名新默认值。
- **表面数字只存一处，派生副本由工具同步（#340）**：`scripts/surface-baseline.json` 是 profile 阶梯、
  all-on 构建表面与默认挂载数等受门禁约束数字的唯一存储来源；`tests/surface.test.mjs` 在运行时从该 JSON
  读取基线拥有的期望值与构建事实，可见组件名改读生成的组件面参考；`npm run surface:sync` 重新生成
  `README.md`、`README.en.md`、`docs/reference/surface-budget.md` 中八个带标记的说明块；
  `npm run surface:check` 拒绝任何与基线不一致的派生块或可识别的扫描说明，并点名文件、期望值与实际值。
  同步从不修改基线，也不发明带日期的决定。覆盖范围仅限这些标记块与可识别的单行写法：README 标题里的
  默认 profile 计数、部分英文/中文默认 profile 计数等手写文案并非全部由同步器生成或被扫描（详见
  `docs/reference/surface-budget.md`）。这是维护者测试/文档工具，不改变运行时行为；其他 fixture 测试仍
  固定各自的字面量。
- **2.11.3 的表面实测**：最终 `profiles.tower.inputBytes` 为 27,519 B、worker 18,982 B、reviewer 9,586 B
  （`tower_wait` 的 `WaitInput` 1,316 B；`InspectInput` 的 683 B 增长落在所有挂载它的 profile；最长的
  工具描述为 300 字符）；`host:active` 为 15 个工具 / 32,366 B，all-on 构建表面为 23 个工具 / 43,224 B
  （默认挂载 18 个）。配置面仍为 63 个键 / 18 个 section，注册工具 23 个，可见组件 13 个，状态 schema 仍为
  v5，本版没有新增配置键或状态迁移。

### 修复

- **Electron 宿主上 `tower_verify` 改用真正的 Node 运行，并在收据中点名失败的测试（#325）**：在 Electron
  宿主上，Node 类检查（`tests`、`shards` 与 `tsc`）不再继承 Electron 自带的 Node，而是先从 `PATH`
  （含各平台常见 Node 安装目录）解析一个独立于宿主可执行文件的真实 `node`/`node.exe`；找不到时才回退到
  `process.execPath`，并沿用已有的 `ELECTRON_RUN_AS_NODE=1` 子进程环境。普通 Node 宿主仍使用
  `process.execPath`。`node --test` 的 spec 与 TAP 输出现在解析出每个测试点 `{name, ok, directive?}`
  写入收据的 `tests`（runner 自己报告的执行总数写入 `count`；无汇总时计数仍为未知而不是零）；适配器在
  测试点多于存储上限时把失败点排在前面，收据最终只保留前 100 个点，超出时标 `testsTotal` 与
  `testsTruncated`。失败运行的 `summary` 从断言转储末尾的 `}` 改为有界的
  `<失败数> failed: <失败测试名…> (+N more)`（整句 240 字符内，单个测试名截到 200 字符）；解析不到失败名时
  才回退到旧的最后一行细节。`tests/verify-electron.test.mjs` 用真实子进程与注入的 `nodeExecutable` 钉住
  可执行文件解析、Electron 宿主上失败测试名的记录、通过运行的计数与测试名、spec/TAP 解析（含嵌套与跳过）
  以及缺失运行时的诚实报告。
- **活动观察超时不再吞掉 preflight 的确定性裁决（#339）**：`tower_inspect({view:"preflight",missionId})` 的
  活动读取只覆盖该 mission 活着的 roster 行的父目录（没有存活行就不读任何父目录），不再被无关的挂起父
  目录耗光预算。当活动读取仍超时、有父目录未读完（或完整读取耗尽了 60000 ms 预算）时，preflight 保留
  `status:"partial"`、`partial:true`，并在活动预算之后最多 15000 ms 的有界宽限内（总时长仍落在
  `tower_inspect` 声明的 90000 ms 内）评估真正的合并门禁与从状态快照可算出的有序计划；未观察到的目录按
  “没有父目录被证明 ok”传入，绝不当作干净。部分结果保留真实的 `ok`、`blockers`（计划可用时为有序计划的
  阻塞项，否则为门禁阻塞项）、`order`、`cycle`、`warnings`、`checks`、`branchTip`、`baseTip`、
  `changedFiles`、`review`，可用时带 `archived`，并带 `phase`、`unfinished`（未完成的检查及原因）、
  `hint`、`elapsedMs`、`deadlineMs:60000`；活动证据不完整时额外设置 `liveness:"unproven"` 并追加
  `{code:"liveness-unproven", missionId, message, parents?}` 警告，父目录未证明 ok 的存活 worker 行同时带
  门禁的 `worker-status-unknown` 阻塞。部分结果不写 `gate.aggregate` 活动行、永远不是干净的完成裁决；
  `tower_merge` 自己重算门禁，不把部分 preflight 当批准。没有状态快照时 `checks` 为空数组（门禁结果本身不带 `checks`），
  `warnings` 只保留门禁已有警告与活动证据不完整时的存活警告，不编造未完成的检查行。
- **Windows 清理助手在有限预算内重试瞬时 `ENOTEMPTY`（#341）**：`tests/helpers/cleanup.mjs` 的瞬时清理错误
  集合加入 `ENOTEMPTY`（与 `EPERM`/`EBUSY`/`EACCES` 一样有界重试，首次瞬时失败后先隔离重命名到一个新的
  兄弟路径）；新增的 `tests/cleanup-helper.test.mjs` 用确定性的注入错误钉住瞬时集合与预算、瞬时
  `ENOTEMPTY` 重试后成功删除、隔离重命名成功与被拒时继续原地重试、预算耗尽时报告原路径与错误码，以及
  非瞬时错误首次即失败且不重命名不睡眠。这只是测试内部工具，不改变产品行为。

## 2.11.2（2026-12-15）

### 新增

- **评审卡片逐条渲染结构化 findings（#326、F183）**：`tower_review` 的卡片此前只渲染旧式字符串
  findings，2.10.0 起评审的 `findings` 是结构化数组（`{id, severity, file?, line?, requirement,
  status, note?}`），在卡片上什么都不显示。现在每条可用的 finding 渲染为一行
  `<id> [<severity>/<status>] <file>:<line> — <requirement>`，有 note 时追加 `· note: …`（截 60
  字符）；`open` 用告警行，`fixed`/`wontfix` 用普通行；缺 `line` 退化为 `file`，缺 `file` 省略位置；
  缺一侧字段时用 `?` 占位，非对象以及 id 与 requirement 都没有的条目跳过，畸形输入绝不抛错。严重度与状态经新增的
  本地化枚举标签（中文 `待修复/已修复/不修复`），目录新增 8 个键（160 → 168，en/zh 对称）；旧式字符串
  分支逐字节保持原行为。`client.cards.js` 在 400 行上限内靠压缩既有状态推送腾出空间，逻辑总量
  2,399 / 2,420（ADR 0011 的 2026-12-14 修订，不动上限）。同时把几处「five read-only views」的陈旧
  注释改为六视图（status、roster、diff、preflight、findings、doctor）（F183）。

### 变更

- **支持的宿主 pin 移到 DSH `0.3.0-rc.2`（#329、ADR 0016 Q5）**：`scripts/support.json`、
  `scripts/mount-smoke/host.json`、CI 的 `live` matrix、`DENY_INVENTORY_REVIEWED_PIN`（由
  `deny:generate` 重生成的清单头记录新 pin）与 `COMPATIBILITY.md` 最新行一起移动到 `0.3.0-rc.2`；
  `0.2.2-rc.5` 仍是更旧的已验证行。拒绝清单的 owner 枚举构建仍是 `0.2.2-rc.1`（各 owner 例外不动），
  本版没有新增配置键，也没有 schema 或状态迁移。

### 修复

- **0.3.0-rc.2 上 preset 掩码把宿主自带的原生工具一并藏掉（#336）**：0.3.0-rc.2 的 `dsh-tool-fs` 等把
  `read`/`apply_patch`/`read_image` 等注册进工具表，而 Tower 的 `deny` 只取自己已声明名字的补集，首套
  掩码因此为空、不再安装 `restrict`，preset 子代理失去 `read`、`glob`、`grep`、`pwsh`、`write`、`edit`。
  现在按 `getAll()`（根与按 scope 的读取）与 `names()`（`known` 与 `restrictable`）的并集求「已提供」，再减去 preset 自己声明的名字
  与保留名 `run_code` 得到 `deny`——PTC root 只暴露 `run_code` 时 `names()` 仍保证 `deny` 非空。进入 deny 模式（即便初始 `deny` 集合为空）即在 preset 作用域的
  ctx 上订阅 `tools/change`（随插件 `ctx.effect` 释放），迟到的未声明名字以增量
  `restrict({ deny: [...] })` 补上；增量先记账、抛错回滚，preset 策略继续 fail-open 并写入上限台账。
  `{ when }` 条件仍照常传，0.2.x 行为不变。
- **普通结束被记成一次死亡并淹没 `tower_inbox`（#333）**：尝试结束时按原因措辞
  （`attemptEndingWording`：`report` → `ended: report`，`interrupted` → `interrupted`，其余
  `died: <cause>`）。结束在健康终态（`inactive`）行上的普通 `report`（含子代理报错路径回退成
  `report` 的收尾）不再写 `agent-died` 消息、不计 pending。
  抵达 `reserved`/`active` 行的 `report` 会先把该行结清为 `inactive`，因此同样是普通结束。只有让行仍不处于 `inactive`
  的 `report`（failed/missing/stale/interrupted/retired）或没有对应行，以及任何非 `report` 的终止原因，才算异常结束，
  仍恰好写一条并保持 pending 直到目标确认。任何带结构化 `kind` 或
  `cause` 的消息都不再被「行已健康结束或后来被替补退役」的规则排掉；只有旧式纯文本（无 `kind`、无
  `cause`）报告通知按锚定到旧模板的形状（收件人 `tower`、精确主题 `<from> died: report` /
  `<from> ended: report`，或正文整行 `attempt <id> for <from> on <mission> ended: report (signal).`）
  才沿用 roster 判定，普通邮件里提到 `ended: report` 不再被误算为已结。`sweepRoster` 的 watchdog
  活动行同样改用共享措辞（F189）。旧版本已写下的结构化 `report` 消息会按新规则保持 pending 直到读取
  （有意的取舍，文档已注明）。`endAttemptInState` 仍把普通 report 回合的 turn outcome 记为 `died`
  （既有 `tests/turns.test.mjs` 钉住，本版未改）。
- **`upgrade:profile` 写坏折行的 `minimumReleaseAgeExclude` 且被策略拒绝后留下半升级的 profile（#335）**：
  排除表现在按 YAML 折叠值整段解析（`-` 行与更深缩进的续行），追加写在条目的最后一条续行之后，保留
  换行风格、引号与尾注；写入前重解析校验，对暂不支持的形状（多行引号、值内部出现空行或注释、嵌套、flow 续行）
  在修改任何文件之前拒绝（顶层条目之间的空行或注释可以容忍）。pnpm 安装失败（含版本龄期策略拒绝）或安装验证失败时脚本回滚 `package.json`、`pnpm-workspace.yaml` 与
  `pnpm-lock.yaml`（含删除本次新建的 lockfile）；策略拒绝时逐包列出被拒的 `package@version` 并打印可手工加入的
  整行；策略拒绝的恢复路径里 `dsh-tower` 自己的行从不代写（正常成功升级会向既有的 `dsh-tower` 排除条目追加目标版本）。
- **`upgrade:profile` 误报验证失败（#328）**：pnpm 返回后以 50 ms 间隔轮询至多 3 s 再读
  `node_modules/dsh-tower/package.json` 的版本，安装已写入时不再误报 `not verified`。
- **tag 推送的 Release check 无法认证 `gh`，每次空等 120 s 且从不验证 tag run（#323）**：canonical
  job 声明 `contents: read` 与 `actions: read`，只有 `Release check` 一步获得 `GH_TOKEN`；
  `release-check --mode tag` 因此能真正查询该 tag 的 workflow run，缺 run 或红 run 以
  `tag-run-missing` / `tag-run-red` 退出 1，并给出 `gh workflow run test.yml --ref <tag>` 的恢复命令。
- **`wait.test.mjs` 的零行不活跃断言按墙钟计时（#324）**：两个用例改用计数的 `load`，断言首次轮询
  即返回 `reached` / `until: 'inactive'`，不再依赖墙钟。

## 2.11.1（2026-12-14）

### 修复

- **preset 子 agent 在 0.3.x 收到整套 Tower 工具（#F188）**：0.3.0 的 `tools.restrict({ allow })` 在
  `allow` 含任何不可限制的继承工具名时抛出 `tools.restrict() names unknown inherited tools`，而四个
  preset 的 `PRESET_ALLOWS` 都写着 0.3.0 已不存在的 `skill`，于是每条 allow-list 都在 preset 策略的
  `catch` 里被吞掉、限制从未装上，加上 #164 阶梯对 preset agent 弃权、#163 角色契约只认
  `tower_complete`/`tower_review`/`tower_verify` 三个名字，`deny` 只剩 2 个，一个 `tower-survey`
  子 agent 收到 37 个工具。现在两层都按同一张表收紧：preset 先用
  `narrowPresetAllow(preset, restrictable)`（`domain/exposure.js`）把列表裁到
  `tools.names(ctx).restrictable`，再由 `applyPresetAllow`（`host/tool-profiles.js`）装上——一个退役
  名字不再能让整张掩码失效，被裁掉的名字记入上限 8 条的台账；agent 自身 scope 的掩码同时按
  `deny = 工具名 − (presetAllow ∩ roleAllowsTool ∩ exposed)` 收紧，Tower 未随附的 preset id 回退到
  原有推导（可配置 preset 不会被误全部拒绝）。每次掩码推导记入上限 20 条的台账，doctor 新增只读的
  `tool-masks` 行：通过时说明最近一次尝试减掉了几个名字与被裁掉的 allow 名字，某个 preset agent
  什么都没减掉时只告警、绝不使环境失败；0.2.x（无 `names()`）仍按原列表调用、无 `restrict` 时
  `missing-api` 只记录不告警。

## 2.11.0（2026-12-14）

### 新增

- **registry host 上按 agent 安装暴露掩码（#329、ADR 0016）**：DSH 0.3.x 用单个参数注册工具、静默丢弃
  第二个 `{ when }`，ADR 0009 的步时阶梯在那里不再隐藏任何东西（注册与拒绝仍然有效）。Tower 保留原
  注册不变，把同一个决定改为每个存活 agent 一个 `agent.ctx.tools.restrict({ deny })` 掩码：插件装载时
  为既有 agent 补装，`agent/created` 时安装，`agent/disposed` 时解除，并挂上插件生命周期的 disposer，
  使 HMR 重载不会留下旧 gate 继续推导掩码。`deny` 是严格的——该 agent 的角色（#163）与暴露阶梯（#164）
  不接纳的每个已注册 Tower 工具都在其中，因此 0.3.x 上一个角色不得使用的工具重新从工具列表与 prompt
  中消失，效果与 0.2.x 相同。

### 变更

- **掩码的重算时机与失败策略**：在提供 `agent.ctx.tools.restrict` 的 host 上，掩码在每次 Tower 工具
  调用之后（与阶段备忘录重置同一时刻），以及模式切换后的下一个 `agent/pre-step` 重新推导；一次步内
  的变更可能让该步沿用上一版掩码（ADR 0016 Q1 接受这一点）。空掩码不安装；API 缺失或 `restrict`
  抛错时一律失败开放（ADR 0009 的策略），该 agent 保持无条件表面。能力按
  `typeof agent.ctx?.tools?.restrict === 'function'` 检测，从不按版本判断。`{ when }` 条件仍照常传入，
  因此 0.2.x 的行为不变；本版没有新增配置键，也没有 schema 变化。

### 修复

- **mount 探针在没有 `schemas()` 的 host 上改读 `tools.getAll()`（#330）**：0.3.0-rc.1 移除了根
  `schemas()`，探针此前因此把一次真实 mount 误报为失败；现在它读取真实表面，`npm run smoke:mount`
  在 0.3.0-rc.1 上报告 18/18 个 Tower 工具、3 个 skill、4 个 preset、`/tower` 与 1 个 bundle 行，而不是
  假红。`scripts/mount-smoke/host.json` 的 pin 仍是 `0.2.2-rc.5`，等活体 mission 与 UI 卡片在 0.3.x 上
  通过后再单独提 pin。

## 2.10.0（2026-12-13）

### 新增

- **子会话的收件箱提示（#280）**：经标准注册路径（`define()`）注册的每个 Tower 工具，在子会话（worker、
  reviewer、survey）成功调用后，若该调用者仍有未读消息，结果会附带一个可选的 `inbox` 字段
  `{unread, latest: [{from, subject, at, broadcast}]}`。最多三条、主题截断到 60 字符、绝不含正文；
  发给 `all` 的消息计入并标记 `broadcast: true`；只读——只有 `tower_inbox` 会消费消息；tower 自身的
  调用、被拒绝的调用，以及 `tower_inbox` 自身的结果都不携带。没有新配置键（ADR 0015）。
- **评审结论是结构化的（#282）**：`tower_review.findings` 从一段散文变为 finding 对象数组。Tower 在受理时
  分配 `id`（`F<mission>-<n>`，同一 mission 单调递增、永不复用）；新 finding 只需
  `{severity: "p1"|"p2"|"p3", requirement, file?, line?, status?: "open"}`。关闭 finding 的唯一方式是在
  后续轮次里以同一 `id` 交回 `status: "fixed"`，或 `"wontfix"` 加 `note`；作者不能自己关闭。重复的 id、
  跨 mission 的 id、从未分配过的 id，以及试图重开已关闭的 id，都在写入前被拒，且不改 state、不消耗
  review 轮次。`tower_inspect({view: "findings", missionId})` 按 id 逐行列出开启与关闭轮次（ADR 0014）。

### 变更

- **重审必须回应每一个仍开启的 finding**：同一 mission 的下一轮评审若漏掉某个仍为 `open` 的 id，会以
  `invalid-argument` 点名该 id 并拒绝写入（不改 state、不消耗 review 轮次）。
- **`clean` 的含义收紧**：`clean` 现在等价于“所有 finding 都是 `fixed` 或 `wontfix`”；`findings: []`
  是合法的 clean（旧的 `"none"` 字符串消失）。非 clean 结论至少携带一个 `open` finding。
- **2.9.15 的“findings 是字符串”拒收规则被取代**：新结论必须是对象数组；散文、数字或单个对象仍以
  `invalid-argument` 拒绝。本版之前已存的散文结论按散文只读展示，不会被回填或改写（#314、#282）。
- **新的合并阻塞项 `findings-open`**：当被评审的 tip 上仍有 `p1` finding 开启时，`tower_merge` 拒绝并在
  blocker 里点名这些 id；`p2` 维持原有的 `not-clean` 行为。阻塞项注册表从 39 条增至 40 条（32 条 gate、
  6 条 merge、3 条 rebase）。
- **`tower_inspect` 广告六个只读视图**：描述从五个视图改为六个（新增 `findings`），改写后的描述为
  260 字符，仍在 300 字符预算内；`InspectInput.view` 的枚举随之增长，调用方无需改动。
- **广告表面与生成物按实测重钉**：`ReviewInput` 换成结构化 findings、`InspectInput` 增加第六个视图后，
  profile 输入字节变为 tower 26,406 B、worker 16,764 B、reviewer 8,903 B；`host:active` 15 个工具 /
  31,214 B，全开构建 23 个工具 / 42,058 B。`scripts/surface-baseline.json` 为两处形状变化各记一条
  ADR 0014 决策，`docs/reference/tools.generated.md`、`docs/reference/surface-budget.md` 与 README 的
  实时计数由生成器重生成。
- **结构化 findings 的界面展示暂缓**：评审卡片（`ui-bundle/client.cards.js`）仍只为旧的字符串 findings
  渲染逐行高亮；结构化 finding 的逐行展示留到 2.10.x（F184）。

### 修复

- **干净快照不会再自带 blocker（#282 尾随）**：属性测试的 clean-merge arbitrary 此前会生成一轮
  `status: "clean"` 却不关闭其 finding 的评审，使 `gate-monotonicity` 的“只新增 findings-open”
  在快照本就带该 blocker 时通过而什么也没证明；现在该 arbitrary 关闭所有开启行，属性本身也断言基线
  不含 `findings-open`。
- **打包清单补全（基线遗漏）**：`scripts/pack-manifest.txt` 补上 `host/tool-inbox.js` 与本版基线新增的
  两份 ADR（0014、0015）；此前 `pack:check` 在基线上就不成立。`tests/types-surface.test.mjs` 的宿主
  模块计数随新模块从 42 改为 43。

## 2.9.16（2026-12-12）

### 新增

- **`--isolate` 把负载下的失败分成两类（#302）**：`npm run test:shards -- --isolate` 用默认 reporter 解析
  失败批次里点名的文件，再逐个单独重跑。单独仍失败就是真实失败，退出码非零；单独通过（或在确认重跑中
  通过）是负载敏感，打印 `!!! LOAD-ONLY <file>` 并以 0 退出；批次失败但认不出文件则按失败关闭。判定带
  `attempts`/`confirmed`：一次通过记 `attempts:1`，先失败后通过记 `attempts:2, confirmed:false`，两次失败
  记为真实且 `confirmed:true`。`--summary <path>` 写出 JSON（默认 `<git dir>/test-shards-<stamp>.json`，
  不进版本库），含 `outcome`（`green`/`green-after-isolate`/`red`）、`totals`、`batches`、`isolated` 与
  `isolatedCommand`；转发 `--test-reporter` 会被拒绝，因为分类依赖默认 reporter。
- **定时压力通道（#312）**：`npm run test:stress` 并发运行负载敏感文件清单（#302 与 #312 两本账的并集），
  默认宽度 4，并逐个单独重跑失败的文件：单独通过说明是负载敏感、通道通过，单独仍失败就是真实失败、通道
  失败。`.github/workflows/test.yml` 增加只在 `schedule`/`workflow_dispatch` 运行的 `stress` 作业
  （ubuntu-latest、Node 24.9、30 分钟超时）；它不是必需的 PR 上下文，也不进 `npm run check`。
- **标签推送后的运行回执（#299）**：`npm run release:check -- --mode tag --tag vX.Y.Z` 在推送后等待该标签的
  CI 运行（默认最多 120 秒，`--tag-run-wait <秒>` 改上限，`--no-tag-run-wait` 跳过），打印
  `tag-run: <status> <conclusion>` 与运行 URL。只要 `gh` 能回答，没有出现运行、或结论不是 `success`，
  都以非零退出；`gh` 缺席（`tag-run: skipped (gh is not available)`）或存在但无法认证
  （`tag-run: not queried`）时保留状态检查的结论与退出码。推送前的
  守卫用 `--no-tag-run-wait`，因为标签还没有运行可等。发布文档新增第 6 步：确认标签运行并记录 URL。

### 变更

- **`tower_interrupt` 有界，并给出诚实的回执（#319）**：等待份额取工具声明的 120 秒预算减去 15 秒余量，
  作为 roster 读取、目录读取、投递停止与状态写入共用的一个绝对截止时间。截止时停下返回
  `{ok:false, interrupted:false, pending:true, requested:true, reason, details:{budgetMs, declaredBudgetMs, waitedMs, phase}, nextAction}`；
  `requested:true` 表示停止已经投递，只是状态还没写完，`nextAction` 给出重试或让下次 spawn/reconcile 收尾。
  目录里已经不存在的行（catalog-gone）不再留下 `active` 的假象：工具把它退休为 `retired`（一次 state 写入），
  回执 `{ok:true, interrupted:false, retired:true, entry, reason, details:{liveness, retired}, nextAction}`；
  已经是终态的行报 `retired:false` 且不被重写。无论走哪条路，工具在第一次等待前先写、且只写一条不带锁的
  `interrupt.requested` 活动行。
- **`tower_wait` 在预算内重试瞬时的状态读取（#315）**：`state.json` 读失败不再立刻回答 `unknown`；工具按
  250 毫秒起、逐次翻倍、上限 2 秒的退避在等待预算内重试，且不会越过截止时间。预算耗尽才回答
  `unknown`，并带 `attempts` 与 `lastReason`；第一轮就遇到 `not-initialized` 或 `ENOENT` 仍是立即终态
  （`attempts:1`），之后的读取成功则照常继续。`reached`/`timeout` 回执形状不变。
- **广告表面字节数上升 6 B**：`tower_interrupt` 的描述补上 `pending`/`retired` 回执后，`host:active` 为
  31,223 B、全开构建为 41,039 B；工具数、配置键、阻塞项与 schema 均未变，其余 profile 不受影响
  （它们不挂载 `tower_interrupt`）。

### 修复

- **取消的 spawn 在下一个写入前停下（#305）**：队列等待期间被取消的预检不再先写状态再报错：`tools/spawn.js`
  的四个 `reach()` 点改为 `assertLive()`，并在观测活动与 reconcile 之间新增 `assertLive('observe')`；演示
  测试在队列等待中取消，并断言没有 reconcile 写入。已经 `started` 的回合在放弃预检时保留队列槽位直到预检
  落定，因此 `spawn.depth` 继续把它计入、重试排在它后面。取得状态锁或 git 锁之后、临界区回调之前的取消会
  释放锁且不运行回调，错误仍是 `cancelled` 但消息说明锁已释放、什么都没写；`mergeLanded` 的文档收窄为只有
  被杀的合并子进程（`phase: 'git'`）才报告。
- **`upgrade:profile` 从漂移的锁文件恢复（#308）**：外部依赖漂移使安装失败于
  `Broken lockfile: no entry for '<package>@<version>' in pnpm-lock.yaml` /
  `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY` 时，脚本用 `--fix-lockfile` 重放一次安装；若 pnpm 随后因
  `minimumReleaseAge` 拒绝某个版本，报告点名 package@version 并给出要写进
  `<profile-dir>/pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 行；外部依赖的行会写进该文件并同时打印，
  绝不为 dsh-tower 自己生成排除（只打印、不写）。之后按打印的手工恢复步骤（`pnpm install --prefer-offline --fix-lockfile`、
  `node -p "require('./node_modules/dsh-tower/package.json').version"`）继续，而不是重跑脚本。

### 升级

- 这是补丁版本，无需迁移：状态 schema 仍为 v5，配置面仍为 63 个键 / 18 个 section，工具数仍为 23，阻塞项
  注册表仍为 39 条（31 条 gate、6 条 merge、3 条 rebase）。装到已有 profile：
  `npm run upgrade:profile -- --profile <profile> --version 2.9.16`（先加 `--dry-run` 看计划）。

## 2.9.15（2026-12-12）

### 新增

- **检查回执绑定提交（#310）**：`tower_test` 的回执带上 `{id, missionId, commit}`；`tower_mission` 新增
  `record_check`，用于记录在 Tower 之外跑过的检查（手工门禁、CI）。preflight 对每个声明过的检查给出四种
  判定之一——`passed at <sha>`、`failed at <sha>`（未绑定提交的旧回执只写 `failed`）、`no recorded run`、
  `no recorded run at <tip>`：旧 tip 的回执
  不再算通过，rebase 移动 tip 后警告会如实回来。仍只作提示，`checks-unverified` 绝不阻塞合并。
- **一个任务可以处于进行中（#268）**：`tower_mission` 新增 `task_start` / `task_stop`，每个 mission 最多
  一个 `in_progress` 任务；重复开始会被拒绝并点名正在运行的任务与两条出路，`task_done` 可以结束它；
  暂停或放弃在同一次 state 写入里把它退回 `open`。`tower_complete` 遇到运行中的任务以新的
  `tasks-in-progress` 门禁阻塞项拒绝，直接 `tower_mission({status:'completed'})` 同样被拒。
  `tower_inspect` 派生 `execution: executing|idle` 与 `taskInProgress`；没有新增生命周期状态，
  `SCHEMA_VERSION` 仍为 5。
- **聚合闸门每次完整 preflight 记一行（#294）**：`tower_inspect` 的完整 preflight 追加一条
  `gate.aggregate` 活动行，记录 mission、被判定的 tip、声明检查数、在该 tip 被证实的数量与比较基；
  doctor 增加一行只读提示，三种状态：`aggregate: last full gate passed at <sha>; N mission(s) merged since`、
  `aggregate: last full gate completed with blockers at <sha>; N mission(s) merged since`，以及无记录时的
  `aggregate: no recorded full gate`。它不阻塞任何合并，`partial` 结果不写行。

### 变更

- **阻塞项注册表变为 39 条（31 条 gate、6 条 merge、3 条 rebase）**：新增 `tasks-in-progress`；
  `docs/reference/blockers.md` 与中文镜像由生成器重生成，README、架构总览与两份工具参考里的实时计数同步。
- **广告表面的字节数上升**：`record_check` 与 `task_start`/`task_stop` 是既有工具上的可选字段，
  工具数仍是 23；`profiles.tower` 26,395 B、`profiles.worker` 16,753 B、`profiles.reviewer` 7,864 B、
  `host:active` 31,217 B、`preset:worker` 18,723 B、全开构建 41,033 B，均带 2026-12-12 的 ADR 0004
  决策记录。

### 修复

- **子代理预检的目录读取用它自己的预算（#316）**：观察阶段不再被固定的 20 秒读取常量卡住，份额改为
  `max(min(20 秒, 预算), 预算 − 60 秒)`：默认 180 秒预算给 120 秒，预算不高于 20 秒时给预算本身，
  两者之间给 20 秒；拒绝文案同时点名预算与可以调高的键 `spawn.preflightTimeoutMs`。
- **结论里的 findings 是一个字符串，越界即拒（#314）**：数组、数字、对象在写入前被拒绝并说明理由；
  `decision` 与 `checks` 同样校验。已存的逗号拼接记录仍按散文读取，旧记录不会变成逐字符的列表。
- **没有测试摘要的一次运行是 `inconclusive`，不是 `passed`（#320）**：`executed` 未知时按未证实处理
  （`executed === 0` 仍保留 #279 的理由），并在 Electron 宿主上给 `node --test`、shard 与 `tsc`
  子进程带上 `ELECTRON_RUN_AS_NODE=1`，不让它们启动第二个应用实例。

### 升级

patch 版本，无需迁移：state schema 仍为 5，63 个配置键，23 个工具。持久状态是增量可选的
（回执字段、`tasks[].status: "in_progress"`），新阻塞码 `tasks-in-progress` 进入注册表。
`npm run upgrade:profile -- --profile <profile> --version 2.9.15` 打印步骤，加 `--apply` 备份、安装并校验版本。

## 2.9.14（2026-12-11）

### 新增

- **活着的子代理会报告它是否在产出（#309）**：每次激活记录起始时间、最后写入、改动文件数与提交数，
  以及计数所依据的 `progressBase`；20 分钟没有任何产出时 roster 行带上 `stalled`/`stalledAt`，并把
  `edits`、`commits`、`last write`、`last event` 写进活动尾。只采样拥有可写 checkout 的 worker 行；
  reviewer 与 survey 行从不采样，读不到 checkout 的行保持 `progressUnknown`，而不是被猜测。
- **`tower_rebase` 按分支的真实 tip 判断（#311）**：分支在 Tower 之外被移动（手工 rebase、
  cherry-pick、reset）时，记录 tip 与真实 tip 不一致；调用返回 `externalTip` 与两个 sha，而不再回答
  `alreadyUpToDate`，也不再声称被审查的 tip 仍是分支 tip。每次判定分支 tip 的回复都带上判定所依据的四个事实
  （`recordedTip`、`recordedBase`、`actualTip`、`actualMergeBase`）；`adoptTip:true` 一次写回真实
  tip，`externalTip:true` 只读同一比较。
- **`tower_rebase` 能完成冲突后的重放（#311）**：rebase 停在冲突时记录冲突路径与 base/ours/theirs
  的 sha；`continue:true` 完成重放（抑制编辑器的 `git rebase --continue`，或操作者已手工完成的分支），
  `abort:true` 恢复 rebase 前的 tip 并清除冲突记录。
- **意外结束的子代理留下死亡记录（#265）**：意外结束的尝试带上 `at`（结束时间）、`resumable`、
  `remedy` 与 `partialOutputRef`，最后一个 worker 死亡时同一次 state 写入把 mission 标为 `blocked`
  并附 `worker-died`；`tower_inspect` 的 mission 详情与 doctor 都能读到该记录。doctor 新增
  `dead-attempts-recovery` 检查：24 小时内意外死亡且没有替代者、mission 又未结算的尝试，以及超过
  宽限期仍没有 roster 行的打开尝试，都会被点名。
- **目录读有界，回答给出未完成项（#239）**：所有活动观测走同一个 `observeCatalog`，整轮 30 秒、
  每个父目录 20 秒；超时的读取不再挂死工具，而是在结果里给出
  `unfinished:[{parent,reason,elapsedMs}]`。roster watchdog 在一轮进行中时跳过下一轮，doctor 新增
  按仓库统计的 `catalog-observations` 行，其判定取自最近一次完成的读取。

### 变更

- **唤醒会重置提交计数（#309）**：回合恢复时把 `progressBase` 清为 `null`，唤醒后的第一次采样只统计
  新回合写下的内容。
- **冲突后的 rebase 不再豁免重审（#311）**：`continue` 仍完成重放，但记录带上 `conflictResolved:true`，
  回复的 `reviewWaived` 为 `false`，陈旧 tip 门禁要求新的审查；只有无冲突的 rebase 保留豁免。

### 修复

- **行离开 live 集合时不再保留 `stalled` 判定（#309）**：每次转出 live 集合的 state 写入都清除
  `stalled`/`stalledAt`。
- **读完与执行之间消失的 rebase 按操作者已完成处理（#311）**：`continue` 不再把它记成空冲突，且
  判定同时接受 git 打印的两种拼写（`No rebase in progress?` 与 `no rebase in progress`）。

## 2.9.13（2026-12-10）

### 新增

- **preflight 有自己的 60 秒预算（#301）**：`tower_inspect` 的 preflight 视图用尽预算时返回
  `status:"partial"`、`unfinished` 与一条 `hint`，而不是被宿主 120 秒上限杀掉、什么都不返回；
  只关心阻塞项时可用 `plan:false` 跳过解析计划。
- **每次 `tower_send` 投递都有 20 秒上限（#296）**：超时返回 `timedOut:true` 的诚实回执——消息仍在
  收件箱、roster 行不被修补、也不声称唤醒成功——并写一条 `send` 活动行。
- **升级 profile 有了脚本（#298）**：`npm run upgrade:profile -- --profile <dir> --version <x.y.z>
  [--apply]` 默认只打印五步；`--apply` 才备份、改两份 profile 文件、运行 `pnpm install` 并核对
  安装版本。
- **回合（turn）成为持久记录（#295）**：spawn 与每次成功唤醒各开一条，`tower_complete` 关闭它完成的
  回合，`tower_send` 的显式中断关闭它停止的回合，`tower_inspect` 的 mission 详情显示最近三条。

### 变更

- **`tower_inbox` 为每个读者持久化真正的 `ackAt`（#253）**：一次锁写整批，第二次 `include_read`
  读到同一个时间戳且 `unreadRemaining` 为 0；返回值新增
  `counts:{pending,deadLetter,total}`，目标代理已 retired/failed/missing/interrupted 且无替代者的直接
  消息标记为 `deadLetter`。广播只按读者记入 `readBy`/`readAt`，不携带确认时间。
- **`tower_inspect` 声明的超时从 120 秒降到 90 秒（#301）**：低于宿主预算，让内部的部分结果先于
  宿主的强杀返回。
- **零测试运行不再算通过（#279）**：测试类命令退出码为 0 但一个测试都没执行时，`tower_test` 与
  `tower_verify` 的 test 类检查记为 `ok:false`、`inconclusive:true`、`reason:"no tests ran…"`，保留
  退出码与输出尾部；`tsc`/文档类检查不受影响。

### 修复

- **超时回执保留已记录的回合中断（#296 R256）**：`timedOut:true` 的回执保留它已经记录的 turn 停止，
  并报告真实的 `elapsedMs`。
- **卸载段标注为当前未验证（F165 / #304）**：文档不再把 `remove_bundle` 写成可用路径，并指向 #304。
- **合并的 deadline 说明改为“一个窗口与两次 state 锁等待”**（F155）。

## 2.9.12（2026-12-02）

### 新增

- **每次死亡都有死因和账本记录（#265）**：state 新增可选 `attempts` 数组，记录每次激活的 `started`
  与结束。子代理消失时，Tower 对结束分类（`crash`/信号、`timeout`、`quota`、`provider`、
  `cancelled`、`interrupted`、`report`），并在一次 state 锁内只写一次：尝试结束、roster 迁移、
  恰好一条 `kind:"agent-died"` 的 `tower` 消息和一条活动行。消息带 attempt id、mission、死因、
  是否可恢复与下一步，因此 `tower_inbox` 既是通知也是去重记录——同一 attempt id 再报一次是
  no-op。账本上限 500 条，只裁剪最早的**已结束**尝试，`started` 记录作为证据永不逐出；目录仍
  报告子代理 `running` 时尝试保持打开（#287），`failed` 行只是记账，不是死亡证明。
- **目录读有界，adopt 有明确的操作者出口（#286/#239）**：adopt 与 spawn 预检共用一次有界读取，
  每个父目录 20 s 上限、最多 4 个并发；超时父目录记为 `unavailable: observe-timeout` 并保留
  `parentAuthoritative:false`，绝不改写成空目录（#F83）。读失败时 adopt 返回 `unjudged` 行、
  `counters` 与两条相位活动；唯一受支持的退役途径是
  `tower_init({op:"adopt", retireUnreadable:true|"<name>", confirm:"RETIRE_UNREADABLE_CATALOG"})`，
  它只退役本次调用中父目录确实读不到的行，并在行上写 `outcome`/`outcomeAt`/`retiredBy:"tower"`。
  `worker-status-unknown` 阻塞码点名该动作，不再需要手工改 state.json。`tower_init` 的 adopt 路径
  按 live roster 上限（64 × 20000 ms，串行）计入，声明从 4080000 变为 5360000 ms。
- **变更类工具默认只回摘要（#290/#292）**：`tower_spawn`、`tower_mission`、`tower_teardown`、
  `tower_merge` 的默认回复只带变更事实（`changed`、placement、一行 decision 等），`full:true`
  返回此前的完整对象；批量 mission 的 `changed` 逐项给出。`actor` 允许裸字符串 `"tower"`，规范化
  为 `{name:"tower", role:"tower"}`，其他字符串以期望形状明确拒绝。
- **已落地分支的 stale-base 有自己的下一步（#291/#293）**：门禁发现基线不包含分支 tip 时，先用
  一次祖先判断区分“落后”与“已落地”；已落地时同一 `stale-base` 阻塞带 `details.landed:true`，
  detail 指向 `tower_merge({missionId, record:{reason, commits}})`，`resolutionPlan` 给出
  `record-landed-merge` 而不是 `rebase`——因为 rebase 只会回答 `alreadyMerged`。`tower_inspect`
  的 preflight 也输出该事实，`docs/reference/blockers.md` 的 `stale-base` 行同时陈述两种变体。

### 变更

- **liveness 是证据判定，不是行状态（#287）**：roster 与单 agent status 行带 `liveness`
  （`live`/`quiet`/`gone`/`unknown`，附目录事实与 `lastObservedAgoMs`/`lastHeardAgoMs`/
  `attemptId`）。`live` 压过任何 Tower 写入的行状态；`quiet` 是“不能证明已停止、也不能证明仍在
  运行”，无法观测的工作中子代理是 quiet 而不是 dead。调度遵循同一对象：`tower_interrupt` 对
  `live` 执行中断，对 `quiet` 只投递停止并记录 turn 停止（`interrupted:false`，不写终态、不关
  尝试），`gone` 幂等 no-op，`unknown` 拒绝并给出证据；`tower_spawn` 只拒绝 `live`，替换
  `quiet` 需 `op:"takeover"`；`tower_teardown` 保留 `live`/`quiet`/`unknown`，只移除 `gone`。
- **新增 `worker-died` 阻塞码（38 个）**：权威巡检结束某个仍 `active` 的 mission 的最后一个打开
  尝试时，同一次 state 写入把它标为 `blocked` 并附 `worker-died`，detail 点名死因、attempt id
  与补救；有其他 live worker 的 mission 不受影响。doctor 新增 `dead-attempts`/`stopped-attempts`
  两个检查：前者对 24 小时内意外死亡且无替代、mission 未移动的尝试告警，后者报告未完成 mission
  的普通结束。

### 修复

- **记录替代 worker 会清除 `worker-died`**：spawn 的 state 写入同时清除该阻塞；手工途径仍是
  `tower_mission({clear_blockers:true})`。`spawnedAt` 晚于结束时间的 roster 行也会让 doctor 的
  `dead-attempts`/`stopped-attempts` 视该尝试为已替代。
- **发布证据块不再用文字绕过计数检查（#293）**：`scripts/check-docs.mjs` 现在同时拒绝数字与词形
  （如 “a single skip”、“one failure”），`tests/README.md` 的发布块只能点名跑过的门禁，实测总数
  留在 COMPATIBILITY 最新一行。
- **中文 2.9.10 迁移说明修正（#288）**：写明配置面由 60 个键 / 16 个 section 变为 62 个键 /
  17 个 section，与英文页一致。

## 2.9.11（2026-11-30）

### 新增

- **每次 Tower 调用都可带计时信封（#271）**：`diagnostics.timing`（默认 `false`）给成功结果加上唯一
  一个可选键 `timing:{requestedAt, completedAt, durationMs}`（epoch 毫秒；`completedAt` 不早于
  `requestedAt`，`durationMs` 恰为两者之差），并给被拒绝调用抛出的错误附同一信封；两条只能返回字符串
  的 Tower 模式守卫则把信封以 ` [timing: {...}]` 追加在拒绝原因之后。实现只在 `host/tool-timing.js`
  一份，由 `define()`、直接注册的 `tower_mode` 与两条 deny 守卫共用；输出契约是全部 `SCHEMAS` 共用
  一个 `timingEnvelopeSchema`。不写 state、activity 或回执，关闭时输出逐字节不变；配置面 62 → 63 键、
  17 → 18 个 section。
- **每个工具声明自己的外层 deadline（#246）**：`ToolDefinition.timeoutMs` 由 `host/tool-deadline.js`
  按工具声明，取值为它所包裹的内部预算（配置窗口、该路径能进入的每一次 state-lock / git-mutex 等待，
  以及 60 s 余量）之上的天花板，因此挂载的 Host 超时策略可以在调用越过回合时以 `TOOL_TIMEOUT` 停止
  它。声明是配置与调用参数的上界，不是第二个旋钮：`tower_merge` 把有效窗口夹到 1800000 ms 的
  `mergeWindowMs` 上限。逐工具数值表见 `docs/reference/tools.md`。

### 变更

- **阻塞阶段响应调用方的取消（#245/#246）**：`exec.signal` 现在贯穿可能超过回合的阻塞阶段——spawn
  队列等待、目录读、state/git 锁等待、test discovery 与 `tower_verify` 子进程、`tower_wait` 轮询，
  以及运行中的 git 子进程。被取消的调用停在相位边界，以目录化的 `cancelled`（可重试，第 46 个错误码）
  失败，`details:{cancelled, tool, phase, elapsedMs}` 指出停在哪里，绝不伪装成 `tool-internal` 或
  `spawn-unavailable`；在相位边界观察到的 abort 之后不再取锁、不记回执、不写状态（abort 若落在取锁
  之后、临界区回调之前，回调仍会执行——F154 条目 3），spawn 回滚在同一调用的剩余时间里抑制取消。
  spawn 队列等待报告 `waitedMs` 与队列深度。只有合并子进程被杀（`phase:'git'`）时，被取消的 `tower_merge` 才附带
  `mergeLanded` 和 tip 事实——合并已经落地时，重试只会核对并记录它，不会合并第二次；在 git 互斥锁或
  state 锁等待中被取消则只报告相位，不带落地事实。
- **外部 workspace 锁只拒绝编排面（#238）**：Tower 模式会话仍保留完整 owner 派生 deny 清单，但仅因
  另一会话持有 workspace 锁而被阻塞的会话保留不会破坏 Tower 状态的会话本地工具（`todo_write`、
  `create_goal`、`get_goal`、`update_goal`），只失去编排行。拒绝信息指出持有会话、其 root 与持锁开始
  时间（记录的 `since`；没有该字段的旧记录把最后心跳标为 `last active`，绝不冒充开始时间），且只有当
  持有者的模式条目仍在本进程内时才打印 branch（跨进程缺口记为 F147）。出路按字面可执行：在持有会话
  执行 `/tower off`，或仅在记录的 PID 被证明已死、或撕裂记录已过宽限期时用 `tower_recover`
  （`action:"clear-workspace-lock"`、`confirm:"CLEAR_WORKSPACE_LOCK"`）移开记录后重试；活着的其他
  会话持有者绝不会被原地接管，不可读的锁仍失败关闭。
- **一次调用只付一次读取成本（#240）**：每次工具调用共享一个调用帧：仓库解析在帧上只做一次，
  `tower_inspect` status 的 state 文档从六次解析降到一次（以文件 mtime+size 签名作依据，`writeState`
  丢弃、`persist:true` 绕过、全部变更工具禁用该 memo），整页分支 tip 由一次容错 `for-each-ref` 回答。
  `tests/perf-latency.test.mjs` 用计数而不是墙钟钉住：dashboard 与单 mission status 均为 1 次仓库
  解析 / 1 次 state 解析 / 2 个 git 进程，且关闭签名会重现旧的六次解析。
- **teardown 用有界池移除工作树，每批只提交一次 state（#261）**：移除阶段改为 4 条 lane 的有界池
  （`app/teardown-pool.js`），同一批所有候选共用一次 `writeState` 和一次 revision 跳变，锁次数从 3N
  降到 2N+1；一个候选失败只保留它自己、不中止兄弟；批处理中途 revision 被推进则以 `stale-base` 失败
  关闭，绝不覆盖别人的提交。
- **`tests.timeoutMs` 是整轮发现的预算（#245/#246）**：第一条 discovery 命令拿到配置值，后续命令拿到
  `min(配置值, 剩余时间)`，没轮到的命令以“运行预算已花完”记录，而不是静默消失；一轮因此不会花掉
  `MAX_COMMANDS ×` 配置预算。

### 修复

- **移除 Tower Codex 旧版导入（#270）**：`adapters/legacy.js` 只保留 DSH 旧版 state 导入；`T####`
  命名空间、`retired` → `abandoned` 状态重映射与 `baseBranch` 格式探测全部删除。旧格式 payload 以
  `invalid-argument` 拒绝，错误消息说明该导入已在 2.9.11 移除、最后一个支持版本是 2.9.10，并且不写
  快照、不创建 `legacy/`、不改变 state。已经记录过旧快照的 state 文档仍可正常加载：
  `legacySnapshots`/`legacyMaps` 为 `Type.Unknown()`，无迁移、无 schema 版本变化。产品文案与文档改称
  “旧版 DSH 状态文件”；`scripts/check-docs.mjs` 新增守卫，除 CHANGELOG、ADR 与升级迁移说明外不允许
  该名称重现。
- **生成文档与 property 总表恢复真话（F149 / F150）**：F149——shapes 参考的生成器源仍承诺一个随旧
  导入器消失的状态重映射，`docs:check:generated:shapes` 因此为红；修在
  `scripts/generate-shapes-reference.mjs` 并重新生成，而不是手改生成页。F150——
  `tests/property/config-resolution.prop.mjs` 手工维护的 surface 总表仍写 17，`diagnostics.timing`
  使其变成 18；把 `diagnostics` 命名进 `SURFACES` 后，PR 与 long 两层都回到 128/128。

## 2.9.10（2026-11-29）

### 新增

- **一次调用把"内容已落地"的合并记录成 `merged`（#248，P0）**：分支内容已经在 base 里、但最新评审不是
  clean@tip 时（评审后 tower 手改、tip 前移、cherry-pick 落地），此前 `tower_merge` 永远拒绝：
  `not-clean` / `tip-moved` / `stale-base` 三条 blocker 互锁，`tower_rebase` 又回答"已经包含，去调
  tower_merge"，而 `merged` 只允许 `tower_merge` 写——一个已经发布的分支会永久停在 `completed`，连带
  reanchor、新 mission 的规划与 teardown 全部被挡。现在 `tower_merge` 接受 `{record: {reason, commits?}}`：
  仅当 tip 的内容确实已在 base（祖先，或 `git cherry` 证明补丁等价）时生效，写下 `mergedCommit`（整合
  提交）、`landedBasis`（`review-superseded` / `content-equivalent`）与一条 activity；此前的拦截改为第
  37 个 blocker `landed-unrecorded`，其 detail 直接给出 record 调用。`tower_init({reanchor:true})` 与
  `tower_teardown` 用同一套落地判断：reanchor 不再被"已落地但仍 completed"的 mission 挡住，teardown 也
  不会删除尚未记录的落地分支的工作树（reason 写明先 record）。
- **`lockHolds` 让 lock-holds 日志有界（#224）**：`dsh-tower/lock-holds.jsonl` 此前只追加，几百次工具调用
  后到 MB 级，而 `tower_inspect` 的 doctor 行会 `readFile` 整个文件取 200 个样本。新增
  `lockHolds.maxBytes`（默认 4 MiB，0 关闭轮转）与 `lockHolds.retention`（默认 5，1–100），按
  `activity.*` 的形状轮转，把最新 N 份留在 `lock-holds.jsonl.1..N`；doctor 行改为跨新旧文件共用 **64 KiB**
  总预算、从最新文件往前采样，并同时报出采样窗口与各分段字节总数，所以轮转刚发生时 p50/p95 描述的是最新
  样本，而不是一个几乎空的 live 文件。
- **记录的 base 不再只靠分支名（#249）**：`state.base` 原本只是一个分支名，发布后删掉 release 分支，所有
  读取点（merge / gate / freshness / provision / plan / rebase / diff / completion footprint）都会
  `git rev-parse` 失败。现在 `tower_init` 同时记下 `baseCommit`（40 位）与可选的 `baseTag`，解析顺序为
  `refs/heads/<base>` → `baseCommit` → `refs/tags/<baseTag>` → `refs/remotes/origin/<base>`，并把来源
  （`base` / `baseCommit` / `baseTag` / `origin`）一路带进 blocker、activity 与 completion footprint；
  分支消失而锚点还在时，报错给出可执行的三步恢复（`git branch <base> <commit>`、从 tag 建、或
  `git fetch origin +<base>:refs/remotes/origin/<base>` 后再 `tower_init({base, reanchor:true})`）。
  doctor 增加一行：分支能解析为 pass，只剩锚点则 warn 并附恢复命令。

### 变更

- **目录读只为真正的决策付费（#239）**：`observeActivity` 接受 `missions`，只从这些 mission 的**非终态**
  roster 行为 parent 推导，因此"一个 mission 没有存活行"就是零次目录读。`tower_spawn`（全新 spawn 0 次、
  takeover 1 次且复用 pre-flight 的观测）、`tower_merge` / `tower_rebase`、`tower_send`（单目标只看目标行）、
  `tower_teardown`（只看仍持有工作树或 sandbox 的 mission）都改为按需读取；多个 parent 用 4 路并发。不传
  `missions` 的批量调用（status / preflight / tasks / watchdog / interrupt）行为逐字不变——终态行仍然可能
  有正在运行的子代理。`#F73` 的证据语义不变：空列表仍是"证据缺失"，读取失败或被取消仍是
  `parentAuthoritative=false`。
- **`spawn.preflightTimeoutMs` 默认 30000 → 180000（#239）**：一次 parent 读要把该 parent 对整个会话日志的
  投影读完，本仓库实测单次数十秒（会话日志 42.85 MB、574 个会话目录），30 s 的默认值会让 takeover 在正常
  机器上也超时。新默认覆盖一次完整读取；`observe` 阶段超时的文案不再建议"启用 subagents 服务"，而是说明
  慢在 `subagents.listDescendants`、给出耗时，并提示重试或调高预算。`phase activate`（Host 建立子会话）的
  耗时不属于目录读，已作为证据补在 #239 与 #245/#246 的输入里。
- **`tower_send` 的打断与唤醒说实话（#244 / #243 / #241）**：`interrupt:true` 只标记"本轮已被打断"
  （`turnInterruptedAt` / `turnInterruptReason` + activity + revision），不再写终态 `interrupted`——此前
  一次打断会让被重定向的 worker 永远无法 `tower_complete`，还会让同一 mission 能再 spawn 一个 worker；
  `tower_interrupt` 仍是 dispatch 级停止。被唤醒的停止态代理会把行修回 `active` 并清掉终态/缺席标记。
  目录不可观测时，`wake:true` 现在要么明确拒绝并给出去处，要么如实回报收据，绝不声称"已唤醒"。
- **`tower_teardown` 只信手里有的证据（#242 / #227）**：目录读失败或没读到存活行时，处于
  `reserved` / `active` 的签出一律保留，reason 写明"行状态 + 目录不可读"；孤儿清扫只把"空目录或只含依赖
  链接"的残留视为可删，链接只解链不跟随，真实文件与仓库外链接一律保留并点名。
- **工具卡片与阻断行改用原生控件（#254 / #255）**：文件目标改为原生点线链接（带
  `openFile(path, {line})`），inspect 药丸改为注入样式表实现的原始几何（11px/16px、999px 圆角、
  `opacity` 过渡、`hover` / `:focus-visible` / `(hover:none)` 三态），不再手写内联样式。

### 修复

- **`tower_test` 的成功载荷不再带 `undefined` 键（#236，P1）**：`error: receipt.error ?? undefined` 会让
  Host 的 lossless-JSON 校验拒绝一个**已经跑完并落盘**的套件，调用方只看到
  `value is not lossless JSON`。现在返回前深拷贝并丢弃自有 `undefined` 键（保留 `null/false/0/''`，稀疏
  数组直接报错），并有 `assertLosslessJson()` 守卫扫描全部工具输出。
- **lock-holds 轮转补回主线（#224）**：实现此前只存在于 `tower/m182-...` 分支，main 上没有 `lockHolds` 键；
  本次按原提交 cherry-pick 回来，冲突只落在生成文件与文档。
- **`tests/doctor-ownership.test.mjs` 的 5 MiB 种子不再恰好等于上限（F135）**：记录长度整除 5 MiB 时会生成
  正好 5 MiB 的日志，`size > 5 MiB` 断言会随进程 pid 宽度间歇失败；现在多种一条记录。

## 2.9.9（2026-11-27）

### 新增

- **`tower_mission` 的 `widen` 可以一次推迟所有冲突邻居（#219）**：给 mission 扩围此前必须
  手工把每个重叠的 planned mission 逐个 `deferred:true`、改完再逐个恢复，而 2.9.8 之前的不
  重叠检查连依赖关系都不看，所以一次扩围经常要试三四轮。现在单 mission 形式接受
  `widen: {mode: "refuse" | "defer-conflicts", restoreDeferrals, keepStatus}`：`refuse` 仍是
  默认并逐字保留旧文案，`defer-conflicts` 一次写完推迟，返回 `{mode, deferred, restored,
  statusKept}`；`restoreDeferrals` 把同一批恢复。只有 planned 邻居可以被自动推迟——active 的
  报 `a deferral would strand in-flight work`，completed 的报 `only a planned neighbour can be
  deferred`，都不动 state。`keepStatus` 让扩围后保持 `completed`，省掉"扩围把已完成 mission
  打回 active"这一步。
- **完成记录会写下这次真正改动过的文件（#222）**：`tower_complete` 接受可选的 `files`，
  但权威来源是分支 diff，不是调用方声明——声明的文件只并入并集，diff 里没有的会被
  `footprint-mismatch` 注记指出，绝不硬失败。记录形如
  `{insideScope, outsideScope, widenAt, widenedTo, changed, declared}`，diff 范围与合并门禁
  完全一致（`merge-base(baseTip, branchTip)..branchTip`，并尊重 checkout 的大小写模式），
  所以一个路径不可能"对完成记录在内、对审查在外"。`tower_inspect` 的 preflight 把
  outside-scope 文件作为数组放进 blocker details，reviewer briefing 只在真有越界文件时才印
  这一节。
- **`tower_inspect` 的 `status`/`roster` 尊重分页契约（#233 / #207 后续）**：`status` 默认
  20 行、上限 100，并把生效的 `limit` 连同 `total`/`nextOffset` 一起回显（降级响应也回显），
  `missionId` 收窄到单个 mission。shipped briefing 的 Rules 段因此多了一条"窄读"规则：
  用 `{view:"status", missionId}`、`limit`/`offset`、`{view:"roster", agent, tail}`，因为
  一次无界的 status/roster/doctor 转储足以吃掉整轮上下文——本会话有两个子代理因此死掉。

### 变更

- **`tower_spawn` 的 pre-flight 有界、可取消、可观察（#237，P0）**：此前 pre-flight 里
  `observeActivity` 的一个 `listDescendants` 可以无限期不返回，`enqueueSpawn` 又按仓库串行化
  且没有等待上限，于是一次卡死会让该仓库此后的每次 spawn 永久排队，而没有任何阶段日志能说明
  卡在哪。现在整段 pre-flight（仓库队列加上 `reserveRoster` 之前的每一次读取）跑在一条
  `spawn.preflightTimeoutMs`（默认 30000，1000–600000）期限之下，配置解析出仓库值后只按剩余
  预算重新计时；超时以 `spawn-unavailable` + `details {phase, elapsedMs}` 失败。`exec.signal`
  现在贯穿 `observeActivity` 与每一次 `listDescendants(parent, signal)`，读取被取消或失败时
  保持 `parentAuthoritative=false`——绝不把"证据缺失"记成"没有子孙"。spawn 队列变成计量队列，
  等待超时以 `details {phase:"queue", waitedMs, depth}` 结束并让链条继续，`spawnQueueView`
  已接入 status 视图。每个阶段写一条 activity，队列结算再写一条；拿到 tower 句柄之前的记录
  按顺序缓冲回放。期限一到时，写入阶段会先复查再动手，已经写下的东西按序回滚并以
  `details.rollback` 如实上报，而不是在文案里承诺"什么都没写"。
- **一条被拒绝的 spawn 不再删掉别人的东西（#237 R3/R4）**：reviewer spawn 失败时，
  `created` 曾被同时当成"工作树"和"评审副本"的声明，于是被拒的评审会删掉被审 mission 自己的
  工作树与记录——现在两者分开（`worktreeCreated` / `worktreeCreatedAt`），删除前还要用
  `createdAt` 做归属证明并在第二把锁里重新验证。detached survey 的 sandbox 事实是裸路径
  字符串，旧的形状判断因此永远走 `none` 分支：目录还在、mission 还记着它，调用方却被告知
  已释放，重试就撞 `sandbox path already exists`；现在归一化后按真实路径分支，`kept` 文案
  带路径。
- **未声明的顶层入参被拒绝，而不是静默丢弃（#230）**：转发逻辑曾逐键拷贝，所以一个插件不认识
  的键会被安静扔掉，调用仍然返回 `ok: true`（`task_add` 就这样在一次真实会话里消失过）。现在
  在 `define()` 的派发缝隙里，参数先与声明的 `parameters` 比对，多出来的键以
  `invalid-argument` 拒绝并点名工具、未知键、已声明键、别名键与 `repoRoot` 例外；嵌套值不受
  影响，开放 schema 的用户自定义输入仍然全收。
- **I/O 拒绝带码、路径与阶段（#228）**：`ENOSPC`/`EMFILE`/`ENFILE`/`EIO` 此前会以裸 Node 错误
  逃逸（一次真实的 `tower_merge` 只得到 `ENOSPC: no space left on device, write`）。现在
  state 读取/写入、activity 追加、锁创建、合并记录、配置写入每一个落盘缝隙都翻译成同一个
  `state-io-failed`，带 `details {code, path, phase}`、`retryable: false`，并且绝不留下半份文档；
  doctor 新增 `disk-space` 行，低于 64 MiB 时失败并点名卷。工具错误码 44 → 45。
- **死掉的 worker 留下证据，也留下下一步（#231 / #232）**：roster 行在标脏时会带
  `residue {at, filesChanged, branch, tip, dirty, cause?}`，只在该 worker 真的留下改动时
  才写到 mission 的 `predecessorResidue`，并随下一次 spawn 进入 successor 的 briefing；最近的
  一次死亡覆盖上一次，干净的死亡会清掉它，F73 的自我复活与正常完成也会清掉它，且只有 worker
  的残留才算数（死掉的 reviewer 的评审副本不算）。`agent … is stopped; a stopped worker cannot
  report completion` 与 reviewer 前置条件两条拒绝现在都带 `nextAction`，其中一条直指"短暂
  bookkeeping worker"这条路——此前它只存在于会话记忆里。
- **遗留目录清扫认得链接，释放过的路径不再挡住清扫（#227 / #234）**：只含 `node_modules`
  junction 的 mission 目录此前永远清不掉（"not an empty directory; kept"），而合并后已经
  `worktreeRemovedAt` 的路径又被当成"仍被引用"而跳过检查。现在先 unlink 链接（不跟随）、
  再证明为空、最后删除；真文件、指向仓库外的链接、仍在用的 checkout 各自保留并点名原因；
  `leftoversReleased` 出现在每种报告分支里。
- **briefing 教怎么窄读，status 诚实分页（#233）**：见新增一节。
- **prose 里的表面数字和证据账本都被门禁（#223 / #229）**：`docs:check` 现在扫描随包文档里的
  `N 个工具` / `N tools` / `N[,NNN] B` / `N[,NNN] input bytes` / `mounts N` 及其全部动词变形，
  与 `scripts/surface-baseline.json` 和实时测量比对；历史段落必须用
  `<!-- tower-surface-history YYYY-MM-DD: … -->` 显式标注，且其值必须在基线里可查，否则失败。
  `tests/README.md` 的 `## Release evidence` 成为唯一的证据落点，最新块由同一门禁检查，并且
  **拒绝**声明数/pass/skip/失败数/文件数/耗时——那些是一次运行的记录，属于 CI job log。
  顺带查出三份文档把全量构建总量写成 32,792 B，实测是 32,794 B。

### 修复

- **`tower_wait` 把"读到一半文件消失"当成未初始化（F118）**：`Tower.load()` 先 `exists()`
  再读，文件在两步之间消失时抛出裸 `ENOENT`，而 `readState` 只识别 `not-initialized`，于是
  等待方被告知"state 不可读"。两者对等待者含义相同，现在一并映射。并发 4 份复现（修复前
  1/4 红），修复后 4/4 绿。
- **`release:prepublish` 跑 `docs:check`（F114）**：发布前链路此前漏了这条门禁，所以一段
  被改坏的 prose 数字只在 CI 才会红，而 `pack:check` 放行。`tests/release-gate.test.mjs`
  的链路断言同步更新。
- **runbook 重述已经落地的遗留目录规则（F112）**：`docs/operations/runbook.md` 仍写着"只清空
  目录"，而实际规则是"空，或只含解析到仓库/工作树根内部的链接"。
- **`tower_inbox` 的测试不再传它从未声明的参数（F113）**：`2.1 delivery` 夹具把 `agent` 传给
  `tower_inbox`（该工具从 actor 推导读者），在 #230 开始拒绝未声明键之后，它就是 shard
  batch 2 里唯一的红。
- **reviewer 的拒绝点名可执行的路（F109）**：`reviewer requires a completed mission` 与
  "没有工作树"两条拒绝现在带 `nextAction`，分别指向"先让 worker 留下 worktree 与提交"和
  "让 owner 完成，或起一个短暂 bookkeeping worker 去完成再 `tower_complete`"；blocker 句子本身
  逐字不变，`planned` mission 仍走目录里的通用文案。
- **`node_modules` 链接成为 mission worktree 的一等字段（F103）**：`MissionWorktree` 声明
  `nodeModulesLink {target, path, createdAt}`，`assertWorktreeRecord` 拒绝非对象链接、缺
  `target`、以及类型不对的 `path`/`createdAt`，并新增 schema↔types 双向同步门禁。

## 2.9.8（2026-11-22）

### 新增

- **`tower_wait` 给出一条有界阻塞读取（#201 / ADR 0012）**：此前没有任何工具能「等到某个目标
  稳定」，调用方只能自己写轮询循环，而 `tower_inspect` 的只读视图又与一切 role preset 的非阻塞
  契约冲突，所以新增的是工具而不是第六个视图。它只接受一个目标（`missionId` 或 `agent`）与
  `until`（`settled` 默认 / `completed` / `inactive` / `any-change`），`timeoutMs` 限定在
  1000–600000 之间（默认 30000），每轮重新读一次 `state.json`，跨等待不持有 state 锁、不写
  state 或 activity，返回且只返回 `reached`、`timeout`（带最后一次有界观测）或 `unknown`
  （目标不存在或目录读不出来，缺席不算超时）。构建表面因此 21 → 22，随包 profile 挂载 17 个
  工具；它是 tower-only，worker/reviewer 的工具数不变。
- **`tower_inspect` 的 `status`/`roster` 接受单个 `agent`（#207）**：读单一路径不再整表返回：
  `agent` 按名字或 agent id 选中一行，`roster` 只回 `{agent, activity}`，`status` 只回该行、
  绑定 mission 与有界 activity，`tail` 取最近 N 条（默认 5、上限 50）。`status` 上的 `tail`
  必须搭配 `agent`，否则以 `invalid-argument` 拒绝而不是静默忽略；`compact:true` 把两处
  agent 视图压到身份四元组 `{name, role, missionId, state}`（`status` 另留
  `{id, status, kind}`），activity 尾巴单独成字段。`sinceRevision` 的边界也在契约里写明：
  `status` 只回过滤后的 mission 条数，roster 行只来自 `roster` 视图且不受它过滤，只有 spawn、
  interrupt、roster 三类写入会打行戳，`tower_plan`/`tower_mission`/`tower_complete`/
  `tower_test`（测试回执）/merge/review/worktree 写入只推 revision 不打戳。
- **`tower_verify` 让 reviewer 有可复现的只读执行面（#202）**：reviewer 此前只能复述 worker 的
  叙述：它的 preset 只有 read/glob/grep 加 `tower_inspect`，没有 shell，也无法复现任何断言。
  新工具只跑一个封闭白名单：`{kind:"tests", files:["tests/xxx.test.mjs"]}`（1–30 个、必须落在
  mission 工作树内）、`{kind:"tsc"}`、或共享 25 文件分片计划中的**一个** `{kind:"shards", batch:N}`
  ——永远不是整仓套件、永远不是 shell、永远不接受字符串命令，全部参数在第一次执行前校验完毕。
  每次检查写入 `mission.testRuns` 一条回执，结果行 `{check, kind, command, status, exitCode,
  durationMs, summary, truncated, runId}`，`status` 为 `passed`/`failed`/`timeout`/`error`/
  `unavailable`（缺 `node_modules` 时给出 `spawn.nodeModules:"link"` 这条补救），`timeoutMs`
  5000–600000（默认 120000）超时会杀掉整棵进程树而不是留下孤儿子进程。工具归 reviewer 所有
  （`ROLE_TOOLS`、`PRESET_ALLOWS['tower-reviewer']`、授权矩阵），worker preset 不动，所以宿主
  阶梯不移动：构建表面 22 → 23，reviewer 5 → 6 个工具 / 7,260 输入字节，`preset:reviewer`
  7,342 → 9,202 B，tower 仍是 15 个工具 / 18,871 B，随包 profile 挂载 18 个。
- **`tower_mission` 支持批量修改（#216）**：大改动（例如一次给十几个 mission 加同一条 blocker）
  此前要串行调用并各自推 revision。现在 `missions[]`（每项与单条同形）或生命周期 shorthand
  `ids[]` 可以一次提交，`atomic` 只在批量下生效且默认为 `true`：一次 `withStateLock`、一次
  revision、每个 mission 一条 activity 加一条 `mission.bulk`，任何无效或未知 id 都会在写入前
  回滚整批；`atomic:false` 按顺序应用并逐项回报 `{id, ok, mission?, error?, code?}`。单条输出
  不变，`accept`/`accept_note` 仍只属于单条（人工验收不能被批量制造）。
- **`tower_plan` 支持 `dry_run` 与计划内的 `key` 依赖（#217）**：`dry_run:true` 走完全部校验
  （scope、key、deps、重叠、组件）却不写 state、不创建 mission、不推 revision，返回
  `{dry_run, ok, revision, missions:[{index, key?, wouldBeId, title, kind, scope, deps, overlaps}],
  problems}`，`wouldBeId` 就是该 mission 将得到的 id，`deps` 已解析成 id，`problems` 是完整
  清单而非第一处失败；真实 plan 失败时在 `details.problems` 给出同一份完整清单。mission 上的
  `key` 只在本批内可被 `deps` 引用（trim 后 ≤64 字符、不能是 `M<n>` 形状、必须唯一、绝不持久化），
  依赖可以写既有 id、key 或 would-be id，环仍在创建任何东西之前被拒绝。
- **`spawn.nodeModules: "link"` 让工作树看见依赖（#218）**：工作树默认没有 `node_modules`，任何
  需要依赖的自检都会落到 `unavailable`。新配置键 `spawn.nodeModules`（`none` 默认 / `link`）在
  选择 `link` 时把 `<worktree>/node_modules` 建成指向基线检出已安装依赖的 junction，并把
  `{target, path, createdAt}` 记进 `mission.worktree.nodeModulesLink` 与 roster 行；目标必须先存在，
  否则 spawn 以 `invalid-argument` 拒绝并给出补救。配置表面因此 58 → 59 个键，仍是 16 个 section。
- **`tower_init({op:"adopt"})` 返回工作树残留报告（#204）**：adopt 只分类、绝不修复。对每个带
  记录工作树的非终态 mission 返回 `{id, status, branch, tip, lastCommit, worktreePath,
  dirty:{files, paths, sample}, lastActivityAt, class, suggestedAction}`，`class` 为 `dirty`、
  `clean`、`unmerged`、`missing`、`external` 或 `unknown`（探测失败一律降级为 `unknown`，不谎称
  干净），`suggestedAction` 直接给出下一步（干净时为 `none`）。它不改变 `retire_missing` 语义。
- **完成证据可以引用 `runId`（#206）**：`tower_complete` 的 `checks` 接受 `{name, runId?, command?,
  exitCode?, evidence?}`，`runId` 必须指向本站 mission `testRuns` 里的回执，未知或外来 id 在写入
  任何 state 之前就被 `invalid-argument` 拒绝；没有任何回执佐证的 `command`/`exitCode` 断言会被
  preflight 报成 **advisory** 的 `checks-unverified` 警告——防护是把关提示，绝不进入 `blockers[]`、
  绝不翻转 `ok`。
- **`tower_mission({task_add})` 追加任务（#212）**：补一条/几条任务此前要重排整个任务表。
  `task_add` 接受 1–20 个非空字符串（每个 ≤200 字符），按顺序追加为 `open` 任务且不改既有
  索引；planned、active、paused、blocked 都允许，completed/merged/abandoned 以 `invalid-transition`
  拒绝且不写 state，所以追加出来的 `open` 任务会让 `tower_complete` 保持关闭直到完成或丢弃。

### 变更

- **基线不一致时 `tower_plan` 与 `tower_spawn` 直接拒绝（#215）**：在错误分支上规划会成功，
  然后在合并时把 mission 搁浅，这是最昂贵的可预防失败。两个工具现在写任何 state 或启动任何
  agent 之前，都把实时 HEAD 与 `state.base` 对比；不同分支（或 detached HEAD）抛
  `[tower:base-mismatch]`，同时点名两侧并给出两条补救：检出记录的基线，或在没有在途 mission 时
  运行 `tower_init({base:"<branch>", reanchor:true})`。被拒绝的调用不写 state；`status` 同时展示
  base 与 head 并带警告，`reanchor` 的拒绝信息点名挡路的 mission id。新增这一个错误码，工具错误码
  43 → 44。
- **preflight 给出有序的解决步骤、顺序与环（#208）**：每个 blocker 现在带一个有序的 `resolution`
  列表，结果顶层带 `order`（依赖合并先做、再 `rebase`、最后剩下的步骤），并用 `cycle` 报告
  `null` 或一个点名相关 mission id 的 `dependency-cycle` 结论加一条 `break-dependency-cycle`
  步骤。不能合并的依赖（survey）被计划成 `complete-mission` 而不是 merge；blocked mission 的
  任务追加与解决顺序在同一份结果里对齐。它仍然只是诊断，从不 merge 或 rebase。
- **死掉的子代理留下诊断（#210）**：roster 行除 `stale` 外新增 `lastObservedAt`（目录最后一次
  权威目击）、`failureReason`（上一次激活失败的原因，任何非失败结局都会清掉它）与
  `previousOutcome`（被替换的旧行留下的结局，先记录再退役）。`agent-not-resumable`、
  `unknown`/`missing` 活动现在有据可查，而不是只剩一个消失的行。
- **读视图可以投影（#211）**：`tower_inspect` 的 `status` 支持 `fields:["id","status"]` 精确投影，
  `diff` 支持 `stat:true` 用逐文件 `{path, added, deleted}` 替换补丁字节（二进制为 `null`），
  `doctor` 支持 `checks:true` 与 `compact:true`，非终态 mission 带 `worktreeDirty` 与
  `uncommittedPathCount`（每个 mission 至多一次有界 `git status`，读不到时为 `null`）。大仓库的
  一次读取不再必然把整个补丁塞进上下文。
- **`release-notes` 参数加固（#213）**：`--since` 只允许出现一次且必须命名一个已存在的 tag；缺参、
  未知 flag、非法版本、`since >= version` 或空窗口都以退出码 2 失败，`--check <file>` 逐字节
  比对；此前一个拼错的参数可以安静地写出错误的 Release 正文。
- **空的 review checkout 壳会被清扫（#214）**：checkout 内容被删掉后目录可能留下来，而
  `git worktree list` 已经不再报告它。teardown 现在清扫工作树根下直属的空壳（`removeSandbox` →
  `isEmptyDirectory` → `removeEmptyDirectory`，非空目录留给操作员），并把「真的空」与
  「目录里是别人的工作树」区分开；目录枚举与删除成为可选 `StorePort` 能力（`readdir`/`rmdir`），
  不支持的 store 会报告 `leftoversUnavailable` 与警告而不是把整个根当成空。doctor 同步提示这一限制。

### 修复

- **teardown 绝不顺着自己没创建的链接走（F100）**：`spawn.nodeModules:"link"` 记录的那条
  `node_modules` junction 在 git 删除之前被单独解除，目标永远不动；工作树顶层只要还有未记录的
  链接或 junction，整个 checkout 就以 `keep` 决定留下并给出 `links` 原因。删除之后残留的顶层条目
  在**不递归**的前提下被处理：解除记录的链接、保留未记录的链接与文件、只删除被证明为空的目录，
  逐项写进 `residuals`，被解除的记录链接写进 `nodeModulesLink`。
- **`tower_verify` 绑定到它的 mission（F104）**：仅有 reviewer 角色并不够，roster 行必须记录在
  被验证的那个 mission 上，否则一个 reviewer 可以对着别人的工作树跑检查并把回执写进别人的
  `testRuns`。绑定走单一的 `requireMissionParticipant` 规则，`actor.missionId` 与
  `args.missionId` 不一致时拒绝，`runId` 的措辞也同时补上 `tower_verify`。
- **`tower_test` 与 `tower_verify` 共用一次进程树终止（F105）**：`tower_test` 带着一份一个月前的
  win32 终止顺序副本，先直接杀 pid 再 `taskkill`——此时 taskkill 以 128 退出、不再枚举后代，
  `node --test` 的每文件子进程活过了超时，而回执已经写着 `status:"timeout"`，调用还卡在孤儿
  进程持有的管道上。CI 从未发现它，因为 POSIX 分支（`process.kill(-pid)`）是对的，而没有任何
  Linux leg 会诱发超时。现在 `adapters/process-tree.js` 是两个适配器唯一的
  `killProcessTree`/`killTreeWin32`/`TREE_KILL_BOUND_MS` 实现（仍位于 `adapters/**`，所以
  `child-process-surface` 规则继续成立），排序只在共享模块里断言一次，`tests/interruption.test.mjs`
  用真实进程做的回归证明后代不会活过 3 s 超时。

## 2.9.7（2026-11-21）

### 新增

- **计划中的 mission 可以改自己的 scope 而不启动（#205 / F93）**：`tower_mission({scope})`
  对 `planned` mission 现在替换围栏而不是扩大围栏：mission 保持 `planned`，`scopeGeneration` 加一，
  不会被启动。它只绕过「scope 只能给 active/completed 改」这条状态门槛，仍然走 widen 重叠检查：
  新围栏与另一个拥有路径、尚未 merged/abandoned 的 mission 重叠时仍会被拒绝，除非对手已暂停或标记
  `deferred`；拒绝信息点名重叠的 mission，并提示显式排序。`active`/`completed` 仍按原来的 widen
  语义处理（扩大并启动）。只要不与其它拥有路径的 mission 重叠，计划阶段的调用者不必再先启动再改，
  排序不再逼出不必要的工作树。
- **widen 的 `allowMissingScope` 逃生口现在真的可达（#205 / F93）**：通过注册工具 widen 到尚不存在的
  路径时，此前只能看到一句「先声明未来路径」，没有任何入口；现在 `tower_mission({scope,
  allowMissingScope: true})` 会接受该条目，`invalid-argument` 的 nextAction 也直接点名这个参数。
  这个标志只属于输入，不写进 state；每次使用记录一条 `scope.unverified` 活动，mission 之后的计划
  编辑与 widen 同样可以使用它。
- **`deferred` 让 mission 暂时退出 widen 排序，计划阶段也能暂停（#205 / F93）**：tower-only 的
  `deferred: true` 适用于 `planned` 或 `active` 的 build/artifact mission，把它移出 widen 重叠检查，
  其它 mission 随后扩大 scope 不会被它挡住；`deferred: false` 让它重新入列。该字段持久化在 mission
  上，默认不存在，并在 `tower_inspect` 的 mission 摘要里以布尔值显示。`planned → paused` 现在必须
  携带显式的 `pause_cause`（`active → paused` 缺省仍归一为 `user`），`paused → planned` 清空原因
  且不要求恢复授权（只有 `→ active` 走 `mode.requireResumeAuthorization`）。
- **`tower_plan` 会警告「整仓 `**` 围栏压住同批在途 mission」（#205 / F93）**：新建 mission 的 scope
  含 `**`，而其它拥有路径的 `planned`/`active` 非 deferred mission 仍在途时，plan 结果返回一条非阻断
  警告：点名被围住的 mission id，并建议把准备发布这类整仓 mission 放到最后、标记 `deferred` 或先暂停。
  警告码进入受制裁的 blocker 注册表（36 个稳定码），生成参考为它渲染自己的段落，而不是借用 merge
  blocker 的叙述。

### 变更

- **`tower_send` 默认不再打断运行中的 agent（#203）**：普通 `tower_send` 现在把消息送达运行中的接收者
  并让它继续当前回合，打断需要显式 `interrupt: true`（仍为 tower-only，且在 activity 未知时也会被
  应用并记录 roster interrupt）。`wake: true` 用于让已停止的 agent 启动新回合：消息先持久化到收件箱，
  目标无法恢复时返回新的 `agent-not-resumable` 错误并带下一步；activity 无法读取时绝不声称目标已停止。
  每次投递的结果回执带 `{target, pushed, interrupted, woke}`，有需要报告的情况时另带 `reason`。
  配置里的 `send.interruptDefault` 仍被钉为 `false`，与代码默认一致。
- **scope 条目必须落在跟踪文件上，不再默默接受拼错或未来的路径（#200）**：`tower_plan` 在既有的
  目录展开之前，用 `git ls-files` 校验每个条目（目录先被收集以便识别目录形条目，存下来的围栏仍是
  展开后的形式）；如果条目的地界内有跟踪文件、但条目本身匹配不到任何跟踪文件，则以
  `invalid-argument` 拒绝，点名第一个失败条目、最近的存在前缀和至多五个候选，
  `details.problems` 逐条给出原因，`details.operation` 标明 `plan` 或 `widen`。`**`、`.`、目录形条目、
  当前无跟踪文件的整棵未来树以及仓库根下的字面量仍然合法。确实要创建新路径的调用者显式传
  `allowMissingScope: true`；它只在输入里生效，不持久化，并记录一条 `scope.unverified` 活动。

### 修复

- **doctor 不再把宿主自己的 group 锚点当成 loader 冲突（F89）**：2.9.6 修好 loader 行读取后，健康的
  0.2.2-rc.5 安装会把发行版 `tower` group 行（`id: tower, group: true`，宿主行 `tower-host` 在其下）
  误判成第二个加载器，doctor 直接报冲突。现在该 group 及其整棵子树被识别为 Tower 自己的行：只有
  启用的行参与计数（被禁用的重复行仍算已安装、但不会挂载），旧式顶层单行布局继续通过；只要多于
  一个启用的 `dsh-tower` 行就失败（外部行只决定点名哪些 id），loader 读不出来时仍是 `warn`，
  不是硬失败。
- **`agent-not-resumable` 有了目录条目，静态守卫也不再漏掉模块内常量（F91）**：`wake: true` 唤醒失败
  的错误码正式进入 `ERROR_CODES`（工具错误码 42 → 43），带有触发条件、不可重试与下一步说明。错误
  目录的守卫现在会解析同文件 `const` 字符串作为第一个参数，保留 120 个字面量下限，负例在遇到未
  收录的常量时确实变红；`tools/send.js` 里「目录单独跟踪」的过期注释与守卫对拼接字面量的错误解释
  也一并修正（F94、F95）。
- **唤醒回执不再声称没有发生的唤醒（#203 / F91 R168）**：activity 目录为空或读不出来时，`tower_send`
  过去会把目标当成已停止并报告 `woke`；现在只把它当作「无活动的证据」，三个状态之外不猜测，
  回执里的 `woke` 只在该 agent 真的被恢复时出现。
- **新字段与新叙述在状态、参考和证据里一致（M147、M148）**：`tower_inspect` 的 mission 摘要现在
  显示持久化的 `deferred`；`broad-scope` 警告进入注册表后，blocker 参考为每个 warning 行渲染自己
  的段落（F96、F97）；surface 阶梯按 M141/M142 后的真实字节重新测量（F92）；同一批 plan 里已被
  状态包含的 companion mission 不再重复出现在警告 id 与正文中（F98），无路径形状与错误状态的
  deferred 拒绝也拆成两句准确的话（F99）。

## 2.9.6（2026-11-20）

### 新增

- **工具卡片接回原生 affordance，长结果不再被硬截断（#195）**：Tower 的 `tower_*` 工具卡片重新消费宿主
  提供的 `openFile`、`loadImage`、`inspect` 与 `useDisclosure` 座位：结果里的文件路径是可点击的链接
  （带行号），图片可以预览，卡片有 inspect 入口和带 `aria-expanded` 的展开/收起。正文超过可视高度时
  在固定 260 px 的滚动区内换行滚动，先前「最多六行 + `nowrap` 省略号」的硬截断被删除，长 blocker、
  审查发现与完成报告可以读完；收起态仍是宿主原生的一行，不使用自绘标题栏。
- **孤立工作树有了显式的清理入口（#185）**：`tower_teardown({orphans:true})` 会扫描工作树根目录下没有
  mission、沙箱或审查记录引用的 checkout，并为每一个给出一条决定。只删除干净的检出；脏检出保留，注册
  仍在但目录已消失的条目执行一次 `git worktree prune`；主检出、任何被 state 引用的路径与根目录之外的
  路径永远保留。普通 teardown 不会看它们，`dry_run` 只预览决定，不删除也不 prune。doctor 新增
  `worktrees-orphans` 检查，列出未被记录的检出。
- **每一种外部非工具能力都有记录在案的立场与代价（#188、#189）**：forge、liveshare、plugin-manager 与
  auto review 不经过工具拒绝面，现在各自在能力立场清单里有一条 `warn+allow` 记录，写明检测方式、Tower
  中可用的替代以及拒绝会失去什么。doctor 的 `foreign-capabilities` 检查会列出当前挂载的组合并给出处理
  方式；auto review 与委派子代理固定 `never` 审批的冲突由测试钉住——Tower 不默认拒绝该预设，因为拒绝会
  拿走一个 Tower 并不替代的逐调用评估能力。
- **拒绝能力 → 替代路径的单一页面（#191）**：新增中英双语的「Tower 模式拒绝的能力与替代」页面，逐条
  记录每个被拒绝或仅警告的能力、替代路径、覆盖程度（full / partial / none）与用户代价。文档检查会在
  拒绝面新增属主或工具时要求同步一行，避免清单与实现分叉。

### 变更

- **支持宿主提升到 DSH 0.2.2-rc.5**：支持清单、mount smoke 宿主 pin、CI live matrix、COMPATIBILITY
  最新行与拒绝清单的「已审查 pin」一起移动到 `0.2.2-rc.5`。`support:check` 要求这些位置逐字一致，
  `deny:check` 在支持 pin 前移而清单未重新审查时失败并点名两处构建。Node.js 下限仍是 24.9，`engines`
  与其他下限未变。
- **teardown 的机械行为更可预测（#182–#184、#186）**：mission 工作树的删除与沙箱/审查 checkout 一致，
  对 `EPERM`/`EBUSY`/`EACCES` 做有界重试（最多 3 次，退避后仍失败才报错），结果记录实际 `attempts`；
  `dry_run` 现在预览到期 mission 的归档动作（`archivePreview`）；`exclude` 中未匹配任何 mission 的 id
  会作为 `keep` 决定返回（`unmatchedExclude`），不再被静默忽略；doctor 对「N 个终态 mission 的工作树
  仍在等待 teardown」给出建议。这里没有新增配置键，也不会自动删除任何工作树。
- **`create_worktree` 保持可用，但不再隐形（#187）**：Tower 模式继续允许工作树工具，同时 doctor 的
  `worktrees-orphans` 会把未被 state 记录的外部 checkout 列出来。Tower 不承诺管理这些检出，但不再让
  它们无声存在。
- **停靠 chip 与浮层条对齐原生 chrome（#196、#197）**：状态浮层移到顶部，采用原生 toast 的位置、
  radius / shadow / 字体 token 与 160 ms 入场，`prefers-reduced-motion` 下关闭动画，并移除字面量
  z-index；composer 停靠的 chip、mode 与结果摘要共用一个无边框的 StatsPills 基座（原生 `1px 8px`
  内边距、20 px 行框、`radius-sm` 与随外观缩放的字号），以「圆点 + 文本」呈现，不画边框、填充或
  hover 效果，不再像另一个组件家族。

### 修复

- **拒绝清单不再落后于受支持的宿主构建（#190）**：清单枚举所用的构建、已审查的支持 pin 与每个属主的
  构建例外现在分开记录并互相校验。支持 pin 前移而清单未重新审查时，`deny:check` 会同时点名两个构建并
  要求重新生成，而不是留下一个悄悄过期的工具清单；`0.2.2-rc.3` 之后六个 tool-* 属主继续跟进，agent-team
  属主因安装约束留在完整的 rc.1 构建，例外逐包记录原因。
- **doctor 的外部能力检测读取真实的加载树（#188、#189）**：外部能力的检测不再依赖对加载行的假定，而是
  从真实的 cordis loader 行与服务名读取（包括 liveshare 的实际服务名）；检测结果因此与宿主实际挂载的
  内容一致，而不是与一份手写猜测一致。

## 2.9.5（2026-11-19）

### 修复

- **撕裂的 workspace 锁可以从工具路径恢复（F87）**：会话被强行终止时，可能留下写了一半的
  `<git-common-dir>/dsh-tower/tower.lock`。此前这条无法解析的记录会让**所有** Tower 工具——包括
  `tower_recover`——都以 `[tower:workspace-busy]` 拒绝，会话无法自救。现在可解析的持有者记录行为
  完全不变；只有空、纯空白或无法解析的撕裂记录，才会在 30 秒宽限期后被下一次获取自动回收并改名为
  `tower.lock.recovered-<timestamp>`（只改名，绝不删除）。`tower_recover` 本身也不再被 workspace
  门禁挡住：`status` 报告 `workspaceLock` 的路径、字节数、mtime 与持有/撕裂/不可读状态，新增
  `action:"clear-workspace-lock"`（确认串 `CLEAR_WORKSPACE_LOCK`）用于显式修复；`workspace-busy`
  的拒绝信息也会给出锁文件路径、字节数与 mtime，让人一眼看出是哪个文件卡住了。
- **live UI 检查的 toolview 键表不再落后（F85）**：可选的 live UI 检查不再写死 #163 之前的十二个键，
  而是从 `ui-bundle/client.helpers.js` 的 `TOOL_NAMES` 派生期望键表，再与已注册的九个 keyed 工具视图
  比对，差异会给出 expected/actual。这是开发者检查工具的改动，用户可见行为与打包内容不变。

## 2.9.4（2026-11-19）

### 修复

- **工具卡片收起时就是宿主自己的那一行（M116）**：Tower 的 `tower_*` 工具卡片不再手绘标题栏，收起态直接渲染
  原生 `DisclosureRow`——与其它工具相同的 24 px 进程行、14 px 图标、本地化工具名、2 px 分隔点，以及跟随
  外观 text-size token 的一行省略摘要；展开/收起走宿主的 `useDisclosure()` 座位，收起时不存在自绘正文。
- **展开体改用原生 io-card（M117）**：卡片展开后是宿主通用的工具结果表面——`bodyWrap > ioCard`，内部由
  `ioSection`（label/value）行组成，相邻 section 之间以 `ioDivider` 分隔：颜色、字号与圆角全部取自宿主
  token（`--dsw-alias-border-l1`、`--dsw-alias-markdown-code-block`、`--dsw-font-markdown-code-block-small`、
  `--dsw-radius-lg`、`--dsw-alias-label-caption/secondary`、`--dsw-alias-state-error-primary`）。收起态保留
  原有的 `data-tower-*` 属性，随包的九个 chunk 不变。
- **模式拦截行也是原生行，并说中文（M118）**：Tower 模式中被拦截的工具不再显示手绘卡片，而是同一条原生进程
  行：本地化的友好工具名，加上 warn 色 token 中的「Tower 模式中不可用」，展开后同样是 io-card，分「原因」
  「下一步」两节。宿主那句英文拒绝只作为识别输入，不再出现在可见文案里；17 个默认被拦截工具都有了本地化
  名称，自定义拦截工具保留自己的名称；缺少 primitives 词时不再注册影子行，由宿主渲染自己的行。

## 2.9.3（2026-11-18）

### 变更

- **客户端体积预算改为只量逻辑，翻译目录有了自己的数据守卫（F67）**：2.9.2 的客户端总量停在
  2,177/2,178 行，只差一行；其中 `client.locales.js` 是 133 个键的中英对照目录（181 行数据），
  每加一条界面文案都要增长，而预算内唯一能腾出空间的办法却是删代码或注释。体积棘轮现在对客户端
  **逻辑**求和——排除 `client.locales.js`，仍须落在 1980 行的 90%–110%（1,782–2,178）之间，今天是
  1,996 行，余 182 行；单个文件（含目录）仍不超过 400 行，随包的九个 chunk 列表不变。目录改由数据
  守卫约束：en/zh 键集一致、133 键下限与 260 键上限、每个值是非空字符串且不超过 240 字符、目录区域
  不得出现 `function`/`=>`/`require`/`import`，整个文件不得 `require`/`import`。取舍记入
  `docs/adr/0011-client-budget-covers-logic-not-locale-data.md`，`ui-bundle/README.md` 的预算段落
  同步改写。无加载器、宿主或表面改动，没有新的配置键或状态字段。

### 修复

- **忙碌的 Windows 主机不再把没碰过的测试文件判红（F10）**：独占创建锁记录时，杀毒过滤、索引器或
  并发读取可能短暂占用文件名，Windows 返回 `EPERM`/`EBUSY`/`EACCES`，此前一次失败就冒泡成假红。
  `adapters/lock.js` 的 `createLockFile`/`createLockFileSync` 现在只重试这三个瞬时错误，退避表为
  `[10,20,40,80,160,320,640]`（合计 1,270 ms，含在 1,500 ms 预算内）：其他错误原样抛出，`EEXIST`
  永不重试——它仍是单飞信号；`adapters/persistence.js` 转出这些常量与函数。`#92` 的心跳断言不再
  押注固定墙上时钟，而是用 doctor 自己报告的 `heartbeatAgeMs`/`staleAfterMs`/`ageMs` 推导陈旧性，
  并新增“PID 存活、只因心跳过期而判陈旧”的确定性用例；`#93` 的 git 互斥用例改用 `settleOrReach`，
  等可观察的合并/初始化事件或操作本身落定，60 s 只作为进程卡死的护栏。新增的
  `tests/lock-kernel.test.mjs` 钉住“只重试这三个错误码、且重试有界”。
- **受限 Windows 主机多了有界的本地套件入口（F10）**：`npm test` 仍按 CI 的方式并行跑，一个文件
  一个进程；但在多代理共用或资源紧张的主机上，并行压力会让与改动无关的文件变红。新增
  `npm run test:shards`，把 `tests/*.test.mjs` 按 25 个文件一批顺序执行（`-- --size N` 可调），
  不 fail-fast，逐批与总计都有汇总，任一批失败即退出 1；`tests/test-shards.test.mjs` 钉住它与
  `npm test` 完全相同的文件集。CI 行为不变，仍运行 `npm run check`。

## 2.9.2（2026-11-18）

### 变更

- **`tower_plan` 的目录形 scope 现在覆盖整棵子树（F18）**：scope 条目此前按纯文件 glob 匹配，
  规划 `docs/guide` 不会覆盖 `docs/guide/quickstart.md`，任务只能越出围栏去改门禁要求的文件。规划
  （以及 `tower_mission` 的 scope 放宽）现在会在规划检出里对每个裸条目探测一次：命中目录时存成
  `docs/guide/**`；带显式尾分隔符的条目即使目录尚未存在也按目录处理，`.` 展开为整棵树 `**`。glob、
  文件、未知路径与无法 `stat` 的条目保持原样；已存在 mission 上的 scope 永远不会被重写，
  `fileInScope` 仍是纯 glob 匹配器。
- **随包与默认的 `spawn.staleMs` 提高到 30s（F73）**：默认值从 15000 改为 30000，随包
  `cordis.patch.yml` 同步为 30000，长于三次 10s 看门狗轮询；配置参考已重新生成。缺席判定改为
  “连续 2 次缺失、跨 2× 窗口”（见修复节）。
- **发布类型面开始被真实检查（F12）**：新增 `tsconfig.types.json`（`skipLibCheck:false`，只包含
  `types/index.d.ts`，`types:["node"]`、`lib:["ES2022"]`），`types:check` 增加
  `types:check:declarations` 一步并纳入静态门禁链。新检查立刻发现一个发布缺陷：
  `@deepseek-ai/schemastery` 只在全局 `Schemastery` 命名空间声明 `TypeS`，旧的
  `import('@deepseek-ai/schemastery').TypeS` 解析不到成员，`TowerConfig` 实际是 `any`；别名改为
  `Schemastery.TypeS` 并 `import type {}` 载入声明。别名不再是 `any` 后 `tsc --noEmit` 又暴露三处被
  掩盖的可空性错误，仅在类型层修正。

### 修复

- **状态锁被强制接管时静默丢失更新（F24、F15、F20）**：状态锁被接管（操作者恢复、锁回收，或迟到的
  心跳复活旧记录）后，写入会基于另一个写入者已替换的 revision 发布文档：八个并发写入者最终只落地
  七个 revision。互斥仍是快路径，保证改为文档 CAS——`withLock` 记录本次事务可能替换的
  `state.json` 字节，`writeStateLocked` 在原子 rename 前（verify 钩子内）与 rename 后分别校验锁记录
  与落地字节，冲突时报可重试的 `state-lock-lost-update` 或 `state-lock-ownership-lost`。锁心跳
  `touchLock` 在 rename 前后比对记录字节，失败返回 `false` 并清掉临时文件；handle 的 `lost` 只在
  记录可读且不再携带本进程 token 时置位，心跳只为自己的 token 发布字节。
- **提交窗口仍有盲区：`state.commit.lock` 与按 revision 判读（F24、R123）**：`state.json` 的校验
  结束于一次盲 rename，强制状态锁恢复可以在校验与 rename 之间落地一整份外来提交，随后读取回自己的
  payload，两个写入者都报成功。`writeStateLocked` 现在在最终校验前获取短命的 `state.commit.lock`
  （O_EXCL；只回收可证明已死的 PID；≤2 s 重试预算；失败返回带持有者 PID/token 与路径的可重试
  `state-commit-busy`），并在 `finally` 中覆盖原子写与回读；锁序固定为 state lock → commit mutex。
  回读按 revision 判定：字节相同为 `ok`；磁盘 revision 更高说明本次提交已落地、后继者在其上继续，
  记为 `superseded` 且不再重试；其余才是可重试的 `state-lock-lost-update`。`writeJsonAtomic` 增加
  仅测试使用的 rename 前后接缝，回归测试在接缝中执行强制接管；去掉互斥即可复现“B 的更新被吞掉”。
- **`tower_recover` 现在也回收 `state.commit.lock`（F71、F70、F68）**：`status` 与
  `clear-stale-lock` 复用同一确认串与 force 语义检查并移动提交互斥，结果返回 `commitBackup`；记录在
  读取后变化时以 `expectedRaw` 拒绝移动，活 PID 没有显式 opt-in 绝不强制清除，`force` 先清提交互斥
  再移动状态锁。不可读的状态锁/提交互斥报告为 `{unreadable:true,path,error}`（不再折叠成 `null`），
  需要 force，且只把原始字节重命名到唯一的 `.recovered-<timestamp><tick>` 备份，从不删除；doctor
  只读地报告 `commitLock`/`commit-lock`。`StorePort.stat` 正式声明 `{mtimeMs,isDirectory()}`，scope
  围栏改读这个已声明能力而不是鸭子类型；`git-mutex-budget` 的加速心跳 CAS 改为可重试，消除测试竞态。
- **活 worker 不再被判死（F73）**：空的 `listDescendants` 回答不再具有权威性——看门狗只有在每个父
  会话都至少返回一行时才扫掠；一次缺席需要“连续 2 次缺失、跨 2× `spawn.staleMs`”，计数持久化在
  名册行上，未确认的缺失以 unknown 交给扫掠。worker 自己的 `tower_complete` 到达宿主时，会在完成
  任务自己的状态锁事务内复活自己的 stale 行（并发扫掠使 revision 失效时最多重试 3 次），接纳后按
  `completed (self-report)` 映射为 inactive；其他终态仍然拒绝，接纳只容忍调用者自己的 stale 行。
  看门狗记录观测后会重读名册，把未判定的行按 unknown 传递，避免“没有观测”被当成“观测到缺席”。
- **`tower_init({op:"adopt"})` 不再把空 catalog 当成缺席证据（F83）**：只有至少一行返回的
  `listDescendants` 回答才算权威；空回答或抛错时，相关行既不算在场也不算缺席，而是连
  `parentStatus` 原因进入新的 `unjudged` 列表，观测计数保持不变。`retire_missing` 在权威 catalog 下
  保持原义（仍需两次观测），否则走 `missing`。
- **桌面宿主（asar）的版本识别（F65）**：桌面宿主位于 `resources/app.asar`，普通 fs 读不进去。
  版本来源现在的可信顺序为：非空的 `DSH_VERSION`/`DSH_HOST_VERSION`/`npm_config_dsh_version`；
  `DSH_INSTALL_DIR` 及其父目录、以及 asar 容器对应的 `app.asar.unpacked` 副本中**首个可读**的
  `package.json`；已挂载的 `app`/`runtime`/`host` 服务；最后才是 profile 安装的
  `@deepseek-ai/dsh*` 依赖，且明确是非权威来源。空/纯空白环境变量视为缺失，不再遮蔽后面的来源；
  可读的父目录包不能再覆盖安装包（此前最后一个可读候选会赢）；profile 命中即使版本匹配也永远只报
  warn，不会判 pass。doctor 的 `environmentContract` 新增
  `hostVersionSource`/`hostVersionSourceDetail`/`hostVersionAuthoritative`/`hostVersionProbes`/
  `hostAsar`，探测逐条记录 hit/miss/skipped、原因与被更高优先级顶掉的候选；定位 profile 时
  `os.homedir()` 抛错也记为 miss，不再冒泡。
- **用户可见文案不再出现内部标识（F22、F69、F82、F84、F79、F80、F77、F75）**：客户端字符串目录与
  preset 运行时错误改写成“用户能开关的能力 + 插件页处置办法”，不再点名配置键、工具 id 或命令；
  `tower_spawn` 预检与 doctor 错误改称插件页可见行（如 Lease coordination）并给出具体下一步；
  preset 错误、计划拒绝、审查提醒与健康提醒同样去掉内部 id；审查关闭（review-disabled）剩下的
  三个渲染面也收口。`check-components` 增加客户端目录加载器、`ERROR_COPY` 解析器与自测，任一表面
  出现配置键、工具 id、命令或术语漂移都会让 `docs:check:components` 失败；自定义 preset id 属于
  操作者，按原样展示。预检不再覆写 review-disabled 那一句，角色契约是唯一来源（错误码与 next 步骤
  不变）。
- **两个会制造假红/假阻塞的测试与文档面（F29、F72、F78、F74、F76、F81）**：events 生命周期夹具的
  每个 git 调用都带 `-c core.autocrlf=false`，种子 README 写显式 LF 字节，并断言 checkout、提交后
  状态干净且 mission 分支只带 `src/a.txt`，不再因宿主 `core.autocrlf=true` 报假 out-of-scope；类型
  测试恢复被字面换行吞掉的断言；退役过时的 preset-id 断言并刷新验证清单；`tower_recover` 描述同时
  说明状态锁与提交互斥两道闸门；README 与 README.en 的 stale 窗口与随包 30s 一致，并新增防漂移守卫。

## 2.9.1（2026-11-17）

### 变更

- **survey 派工不再被输出契约判成硬失败（F60）**：`tower_spawn` 的输出里 `worktree` 仍为必填，但允许
  `null`——survey 任务不建分支工作树，按放置语义给 `null`（读取共享检出，或 `survey.sandbox:"detached"`
  的一次性 sandbox）；此前输出校验会把已经启动成功的 survey worker 报成失败。
- **终态任务的工作树已被外部删除时，`tower_teardown` 会记录移除（F61）**：目录已不存在的终态任务补写
  `worktreeRemovedAt`，decision 带 `repaired:true` 与原因 `worktree directory was already gone; the removal
  was recorded`，不再留下一条永远无法清除的 worktree 记录。`tower_inspect` 的 `doctor` 视图把这类终态任务
  在 `worktrees` 检查里降为 advisory warn，并汇报 `N removed by teardown` 计数；活跃任务的工作树缺失仍
  `fail`，脏工作树仍 `warn`。
- **宿主版本识别的兜底探测（F62）**：`detectHostVersion` 增加 `DSH_INSTALL_DIR`（及其父目录）下
  `package.json` 的探测，rc.3 桌面构建因此可被识别为已验证宿主；都识别不到时，doctor 的详情报出探测过的
  全部来源（`DSH_VERSION`、`DSH_HOST_VERSION`、`npm_config_dsh_version` 与安装目录）。
- **Windows 行尾写入规范化（F58）**：Git 写类子命令（merge、rebase、checkout、switch、restore、reset、
  cherry-pick、revert、am、apply、pull、`worktree add`、`stash apply|pop`）统一带
  `-c core.autocrlf=false`，读类（status、diff）保持用户/环境设置。修复用户级 `core.autocrlf=true` 时
  Tower 自己的检出看起来像越界改动、进而把任务假阻塞在 out-of-scope 门禁上的问题。

### 修复

- **失败派工遗留的 reserved 名册行会把任务彻底楔死（F57，含 R116 的 checkout 收割与 F64 守卫）**：派工
  失败后残留的 `reserved` + `agentId:null` 行现在会被安全收割——两阶段执行（锁外清理一次性 review
  checkout，锁内复核仍是同一份预留后删除），清理失败则保留该行：spawn 预检以带路径与处置建议的错误报出，
  `tower_init({op:"adopt"})` 则在 `unreaped` 列表里给出；预留行新增可选 `reservationId`，
  `recordSpawnOutcome` 只作用于自己那份预留，陈旧清理不会误标他人在用的行；收割前有 60 秒宽限窗口。
- **随包 `cordis.patch.yml` 注释仍在提退役工具名（F59）**：注释改用 `tower_inspect` 的 `doctor`/`status`
  视图与 `tower_recover`，并新增整词门禁测试，防止旧名重新出现在随包声明里。

## 2.9.0（2026-11-17）

### 新增

- **只读 `/tasks` 实时 roster 面板（#160）**：新增 `/tasks` 命令与 `/tower tasks` 子命令，供人类零模型回合查看
  存活 roster agent（mission、角色、名称、短分支、状态、自最近记录事件起的静默时长、该事件），最静默者在前，
  上限 20 行，页脚给出存活/过期计数与 `tower_interrupt` 处置提示。读取完全只读（不写 `state.json`、activity
  日志或 modes store）；过期判定抽取为 `rosterEntryStale`，由 `tower_inspect` 的 `roster` 视图、看门狗扫掠与
  合并门禁共享同一条 `spawn.staleMs` 规则。仅当宿主 profile 未定义其他 `tasks` 命令时才注册 `/tasks`；
  `/tower tasks` 始终可用，命令描述注明当前 profile 采用哪个面（#160）。新增 `tests/tasks-view.test.mjs` 与
  `tests/tasks-command.test.mjs`，锁定排序/静默标签/行数上限、只读零写入、宿主命令名冲突回退与别名一致性。
- **角色 × 阶段工具暴露门禁（#164）**：宿主塔会话不再一次暴露全部构建工具，而是按会话阶段做步时投影：
  Tower 模式关闭时只暴露 `tower_mode`（846 B），模式开启但仓库尚无状态文件时加上 `tower_init`（2,185 B），
  状态存在后暴露默认宿主准入的 14 个工具（16,017 B；随包挂载 16 个，减去 `tower_complete`/`tower_review`），
  全部可选行开启时的 21 工具 / 23,109 B 构建表面不是任何会话的基线。阶段表与四个角色 preset 的 allow-list
  统一放在 `domain/exposure.js`，`host/tool-profiles.js` 转出同一份列表，`host/exposure.js` 把阶段表变成
  `register(definition, { when })` 的步时条件：允许集合每个模型步解析一次并冻结，被隐藏的工具与不存在的工具
  一样解析为 `UNKNOWN_TOOL`，门禁只做减法且任何探测失败时放开。`tower_complete`/`tower_review` 的阶段条件与
  #163 的角色条件合取，二者都通过才暴露。新增 `tests/exposure.test.mjs`（减法、活性、单调、稳定性与
  “无隐式全量”表检查）；`surface:check` 新增 `profileBytes` 逐 profile 字节基线（模式关闭/空闲/活跃与四个
  角色 preset，任何漂移需带日期的 decision，增长还需 ADR），设计记录见 ADR 0009，参考文档同步更新
  [表面预算](docs/reference/surface-budget.md)。
- **Tower 与 Ralph 循环按仓库互斥（#162）**：Ralph 姿态从工具名清单升级为可检查的三层契约（ADR 0010）。新增只读
  姿态传感器 `host/ralph-stance.js`，从 workflow `meta.name:"ralph-loop"` 与 `subagent/catalog` 的 `ralph #…` /
  `Ralph round N` 标签识别活跃循环（5 分钟存活窗口、上限 200 条，进程内状态）；命令属主表
  `domain/config/command-owners.js` 覆盖命令面：Tower 模式激活期间 `/ralph` 被可操作的拒绝遮蔽（以 scoped
  `commands` 注入），`/tower off` 恢复，重启后由 pre-step 重新挂载。新增 `mode.ralphPolicy`（`stop` 默认 /
  `refuse`；配置键 57→58，无 state 迁移）：`stop` 照常进入并把活跃循环记为 `ralphReleased`（其 round 从此被拒绝），
  同时写入一条 `mode` 活动记录；`refuse` 以 `invalid-transition` 拒绝进入，并说明循环结束后再次 `/tower on` 的
  时机。仓库处于 Tower 模式期间，该仓库的 Ralph round agent 在 `agent/pre-step` 被拒绝（隔离 worktree 中的 Tower
  worker 不受影响），因此改名入口也无法重启循环；`tower_mode` 报告 `ralph {policy, runs, rounds, liveRounds,
  detail}`。`tower_inspect` 的 `doctor` 视图新增 `ralph-stance` 检查与 `environmentContract.ralphLoop`，把活跃轮次
  作为环境事实报告；工具拒绝仍完全由 #161 的属主派生 `mode.denyTools` 默认值负责。新增
  `tests/ralph-stance.test.mjs`（10 例）。
- **第三种 mission 形状 `artifact`：交付物由人类接受（#159）**：新增 `domain/shapes/artifact.js` 并在形状注册表登记
  `kind:"artifact"`；它像 build 一样拥有分支/worktree、状态图与合并/rebase 能力，但把“审查”换成“人类接受”。规划时
  `artifacts[]` 必须声明具体交付物路径（非 glob、不含 `..`、必须位于 scope 内、≤20 条）；`tower_complete` 要求每个
  交付物都已提交在 mission 分支末端（`git cat-file -e <tip>:<path>`），未提交、缺失或 worktree 不干净都会被拒绝。
  合并门禁对 artifact mission 报告 `acceptance-missing` / `acceptance-stale`（后者同时列出已接受与当前末端的短
  sha），即使 `review.mode:required`，审查阻塞码在结构上也不适用。接受记录 `{at, by:"human", tip, artifacts,
  note?}` 只能由人类经 `tower_mission({accept:true, accept_note?})` 在 DSH 审批通道（`userQuestions`）产生并绑定
  整个已提交 tip；通道缺失时以 `approval-unavailable` 拒绝，取消或拒绝不写记录，worker 调用报
  `acceptance-human-only`，reviewer spawn 与 `tower_review`（含 break-glass）被拒绝，`tower_inspect` 的
  `doctor` 视图里的 `artifact-acceptance` 检查对未接受只告警。`tower-artifact` 是新的可见可选组件行（组件 12→13，行本身不拥有工具或
  preset）：关闭时 `tower_plan({kind:"artifact"})` 以可操作的 `invalid-argument` 拒绝，build/survey 不受影响。并入
  #163 之后的表面时，验收阻塞码由 `tower_inspect` 的 `preflight` 视图呈现，不再新增独立预检工具（PR 分支自带的
  `tools/preflight.js` 被删除），工具总数保持 21；state schema 仍为 v5，错误目录增至 42（新增
  `acceptance-human-only`，`approval-unavailable` 拓宽到接受），阻塞码增至 35。新增
  `tests/artifact-lifecycle.test.mjs` 与 `tests/property/artifact-acceptance.prop.mjs`，ADR 0006 增补该形状。

### 变更

- **工具表面按资源与角色收敛（#163）**：同一资源的多个工具合并为分派器，构建表面从 29 个降到 21 个
  （默认 profile 注册 16 个）。五个只读视图（`status`、`roster`、`diff`、`preflight`、`doctor`）并入单一
  `tower_inspect`（`view` 参数）；`tower_init`（`op:"init"|"adopt"`）、`tower_finding`（`op`）、
  `tower_mode`（`active` 读写）与 `tower_import`（`op`）各吸收一个同资源工具；`tower_spawn` 的
  `waitMs`/`takeover` 改为 `spawn.maxWaitMs` 上界与 `op:"takeover"`。仓库目标统一由会话解析
  （workspace 锁绑定的仓库 → 会话工作目录 → 显式 `repoRoot`），只有 `tower_init` 仍广告 `repoRoot`；
  25 个重复的 `repoRoot` 字段与 21 个别名字段退出广告 schema，但服务端继续接受旧字段以兼容
  headless/嵌入调用方。`tower_complete`/`tower_review` 增加角色谓词，控制塔会话不再广告它们
  （强行调用返回带角色入口的 `not-authorized`）；`tower-batch`/`tower-import`/`tower-leases`/
  `tower-tests`/`tower-hmr` 五个行默认 `disabled: true`，工具仍留在全开 21 个之中。广告描述限制
  300 字符，每个 profile 的工具数与输入 schema 字节写入 `scripts/surface-baseline.json` 双向门禁；
  五个只读视图的事件并入 `tower/inspect`，其余成对工具的事件并入 `tower/init`、`tower/finding`、
  `tower/mode` 与 `tower/import`，事件目录保持 26 个。EN/ZH 文档、ui-bundle、presets、
  mount-smoke 与 pack 清单同步更新。
- **四个功能 PR 在 #163 合并表面上一起落地（#176）**：`/tasks`（#160）、角色 × 阶段暴露（#164）、
  Tower/Ralph 互斥（#162）与 artifact 形状（#159）在合并后的工具表面上集成，保留 21 个构建工具 /
  16 个默认工具与 v5 state。集成同时按审查意见把 `host:active` 的测量修正为默认宿主准入表面
  （14 工具 / 16,017 B，而不是全开 21 工具 / 23,109 B 的构建表面，R103），并把新增的 Ralph 文档
  重定向到 `tower_inspect` 的 `doctor` 视图（R105）。

### 修复

- **DSH 0.2.2-rc.3 主机契约下无法 spawn**：rc.3 的 `subagents` 服务移除了 `list()`，并把
  `startActivation(spec)` 改为扁平字段（`provider`、`parent`、`prompt`、`delivery`、`signal` 等直接
  位于 spec 上）。2.8.0 在 rc.3 上的首次 spawn 即抛 `subagents.list is not a function`；即使绕过
  provider 解析，旧的嵌套 `request` 也会让宿主读到 `undefined` 的 `spec.parent`。新增
  `app/host-contract.js` 按能力探测（`typeof subagents.list === 'function'`）在运行时区分契约：
  rc.1/rc.2 继续收到嵌套 `request`，rc.3 收到扁平 spec（存活 parent agent 恒等、prompt 文本数组、
  `delivery:"parent"` 与调用方 signal 透传）。provider 解析依次为显式 `spawn.provider`、
  `getProvider("spawn")`、旧 `list()`（含 `spawn` 优先），全部不可用时返回点名 `spawn.provider`
  的可操作 `provider-missing`，不再引用不存在的工具（#131）。`tools/spawn.js` 与
  `app/spawn-prechecks.js` 共用该适配器，删除对 `subagents.list()` 的直接依赖；
  `tests/spawn.mock.test.mjs` 用两个假 Service 锁定新旧两条分支，并新增无 `list()` 的端到端 spawn
  回归。支持清单、mount smoke 宿主 pin、CI live matrix 与 COMPATIBILITY 行同步到 0.2.2-rc.3。
- **Tower 模式按组件属主拒绝外部编排工具（#161）**：`mode.denyTools` 的默认值不再是手写清单，而是
  `domain/deny-owners.js` 声明的外部编排组件（`tool-agent-team`、goal/todo、ralph、subagent/fork、
  subagent-control、workflow）在固定版本上游包中实际注册的工具全集（`domain/generated/deny-surface.js`，
  由 `npm run deny:generate` 生成）。新增的 4 个 Team 工具（`team_task_get`、`list_agents`、`send_message`、
  `interrupt_agent`）随默认集一并拒绝，失效名 `team_task_reopen` 随之消失；`tests/deny-surface.test.mjs`
  在测试时重新枚举各属主工具并断言全覆盖，上游新增工具会使 CI 失败而不是静默漏过。
- **模式入口先处理在场的 Agent Team（#161 D3）**：进入 Tower 模式时，活动团队会被离开——运行中的
  teammate 被挂起（interrupt 保留待处理收件箱），释放名单写入仓库活动日志并记录在模式条目
  （`tower_mode` 的 `releasedTeam`）；`/tower off` 明确说明释放了什么，不会静默恢复。
- **拒绝范围扩大到工作区（#161 D4）**：guard 现以 `mode.workspaceLock` 同一范围判定——仓库的
  `tower.lock` 被持有时，同一检出的任何会话（含进入前已存在的 teammate、第二个会话）对编排工具的
  调用都被拒绝，且拒绝消息指明可执行的下一步（属主会话 `/tower off`，或 `/tower takeover <reason>`）。

## 2.8.0（2026-11-12）

> 2.7.1 未单独发布；本节与下方 2.7.1 节共同构成 2.8.0 的发布内容。

### 新增

- **单一契约与阻塞码注册表**：`domain/shapes/blockers.js` 成为全部 33 个门禁/合并/rebase 阻塞码的唯一定义，
  生成中英双语 `docs/reference/blockers.md`，`blockers:check` 保证发射点与注册表一致；配置参考、错误目录与
  生成文档改为从 schema/注册表派生，不再维护手写副本。
- **单一审查解析器**：`domain/integration/review.js` 统一按 `round` + `seq` 排序，状态、mission 详情、看板、
  briefing 与合并门禁使用同一“最新审查”，修复同一轮次旧裁决被误选的问题。
- **有界活动日志**：新增 `activity.maxBytes`（默认 4 MiB，0 关闭）与 `activity.retention`（默认 5 段），
  活动 JSONL 在追加前轮转、删除过期段并保持时间顺序；`tower_status`/`tower_doctor` 报告日志状态。
- **进程内咨询式预算 ADR**：记录 spawn 退避与 send 限速是本进程/本仓库的 advisory 限制，不是跨进程配额或
  安全边界（ADR 0008）。
- **发布前安全门**：新增 `release:prepublish`（`prepublishOnly`）与 fail-closed 的 tag/prepublish 检查，
  校验注解 tag、版本、CHANGELOG、COMPATIBILITY、support manifest、生成文档与 pack 清单。
- **规范化 CI 与四上下文契约**：每个受支持平台只运行一次标准 `npm run check`；全部 action 使用 SHA 固定；
  通过 `workflow:check` 强制约定；夜间失败自动开/更新 issue；分支保护最终固定为 `mount` + 三个 canonical
  上下文（`test (24.9)`、`test (25)`、`test (24.9, windows)`），删除过渡期 legacy 任务。
  发布前安全与 CI 契约均有真实 tamper 测试。

### 变更

- **Node.js 最低版本为 24.9**，支持宿主为 **DeepSeek Harness 0.2.2-rc.1**；`scripts/support.json` 是唯一
  支持矩阵来源，`support:check` 与 mount/live/COMPATIBILITY 保持一致。
- **移除 `review.requireReview`**（2.7.0 起已弃用）：审查强制策略只由 `review.mode`（`off` / `optional` /
  `required`）控制；旧配置会以 `config-unknown-key` 拒绝并给出迁移提示。
- **结构拆分，行为不变**：`host/tool-registry.js` 拆为 runtime/capabilities/observers，`index.js` 只保留
  Cordis 装配，`app/tower.js`、`domain/components.js` 拆为职责单一的小模块；导出面、工具顺序与授权行为由
  测试锁定。
- 配置面由 55 键/15 段增至 **57 键/16 段**（新增 `activity` 两项）；state schema 仍为 v5，无需数据迁移。
- 测试基线更新为 **1041 项声明（1040 通过 + 1 平台跳过）**，property 测试 **117** 个用例。

### 修复

- **Windows 全量测试稳定性**：锁心跳测试改为验证真实的 stale/heartbeat 关系，状态锁预算通过 `withStateLock`
  真正生效，concurrency/git-mutex 测试不再依赖脆弱的墙钟阈值；已知的 `git-mutex-budget` 默认命令挂起在
  `npm test` 中仍以隔离方式验证。
- **活动日志轮转边界**：降低 `activity.retention` 后会删除所有超出保留窗口的旧段；截断/损坏段被跳过且不
  影响按时间读取。
- **CI 契约与文档一致性**：删除 legacy 任务后，挂载/实时/支持清单等测试改按最终四上下文断言；修复
  `docs/operations/ci.md` 中“仍需后续修复”的过期说明，并以 release-gate 负向断言防止回归。
- **COMPATIBILITY 与测试证据**：0.2.2-rc.1 行更新为 2.8.0 的 1041/117 实测数据与最终四上下文 CI。

## 2.7.1（2026-11-11）

### 新增

- **#154 显式的 Tower 所有权交接**：旧会话结束后，新会话可用 `/tower takeover <原因>` 接管仓库；
  模型也可在 Tower 模式中通过 `tower_control({action:"takeover"})` 发起，但必须得到用户明确批准。
  旧属主仍活跃、仍有运行中的 roster Agent 或存在外部 workspace 锁时拒绝（`owner-live` / `owner-busy`）。
  交接保留全部 mission、review、finding 与未读消息，写入一条 `takeover` 活动记录，并清理旧属主遗留的
  workspace 锁；不会自动释放所有权。`tower_status` / `tower_doctor` 现在报告当前属主及可接管状态，
  非属主写入错误会给出当前属主和接管命令。
- **统一锁内核**：新增 `adapters/lock.js`，状态锁、workspace 锁、租约锁与 Git 锁共享同一套
  token/字节 CAS、可证明死亡（ESRCH）回收与心跳诊断语义。活跃 PID 的旧心跳不再导致锁被抢走；
  释放与回收先隔离验证，冲突时保留隔离记录并 fail closed；状态写入必须持有调用方 token。
- **默认拒绝的授权内核**：新增 `host/authorization.js`，为全部 29 个工具维护统一的 actor×tool
  访问矩阵。未知调用方只能访问显式公开的只读诊断，或在未初始化仓库上执行 `tower_init`；
  `tower_inbox` / `tower_diff` 不再把未知调用方提升为 tower。
- **结构化 Git 与范围解析**：`adapters/git.js` 以 `-z` 读取 porcelain 与 `--name-status`，
  重命名同时返回旧路径和新路径；scope 门禁、diff 与 dirty 检查使用同一结果。合并失败后的恢复
  只触碰合并自己创建且字节匹配的锁，绝不对用户工作树执行 `reset --hard`；被隔离的 Git 锁通过
  独占创建原语恢复，冲突时保留隔离记录。
- **不可读状态的只读诊断**：`tower_status` 在状态文件损坏、版本过新或迁移失败时返回结构化的
  降级诊断（`ok:false`、`stateError`、磁盘上的 `stateSchema`、空集合），绝不写入、迁移或备份；
  `tower_doctor` 与 `tower_preflight` 仍会明确报告状态错误。公开诊断工具不再因授权预检无法
  加载状态而提前失败。

### 变更

- **`tower_reload` 支持无仓库调用**：未提供 `repoRoot` 时按匿名只读配置操作进行授权；
  提供 `repoRoot` 时仍要求调用者是 tower 属主。该工具仍由 `tower-hmr` 组件行控制。
- **新增错误码 `mode-store-corrupt` 与 `mode-persist-failed`**：模式状态文件损坏或被拒绝覆盖时
  不再静默降级；模式保存失败时保留 workspace 锁并回滚内存状态，错误目录增至 41 个。
- **文档与运行手册同步**：锁回收、所有权交接、降级状态诊断与 Git 锁恢复的说明已更新。

### 修复

- **锁与 Git 锁恢复竞态**：修复隔离记录恢复时可能覆盖其他进程新建锁的问题；恢复改用独占创建
  原语，冲突时保留隔离记录并返回可操作的 fail-closed 错误。状态写入在建锁与序列化前后都校验
  当前调用方仍持有锁。
- **所有权交接的事实快照**：交接条件与属主读取现在完全在状态锁内完成，避免读取快照后旧属主重新
  进入 Tower 模式或重新获取 workspace 锁；只清理确认属于旧属主的遗留锁 token。
- **模式保存失败不再释放 workspace 锁**：`/tower off` 与 `tower_control` 在持久化失败时保留锁、
  回滚内存状态并报告 `mode-persist-failed`，不再错误地声称已关闭。
- **文档、打包与类型契约**：补齐新增锁/授权模块的打包清单，修复 `tower_doctor` 对锁回收的过期
  说明、VCS 可选读取方法的类型声明与生成文档计数。

## 2.7.0（2026-11-10）

### 新增

- **#148 检查任务（survey）成为独立的只读任务形状**：`tower_plan` 接受 `kind: "survey"`，
  记录 `readCommit` 与 `readDirty`，不创建分支、工作树或提交；完成时要求 HEAD 与记录的提交一致、
  受版本控制的文件状态不变，并接受可选的结构化结果 `{paths, symbols, notes, plan}`。
  `tower-survey` 是独立的可选组件行，随包提供只读 preset 与可选的 detached sandbox preset；
  survey 不占用执行代理并发预算，也不会被要求合并或 rebase。完成的 survey 现在是终态，可归档、
  满足依赖、不再阻塞 `tower_init --reanchor`，也不再被规划为“未完成工作”。
- **#148 可写的 detached survey sandbox**：`survey.sandbox: "detached"` 为需要写文件的检查任务
  提供隔离工作树（无分支，HEAD 固定在 `readCommit`），完成后清理；只读检查仍使用共享检出。
- **#148 依赖的新鲜度与结果传递**：`survey-stale` 警告在依赖读取落后于当前基准时出现；
  `gates.requireFreshSurvey: true` 可将它提升为合并阻塞。依赖 briefing 会带上 survey 的
  `readCommit` 与有界结果（路径/符号/计划/备注）。
- **#149 形状注册表与维度审计机制**：`domain/shapes/{index,build,survey}.js` 成为任务生命周期的
  唯一来源；生成式 `docs/reference/shapes.md` 列出 16 个状态维度的裁决、拥有模块与机械规则；
  `scripts/shape-audit.mjs` 的 12 条规则随 `npm run check` 运行，阻止新的 kind/role 特例与
  第二套状态词汇。
- **#149 单一证据读取器**：`domain/evidence.js` 统一读取完成检查、测试发现回执与调用方检查，
  并保留来源标签；`tower_complete` 不再复制合成 check，`tower_test` 只返回回执。
- **#149 旧版导入的严格适配器**：`adapters/legacy.js` 声明一种载荷对应一种格式，拒绝混合
  mission id 命名空间，把 `unresolved` / `dropped` / `remapped` 如实写入摘要与快照记录；导入
  仍然只读，绝不激活或恢复任务。
- **#149 形状拥有路径权限**：`shape.reach` 声明 `ownsPaths` 与唯一围栏，`domain/scope.js` 的
  `scopeFenceBlocker` 成为所有门禁、规划与工作树检查的共同来源。
- **#149 角色与形状正交**：`domain/roles.js` 的 `ROLE_CONTRACT` 统一解析 spawn、preset、roster、
  briefing 与预算，不再出现“角色 ∧ 形状”条件；`reviewer` 仍只绑定完成的 build 任务。
- **#149 审查、批次、租约与阻塞状态的契约化**：reviewer 在记录 commit 的 detached checkout 上
  审查，裁决绑定该提交；batch 有显式的 `open → closed|abandoned` 生命周期；过期租约需要显式
  `force` 才能被他人恢复；`blocked` 只由 blockers 派生，不能直接写入。

### 变更

- **状态 schema 从 v3 直接迁移到 v5**：`state.json` 在首次写入时自动执行 v3 → v4 → v5 迁移，
  保留预迁移备份并只推进一次 `revision`。v4 为 survey 增加 `readCommit`/`readDirty` 字段、
  移除 worktree/branch/baseCommit/merge 字段；v5 从 blockers 派生 `blocked` 并规范化 batch 状态。
  只读加载仍在内存中迁移，不回写文件；计划但从未启动的旧 survey 会用 `state.base` 锚定。
- **配置面 57 → 56 键**：移除 `tests.autoChecks`。旧配置会收到带迁移说明的
  `config-unknown-key`，指向 `tower_test` 的 `mission.testRuns` 回执与 `domain/evidence.js`；
  没有替代开关。可见组件仍为 12 个（内部 4 个），工具仍为 29 个，preset 增至 4 个。
- **直接写 `blocked` 状态被拒绝**：`tower_mission` 不再接受 `status: "blocked"`；使用
  `blocker` 报告阻塞，使用 `clear_blockers` 解除。`paused` 与 `blocked` 不再重叠。
- **survey 的合并/变基/预检/差异动作被明确拒绝**：`tower_merge`、`tower_rebase`、
  `tower_preflight` 与 `tower_diff` 对 survey 返回可操作的 `invalid-transition`，而不是
  合成 `tip-moved`/`no-review` 等 build 语义。
- **PR 模板新增形状/角色问题**，并要求说明是否新增了应属于 shape 的条件；生成的形状参考
  与 ADR 0006 同步更新。

- **#148/#149 形状注册表 W4：证据、旧版导入、scope 与角色的一次性契约。** `domain/evidence.js`
  成为测试证据的唯一读取者：测试发现回执记录在 `mission.testRuns` 中并按分支 tip 绑定，
  `tower_complete` 不再把同一证据复制成合成的 `tests` check，门禁、`tower_batch` 与 completion
  校验都走同一个读取器。删除配置键 `tests.autoChecks`（写入旧键会收到带迁移说明的
  `config-unknown-key`），配置键 57 → 56。`adapters/legacy.js` 改为严格适配器契约：声明格式与
  状态重映射（Tower Codex `retired` → `abandoned`）、拒绝混合 mission id 命名空间、把
  `unresolved` / `dropped` / `remapped` 如实写入摘要与快照记录，并只向消费方暴露规范的
  `pausedMissionIds`。shape 以 `reach` 拥有路径权限，`domain/scope.js` 的 `scopeFenceBlocker`
  是唯一围栏；角色与 shape 正交，`domain/roles.js` 的 `ROLE_CONTRACT` 让 spawn 预检、preset、
  roster 与 gate 各自解析，不再出现"角色 ∧ shape"条件。`shape:audit` 新增四条规则
  `evidence-single-read`、`legacy-vocabulary`、`scope-reach`、`role-shape-conflation`。
- **#149 生成的形状参考改为维度清单。** `docs/reference/shapes.md` 现在按 16 个维度列出裁决
  （shape-owned / correctly generic / redesigned）、拥有模块与机械规则；W1–W4 的裁决同时记录在
  ADR 0006 的 W4 附录中。

### 修复

- **完成的 survey 不再死锁管理动作**：`tower_init --reanchor` 不再因一个完成的 survey 被拒绝；
  survey 可归档并计入 `archive.maxMissions`；规划不再把它算作未完成工作。
- **survey 完成可正常确认收件箱**：只读与 sandbox preset 现在包含 `tower_inbox`，避免存在未读
  消息时完成被 `completion.js` 拒绝。
- **旧版计划中的 survey 可迁移**：当 v2.6.0 的 survey 只有 `kind`、没有 baseCommit/worktree 时，
  迁移用 `state.base` 与真实 tracked fingerprint 锚定，不再让每次加载都以
  `state-migration-failed` 失败。
- **detached sandbox 的 briefing 使用 sandbox 路径**：不再把 `workdir` 指向主检出，并把空 scope
  说明改为“可写 sandbox”而非“只读检查”。
- **归档 survey 的依赖证据不再丢失**：归档索引保留有界的 `readCommit` 与结果；依赖 briefing 与
  `requireFreshSurvey` 在归档后仍能判断新鲜度，不会因缺少证据而失败开放。
- **已记录的 sandbox 决定完成路径**：`mission.sandbox` 优先于当前配置，避免运行中把 detached 改回
  `none` 时错误删除 sandbox 或切换完成规则。
- **review checkout 的陈旧路径可恢复**，teardown 会清理残留的审查检出；survey 不占 build 执行
  代理预算。

## 2.6.0（2026-11-01）

### 新增

- **#M39/#M40 审查策略成为单一三态控件**：`review.mode` 提供 `off` / `optional`（默认）/
  `required`；插件页 `dsh-tower` 配置区只有一个三态单选组，不是组件行，也不是三个互斥行。
  `off` 是受支持的模式：不注册 `tower_review`、拒绝 reviewer spawn、合并门禁忽略审查；
  `optional` 记录审查但从不阻塞合并；`required` 恢复"干净且绑定分支 tip 的审查"合并门禁。
- **#M42 双语迁移说明**：安装、升级与迁移文档新增 2.5.0 → 2.6.0 一节，说明三种模式、控件位置、
  旧布尔别名的映射与单版本兼容窗口、从 `off` 启动需要重启的限制，以及 `required` 对
  `preset-tower-reviewer` 行的依赖。

### 变更

- **#M42 审查策略的组件表面重新分类（2026-11-01 决策）**：`review.mode` 是一个三态配置控件；
  `review.requireReview` 从 `forbidden-to-disable` 改为 `core`（已弃用的单版本别名）。`required`
  模式下的合并门禁、审查证据与豁免路径仍不可被行/布尔关闭；`preset-tower-reviewer` 仍是可关闭的
  能力行。PRINCIPLES 原则 11 与 ADR 0005 增加 wave-5 说明；组件门禁新增"审查策略不是行、没有互斥行"
  的检查。数量不变：54 个配置键、11 个可见组件。
- **#M42 文档全面改用 `review.mode`**：README、quickstart、FAQ、场景、架构、安全、测试参考与
  reviewer 行注释不再把旧布尔写成当前用法；历史迁移记录保留。
- `GLOSSARY.md` 增补 review policy / 审查策略 术语与"一个三态控件，不是三个行"的文案规则。

### 修复

- **F25 reviewer 行注释过时**：`cordis.patch.yml` 不再声称"仅当旧布尔为 false 时才能关闭"，
  改为按 `review.mode` 的三态语义描述（`off`/`optional` 可关闭，`required` 时拒绝该组合）。
- **F26/F28 文档不再把审查策略称为"永不可关闭"**：生成的组件参考与架构总览现在只把宿主、
  健康契约、恢复出口与合并门禁列为永不可关闭；`required` 模式下的审查门禁（证据、tip 绑定、
  豁免路径）仍不可关闭，而策略本身是一个三态控件。
- **F27 测试计数同步**：CONTRIBUTING 与 COMPATIBILITY 的 2.6.0 行更新为 729 个离线测试。

## 2.5.0（2026-11-01）

### 新增

- **#133 追踪看板成为可选能力**：新增 `tower-board` 组件行，关闭后不再写 `MISSIONS.md`，
  `tower_status`/`tower_doctor` 说明关闭原因；`docs.boardLocation` 仍是位置调节项。
  旧的 `docs.board` 配置键被删除，写入旧键会收到带迁移说明的 `config-unknown-key`。
- **#135 归档成为可选能力**：新增 `tower-archive` 组件行，关闭后终态任务保持热存储且不自动归档，
  doctor 报告关闭后果；`archive.afterDays`/`archive.maxMissions` 仍是节奏调节项。
  旧的 `archive.enabled` 配置键被删除。
- **#134 `tower-ui` 进入组件源**：`ui-bundle/cordis.patch.yml` 的 UI 行现在被组件源、locale 覆盖与
  基线同时看到；门禁解析所有随包发布的 `cordis.patch.yml`。
- **#137 面向普通用户的双语标签与术语表**：新增 `GLOSSARY.md`（12 组中英术语 + 文案规则），
  重写全部可见组件行的标题、用途与关闭后果；不再出现原始配置键、工具 id、斜杠命令或模块说明符。

### 变更

- **#138 组件门禁改为失败关闭**：键分类、行为开关、行覆盖、随包补丁与双向计数面全部机器校验；
  双向面的每次计数决策必须带日期；`OPERATIONAL_TOOLS` 直接导入真实注册表，不再靠正则猜测。
- **#136 删除 `tests.enabled` 第二开关**：`tower-tests` 组件行是唯一开关；`tower_test` 在行关闭时
  报告 `disabled by component tower-tests` 并给出修复方式，不再误报“未配置”。
- **#132 组行关闭后果可见**：`tower` 组行的“关闭等于卸载 Tower”现在显示在 Plugins 页面的描述里，
  不再只是不可达的 locale 文本。
- **#141 HMR 明确定位为开发工具**：`tower-hmr` 保持默认关闭，文案改为“开发热重载（开发工具）”。
- 配置面 55 → 53 键；可见组件 11 个；新增 `tower-board`/`tower-archive` 行 locale 与打包清单条目。

### 修复

- **#131 租约组合提前拒绝**：`tower-leases` 关闭且 `spawn.requireLease` 非空时，配置/预检阶段直接
  拒绝并说明行与两项修复方式；`lease-busy` 只指向真实注册的工具，`tower_doctor` 交叉检查该组合。
- **#139 能力卸载不留残影**：skills provider 注册与 Tower 模式提示段都通过 `ctx.effect` 释放，
  热卸载后 `componentReport` 与真实挂载状态一致。
- **#140 禁用行原因一致**：`tests-missing` 合并阻塞项点名 `tower-tests` 行；机器输出的英文契约写入文档。
- **#142 `/tower` 预检不再误伤转发输入**：运行前置条件只在进入模式/切换时重新校验，
  转发指令与 `/tower off` 在无关行关闭时继续工作。
- **F16 作用域重叠判定补全**：`scopesOverlap` 在保留文档化近似的同时加入精确 token-NFA 交集，
  修掉 `a/b*` 与 `a/bc*` 被误判为不重叠的问题。
- **F17 配置解析一遍收敛**：`resolveTowerConfig` 现在对空输入也满足严格一遍幂等。
- **F23 术语表随包发布**：`GLOSSARY.md` 进入 `package.json` `files` 与打包清单（293 个文件）。

## 2.4.2（2026-10-24）

### 修复

- **两个 Agent 预设行在 Plugins 页面无法区分**：此前 `preset-tower-worker` 与 `preset-tower-reviewer`
  共用 `@deepseek-ai/dsh-agent-preset` 模块，页面按模块包取标签，两行都显示「Agent 预设定义」。
  现在两行分别由 Tower 自有的 import-free preset 声明模块承载（`dsh-tower/preset-worker` /
  `dsh-tower/preset-reviewer`），通过注入的 `agentPresets.register(config)` 注册，
  preset 的 id/name/description/order/plugins 保持不变；两个 specifier 各自提供生成的
  `<specifier>/locale/{en,zh}.json`，页面显示「Tower Worker 预设」「Tower Reviewer 预设」
  及各自用途与关闭影响。真实 `smoke:mount` 在 pinned host 上确认 2 个 preset 均挂载且标签不同。
## 2.4.1（2026-10-24）

### 修复

- **可选组件行在 Plugins 页面只显示模块名**：每个可选能力导出现在提供
  `<specifier>/locale/{en,zh}.json`（`meta.title` / `meta.description`），由
  `locale/<lang>.json` 的 `components` 块经 `npm run docs:generate:locale` 生成，并由
  `docs:check:generated:locale` + CI 步骤防漂移；描述同时说明能力用途与关闭后移除的内容，
  开关无需离开页面即可判断。

## 2.4.0（2026-10-24）

### 新增

- **#121 可选能力回到组件**：一个 `tower-bundle` 组拆成强制 `tower` 宿主 + 可独立开关的顶层行
  （`tower-skills`/`tower-batch`/`tower-import`/`tower-leases`/`tower-tests`/`tower-hmr` 默认关/
  `preset-tower-reviewer` 依 `review.requireReview` 条件存在）；新增 `./batch`/`./import`/`./leases`/
  `./tests`/`./hmr` 导出，每个入口只注册自己的能力；8 个可见组件的 title/summary/disables 双语覆盖；
  任一可选行关闭后 Tower 仍可用（模式、规划、状态、其余工具），缺失能力在 status/doctor 中以
  “disabled by component <id>” 呈现。
- **#120 组件面政策载体**：`PRINCIPLES.md` 第 11 条（“optional capabilities are switches; the core is not”）、
  ADR 0005、64 键的组件轴分类（core / optional-component / optional-config / forbidden-to-disable，由
  `scripts/component-surface.json` 单一来源生成）、`check-components`（locale 覆盖、forbidden-to-disable
  denylist、组件计数 baseline）与 `components` 基线；组件面 4→1→8 的变化以带日期的 decision 记录。
- **#115 类型面完整性**：`types:coverage` 从 `package.json files` 与 `tsc --listFiles` 派生检查程序
  （146/146 运行时 .js 全覆盖，旧配置下可复现 19 个漏检）；tsconfig 改为 glob；`types:generate` 从运行时常量
  生成发布词汇（ErrorCode/状态/角色等）并纳入 `--check`，修掉 8 个幽灵码与 4 个缺失码；
  `tsconfig.strict.json`（noImplicitAny）以显式文件清单起步，manifest 禁止清单收缩。
- **#118 surface 计数覆盖完整工具面**：`tower_doctor`/生成参考/`docs:check`/`surface:check` 统一为
  29 个工具面（默认装配 28，tower-hmr 关闭时少 `tower_reload`），直接注册的 `tower_mode`/`tower_control`
  也进入刹车；baseline 以 correction 记录 27→29。

### 变更

- **#122 安全网永不可关**：`tower_doctor`/`tower_recover` 在任何配置下都注册；删除
  `tools.exposeDoctor`/`exposeRecovery`/`exposeOperational` 与整个 `tools` 组、`dev.hotReload`；
  旧配置作为未知键被拒绝并停止挂载（升级指南 en/zh 已记录迁移）。
- 配置面从 64 键/15 节收缩为 56 键/14 节；生成的 config/tools/component-surface 参考同步更新。

### 修复

- **F11/F9**：`operationalRegistry` 解析容忍 trailing comma 与 `OPERATIONAL_TOOLS.set` 路由；
  根 README 的工具计数标题修正为 29（20 core + 9 optional）并注明默认装配 28。
- 真实 `smoke:mount` 在 pinned host `0.2.1-rc.2` 上通过（默认 28/28），required `mount` CI 上下文保持绿。
## 2.3.0（2026-10-23）

### 新增

- **#87 live harness 可复现**：`tests/live/package.json` 固定 `playwright`（含独立 lockfile），
  根脚本 `npm run test:live` 解析本地/`NODE_PATH` 并在缺失时打印两条确切安装命令后退出 2（无堆栈）；
  七个 live 脚本统一走该解析器；`--check` 模式无需浏览器即可在 clean clone 上通过；
  `tests/README.md` 以可复现路径为默认、全局安装作为 fallback。
- **#47 live 套件安全门禁 + nightly**：live 入口强制 `DSH_LIVE=1` 且 `DSH_HOME` 必须是 `os.tmpdir()` 的严格子目录，
  拒绝真实 home 及其 `profiles/*`（错误信息指向 `npm run test:live`）；CI 的浏览器 live job 移出 push/PR，
  改为 nightly `schedule`/`workflow_dispatch` 且主机版本固定在 `0.2.1-rc.2`；输出首行打印解析后的
  `DSH_HOME` 与 host 版本。
- **#83 工程哲学**：根目录 `PRINCIPLES.md`（10 条原则，每条带明确的 refusal 与可解析的 enforcement pointer）、
  `docs/adr/` 四份带日期的 ADR（ports-as-data、单一 state.json、allowAgentControl 默认、surface budget，
  均含 rejected alternatives）、`docs/` 非目标审计、PR 模板的 principle 问题；
  `scripts/check-philosophy.mjs` + `npm run docs:check:philosophy` 在 pointer 失效时失败。
- **#84 概念预算**：`tower_doctor` 打印 `config keys: 64 · sections: 15 · tools: 27 (baseline 2026-10-23)`；
  生成的 config/tools 参考头部携带同一计数与日期；`scripts/surface-baseline.json` + `npm run surface:check`
  在 surface 增长而无 ADR/等量删除时失败（fixture 覆盖）；64 个 config key 的 core/tuning/niche 分类
  （含 3 条 niche removal note）与 27 个工具的 core/optional 分类。
- **#85 事故实践**：`docs/operations/incident.md` 六字段模板（Symptom/Introduced in/Blast radius/Root cause/
  Regression test/Released in），从 CONTRIBUTING 与 SECURITY 链接；`regression` label 语义固定为
  “worked in a released version, then stopped”；`scripts/regression-audit.mjs` 离线审计已关闭 regression issue
  的 `Regression test:` 路径；#68 已按模板回填并通过审计。

### 修复

- 发布前 CI flake：lock 心跳测试改为轮询等待一次 tick，避免高负载 Node 24 下固定 60ms 窗口偶发失败。
## 2.2.0（2026-10-23）

### 新增

- **#74 恢复动作到达模型**：`ERROR_CODES` 统一为 35 条目录（description/trigger/retryable/nextAction）；
  `renderErrorMessage()` 在消息尾部追加恰好一个 `— next: …` 片段，retryable 条目附加 `(retryable)`；
  无 nextAction 的条目保持字节不变；`TowerToolError`/`classifyError()` 均从目录解析字段；
  `errors.generated.md` 与 errors.md 的 Code/Retryable/Next action 表由同一目录生成。
- **#75 领域事件**：域转换返回 `{ state, events }`；app 持久化后发出稳定事件
  `tower.mission.planned|completed|reviewed|merged|abandoned`（携带 missionId/revision/at，merged 另有 commit），
  `tower/<tool>` 作为弃用别名保留一个 minor；`ports/events.js` 新增 `EventPort`（no-op 默认，Cordis `ctx.emit` 绑定）；
  `docs/reference/events.md` 由事件表生成并纳入 `--check`。
- **#71 ui-bundle 纳入 fitness gate**：`client-no-node`/`client-size`/`client-ambient` 三条阻塞规则；
  `client.js` 从 1,980 行拆为 entry + 9 个按渲染面切分的 chunk（每个 ≤400 行，总行数 +9.95%）；
  `domain:metrics` 打印 ui-bundle 行；`pack:check` 额外要求 ui-bundle/package.json 与 cordis.patch.yml。

### 变更

- **#69 app 依赖 ports 而非 adapters**：9 个运行时 Port 契约 + `assertPorts`；组合根一次性构造 adapter 并注入；
  `app-ports-only`/`composition-root`/`port-shape` 三条 fitness 规则；内存 adapter 全生命周期测试。
- **#70 退役 lib/**：23 个文件 `git mv` 到 adapters/host/app；新增 `no-lib-from-core`、`host-scope` 阻塞规则；
  ambient 豁免降为 2 条 I/O 边界；`lib/` 不再存在。
- **#80 fitness 豁免有据**：硬编码 allow-list 改为 `scripts/architecture-waivers.json` 中带 reason/owner/ref 的豁免；
  新增阻塞 `waiver-contract`，无理由豁免/未知规则/ambient 无 match/domain 豁免一律失败；statement-aware ambient 扫描。

### 修复

- **发布前 hygiene（F2–F5）**：根级 `*.log` 忽略规则；控制流 `)` 后正则的 scanner 加固；
  `tsconfig` 移除已删除 lib 路径；COMPATIBILITY/ui-bundle 文档中的旧 lib 路径更新。
## 2.1.2（2026-10-23）

### 修复

- **#107 survey 依赖满足门禁**：`dependencySatisfied()` 让 `merged`/`abandoned` 继续满足任意类型依赖，
  并额外接受 `kind === 'survey' && status === 'completed'`（survey 的终态成功，没有可合并分支）；
  `dependencyBlockers()` 对活跃 state 与归档索引一视同仁，因此归档的已完成 survey 也满足依赖。
  build→build 仍要求 `merged`，不为 survey 发明新状态。
- **#108 多路 review 同 tip 记录**：`reviewAdmission()` 允许 `active` mission 的后续 route 在同一
  reviewed tip 上追加 verdict，并入同一 round（`appended:true`），不再次翻转状态；tip 已移动时以
  明确说明拒绝。`app/review.js` 与输出 schema 同步。

### 变更

- **Tower 交付流程**：2.1.2 的 #107/#108 由 Tower mission M2 实施（worker → reviewer clean R2 →
  preflight → merge）；review 后按文档化路径扩了 mission scope 以覆盖根文档，`tower_review` 契约
  描述更新为「completed 起新 round / active 可追加同 tip route」。
## 2.1.1（2026-10-23）

### 修复

- **#92 PID 复用导致 state 锁永久不可恢复**：持有 state/git 锁期间，记录中的 `at` 现在按固定间隔
  心跳重写（默认 1000 ms，`unref` 定时器，释放时清除且任何写失败都不会抛给调用方）。回收条件
  从"PID 已死"改为"`ESRCH` 立即回收，或心跳静默超过 3 × 间隔（默认 3 s）且改名后字节校验通过"，
  因此即使 PID 被无关进程复用也能安全回收，且仍在默认 5 s 的 state 锁等待预算内。修复前
  `tower_recover clear-stale-lock` 会拒绝 PID 仍存活的锁；新增 `force: true`（仍需
  `confirm:"CLEAR_STALE_LOCK"`）可清理"PID 存活但心跳静默"的锁，输出
  `{pid, startedAt, ageMs, heartbeatAgeMs}` 并始终改名为 `.recovered-<ts>` 备份、绝不 unlink。
  自动回收一个"PID 存活但心跳过期"的记录时保留 `state.lock.reclaimed-<ts>-<id>` 审计备份；
  `ESRCH` 快速路径行为不变。`tower_doctor` 新增 `stateLock` 报告（`ageMs`、`heartbeatAgeMs`、
  `staleAfterMs`、`stale`），锁记录新增 `since`（记录写入时间；旧记录回退到 `at`）。
  改名 → 校验字节 → 再处置的顺序保持不变，回收中途被替换的记录会被还原而不会丢失。

- **#93 git mutex 等待按合并超时预算**：持有 git 锁的一方记录 `{kind:'git', phase}`，并让
  `tower_init`/`tower_teardown`/`tower_rebase`/`tower_spawn` 按 `merge.timeoutMs`
  （默认 900000）+ 60 s 边距等待，慢 pre-merge hook 不再让并发操作在 60 s 失败。超时错误携带
  `{holderPid, holderPhase, heldMs, waitedMs}`（消息形如 `held by pid 1234 (merge) for 92 s;
  waited 60 s`），`tower_status`/`tower_doctor` 新增 `gitLock {held,pid,phase,heldMs}` 与
  `git-lock` 检查；state 锁的 5 s 预算与 merge 超时默认值保持不变。

### 变更

- **#106 执行规范**：新增 `docs/agents/workflow.md`，把 Matt Pocock 技能流程（triage → spec →
  tickets → TDD → 两轴 code-review → retro）与 Tower 交付协议（worktree mission、scope 围栏、
  review/merge 门禁）合并为仓库唯一执行规范，`AGENTS.md` 指向它；明确 tag-only 与 published
  两种发布模式以及人工门禁（npm publish/2FA、保护分支变更）。
## 2.1.0（2026-10-23）

### 新增

- **#72 state 迁移**：`state.json` 的 `schemaVersion` 升到 3（v1→v2→v3 有序迁移链），并新增有序、纯函数式的迁移注册表
  （`domain/state/migrations.js`）。旧 state 在持有 state 锁的加载中自动迁移：先写
  `state.json.v<N>.bak` 备份，再原子替换、`revision` 只 +1、并向 activity 追加
  `state.migrated {from,to}`；只读工具只在内存中迁移，不改写文件。由更新插件写入的 state 现在
  以 `[tower:state-version-unsupported]` 拒绝（不再误报 `state-corrupt`），且绝不会被降级重写；
  迁移抛错以 `[tower:state-migration-failed]` 报出，原文件保持字节不变。`tower_doctor` 新增
  `stateSchema {currentVersion,supportedVersion,migrations,status}` 与 `state-schema` 检查。
- **#73 终态任务归档**：`merged`/`abandoned` 且 worktree 已移除的 mission 在达到可配置策略
  （`archive.enabled`/`archive.afterDays`/`archive.maxMissions`）后，于下一次变更边界移入
  `<git-common-dir>/dsh-tower/archive/index.json` 与 `archive/<year>.json`（各自带 `archiveVersion`
  头）。归档保留完整 mission、tasks、reviews、findings 与完成报告，state.json 只保留活跃任务，
  因此每次 mutation 不再重写全部历史；归档按 id 幂等，进程崩溃后可重试。`tower_status` 默认只列
  活跃任务，`includeArchived:true` 在活跃页后追加 `archived:true` 的压缩摘要（不含报告正文），
  `missionId` 详情会从 year 文件加载；归档损坏时降级为 `archive.unreadable` 诊断而不是抛错。
  `tower_doctor` 新增 `archive {missions,archivedMissions,stateBytes,archiveBytes,years,files,
  unreadable,policy}` 与 `archive` 检查。`tower_preflight`/`tower_merge` 对已归档 mission 保持原行为，
  新 mission 的编号也会避开归档 id。

- **#88 Unicode mission 标题**：`validateTitle` 改为接受可打印 Unicode（NFC 归一化、120 码点上限），
  显式拒绝 bidi override（U+202A–202E、U+2066–2069）与零宽字符（U+200B–200D、U+FEFF），控制/格式/
  代理码点单独报错；mission id 仍为 ASCII。CJK/西里尔/日韩/emoji 标题可完整往返 `tower_plan` →
  state → `tower_status` → `MISSIONS.md` → briefing，board 表格保持对齐。
### 变更

- **#89 completion report 上限**：`tower_complete.report` 新增 `gates.maxReportBytes`
  （默认 32768，按 **UTF-8 字节**而非字符计）硬上限；超限以 `invalid-argument` 拒绝并给出
  `nextAction`（把全文写进 mission worktree 的文件并引用路径），绝不截断。存储的完成报告新增
  `reportBytes`；`tower_status` 的分页摘要只返回大小，完整正文只在 `missionId` 详情中返回；
  `tower_doctor` 新增 `reports` 检查并报告仓库中最大的报告。旧 state 无需迁移：缺失
  `reportBytes` 时在读取时按 UTF-8 字节推导。

- **#90 scope 大小写**：`tower_init` 在检出目录上做一次性大小写探测并记录 `caseInsensitive`
  （探测失败记录 `null`，比较继续使用安全的 case-sensitive 默认值）；`tower_doctor` 报告
  `caseInsensitive` 与生效的 `comparisonMode`。在大小写不敏感的文件系统上，`fileInScope` 与
  `scopesOverlap` 折叠双方，因此 `src/Api/**` 与 `src/api/**` 视为重叠（plan 自动串行、扩 scope
  被拒绝），仅大小写不同的改动不再被 out-of-scope 门禁拒绝；在大小写敏感的检出上仍拒绝，但 blocker
  detail 会指出折叠大小写后本可匹配的 scope 条目。存储的 scope 文本保持原样。state schema 升到 3，
  v2 → v3 迁移回填 `caseInsensitive: null`。

- **#86 平台矩阵 CI**：`test` job 改为显式 include 矩阵——ubuntu Node 22/24 与 Windows Node 22
  （`test (22)`/`test (24)`/`test (22, windows)`），required context 名称不变；`win32Lower`/`isInside`、
  `shellSpec`、`renameWithRetry`、`unlinkWithRetry`、worktree `compareKey` 均改为可注入 seam，并在任意
  OS 上断言两条分支。Windows leg 已加入 `main` 的 required checks。

- **#91 Windows 测试确定性**：新增 `tests/helpers/cleanup.mjs`（有界重试 + 隔离 rename + `os.tmpdir()`
  守卫），37 个测试文件、106 处直接 `rmSync` 全部迁移；导入时把 Windows CI 的 8.3 短路径 TEMP
  规范化，消除短/长路径比较失败；Windows 全量套件连续 5 次全绿。
## 2.1.0-beta.1（2026-10-22）

**预发布**：本版本发布到 npm 的 `next` dist-tag，`latest` 继续保持 `2.0.4`，直到出现稳定版本。
从 2.0.4 直接跳到 2.1.0-beta.1，是为了让 #94 的交付闸门（mount smoke、发布闸门、证据约定）有一个
可验证的预发布载体；从 2.0.4 升级不需要改动配置。

### 新增

- **#95 mount smoke**：新增 `npm run smoke:mount`——打包本包、把 `scripts/mount-smoke/host.json` 中
  唯一 pin 的 host 装进一次性目录、创建一次性 `DSH_HOME` 与 profile、用真实 loader 启动，并断言
  **加载后的真实 surface**（29 个 `tower_*` 工具 id、3 个 skill、2 个 preset、`/tower` 命令，以及恰好
  一个顶层 `tower-bundle` 行，#66 不变量）；CI 增加 `mount` job（Node 22，5 分钟预算），
  `tests/mount-smoke.test.mjs` 锁定 oracle，并保持 host pin 等于 `COMPATIBILITY.md` 最新行。
- **#95 覆盖率可见化**：CI 每次 push 运行 `npm run test:coverage` 并输出覆盖率表（只接线：无阈值、
  无 baseline、无徽章）；`CONTRIBUTING.md` 写明 CI 能证明什么、不能证明什么。
- **#97 发布闸门**：新增 `npm run release:check`（`scripts/release-check.mjs`）。每次运行都打印上一个
  tag、`git describe`、自该 tag 起的提交数与 Unreleased 是否有内容；PR/分支 push 只警告（exit 0），
  tag push 在版本没有前进、tag 不是 `v<version>`、或 CHANGELOG 没有该版本内容时失败（exit 1）。
  CI 在每次 push 与 tag push 上运行它。
- **#97 发布清单**：`docs/guide/release.md` 把发布收敛为六步（版本 → CHANGELOG → COMPATIBILITY →
  `npm publish --tag next` → 注释 tag → `gh release create`），含里程碑 P0/P1 规则、CHANGELOG 段落的
  bash/PowerShell 提取命令，以及 `--verify-tag`、`--prerelease --latest=false` 与“先发布后打 tag”的
  原因。
- **#96 离线 issue 审计**：新增 `npm run audit:issues`（`scripts/issue-audit.mjs`），读取本地
  `tracker/issues.json` 导出，检查已关闭 P0/P1 的 `verified-by:`/`commit:` 两行契约，全程不访问
  GitHub；`--since` 只看约定日期之后的关闭，`tracker/` 是 gitignored 的本地快照。
- **#97 追踪看板**：新增 `docs/board.md`，把 owner 每周要问的三个问题写成可执行的 `gh` 命令，并记录
  标签/搜索语义（`--label P0,P1` 匹配单个字面标签，`--search 'label:P0,P1'` 才是 OR）。

### 变更

- **#96 受保护 `main` 与证据约定**：`main` 只能经 PR 合入（管理员同样受限），必需检查与“two-key
  路径 + 四行 PR body”写进 `CONTRIBUTING.md`；P0/P1 关闭必须带 `verified-by:` 与 `commit:` 两行。
  “某些路径允许直推”的例外被删除，因为 GitHub 的分支保护无法表达它——留一条服务器不会执行的规则
  比没有规则更糟。
- **#94/#97 追踪策略**：优先级只存在于 `P0`–`P3` 标签、领域在 `area/*`，issue 标题不再带 `[P*]`
  前缀；milestone 仍然只表示发布范围（一个 release 一个 milestone）。
- **README 徽章**：中英文 README 增加 “Listed on dsh-plugin.org” 徽章，链接到插件市场条目。
- **#66 all-or-nothing bundle**：`cordis.patch.yml` 改为单个 `tower-bundle` `cordis:group`，Host、
  skills 与 worker/reviewer preset 成为内部 section；子行不再可独立启停，避免 host 关闭后的 orphan。
- **#64 preset 前置校验**：模式进入与 `tower_plan` 前解析 worker/reviewer preset；缺失时以稳定
  `preset-missing` 拒绝并点名 `preset-tower-worker` / `preset-tower-reviewer`，不再先规划后死锁。
- **#65 可选能力开关**：`tools.exposeBatch/exposeImport/exposeLeases/exposeTests/exposeRecovery/exposeDoctor`
  可独立关闭；`gates.requireTests:true` 与 tests/tools 关闭的组合在配置解析时直接拒绝。
- **#67 组件文案**：host locale 增加 `components.{tower-bundle,tower-skills,preset-*}` 的
  title/summary/disables 中英文案；预设仍为内部 section，不再作为独立开关暴露。
- **#52 继续拆分 tools**：review/preflight/merge-rebase-teardown 拆为 per-tool 模块；
  `lib/tools.js` 降至约 503 行。
- **#51 two-phase 试点**：`tower_complete` 改为锁外 prepare + 锁内 revision 复核；`submitReview`
  同样拆为锁外准备（actor/worktree/tip/round）与锁内 revision 复核；新增
  `lock-holds.jsonl` 遥测与 doctor p50/p95 检查（>1s warn）。
- **#51 git 互斥基础**：新增 `withGitLock` / `git.lock`，用与 state lock 相同的 token/PID-dead
  回收协议串行化 git 操作，为把 git 移出 state lock 做准备。
- **#51 merge/rebase/teardown**：三者改为 prepare/act/commit；长 git 操作在 `git.lock` 下进行，
  state lock 只做 revision 复核与写回；rebase 增加可对账的 `rebaseIntent`。
- **#51 init/provision/merge reconcile**：init/provision 同样锁外 prepare + `git.lock` act +
  短 state lock 复核；merge 的 intent/landed 对账改为锁外 git 观察 + revision CAS，任何
  state lock 内不再启动 git。
- **#51 init/provision**：`tower_init` 与 worktree provision 同样改为锁外 prepare + `git.lock`
  下 act + 短 state lock 复核；provision 失败/并发变更时回滚 worktree 与 branch。
- **#68 owner 恢复提示**：`towerAgentId` 缺失时写工具现在返回可操作错误
  “run tower_init to re-claim”，`tower_status` 暴露 `towerAgentId/ownerMissing`，doctor 增加
  `tower-owner` 检查；`tower_init` 重新绑定后恢复写权限。
- **#52 Tower 拆分**：`lib/tower.js` 从约 2.9k 行降到 **535** 行；plan/mission/checkCompletion/
  missionContext/enrichedMissions/board/spawn/recording 拆为 `lib/tower/*.js` use-case 模块，
  `Tower` 方法仅作委托，行为、错误码与锁顺序不变。
- **#50 I/O 边界**：`node:fs` 仅保留在 `lib/adapters/store-fs.js`，`node:child_process` 仅保留在
  `lib/adapters/vcs-git.js`；其余 lib 模块经 adapter 导入，`package.json files` 补齐 adapters；
  新增架构回归锁定该不变量。
- **#50 依赖注入**：新增 `lib/adapters/default.js` 组合根；`Tower` 构造器接受
  `deps.store/vcs/clock/ids`，类内不再直接调用 git/store 模块；回归证明注入 adapter 生效。
- **#56 前置工作**：架构 fitness 规则按实际 `lib/adapters` 边界修正并全部升级为 error
  （domain-pure / child-process / fs / ambient-state / aggregate-size / tools-thin / tools-vocabulary），
  baseline 零违规；`docs/architecture/overview.md` 更新为实际分层、state/modes 契约和剩余差距。
- **#45 路线 A：TypeBox 单一 schema 源**：经调研 Schemastery 的 `toJSON()` 只序列化自身结构、不输出 JSON Schema，因此选用 TypeBox。29 个工具输入 schema 改为 `Type.Object(...)`；`define` 泛型从 schema 推导 `execute(args)` 类型；`tsc` 覆盖全部 tool 模块并加入 required/enum 负向 fixture。运行时注册前 JSON 化，wire schema 与迁移前逐项一致。
- **#50 test doubles**：`tests/support/memory-store.js` 与 `scripted-vcs.js` 提供无磁盘/无 git 的
  Store/Vcs 契约；新增完整 scripted lifecycle 与 10 项 adapter contract 测试。
- **#45 domain 类型**：`lib/domain/*.js` 纳入 checkJs，新增 `tests/type-contracts.ts` 正/负类型
  fixture；types 契约与 domain 签名对齐。
- **packaging**：`package.json files` 补齐 `lib/tower/*.js`，避免发布包遗漏 use-case 模块。
- **#45 错误结构化继续**：纯 domain、review/findings/read/batch/rebase、`lib/tower.js` 与 infra
  （store/config/git/tests）均改为抛出带 code 的 `TowerToolError`；`classifyError` 的 26 条
  prose `RULES` 表已删除，纯文本错误统一落到 `tool-internal`。
- **#54 mode 锁等待**：`mode.lockTimeoutMs`（默认 5000ms）统一 modes.lock 的有界等待与死锁回收语义。
- **#59 兼容性记录**：新增随包发布 `COMPATIBILITY.md`，doctor 增加 `host-version` 检查（verified /
  untested-newer / untested-older / unknown，仅警告）。
- **#61 共存冲突**：README 增加 “Known conflicts”，doctor 增加 `loader-conflicts` 检查。
- **#58 仓库产物排除**：`docs.boardLocation:"repo"` 与仓库内 `worktrees.root` 自动写入
  `.git/info/exclude`（幂等，绝不改 `.gitignore`）；新增 `init.autoExclude`。
- **#44 模式进入审计**：`tower_status` 增加 `mode.lastChange`/`mode.history`；新增
  `mode.requireHumanAckOnFirstEntry` 与 `/tower ack`；安全文档补充模型主动进入的威胁模型。
- **#43 默认值提醒**：doctor 的 `default-reversals` 检查提示仍依赖旧默认值的 profile。
- **#60 提供商冷却**：spawn 在连续可重试失败后进入进程内冷却并收缩预算；
  `tower_status.spawn` 暴露 `{inflight, budget, blockedUntil}`。
- **#48 发布文件守卫**：新增 `scripts/pack-manifest.txt`、`npm run pack:check` 与 CI 步骤。
- **#62 工具面预算**：`tools.exposeOperational:false` 可跳过 batch/resource/import/legacy/recover/test/doctor 工具。
- **#47 live 守卫**：`tests/live` 需要显式 `DSH_LIVE=1` 与隔离的 `DSH_HOME`，不再可能误跑真实 profile。
- **#63**：doctor 不再把正常 live worker 视为 warn。

## 2.0.4（2026-10-21）

### 变更

- **文档索引补齐**：根 README 的“文档”区补上《什么时候用 Tower》链接；`docs/README.md` 新增
  “All pages”完整页面索引（指南 / 参考 / 运维与背景），与中文文档索引对齐。
- **全量文档与产品一致性审查（功能/哲学）**：把 `review.requireReview` 默认 `false`（审查可选）
  同步到快速开始、示例、FAQ、blocker/测试/架构/配置/迁移说明与中英文页面；修正测试门禁描述为
  当前分支 tip（而非“被审查 tip”）；修正单 mission 审查豁免需要
  `gates.allowReviewExemption:true`；补齐 2.0.1–2.0.3 升级说明；README 的“何时使用/工作流对比”
  不再把独立审查写成默认必经步骤。
- **模型可见工具描述同步**：`tower_plan` 的 `reviewPolicy`、`tower_complete` 的完成语义、
  `tower_preflight` 的 review blocker 条件，以及 reviewer 错误文案不再暗示“完成即等待审查”。
- **模式控制默认改为 Agent 可操作**：`mode.allowAgentControl` 默认 `true`，`tower_control` 默认注册，
  模型可带理由进出 Tower 模式；设 `false` 可恢复仅人类控制。同步删除文档中的“human-owned/人类掌握”
  表述，改为“可配置、显式且可归因”；模式提示、工具参考、安全模型与 UI 说明一并更新。

### 修复

- **安全审计 2026-10-21（#13）**：授权解析改为 fail-closed（未登记/无法解析的调用者不再被视为
  tower）；`tower_merge` 只合并 gate 校验过的 SHA 并在 gate→merge 间重新校验 base/tip；
  已落地对账要求分支 tip 真正包含在 base；reviewer 身份与 spawn tip 缺失均拒绝；完成时拒绝 dirty
  worktree；spawn 先预留 roster 再启动并在失败时回收；provision/teardown 与状态写入增加回滚/归属
  校验；state/tower 锁改为可安全回收死 PID 并避免删除活跃锁；Git 子进程剥离 `GIT_*` 重定向，
  测试发现使用最小环境；lease status 不再回显 token；仓库级配置只能收紧、不能放宽 `mode.*`；
  恢复 skill 删除破坏性 rm 指引。
- **GitHub Issues #14–#42 的回归项**：stale roster 可恢复；dirty completion、adopt 重复观测、
  spawn 失败、配置嵌套未知键、doctor 坏配置、teardown 分支删除失败、batch receipt 文件校验、
  mode/control/reload 事件、Git 超时配置、不可变 SHA merge、测试 receipt 体积上限等。
- **模式状态未知时显式提示**：UI 在无法从已加载历史证明模式时显示 `mode unknown` chip，
  不再静默伪装为关闭；同一 session 还会持久化最近已知模式（7 天过期，仅展示，不单独驱动 denied
  行）；新增未知调用者对 `tower_mission` / `tower_test` / finding 工具的身份拒绝。
- **`tower_recover`**：新增恢复诊断/显式 stale state-lock 清理工具；只移动 PID 已死的锁到备份，
  需要 `confirm:"CLEAR_STALE_LOCK"`，绝不重置 state/worktree。
- **#30 工具层显式错误码**：tools 层的校验/前置条件不再依赖文本 regex，改为直接抛出带稳定 code 的
  `TowerToolError`（invalid-argument / reviewer-prerequisite / spawn-unavailable / preset-missing /
  not-authorized 等）。
- **文档与实现不一致**：`gates.requireTests` 文档原写“reviewed tip”，实现校验当前 mission 分支
  tip；已同步英文/中文配置、测试与 blocker 参考。

## 2.0.3（2026-10-18）

### 新增

- **`review.requireReview` 全局开关**：默认 `false`（审查可选）；设为 `true` 时合并门禁强制独立 clean
  审查（`no-review`/`not-clean`/`review-hold`/`review-not-approved`/`tip-moved`/
  `review-mission-mismatch`）。`tower_review` 始终可提交并记录；全局开启时单 mission 仍可用
  `reviewPolicy:"none"` + 理由做更窄的豁免。

### 变更

- **应用场景文档补充具体举例**：`docs/guide/scenarios-and-philosophy.md` 与中文版新增 Tower 七类
  场景的“具体例子/为什么用 Tower”速查表，以及 Tower、Agent Teams、Ralph 循环、Workflow 编排、
  普通并行子代理和混合阶段各自的具体例子；同时说明独立审查默认可选、可全局强制，并更新 README、
  FAQ、配置/安全参考页与中文对应页。
- **离线套件**：219 项（新增 `review.requireReview:false` 无 reviewer 合并用例）。

## 2.0.2（2026-10-18）

### 新增

- **UI 常驻 Tower 模式指示器（#11）**：`dsh-tower-ui` 0.2.1 在 composer dock 显示
  `Tower · on` chip（历史推导、刷新后仍在），tooltip 包含 `/tower off`、仓库 basename、
  workspace lock 状态与最后变更者；不再只有一次性命令输出。
- **模式感知的 disabled 工具行（#12）**：Tower 模式激活时动态注册 denyTools 的 toolview
  （含 `update_goal` resume），把 guard 拒绝渲染为独立的 `Tower mode · disabled` 行；模式关闭后
  销毁注册，原生 toolview 恢复。所有 `mode.denyTools`（可见时）与默认 12 项均覆盖。

### 变更

- **文档变更补记**：2.0.1 已随包发布中英文
  [应用场景与设计哲学指南](docs/guide/scenarios-and-philosophy.md)
  （[中文](docs/zh/guide/scenarios-and-philosophy.md)），并在 README、文档索引与 FAQ 增加入口；
  本条补记避免发布日志遗漏纯文档变更。UI bundle 版本升至 0.2.1（private，不单独发布）。

### 修复

- **#11 Web UI 缺少 Tower 模式/workspace lock 的持久指示**：dock chip 从会话历史推导模式，
  `/tower on|off`、`tower_control`、`tower_mode` 更新后重新渲染；无模式事件时回退到静态提示。
- **#12 Tower 模式拒绝的工具显示为普通失败**：对 `tower mode:` 拒绝使用 warn/neutral 样式与
  `Tower mode · disabled` 标签，保留可操作消息与 `/tower off` 提示；普通错误样式不变。

## 2.0.1（2026-10-18）

### 新增

- **`tower_batch` 的 `abandon` 动作**：可带 `reason` 退掉过期的 open batch，不修改 mission 状态；
  用于"先 merge 后 close"或证据窗口已过的场景。
- **应用场景与设计哲学文档**：新增中英文
  [`docs/guide/scenarios-and-philosophy.md`](docs/guide/scenarios-and-philosophy.md) /
  [`docs/zh/guide/scenarios-and-philosophy.md`](docs/zh/guide/scenarios-and-philosophy.md)，覆盖 Tower
  设计哲学、适用/不适用场景、与 Agent Teams / Ralph 循环 / Workflow 编排 / 普通并行子代理的对比表、
  5 个落地场景、选择路径、成本/反模式与检查清单；根 README、文档索引和 FAQ 增加入口与摘要。

### 修复

- **#3 `allowAgentControl` 被 schema 默认值遮蔽**：移除 `mode.allowAgentControl` 的 schema 默认值，
  在 legacy 别名解析后再应用默认；随包 patch 改用 canonical `mode.allowAgentControl: true`。
  Cordis 校验后的配置现在能正确注册 `tower_control`。
- **#4 `tower_preflight` 未知 mission 产生非 lossless 输出**：`evaluateGate` 的 early return 与工具
  包装补齐 `branchTip/baseTip/changedFiles/review` 的 `null`/`[]` 形状。
- **#5 未知依赖被分类为 `tool-internal`**：`depends on unknown mission` 归入 `invalid-argument`。
- **#6 worker 可 spawn 到 merged/abandoned mission**：spawn 前拒绝终态 mission，不再 provision/
  activation，不再改写已合并 mission 的 owner/generation。
- **#7 live `tests/live/ui-slots.cjs` 在新会话 dock 隐藏时误报**：先提交 host-handled `/tower`
  命令绑定会话，再断言 dock；`DSH_TEST_EXPECT_HINT=1` 才要求 dock 可见。
- **#8 `plan-mode.test.mjs` 写入真实 `$DSH_HOME`**：测试前设置临时 `DSH_HOME` 并在 after 清理；
  清理了历史 `session-plan-test` 残留。
- **#9 `tower_batch` close 拒绝 merged 成员/无法退掉 stale batch**：`merged` 与 completed 一样
  可 close（checks 仍从完成报告/testRuns/close-time checks 解析）；新增 `abandon` 且 batch 状态
  可退，不会永久卡死。
- **#10 `tower_doctor` 在成功 teardown 后误报 worktree missing**：跳过带 `worktreeRemovedAt` 的
  mission，并在检查详情中注明已移除数量。

### 变更

- 离线套件增至 212 项（新增 issue 回归覆盖）；`docs:check` 仍为 28 tools / 32 blockers /
  30 errors / 25 events。

## 2.0.0（2026-10-18）

### 新增

- **仓库级配置层**：`Tower.open()` 读取 `<git-common-dir>/dsh-tower/config.json`，优先级为
  代码默认 < profile 配置 < 仓库配置 < 工具参数；`review`/`merge`/`worktrees`/`spawn` 分组生效。
- **稳定工具错误码**：新增 `lib/errors.js`，工具失败统一 `[tower:<code>]` 前缀，覆盖 17 个 code；
  新增 `docs/reference/errors.md` 并由 `npm run docs:check` 校验。
- **finding 生命周期**：新增 `tower_findings`（列表/读取/状态流转/备注），状态为
  `open → triaged → fixed` / `wontfix` 且可重新打开；只有 tower 或 worker 能改状态，reviewer 只读。
- **中文文档**：新增 `docs/zh/`（文档索引、quickstart、工具/配置/blocker/错误码参考），
  与英文参考页保持同一套工具名、blocker 与错误码。
- **测试与门禁**：新增仓库配置、finding 生命周期、工具别名/错误码/输出 schema、spawn mock
  与全流程 schema 校验用例；`docs:check` 同时校验中英文参考页、工具名、blocker 与错误码。
- **协议硬化**：`tower_interrupt`（停止 running agent）、`tower_send(interrupt:true)`；
  `tower_init` 支持 `autoGitInit`/`snapshotDirty`/`reanchor`；worker 不能直接完成/放弃/扩界，
  completed 必须经 `tower_complete`；单 mission 单活 worker + `takeover` 接管 + generation。
- **治理与可观测**：可选 `mode.workspaceLock` 仓库互斥；`spawn.maxLiveWorkers`、`send.maxPerMinute`
  与 roster stale 标记；`tower_status` 分页/单 mission 明细/gate digest/markdown；`MISSIONS.md`
  人类可读门板；`tower/*` 进程内事件；`tower_complete.checks` + `gates.requireChecks`。
- **热重载**：`/tower reload` 与 `tower_reload` 调用 DSH HMR `reconcileProfile`；新增
  `npm run dev:hmr` 脚本把 linked 仓库加入 profile HMR watch root；`docs/guide/hot-reload.md`。
- **2.1 测试准入**：读取 worktree `package.json` 的 `tower.testDiscovery`（TAP/json-array），支持
  `tests.admission:spawn|complete`、16 MiB/60s 预算、minCount/required；`tower_test` 与
  `tower_complete` 自动生成 `tests` check；`gates.requireTests` / `tests-missing` / `tests-failed`。
- **2.1 批次与运营**：`tower_batch`（create/status/close，冻结成员、requiredChecks、receiptPaths）、
  `tower_resource`（advisory lease，token/过期显式 force）、`tower_doctor`（只读健康契约）、
  `tower_import_legacy` / `tower_legacy_map`（只读快照 + 审计映射）。
- **2.1 治理**：per-repo roster watchdog（`spawn.staleMs` 15s 标记 stale 并阻断合并）、
  `spawn.maxWaitMs` 90s、`mode.workspaceLockScope`、plan/tower 互斥（默认清除 plan）、
  `/tower base <branch>`、`docs.boardLocation`、delivery ack、merge intent 持久化。
- **2.1 UI**：ui-bundle 增加 12 个 tower tool 卡片、composer dock 最新摘要与 shell.overlay 瞬时状态条；
  纯会话派生，无 Host RPC/iframe。
- **2.1 文档**：`docs/reference/testing.md`、`operations.md`、`doctor.md` 与中文同步；工具面 28。

### 变更

- **结构化输出 schema**：全部工具声明 output schema（spawn/status/diff/merge/review/preflight
  等核心工具含字段结构），并按 DSH 的输出校验规则保证可空字段可空。
- **命名统一（兼容别名）**：mission 级工具同时接受 `id` 与 `missionId`；`task_done`/`taskDone`、
  `task_drop`/`taskDrop`、`clear_blockers`/`clearBlockers`、`include_read`/`includeRead`、
  `dry_run`/`dryRun`、`timeoutMs`/`timeout_ms`、`waitMs`/`wait_ms` 等写法均可，并在参数 schema
  中显式声明；输出保持既有规范。
- **诊断信息**：`tower_status` 增加 `config.path`、`config.repoConfigPresent` 与
  `findingsByStatus`；worker/reviewer preset 允许 `tower_findings`。
- **配置解析**：兼容别名只用于补缺——同时设置 `section` 与 `mode.promptSection` 时规范键优先；
  仓库配置增加 1 MiB 大小上限与 `__proto__`/`constructor`/`prototype` 等危险键拒绝。
- **配置默认值**：`mode.denyTools` 追加 workflow/ralph/subagent/subagent_fork/wait_agent/team_task_list
  （Tower 模式与其它编排互斥）；新增 `spawn.maxLiveWorkers:4`、`spawn.staleMs:15000`、
  `spawn.maxWaitMs:90000`、`send.maxPerMinute:120`、`gates.requireChecks:false`、
  `gates.requireTests:false`、`docs.board:true`、`leases.ttlMs:900000`、`dev.hotReload:true`；
  随包 patch 打开 `workspaceLock`/`interruptDefault`/`autoGitInit`。
- **briefing**：worker/reviewer 生成历史审查、上一轮 findings/decision、completion checks 与
  related findings，长文本截断；reviewer 必须核对 completion checks。
- **输出/工具面**：`tower_status` 增加 total/offset/nextOffset/detail/markdown，并**默认只返回前 20 个 mission**（旧版返回全部；旧调用需要更多时用 `limit`/`offset`）；`tower_adopt`
  支持 `retireMissing:false`；`tower_mode` 返回 pluginVersion/HMR/workspace lock；`tower_roster`
  增加 `stale`。工具总数最多 28（含 doctor/test/batch/resource/import/legacy_map 与可选的 control/reload）。
- **离线套件**：测试增至 206 项（含 2.1 discovery/batch/leases/legacy/doctor/UI/plan-mode/integration 用例）。
- 除 `tower_status` 默认分页与 `mode.denyTools` 默认扩充外，既有工具参数与输出保持兼容。

### 修复

- **模式工具 schema 与返回值不一致**：`tower_mode`/`tower_control` 的 `lastChange`、`pausedGoal`、
  `goalNote` 在正常路径返回 `null`，原 schema 会触发 DSH 强制输出校验失败；已改为可空并补回归测试。
- **错误码分类补全**：state 校验失败统一归为 `state-corrupt`；`tower_complete` 的未完成任务、
  blocker、无提交、未读消息等前置条件归为 `invalid-transition`，不再落到 `tool-internal`。
- **findings 更新后的计数**：状态流转后返回的 `counts` 之前是旧值，现在按变更后重新统计。
- **findings 只读路径**：列表/读取不再获取写锁，与工具描述一致，长合并或 hook 期间也能读取。
- **mission id 规范化**：`tower_mission` 对首尾空白的 `id` 先 trim 再查找，不再误报
  `mission-not-found`。
- **角色绕过**：worker 之前可经 `tower_mission` 直接 completed/abandoned/扩界或清 blocker，
  绕过 `tower_complete` 的未读/提交证据；现由服务端角色强制。
- **并发与接管**：同一 mission 不再允许出现第二个 live worker；stale/interrupted/failed 的
  worker 可显式 takeover，running worker 必须先中断，否则 `takeover-refused`。

## 1.3.0 — 2026-10-18

- **独立的只读 reviewer preset**：新增 `reviewer.js` / `tower-reviewer`，去掉 `write`/`edit`/`pwsh`/
  `tower_mission`/`tower_complete`，只保留读、`tower_diff`、消息、finding、review；`tower_spawn`
  按 role 映射 preset，reviewer 必须等待 mission `completed`。`tower_review` 会记录 reviewer spawn
  时的 tip，审查期间改动分支将被拒绝（修复自审风险）。
- **新增 `tower_diff`**：只读 merge-base diff（files/commits/patch），供 reviewer 使用。
- **声明 `Config` schema**：`section`/`allowAgentControl` 兼容别名 + `mode`/`review`/`merge`/
  `worktrees`/`spawn` 分组；评审轮数、合并超时/缓冲、worktree 根、spawn preset/model 等可配置；
  `mode.storePath`/`maxEntries`/`autoPauseGoal`/`denyTools`/`sectionAppend` 生效。
- **spawn 健壮性**：preset 存在性预检、按 role 选择 preset/model、失败/空闲状态写回 roster。
- **内置 Agent Skills**：`skills/tower-worker-protocol`、`skills/tower-review`、`skills/tower-recovery`，
  通过 `dsh-tower/skills` provider 注册；worker/reviewer preset 允许 `skill`。
- **文档**：新增 `docs/`（quickstart、安装升级迁移、工具/配置/blocker 参考、架构、运维、安全、FAQ、
  示例）；README quick start 修正为“先 reviewer 后 preflight 全绿”，工具数/测试数/blocker 数修正；
  `npm run docs:check` 与 CI 校验文档与代码一致。
- `package.json` 增加 `@deepseek-ai/schemastery` 依赖、`files` 补充 reviewer/skills/docs/贡献与安全文档。
- 测试 26 项（新增 preset/skills/config 四个用例）。

## 1.2.0 — 2026-10-18

- **`tower_merge` 对“提交已落地但调用报错”的恢复**：合并命令失败/超时后检查 `HEAD`，若已是
  `[baseTip, branchTip]` 双父合并提交则视为成功并记录；失败时清理 `MERGE_HEAD` 与陈旧锁文件，
  只回滚与本 mission 相关的路径，避免 index/工作树残留。
- **区分失败类型**：真实内容冲突返回 `merge-conflict`（保留 blocked 语义）；hook/进程失败返回
  `merge-hook-failed`，附带 `timeout: true`（超时）与 `cleanup` 字段，mission 保持 `completed`
  以便重试。
- **合并超时可配置**：`tower_merge` 新增 `timeoutMs` 参数（默认 15 分钟），并把合并输出缓冲提升到
  64 MB，慢速 `pre-merge-commit` 钩子不再被 15 秒默认超时误杀。
- **自动对账已落地合并**：`tower_merge` 检测 branch/reviewed commit 已包含在 base 中时，找到对应
  merge commit（或落地 tip）并直接记录为 merged（`reconciled: true`），无需手工改 Git 历史。
- **`tower_rebase`**：branch 已包含于 base 时返回 `alreadyMerged`/`skipped` 且不再把分支
  fast-forward 到 base tip，保留已审查的 tip 供 `tower_merge` 记录。
- **状态机**：允许 `blocked → completed`；`missionSummary` 暴露 `mergedCommit`/`mergedAt`。
- 测试：22 项（新增 reconcile、rebase skip、hook 失败、hook 超时四个协议用例）。
- 修复 GitHub issues #1 / #2。

## 1.1.2 — 2026-10-18

- README 文件更名：默认 `README.md` 改为中文版，英文版移到 `README.en.md`；两边的语言切换链接、
  `package.json` 的 `files`、`CONTRIBUTING.md` 与 dsh-plugin 提交信息同步更新。
- 无运行时行为变化。

## 1.1.1 — 2026-10-18

- README（英文/中文）与 dsh-plugin 提交信息中注明：Tower 模式的灵感来自 **Kimi Code**
  （Moonshot AI）的实验性 Tower 模式；本项目是面向 DSH 的独立实现，不包含 Kimi Code 源码，
  与 Moonshot AI 无隶属关系。
- 无运行时行为变化。

## 1.1.0 — 2026-10-18

- **包名改为 `dsh-tower`**：Host 插件名、`tower-worker` preset 插件名、`cordis.patch.yml`、
  可选 UI 包（`dsh-tower-ui`）与中英文 README 全部同步改名；移除 `package.json` 的 `private` 字段。
- **`dsh-tower@1.1.0` 已发布到 npm**（首次发布审核已通过）：`dsh plugin --profile web add dsh-tower`
  即可安装并可进入 DSH 插件中心；同时保留 `github:louifinn/dsh-tower` 源码安装与本地 checkout 链接。
- 已安装 `@local/dsh-tower` 的用户需要 `remove_bundle` 后重新安装 `dsh-tower`；配置项 `id: tower`
  与 config 内容不变，运行行为无变化。

## 1.0.5 — 2026-10-18

- README 增加源码安装命令 `dsh plugin --profile web add github:louifinn/dsh-tower`，满足
  dsh-plugin.org 的收录要求（公开仓库 + `dsh-plugin` topic + README 安装命令 + 根 package.json）。
- 无运行时行为变化。

## 1.0.4 — 2026-10-18

- 版权署名统一为 **Loui Finn**：`LICENSE`、`README.md`、`README.zh.md` 与 `package.json` 的 author。
- 无运行时行为变化。

## 1.0.3 — 2026-10-18

- 开源前整理：README 改为英文主文档（中文版保留在 `README.zh.md`），补充特性、安装、安全约束、
  工作原理、排障与贡献说明；添加 CI/许可证徽章与 “powered by dsh” 徽章。
- `tests/README.md`、`ui-bundle/README.md` 改为英文并去掉与特定会话绑定的表述。
- 新增 `CONTRIBUTING.md`、`SECURITY.md`；`.gitignore` 增加 `.env`/密钥/覆盖率等防泄漏规则。
- `package.json` 补充 repository/homepage/bugs/keywords 元数据。
- 清理提交作者邮箱：历史提交改用 GitHub noreply 地址重新发布。
- 无运行时行为变化。

## 1.0.2 — 2026-10-18

- **仓库布局改为符合 DSH 插件规范**：仓库根目录即 bundle 包根目录，`package.json`（含
  `dsh.bundle.patch`）与 `cordis.patch.yml` 都在根目录；原先的 `bundle/` 子目录已移除。
- `package.json` 合并了插件包声明（name/version/exports/files/dsh）与开发脚本（`npm test`）。
- 测试与文档中的相对路径同步更新（`../bundle/...` → `../...`），README 更新为插件包说明。
- 无运行时行为变化。

## 1.0.1 — 2026-10-18

- **修复：`/tower <指令>` 会把一条没有 `role` 的消息写入会话，导致后续模型请求 422
  `messages[N]: missing field role`（会话表现为“损坏”）。** `agent.steer` 需要完整的
  `UserMessage`（`id` + `role` + `content` + `source`），不是 `{content, source}` 初始化对象；
  转发时改为本地构造完整消息（`randomUUID()` 作为 id），与 `createUserMessage()` 的形状一致。
- 新增回归测试：mock 上下文断言转发消息带 `role:"user"` 与唯一 `id`；
  隔离 Web 运行时用 `/tower 这是一条测试消息` 实测模型正常回复，会话日志中 spliced/user/message
  均带 `role`/`id`。
- 提供 `tests/live/repair-session.cjs`：可修复已被旧版本写坏的会话日志（补 `role`/`id`，
  原子写 + 备份 + 生成验证副本）。

## 1.0.0 — 2026-10-18

- `/tower` 命令支持裸调用、`on`/`off`、以及携带用户指令（`/tower on 继续`、`/tower off 继续`、`/tower 继续`）；指令与附件通过 `agent.steer` 转发。
- 新增 `allowAgentControl` 配置：开启后模型可通过 `tower_control` 自行进出模式，必须给出理由。
- 进入模式时通过 `ctx.goals.pause` 暂停活跃 goal，并在结果中提示用户自行恢复。
- 模式持久化到 `$DSH_HOME/tower-mode/modes.json`（原子写、保留 200 条）。
- 移除 P6 验收用的临时 `tower_mode_dev` 钩子。
- 新增 README、单元测试、协议 e2e 测试与 opt-in UI bundle。
- 版本从 0.1.0 提升到 1.0.0。

## 0.1.0 — 2026-10-17

- 首个可用版本：P1–P6（mission/worktree/spawn/inbox/review/merge/rebase/teardown/mode）。
