# 工具参考

[English](../../reference/tools.md) | **简体中文**

3.0.0 契约（ADR 0026，#358）最多 3 个工具：`tower_script`、仅塔可用的直接工具
`tower_mode`，以及仅在可选 `tower-hmr` 组件行开启时注册的直接工具 `tower_reload`。旧的
`tower_*` 模型工具已全部移除，没有兼容别名，也没有 `tower_wait`、轮询或订阅接口。完整方法、
ACL、所有权与输入由 [tower-script.generated.md](../../reference/tower-script.generated.md) 生成列出，英文详版见
[tools.md](../../reference/tools.md)。

## 宿主下限与隔离

DSH **`0.3.0-rc.2` 或更新**且组合提供 `ctx.ptcRuntime` 是硬性下限（已安装验证版本为
`0.4.0-rc.1`）。启动插件和 `tower.repo.doctor()` 都会检查该服务；缺失或不支持时启动以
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

### 通过 `tower_script` 访问的只读 inspect 视图（#420）

`tower_inspect` 由宿主作为只读 inspect 投影在内部收集，在 3.0 中不是模型可见工具。`INSPECT_VIEWS`（`domain/vocabulary.js`）中声明的每个视图都可通过下列至少一个已注册的 `tower_script` 只读方法从生产调用方到达。路由由单一 `FACADE_ACL` 矩阵、其真实的 `toLegacyArgs` 到内部 `tower_inspect` 处理器（`resolveAs: "tower_inspect"`）的转换以及该处理器真实的 runner 表推导。下列只读方法全部使用 ACL 访问类 `read`、角色 `ALL`（tower、worker、reviewer、survey、survey-sandbox），并仍受各处理器的所有权与参与者检查约束。

| 声明视图 | 生产 `tower_script` 方法 | ACL 访问 / 角色 | 读取关注点 |
|---|---|---|---|
| `status` | `repo.status`、`repo.gate`、`mission.list`、`mission.get` | `read` / 全部角色 | 仪表盘、mission 列表或详情、合并门禁摘要 |
| `roster` | `agent.roster`、`agent.get` | `read` / 全部角色 | 含实时活动的 roster、单个 agent 的有界活动 |
| `diff` | `mission.diff` | `read` / 全部角色 | 有界 mission 分支补丁或文件统计 |
| `preflight` | `mission.preflight` | `read` / 全部角色 | 合并门禁摘要与有序 blocker 计划 |
| `findings` | `mission.findings` | `read` / 全部角色 | mission 上记录的 review findings |
| `doctor` | `repo.doctor` | `read` / 全部角色 | 只读健康契约 |
| `cleanup` | `repo.cleanup` | `read` / 全部角色 | 只读清理报告（设置、库存、建议、计划、活动） |

生产表面契约（`domain/facade/input.js` 中的 `inspectViewSurface`，由 `tests/inspect-view-reachability.test.mjs` 覆盖）会在已声明视图失去 ACL 行、`toLegacyArgs` 转换或 inspect runner 时 fail closed。已声明视图只有通过 `domain/vocabulary.js` 中显式的 `INTERNAL_ONLY_INSPECT_VIEWS` 声明才能豁免模型可见表面；每个条目必须命名一个已声明视图并给出非空理由，可达、未知、重复或无理由的条目都会失败。目前没有已声明视图是内部专用的。基准覆盖（`scripts/bench/report.mjs` 与 `scripts/bench/runner.mjs`）要求每个已声明视图都有一条经由真实生产路由的 `tower_script` 实测行；其 N/A 表只覆盖未声明的旧名称（如 `plan`），绝不能让已声明视图获得豁免。

投影范围：唯一面向 CLI 的视图账目是上述开发者基准覆盖；DSH Go 原生只读卡片是工具级的（单个通用 `tower_script` 摘要卡片，不是按视图渲染器），`domain/dsh-go-card-view.js` 导出的共享校验集合由 `INSPECT_VIEWS` 派生，并不宣称是独立目录。

### 只读清理报告（`tower.repo.cleanup({})`，#406/#407/#408/#409/#410/#411/#412）

在 `tower_script` 内，`await tower.repo.cleanup({})` 是清理报告的生产只读门面方法（#406 基线 + #407 已合并主工作树 A/B 计划 + #408 有界真实活动窗口 + #409 已结束 survey 沙箱 C 计划/活动 + #410 已合并 mission 的 review checkout D 计划/活动 + #411 生效根目录遗留壳 F 计划/活动 + #412 abandoned A/B/D 的显式 `includeAbandoned` opt-in 计划/活动，父规格 #403）。任务导向的默认值、升级警告与安全边界说明见[自动清理指南](../guide/automatic-cleanup.md)。它对全部五种角色可用，ACL 访问类为 `read`、所有权为 `all roles`、不默认异步、无人类门禁；不需要任何写能力，也不在工具的生产表面上新增模型可见工具、CLI、配置键或 UI 卡片/徽标。该方法通过单一门面 ACL/dispatcher 映射到内部 `tower_inspect` 的 `cleanup` 投影视图（第七个已注册读关注点），因此沿用其 `readOnly` 元数据与生成绑定。输入严格为空对象 `{}`（或无参数）：`enabled`、`view` 或任何其他键都会在处理器之前以 `invalid-argument` 拒绝，读取报告不可按次覆盖。视图处理器自身绝不写 state 或 activity、不增加 revision、不改 Git 或文件、不设定定时器、不获取锁、不调用清理器或自动运行时；用于清洁度检查的 `git status` 带 `--no-optional-locks`，不会刷新索引；活动窗口只做一次有界只读 `readActivityTail`。`plan.readOnly: true` 以及没有任何 executable/removable 标记明确表示报告只预览决定并展示独立默认开启的 Host 运行时已经追加的真实结果。

该方法返回 `{ view: "cleanup", settings, inventory, advisory, plan, activity }`：

