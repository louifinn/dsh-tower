# 工具错误码

[English](../../reference/errors.md) | **简体中文**

工具失败是抛出的错误，不是 `{ok:false}` 结果（门禁结果是例外：见 [blockers.md](blockers.md)）。
每个抛出的错误都以稳定 code 作为消息前缀。本版本定义 60 个工具错误码。

```
[tower:mission-not-found] unknown mission "M9"
```

调用方可以匹配前缀，而不必匹配文案。下面的 code 保留给对应条件；没有更具体匹配的消息会报告为
`tool-internal`。

| Code | 含义 | 典型触发 |
|---|---|---|
| `invalid-argument` | 工具参数缺失、格式错误或不被允许。 | 缺少 `missionId`/`id`；未知状态；空 report；非法 scope glob；`timeoutMs < 1000`；更新时传入 `status: "all"`；未声明的顶层输入键，包括已移除的 `repoRoot`（#230/#277）。 |
| `repo-invalid` | 会话工作目录不是规范的 Tower 仓库根目录，或生成的子 agent 未解析到父仓库的同一 common dir。 | 从子目录、linked worktree、非 Git 目录、损坏的仓库、外来仓库/状态、不匹配的 workspace 锁，或位于父 common dir 之外的子 checkout 调用仓库级工具 |
| `not-initialized` | 该仓库尚未初始化 Tower。 | 在 `tower_script` 内调用 `tower.repo.init({})` 之前调用读取类工具 |
| `mission-not-found` | 不存在该 id 的 mission。 | 过期或拼错的 `M9` |
| `finding-not-found` | 不存在该 id 的 finding。 | `tower.finding.list({ id: "F99" })` |
| `invalid-transition` | 请求的状态转换不被允许。 | 尝试 blocked→merged；finding 状态图之外的流转；reviewer 修改 finding；在还有未完成任务、blocker、无提交或未读消息时完成 mission。 |
| `stale-base` | 操作准备期间仓库状态已变化，需要重试。 | two-phase mutation 重校验 |
| `base-mismatch` | 检出分支与记录的 `state.base` 不一致，规划或 spawn 会把仓库拆散。 | 在 `tower.mission.plan` / `tower.agent.spawn` 时 HEAD 位于其他分支（或 detached），而不是 `state.base` |
| `worktree-dirty` | mission worktree 有未提交改动，不能完成。 | `tower.mission.complete` 前遗留 staged/modified/untracked 文件 |
| `state-locked` | 另一个 Tower 写入者持有 state 锁。 | 锁超时后的并发写 |
| `state-corrupt` | Tower state 文件不可读或无效。 | 手工编辑过的 `state.json`；非法 JSON；没有可用的 `schemaVersion` |
| `state-version-unsupported` | state 文件的 schema 版本高于本构建支持的版本，或无法迁移。 | 打开由更新插件写入的仓库；未知的旧版本；本构建拒绝降级 |
| `state-migration-failed` | state 迁移抛出异常；原文件未被修改。 | 迁移步骤中的 bug；查看迁移前的 `state.json.v<N>.bak` |
| `config-invalid` | Tower 配置无效。 | 格式错误的仓库 `config.json`、违反 schema 的值 |
| `config-unknown-key` | Tower 配置存在未知顶层键。 | 例如把键拼成 `allowAgentToggle` |
| `git-failed` | git 命令因未归入其他分类的原因失败。 | 被拒绝的合并命令、非法 ref |
| `git-timeout` | git 命令超时或输出超出缓冲区。 | 慢 pre-merge 钩子、超大 diff |
| `spawn-unavailable` | subagents 服务不可用。 | 没有 `subagents` 的 Host |
| `provider-missing` | 没有注册的 subagent provider。 | provider 列表为空 |
| `provider-cooldown` | 连续可重试的 provider 失败后，spawn 进入短暂冷却。 | 等待 `blockedUntil` 后重试 |
| `model-alias-unknown` | 模型池别名选择或直接 fallback 引用指向了 Tower profile 的 `spawn.models` 中未定义的别名。 | `spawn.defaults{worker,reviewer,survey}`（profile 或仓库）、`spawn.models.<alias>.fallback`，或 `agent.spawn`/`agent.takeover` 的逐次 `spawnModel` 指定了未定义别名（`inherit` 为保留值，不能作为真实别名） |
| `model-route-not-allowed` | Host 启用子代理模型选择且允许路由列表非空时，某个模型池路由不在允许集合内。 | `spawn.models` 别名（或选择它的默认/覆盖）的 provider/model 不被当前 Host `subagentModelSelection.allowedRoutes()` 允许；Tower 绝不改用 Host `defaultModel`。配置 load/save、doctor 报告，spawn 权威拒绝 |
| `model-route-unavailable` | 选定的模型别名在 spawn 时无法解析或启动，且没有任何直接 fallback 候选成功启动。 | `startActivation` 在注册新 child 之前以模型/provider/路由/预启动错误拒绝，或仅有的候选在预启动 Host 允许路由检查中被拒绝 |
| `model-fallback-exhausted` | 主别名及其有界直接 fallback 列表中的所有候选都在 child 启动前失败；最终错误列出每次尝试与失败 code。 | 同一次 spawn 中有两个或以上 spawn 时模型解析/路由/预启动尝试失败。参数、ACL、域校验失败与启动后失败绝不推进 fallback；已启动的 child 永不被切换 |
| `model-selection-invalid` | 已挂载的 Host 子代理模型选择设置处于启用状态但无效或不可读；Tower fail closed，拒绝显式模型路由，绝不把该限制当作不受限。 | 实时 Host `subagentModelSelection.allowedRoutes()` 因启用的 `allowedModels` 为空、格式错误或重复而抛出 `INVALID_MODEL_SELECTION_SETTINGS`（已安装 DSH 0.3.0-rc.4），或存在但无有效策略 API 的服务返回格式错误/空/重复的路由列表；配置加载、仓库打开、spawn 与 doctor 均检查 |
| `preset-missing` | 该 Tower 配置需要的 agent preset 未注册。 | 配置变更或升级后所需的 preset 未注册，或安装后未重启 DSH |
| `reviewer-prerequisite` | reviewer spawn 的前置条件未满足。 | mission 尚未 `completed` 或还没有 worktree 就 spawn reviewer |
| `review-disabled` | 本项目的插件配置已将合并前审查关闭，因此没有审查代理、审查结论或审查阻塞项。 | 在合并前审查关闭时启动审查代理，或记录一次审查 |
| `unknown-method` | 指定的 resource.verb 方法不在 `tower_script` ACL 矩阵中，或属于当前组合已禁用的可选组件。 | 脚本调用 `tower.mission.planDag` 等保留/未知方法，或在组件行关闭时调用 `batch.*`、`lease.*`、`import.*`、`test.run` |
| `host-unsupported` | DSH Host 未提供可用的 `ctx.ptcRuntime` 服务，3.0.0 的 `tower_script` facade 无法启动。 | DSH 低于 0.3.0-rc.2 或组合中没有 PTC 运行时服务时启动插件或运行 doctor |
| `not-authorized` | 调用方 agent 角色无权执行该操作。 | worker 调用仅限控制塔的工具，或修改 mission 状态/scope；reviewer 修改 finding |
| `workspace-busy` | 另一个 Tower 会话持有该仓库的 workspace 锁。 | `mode.workspaceLock:true` 时第二个会话调用仓库级工具 |
| `mode-store-corrupt` | 持久化的 Tower 模式存储不可读或已损坏，无法确定属主的模式。 | takeover 或读取模式时 `modes.json` 被截断、不是合法 JSON，或不是 `{version,modes}` 文档 |
| `mode-persist-failed` | Tower 模式变更无法写入模式存储；执行 `/tower off` 时会回滚，使会话保持磁盘记录的模式。 | `/tower on/off`、`tower_mode` 或 workspace 锁持久化无法写入模式存储（损坏的字节、不可写路径，或模式存储锁被占用） |
| `owner-live` | 当前 Tower 属主仍在活动，无法转移所有权。 | 旧属主 Tower 模式仍开启且持有活动 workspace 锁时执行 takeover |
| `owner-busy` | 仍有活动的 roster Agent 或外部 workspace 锁，阻止所有权转移。 | 有运行中的 worker，或另一个会话持有 workspace 锁时执行 takeover |
| `approval-unavailable` | 所有权转移、交付物接受、git-init 授权或塔的 `rule.set` 操作规则编辑所需的人类批准通道不可用，或策略拒绝批准。 | 缺少 userQuestions 服务、批准被策略阻止或 answerer 不可用时调用 `tower_mode({active:"takeover"})`、`tower.mission.accept({ missionId })`、非 Git cwd 且 `init.autoGitInit:true` 的 `tower.repo.init({})`，或 `spawn.rule.requireApproval:true` 时的 `rule.set({ text })` |
| `approval-declined` | 人类拒绝或取消批准，或未回答 git-init 授权；未改动任何内容（对 `rule.set` 规则文本、配置与审计均不变；对 git init 未创建 `.git`、Tower 状态或 pending marker）。 | `requireApproval` 下的 `rule.set({ text })` 中人类选择 Keep current rule、关闭对话框或不作答；artifact 接受或 `tower.repo.init({})` git-init 授权被拒绝、取消、超时或未回答；同一回合重复 git-init 调用直接失败且不再询问 |
| `acceptance-human-only` | artifact mission 只有在人类接受整个已提交 tip 后才能合并；agent 不能代为接受。 | worker 对 artifact mission 调用 tower.mission.accept |
| `worker-limit` | 仓库达到 `spawn.maxLiveWorkers` 个活跃 worker。 | 默认上限下 spawn 第五个 worker |
| `rate-limited` | 达到 `tower.agent.send` 的每分钟速率限制。 | 超出 `send.maxPerMinute`；稍后重试 |
| `agent-not-resumable` | `wake:true` 的目标无法恢复，已持久化的消息因此无法启动一回合。 | 向处于 stopped 状态且没有续接状态的 agent 调用 `tower.agent.send({ wake: true })` |
| `takeover-refused` | mission 仍有运行中的 worker。 | 在 `tower.agent.interrupt` 之前调用 `tower.agent.takeover({ ... })` |
| `reload-unavailable` | 当前 profile 中没有可用的 DSH HMR 服务。 | 在没有 HMR 的 profile 上调用 `tower_reload` / `/tower reload` |
| `reload-failed` | HMR reload 失败。 | `reconcileProfile` 抛错；检查 DSH 日志并重启 |
| `tests-failed` | 声明的测试发现失败，或不满足准入要求。 | 命令非零退出、输出格式错误、minCount/required 不足 |
| `tests-timeout` | 测试发现超出时间或输出预算。 | `tests.timeoutMs`，或 stdout 超过 `tests.maxBytes` |
| `lease-busy` | 另一个持有者拥有请求的咨询式租约。 | `heavy-ci` 被持有时在 `tower_script` 内调用 `tower.lease.acquire` |
| `lease-token` | 租约释放 token 与持有者不匹配。 | 用另一个会话的 token 释放 |
| `batch-invalid` | batch 请求或其 close 证据无效。 | 未知成员、重复 id、不安全的回执路径、缺少回执哈希 |
| `legacy-invalid` | 旧版快照或映射无效。 | 未知 schema、源路径位于 Tower state 目录内、映射重写 |
| `state-io-failed` | 宿主文件系统拒绝读写 Tower 文档（state、activity、锁记录、合并记录或模式存储）；磁盘上原有文档保持不变。 | 写 `state.json`、activity 日志、锁记录、合并记录或模式存储时遇到 ENOSPC/EMFILE/ENFILE/EIO |
| `cancelled` | 调用在完成前被 Host 取消；它在所述 phase 停下，`details` 报告 phase、工具以及已经写入的内容。被取消的合并只在合并子进程被杀时报告 `details.mergeLanded`。 | Host 在阻塞阶段（catalog 读取、spawn 队列、state/git 锁、discovery、verify、wait）中止调用信号，或在 git 子进程（merge 或其 pre-merge hook）运行时中止 |
| `job-active` | 另一个持久后台任务已占用该仓库或该 mission 的单飞槽位，本次调用被拒绝而不是排队。 | 同一仓库已有不同的 merge 任务运行时调用 `tower.mission.merge({ missionId, async: true })`；有 merge 任务活动时同步调用 `tower.mission.merge`；同一 mission 有冲突的 verify/test/complete 任务 |
| `plan-revision-conflict` | 计划修订在本次 hot edit 提交前已变化，compare-and-set 的 expectedRevision 不匹配，未写入任何内容。 | 并发编辑或先前的写入推高了 `plan.revision`，`mission.hotEdit` 或人类 revise 仍携带旧 expectedRevision |
| `plan-edit-refused` | 一次原子计划 hot edit 事务被拒绝，计划修订与任何 mission 均未改变；消息与 details 指出冲突邻居、依赖者、循环或可编辑性规则。 | 对进行中、已完成或终态 mission 非法 add/remove/rewire/retitle/retask/pause/resume/defer；产生循环或 scope 重叠；未知依赖；删除仍有依赖者的节点；超出计划边界 |
| `plan-review-blocked` | 当前计划修订没有有效的计划自动审查通过结果，在该修订下 spawn 或 merge 被拒绝（失败关闭）。 | 启用 `plan.autoReview` 且该修订处于 pending、running、needs-human、exhausted、rejected 或相对旧通过结果已 stale |
| `scheduler-paused` | 仓库调度工作流已暂停，自动推进在显式恢复前保持挂起。 | `mission.pauseScheduler` 之后需要 `mission.resumeScheduler`（或工作流因人工决定暂停） |
| `forge-unavailable` | 请求了 PR landing，但 forge provider、remote、凭据、review gate 或已记录的 PR 身份缺失或不一致。 | 在 `forge.provider` 为 `none`、remote 不是 GitHub 仓库、无凭据/gh auth、`review.mode` 为 off，或在 mission 已进行后修改 landing 时，规划或修改 `landing: "pr"`。 |
| `tool-internal` | 意外失败。 | bug；阅读消息与 activity 日志 |

