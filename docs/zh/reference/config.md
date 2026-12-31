# 配置参考

[English](../../reference/config.md) | **简体中文**

每个键都是可选的；默认值即随包行为。未知顶层键会被拒绝。
`section` 与 `allowAgentControl` 是 `mode.promptSection` 与 `mode.allowAgentControl` 的兼容别名。
兼容别名只用于补缺：同时设置两种写法时，规范的 `mode.*` 键优先。

两个组件形态的开关已离开配置（#133/#135）：`docs.board` 现在是 `tower-board` 组件行，
`archive.enabled` 现在是 `tower-archive` 组件行。仍设置其中任一个的配置会以 `config-unknown-key`
失败，并附上指明替代行的升级提示；调优键（`docs.boardLocation`、`archive.afterDays`、
`archive.maxMissions`）仍保留在这里。

## 层级与优先级

从低到高：

1. 代码默认值（生成的[配置参考](../../reference/config.generated.md)），
2. profile 配置（挂载 `dsh-tower` 的 Cordis patch 传给 `apply()` 的配置），
3. 仓库配置 `<git-common-dir>/dsh-tower/config.json`（通常是 `.git/dsh-tower/config.json`），
4. 单次工具参数，例如 `worktreeRoot` 与 `timeoutMs`。

每次 Tower 工具打开仓库时都会读取仓库配置层，因此仓库可以在不修改 profile 的情况下调整 review、
merge、worktree 与 spawn 策略。它使用与 profile 配置相同的 JSON 形状（相同的分组与兼容别名），
并按分组合并：仓库设置的键优先，仓库未设置的 profile 键保留。在 `tower_script` 内调用 `tower.repo.status({})` 会报告
`config.path` 与 `config.repoConfigPresent`。

```json
{
  "review": { "mode": "required", "maxRoundsPerReviewer": 3 },
  "merge": { "timeoutMs": 1800000 },
  "worktrees": { "root": "D:/tower-worktrees" },
  "spawn": { "reviewerPreset": "tower-reviewer", "maxDepth": 2 }
}
```

`review.mode` 就是审查策略：`off`、`optional` 或 `required`。2.6 时期的布尔别名
`review.requireReview` 已在 2.8.0 中彻底移除：仍在 profile 或仓库配置中设置它的配置会以
`config-unknown-key` 被拒绝，错误会点名 `review.mode` 并给出映射（`true` → `required`，`false` →
`optional`）作为升级办法。现在不再有第二个需要保持一致的 review 键。仓库层会独立解析：它可以放宽审查，
但若 profile 已是 `review.mode:off`，`tower.review.submit` 根本没有注册，仓库层不能自行提高 mode。

插件页控件显示的正是运行时解析出的策略：以 `review.mode` 为准，未设置 mode 时显示「可选」（默认值）。
保存任何选择都只会在同一份 profile patch 中写入 `review.mode`，已不存在需要归一化的废弃别名。

同样的三个选项也出现在插件页的 `dsh-tower` 配置区：**关闭**、**可选**（默认）和 **必需**，每个选项都有一行效果说明。
该控件通过宿主设置表单写入 profile 配置，因此无需手动编辑文件，页面就会接受并显示所选值。

但已挂载的工具面无法实时重建：启动时审查为关闭的 profile 没有注册 `tower.review.submit`。通过页面切换到「可选」
或「必需」会立即改变合并门禁，但审查工具本身需要重启（或重新加载配置）后才会出现；出现这种情况后控件会给出提示。

`mode.*` 分组是会话级的，不是仓库级的：为兼容 schema，它可以在仓库文件中出现，但只有 profile
配置能控制 Tower 模式提示与模型切换开关。文件格式错误、值不是对象、未知顶层键，或违反声明 schema
的值（例如 `merge.timeoutMs` 小于 1000）会以稳定的 `config-invalid` / `config-unknown-key`
工具错误码失败。

## Web UI 开关（`ui.enabled`，#276）

3.0.0 把 Tower Web UI 合并进 `dsh-tower` 主包的单一根 Client 入口（`client.js` 及其内部
`client.*.js` 分块）；独立的 `tower-ui` 组件行与私有 `dsh-tower-ui` 包身份/版本均已退役。
`ui.enabled` 是严格布尔值（默认 `true`），也是全部已渲染 Tower UI 表面的唯一 profile 级开关：
工具卡片、输入框 dock、模式感知的 denied 行、模式 chip、overlay 状态条、只读原生会话面板
Tower 区段，以及根 `dsh-tower` locale 命名空间下的 UI 词典。设为 `false` 时不注册任何这些表面
或 UI 词典条目，但插件页审查策略表单、配置校验及所有 Host 工具、任务线、门禁和状态路径继续
工作。`null`、字符串、数字等非布尔值会以 `config-invalid` 被拒绝，绝不强制转换或回退到默认值。
该键仅限 profile：包含 `ui` 的仓库配置会以 `config-invalid` 被拒绝（一个浏览器页面服务所有仓库）；
profile 值会同步到 Client，因此在线修改无需重新挂载 Host 插件即可停用或重新启用这些表面。
若旧 profile 仍列出独立 UI bundle，doctor 的 `legacy-ui-bundle` 检查会给出一个次版本兼容窗口
（3.0.x；3.1.0 之前移除）的警告；当旧模块仍注册时根入口会跳过自身重复的 UI 注册，表面绝不会
重复注册。

## 模型池、默认选择与操作规则（ADR 0027，#359）

模型路由属于 profile 拥有的调优配置。profile 定义命名模型池以及选择它的默认值：

```yaml
spawn:
  models:
    cheap:
      provider: deepseek-account
      model: deepseek-flash
      description: 日常实现与调查。
      reasoningEffort: low
      fallback: [strong]
    strong:
      provider: deepseek-account
      model: deepseek-pro
      description: 困难实现与审查。
      maxTokens: 8192
  defaults:
    worker: cheap        # 池别名或 inherit；省略则继承父会话
    reviewer: inherit    # 省略则继承塔/当前模型
    survey: cheap
  followMain: false      # true 时在运行时上下文中列出保留的 inherit 选项
  rule:
    enabled: false
    text: ''
    requireApproval: true
  agentCanEditRule: false
```

- 每个 `spawn.models.<别名>` 必须提供非空 `provider` 与 `model`；`description`、`reasoningEffort`、`maxTokens`（正整数）与 `fallback` 可选，其他路由键一律拒绝。`inherit` 为保留值，不能作为真实别名。
- `spawn.defaults.{worker,reviewer,survey}` 各自是已定义的池别名或 `inherit`。仓库配置只能选择这三个值；`spawn.models`、`spawn.followMain`、`spawn.rule` 与 `spawn.agentCanEditRule` 归 profile 所有，仓库文件设置它们会以 `config-invalid` 被拒绝。仓库选择必须引用 profile 定义的别名，并仍受实时 Host 允许路由集合约束。
- `fallback` 只是池别名的直接有序列表：与主别名一起去重，含主别名最多四个候选，绝不展开后续候选自己的 fallback 列表，`inherit` 也不能作为 fallback 候选。每个候选都必须存在于池中并满足 Host 允许路由。
- 逐次 spawn 选择仅是 `tower.agent.spawn` 与 `tower.agent.takeover` 上的可选严格 `spawnModel`：池别名或 `inherit`；省略则使用角色默认值。`mission.plan` 与其他任何方法都不接受、也不绑定模型。提供 `spawnModel` 时请求来源为 `override`，否则来自默认选择（`default`）；若较后的直接 fallback 候选启动，记录的来源为 `fallback`。
- 已移除的 2.x 键 `spawn.workerModel`、`spawn.reviewerModel`、`spawn.surveyModel` 绝不读取或静默映射。profile 或仓库配置中出现任一个都会在加载/保存/spawn 时以 `config-unknown-key` 失败，并给出点名 `spawn.models` 与 `spawn.defaults.<worker|reviewer|survey>` 的带日期迁移提示；请在 `spawn.models` 定义命名路由并在 `spawn.defaults` 选择。仓库仍不能定义模型池。