- `settings` —— 经代码默认值 < profile < 仓库配置分层后实际生效的五个 `worktrees.autoCleanup` 布尔值：`enabled`（代码默认 `true`）、`includeAbandoned`（`false`）、`includeSandboxes`（`true`）、`includeReviewCheckouts`（`true`）、`includeLeftovers`（`true`）。profile 或仓库配置设置的生效 `false` 会如实报告为 `false`，绝不用代码默认值覆盖。
- `inventory` —— 仅由 state 得出、独立于所有开关的剩余库存：`worktrees`（有真值 `worktree` 且无 `worktreeRemovedAt` 的 mission）、`sandboxes`（有非空 `sandbox` 记录且无 `sandboxRemovedAt` 的 mission）与 `reviewCheckouts`（带非空 `reviewCheckout` 的 roster 行，通过 `missionId` 归属）。每组形状为 `{ count, byStatus }`：每个 mission 状态初始为 0；没有匹配当前 mission 的 roster review checkout 归入显式的 `unlinked` 分组；`count` 始终等于 `byStatus` 各项之和。空 state 如实返回 0。
- `advisory` —— E 类 advisory 证据 `{ category: "E", available, reason, root, count, items }`，列出在生效工作树根目录内真正被 Git 注册、但当前 state 既未记录也未预留的工作树。`root` 是生效的工作树根目录。证据可用时 `reason` 为 `null`、`count` 为 `items.length`；每项为 `{ name, path, branch, head, reason: "unrecorded-worktree" }`（`name` 为 Git 报告的分支名，detached checkout 则为目录基名；Git 未报告时 `branch` 与 `head` 为 `null`）。这些行只是事实性 advisory 身份，不含 action、可执行/可删除标记或候选决定。主 checkout、根目录外的 checkout、被 state 引用的 checkout（仍记录的主工作树/sandbox 与 roster 的 `reviewCheckout` 路径）以及为进行中 provision 预留的路径都不是 E；未被 Git 注册的目录不是 E，未记录的已注册工作树绝不当成可删除的 F 遗留目录（只作为 `registered-worktree` 的保留 F 行出现）。
- `plan` —— 针对仍记录的主工作树（A/B：merged，或仅经显式 opt-in 且通过 liveness 门槛的 abandoned）、仍记录的已结束 survey 沙箱（C）、仍记录的 roster review checkout（D：merged，或仅经显式 opt-in、通过 liveness 门槛且 `includeReviewCheckouts` 生效的 abandoned）与生效根目录直接子目录遗留壳（F）的 #407/#409/#410/#411/#412 纯只读决定模型：`{ category: "cleanup", readOnly: true, decisions, aggregates }`。它与自动运行时在变更前使用的是同一条纯规则；计划自身只预览。`decisions` 含 `category:"worktree"` 的 A/B 行、`category:"sandbox"` 的 C 行、按 roster 顺序的 `category:"review-checkout"` D 行，以及按观察顺序、针对生效根目录已观察到的直接真实子目录的 `category:"leftover"` F 行（`missionId:null`）；E 仍只作为 `advisory`，而 abandoned A/B/D 行也出现在同一 `plan.decisions` 与聚合中：`includeAbandoned:false`（默认）时原本安全且 liveness 合格的 abandoned 行保留 `status-not-merged`；`includeAbandoned:true`（且 `enabled:true`，D 还需 `includeReviewCheckouts`）时只有通过全部安全检查与既有 liveness 门槛才变为 `remove`/`reconcile`。视图绝不执行计划中的 `remove`/`reconcile`。C 类在 Host 提供只读能力时通过该能力观察 liveness，自身不写任何东西也不加锁。D 类读取 roster checkout 的新鲜位置事实，且仅对 abandoned mission 追加同一只读 liveness 观察；它绝不读取清洁度/HEAD，允许 dirty/detached 可丢弃 checkout。F 类只做只读根目录枚举与 lstat/规范目标身份探测（绝不递归链接或嵌套目录、绝不删除），对根目录普通文件或根处符号链接不产生候选行。
- `activity` —— #408/#409/#410/#411/#412 有界近期真实清理活动窗口 `{ available, reason, tailLimit, inspected, truncated, events, totals, branches, byCategory }`。`tailLimit` 为固定窗口（`200` 条 activity 行），`inspected` 为从有界尾部实际读取的行数（至多 `tailLimit + 1`，多读一条用来证明窗口之前是否还有更早历史）；`truncated` 在窗口之前确有更早行时为 `true`，整个可读尾部都装入窗口时为 `false`，尾部不可读时为 `null`。`events` 只包含窗口内按时间顺序的真实 `type:"cleanup"` 行，投影为 `{ at, type:"cleanup", text, category, missionId?, path?, outcome, reason?, error?, branch? }`：`category` 对 A/B 行为 `"worktree"`，对 C 行为 `"sandbox"`，对 D 行为 `"review-checkout"`，对 F 行为 `"leftover"`（F 行不带 `missionId`）；`outcome` 为 `removed`（真实 A worktree、C sandbox、D review checkout 或 F 遗留壳删除）、`reconciled`（经证明缺失的 B/C 记录或 D roster checkout 在未重复删除的情况下补偿；D 清除 roster `reviewCheckout` 字段且不写移除 stamp；F 绝不产生）或 `failed`（真实物理尝试失败或部分失败且不写 state；F 仅在实际尝试了破坏性调用且失败/被拒绝时记录）；`reason` 是稳定失败码（如 `removal-refused`、`removal-failed`、`removal-already-gone`；F 物理失败/部分失败使用 `removal-failed`），`error` 为有界原始诊断文本；`branch` 只出现在真实 A/B worktree 成功行上，为 `{ name, outcome: "deleted" | "retained", error? }`（sandbox、review-checkout、leftover 与失败行绝不带）。`totals` 统计窗口内的 `{ removed, reconciled, failed }`，`branches` 统计 `{ deleted, retained }`，`byCategory` 对 `{ worktree, sandbox, "review-checkout", leftover }` 每个类别零初始化 `{ removed, reconciled, failed }`；它们只是可见窗口聚合，绝不充当全生命周期保证。窗口之前的旧事件不会被推测为近期成功或失败。仅保留、禁用轮次或纯拒绝不追加活动行，因此不会出现在这里。尾部不可读时返回 `available:false`、`reason:"activity-tail-unavailable"`、`truncated:null` 以及空 events/totals，不推测历史也不改任何东西。

#### 逐项决定

`plan.decisions` 按 state 顺序对每个适用记录返回一行：对每个仍有真值 `worktree` 且无 `worktreeRemovedAt` 的 mission 返回 `category:"worktree"` 行（已补记移除或无 worktree 的记录不出现），并对每个仍记录非空真值 `sandbox` 且无 `sandboxRemovedAt` 的 `kind:"survey"` mission 返回 `category:"sandbox"` 行（畸形非字符串值仍作为 `path:null` 的保留行）；此外在 mission 行之后按 roster 顺序，为每个仍记录非空真值 `reviewCheckout` 的 roster 条目返回 `category:"review-checkout"` 行（畸形非字符串值仍作为 `path:null` 的保留行）。最后在 D 行之后按观察顺序，为生效工作树根目录下每个已观察到的直接真实子目录返回 `category:"leftover"` 行（绝不包含根目录自身、根目录普通文件或根处符号链接），`missionId:null`，`path` 是归一化后的配置根直接子路径。每行形状为 `{ category, missionId, path, action, reason, advisories }`：`path` 是归一化后的记录/直接子路径（仅畸形且没有可用路径字符串的记录为 `null`），只表示身份，不证明规范真实位置；`action` 为 `remove`（已证明的活 A worktree、C sandbox、D review checkout 或合格 F 遗留壳）、`reconcile`（已证明消失的 B/C 记录或 D review checkout；绝不用于 F）或 `keep`；`reason` 是一个稳定机器值；`advisories` 为数组，与 action/reason 严格分离。行内绝不带 `executable` 或 `removable` 标记。`category:"worktree"` 且 `mission.status === "merged"` 的记录进入下文 merged A/B 规则；非 survey 且 `mission.status === "abandoned"` 的记录则进入下文 #412 abandoned opt-in 规则，因此即使 opt-in 关闭，真实的安全/危险理由与 liveness 门槛仍如实显示；其他非 merged 活 worktree 记录（`planned`、`active`、`completed`、`blocked`、`paused`）一律 `keep` 且理由为 `status-not-merged`。survey mission 即使被畸形 state 同时写有 worktree/merged 状态也绝不进入 A/B 授权；D 规则绝不适用于 C mission。E 只作为 advisory。

Merged 记录按以下稳定优先级评估：

1. **记录与所有权。** 畸形记录（非对象、`path` 缺失/相对/非绝对、`branch` 缺失/空白、非空 `realPath` 非法）为 `keep ownership-unclear`。state 对每条活 worktree、每个非空记录 sandbox 与每条 roster `reviewCheckout` 声明其归一化路径所有权；只要任何*其他*声明（其他 mission 的活 worktree 的归一化路径或规范真实位置、其他 mission 的 sandbox、roster checkout，或候选自己的其他声明）和/或 `reservedCheckoutPaths` 为进行中 provision 预留的路径命中记录路径或其规范真实位置，该行即为 `keep ownership-unclear`。记录路径是 symlink/junction、同一真实目标出现重复注册条目，或记录 `realPath` 与规范目标/预期规范位置不一致，也为 `keep ownership-unclear`。未记录的已注册工作树只出现在 E 类 advisory，绝不成为候选。
2. **根目录与位置。** 位置比较基于规范化真实位置与生效工作树根目录的规范 `realpath`，不使用字符串前缀、基名或词法 `..` 归一化。根目录无法被证明为可规范的目录时为 `keep root-unavailable`。已存在目录的规范真实目标不在规范根目录严格之内（包括 symlink 逃逸或共享前缀的兄弟目录）为 `keep path-outside-root`；缺失目标由最近已存在祖先推导出的预期规范位置在规范根目录之外时同为 `keep path-outside-root`。目录/规范化事实不可读（权限或其他非 ENOENT 失败、能力不可用）为 `keep directory-unavailable`；已存在但不是目录的路径为 `keep not-registered`。
3. **B 类（目录已消失）。** 只有经 `lstat` ENOENT 证明的真实缺失才符合。记录合法、规范根目录可用、预期规范位置在根内、所有权明确且 Git 清单观察可用时，若生效 `enabled` 为 true，则以理由 `eligible` 给出预览动作 `reconcile`；若为 false，则 `keep` 且理由 `auto-cleanup-disabled`。B 不需要逐条注册匹配、清洁度或 HEAD 探测；但只要唯一的 Git 清单观察本身不可用（`git-unavailable`、`git-timeout`、`worktree-list-failed` 或 `cancelled`），整个 merged 片（含 B）都以该显式不可用理由保留，绝不把 `remove`/`reconcile` 报告为事实。已存在但未注册的目录绝不被当作已消失的 B。
4. **A 类注册。** 已存在目录必须正是本记录在 Git 注册的 worktree：一次新鲜的 `git worktree list` 中恰有一个条目的规范路径（陈旧条目则归一化路径）等于候选的规范真实目标，且其附加分支等于记录的 `branch`。清单不可用/失败时按 `git-unavailable`、`git-timeout`、`cancelled` 或 `worktree-list-failed` 保留；没有匹配条目、分支不同或 detached 注册为 `keep not-registered`。
5. **A 类清洁度。** 只有确认干净的活 worktree 才可清。dirty 为 `keep dirty`。清洁度/Git 探测不可读时为 `keep cleanliness-unavailable`（或稳定的探测理由 `git-timeout`、`git-unavailable`、`cancelled`），绝不视为可清。
6. **A 类期望合并 tip。** 期望 tip 只来自可信的持久记录证据：
   - *Forge/PR 落地* —— 任何带 `landing:"pr"`、`pr` 记录或非空 `landingOrigin` 的记录都必须是完整、一致的合并观察：`landingOrigin` 为 `pr-tower` 或 `pr-external`，`landing` 为 `"pr"`，`pr.state` 为 `"merged"`，`pr.stale` 缺失或为 null，`pr.headSha` 与 `pr.mergedCommit` 都是完整小写 40 位十六进制提交，且 `mission.mergedCommit` 等于 `pr.mergedCommit`。期望 worktree tip 恰为记录观察中的 `pr.headSha`。Tower 绝不查询当前远端 head 或无关 ref；PR/来源记录畸形、过期、仍 open 或缺失时绝不回退到本地 merge 猜测，统一保留为 `keep merge-evidence-missing`。
   - *本地分支合并* —— 只有没有任何 PR 声明的记录（`landing` 缺失或 `"branch"`，无 `pr`、无 `landingOrigin`）才可从 Git 推导分支 tip：记录的 `mission.mergedCommit` 必须是完整 40 位十六进制提交，其只读读取的提交父关系恰为两个不同的完整 40 位十六进制 SHA，且记录的 `worktree.baseCommit` 被证明位于第一父提交的基线上（等于第一父或经只读 `merge-base --is-ancestor` 为祖先）。期望 tip 是第二父提交。squash、rebase、cherry-pick、fast-forward/线性或根提交的单父历史、没有双父合并提交的普通后代/祖先拓扑、父/基线事实不可读、两个父相同或基线不匹配，都保留 `merge-evidence-missing`；绝不用祖先关系授权。
