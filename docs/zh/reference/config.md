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
只读 `tower-reviewer` 组合（Host 0.3.0-rc.4 不为任意 preset 发布工具/只读元数据）。`reviewerModel` 必须显式
命名 profile `spawn.models` 别名；空/`inherit` 不再回退到 `spawn.defaults.reviewer`，配置的 provider/model
与真实 child 解析路由都必须不同于存活控制塔/规划者路由。真实解析路由记录在审查/状态/事件上。兜底定时器在
attach 时武装，每次触发后重新武装。needs-human/exhausted 提交后，若属主会话存活且 `userQuestions` 可用，
Host 运行时会自行打开一个后台 `tower-plan-review` 问题（pass/revise/reject）；选择 revise 只记录意见，
仍须显式 `mission.revisePlan` 提交编辑。完整契约与发布环境冒烟边界见 [scheduler.md](scheduler.md)。

这些键是设置/调优，不是组件行：`scheduler.enabled`、`scheduler.autoMerge`、`scheduler.fallbackIntervalMs`
与 `plan.autoReview` 已在 `docs/reference/surface-budget.md` 与 `scripts/component-surface.json` 分类。
完整行为、可编辑矩阵、准入策略与人类循环见 [scheduler.md](scheduler.md)。

## 自动清理策略与运行时（`worktrees.autoCleanup`，#406/#407/#408/#409/#410/#411）

`worktrees.autoCleanup` 是现有 `worktrees` 分组下的嵌套 `optional-config` 对象（不是新的分组或组件行，见[组件表面](../../reference/component-surface.md)）。它包含五个彼此独立的布尔键，全部计入配置键：

- `enabled` 默认 `true`：自动清理总开关。`false` 只停用自动清理；显式 teardown、状态提交、merge 与调度器保持原行为。
- `includeAbandoned` 默认 `false`：面向 abandoned build/artifact 任务线的显式 opt-in 扩展（#412）。仅当生效 `enabled:true` 且此键为 `true`，且既有 liveness 规则证明该 mission 的所有非终态 roster 行均已 `gone`（终态行无关；没有这类行不构成阻碍）时，abandoned 任务线才可能进入清理：路径/root/注册/所有权成立且干净的主工作树 A 可删除（不要求 HEAD 等于合并 tip 或任何合并证据；dirty 永不强制删除）；经证明 `lstat` 缺失的主工作树 B 只补记 `worktreeRemovedAt`，绝不重建目录；仅当 roster 仍记录 `reviewCheckout`、条目非 active/非 reserved、mission 唯一 abandoned 且 `includeReviewCheckouts` 也为 `true` 时，D 才按可丢弃语义回收（dirty/detached 不阻止）。A/B 只尝试安全 `git branch -d`，成功后写入 `worktreeRemovedAt`（并仅按 `-d` 结果写 `branchDeleteError`）；D 成功只清除该所属 roster 条目的 `reviewCheckout`，保留 `reviewCommit` 及其他所有字段，不删分支、不写 mission 移除标记。规范化 `live`/`quiet`/`unknown` 且 catalog 权威读取可判定时保留 `live-owner`；缺失/不可读/非权威/未知 catalog 保留 `liveness-unavailable`，绝不把未知当 gone。此键为 `false`（默认）时，原本安全且 liveness 合格的 abandoned A/B/D 行保留 `status-not-merged`（总开关 `enabled:false` 保留 `auto-cleanup-disabled`）；disabled/opt-out 理由绝不掩盖真实安全或 liveness 理由，纯保留不写 state/activity。survey sandbox 与遗留壳从不要求它：已结束（completed 或 abandoned）survey 只受 `includeSandboxes` 控制，F 只受 `includeLeftovers` 控制。
- `includeSandboxes`、`includeReviewCheckouts` 与 `includeLeftovers` 各自默认 `true`：彼此独立的类别开关，分别对应已结束 survey 的可丢弃 sandbox（C）、已合并 mission 仍由 roster 记录的可丢弃 review checkout（D），以及直接子目录遗留壳（F）。`includeReviewCheckouts` 只控制 D，`includeLeftovers` 只控制 F，互不影响 A/B/C/D 或另一类别。F（#411）仅在 `enabled` 与 `includeLeftovers` 为 true 时考虑生效工作树根目录的**直接真实子目录**：完全为空，或只含 Tower 已登记（mission `worktree.nodeModulesLink`）的 `node_modules` 目录链接且解析后的规范目标身份与记录的基线目标一致。被活 state 声明、为进行中 provision 预留或 Git 已注册的目录，根目录普通文件/symlink、根外路径以及任何真实/混合/未知内容都以稳定理由保留。Git 已注册但状态未记录的工作树仍只作 advisory，在 F 中作为 `registered-worktree` 保留行出现，绝不当作遗留目录删除。F 从不读取 `includeAbandoned`；C 与 F 两个类别独立于 abandoned opt-in。