**Host 校验与 fallback。** 当 Host `subagentModelSelection.enabled` 为 true 且允许列表非空时，`allowedRoutes()` 必须包含每个池别名的 provider/model；违规会在配置加载/保存时以 `model-route-not-allowed` 失败，doctor 的 `model-routing` 行报告，spawn 时拒绝（仓库默认值新选中被禁路由时错误点名仓库路径）。`ctx.llm` 目录成员关系是尽力而为的提示：模型未列出或目录不可用时 doctor 仅 warn，Host 适配器仍可能接受，实际 spawn 才是权威。Tower 绝不读取或使用 Host `defaultModel`/`defaultRoute()`。未知别名报 `model-alias-unknown`；单个主路由失败或被拒报 `model-route-unavailable` 或 `model-route-not-allowed`；两个或以上直接尝试失败报 `model-fallback-exhausted`。fallback 只在 child 启动前的模型解析/路由/预启动错误（例如激活时 provider 不可用或配额）时推进；参数、ACL、域校验、取消与启动后失败绝不推进，已启动 child 永不被切换。分类针对已安装 Host 错误码正向判定：路由/模型/provider/配额/可用性 code 可推进，而 `UNSUPPORTED_CAPABILITY`、`CONTINUATION_UNAVAILABLE`、`UNAUTHORIZED`、`INVALID_REQUEST`、`MODEL_SELECTION_DISABLED` 或 `INVALID_MODEL_SELECTION_SETTINGS` 等已类型化的非路由失败绝不重试其他别名，端到端保留自身 code（原始 Host 错误保留为 cause），绝不被改写为 `model-route-unavailable`、`model-fallback-exhausted` 或 `tool-internal`。已存在 Host 选择服务但实时 `allowedRoutes()` 抛错（rc.4 对启用的空/格式错误/重复 `allowedModels` 抛 `INVALID_MODEL_SELECTION_SETTINGS`）或返回格式错误/空/重复列表时，在配置加载、仓库打开、真实 spawn（任何候选激活之前）以稳定错误码 `model-selection-invalid` fail closed，doctor 报告 `fail`；只有有效的 disabled 设置或真正缺失的服务才不受限。

**来源记录。** 每次 spawn 都记录请求别名、来源、实际 provider/model/reasoningEffort/maxTokens、每次尝试及失败 code（错误文本有界并脱敏）与结果 `started|failed`。同一对象作为可选 roster `modelAssignment` 与 mission `latestAssignment` 持久化，并在有界 activity 中摘要。检查视图（`agent.roster`/`agent.get`/`mission.get`）把新行投影为 `{known:true,status:"recorded",...}`，没有这些可选字段的旧行投影为 `{known:false,status:"unknown"}`；字段可选且存在时严格校验，因此 state 仍为 schema v5。已启动的分配记录 Host 父选项合并后的实际生效 child 选项，而不只是别名显式命名的字段：父 `agent.options.maxTokens` 在路由改变时仍会继承，除非别名设置了自己的 `maxTokens`；父 `reasoningEffort` 仅在解析后的 provider/model 等于父路由（取自 `model.current()`）且别名未命名 effort 时保留；别名显式的 `reasoningEffort`/`maxTokens` 会覆盖两者。`inherit` spawn 记录 `inherited:true`，若实时 Agent 暴露父路由/reasoningEffort/maxTokens 则如实记录（否则 provider/model 为 null 且记录已知 maxTokens），并且不发送显式 `agentOptions`。失败的 `inherit` 候选仍持久化合法的 `inherited:true` 失败分配，route 为 null 并带尝试/失败 code。原地 `context:"worker:<name>"` 续跑不发送新路由并保留先前真实分配；若调用方显式传入不同的 `spawnModel`，回执保留先前分配并追加 `modelWarning`，说明已启动的 child 未被切换且需使用新的 spawn。

**运行时上下文与 `rule.set`。** 每次请求时 Host 会在稳定的 `tower_script` 方法 schema 之外收到有界的 `tower:model-routing` 运行时上下文贡献：当前池别名、描述与 reasoning effort（池段落最多 3,500 字符；仅当 `spawn.followMain:true` 时标题才提及且池中列出保留的 `inherit` 条目，为 false 时渲染出的上下文完全不出现 `inherit` 字样），加上启用的 `spawn.rule.text` 原文（最多 12,000 字符）；总计最多 16,384 字符，`interpolate:false`。提供者在每次请求重新读取生效配置，因此易变的 `spawn.rule.text` 编辑在下一次请求即生效，无需重挂载或更改方法 schema。`rule.set` 同步、仅塔可用，并要求 `spawn.agentCanEditRule:true`；严格输入只有 `text`（绝不接受 `enabled`、权限或其他配置）。`spawn.rule.requireApproval` 为 true（默认）时，塔通过 Host `userQuestions` 收集批准；缺少通道、策略阻止批准或 answerer 不可用返回 `approval-unavailable`，拒绝或附带自定义文本的回答返回 `approval-declined`，任何拒绝都零配置/审计写入。批准后只通过 Host settings API（`ctx.settings.mutate('tower-host', [{op:'set', path:['spawn','rule','text'], value}], expectedRevision)`）持久化，Tower 追加一条结构化 `type:"rule"` 审计活动，含 actor、source、新旧 SHA-256 哈希与长度、时间与审批状态。Tower 绝不直接写入 profile YAML。

Doctor 新增只读 `model-routing` 行：配置的池/默认/fallback/规则形状无效、存在已移除 2.x 键，或池路由超出实时 Host 允许集合时为 fail；目录提示性缺口为 warn；通过时摘要池别名数、默认值、followMain、规则状态、`agentCanEditRule` 与允许路由策略。

## 调度器与计划自动审查（`scheduler`、`plan.autoReview`，#263/#267，ADR 0018/0021）

自主 mission-DAG 调度器**默认启用**（`scheduler.enabled: true`），并与 spawn 共享 `spawn.maxLiveWorkers`
作为唯一并发预算。`scheduler.autoMerge` 默认 **false**：门禁已通过的已完成 mission 会显式暴露为等待人工
合并；设为 true 也只让调度器调用同一个既有合并门禁，绝不绕过。`scheduler.fallbackIntervalMs`（默认
`30000`，1000–3600000 ms）是 Host 内部有界兜底 tick 定时器，不是模型可见的等待接口。`scheduler.autoMerge`
不会强制绕过 review、acceptance、blocker、测试或基线检查。