7. **A 类实际 HEAD。** 实际 worktree HEAD 必须可读为完整 40 位十六进制提交。缺失/不可读/畸形的 HEAD 保留 `merge-evidence-missing`；可读但与期望 tip 不等的 HEAD 保留 `head-moved`。HEAD 相等且此前所有安全事实成立时，若生效 `enabled` 为 true，则预览动作为 `remove`、理由 `eligible`；若为 false，则为 `keep`、理由 `auto-cleanup-disabled`。

**Abandoned opt-in A/B/D（#412）。** `abandoned` 的 A/B/D 行只在共享的 state 侧所有权/位置检查（以及 D 的 active/reserved 条目检查）之后评估，因此默认 `includeAbandoned:false` 绝不掩盖危险理由。liveness 门槛复用既有只读规则：mission 下所有非终态 roster 行都必须被证明 `gone`；终态行无关，没有这类行不构成阻碍。规范化 `live`、`quiet` 或 `unknown`（包括 catalog 权威读取下的 quiet/可恢复 attempt）保留 `live-owner`；缺失、不可读、非权威或未知 catalog 保留 `liveness-unavailable`，绝不当作 gone。
- **abandoned A：** 位于规范目标、记录分支上的已注册主工作树，所有权/root 成立且确认 clean。不要求 HEAD 等于 merged tip，也不要求任何合并证据；dirty 保留 `dirty`，绝不强制删除。开关放行时动作为 `remove`（`eligible`），只尝试安全 `git branch -d`（拒绝/失败保留分支并附有界错误，顶层结果仍为 `removed`）；成功写入 `worktreeRemovedAt` 并追加一条 `category:"worktree"` 的 `removed` 活动。
- **abandoned B：** 记录的缺失主工作树经 `lstat` 证明 ENOENT、所有权/root 成立且目录观察可读；不要求逐记录注册匹配、清洁度、HEAD，也绝不重建目录。开关放行时动作为 `reconcile`（`eligible`），同样只尝试安全分支删除，成功写入 `worktreeRemovedAt` 并追加一条 `reconciled` 的 `category:"worktree"` 活动。
- **abandoned D：** roster 条目仍记录 `reviewCheckout`、条目是已知非活跃状态（绝不是 active/reserved）、所属 mission 唯一且 abandoned、所有权/root/规范预留检查与 liveness 门槛均通过；dirty/detached 事实从不参与判断。除 `includeAbandoned:true` 外还要求 `includeReviewCheckouts:true`。开关放行时活注册目录为 `remove`、经证明缺失目录为 `reconcile`（`eligible`）；成功只清除该所属 roster 条目的 `reviewCheckout`（保留 `reviewCommit` 与其他所有字段），追加一条 `removed`/`reconciled` 的 `category:"review-checkout"` 活动，不删除任何分支。
- **abandoned 开关优先级：** 只有全部安全与 liveness 检查通过后，生效 `enabled === false` 才给出 `auto-cleanup-disabled`（总开关优先）；否则 `includeAbandoned !== true` 给出 `status-not-merged`；否则对 D 而言 `includeReviewCheckouts === false` 给出 `category-disabled`；否则动作为 `eligible`。disabled 或 opt-out 理由绝不掩盖安全或 liveness 保留理由，纯保留不写 state 也不追加活动。C 类 survey sandbox（completed 或 abandoned）只受 `includeSandboxes` 控制，F 遗留壳只受 `includeLeftovers` 控制，二者从不读取 `includeAbandoned`。

**C 类（已结束 survey 沙箱）。** 仅 `mission.kind === "survey"` 且仍记录 `sandbox`、无 `sandboxRemovedAt` 的记录产生 `sandbox` 行；绝不要求 `merged`、干净 checkout、HEAD/合并 tip 证据或 `includeAbandoned`。稳定优先级如下：

1. **取消的观察。** 读取被取消时每一 C 行都是 `keep cancelled` 且无 advisory。
2. **已结束 survey。** 只有 `completed` 或 `abandoned` 继续。仍可用的 survey（`planned`、`active`、`blocked`、`paused`）一律 `keep survey-not-finished`，即使开关关闭也不是 disabled 占位（状态原因如实保留）。
3. **记录与所有权。** 畸形/相对/非字符串 `sandbox` 为 `keep ownership-unclear`（无可用路径时 `path:null`）。记录路径被其他 state 声明（其他 mission 的活 worktree、其他 sandbox、roster `reviewCheckout`）或进行中 provision 预留，或规范根目录不可用（`root-unavailable`），均保留 ownership-unclear/root-unavailable。
4. **新鲜位置与真实所有权。** 位置缺失或不可读为 `directory-unavailable`；symlink/junction 或已存在非目录为 `ownership-unclear`。规范真实目标（或经 `lstat` ENOENT 证明缺失后由最近已存在祖先推导的预期规范位置）必须严格位于规范工作树根目录内，否则 `path-outside-root`。规范目标被其他 state 声明或预留、两个 sandbox 共享同一真实目标、或与活 worktree 规范目标冲突，均为 `ownership-unclear`。
5. **既有 liveness。** 通过既有 Host liveness 规则读取并归一化为 `gone`、`live`/`quiet` 或 `unavailable`。任何 live owner 都不授权 C：`live` 或 `quiet`（包括权威目录读数下未决/可丢弃 attempt）为 `keep live-owner`；目录缺失、不可读或 unknown 为 `keep liveness-unavailable`，即使 roster 行刚刚写入。没有非 inactive roster 行视为 `gone`。这是安全保留，开关关闭时仍如实报告。
6. **注册与开关优先级。** 已证明缺失的目录不需要逐记录注册；Git 清单不可用时以显式清单理由保留，可用时为 `reconcile`（开关允许则 `eligible`）。已存在的活 sandbox 必须是规范真实目标对应的实际 Git 注册 worktree（detached 或其他均可，不检查分支或清洁度；物理删除与注册比较使用规范真实目标，绝不误把别名当 already-gone）；清单不可用保留显式 Git 理由，无匹配条目 `not-registered`，重复条目 `ownership-unclear`。只有全部安全事实通过后：生效 `enabled === false` 返回 `keep auto-cleanup-disabled`（总开关优先），否则 `includeSandboxes === false` 返回 `keep category-disabled`，否则动作可执行（活注册 checkout 为 `remove`，缺失目录为 `reconcile`）且理由 `eligible`。disabled 理由绝不掩盖安全失败；保留不写 state 也不追加活动。

**D 类（已合并或经显式 opt-in 的 abandoned roster review checkout，#410/#412）。** 只有仍记录非空 `reviewCheckout` 的 roster 条目才产生 `review-checkout` 行。它绝不适用于 survey `sandbox` 行，也绝不要求干净工作树或附着 HEAD/分支；merged mission 不读取 liveness 且忽略 `includeAbandoned`，abandoned mission 遵循上文 #412 opt-in 段（liveness 门槛 + `includeAbandoned:true` 且 `includeReviewCheckouts`）。其稳定优先级为：

