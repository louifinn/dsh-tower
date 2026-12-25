# 工具参考

[English](../../reference/tools.md) | **简体中文**

3.0.0 契约（ADR 0026，#358）最多 3 个工具：`tower_script`、仅塔可用的直接工具
`tower_mode`，以及仅在可选 `tower-hmr` 组件行开启时注册的直接工具 `tower_reload`。旧的
`tower_*` 模型工具已全部移除，没有兼容别名，也没有 `tower_wait`、轮询或订阅接口。完整方法、
ACL、所有权与输入由 [tower-script.generated.md](../../reference/tower-script.generated.md) 生成列出，英文详版见
[tools.md](../../reference/tools.md)。

## 宿主下限与隔离

DSH **`0.3.0-rc.2` 或更新**且组合提供 `ctx.ptcRuntime` 是硬性下限（已安装验证版本为
`0.3.0-rc.4`）。启动插件和 `tower.repo.doctor()` 都会检查该服务；缺失或不支持时启动以
`host-unsupported` 失败，doctor 报 `ptc-runtime` 失败并给出升级 remedy，绝不回退到旧工具。

Tower 在 `adapters/ptc-vm.js` 中拥有独立的 VM PTC 运行时：每次脚本新建 `node:vm` 上下文，
禁用字符串/Wasm 代码生成与模块加载器，只注入按角色 ACL 生成的 `tower.*` 绑定以及 ECMAScript、
标准定时器、`console`、`inspect`、`Image`。不存在 Node API、`process`、`require`、`fetch` 或文件系统
接口。按 ADR 0026，这不是安全边界；文件/网络策略仍由宿主负责。

## `tower_script({ code, timeoutMs? })`

输入严格：仅 `code`（带顶层 `await` 的异步 JavaScript 函数体，可用 `return` 或
`inspect(...values)`）与可选整数 `timeoutMs`。预算：每个脚本最多 **64** 次 `tower.*` 调用；默认
**60,000 ms**、最大 **120,000 ms**；输出最多 **12,000 字符 / 500 行**；`code` 最多
**12,000 字符 / 500 行**；超限即中断。不存在 sleep、poll、wait、subscribe 原语。

全局 `tower` 对象提供 `repo`、`mission`、`agent`、`inbox`、`review`、`finding`、`verify`、`test`、
`job`、`lock`、`rule` 以及可选的 `batch`、`lease`、`import` 命名空间。所有方法为异步，只接受一个
严格 camelCase 的普通对象参数（未知键、snake_case、旧的 `op`/`ids` 多路复用器一律拒绝）。
读取返回结构化对象；动作返回 `{ ok, output, fields, detached? }`；业务/操作拒绝以 `ok:false`
返回而不抛出；参数、schema、ACL、未知方法与读取失败整段脚本抛出稳定 `[tower:<code>]`。

只有 `verify.run`、`test.run`、`mission.complete`、`mission.merge` 默认异步，复用既有持久 job 层：
接受句柄为 `{ ok: true, detached: true, fields: { jobId } }`，`async:false` 返回同步结果，详情通过
`job.list`/`job.get` 读取；接受前错误与异步路径上的业务拒绝不创建 job，接受后的失败落在 job 与自动
event/notice 上。其他方法均为同步快路径。`mission.accept`、`rule.set`、需要 #275 授权的
`repo.init` 以及直接 `tower_mode` takeover 仍是显式同步人类门禁；缺失或拒绝审批返回
`approval-unavailable`/`approval-declined`，批准的真人回答以稳定 id 记录一次 `human.answer`。
`inbox.list` 是纯读取，`inbox.ack` 显式确认，未读消息仍阻塞完成。`agent.send` 使用仅塔可用的
`preempt`（取代旧 `interrupt`）：抢占对方正在进行的回合使消息生效，绝不停止 agent，也不写入 roster
`interrupted`；`wake` 保留，`agent.interrupt` 仍是生命周期停止。