`plan.autoReview.enabled` 默认 **false**：关闭时不创建任何计划审查门禁、轮次或结论事件，计划与 spawn
行为完全不变。开启后 `plan.autoReview` 包含 `reviewerPreset`（默认 `tower-reviewer`）、`reviewerModel`
（默认 `""`，**启用时必须显式配置**）、`maxRounds`（默认 3，1–10）、`timeoutMs`（默认 120000）与
`onReviewerError: "needs-human"`。任何审查者错误、超时、畸形输出、非独立身份、无法验证的 preset 或含糊
路由都失败关闭为 needs-human；审查者只能返回 `pass` 或 `needs-human`，通过结果绑定到计划修订号**与申明
摘要**（同修订旧式漂移会丢弃结论）。`reviewerPreset` 只接受经已安装 Host registry 名册与组合清单验证的内置
只读 `tower-reviewer` 组合（Host 0.4.0-rc.1 不为任意 preset 发布工具/只读元数据）。`reviewerModel` 必须显式
命名 profile `spawn.models` 别名；空/`inherit` 不再回退到 `spawn.defaults.reviewer`，配置的 provider/model
与真实 child 解析路由都必须不同于存活控制塔/规划者路由。真实解析路由记录在审查/状态/事件上。兜底定时器在
attach 时武装，每次触发后重新武装。needs-human/exhausted 提交后，若属主会话存活且 `userQuestions` 可用，
Host 运行时会自行打开一个后台 `tower-plan-review` 问题（pass/revise/reject）；选择 revise 只记录意见，
仍须显式 `mission.revisePlan` 提交编辑。完整契约与发布环境冒烟边界见 [scheduler.md](scheduler.md)。

这些键是设置/调优，不是组件行：`scheduler.enabled`、`scheduler.autoMerge`、`scheduler.fallbackIntervalMs`
与 `plan.autoReview` 已在 `docs/reference/surface-budget.md` 与 `scripts/component-surface.json` 分类。
完整行为、可编辑矩阵、准入策略与人类循环见 [scheduler.md](scheduler.md)。

## 自动清理（`worktrees.autoCleanup`，#406–#412）

下一个支持该功能的 3.0 预发布候选 `3.0.0-rc.4` 默认**开启**自动清理（#408–#412，父规格 #403）。
本节是配置契约；关于触发时机、五类对象、证据、opt-in 后果、失败恢复与升级保留的任务导向说明见
[自动清理指南](../guide/automatic-cleanup.md)；报告的全部字段、稳定理由与逐类优先级见
[工具参考](tools.md)。

### 键与默认值

`worktrees.autoCleanup` 是现有 `worktrees` 分组下的嵌套 `optional-config` 对象，不是新的分组、
组件行或模型可见工具（见[组件表面](../../reference/component-surface.md)）。profile 配置与仓库配置都允许
设置它。五个叶子都是计入配置键的独立严格布尔值：

| 键 | 默认值 | 作用 |
|---|---|---|
| `worktrees.autoCleanup.enabled` | `true` | 全部自动清理的总开关。`false` 只停用自动工作：不自动加锁、不写 state/activity、不删除。显式手动 teardown、merge、状态提交与调度器保持原行为。 |
| `worktrees.autoCleanup.includeAbandoned` | `false` | 对 abandoned mission 的 A/B 主工作树与 D review checkout 的显式 opt-in。它要求生效 `enabled: true` 并通过下文既有 liveness 证明；D 还要求 `includeReviewCheckouts: true`。对 C survey sandbox 与 F 遗留壳从不是必需项，merged D 忽略它。 |
| `worktrees.autoCleanup.includeSandboxes` | `true` | 只控制 C：已结束（`completed` 或 `abandoned`）survey 的可丢弃 detached sandbox。C 从不读取 `includeAbandoned`。 |
| `worktrees.autoCleanup.includeReviewCheckouts` | `true` | 只控制 D：roster 记录的 review checkout。merged D 忽略 `includeAbandoned`；经 opt-in 的 abandoned D 同时要求本键与 `includeAbandoned: true`。 |
| `worktrees.autoCleanup.includeLeftovers` | `true` | 只控制 F：生效 worktree 根目录下完全为空，或只含 Tower 已登记且目标身份匹配的 `node_modules` 链接的直接真实子目录。它从不开启或关闭 A/B/C/D。 |

逐键的生成行、类型与默认值见[生成的配置参考](../../reference/config.generated.md)。由生效组合决定动作：

| 类别 | 对象 | 自动动作及其门槛 |
|---|---|---|
| **A** | 仍存在的已记录 merged 主工作树 | 在 `enabled: true` 时，仅删除经证明归属明确、干净、位于根目录内、Git 已注册且可读完整 HEAD 等于记录的合并 tip 的 checkout；随后只尝试安全 `git branch -d`，两次操作结束后再在 state 提交中写入 `worktreeRemovedAt`（分支被拒绝或删除失败记为 `branchDeleteError`）。可读但不同的 HEAD 为 `head-moved`；合并 tip/HEAD 证据缺失、过期、不一致或不可读为 `merge-evidence-missing`；dirty 永不强制。 |
| **B** | 记录仍在、目录已消失的 merged 主工作树 | 在 `enabled: true` 且 Git catalog 可读时，对经 `lstat` 证明缺失、记录合法、归属明确且位于根目录内的记录执行 `reconcile`；只尝试安全 `git branch -d`，再在 state 提交中写入 `worktreeRemovedAt`（分支被拒绝或删除失败记为 `branchDeleteError`），绝不重建目录。不要求逐记录注册、清洁度或 HEAD 证明。 |
| **C** | 已结束 survey 的 sandbox | 在 `enabled` 与 `includeSandboxes` 为 true 时：对 `completed` 或 `abandoned`、仍记录绝对 `sandbox` 且无 `sandboxRemovedAt`、经证明归属/根目录位置正确且既有 liveness 规则证明无 live owner 的 survey，回收活 Git 注册 sandbox（`remove`）或对经证明缺失目录补记（`reconcile`）。dirty/HEAD 无关；不要求 `merged` 或 `includeAbandoned`。成功写入 `sandboxRemovedAt`，清除 `sandbox` 与陈旧 `sandboxCleanupError`。 |
| **D** | roster 记录的 review checkout | 在 `enabled` 与 `includeReviewCheckouts` 为 true 时：对唯一 `merged` mission 中已知非活跃、未预留且规范归属/根目录成立、Git catalog 可读的 roster 条目（活注册与缺失目录 reconcile 都需要），`remove` 活 checkout（允许 dirty/detached）或对经证明缺失的目录 `reconcile`。成功只清除该条目的 `reviewCheckout`；`reviewCommit` 与其他字段保留，不删除分支。abandoned D 还要求 `includeAbandoned: true` 与 liveness 证明。 |
| **E** | 根目录内 Git 已注册、但 state 既未记录也未预留的 worktree | 只作 `unrecorded-worktree` advisory；绝不是可执行候选，也没有 opt-in 键。F 会把包括 E 孤儿在内的已注册 worktree 保留为 `registered-worktree`。 |
| **F** | 根目录直接子目录遗留壳 | 在 `enabled` 与 `includeLeftovers` 为 true 时：`remove` 规范根目录的直接真实子目录，前提是它完全为空，或它的每个直接条目都是属于该壳、解析后规范目标等于记录基线目录目标的 Tower 已登记 `node_modules` 符号链接/junction。不得匹配任何 state 声明、provision 预留或 Git 注册。成功会 unlink 已校验链接且不跟随目标，随后非递归 `rmdir`；不写 mission/roster state，只追加一条 `leftover` 的 `removed` 活动。 |
| **G / H / I** | 根目录普通文件/符号链接或其他非 worktree 内容；根外 worktree；没有合格已记录 worktree 的分支 | 绝不自动删除。F 只考虑生效根目录的直接真实子目录；根外 worktree 与独立分支没有清理路径。 |