1. **取消的观察。** 取消读取时每个 D 行保留为 `keep cancelled`，无 advisory。
2. **Roster 条目状态。** 状态为 `active` 的行保留 `review-checkout-active`；状态为 `reserved`（进行中的 spawn 预留）的行保留 `active-reservation`。未知或缺失的 roster 状态无法证明审查者已结束，保留为 `ownership-unclear`。这些安全保留无论开关如何都保持真实理由。
3. **所属 mission。** 条目的 `missionId` 必须唯一对应一个当前 mission（缺失/未关联/空/重复 mission id 都是 `keep ownership-unclear`）。`merged` mission 按 merged 规则继续；`abandoned` mission 通过 #412 的安全/liveness/opt-in 规则评估（因此默认 `includeAbandoned:false` 时原本合格的 abandoned 行保留 `status-not-merged`）；其他状态（`planned`、`active`、`completed`、`blocked`、`paused`）均为 `keep status-not-merged`。其余 roster 状态必须是已知非活跃状态（`retired`、`failed`、`interrupted`、`missing`、`stale`、`inactive`）。
4. **记录、声明、预留与根目录。** 畸形/相对/非字符串 `reviewCheckout` 保留为 `keep ownership-unclear`（不可用时 `path:null`）。其他 state 对记录路径的声明（活 worktree、sandbox 或另一 roster `reviewCheckout`）、记录路径上的 provision 预留、或无法证明的规范根目录都会保留该行（`ownership-unclear`、`active-reservation` 或 `root-unavailable`）。记录词法路径绝不当作规范目标的证明。对 abandoned mission，这里在位置证据之前先评估 #412 liveness 门槛：非终态 roster 行必须被证明 `gone`；`live`/`quiet`/`unknown` 保留 `live-owner`，缺失/不可读/非权威 catalog 保留 `liveness-unavailable`。
5. **新鲜位置与规范所有权。** 位置缺失/不可读为 `directory-unavailable`；symlink/junction 重定向或已存在非目录路径为 `ownership-unclear`。规范真实目标（或在 lstat 证明 ENOENT 时由最近存在祖先推导的预期规范位置）必须严格位于规范工作树根目录内，否则 `path-outside-root`。该规范目标上的预约为 `active-reservation`。目标上的其他 state 声明、与活/预期 worktree 或 sandbox 记录的规范目标冲突、两个 roster review checkout 解析到同一真实目标，全部 `ownership-unclear`（冲突的 D 行都保留）。
6. **注册与开关优先级。** 活目录与经证明缺失的目录都要求可用的新鲜 `git worktree list` 观察；不可用/超时/取消/畸形清单保留显式理由 `git-unavailable`、`git-timeout`、`cancelled` 或 `worktree-list-failed`。活 checkout 必须是该规范真实目标上唯一的 Git 注册 worktree（detached 或附着均可，不检查分支；零匹配为 `not-registered`，重复匹配为 `ownership-unclear`）。dirty 文件与 detached HEAD 绝不阻止回收。只有全部安全与 liveness 检查通过后：生效 `enabled === false` 给出 `keep auto-cleanup-disabled`（总开关优先），否则对 abandoned mission 而言 `includeAbandoned !== true` 给出 `keep status-not-merged`，否则 `includeReviewCheckouts === false` 给出 `keep category-disabled`，否则动作为可执行：活注册目录为 `remove`（#405 无锁 helper 也会移除经证明为空的残留目录壳），经证明缺失的目录为 `reconcile`，理由均为 `eligible`。disabled 理由绝不掩盖安全失败；保留不写 state、不追加 activity。

**F 类（根目录遗留壳，#411）。** 对生效工作树根目录下每个已观察到的直接真实子目录产生 `leftover` 行。根目录自身、根目录普通文件、根处符号链接以及嵌套/根外路径绝不是 F 候选。F 不挂靠 mission：绝不要求 `merged`、任何 mission 状态、清洁度、HEAD 或 liveness，并忽略 `includeAbandoned`。其稳定优先级为：

1. **取消或不可读观察。** 若取消前已采集到 F 条目，每个已观察 F 行保留为 `keep cancelled` 且无 advisory；根扫描不可用/被取消时不提供候选，而 state 库存与 E advisory 仍可见。直接子项 lstat 未知为 `keep leftover-unknown-entry`；已观察到目录但规范路径无法证明为 `keep directory-unavailable`。
2. **根与直接子成员关系。** 规范根目录不可用为 `keep root-unavailable`。候选规范真实目标必须是规范根目录的直接子项（`dirname(canonicalTarget)` 等于规范根目录），绝不能是根自身或嵌套/根外位置（`path-outside-root`）。配置根与规范根的 alias 拼写会展开比较。目录枚举或规范化不可用为 `keep directory-unavailable`。
3. **state 声明与预留。** 若任何 state 声明（无 `worktreeRemovedAt` 的活 worktree、非空记录 sandbox 或 roster `reviewCheckout`）命中候选路径或其 alias 拼写，保留 `state-referenced`；命中进行中 provision 预留则保留 `active-reservation`。这些安全保留无论开关如何都保持真实理由。
4. **Git 注册。** 两种形态都要求可用的新鲜 `git worktree list` 观察；不可用/超时/取消/畸形清单保留显式 `git-unavailable`、`git-timeout`、`cancelled` 或 `worktree-list-failed`。任何规范或归一化路径命中候选的注册均为 `keep registered-worktree`，包括未记录而只作 advisory 的 E 孤儿。注册绝不是 F 的授权。
5. **内容形态。** 子项列表不可读保留 `directory-unavailable`。零个子项是完全空壳，安全。非空壳只有在每个直接条目都是 `<shell>/node_modules` 的符号链接/junction，且恰好由一条属于该确切 worktree 壳的 Tower `worktree.nodeModulesLink` 记录登记、记录目标为绝对基线路径、解析到真实目录且规范目标身份等于记录基线目标的规范身份时才安全。其他任何内容都以排序后的首个阻塞原因保留整壳：真实普通文件/其他条目为 `leftover-file`；真实或嵌套目录为 `leftover-directory`，绝不遍历；无 Tower 登记的链接为 `leftover-unregistered-link`；重复/歧义登记为 `ownership-unclear`；解析到非目录目标为 `leftover-link-not-directory`；失效或目标不可解析为 `leftover-link-unresolvable`；记录的基线目标证据不可用为 `leftover-link-unverifiable`；已解析目录目标的规范身份与记录基线目标不同（改指/变化链接）为 `leftover-link-mismatch`；未知/缺失子项为 `leftover-unknown-entry`。未知、混合或部分内容总是整壳保留；视图绝不跟随链接删除。
6. **开关优先级。** 只有全部安全检查通过后：生效 `enabled === false` 给出 `keep auto-cleanup-disabled`（总开关优先），否则 `includeLeftovers === false` 给出 `keep category-disabled`，否则动作 `remove`、理由 `eligible`。disabled 理由绝不掩盖 `leftover-file`、`leftover-unregistered-link`、`leftover-link-mismatch`、`leftover-link-unresolvable`、`registered-worktree`、`state-referenced`、`active-reservation` 等危险理由。保留的 F 行不写 state、不追加活动。

**生效 enabled 优先级。** 只有当上述安全检查本会授权 `remove`（活 A、C、D 或 F）或 `reconcile`（缺失 B、C 或 D；绝不用于 F）且生效 `settings.enabled === false` 时才返回 `auto-cleanup-disabled`；对于 C/D/F，在 `enabled:true` 但 `includeSandboxes:false`/`includeReviewCheckouts:false`/`includeLeftovers:false` 时，原本合格的决定由各自类别开关返回 `category-disabled`。安全检查拒绝始终保留真实理由（`dirty`、`head-moved`、`merge-evidence-missing`、`survey-not-finished`、`live-owner`、`liveness-unavailable`、`review-checkout-active`、`active-reservation`、`state-referenced`、`registered-worktree`、`leftover-*` 理由、`not-registered`、`path-outside-root`、`ownership-unclear`、显式不可用理由），绝不仅被掩盖为 disabled。`includeAbandoned` 默认 `false`，只控制原本合格的 abandoned A/B/D 行：`enabled:true` 且 `includeAbandoned:true` 时这些行可变为 `eligible`（D 还需 `includeReviewCheckouts:true`）；`includeAbandoned:false` 保留 `status-not-merged`；总开关 `enabled:false` 保留 `auto-cleanup-disabled`；C 与 F 从不读取它。`includeLeftovers` 不关闭也不开启 A/B/C/D 决定。`includeSandboxes` 只关闭原本合格的 C，`includeReviewCheckouts` 只关闭原本合格的 D，`includeLeftovers` 只关闭原本合格的 F；都不影响 A/B 或另一类别。`enabled:false`（或类别开关/abandoned opt-in 关闭）时 `inventory`、`advisory`、`status-not-merged` 行及其 `landed-unrecorded` advisory、非终态 `survey-not-finished` 行、F 行及真实安全保留仍独立可见；自动运行时对 disabled 项不加锁、不写 state/activity、不删除任何对象，显式手动 teardown 与手动 review 清理保持不变。