**模型路由与 `rule.set`（ADR 0027）。** profile 拥有 `spawn.models`（命名路由别名）、`spawn.defaults.{worker,reviewer,survey}`（别名或保留的 `inherit`）、`spawn.followMain`，以及操作规则 `spawn.rule { enabled, text, requireApproval }` 与 `spawn.agentCanEditRule`（默认 false）；仓库只能选择 `spawn.defaults`，不能定义模型、规则或权限。`agent.spawn` 与 `agent.takeover` 接受可选严格 `spawnModel`（池别名或 `inherit`）；其他方法不接受，`mission.plan` 永不绑定模型。fallback 只是直接有序别名列表，去重、含主别名最多四个候选且绝不递归；只有 spawn 时模型解析/路由/预启动失败会推进，参数/ACL/域/取消或启动后失败绝不推进，已启动 child 永不被切换。每次 spawn 都在 roster（`modelAssignment`）、mission（`latestAssignment`）与 activity 记录请求别名、来源（`default|override|fallback`）、经 Host 父选项合并后的实际生效 child 路由/effort/maxTokens、尝试/错误与结果；失败的 `inherit` 选择也记录为合法的 `inherited:true` 失败分配，旧行读取为 unknown。原地续跑保留先前分配，若显式不同的 `spawnModel` 未应用则在回执中追加 `modelWarning`。实时 Host `subagentModelSelection.allowedRoutes()` 集合在加载/保存、doctor 与 spawn 强制；已存在服务的启用选择无效或不可读时，在配置加载、仓库打开、spawn 以 `model-selection-invalid` fail closed，并由 doctor 报告 fail（只有真正缺失的服务或有效 disabled 设置不受限）。`ctx.llm` 目录仅作提示，spawn 才是权威；绝不使用 Host `defaultModel`。Host 错误分类为正向判定：能力、校验、准入、续接与参数失败端到端保留自身 code，绝不推进 fallback，也绝不被改写为模型路由失败。当前别名、描述、reasoning effort 与启用的规则原文以关闭插值的方式注入稳定 `tower_script` schema 之外的有界易变运行时上下文。`rule.set` 仅塔可用、只能改 `text`，要求 `agentCanEditRule:true`，默认通过 `userQuestions` 需人类批准（审批通道缺失/被策略阻止/不可用返回 `approval-unavailable`，拒绝返回 `approval-declined`，绝不写配置或审计），通过 Host settings 持久化并记录结构化审计活动。稳定路由错误码：`model-alias-unknown`、`model-route-not-allowed`、`model-route-unavailable`、`model-fallback-exhausted`、`model-selection-invalid`。Doctor 的只读 `model-routing` 行把无效池/默认/fallback/规则配置、已移除的 2.x `spawn.workerModel`/`reviewerModel`/`surveyModel` 键、允许路由违规以及已存在但无效的 Host 模型选择设置报告为 fail，把提示性目录缺口报告为 warn。

### 只读清理基线（`tower.repo.cleanup({})`，#406）

在 `tower_script` 内，`await tower.repo.cleanup({})` 是清理基线的生产只读门面方法（#406，父规格 #403）。它对全部五种角色可用，ACL 访问类为 `read`、所有权为 `all roles`、不默认异步、无人类门禁；不需要任何写能力，也不在三个工具的生产表面上新增模型可见工具、CLI 或 UI 卡片/徽标。该方法通过单一门面 ACL/dispatcher 映射到内部 `tower_inspect` 的 `cleanup` 投影视图（第七个已注册读关注点），因此沿用其 `readOnly` 元数据与生成绑定。输入严格为空对象 `{}`（或无参数）：`enabled`、`view` 或任何其他键都会在处理器之前以 `invalid-argument` 拒绝，基线不可按次覆盖。调用绝不写 state 或 activity、不增加 revision、不改 Git 或文件、不设定定时器、不调用清理器；输出仍是下述开放的 `{ view }` 对象。

该方法返回 `{ view: "cleanup", settings, inventory, advisory }`：