没有每仓库的 worktree 数量硬上限、没有目标数量、没有按库存数量阻断 provision 或调度，也没有数值清理阈值。
库存计数只用于诊断。

### 分层、部分对象与严格校验

缺少 `worktrees`、缺少 `autoCleanup` 或空对象 `{}` 都解析为上述五个默认值。部分对象只让省略的键继承，
显式 `false` 会被保留。每个键独立解析，顺序为**代码默认 < profile 配置 < 仓库配置**。两层都可调节这些键；
仓库为主要明确设置的键胜过 profile。特别是 profile 的 `enabled: false` 不能阻止仓库显式设置 `enabled: true`。
权威结果是只读报告中的生效 `settings`。若要保留旧检出，请在启动并 attach 升级后的构建之前让生效总开关为
`false`：在仓库配置中为该仓库设置，在 profile 中为所有未自行覆盖的仓库设置，或两层都设置。

每一原始层都在解析前严格校验，默认值不会用来修补非法输入：

- `autoCleanup` 不是普通对象——`null`、数组、字符串、数字或布尔值——以 `config-invalid` 失败；
- 五个已知键中任一个给出非布尔值——包括显式 `null`、`"true"`、`0`、`1`、数组或对象——以
  `config-invalid` 失败；不做强制转换或静默回退；
- 任何未知嵌套键以 `config-unknown-key` 失败；拼写错误绝不静默忽略。

任何清理设置都**没有环境变量、CLI 或按次调用覆盖**。报告输入严格为空对象 `{}`（或无参数）：传入
`enabled`、`view` 或任何其他键都在处理器之前以 `invalid-argument` 拒绝。其他键既有的仅限 profile 限制
（例如 `ui.enabled`）保持不变。

### 运行时、时机与升级行为

每个 Host 插件实例持有一个清理运行时，随 HMR/effect 卸载释放。它独立于 mission 调度器与任何存活
mission owner，绝不启动调度器。工作按仓库划分，以解析后的 Git common dir 为键，并由仓库建立在主
checkout 根目录上的 Tower 执行；因此不同仓库有独立窗口与在飞状态，同一仓库严格串行。已 attach 的 Host
进程必须正在运行；没有常驻 daemon、兜底扫描或跨进程 worker。

生产 attach 是**被动**的：`openTower` 安装状态提交钩子但不武装定时器。纯读取（如 `repo.cleanup`、
`repo.status`、doctor、gate 与 roster 视图）、dryRun 预览以及被拒绝或未授权的调用
绝不武装或运行清理。每个仓库的初始自动轮由首次经该钩子的持久 Tower 状态提交武装，或由首次成功获得授权、
确实非读取且非 dryRun 的 `tower_script` facade 操作按每仓库/运行时至多一次武装。显式公开的 `runtime.attach(tower)` API
仅为显式嵌入方/测试保留 attach 即武装语义，对同一 Tower 幂等；生产 `openTower` 绝不调用它。后台 job 与
获批 takeover 的 Tower 同样只被动 attach；它们的持久提交经同一钩子到达。

轮次使用从该仓库第一条真实通知起算的固定 **250 ms** 去抖窗口。窗口内的后续通知合并进同一轮，绝不重置
或延长。每仓库同一时刻至多运行一轮；运行中到达的通知只置一个排队重跑标志（一个布尔值，不是不断增长的队列）。观察到该标志的一轮结束后，针对新鲜持久态执行一次有界重跑；该重跑期间到达的通知可再请求一次收敛轮，当某一轮结束时没有新请求，drain 即停止。生效设置在轮次开始时快照一次；去抖窗口或轮次在飞期间的配置修改从下一正常轮起生效。
会写 state 的清理成功（A/B/C/D）通过普通提交钩子写入普通状态，因此可能再排一次最终收敛轮；该轮看到已写入标记或已清除的记录后
不写任何东西。F 不写 state，也不触发重跑。无候选或只有保留候选时不写 state、不追加 cleanup 活动、不递增 revision，也绝不自我维持。
dispose 取消未来定时器、丢弃后续通知并协作式中止在飞工作；重启或 HMR 重载后新运行时被动 attach，在下一
正常触发时从持久 state 重新推导。

**升级说明。** 在默认值下，升级后的构建 attach 后首次真实触发即可立即回收升级前已存在的合格记录：位于记录
合并 tip 的干净已合并主工作树、经证明缺失的已合并记录、已结束 survey 的可丢弃 sandbox、已合并 mission 中
非活跃 roster 行记录的可丢弃 review checkout，以及根目录下完全为空或只含已登记链接的遗留壳。无需等待新
merge。没有迁移标记、宽限期、新 state 字段，也不要求既有标记。若要保留旧树、sandbox、review checkout 或
遗留壳，请在启动并 attach `3.0.0-rc.4` 之前把生效的 `worktrees.autoCleanup.enabled` 设为 `false`；按类别
还可设 `includeSandboxes: false`（仅 C）、`includeReviewCheckouts: false`（仅 D）、`includeLeftovers: false`
（仅 F）。对 A/B 主工作树，dirty 或 HEAD 已移动会保留该工作树，合并证据缺失或不一致会阻止移除；其余安全保留（如归属不明确、未注册、根外、未知与已禁用）在适用处保持原样并带真实稳定理由。默认 `includeAbandoned: false` 只排除 abandoned A/B/D；已结束 survey 的 sandbox 仍在 `includeSandboxes: true` 作用域内，dirty 或 detached 的 D review checkout 仍可丢弃。已被删除的干净检出无法由清理器恢复。

### 失败、恢复、state 与手动/归档分离

只有真实结果才会记录。真实删除追加 `outcome` 为 `removed` 的 `cleanup` 活动；对经证明缺失目录的补偿追加
`reconciled`；实际失败的物理尝试追加 `failed`，带稳定 `reason`（`removal-refused`、`removal-failed` 或
`removal-already-gone`）与有界原始 `error`。物理失败不写任何 state 成功标记、字段清除、revision 递增或旧
错误字段（C/D 不写 `sandboxCleanupError` 或新错误字段）；F 可能在 unlink/rmdir 失败前已部分 unlink 已校验
链接，仍不写 state，只记录一条如实的 `failed` `leftover` 行，理由 `removal-failed`。在任何破坏性尝试之前
发生的失败（锁/Git 操作权错误、dispose、观察不可用）只保留或记录日志，不产生 state/activity 结果。纯保留、
禁用轮次与 already-gone 的 F 竞态不追加 cleanup 事件；一个候选失败不阻止其他候选。

**没有主动重试队列、退避定时器、最大尝试策略或低频兜底扫描。** 既有的低层可丢弃移除 helper 在一次物理
尝试内部保留有界瞬态重试预算；那不是针对失败清理候选的重试策略。之后的正常触发——一次持久状态提交或
首次成功授权且非读取、非 dryRun 的操作——会从新鲜证据重新评估并可能重试。失败不写 state，不能自我触发。
若物理删除成功但状态提交失败，或进程在记账前停止，则没有标记或成功事件；下一次正常触发观察到目录缺失，
按 B／缺失的 C sandbox 或 D checkout 补记，或重新分类 F 壳，不会删除两次，也不需要 outbox 或 pending 日志。
对 A/B/C/D，成功时先提交 state，之后尽力追加活动行；两者之间崩溃可能缺少历史事件，但已提交 state 仍是权威。F 没有 state 提交，它在物理删除后尽力追加 `removed` 事件，因此在追加前崩溃可能缺少事件，但壳已被删除。