**`landed-unrecorded` advisory。** 当既有只读落地观察证明某个被保留的非 merged 活记录的分支工作已经在记录的 base 中——分支 tip 是 base tip 的祖先，或每个分支提交在 base 中都有等价补丁（只读 `git rev-list`/`git cherry`；分支 tip 恰等于 base tip 属于“没有待落地内容”，不算已落地）——该行得到 `advisories: ["landed-unrecorded"]`。若无法建立该观察（Git/base/分支不可读、探测失败或读取被取消），就省略 advisory，该行仍保留 `status-not-merged`。advisory 永不可执行、不改 state 状态、绝不补写 `merged`。E 类 `unrecorded-worktree` 仍是独立的纯事实 advisory 行，没有 action。

**不可用证据。** Git/清单失败绝不清空库存或把未知当作可删，Git 不可用结果绝不把 `remove` 或 `reconcile` 报告为事实：`git worktree list` 失败、超时或清单格式错误时，返回 `advisory: { category: "E", available: false, reason, root, count: null, items: [] }`，并把每个 merged 行（活 A 与缺失 B；在更早的所有权/位置/根目录风险之后）以对应显式理由 `git-unavailable`、`git-timeout` 或 `worktree-list-failed` 保留；注册已通过的 A 行后续探测失败还可保留 `cleanliness-unavailable` 或 `merge-evidence-missing`。取消的观察（调用方 signal 中止或清单读取报告 `cancelled`）让每一行 plan 决定（含非 merged 行）都为 `keep`、理由 `cancelled` 且无 advisory。错误原文和错误中的绝对路径不会复制进视图。由 state 得出的 `settings` 与 `inventory` 保持精确可见；失败探测不改变任何 state、activity、Git 或文件系统字节。

#### 聚合与稳定词汇

`plan.aggregates` 为 `{ total, byCategory, byAction, byReason, byAdvisory }`。`total` 等于 `decisions.length`、`byCategory` 之和、`byAction` 之和与 `byReason` 之和。`byCategory` 对 `{ worktree, sandbox, "review-checkout", leftover }` 零初始化并按决定类别计数（A/B 归 `worktree`，C 归 `sandbox`，D 归 `review-checkout`，F 归 `leftover`）。`byAction` 初始化为 `{ remove, reconcile, keep }` 全零；`byReason` 对下列全部稳定理由初始化为零；`byAdvisory` 初始化为 `{ "landed-unrecorded": count }`，advisory 绝不计入 `byAction`/`byReason`/`total`。

| 理由 | 含义 |
|---|---|
| `eligible` | 可执行决定模型：生效开关允许该类别，且活 A worktree（merged，或经 opt-in 且干净的 abandoned）、C sandbox、D review checkout（merged，或经 opt-in、通过 liveness 门槛且 `includeReviewCheckouts` 生效的 abandoned）或合格 F 遗留壳（完全为空或只含已登记且目标身份匹配的 `node_modules` 链接）已证明可清（`remove`），或缺失 B/C 记录或 D review checkout（含经 opt-in 的 abandoned B/D）已证明可补偿（`reconcile`，绝不用于 F）。视图只预览；Host 运行时在真实变更前于 Git 操作权内重新校验同一纯计划。 |
| `dirty` | 活 A worktree（merged 或经 opt-in 的 abandoned）有未提交/未跟踪改动；保留；dirty 永不强制删除。 |
| `head-moved` | merged 活 A worktree HEAD 可读但与已证明的期望合并 tip 不同；保留。abandoned A 不要求合并 tip/HEAD 证据。 |
| `merge-evidence-missing` | merged A 的期望合并 tip 或实际 HEAD 证据缺失、畸形、过期或不一致；保留。abandoned A 不要求此证据。 |
| `status-not-merged` | 活 worktree 记录（或 D review checkout 所属 mission）状态未获授权：非 abandoned 的非 merged 状态绝不授权；原本安全且 liveness 合格的 abandoned A/B/D 行在 `includeAbandoned` 不为 `true` 时保留 `status-not-merged`（A/B 可附 `landed-unrecorded` advisory）。 |
| `not-registered` | 已存在路径不是规范目标上、记录分支对应的真实 Git 注册 worktree（A），或不是规范真实目标上的实际 Git 注册 C sandbox/D review checkout；保留。 |
| `path-outside-root` | 规范真实目标或预期规范位置在规范生效工作树根目录之外，或 F 候选不是该规范根目录的直接子项（包括根自身）；保留。 |
| `ownership-unclear` | 记录畸形、未知/缺失或非自有的 roster 状态、C/D 路径为 symlink/非目录、F 直接子项为 symlink 重定向、realPath 不匹配、重复/其他 state 声明或真实目标冲突、预留路径、重复注册或 F 链接重复/歧义登记；保留。 |
| `auto-cleanup-disabled` | 安全与 liveness 检查本会授权 remove/reconcile（或 F remove），包括原本合格的 abandoned A/B/D 行，但生效 `enabled` 为 false（总开关优先于 `category-disabled`/opt-out `status-not-merged`）；保留。 |
| `category-disabled` | C sandbox（`includeSandboxes:false`）、D review checkout（`includeReviewCheckouts:false`，merged 或经 opt-in 的 abandoned）或 F 遗留壳（`includeLeftovers:false`）的安全与 liveness 检查本会授权 remove/reconcile、生效 `enabled` 为 true；保留（绝不掩盖安全理由）。 |
| `review-checkout-active` | D roster 条目状态为 `active`，其 review checkout 正在使用，无论开关如何都保留。 |
| `active-reservation` | D roster 条目状态为 `reserved`，或进行中的 provision 预留声明了记录路径或规范真实目标，或 F 候选路径被进行中 provision 预留；无论开关如何都保留。 |
| `state-referenced` | F 候选被活 state 记录声明（无 `worktreeRemovedAt` 的 worktree、非空记录 sandbox 或 roster `reviewCheckout`），包含配置根/规范根 alias 拼写；无论开关如何都保留。 |
| `registered-worktree` | F 候选在规范或归一化路径上是 Git 注册 worktree，包括未记录而只作 advisory 的 E 孤儿；无论开关如何都保留，绝不授权 F。 |
| `leftover-file` | F 壳的直接条目是真实普通文件或其他非目录、非链接内容（包括与合格链接并存）；整壳保留。 |
| `leftover-directory` | F 壳内含真实/嵌套目录；整壳保留，绝不遍历或递归进入。 |
| `leftover-unregistered-link` | F 壳含符号链接/junction，但没有属于该确切 `<shell>/node_modules` 路径的 Tower `worktree.nodeModulesLink` 登记（例如外部、手写、非 `node_modules` 或其他 worktree 的链接）；保留。 |
| `leftover-link-unresolvable` | 已登记 F 链接失效或其目标身份无法解析/规范化；保留且绝不 unlink。 |
| `leftover-link-not-directory` | 已登记 F 链接解析到非目录目标；保留。 |
| `leftover-link-mismatch` | 已登记 F 链接解析到目录，但其规范目标身份与记录基线目标不同（改指/变化）；保留。 |
| `leftover-link-unverifiable` | 记录基线目标的规范/目录证据不可用，无法证明链接身份；保留。 |
| `leftover-unknown-entry` | F 直接子项或嵌套条目无法可靠分类/读取（lstat 未知或消失/不可用分类）；整壳保留，不假设其为空或普通内容。 |
| `survey-not-finished` | C 记录的 survey 仍未结束（`planned`、`active`、`blocked`、`paused`）；即使开关关闭也保留。 |
| `live-owner` | 既有 liveness 规则报告 C survey 仍有 live 或 quiet owner（包括权威读数下未决/可丢弃 attempt），或 abandoned A/B/D mission 在 catalog 权威读取下规范化为 `live`/`quiet`/`unknown`；保留。 |
| `liveness-unavailable` | C 或 abandoned A/B/D 的 liveness 目录缺失/不可读/非权威/unknown，无法证明无 live owner；保留，绝不把未知当作 gone。 |
| `root-unavailable` | 生效根目录无法被证明为规范目录；保留。 |
| `directory-unavailable` | 目录/祖先/规范位置事实不可读或不可用（不是经 ENOENT 证明的缺失目录），包括 F 候选的规范路径或子项枚举；保留。 |
| `cleanliness-unavailable` | 清洁度因其他原因不可读；保留。 |
| `git-unavailable` | Git 二进制/适配器或注册读取不可用；保留活 A、已存在 C/D 目录、D reconcile 与 F 行。 |
| `git-timeout` | 有界 Git 读取超时；保留活 A/C/D 与 F 行、D reconcile 或清洁度报告。 |
| `cancelled` | 观察被中止/取消；每个已产生行都按不可用保留，无 advisory（取消的根扫描不产生 F 候选行）。 |
| `worktree-list-failed` | `git worktree list` 失败或返回畸形清单；保留活 A、已存在 C/D 目录、F 行与 D reconcile；缺失 C/D 的 reconcile 需要可用清单。 |