- `settings` —— 经代码默认值 < profile < 仓库配置分层后实际生效的五个 `worktrees.autoCleanup` 布尔值：`enabled`（代码默认 `true`）、`includeAbandoned`（`false`）、`includeSandboxes`（`true`）、`includeReviewCheckouts`（`true`）、`includeLeftovers`（`true`）。profile 或仓库配置设置的生效 `false` 会如实报告为 `false`，绝不用代码默认值覆盖。
- `inventory` —— 仅由 state 得出、独立于所有开关的剩余库存：`worktrees`（有真值 `worktree` 且无 `worktreeRemovedAt` 的 mission）、`sandboxes`（有非空 `sandbox` 记录且无 `sandboxRemovedAt` 的 mission）与 `reviewCheckouts`（带非空 `reviewCheckout` 的 roster 行，通过 `missionId` 归属）。每组形状为 `{ count, byStatus }`：每个 mission 状态初始为 0；没有匹配当前 mission 的 roster review checkout 归入显式的 `unlinked` 分组；`count` 始终等于 `byStatus` 各项之和。空 state 如实返回 0。
- `advisory` —— E 类 advisory 证据 `{ category: "E", available, reason, root, count, items }`，列出在生效工作树根目录内真正被 Git 注册、但当前 state 既未记录也未预留的工作树。`root` 是生效的工作树根目录。证据可用时 `reason` 为 `null`、`count` 为 `items.length`；每项为 `{ name, path, branch, head, reason: "unrecorded-worktree" }`（`name` 为 Git 报告的分支名，detached checkout 则为目录基名；Git 未报告时 `branch` 与 `head` 为 `null`）。这些行只是事实性 advisory 身份，不含 action、可执行/可删除标记或候选决定。主 checkout、根目录外的 checkout、被 state 引用的 checkout（仍记录的主工作树/sandbox 与 roster 的 `reviewCheckout` 路径）以及为进行中 provision 预留的路径都不是 E；未被 Git 注册的目录不是 E，未记录的已注册工作树绝不被当作 F 类遗留目录。

`enabled` 或任一类别键为 `false` 时，库存与 E 类 advisory 仍然出现；本片不输出 `auto-cleanup-disabled` 候选决定、可删计划、决定聚合、activity 尾部或 `cleanup` 活动类型（属于后续 #407+）。若无法观察 Git 或工作树目录清单——适配器或 Git 二进制缺失、`git worktree list` 失败、超时、取消或清单格式错误——调用仍成功只读返回 `advisory: { category: "E", available: false, reason, root, count: null, items: [] }`。稳定的不可用原因有 `git-unavailable`（缺少适配器/清单读取器或 Git 缺失）、`git-timeout`、`cancelled` 与 `worktree-list-failed`（其他读取或解析失败）。错误原文和错误中的绝对路径不会复制进输出；由 state 得出的 `settings` 与 `inventory` 保持精确可见，不可用的 advisory 绝不会声称已确认的空 E 列表。

## 角色 ACL 概要

五种角色（tower、worker、reviewer、survey、survey-sandbox）都只看到同一个 `tower_script` 工具，
各自获得仅包含允许方法的 `tower.*` 绑定；`Object.keys`/`in` 不暴露禁用方法，调用禁用方法在任何
处理器之前以 `not-authorized` 失败，未知名称以 `unknown-method` 失败。所有角色可用的操作读取、
仅塔可用的状态读取、worker/reviewer/survey 的各自方法以及 `verify.record`（tower、所属 worker、
指派的 reviewer，并校验 mission 所有权/指派）以生成参考为准。`agent.send preempt:true` 仅塔可用。
`tower` 可调用所有可用方法，但仍受逐调用所有权/状态检查约束。`mission.update` 内的 **landing 编辑仅塔可用**：worker（或其他非塔角色）尝试修改 landing 时在任何前置探测或写入之前即以 `not-authorized` 拒绝；survey/survey-sandbox 同样不能编辑 landing。关闭 `tower-batch`、`tower-leases`、
`tower-import`、`tower-tests` 会从所有角色绑定移除对应方法；关闭 `tower-hmr` 移除直接
`tower_reload`。