`state.json` 是剩余记录的权威来源；清理不新增 state 字段、计数器、`lastCleanup`、outbox 或迁移标记，state
schema 仍为 v5。`activity.jsonl` 是受既有 `activity.maxBytes`/`activity.retention` 轮转约束的有界尽力历史，
绝不是库存或全生命周期计数器。清理从不调用归档，归档策略不变；清理写入的既有标记（例如 `worktreeRemovedAt`
或已清空的 sandbox/review 字段）可能使记录满足归档既有资格，之后归档在自己的正常路径上按自身策略决定。
关闭自动清理不会禁用手动 `tower.repo.teardown({})`、手动 review 清理、merge、状态提交或调度器；自动清理
从不替换或代理这些操作。不创建任何备份、快照或恢复能力。

### 只读报告：`tower.repo.cleanup({})`

在 `tower_script` 内，五种角色都可调用 `await tower.repo.cleanup({})`（内部 `cleanup` 只读投影）。
它是只读的，输入严格为空，默认异步为否，无人类门禁。返回
`{ view: "cleanup", settings, inventory, advisory, plan, activity }`：

- `settings`——分层后的五个生效布尔值，包括 profile/仓库显式 `false`；
- `inventory`——只由 state 得出的剩余主工作树、sandbox 与 roster review checkout 计数，按 mission 状态
  分组（roster checkout 无所属 mission 时落入 `unlinked`）。任何开关取值下库存都可见；
- `advisory`——E 类：生效根目录内 Git 已注册、但 state 未记录未预留的 worktree；或 `available: false` 加
  稳定理由，不推测条目；
- `plan`——在当前生效设置下由新鲜事实生成的纯只读预览 `{ category: "cleanup", readOnly: true, decisions, aggregates }`：
  A/B `worktree`、C `sandbox`、D `review-checkout` 与 F `leftover` 行，每行含 `category`、`missionId`、`path`、
  `action`（`remove`、`reconcile` 或 `keep`）、稳定机器 `reason` 与独立 `advisories`，并带按类别/动作/理由与
  advisory 的计数。`eligible` 伴随当前允许的 `remove`/`reconcile`。安全保留理由（`dirty`、`head-moved`、
  `merge-evidence-missing`、`survey-not-finished`、`live-owner`、`liveness-unavailable`、
  `review-checkout-active`、`active-reservation`、`state-referenced`、`registered-worktree`、`leftover-*`、
  `not-registered`、`path-outside-root`、`ownership-unclear` 或显式不可用理由）始终如实显示。禁用理由只替代
  原本合格的动作：总开关关闭给出 `auto-cleanup-disabled`（优先于类别关闭与 abandoned opt-out），类别关闭对
  C/D/F 给出 `category-disabled`，默认 `includeAbandoned: false` 对原本合格的 abandoned A/B/D 给出
  `status-not-merged`，而 C 与 F 仍忽略此键。报告绝不执行 `remove`/`reconcile` 决定；
- `activity`——来自最新活动行（任何活动类型，固定 `tailLimit: 200`）的有界近期真实清理窗口，投影为真实
  `type: "cleanup"` 的 `events`：`outcome` 为 `removed`、`reconciled` 或 `failed`，含类别、适用时的
  mission/path、失败的 `reason`/`error` 与 A/B 的 `branch: { name, outcome: "deleted" | "retained", error? }`。
  还带 `truncated`（`true` 表示窗口前还有更早行，`false` 表示整个可读尾部都已显示，不可读时 `null`）、
  `inspected`、仅窗口内 `totals`、`branches` 与各类别零初始化的 `byCategory`。尾部不可读时返回
  `available: false`、`reason: "activity-tail-unavailable"` 且不推测事件。它绝不是全生命周期账本。

该调用绝不清理、删除、改动 Git/文件、追加活动、递增 revision、获取锁、武装定时器、调用运行时或排定工作；
只用于诊断。完整输出形状、稳定理由词汇、聚合与逐类判断条件见[工具参考](tools.md)；生成的方法/ACL 条目见
[生成的 tower_script 参考](../../reference/tower-script.generated.md)。

## Forge 与 PR landing（`forge`、`landing`，#266，ADR 0020）

M327 在两个 section 中新增四个键，默认全部保持原有 branch-only 行为；在 `scripts/component-surface.json` 中分类为 `optional-config`，不是组件行。**schema 中不存在 token、凭据或密钥键**：`forge.token`、`landing.tokens` 等未知键以 `config-unknown-key` 拒绝。

- `forge.provider`：`none`（默认）或 `github`。`none` 保持仅 branch landing，forge-by-default 关闭；`github` 启用 Tower 内置适配器（解析到 token 时走 REST，否则走使用 CLI 自身认证的 `gh api`）。纯 forge 的 PR 规划拒绝（缺少 provider、remote、适配器/凭据能力或 review gate 不可用）抛出 `forge-unavailable`，并在 `details` 中保留聚合问题/next action 与 forge class；若计划同时含非 forge 问题则保持聚合 `invalid-argument`，但保留 forge 问题行。绝不自动回退。
- `forge.remote`：git remote 名称（默认 `origin`，按安全 remote 名校验）。其 URL 必须是无凭据 GitHub `owner/repo`；本地路径、其他 host、query/hash 与携带 userinfo 的 URL 一律拒绝；原始 URL 绝不出现在错误或状态中。
- `landing.default`：`branch`（默认）或 `pr`。应用于省略 `landing` 的新规划 mission；`pr` 写入 mission，省略的 `branch` 保持旧 mission 形状；之后修改配置绝不切换既有 mission。规划/修改为 `pr` 还要求 Tower review gate 可用（`review.mode` 非 `off`，构建 mission 无 `reviewPolicy:"none"` 豁免），否则预先拒绝。通过 `mission.update` 修改 `landing` 仅塔可用：worker 及其他非塔角色在任何前置探测或写入之前得到 `not-authorized`。
- `landing.mergeMethod`：`merge`（默认）、`squash` 或 `rebase`，随接受的 head SHA 传给 provider merge。仓库设置不支持该方法时返回带可用列表的 `method-not-allowed`，不合并任何内容。

凭据每次调用按固定内部引用 `GITHUB_TOKEN` 解析：先经 `ctx.get('credentials')` 取得的可选 Host Cordis `credentials` 服务调用 `resolve('GITHUB_TOKEN')`；若 `resolve` 抛出则立即以 `unauthenticated` 失败关闭，绝不回退。若服务缺失/不可读、没有 `resolve`，或未返回非空字符串，则读取 Host 进程的 `process.env.GITHUB_TOKEN`；仍为空时经 `gh auth status`/`gh api` 回退到 `gh` CLI 自己的凭据存储。没有用于 token 或环境变量名的配置键。仓库 `dsh-tower/config.json` 与 profile 一样可设置 `forge.*`/`landing.*`，任何层都拒绝密钥键。完整生命周期、状态字段、事件、blocker 与边界见 [forge.md](forge.md)。

## 全部键与默认值

键列表、每个解析后的默认值与一行含义都从 `domain/config/schema.js` 生成到
[配置参考（生成）](../../reference/config.generated.md)。该页面是这些信息的唯一来源：在 schema 中增删键及其
`.description()`，再运行 `npm run docs:generate:config` 重新生成。若生成页漂移、缺少键或默认值，
或本页再次出现逐键默认值表，`npm run docs:check:generated:config` 会失败。