Advisory 词汇只有 `landed-unrecorded`，仅出现在被保留的 `status-not-merged` 行。发布的类型为 [types/index.d.ts](../../../types/index.d.ts) 中的 `CleanupPlanAction`、`CleanupPlanCategory`、`CleanupPlanReason`、`CleanupPlanAdvisory`、`CleanupPlanDecision`、`CleanupPlanAggregates`、`CleanupPlan`、`CleanupActivityOutcome`、`CleanupActivityCategory`、`CleanupBranchOutcome`、`CleanupBranchNote`、`CleanupActivityEvent`、`CleanupActivityWindow` 与 `CleanupView`。纯规则模块 `domain/integration/cleanup-plan.js` 导出相同的稳定理由/动作/advisory 常量以及 `buildCleanupPlan`（同时以 #407 历史别名 `buildWorktreeCleanupPlan` 导出）、`expectedCleanupMergeTip`、`cleanupWorktreeRecordOwnership`、`cleanupSandboxRecordOwnership` 与 `cleanupReviewCheckoutRecordOwnership`（A/B、C 与 D 的状态写锁内归属复核）；纯 #410 D 类规则（决定行、alias 键展开与归属复核）位于 `domain/integration/cleanup-review-checkout.js`，并经组合计划再导出；纯 #411 F 类规则（已登记 node_modules 链接归一化、直接子目录遗留壳资格与稳定理由）位于 `domain/integration/cleanup-leftovers.js`，并经组合计划再导出；纯 #412 abandoned 辅助（非终态 roster 行键、已证明 gone 快照键以及 A/B/D 与状态锁复核共用的 liveness 保留理由门槛）位于 `domain/integration/cleanup-abandoned.js`；`domain/integration/cleanup-activity.js` 负责纯 cleanup 活动词汇、构造函数与含按类别/结果聚合的窗口投影；`app/cleanupFacts.js` 汇集视图与运行时共用的新鲜只读事实（含由 `app/leftoverFacts.js` 提供的 #411 F 根目录/lstat/目标身份只读观察）并归一化 C liveness（`normalizeSandboxLiveness`）与 abandoned A/B/D liveness（`normalizeAbandonedLiveness`）；`app/autoCleanup.js` 执行 A/B（merged 或经 opt-in 的 abandoned）/C 及 abandoned D 候选的单轮有界清理并分派 D/F 候选，`app/reviewCleanup.js` 为同一运行时执行 D 候选、`app/leftoverCleanup.js` 执行 F 候选，`host/cleanup-runtime.js` 持有每插件实例的去抖/单飞/释放运行时，并支持注入只读 `observeLiveness` 能力（生产默认使用有界 Host `observeActivity` 读取器）。#407/#408/#409/#410/#411/#412 均不新增 state 字段、工具、配置键、组件或 CLI；#408 追加并由 #409/#410/#411 扩展既有只追加活动日志，只为真实结果写入 `type:"cleanup"` 行（`worktree`、`sandbox`、`review-checkout`，以及自 #411 起的 `leftover`；#412 的 abandoned A/B 复用 `worktree`、abandoned D 复用 `review-checkout`，文本如实写明 abandoned），state 是库存权威，activity 是成功 state 提交之后的尽力历史（F 绝不写 mission/roster state，只记录真实 removed/failed 结果），受既有保留策略约束）。

#### 自动清理运行时契约（#408/#409/#410/#411/#412，父 #403）

Host 在调度器运行时旁为每个插件实例创建一个清理运行时，并通过 `ctx.effect` 随插件卸载/HMR 释放；它不是模型可见工具，也绝不启动调度器。生产 `openTower` 仅以**被动/未武装**模式将它 attach 到每个观察到的仓库：在该 Tower 上安装清理提交钩子（因此之后的真实状态提交仍经 `cleanupRuntime.onStateCommitted` 排定），但绝不武装定时器。纯读取（`repo.cleanup`、`repo.status`、`tower_inspect cleanup`、gate/doctor/roster 等）、dryRun 计划以及被拒绝或未授权的调用——包括在访问/所有权检查之前就打开或解析 Tower 的门面调用——因此绝不会武装清理、不会开轮，即使时钟推进或调用 `tick`/`drain` 后工作树/Git/state/activity 仍保持不变。首次成功获得授权且确实非读取、非 dryRun 的操作至多可为每仓库/运行时武装一次初始轮（`armInitial`），真实持久状态提交则经钩子武装；二者仍完全独立于 mission 调度器与任何 live owner agent。显式公开 `runtime.attach(tower)` API 仅为显式嵌入方/测试保留 attach 即武装语义，对同一 Tower 幂等；生产 `openTower` 绝不调用它。后台 job 的 Tower 以及仅用于 takeover 的 `openTowerFor` Tower（经批准的 `tower_mode` takeover 与 `/tower takeover`）同样只被动 attach：它们的持久 `writeState` 提交会到达钩子，经批准的成功转移经 `armInitial` 合并至多一次初始轮；所有权读取、已是 owner 的结果、阻塞、拒绝/取消的批准及其他读取路径绝不武装。每个仓库的执行 Tower 固定到主 checkout 根：worker/reviewer 在 linked worktree 内使用原始 cwd 打开的门面 Tower 虽共享 common dir，但绝不替换主根 Tower；若只观察到 linked Tower，运行时会从标准 `<main>/.git` common dir 派生主根 Tower，使默认 root 的清理指向主工作树根目录，而不是嵌套的 linked worktree 路径。每仓库以解析后的 Git common dir 为键独立计时与单飞；不同仓库互不阻塞，同一仓库严格串行。去抖是自首次真实通知起固定的 **250 ms** 窗口：窗口内后续通知合并进同一轮，绝不重置或延长。窗口到点后运行单飞一轮；运行中到达的状态提交绝不并发开轮，只置一个排队重跑标志（一个布尔值，不是不断增长的队列）；观察到该标志的一轮结束后，针对新鲜持久态执行一次有界排队重跑；该重跑期间到达的通知可再请求一次收敛轮，当某一轮结束时没有新请求，drain 即停止。真实成功 state 写入会经过普通提交钩子，因此可能再排一轮空收敛；该重跑看到已标记/已补记的记录后不再写 state 或 activity。无候选或仅保留时没有 state/activity 写入、没有 revision 递增、没有自我维持的工作。真实物理尝试失败或被拒绝时不写 state 成功，只追加一条如实的 `failed` 活动（稳定 `reason` 与有界原始 `error`；F 已部分 unlink 链接后才失败也包含在内），绝不武装重试定时器、退避、队列或兜底扫描；在任何破坏性尝试之前发生的失败（如锁/Git 操作权错误或 dispose）只记录 Host 日志，不写 state 或 activity；物理变更之后 state 记账失败同样不写成功标记或事件。以后已提交的持久状态写入或成功授权的变更操作是新的正常触发，可再次尝试。真实 worktree 删除后若 `git branch -d` 被拒绝，顶层结果仍是 `removed`（B 则为 `reconciled`），活动带 `branch:{name,outcome:"retained",error}`，state 写 `branchDeleteError`，绝不升级为 `failed` 或追加第二条成功行；分支删除成功清除旧 `branchDeleteError`。Tower 绝不对 dirty/未知工作树强制删除，也绝不执行 `git branch -D`。运行时没有每仓库 worktree 数量硬上限，也不按库存数量阻断 provision 或调度。