缺少 `autoCleanup`、缺少 `worktrees` 或空对象 `{}` 都得到这五个默认值。部分对象只让未写出的键继承，显式 `false` 会被保留：代码默认值先被 profile 配置覆盖，再被仓库配置覆盖，五个键之间没有隐式连带。每一原始层在解析前都严格校验：`autoCleanup` 不是普通对象（包括 `null`、数组、字符串、数字或布尔值），或任一已知键给出非布尔值（`null`、`"true"`、`0`、`1`、数组、对象等）都会以 `config-invalid` 失败；未知嵌套键以 `config-unknown-key` 失败。不做类型转换、不静默丢弃；本版本不增加环境变量、CLI 覆盖或数字阈值。既有校验与仅限 profile 的限制保持不变。

#406 这一片交付配置与只读基线；#407 在同一个只读门面方法上增加纯合并主工作树 A/B 只读预览计划；#408 为 merged A/B 片增加默认开启的 Host 自动清理运行时；#409 将同一纯计划、只读报告与单一运行时扩展到已结束 survey 的可丢弃 detached sandbox（C 类）；#410 将它们扩展到已合并 mission 仍记录的可丢弃 review checkout（D 类）；#411 将它们扩展到生效根目录下完全为空或只含 Tower 已登记且目标身份匹配的 `node_modules` 链接的遗留目录壳（F 类；父规格 #403）。在 `tower_script` 内，五种角色都可调用 `tower.repo.cleanup({})`（内部 `cleanup` 检查视图）读取五个生效值、仅由 state 得出的剩余库存（含按 mission 状态的剩余 sandbox 与 review checkout）、E 类 advisory、逐项只读 worktree A/B、survey sandbox C、review checkout D 与遗留壳 F 决定及按类别/动作/理由聚合，以及带显式截断标记和按类别/结果聚合的有界近期真实清理活动窗口（见[工具参考](../../reference/tools.md)）；视图自身不执行自动清理、删除、调度、加锁或写入。