随包的 `cordis.patch.yml` 覆盖了两个代码默认值：`init.autoGitInit` 与 `mode.workspaceLock` 在随包
patch 中为 `true`。即使已启用，`init.autoGitInit` 也只允许 Host 在非 Git 会话 cwd 通过 `userQuestions`
征得人类明确的 `initialize` 回答后，才在那里执行 `git init` 与一次空初始提交（#275）。它还把 `send.interruptDefault` 固定为 `false`，因此普通的 `tower.agent.send` 不会中断正在运行的
agent；需要中断时请显式传 `interrupt:true`。生成页中的其他值都是解析器在合并仓库配置前返回的值。

`spawn.nodeModules` 控制工作树中的依赖可见性（#218）。默认值为 `none`：工作树没有
`node_modules`，因此依赖安装或依赖检查命令无法在其中运行。设为 `link` 时，`tower.agent.spawn` 会在 roster
预约提交之前，把 `<worktree>/node_modules` 创建为指向基线检出已安装 `node_modules` 的 junction，
并把 `{target, path, createdAt}` 记录到 `mission.worktree.nodeModulesLink` 与 roster 行上。目标必须
已经存在：目标缺失会以 `invalid-argument` 拒绝 spawn 并给出补救建议；若该路径已被占用但未登记，
也会拒绝而不是覆盖。teardown 只在现有链接规范化解析后的目标仍与记录的 `target` 一致时才删除该登记
链接（绝不删除其目标或任何目录）；解析出的目标不同或无法验证的链接会被视为未登记并保留。
如果无法检查顶层条目（`readdir` 或 `lstat` 缺失或抛出错误，或某个条目的 `lstat` 抛出
`ENOENT`/`ENOTDIR` 以外的错误），teardown 会按 fail-closed 处理，保留检出并写出无法检查的条目或路径。
`tower.repo.doctor({})` 的 `worktree-links` 检查会报告悬挂、缺失、被替换、目标被改写
（retargeted）、无法验证或未登记的链接。由于链接直接指向
基线安装，工作树无需二次安装即可看到相同版本的依赖；需要自行安装依赖的 worker 应保持 `none`。