生效的 `worktrees.autoCleanup` 设置在轮次开始时读取并快照一次，整个轮次在 Git 操作权内复用该快照（去抖窗口或运行中修改配置从下一正常轮起生效）。每个真实候选只在持有仓库 Git 操作权时重新读取新鲜持久态、重新采集 Git/工作树/文件系统/liveness 证据并再次询问纯计划，然后才变更；在重新校验中变为 dirty、HEAD 漂移、未注册、被预留、所有权变化或无法证明的候选一律保留，不写 state/activity。A 类在该 Git 权内调用 #405 无锁物理 `removeDisposableWorktree` 能力（有界重试，不自行拿锁、不写 state/activity）；B 类不重建目录，只尝试安全分支删除。C 类（#409）在同一 Git 权内对经重新校验的活注册 survey sandbox 调用 #405 无锁 `removeDisposableWorktree` 能力并传入经校验的规范真实目标；D 类（#410）在同一 Git 权内重新校验已合并 mission、唯一 roster 条目名称/mission id/记录路径及其非 active/未预留状态、位置/所有权/根目录与注册，再调用 #405 无锁的 `removeDisposableReviewCheckout` 能力（有界重试/force 并移除经证明为空的残留目录壳；不自行拿锁、不写 state/activity），只传入新鲜证据中经校验的规范真实 checkout 目标，绝不使用记录词法别名或重定向链接；它不读取 dirty/detached/HEAD、不删除分支，经证明缺失的 D 目录不调用物理删除而直接补记。释放 Git 权后再取短状态写锁；在状态锁内重新打开新鲜持久态并再次核对原记录仍拥有相同 path/branch、且记录路径与规范目标未出现新预留/所有权（`cleanupWorktreeRecordOwnership`），之后才写 `worktreeRemovedAt`（及适用的 `branchDeleteError`/`updatedAt`）并提交；两种锁绝不嵌套。成功活动只在 state 提交落地后尽力追加。若物理删除成功但 state 提交失败或进程在记账前终止，没有 stamp 也没有成功事件；下一次正常触发（一次持久状态提交或成功授权且非读取、非 dryRun 的操作）从已提交 state 与 Git 重新推导，将已消失目录视为 B 类并补记 `reconciled`，不会再次删除——不依赖 outbox 或跨触发内存 pending。`dispose` 清除未来定时器、丢弃后续通知、中止在飞 work signal、幂等，属于协作式而非事务式停止：app 轮次在开始 Git 工作前及写 stamp 前检查释放/中止，因此未开始或尚未提交的工作会停止，但已通过这些检查点的轮次仍可能在返回前完成其持久成功 state 提交与最优努力的成功活动追加；任何在记账前与释放竞速的物理删除由下一正常触发按 B 补记，而不是在卸载后写入 stamp。总开关 `enabled:false` 在任何锁、写入或活动之前返回。`already-gone` 删除竞态记录 `failed` 且 reason 为 `removal-already-gone`，由下一正常轮证明 B（C 则由下一正常轮观察到缺失目录并补记）。时钟/定时器/日志/轮次可注入，并暴露显式 `tick`/`drain` 与只读 `running`/`again`/`status` 供确定性测试；`tick`/`drain` 只触发已武装的等待窗口或等待在飞工作，绝不为空闲/未武装仓库开新轮（证明纯读取保持惰性），同时不新增模型工具、环境变量/CLI 覆盖或数量阈值。运行时绝不对 dirty/未知主工作树强制删除，绝不执行 `git branch -D`，从不调用归档，没有主动重试/退避/兜底，也没有每仓库 worktree 数量硬上限；根目录普通文件/符号链接及其他非 worktree 内容（G）、根外 worktree（H）以及没有合格已记录 worktree 的分支（I）不在自动作用域内，E 始终只作 advisory；abandoned opt-in（#412，含其 abandoned D 路径）、C 类已结束 survey 沙箱回收（#409）、D 类 review checkout 回收（#410）与 F 类生效根目录遗留目录壳回收（#411）均由同一运行时按以下方式实现。

**C 类运行时记账（#409）。** 生效 `worktrees.autoCleanup` 仍在轮次开始时快照一次。`enabled:false` 时轮次在任何锁、状态读取/写入、liveness 观察或活动之前返回（显式 `tower_teardown` 保持自身语义）；`enabled:true` 且 `includeSandboxes:false` 时原本合格的 C 候选只是纯 `category-disabled` 保留，因此轮次不会为它加锁或写入，同时 A/B 行为不变。每个进入短名单的 C 候选只在持有仓库 Git 操作权时重新加载新鲜持久态，通过同一纯计划用只读 liveness 能力重新采集位置/liveness/注册事实（缺失的观察者绝不证明无 owner），并要求该行仍为 `remove`/`reconcile` 且理由 `eligible`；live、quiet、unknown/不可读 liveness、新预留或所有权/根目录变化一律保留，不写 state/activity。活删除在该 Git 权内向 #405 无锁的 `removeDisposableWorktree` 能力传入经校验的规范真实 checkout 目标（绝不传经 symlink/junction 的记录词法别名），保留既有有界重试/force 语义，绝不调用自行加锁的包装器。helper 内部只规范化 Git 注册条目的路径（缺失/降级路径回退到归一化词法路径），再与未经规范化的原始归一化 target 比较；绝不规范化 target 本身，因此 target 上的 symlink/junction 重定向永远不会变成强制删除其他已注册 worktree 的授权（F341-1/F341-2）。释放 Git 权后再取短状态写锁；锁内重新打开新鲜 state，并通过 `cleanupSandboxRecordOwnership` 复核终态 survey 仍拥有同一 sandbox 路径/目标且无新声明或预留，之后才写入 `sandboxRemovedAt`、删除 `sandbox` 与陈旧 `sandboxCleanupError`、更新 `updatedAt`/revision 并提交。只有 state 提交落地后才尽力追加恰好一条 `type:"cleanup"`、`category:"sandbox"` 活动行，真实删除为 `removed`，经证明目录缺失的补偿（不重复删除）为 `reconciled`；不写分支注记。物理拒绝/失败（含注入的低层失败）或 `already-gone` 竞态绝不写任何 state 字段——尤其不写 `sandboxCleanupError`、`sandboxRemovedAt` 或 revision——只追加恰好一条如实 `failed` sandbox 活动行，带稳定理由（`removal-refused`、`removal-failed` 或 `removal-already-gone`）与有界原始错误，不自我重试、不武装定时器、不阻止其他候选；之后正常触发（一次持久状态提交或成功授权且非读取、非 dryRun 的操作）可再次尝试。若物理删除成功但 state 记账失败或进程先停止，下一次正常触发观察缺失目录并以 `reconciled` 收敛，不会双重删除也不需要内存 outbox；同一 drain 中失败候选唯一的即时重试来源是成功兄弟写 state 后的普通有界排队重跑。

**D 类运行时记账（#410）。** 生效 `worktrees.autoCleanup` 仍在轮次开始时快照一次。`enabled:false` 在任何锁、状态读取/写入或活动之前返回；`enabled:true` 且 `includeReviewCheckouts:false` 时原本合格的 D 行只是纯 `category-disabled` 保留，因此轮次不为它加锁、不删除、不写入，同时 A/B/C 行为不变。每个进入短名单的 D 候选只在持有仓库 Git 操作权时重新加载新鲜持久态，并用新鲜位置/注册事实再次询问同一纯计划；要求同一 `review-checkout` 行（类别、mission id、记录路径）仍为 `remove`/`reconcile` 且理由 `eligible`。审查者条目变为 `active`、`reserved` 行或新 provision 预留、mission 合并状态丢失/改变、所有权/根目录冲突或未注册/缺失证据，都会保留 checkout 且不写 state/activity。活删除在该 Git 权内向 #405 `removeDisposableReviewCheckout` 能力传入新鲜观察中经校验的规范真实 checkout 目标；dirty 残留或 detached HEAD 绝不阻止。释放 Git 权后再取短状态写锁；锁内重新打开新鲜持久态，并通过 `cleanupReviewCheckoutRecordOwnership` 按唯一名称、所属 mission id 与预期记录路径复核原 roster 条目，确认它仍属于仍为 merged 的 mission、仍处于已知非活跃状态（绝不是 active/reserved），且记录路径与规范目标都未出现新预留、声明者或改派路径。声明与预留键会按配置词法工作树根目录与规范真实根目录两种拼写互相比对（F342-1），运行时还会在复核前把新鲜声明路径按最近存在祖先规范化到规范位置，使 alias 拼写的 worktree、sandbox 或 review 声明（包括不受支持的第三 alias 拼写）无法绕过所有权检测。只有全部成立后才清除该单条目的 `reviewCheckout`——不写移除 stamp、不写旧错误字段、不新增 state 字段；记录的 `reviewCommit` 及其他所有条目/mission 字段保持不变；`revision` 与 `updatedAt` 递增一次并提交一次 state。只有 state 提交落地后才尽力追加恰好一条 `type:"cleanup"`、`category:"review-checkout"`、带 mission id、记录路径的活动行：真实物理删除（包括 helper 实际移除了空残留目录壳）为 `removed`，经证明缺失的目录在不重复删除下补偿为 `reconciled`；不写分支注记。物理拒绝/失败、注入的低层失败或 `already-gone` 竞态绝不写任何 state 字段，只追加恰好一条如实的 `failed` `review-checkout` 行，带稳定理由（`removal-refused`、`removal-failed` 或 `removal-already-gone`）与有界原始错误，不自我重试、不武装定时器，也不阻止同轮其他 A/B/C/D 候选；之后正常触发（一次持久状态提交或成功授权且非读取、非 dryRun 的操作）可再次尝试并收敛。若物理删除成功但 state 记账失败或进程先停止，没有 roster 字段被清、也没有成功事件；下一次正常触发观察缺失目录并以 `reconciled` 收敛，不再次删除也不需要 outbox。删除前出现的新 owner 或预留会保留 checkout；物理删除后、状态锁前出现的新 owner/预留绝不被旧结果清除或覆盖。本票不新增重试/退避/兜底、归档策略或 F 遗留目录回收；F 类由 #411、abandoned opt-in 扩展由 #412 按以下方式实现。