#408 运行时按插件实例持有，随 HMR/effect 卸载释放。每次已提交的 Tower 状态写入只按解析后的 Git common dir 为键武装固定 250 ms 的每仓库去抖窗口。生产 `openTower` 仅以被动模式 attach 运行时（只安装提交钩子，绝不武装定时器），因此 `repo.cleanup`/`repo.status`/`tower_inspect cleanup` 等纯读取、dryRun 调用以及被拒绝或未授权的调用绝不会武装或触发清理。每仓库/运行时至多一次初始轮，在首次成功获得授权且确实非读取、非 dryRun 的操作之后，或由已提交的持久状态写入武装；它不依赖 mission 调度器，也不要求任何 live owner agent。显式 `runtime.attach(tower)` API 仅为显式嵌入方/测试保留 attach 即武装的语义。生效的 `worktrees.autoCleanup` 设置在轮次开始时快照一次；去抖窗口或运行中修改配置从下一正常轮起生效。窗口内通知合为一轮，每仓库同时至多一轮；运行中到达的提交只置位并在结束后针对新鲜持久态执行一次有界排队重跑。运行时处理已合并且有记录的主工作树（A/B）、自 #409 起已结束 survey 的可丢弃 detached sandbox（C 类）、自 #410 起已合并 mission 仍由 roster 记录的可丢弃 review checkout（D 类），以及自 #411 起生效根目录下完全为空或只含 Tower 已登记且目标身份匹配的 `node_modules` 链接的遗留目录壳（F 类）。经证明仍存在、干净且 HEAD 等于记录合并 tip 的 A 项才会被真实删除并写入 `worktreeRemovedAt`，分支只尝试安全 `git branch -d`；经证明目录缺失的 merged B 记录补记 `worktreeRemovedAt` 并记为 `reconciled`，同样只尝试安全分支删除。C 类仅在 `includeSandboxes:true` 且 `enabled:true`、mission 为 survey 且状态为终态 `completed`/`abandoned`、仍记录 `sandbox` 且无 `sandboxRemovedAt`、记录的绝对路径归该 mission 且规范真实目标位于规范 worktree root 内、活目录是该路径的实际 Git 注册 checkout（经证明缺失的目录不需要逐记录注册）、并且既有 liveness 规则证明无 live owner（`live` 或 `quiet` 保留 `live-owner`；缺失/不可读/unknown 目录保留 `liveness-unavailable`）时才可清。它绝不要求 `merged`、干净 checkout、HEAD/合并 tip 证据或 `includeAbandoned`。活 sandbox 在仓库 Git 操作权内经 #405 无锁、由调用者持锁的物理 helper 删除（有界重试/force，不自行重新加锁、不写 state/activity）；释放 Git 权后取短状态写锁，按新鲜持久态复核记录所有权/预留（`cleanupSandboxRecordOwnership`），之后才写 `sandboxRemovedAt`、清除 `sandbox` 与旧 `sandboxCleanupError`、更新 `updatedAt`/revision 并提交，成功提交后尽力追加一条 `category:"sandbox"` 的 `removed` 活动。经证明缺失的目录不重复物理删除，直接补记并追加 `reconciled`。物理拒绝/失败或 already-gone 竞态绝不写任何 state 字段（尤其不写 `sandboxCleanupError`），只追加一条带稳定理由与有界错误的如实 `failed` sandbox 活动，不武装自我重试定时器、不阻止其他候选；之后正常 attach/状态提交可重试。删除后记账前崩溃由下一正常触发从缺失目录以 `reconciled` 收敛且不双重删除。dirty、HEAD 漂移、证据缺失、根外、未注册、非终态 survey、live/不可读 liveness 或所有权不明确的记录一律保留，不写 state 或 activity；真实物理尝试失败只追加 `failed` cleanup 活动，绝不写 state 或自我重试。真正变更前在仓库 Git 操作权内重读 state 与 Git/文件系统事实，删除后在状态写锁内按新鲜 state 复核原记录所有权，保护并发 provision、teardown 或新 owner。已合并的 D 类仅在 `enabled` 与 `includeReviewCheckouts` 为 true、roster 条目仍记录 `reviewCheckout` 且属于状态为 `merged` 的 mission、条目是已知非活跃状态（不是 `active`，否则保留 `review-checkout-active`；也不是 `reserved` 进行中派工行或被 provision 预留声明路径，否则保留 `active-reservation`）、规范路径所有权/根目录成立、没有其他 state 声明或规范目标冲突（`ownership-unclear`/既有不可用理由）时才可清。已合并的 D 忽略 `includeAbandoned`，绝不要求干净工作树、附着 HEAD/分支或 liveness，允许 dirty/detached 可丢弃 review checkout；abandoned D 遵循下文 #412 opt-in 规则。活删除在调用者持有的 Git 权内使用 #405 无锁 `removeDisposableReviewCheckout` 能力，只传入新鲜证据中经校验的规范真实 checkout 目标；dirty 文件绝不阻止，也不删除分支。释放 Git 权后短状态写锁重新打开新鲜 state，只有 `cleanupReviewCheckoutRecordOwnership` 仍证明同一 merged mission、唯一 roster 名称/mission id/记录路径、非活跃且未预留状态、没有新声明或预留时才清除该所属条目的 `reviewCheckout` 一次；声明与预留路径拼写按配置词法根目录与规范真实根目录互相展开（F342-1），运行时还会把新鲜声明路径按最近存在祖先规范化到规范位置，使 alias 拼写的 worktree/sandbox/review 声明者（包括不受支持的第三 alias）无法绕过复核。`reviewCommit` 与其他所有字段保持不变，state revision/updatedAt 递增一次。只有提交落地后才尽力追加一条 `category:"review-checkout"` 活动行：真实删除（或实际移除空残留目录壳）为 `removed`，经证明缺失目录在不重复删除下补偿为 `reconciled`；不写分支注记。物理拒绝/失败、注入的低层失败或 `already-gone` 竞态不写任何 state 字段，只追加一条带稳定理由与有界错误的如实 `failed` review-checkout 行，不自我触发也不阻止同轮其他 A/B/C/D 候选；之后正常触发可重试或补记。删除前出现的新 owner/预留会保留 checkout；删除后、状态锁前出现的新 owner/预留绝不被清除或覆盖。F 类（#411）仅在 `enabled` 与 `includeLeftovers` 为 true 时生效，只考虑生效工作树根目录的直接真实子目录，绝不处理根目录自身、根目录普通文件、根处符号链接、根外路径或嵌套内容。运行时在仓库 Git 操作权内重新读取新鲜持久态与文件系统事实，再次向同一纯计划询问该确切配置直接子路径，并在任何破坏性调用前再次复核：根目录规范身份与直接子成员关系、当前每个条目的 Tower 链接登记及目标身份是否匹配记录的基线目标、每条链接在各自 `unlink` 前重新以 lstat 与规范目标身份验证、以及在非递归 `rmdir` 前要求目录已无任何条目。完全空壳只用非递归 rmdir；仅含链接的壳只逐个 unlink 已校验链接，绝不跟随链接，再只移除已变空目录且不触碰目标。被 state 声明、预留或 Git 注册的目录（包括只作 advisory 的 E 孤儿）以及混合/真实/未登记/失效/改指/不可验证/未知内容均以稳定 F 理由保留。F 成功回收不写任何 mission/roster state，只追加一条尽力而为的 `category:"leftover"`、`outcome:"removed"` 活动行，不带 mission id 或分支注记；真实失败/部分处理不写 state，只追加一条带 `reason:"removal-failed"` 与有界错误的如实 `failed` 行，绝不自我触发定时器或重试。已部分 unlink 但未删掉的目录若已变空，由之后的正常触发重新分类并只回收一次；纯保留与 already-gone 竞态不追加活动。`enabled:false` 在任何锁/写入/活动/liveness 观察之前返回；`includeSandboxes:false` 只把原本合格的 C 决定变为 `category-disabled` 保留，`includeReviewCheckouts:false` 只对原本合格的 D 决定如此，`includeLeftovers:false` 只对原本合格的 F 决定如此（被关闭类别不删除/写入/追加活动），其他类别按自身开关运行。A/B/D 的 abandoned opt-in（#412）复用同一个去抖运行时、同一状态写锁纪律、同样的 #405 无锁物理 helper 与记账规则，不新增第二个 cleaner/计时器，也不新增第五个开关以外的配置键。当 `enabled` 为 true 且 `includeAbandoned` 为 true 时，通过全部安全检查与既有 liveness 门槛的 abandoned A/B/D 行才进入短名单（干净且所有权/注册/root 成立的 A 或 D 活目录为 `remove`，真正缺失的 B 或 D 为 `reconcile`）。运行时在仓库 Git 操作权内重新加载新鲜持久态，重新采集位置/清洁度/注册事实与共享的只读 liveness 观察（与 C 相同的 Host 能力），并要求同一纯计划仍给出 `eligible`：规范化 `live`/`quiet`/`unknown` 且 catalog 权威可判定时保留 `live-owner`；缺失/不可读/非权威/未知 catalog 保留 `liveness-unavailable`；dirty A 保留 `dirty`，绝不强制删除；abandoned A 不要求 HEAD/合并 tip 证据。释放 Git 权后，短状态写锁重新打开新鲜 state：`cleanupWorktreeRecordOwnership`（A/B）与 `cleanupReviewCheckoutRecordOwnership`（D）要求同一 mission 仍为 abandoned 且 opt-in 生效（`allowAbandoned`），将新鲜非终态 roster 行键与 Git 权下已证明 gone 的集合比较（出现新行保留 `live-owner`），并复核记录/规范所有权与预留，包括配置根/规范根 alias 展开与运行时规范化的 `extraClaimKeys`；新 owner、预留或 alias 拼写的声明绝不被覆盖。A/B 成功写入 `worktreeRemovedAt`、`updatedAt`/revision，并仅按安全 `git branch -d` 的结果写 `branchDeleteError`（保留分支时）；绝不使用 `-D`。D 成功只清除所属 roster 条目的 `reviewCheckout`，保留 `reviewCommit` 与其他所有字段，不删除分支也不写 mission 移除标记。state 提交成功后才尽力追加恰好一条如实 `type:"cleanup"` 活动行（A/B 为 `category:"worktree"` 的 `removed`/`reconciled` 并附分支注记；D 为 `category:"review-checkout"` 的 `removed`/`reconciled`；abandoned 文本如实写明 abandoned worktree/mission）。物理拒绝/失败不写 state 成功，只追加一条带稳定理由与有界错误的 `failed` 活动行，绝不自我触发计时器/重试，也不阻止同轮其他候选；之后正常状态提交或获授权触发可再次尝试。物理删除后、记账前崩溃不留下标记或成功事件；之后正常触发把已消失的 abandoned A 当 B、D 当缺失目录补记，不重复删除或重复成功。`includeAbandoned:false` 时这些行只是纯保留：原本安全的 abandoned A/B/D 报告 `status-not-merged`，危险或不可用事实保留真实理由，运行时不为它们加锁/删除/写入。D 还要求 `includeReviewCheckouts:true`；为 false 时原本合格的 abandoned D 报告 `category-disabled` 且原样保留。总开关 `enabled:false` 优先于 opt-in/opt-out 与 `category-disabled`，原本合格的 abandoned 行报告 `auto-cleanup-disabled`，并在任何加锁/状态写入/liveness 观察/活动之前返回。已结束或 abandoned 的 survey sandbox C 仍只受 `includeSandboxes` 控制，遗留壳 F 只受 `includeLeftovers` 控制；两者都不要求 `includeAbandoned`。显式手动 `tower_teardown` 与手动 review 清理保持原语义。