`spawn.preflightTimeoutMs` 用同一个截止时间约束整个 `tower.agent.spawn` 预检（#237）：仓库的队列等待，
加上 roster 预约提交之前 spawn 执行的每一次读取与写入——子代理目录、roster、所有权检查、preset 列表、
准备工作树与测试准入。它不是每个 await 各自的超时，所以一百次快速读取和一个慢读取共享同一份预算；
默认值为 180000，下限（`1000`）与上限（`600000`）会拒绝无法真正保护调用的取值。该默认值以预检仍可能
执行的那一次目录读取为尺度：自 #239 起 observe 阶段只读取本 mission 非终态 roster 行所属的父会话，
因此全新 spawn 完全不读目录；takeover 仍须读取那一个父会话目录，而 Host 会针对该父会话的完整会话日志
校验这次读取——在 42.85 MB 的日志上实测需要数十秒，本机一次双父读取的预检在 30 秒内未完成、到 180 秒
才完成。截止时间到期时，调用以 `[tower:spawn-unavailable]` 失败，并带有
`details: {phase, elapsedMs, rollback}`，其中 `phase` 是 `SPAWN_PREFLIGHT_PHASES` 中冻结的名字之一
（`queue`、`open`、`resolve`、`observe`、`roster`、`ownership`、`services`、`provision`、
`discovery`、`reserve`、`activate`、`record`）。在 `observe` 阶段到期时，错误会明确说明该阶段、已耗时
间以及慢在目录读取，并提示调用方重试或提高此键——不会建议去启用一个已经应答的子代理服务。截止时间会真正
中止预检，而不只是提前返回：预检已经完成的写入会在失败返回之前被释放——它写入的 roster 预约、它创建的
worktree、分离的 sandbox——`details.rollback` 会逐项报告 released、removed、`none`，或无法撤销时的
`kept` 以及路径与原因。调用前就属于该 mission 的 worktree 不会被删除；已经启动的子代理也不会被报告为
未启动。自 #245 起，调用方中止调用信号时同一预检也会停止：失败是目录中的 `cancelled` code（而不是
`spawn-unavailable`），消息会说明 worker 是否已经启动，已启动时带有 `details.agent:{name, agentId}`。
`tower.agent.spawn` 声明的外层 `ToolDefinition.timeoutMs` 是该键所有可接受取值加上 60000 毫秒激活余量的上界——
660000 毫秒，因为声明在注册时固定，而实际配置可以是任意合法值（#246）——因此对每个合法键值，Host 超时策略
与内部预算都一致；其他每个工具同样由其文档化的最大值推导上界（见
[tools.md](tools.md#取消与已声明的预算245246)）。reviewer 是看起来反常但正确的情况：它只为简报借用被评审
mission 已完成的 branch worktree，
自己创建的只是分离的 review checkout，因此 `details.rollback.worktree` 报告 `kept`；在尚未向 Host
请求激活前，它自己创建的 checkout 会按路径清理。一旦已持久记录 Host 激活请求但仍没有子代理 id，
rollback 也会保留该 checkout，并在 `details.rollback.reviewCheckout` 报告
`kept at <path>: Host activation was requested and the child may exist`。调用方取消自己的 signal 时会得到同一个错误（消息为 `cancelled`），而不必等到
截止时间。同一个键也
限制一个 spawn 在等待同仓库其他 spawn 时的排队时长；该失败报告 `phase: "queue"` 与
`{waitedMs, depth}`，而 `tower.repo.status({})` 以 `spawn.depth` 与
`spawn.oldestWaitMs` 暴露实时队列。

释放本身是有界的：拒绝最多等待两秒，让进行中的阶段观察到中止，并报告那一刻的释放状态。若 unwind 仍在
运行，`details.rollback` 会是 `{status: "pending", note}`，而不是逐项报告——释放完成后活动日志会记录
结果，所以 `pending` 意味着应当去读日志，而不是假定那些写入仍然存在。第一次写入之前的阶段
（`pending`、`queue`、`open`、`resolve`、`observe`、`roster`、`ownership`、`services`）完全不携带
`rollback` 键，因为那时还没有任何写入。

`lockHolds.maxBytes` 与 `lockHolds.retention` 以与 `activity.*` 完全相同的方式约束
`<git-common-dir>/dsh-tower/lock-holds.jsonl` 这份锁持有遥测日志（#224）：默认 4 MiB 上限、保留 5 个分段，
设为 `0` 则关闭轮转、保留单个无界文件。两份日志共用 `<file>.<index>` 分段命名，因此一个读取器即可覆盖两者。
轮转发生在下一次锁释放时，位于「锁已释放之后」的那次遥测追加中：轮转失败绝不会阻塞或使释放失败，而是向
`activity.jsonl` 报告一次，并由后续每次释放重试。`tower.repo.doctor({})` 只采样有界的一个窗口（合计最多
64 KiB：先取当前文件尾部，再按从新到旧读取轮转分段），不再读取整个文件，并在详情中同时给出采样窗口与总大小；
当当前文件超过上限的两倍时会给出警告——这正是轮转失效的表现。

`diagnostics.timing`（布尔，默认 `false`）是按需开启的逐调用计时信封（#271）。开启后，每个 Tower 工具结果都会
携带且仅携带 `{requestedAt, completedAt, durationMs}`（epoch 毫秒）；被拒绝的 Tower 调用会把同一个对象挂在
抛出的错误上，而消息与 `[tower:<code>]` 前缀保持逐字节不变。两个 mode guard 只能返回原因字符串，因此开启时的
拒绝会在原样保留的拒绝原因之后追加 ` [timing: {"requestedAt":…,"completedAt":…,"durationMs":…}]`。三个值围绕
处理器测量，所以 `completedAt` 绝不早于 `requestedAt`，`durationMs` 正是两者之差；信封在工具自身返回值之后
添加，因此 `ctx.emit` 与看板刷新看到的仍是不带信封的结果。它不会被持久化：没有 state 字段、没有 activity 行、
没有 review/evidence 记录。关闭该键（默认）时，同一次调用返回与之前完全相同的字节，连 `timing` 键都不存在。
若某个工具结果本身就带有 `timing` 字段，那属于契约缺陷而不是可覆盖的字段，包装器会抛出指明 #271 的
`TypeError`，而不是替换它。

## 性能阈值（`perf`，#348）

`perf` 保存可调的延迟阈值，供 #347 工具延迟基准报告、提示性的 `perf-latency` doctor 行和双轨 CI 性能门禁使用。
每个键都是有界自然数并带 schema 描述；越界、小数或类型错误的值会以 `config-invalid` 失败，`perf` 下的未知键以
`config-unknown-key` 失败，`resolveTowerConfig` 返回填好四个默认值的解析后小节。准确的类型、默认值与边界以
[配置参考（生成）](../../reference/config.generated.md) 为准；这四个键分类为 `optional-config`（调优项，不是能力行，
不新增工具）。

- `perf.syncP99TargetMs`（自然数，`1..600000`，默认 `1000`）：每个调用 SLO 行实测 p99 的**提示性同步 SLO 目标**。
  p99 是对 #347 框架在真实注册处理器上测得的原始 `durationMs` 样本按最近秩规则计算的，不做任何估算。基准报告记录
  实测 p99，提示性 doctor 的 `perf-latency` 行将记录行与该键比较。Phase-1 热点工具的 p99 ≤ 300 ms 目标（#349）是优化目标，不是另一个配置键。
  CI 门禁绝不会在共享 runner 上把该键当作硬性目标。
- `perf.asyncAcceptanceP99TargetMs`（自然数，`1..600000`，默认 `200`）：异步工具调用 p99 的
  **受理 SLO 目标**。2.13.0 起已有可选异步工具，但 #347 基准框架只记录同步调用行，不测量异步受理延迟，因此
  doctor 行会校验该键并如实报告为 `not applicable (no async tool measured)`；没有代码拿实测行与它比较，
  它也不是异步准入开关，异步执行由 [ADR 0013](../../adr/0013-durable-jobs-and-wakeups.md) 管。
- `perf.ciCoarseCeilingMs`（自然数，`1..600000`，默认 `30000`）：双轨 CI 门禁在报告自身 runner class 上执行的
  **粗粒度绝对上限**。已提交基线 [`scripts/perf-baseline.json`](../../../scripts/perf-baseline.json) 是基线 v2（#417）：
  每次采集对应一个一致的测量环境，每一行带 `runnerClass` 标签，混合主机的行不能提交。主采集是真实框架默认参数
  `--reps 15 --warmup 2` 在 GitHub 托管 `ubuntu-latest` 上测得的完整 **84 条调用 SLO 行**
  （`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`，runner image `ubuntu-26.04` 版本 `20261214.36.1`，
  linux/x64，Node v24.9.0，干净源码 `7e321da12787474b661bfe645cb2c3aab4c04579`）：每个 fixture 14 条真实
  `tower_script` 行（含实测只读 `repo.cleanup` 清理行），覆盖六个 fixture；最差行为
  `many-worktree/tower_script[cleanup]`，p99 **276 ms**，默认 30,000 ms 约为该最差行的 **108 倍**。另有一份独立的完整
  本地 Windows 采集（`local:local:windows-10:windows-x64:node24`，其自身出处记录干净源码提交、CPU/load 上下文与逐行
  参考样本）保存在 `additionalCaptures` 中，作为自己的类别，绝不与 Linux 行比较或被拼接进去；跨类报告是显式门禁错误。
  它只是粗粒度灾难性回归上限，故意不等于 1000 ms 的 SLO 目标，也不是 300 ms 的 Phase-1 热点目标；门禁不强制执行
  300 ms，也绝不按 runner 负载缩放该绝对上限。此前的混合主机 84 行基线（Windows `15a23d2` 加单独重采的 Linux cleanup
  行）、M323 重采（`c3ef7d5` 的 78 行，最差 p99 389 ms）、#349 时期 90 行 `dad096a` 基线（最差
  `injected-slow-disk/tower_script operational read[doctor]` 252 ms，测的是已移除的直接工具）与 #348 时期 72 行
  `8d5eed3` 基线（11,150 ms）仅属历史，保留在[#349 性能报告](../../operations/perf-349.md)。
- `perf.baselineRegressionTolerancePct`（自然数，`0..1000`，默认 `200`）：相对**同一 runner class** 已提交基线的
  **相对回归容差**。容差为正时，只有**持续性**变慢才算基线回归：实测 p99 **与**实测中位数 p50 都必须超过按对应基线
  统计量算出的余量，

  `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`

  因此固定的 **50 ms 绝对噪声底** 防止共享 runner 上单数字毫秒的调度抖动让门禁失败（例如默认 200% 时 4 ms → 18 ms
  通过，恰好落在边界上的 4 ms → 54 ms 也通过，但真正超出底线的 4 ms → 55 ms 仍违规）。相对分支用交叉相乘比较，
  精确百分比边界不会因为浮点舍入变成违规。中位数约束来自 lead 发现的 F199：五个实测样本的 p99 就是该行最大值，
  首次 `perf` CI 运行因此把采样 `[5, 5, 362, 5, 5]` 与 `[7, 7, 8, 229, 7]` 的两行对 28 ms 与 46 ms 基线判成
  1192.86% 与 397.83% 的回归，而其余每一行都比 Windows 基线快三到四倍。这类行现在会通过，并被具名写进被忽略的
  `[tail-spike]` 提示，门禁绝不隐藏自己跳过的内容。**作业内参考样本（#417）：** 框架在每行前后都会测量与代码无关的
  10 ms 计时器 workload（`referenceMs`；早于它的基线采集回退到名义健康 10 ms）。容差为正时，若实测参考值至少为同一
  class 基线参考值的 1.25 倍，门禁先按实测比值缩放基线 p99/p50（上限 8 倍）再应用相对余量与噪声底。这绝不是静默行为：
  每个受影响行都进入 JSON `loadAdjustments` 并打印为 `[runner-load]` 提示，列出两个参考值与生效基线，违规文本也带系数。
  代码回归不会拖慢计时器参考，因此正常负载下的持续性回归仍会失败；绝对上限绝不缩放。`0` 保持严格语义：p99 任何增长
  都失败，噪声底不生效，也不应用中位数约束与负载缩放。基线 p99 为 0 且实测 p99 为正数仍是无界回归。默认相对余量允许
  最多三倍：五个样本的 p99 抖动在共享 runner 噪声下可能翻倍（#312 的教训），这段余量避免门禁变成负载抖动，同时真正
  的漂移仍会失败。噪声底是 #349 返工（lead 发现 F197）在独立干净 tip 运行测得 18 ms 对 4 ms 基线之后加入的；两道
  防护都不会放宽大基线的相对余量。

### 三套阈值彼此独立

1. **目标 SLO** 描述工具应该有多快：同步调用 p99 ≤ 1000 ms（Phase-1 热点工具 p99 ≤ 300 ms）；异步工具的
   受理 p99 ≤ 200 ms，加上按任务种类的 job SLO。2.13.0 起已有可选异步工具（#259、#260、#262），但 #347
   基准框架只记录同步行的实测 p99，不测量异步受理延迟；提示性 doctor 行据此只比较同步目标，并将异步目标报告为
   不适用。CI 门禁绝不在共享 runner 上把实测行与这些目标比较；同步路径的准入由 ADR 0013 的独立阈值决定。
2. **CI 双轨门禁** 描述共享 runner 何时让构建失败：粗粒度绝对上限（`perf.ciCoarseCeilingMs`）加上相对**同一 runner
   class** 已提交采集的比较（`perf.baselineRegressionTolerancePct`，正容差时附带上述 50 ms 噪声底、中位数约束与显式
   作业内参考负载缩放）。主采集是在 `github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24` 上从干净 `7e321da` 以
   框架默认 `--reps 15 --warmup 2` 测得的 84 行 Linux CI 采集；独立的本地 Windows 采集是另一个显式类别，绝不拼接行；
   两者都是维护的 artifact，而不是安静实验室测量；#347 框架是测量的预言机。精确 SLO 跟踪属于基准报告以及噪声受控或
   定时的精度基准，绝不属于单次嘈杂共享 runner 的 p99。`perf:gate` 只在匹配的 class 上检查粗粒度上限与基线回归规则，
   **不**强制执行 300 ms 的 Phase-1 目标或 1000 ms 的同步目标。
3. **异步准入** 仍由 ADR 0013 的门禁管理，本任务不改动：同步 p95 > 120 秒，或超过 5% 的调用接近其声明截止时间，
   或超过 10% 的合并中 git 互斥锁等待 > 60 秒；并且只在优化档案、残余下界论证与独立 `fully-optimized` 裁定之后。
   这些数字是该门禁的策略阈值，不是 `perf` 键；满足 `perf` SLO 也绝不会让工具获得异步准入。

### 双轨门禁、基线与豁免

`node scripts/perf-gate.mjs --report <report.json>` 将完整框架报告与 `scripts/perf-baseline.json` 中**同一 runner
class** 的基线采集比较（schema `dsh-tower.bench-tools.baseline` v2，由 `node scripts/bench-tools.mjs --reps 15 --warmup 2
--baseline scripts/perf-baseline.json` 在该 class 上生成；其它 class 显式保存在 `additionalCaptures`）。它从 schema 默认值
与仓库层 `<git-common-dir>/dsh-tower/config.json`（存在时）叠加解析 `perf` 小节（`resolveTowerConfig`），与 Tower 解析
其他仓库级调优的方式一致；没有仓库配置文件时采用 schema 默认值，无效的仓库层（包括显式写为 `null` 的阈值）是显式错误，
绝不静默回退默认值。通过时退出码为 `0`，失败或输入无效时为 `1`，并打印简洁的 `perf gate:` 行，其中 provenance 行
命名双方的 runner class、label、image 以及记录到的 CPU/load 上下文；`--json` 输出机器可读结果，包含 `reportRunner`、
`baselineRunner`、`baselineRunnerClasses`、`loadAdjustments` 与 `sameRunnerClass`。实测 p99 > `perf.ciCoarseCeilingMs` 时
该行触发**绝对上限**违规；实测 p99 与中位数都超过上面定义的允许值（正容差时须同时超过相对余量
`perf.baselineRegressionTolerancePct`、50 ms 噪声底与显式 runner 负载缩放；容差为 `0` 时 p99 任何增长都违规且不应用中位数
约束）时触发**基线回归**违规；只有 p99 越界而中位数仍在余量内的行会通过并记一条被忽略的 `[tail-spike]` 提示。失败信息会
给出工具、视图（如有）、fixture、variant、实测与基线 p99、容差、计算出的回归百分比、生效的噪声底、允许的 p99，以及
缩放时的参考值/系数/生效基线。两类违规独立判定，同一行可以同时触发两类。报告、基线或豁免文件缺失/格式错误、行集合
不匹配、schema 或版本不符、重复或缺少行、缺少 runner 出处、混合主机的行、跨类报告（没有与报告 runner class 匹配的
基线采集），以及与基线不同的测量配置，都是显式错误，绝不会静默通过或进行外来主机比较。每个主采集或附加采集都必须带有
其自己的有效完整 `measurement` 块（R467）；报告参数与匹配的采集比较。`node scripts/perf-gate.mjs --reports <run1>,<run2>,...`
（重复 `--reports` 或逗号分隔）通过同一个生产门禁评估来自独立实测的真实报告文件，并发布
`stable-pass`/`stable-fail`/`flipped` 确定性摘要；判定翻转是非零失败。

违规默认失败，除非调用方用 `--waiver <id>`（可重复或用逗号分隔）**显式引用** `scripts/perf-waivers.json`（或
`--waivers <path>` 指定的文件）中一条具名、带日期的豁免记录。每条记录必须给出 owner、`date`（授予日期）与
`expires`（最后一个有效日，含当日）、非空 `reason`，以及精确的 `scope`：`tool`、`view`（无视图工具为 `null`）、
`fixture`、`variant` 和 `breach`（`absolute-ceiling` 或 `baseline-regression`）。它只压制该精确行与该类违规：同一行
的另一类违规和其他所有行仍然失败。通配符（`*`、`?`）、空白或一刀切的 scope、缺少 owner/reason、非法日期以及
到期日早于授予日都会被判为格式错误；未知、已过期、格式错误或未被引用的豁免记录绝不压制任何违规，引用未知、
格式错误或已过期的 id 本身也是错误。不存在自动豁免、“忽略全部”或一刀切豁免。记录 schema 与示例见
[testing.md](testing.md)，发布流程见 [release.md](../../guide/release.md#performance-gate-and-waivers-348)。

doctor 的 `perf-latency` 行读取标准的最新报告路径 `<git-common-dir>/dsh-tower/perf-latest.json`（每个仓库的 Tower
状态目录，与 `state.json` 同级）。可在本地或 CI perf 任务中用
`node scripts/perf-gate.mjs --report <report.json> --record-latest` 记录；没有已记录报告时该行如实给出提示性 `warn`，
绝不伪造通过。详见 [doctor.md](../../reference/doctor.md#doctor)。

## 示例

```yaml
- id: tower-host
  name: 'dsh-tower'
  config:
    mode:
      allowAgentControl: true
      sectionAppend: 'Team conventions: tests are mandatory.'
      workspaceLock: true
    review:
      maxRoundsPerReviewer: 3
    merge:
      timeoutMs: 1800000
    spawn:
      models:
        strong:
          provider: deepseek-account
          model: deepseek-pro
          description: 困难实现与审查。
          reasoningEffort: high
      defaults:
        worker: strong
        reviewer: inherit
```

可选能力（`tower-skills`、`tower-batch`、`tower-import`、`tower-leases`、
`tower-tests`、`tower-hmr`、`preset-tower-reviewer`）在插件页切换，而不是用配置键。
原先用于切换它们的键（`tools.expose*`、`dev.hotReload`）已在 2.4.0 移除，会作为未知键被拒绝。

## 查看实际生效的 schema

插件声明 `Config` 后（本版本已声明），用 `cordis_inspect_query` 调用
`Config.listConfigs({ name: "dsh-tower" })` 可返回投影后的 JSON Schema。