**F 类运行时记账（#411）。** 生效 `worktrees.autoCleanup` 仍在轮次开始时快照一次。`enabled:false` 在任何锁、状态读取/写入或活动之前返回；`enabled:true` 且 `includeLeftovers:false` 时原本合格的 F 行只是纯 `category-disabled` 保留，因此轮次不为它们加锁、不删除、不写入，同时 A/B/C/D 行为不变（真实 F 危险理由无论开关如何都如实显示）。每个进入短名单的 F 候选只在持有仓库 Git 操作权时重新加载新鲜持久态，通过同一纯计划重新采集目录观察（不需要 liveness），要求该确切配置直接子路径的 `leftover` 行仍为 `remove`/`eligible`，并在任何破坏性调用前再次重新读取新鲜持久态与纯计划。该 Git 权内的物理 `app/leftoverCleanup.js` helper 重新证明根目录规范身份、直接子成员关系、配置根/规范根 alias 路径、lstat 证明的非 symlink 真实目录状态，并只读当前直接条目、绝不递归。完全空壳只进入非递归 `rmdir`（`removeEmptyDirectory`）。非空壳先在不做任何变更的情况下校验每个当前条目：恰好一条属于该确切 worktree 壳的 Tower `worktree.nodeModulesLink` 登记、绝对目标、lstat 证明的符号链接/junction、跟随后的目标 stat 为目录、且 `linkTargetIdentity` 的规范身份匹配记录基线目标；任何真实文件/目录、未登记/失效/非目录/改指/不可验证/未知条目都会整壳保留且不写 activity。随后只通过 `store.unlink` 逐个 unlink 已校验链接，每条都在自己 unlink 前立即重新以 lstat、目标目录 stat 与规范 `linkTargetIdentity` 复核；绝不跟随或递归删除链接目标。任何 unlink 之前链接复核失败为无活动保留；已 unlink 部分链接后的失败、unlink/rmdir 错误、unlink 后目录非空或非递归移除不可用/失败，都是如实失败/部分尝试，只追加一条 `failed` activity 行。只有全部链接已 unlink 且新鲜 `readdir` 证明壳已空后才运行 `rmdir`；仅 `removed === true` 才算成功。F 之外的根普通文件/symlink、嵌套/根外路径、被 state 声明/预留/Git 注册的路径（包括 E 孤儿）、所有权变化或新鲜复核中新出现的注册/预留一律保留，不删除、不写 state、不追加活动。F 成功不写 mission/roster state（不会触发 state 钩子），只尽力追加恰好一条 `category:"leftover"`、`outcome:"removed"` 活动（带 path 与有界 text，无 mission id、reason、error 或 branch 注记），绝不自我触发下一轮；失败/部分处理不写 state，只尽力追加恰好一条 `failed` 行（`category:"leftover"`、`reason:"removal-failed"`、有界 `error`，text 可说明已 unlink 的链接数），绝不武装重试定时器或排队重跑。纯保留与 already-gone 竞态不追加活动。已部分 unlink 但残留的壳（典型为链接已移除后 rmdir 失败）现在为空或只含剩余已登记链接，之后正常触发（持久状态提交或成功授权的变更操作）会按同一纯 F 规则重新分类并只回收一次，不会重复记账；物理删除成功但活动追加前崩溃可能缺少该历史事件，state 始终未改且为权威。失败后同轮其他 A/B/C/D/F 候选继续处理。#411 自身不新增 state 字段、重试/退避/兜底或归档策略；#412 在下方用同一运行时追加 abandoned opt-in 扩展。

**Abandoned opt-in 运行时记账（#412）。** 仍使用同一个去抖运行时/单轮，不新增第二个 cleaner、计时器或配置键（只有既有五个布尔值）；设置在轮次开始时快照一次。`enabled:false` 在任何锁、状态读取/写入、liveness 观察或活动之前返回（包括 abandoned 行）；`includeAbandoned:false` 或 D 的 `includeReviewCheckouts:false` 让原本合格的 abandoned 行成为纯保留，运行时不为它们加锁、删除或写入。只有 opt-in 开关开启且纯计划给出 `remove`/`reconcile` 且理由为 `eligible` 的 abandoned A/B/D 行才进入短名单。在仓库 Git 操作权内运行时重新加载新鲜持久态，重新采集位置/清洁度/注册事实与共享的只读 liveness 观察，并再次询问同一纯计划；live/quiet/unknown 证据、缺失/不可读/非权威 catalog、新预留/声明/owner、路径/注册变化，或仅对 A 生效的 dirty，都会保留该行，不写 state/activity（D 允许 dirty 或 detached checkout）。A 仅在干净且注册所有权成立（dirty 永不强制；不要求 HEAD/合并 tip 证据）后，在调用者 Git 权内经同一 #405 无锁 `removeDisposableWorktree` helper 物理删除，之后只尝试安全 `git branch -d`（绝不用 `-D`）；B 不重建目录且只尝试安全 `git branch -d`；D 仅对仍属于仍为 abandoned mission 的已知非活跃且未预留 roster 行使用同一 #405 无锁 `removeDisposableReviewCheckout` helper。释放 Git 权后再取短状态写锁：A/B 的 `cleanupWorktreeRecordOwnership` 与 D 的 `cleanupReviewCheckoutRecordOwnership` 重新打开新鲜 state，要求同一 mission 仍为 abandoned 且 `allowAbandoned` 生效，将新鲜非终态 roster 行键与 Git 权下已证明 gone 的集合比较（出现新行保留 `live-owner`），并复核记录/规范路径所有权与预留，包括 M342 配置根/规范根 alias 展开与运行时规范化的 `extraClaimKeys`，绝不让新声明/owner 被覆盖。A/B 成功写入 `worktreeRemovedAt`、`updatedAt`/revision，并仅按安全 `-d` 结果写 `branchDeleteError`；D 成功只清除所属 roster 条目的 `reviewCheckout`，保留 `reviewCommit` 与其他所有字段；不写任何旧 cleanup-error 字段。state 提交后尽力追加恰好一条如实 `type:"cleanup"` 活动行：A/B 为 `category:"worktree"` 的 `removed`/`reconciled` 并附分支注记，D 为 `category:"review-checkout"` 的 `removed`/`reconciled`；abandoned 文本如实写明 abandoned worktree/mission。物理拒绝/失败不写 state 成功，只追加一条带稳定理由与有界错误的 `failed` 活动行，绝不自我触发计时器或重试，也不阻止同轮其他候选；之后正常触发（一次持久状态提交或成功授权且非读取、非 dryRun 的操作）可再次尝试。物理删除后、记账前崩溃不留下标记或成功事件；之后正常触发在 opt-in 仍生效时把已消失的 abandoned A 当 B（或 D 当缺失目录）补记，不重复删除或重复记账。既有 merged A/B、C survey（completed 或 abandoned，仅受 `includeSandboxes` 控制）、F 遗留壳以及显式手动 teardown/review 清理语义保持不变。

**State 提交互斥恢复（#459）。** `state.commit.lock` 是围住一次 state 重命名的短命互斥。Host 重启可能把它留成零字节或截断字节，过去这会让每次普通 mutation 都卡在 `state-commit-busy`，直到人工强制 `lock.clearStale`。现在下一次 state mutation（包括 `tower_init` 的首次写入）会自动回收这种撕裂/不可读记录，但只在证明前一个写者已消失之后：该 mutation 在磁盘上持有携带自己 token 与 PID 的新鲜 `state.lock` 记录、撕裂字节中可恢复出的 PID 没有存活进程、且提交记录的墙钟 mtime 已超过 5000 ms 撕裂宽限期并早于该 state 锁的获取时间。坏字节会被移动到唯一的数字 `.recovered-<timestamp><tick>` 备份（绝不删除），并追加一条操作者可见的 `type:"lock-recovered"` 活动行，记录 `lockPath`、`backup`、`bytes`、`mtime`、`pid` 与证明。该活动行以备份旁的待写入意图与移动一同持久化：若追加失败，mutation 会以 `state-io-failed` 失败关闭（`details.reason:"commit-lock-recovery-audit-pending"`，给出备份与待写入意图路径），下一次 state mutation 在提交任何内容之前会先追加这条待写入的行。存活持有者（包括撕裂字节中命名了存活 PID 的情况）、没有可证明 PID 的可解析记录、尚新鲜的撕裂记录、以及在本会话取得 state 锁之后产生的记录，都绝不会被自动回收。证明不可用时，`state-commit-busy` 会在消息/详情中给出锁的 `path`、`bytes` 与 `mtime`，在 `details.recovery` 和 `nextAction` 中给出确切恢复调用，并在 `details.autoRecovery.reason` 中说明自动恢复拒绝的原因（`torn-fresh`、`not-torn`、`holder-alive`、`no-state-lock-proof`）。显式恢复调用仍是 `tower_script` 内的 `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })`（等价的 `tower_recover clear-stale-lock` 动作）；不带 `force` 时不可读记录会以 `state-commit-lock-unreadable` 拒绝，并给出路径、字节数、mtime 与该调用；带 `force` 时其原始字节会被移动到备份。`tower.repo.doctor({})` 保持只读，并在其 `commitLock` 报告中给出互斥的 `bytes`/`mtime`/`mtimeMs`；`tower.lock.status({})` 同样只读，但不会暴露提交互斥的这些字节/mtime 事实；两者都绝不移动该记录。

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