**Forge / PR landing（#266，ADR 0020）。** `landing.status({ missionId })` 是纯持久状态读取（PR 身份、head、checks、stale 记录、landing origin、merged commit、待决 intent），所有角色可读。`landing.open({ missionId, title?, body? })`、`landing.sync({ missionId })`、`landing.land({ missionId })` 是仅塔可用的同步动作，不接受 `async`，不属默认异步；它们是唯一模型可见的 forge 面，没有专用 forge/landing 工具。`landing.open` 对 PR 身份幂等（绝不重建 PR 或重发 `pr-opened`），并会安全刷新已打开的 PR：仅当本地 tip 是远端 head 的后代时非强制 fast-forward push，随后把 provider 观察对账入状态；已合并/已关闭的 PR 绝不 push；远端领先/分叉或非 fast-forward 被拒时返回可重试的 `stale-head`，同时命名两个 SHA，状态与远端保持不变；open PR 的远端 head ref 缺失时返回可重试 `stale-head`，`details.remoteSha: null`、保留本地 tip，不运行祖先探测、不 push、不做 push 后刷新，状态/活动/远端均不变。`mission.plan` 的 mission 项、`tower_plan`/`tower_mission` 公开 TypeBox schema（单条与批量 `missions[]`）接受可选 `landing:"branch"|"pr"`；`mission.update`/`mission.updateMany` 仅在 mission 为 `planned`、`paused`、`blocked` 且尚无 PR/intent 时接受，并在单条、批量与 `tower_script` 路径都执行同样的前置 provider/凭据/review 拒绝。landing 编辑仅塔可用：worker/survey/reviewer 在任何前置探测或写入之前得到 `not-authorized`。纯 forge 的 PR 规划拒绝抛出文档化的 `forge-unavailable`（保留聚合 `details.problems`、每条问题的 forge class/code 与 `nextAction`，以及 `details.class`）；若计划同时含非 forge 问题则保持聚合 `invalid-argument`，但 forge 问题行及其 class 仍保留。规划省略 `landing` 时应用仓库 `landing.default`。PR 模式 `mission.merge` 运行在既有持久 merge job 中（默认异步），共享 Tower review/acceptance 门禁、配置的 `landing.mergeMethod` 与 head-SHA 守卫；外部/人工合并对账为 `merged` 并记录 `landingOrigin:"pr-external"`，绝不双重合并。blocker、事件、状态字段与边界见 [forge.md](forge.md)。

## 旧工具到新方法的映射

- `tower_init` → `repo.init` / `repo.adopt`
- `tower_plan` → `mission.plan`
- `tower_mission` → `mission.update` / `mission.updateMany` / `mission.accept` / `mission.requestWiden` / `mission.resolveWiden` / `mission.foldNotes`；外部检查记录改用 `verify.record`
- `tower_inspect` → `repo.status` / `repo.gate` / `repo.doctor` / `repo.cleanup`、`mission.list/get/diff/preflight/findings`、`agent.roster/get/transcript`
- `tower_spawn` → `agent.spawn` / `agent.takeover`
- `tower_send` → `agent.send`（`interrupt` 改名 `preempt`，仅塔可用）
- `tower_inbox` → `inbox.list` / `inbox.ack`
- `tower_complete` → `mission.complete`
- `tower_interrupt` → `agent.interrupt`
- `tower_finding` → `finding.report/list/update`
- `tower_review` → `review.submit`
- `tower_verify` → `verify.run` / `verify.record`
- `tower_merge` → `mission.merge`；`tower_rebase` → `mission.rebase`；`tower_teardown` → `repo.teardown`
- `tower_recover` → `lock.status` / `lock.clearStale` / `lock.clearWorkspace`
- `tower_test` → `test.run`；`tower_batch` → `batch.*`；`tower_resource` → `lease.*`；`tower_import` → `import.*`
- `tower_wait` → 已移除，自动事件、通知与持久 job 取代等待
- `tower_mode`、`tower_reload` 保留为直接工具；后者仍仅随可选 `tower-hmr` 行注册

所有参数改为严格 camelCase；`task_done`、`dry_run`、`include_read`、`auto_git_init`、
`suggested_fix` 等旧写法被拒绝。`inherit` 是保留的模型路由选择：只作为 `spawn.defaults.{worker,reviewer,survey}` 的值或 `agent.spawn`/`agent.takeover` 的可选 `spawnModel` 被接受，绝不是真实池别名、方法、工具或参数别名。

## 共享调度、plan-review 与 forge 边界（M326/M327 已实现）

`tower_script` 是 DAG 计划/调度与 plan-review 方法（M326）以及 Tower 自有 forge PR landing（M327）
唯一的模型入口。三个扩展槽位均已在上述 ACL 矩阵中实现：`mission.planDag`/`hotEdit`/`schedulerStatus`/
`pauseScheduler`/`resumeScheduler`/`requestPlanReview`/`revisePlan` 与 `landing.status`/`open`/`sync`/`land`。
没有专用调度、plan-review 或 forge 工具；已退役/等待名称仍缺席，因此 `tower.mission.land` 与
`tower.mission.forgeStatus` 依旧返回 `unknown-method`，`landing.status` 是纯 PR 读取，三个 landing 动作仅塔
可用且同步（不属默认异步）。

内部 domain/job/event 服务接口与扩展槽位声明从 `domain/facade/boundary.js` 导出。调度引擎
（M326 / #263）与 forge 合并路径（M327 / #266）直接调用内部服务，绝不通过 `tower_script` 回环，并共享
state revision/CAS、门禁、ACL 与自动事件。forge 细节见 [forge.md](forge.md)。