## 为什么抛出？

返回 `{ok:false}` 的形状保留给控制塔能决定的预期策略结果（`tower.mission.merge` / `tower.mission.rebase` 的门禁
blocker 以及在 `tower_script` 内调用 `tower.mission.preflight` 的视图）。任何阻止工具给出决策的问题都会抛出，以免模型把它误当成正常的
否定结果。

## 死因不是错误码

子代理结束是一条持久事实，不是工具失败，因此不会给上表新增错误码。死因保存在尝试账本
（`state.attempts`）与 roster 行的 `failureReason` 上，封闭词表为：`report`、`crash`、`quota`、
`timeout`、`cancelled`、`interrupted`、`provider`、`unknown`（`domain/vocabulary.js` 中的
`DEATH_CAUSES`）。

只有 `tower.agent.interrupt`（在 `tower_script` 内）写入 `interrupted`；激活返回前的拒绝写入 `cancelled`，激活之后的拒绝则保持子代理已启动、
尝试以 `unknown` 保持打开；被回收的停滞预留写入 `timeout`；provider 或配额失败写入 `provider`/`quota`；
目录确认的消失——行已 retired、missing、stale 或根本不存在——写入 `crash`，因为行是在没有报告的情况下消失的；
子进程自行退出且没有报告写入 `crash`；有报告的子代理写入 `report`。`unknown` 是唯一的非终态成员：它记录此刻还无法观测到死因，让尝试
保持 `started`，必须由下一次权威观测解析。每次尝试结束只写一次；异常结束——除 `report` 外的任何死因，
或让 roster 行停在非 `inactive` 状态（或根本没有行）的 `report`——还会恰好写入一条 `agent-died`
控制塔消息；在健康终态（`inactive`）行上普普通通以 `report` 结束则一条消息也不写（#333）。
再次上报同一个 `attemptId` 是去重后的空操作，绝不会产生第二条消息或活动行。见
[tools.md](tools.md#尝试账本每一次死亡都有死因)。