默认 `enabled: true` 且默认开启 `includeSandboxes: true`、`includeReviewCheckouts: true` 下，升级即对既有 merged 记录、既有已结束 survey sandbox 记录与既有已合并 mission 的 roster review-checkout 记录应用同一谓词，无需等待新 merge：旧干净已合并工作树、终态 survey 的可丢弃 sandbox 与已合并 mission 中非活跃 roster 行记录的可丢弃 review checkout 会在首次真实触发时被回收——即一次已提交的持久状态写入，或首次成功获得授权且确实非读取、非 dryRun 的操作——绝不会仅因纯读取、dryRun 或被拒绝/未授权的调用打开了 Tower 就发生。dirty/证据不足的工作树、未结束/live/liveness 不可读的 survey、active/reserved/不明确的 review checkout 及关闭的类别都保持不动。若要保留旧树、sandbox 或 review checkout，请在启动并 attach 支持自动清理的版本**之前**设置 `worktrees.autoCleanup.enabled: false`，或设置 `includeSandboxes: false` 仅停用 C 类、设置 `includeReviewCheckouts: false` 仅停用 D 类而保持默认 A/B 清理（profile 或仓库配置）；没有迁移标记或宽限期。`enabled: false` 停止全部自动清理工作（不加锁、不写 state/activity），但绝不改变显式手动 `tower_teardown`、手动 review 清理或调度器行为；`includeSandboxes: false` 对原本合格的 C 项报告 `category-disabled`，`includeReviewCheckouts: false` 仅对原本合格的 D 项报告同样理由且不执行该关闭类别的动作/写入/活动，A/B 与另一类别语义不变。五个键的组件轴归类见[表面预算](../../reference/surface-budget.md)与[component-surface.json](../../../scripts/component-surface.json)。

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
自己创建的只是分离的 review checkout，因此 `details.rollback.worktree` 报告 `kept`，而它真正创建的
checkout 会按路径单独清理。调用方取消自己的 signal 时会得到同一个错误（消息为 `cancelled`），而不必等到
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
- `perf.ciCoarseCeilingMs`（自然数，`1..600000`，默认 `30000`）：双轨 CI 门禁执行的**粗粒度绝对上限**。已提交基线为
  [`scripts/perf-baseline.json`](../../../scripts/perf-baseline.json)，已由 #406/R446 针对 3.0 facade 以真实框架默认参数
  `--reps 15 --warmup 2` 在共享 Windows 主机上从干净提交 `15a23d2fbb27fae64b3738b53c64aa0e3383eada` 重新采集：
  共 **84 条调用 SLO 行**，每个 fixture 14 条真实 `tower_script` 行（含实测只读 `repo.cleanup` 清理基线），覆盖
  六个 fixture；最差实测行为 `injected-slow-disk` doctor 行，p99 **220 ms**。默认 30,000 ms 约为该最差行的
  **136 倍**。它只是粗粒度灾难性回归上限，故意不等于 1000 ms 的 SLO 目标，也不是 300 ms 的 Phase-1 热点目标；
  门禁不强制执行 300 ms。此前的 M323 重采（`c3ef7d5` 的 78 行，最差 p99 389 ms）、#349 时期 90 行 `dad096a`
  基线（最差 `injected-slow-disk/tower_script operational read[doctor]` 252 ms，测的是已移除的直接工具）与 #348
  时期 72 行 `8d5eed3` 基线（11,150 ms）仅属历史，保留在[#349 性能报告](../../operations/perf-349.md)。
- `perf.baselineRegressionTolerancePct`（自然数，`0..1000`，默认 `200`）：相对已提交基线的**相对回归容差**。容差为正
  时，只有**持续性**变慢才算基线回归：实测 p99 **与**实测中位数 p50 都必须超过按对应基线统计量算出的余量，

  `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`

  因此固定的 **50 ms 绝对噪声底** 防止共享 runner 上单数字毫秒的调度抖动让门禁失败（例如默认 200% 时 4 ms → 18 ms
  通过，恰好落在边界上的 4 ms → 54 ms 也通过，但真正超出底线的 4 ms → 55 ms 仍违规）。相对分支用交叉相乘比较，
  精确百分比边界不会因为浮点舍入变成违规。中位数约束来自 lead 发现的 F199：五个实测样本的 p99 就是该行最大值，
  首次 `perf` CI 运行因此把采样 `[5, 5, 362, 5, 5]` 与 `[7, 7, 8, 229, 7]` 的两行对 28 ms 与 46 ms 基线判成
  1192.86% 与 397.83% 的回归，而其余每一行都比 Windows 基线快三到四倍。这类行现在会通过，并被具名写进被忽略的
  `[tail-spike]` 提示，门禁绝不隐藏自己跳过的内容。`0` 保持严格语义：p99 任何增长都失败，噪声底不生效，也不应用
  中位数约束。基线 p99 为 0 且实测 p99 为正数仍是无界回归。默认相对余量允许最多三倍：五个样本的 p99 抖动在共享
  runner 噪声下可能翻倍（#312 的教训），这段余量避免门禁变成负载抖动，同时真正的漂移仍会失败。噪声底是 #349 返工
  （lead 发现 F197）在独立干净 tip 运行测得 18 ms 对 4 ms 基线之后加入的；两道防护都不会放宽大基线的相对余量。

### 三套阈值彼此独立

1. **目标 SLO** 描述工具应该有多快：同步调用 p99 ≤ 1000 ms（Phase-1 热点工具 p99 ≤ 300 ms）；异步工具的
   受理 p99 ≤ 200 ms，加上按任务种类的 job SLO。2.13.0 起已有可选异步工具（#259、#260、#262），但 #347
   基准框架只记录同步行的实测 p99，不测量异步受理延迟；提示性 doctor 行据此只比较同步目标，并将异步目标报告为
   不适用。CI 门禁绝不在共享 runner 上把实测行与这些目标比较；同步路径的准入由 ADR 0013 的独立阈值决定。
2. **CI 双轨门禁** 描述共享 runner 何时让构建失败：粗粒度绝对上限（`perf.ciCoarseCeilingMs`）加上相对已提交
   基线的比较（`perf.baselineRegressionTolerancePct`，正容差时附带上述 50 ms 噪声底与中位数约束）。已提交基线是在共享 Windows
   主机上从干净提交 `15a23d2`（#406/R446 重采 84 行，含 `repo.cleanup`）以框架默认 `--reps 15 --warmup 2` 测得，而不是在安静实验室里测得；#347 框架是测量的预言机。精确 SLO
   跟踪属于基准报告以及噪声受控或定时的精度基准，绝不属于单次嘈杂共享 runner 的 p99。`perf:gate` 只检查粗粒度
   上限与基线回归规则，**不**强制执行 300 ms 的 Phase-1 目标或 1000 ms 的同步目标。
3. **异步准入** 仍由 ADR 0013 的门禁管理，本任务不改动：同步 p95 > 120 秒，或超过 5% 的调用接近其声明截止时间，
   或超过 10% 的合并中 git 互斥锁等待 > 60 秒；并且只在优化档案、残余下界论证与独立 `fully-optimized` 裁定之后。
   这些数字是该门禁的策略阈值，不是 `perf` 键；满足 `perf` SLO 也绝不会让工具获得异步准入。

### 双轨门禁、基线与豁免

`node scripts/perf-gate.mjs --report <report.json>` 将完整框架报告与已提交基线 `scripts/perf-baseline.json`
（schema `dsh-tower.bench-tools.baseline` v1，由
`node scripts/bench-tools.mjs --reps 15 --warmup 2 --baseline scripts/perf-baseline.json` 生成）比较。
它从 schema 默认值与仓库层 `<git-common-dir>/dsh-tower/config.json`（存在时）叠加解析 `perf` 小节
（`resolveTowerConfig`），与 Tower 解析其他仓库级调优的方式一致；没有仓库配置文件时采用 schema 默认值，无效的仓库层
（包括显式写为 `null` 的阈值）是显式错误，绝不静默回退默认值。通过时退出码为 `0`，失败或输入无效时为 `1`，并打印简洁的 `perf gate:`
行；`--json` 输出机器可读结果。实测 p99 > `perf.ciCoarseCeilingMs` 时该行触发**绝对上限**违规；实测 p99 与中位数
都超过上面定义的允许值（正容差时须同时超过相对余量 `perf.baselineRegressionTolerancePct` 与 50 ms 噪声底；容差为 `0`
时 p99 任何增长都违规且不应用中位数约束）时触发**基线回归**违规；只有 p99 越界而中位数仍在余量内的行会通过并记一条
被忽略的 `[tail-spike]` 提示。失败信息会给出工具、视图（如有）、
fixture、variant、实测与基线 p99、容差、计算出的回归百分比、生效的噪声底、允许的 p99 以及同样四个中位数字段。两类违规独立判定，同一行可以同时触发两类。报告、基线或豁免文件缺失/格式错误、
行集合不匹配、schema 或版本不符、重复或缺少行，以及与基线不同的测量配置，都是显式错误，绝不会静默通过。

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
