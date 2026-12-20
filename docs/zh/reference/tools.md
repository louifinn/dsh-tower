# 工具参考

[English](../../reference/tools.md) | **简体中文**

仓库身份只取自调用方主会话的 cwd（#274，ADR 0028）：以 realpath 规范化、去掉末尾分隔符，并在
Windows 上忽略大小写比较（记录了检出文件系统大小写模式时按其模式比较）。cwd 必须规范化等于
Tower 仓库根目录——即拥有 `<git-common-dir>/dsh-tower/state.json` 的主 checkout——且 cwd 的 Git
common dir 必须与状态中的 `commonDir`/`repoRoot` 以及任何生效中的 workspace 锁绑定一致。
解析到同一目录的符号链接/junction 写法会被接受；子目录、作为主会话的 linked worktree、外来仓库、
损坏的 `.git` 或状态/锁不一致都会以 `repo-invalid` 拒绝，并列出当前与所需的规范化路径，且不写入
任何状态。workspace 锁绑定只能确认 cwd 所在仓库，绝不能选择另一个仓库；锁的 common dir 不一致属于
`repo-invalid`，不是 `workspace-busy`。自 3.0.0 起所有工具都移除了显式 `repoRoot` 参数（#277）：没有
任何 schema 广告它，携带 `repoRoot` 的调用会以 `invalid-argument` 与点名该移除的 3.0.0 迁移消息拒绝——
即使值等于 cwd 或为 `undefined`——且发生在任何提示、授权或状态写入之前。`tower_init` 不接受仓库参数，
只初始化会话 cwd。
`init.autoGitInit` 是非 Git cwd 的策略总开关（#275，[ADR 0029](../../adr/0029-human-authorized-auto-git-init.md)）：
Host 在取得任何工作区锁或运行 `git init` **之前**通过 `userQuestions` 询问人类，选项为
`Initialize anyway`（id `initialize`）与 `Cancel`（id `cancel`），对话框给出规范化 cwd、现有文件数量，并
说明现有文件保持未跟踪、绝不会出现在 mission worktree 中。只有显式 `initialize` 回答才会在该 cwd 运行
不带额外参数的 `git init`（遵循 `init.defaultBranch`），随后创建一次空的初始提交（使用用户配置的
`user.name`/`user.email`，否则回退为 `dsh-tower <dsh-tower@localhost>`），再执行 `tower_init`；现有文件
绝不会被暂存或提交。`auto_git_init:false` 总是拒绝且不弹提示，`auto_git_init:true` 只能确认已启用的策略，
绝不能覆盖 `init.autoGitInit:false`。拒绝、取消或未回答都会返回 `approval-declined` 且不产生任何副作用；
同一回合重复调用会立即失败且不再询问，后续回合可重新询问。没有 `userQuestions` 服务（或通道失败）时会以
`approval-unavailable` 失败关闭。获批的引导会在 `<git-common-dir>/dsh-tower/init-authorization.json`
原子写入权限 `0600` 的待决 marker：若随后 `tower_init` 失败，仓库与 marker 保留且不写入状态；在新会话重试
时无需再次询问，成功后将记录折叠进可选顶层 `state.authorization`（状态 schema 仍为 v5）并删除 marker。
现有的 `tower/init` 结果/事件与一条 init 活动行携带授权摘要；doctor 不会为缺少授权记录的旧仓库新增检查。
损坏的 `.git` 绝不会在其上初始化，已有 Git 仓库但当前 HEAD 无提交（unborn 或 orphan HEAD）时会以
“先创建初始提交”拒绝，不弹提示也不自动提交。被 spawn 的 worker/reviewer 是唯一例外：它们在
mission worktree/sandbox 中运行，但必须解析到父仓库的同一 Git common dir，该值记录在 roster 行的
`expectedCommonDir` 中；解析到其他位置的子代理会在工具处理函数执行前以 `repo-invalid` 拒绝。
`tower_mode` 允许从非 Git cwd 进入/接管，并在结果中附带在该目录运行 `tower_init` 的提示；仓库级
工具在该 cwd 保持暴露，并返回点名 `tower_init` 的可执行 `repo-invalid` 拒绝。`tower_reload` 保留
仓库可选的逃生通道（可在没有仓库时重载损坏的 profile）。
## 工具集

本构建最多 23 个工具（全开）；默认 profile 注册 **18 个工具**：`tower_init`（`op:"init"`/`"adopt"`）、`tower_plan`、
`tower_spawn`、`tower_mission`、`tower_interrupt`、`tower_merge`、`tower_rebase`、
`tower_teardown`、`tower_send`、`tower_inbox`、`tower_finding`、`tower_inspect`（六个只读视图）、
`tower_complete`、`tower_review`、`tower_verify`、`tower_mode`、`tower_recover` 与 `tower_wait`。全部开启的构建面为
**23 个工具**：18 个默认工具加 `tower_batch`（`tower-batch`）、`tower_import`（`tower-import`）、
`tower_resource`（`tower-leases`）、`tower_test`（`tower-tests`）和 `tower_reload`
（`tower-hmr`）。`tower_inspect` 把 status、roster、diff、preflight、findings、doctor 六个只读视图收进
一个工具，用 `view` 选择；`tower_init`、`tower_finding` 和 `tower_import` 把同一资源的动作
收进各自的 `op`。

每个 profile **实际挂载**的工具比构建面更窄。控制塔会话不挂载 `tower_complete`、`tower_review`
与 `tower_verify`——`tower_complete` 属于 worker/survey 角色会话，`tower_review` 属于 reviewer
角色会话，`tower_verify`（#202、#252）属于该 mission 的属主 worker 与获派 reviewer（#163 Phase 5）。
从控制塔会话强行调用会得到可执行的 `not-authorized` 提示（指出
`tower_spawn({role:"worker"})` 或 `tower_spawn({role:"reviewer"})` 入口），
而不是 unknown tool。实测 profile：tower 15 个工具 / 36,184 B 输入 schema，worker 7 / 26,058 B，
reviewer 6 / 12,385 B；基线记录在 `docs/reference/surface-budget.md`。

## 按 agent 的暴露掩码（0.3.x，ADR 0016）

DSH 0.3.x 的 `ctx.tools.register` 只接收工具本身，静默丢弃第二个 `{ when }` 参数，ADR 0009
的逐步阶梯在那里不再隐藏任何工具。Tower 保持注册不变，把同一决定改成每个在线 agent 一个掩码
（[ADR 0016](../../adr/0016-scoped-tool-exposure.md)）：

- 在 `agent/created` 时（插件安装时也会对 `ctx.agents.list()` 中现有的每个 agent 执行一次）调用
  `agent.ctx.tools.restrict({ deny })` 并保留 disposer；`agent/disposed` 时解除；
- `deny` 是严格的（ADR 0016 Q2）：所有该 preset 自己的 allow-list（`PRESET_ALLOWS`，#163 的 L0
  契约）、该 agent 的角色（#163）与暴露阶梯（#164）未放行的 Tower 工具名，因此被隐藏的工具不会
  出现在模型列表和提示词里；
- 当 host 的可限制命名空间覆盖该 preset 的现役工具时（0.3.0-rc.1：原生工具注册在全局层），preset
  模块用 `restrict({ allow })` 安装同一张 allow-list。`names()` 与 `names(ctx)` 都是不带作用域的
  读取，而 0.3.0 只要有一个 `allow` 名字不是可限制的继承工具就会抛错。在 0.3.0-rc.2 上，Web
  bundle 把 `dsh-tool-fs`、`dsh-tool-fs-search` 与 `dsh-tool-pwsh` 挂载进每个 preset 自己的作用域，
  因此 `read`、`write`、`edit`、`glob`、`grep`、`pwsh` 是该作用域自己的注册：它们提供给子 agent，
  却被排除在 `restrictable` 之外，只能用 `restrict({ deny })` 掩蔽。当某个声明的未退役名字不在可限制
  命名空间里时，preset 改为反转掩码——
  `restrict({ deny: offered ∪ known ∪ restrictable − intendedAllow })`。offered 命名空间合并
  `getAll()`、`getAll(ctx)` 与 `getAll(scopeKey)`；`known` 是 `names(scopeKey).known`，它包含 preset
  作用域自己的注册，即使在 `getAll()` 只列出 `run_code` 的 PTC 根下也一样；`restrictable` 是
  `restrict({ allow })` 会接受的继承名字集合。`run_code` 永不被 deny。声明的原生工具保持可见，而不在
  allow-list 里的工具（`tower_spawn`、`tower_merge`，以及没有任何随附 preset 声明的 rc.2 fs 工具
  `apply_patch` 与 `read_image`）仍被隐藏。已退役的 `skill` 在两个 host 上都没有提供者，仍然被丢弃；
- preset 作用域内的提供者可能在策略行之后才注册（rc.2 会并发启动 preset 的各行；`dsh-tool-fs` 默认
  令 `applyPatch` 跟随 `edit`，与 `read`/`write`/`edit` 一起注册 `apply_patch`，随后又通过
  `ctx.inject(['attachments'])` 注册 `read_image`）。装上 deny 掩码之后——即使第一次 deny 集合为空——
  preset 也会在自己的 ctx 上监听 host 的 `tools/change` 事件，重新计算同一并集，并对尚未 deny 的新名字
  追加一条 `restrict({ deny: [new names] })`。监听器由 preset 插件的生命周期持有（通过 `ctx.on`，并在
  存在 `ctx.effect` 时一并绑定）；我们自己 `restrict` 调用引发的重入事件是空操作，因此一次突发最多只
  扩展一次掩码。刷新期间抛出的错误会被收进有上限的失败台账（`tool-masks` 行随之告警），不会打扰
  agent 循环；这补上了 rc.2 中未声明的后注册 fs 工具会作为可见工具被继承的缺口；
- 被丢弃的名字记入上限 8 条的台账并由 `tool-masks` doctor 行打印，掩码的尝试台账（上限 20 条）报告
  每次推导。台账同时记录被丢弃的名字里哪些是 host 实际提供的：对 `skill` 这类已退役的未知名字，
  `tool-masks` 保持 `pass`；但若丢弃了 host 实际提供的已声明工具，该行升级为 `warn`，并点名 preset
  与被丢弃的名字。preset 的 `restrict()` 抛错——无论发生在首次安装还是后到的 `tools/change` 刷新——
  都会记入有上限的失败台账（最多 8 条、每条原因最多 300 字符），并让 doctor 行升级为点名 preset 与
  原因的 `warn`；
- 每次 Tower 工具调用之后（与 phase 记忆重置同一时刻）重新推导掩码；模式切换后的下一个
  `agent/pre-step` 也会重新推导。步内变化可能让一步仍用旧掩码，这是 ADR 0016 接受的（Q1）；
- 只做能力检测，不看版本（`typeof agent.ctx?.tools?.restrict === 'function'`），并且处处失败
  开放：没有 API 或 `restrict` 抛错时，该 agent 保持无条件表面。没有配置键，也没有 schema 变更。

支持的 pin 是 `0.3.0-rc.4`（ADR 0016 Q5）：在 0.3.x host 上由掩码按 agent 隐藏工具。在
`0.2.2-rc.5` host 上 `{ when }` 阶梯仍是门禁，host 注册表无法枚举名字，只有当作用域
`restrict` API 存在且接受该 deny 列表时才安装掩码。真实的 0.3.0-rc.4 mount smoke 装载 18/18 个 Tower
工具、3 个 skill、4 个 preset、`/tower` 与 1 个 bundle 行。

## 默认关闭的子系统

下表的五个组件行在随附的 `cordis.patch.yml` 中带 `disabled: true`。关闭一行只会移除它的工具；
`tower_inspect` 的 `doctor` 视图会逐行列出工具与开启步骤，并报告
“disabled by component <id>”。开启方法是把该行的 `disabled` 设为 `false`（或删掉该标记）并
重启 DSH。

| 组件行 | 工具 | 开启方式 |
|---|---|---|
| `tower-batch` | `tower_batch` | 删除 `tower-batch` 行的 `disabled: true` 并重启 DSH |
| `tower-import` | `tower_import` | 删除 `tower-import` 行的 `disabled: true` 并重启 DSH |
| `tower-leases` | `tower_resource` | 删除 `tower-leases` 行的 `disabled: true` 并重启 DSH |
| `tower-tests` | `tower_test` | 删除 `tower-tests` 行的 `disabled: true` 并重启 DSH |
| `tower-hmr` | `tower_reload` | 删除 `tower-hmr` 行的 `disabled: true` 并重启 DSH |

工具仍然存在并留在全开 23 个之中：它们是关闭，不是删除。

## 验证白名单（#202、#252）

reviewer preset 没有 shell，而没有白名单的 worker 只能记录自己声明的 discovery 命令，因此检查原本
只能复述文字。`tower_verify` 给该 mission 的属主 worker 与获派 reviewer 四件可在 mission worktree
中执行的只读检查——没有命令字符串、没有 shell，也没有任意参数列表：

| `kind` | 执行内容 | 参数 |
|---|---|---|
| `tests` | `node --test <files>` | `files`：1–30 个仓库相对的 `tests/*.test.mjs` 路径；绝对路径、`..` 段和 shell 文本都会在执行前被拒绝 |
| `tsc` | 用 worktree 自己的 `typescript` 运行 `--noEmit` | 无 |
| `shards` | 对默认 25 文件分片计划的某一批运行 `node --test` | `batch`：1 起的批次号（默认 1）；它不会跑完整套件 |
| `red` | #342：把 `node --test <单个文件>` 跑两遍——先在 mission worktree 的末端跑，再在一个干净的、以 detached 方式临时检出的 mission 基线提交里跑，并把末端版本的该测试文件覆盖进去 | `files`：恰好一个仓库相对的 `tests/*.test.mjs` 路径；没有 `batch`、没有命令、没有 shell。两次运行共享该检查的 `timeoutMs` 截止时间与取消信号；临时检出总会被清理 |

```
tower_verify({missionId:"M7", checks:[
  {kind:"tests", files:["tests/verify.test.mjs"]},
  {kind:"red", files:["tests/regression.test.mjs"]},
  {kind:"tsc"},
], timeoutMs:120000})
```

每个检查依次在 mission worktree 中运行，并以各自的 `runId` 与来源记录进 `mission.testRuns`。结果行是
`{check, kind, command, status, exitCode, durationMs, summary, truncated, runId, by, role, tip}`
（记录到来源时包含 `by`、`role` 与 `tip`），顶层结果也带 `by` 与 `role`；`status` 为
`passed`、`failed`、`inconclusive`、`timeout`、`error` 或 `unavailable`，而 `red` 检查的测试若在基线也通过则为 `not-red`。`red` 检查还携带 `redProofId`（记录了回执时）与 `redProof`（结果以及两次运行的详情，无论是否记录回执）。test 类检查只有在 runner
自己的汇总报告至少执行了一个测试时才是 `passed`。以 `0` 退出却一个测试都没执行，记为 `inconclusive`
（#279）；以 `0` 退出却完全没有打印 test-runner 汇总，同样记为 `inconclusive`（#320）：计数是未知，
而不是零。两种情况下收据都保留 `exitCode: 0` 与 runner 的最后一行输出，但以 `ok:false`、
`inconclusive:true` 和 `reason` 说明真相，所以损坏的 glob 或测试选择无法为“什么都没跑”的运行留下
绿色收据。在 Electron 宿主上，`tests`、`shards` 与 `tsc` 会从 `PATH`（以及各平台常见的 Node 安装目录）
解析真正的 `node`/`node.exe`，绝不使用 Electron 可执行文件本身；只有未安装时才回退到
`process.execPath` 并设置 `ELECTRON_RUN_AS_NODE=1`（#320、#325），普通 Node 宿主仍用
`process.execPath`。test 类收据还携带解析出的逐测试点 `tests: [{name, ok, directive?}]` 与 runner
报告的执行计数 `count`；最多存储 100 个点（超出时标 `testsTotal`/`testsTruncated`，解析出的列表
超过存储窗口时失败点优先保留），失败运行的 `summary` 用有界的一行
`<失败数> failed: <测试名…> (+N more)` 点名失败的测试，而不是断言末尾的标点（#325）。`timeoutMs` 默认 120000，必须在
5000–600000 之间；超时会先杀掉整个进程树再记录 `status: "timeout"`。两个平台的保证不同，但整次尝试
都以 2 秒为上限：

- **Windows**：只要被启动的 orchestrator 的 pid 仍可打开，就先对它执行 `taskkill /T`；只有在
  taskkill 无法运行、以非零退出或超出上限时，才回退到直接 kill。因为 `node --test` 会为每个测试
  文件启动一个子进程，先杀父进程会让 taskkill 以 128 退出而不枚举任何东西，把它们留成孤儿
  （F104/F105）。
- **POSIX（Linux、macOS）**：在发出任何信号**之前**先读取进程表（`ps -A -o pid=,ppid=`），从表中收集
  orchestrator 的传递闭包子孙，然后依次杀进程组（这也覆盖 orchestrator 自身）、杀收集到的每个子孙。
  只杀进程组不够：以 `detached: true` 启动的子孙会调用 `setsid(2)`，进入新的会话和进程组，进程组信号
  会报告成功而它仍在运行（F107）。`ps` 无法运行、以非零退出、输出无法解析或超出上限时，退化为进程组
  kill 加对 orchestrator 的直接 kill。worktree 缺少 `node_modules` 时 `tsc` 记录 `unavailable` 并给出补救：
  安装依赖，或用 M166 的 `spawn.nodeModules: "link"` 启动。该工具是只读的：不改变 mission 状态，除了 run
  收据之外不写任何东西。

### 红证回执（#342）

红证（red proof）是这样一个 A/B 声称：某个指定的回归测试在 mission 基线提交上失败，而在末端通过。`tower_verify({checks:[{kind:"red", files:["tests/regression.test.mjs"]}]})` 用与 `tests` 相同的纯 Node runner、相同的超时与取消纪律把这个测试跑两次，绝不接受命令字符串，也绝不经过 shell。末端那次在 mission worktree 中运行。基线那次在一个全新的、detached 的临时 `git worktree` 中运行，该 worktree 检出的是 mission 记录的基线提交——`worktree.baseCommit`，即 provisioning 时的分叉点（缺失时回退到 `mission.baseCommit`，rebase 不会推进它）——并用末端版本的该测试文件覆盖进去，所以基线提交本身不需要包含这个文件。临时检出会尽力获得 `node_modules` 可见性：使用记录在 `worktree.nodeModulesLink` 中的目标，缺失时使用仓库根目录的 `node_modules`。缺少可选依赖会在基线表现为加载失败，这属于不确定（inconclusive），绝不是 red。两次子进程运行与每一步 git 命令共享同一个每检查 `timeoutMs` 截止时间（默认 120000，范围 5000–600000）与取消信号；超时会像其他 kind 一样杀掉进程树。同一截止时间中会预留一小段（`min(5000 毫秒, timeoutMs/5)`）用于清理，因此两次运行连同清理的总耗时绝不会超过配置的 `timeoutMs`；末端运行会被告知它实际拿到的预算。`finally` 中的清理会移除依赖链接、临时 worktree 及其目录并清理陈旧元数据；mission worktree 只被末端那次运行读取，绝不会被修改或清理。

red 判定是精确的。只有末端运行为 `passed`（退出码 0、runner 报告至少执行了一个测试、且没有解析出的失败测试点）**并且** 基线运行以非零退出、且从 runner 输出中解析出至少一个具名失败测试点时，才是 **red**。Node 在整个文件加载崩溃时打印的合成文件级测试点不算失败测试，因此没有具名失败测试的加载/导入崩溃是 `inconclusive`，绝不是 red。在基线也通过的测试（基线退出码 0）报告为 `not-red`：`status:"not-red"`、`ok:false`，不保存任何回执。末端不为绿的检查按情况以 `failed`、`inconclusive`、`timeout` 或 `error` 结束（`redProof.outcome` 为 `tip-failed`、`inconclusive` 或该运行状态）；只有 `red` 结果会记录回执，也只有通过核验的证明会让该检查成为 `passed`。两次运行都会在工具输出的 `check.redProof = {outcome, recorded, test, baseCommit, tipCommit, baseResult:{exitCode, status, summary, failed}, tipResult:{exitCode, status, passed, count?, summary}, reason?, receipt?}` 中返回；`baseResult.failed` 列出有界的失败测试名，summary 是裁剪后的单行，绝不保存 TAP 流。

只有 red 结果会被保存到 mission 的 `mission.redProofs`（上限 50 条，先丢弃最旧的；state schema 保持 v5，没有这个可选数组的旧状态仍然有效）。回执形状为 `{id:"red-N", missionId, test, baseCommit, tipCommit, baseResult:{exitCode, summary, failed:[names]}, tipResult:{exitCode, passed, count?}, at, by, role, agentId?}`，稳定、按 mission 递增的 id 作为 `redProofId` 返回。末端那次运行同时作为普通 `testRuns` 回执记录：`kind:"red"`、自己的 `runId`、相同的 `by`/`role`/`agentId` 来源以及 worktree 的 `commit`/`tip`；`not-red` 或 `inconclusive` 的尝试在其中的 `ok:false`，只能作为一次失败尝试被引用。来源（`by` 与 `role`）是必需的。

回执只有在全部绑定都成立时才算已核验：`missionId` 是本 mission；来源符合与其他回执相同的属主 worker／获派 reviewer 规则；形状是 red；`baseCommit` 等于 mission 基线提交；`tipCommit` 等于 mission 当前分支末端。其他状态都不可采信：`stale`（末端已越过 `tipCommit`）、`foreign`（其他 mission 的回执）、`base-mismatch`、`inadmissible`（来源不合法）、`not-red` 或 `malformed`（被篡改或非 red 的记录），以及被引用的 id 在本 mission 没有记录时的 `unknown`。陈旧的回执永远不能重新变成已核验；必须在新的末端重跑证明。

证据是可引用的编号，不是自由文本。`tower_complete` 的 checks 支持 `{name, runId, redProofId?}`，
`normalizeChecks` 会拒绝不在该 mission `testRuns` 中的 `runId`；`tower_complete` 还会拒绝不是本 mission 已记录红证回执的 `redProofId`：未知 id、其他 mission 的 id（并点明所属 mission）、或形状／来源／基线不可采信的回执，都会在任何状态写入之前以 `invalid-argument` 拒绝。末端已移动的 id 会被接受为引用并收到警告，绝不会被静默当作已核验。reviewer 可以在 `tower_review`
的 checks 中引用同一个 id（例如 `checks: ["run-3"]`，因为 review 的 checks 是字符串列表）。
只有该 mission 的属主 worker 与获派 reviewer 能调用 `tower_verify`；无关的 worker 或 reviewer 会被
mission-participation 守卫拒绝，控制塔 profile 不挂载该工具，survey 没有 worktree。worker 仍用自己的
`tower_test` 做声明的 discovery。

每条 `tower_verify` 回执记录 `by`（调用者的 roster 名称）、`role`（`worker` 或 `reviewer`）、
`agentId`，并把同一个完整 worktree HEAD sha 同时写入 `commit` 与 `tip`；`tower_test` 的 discovery
回执保持原形状、不带来源字段，#252 之前没有来源的回执仍可采信。preflight 按 mission 末端解析被引用的
回执：属主 worker 或获派 reviewer 在该末端记录的通过回执即满足检查，检查行会点明来源
（`passed at <sha> (worker receipt by <name>)` 或 `(reviewer receipt by <name>)`，行上也带 `by` 与
`role`）。在别的末端记录的回执为 `stale`（`no recorded run at <tip>`），即使它通过或来自 reviewer；
来自其他 mission、非属主 worker、其他角色或来源不完整的回执为 `inadmissible`，永不通过。外部的
`record_check` 运行与没有来源的旧回执保留 `passed at <sha>`、`failed at <sha>`、`no recorded run` 与
`no recorded run at <tip>` 解析。每条 `checks-unverified` 警告在回执带来源时点明来源，并指向
`record_check`、`tower_verify` 或 `tower_test`；警告仍只是提示，绝不阻塞合并。

### 红证警告：声称与回执（#342）

当检查声称 red 或引用回执时，每条 completion-check 解析行都会带上可选的 `redProof` 维度：`{state, code, warning, receiptId?, test?, baseCommit?, tipCommit?, reason?}`。既声称 red、又引用当前末端已核验回执的检查为 `state:"verified"`，**没有任何警告**；如果它没有其他 run 证据，则解析为 `passed`，`resolution:"verified red proof <id>: <test> fails at base <base12> and passes at <tip>"`。即使没有 red 措辞，只要引用了 id 也会被核验。其余情况由两个提示性警告码承担——它们不是 blocker 码，也绝不进入 `blockers[]`：

- `red-proof-unverified`（`state:"claimed-unverified"`）：检查的 `name`、`command` 或 `evidence` 命中固定短语——`red proof`/`red-proof`/`redproof`、`fails at base`/`fails at the base commit`/`fails on base`（以及 `failing` 变体）、`fails without the fix`/`change`/`patch`、`red at base`、`red -> green`/`red to green`/`red→green`——且没有引用 `redProofId`。警告点明检查、引用该声称，并指向 `tower_verify {kind:"red"}` 与返回的 `redProofId`。
- `red-proof-inadmissible`（`state:"stale"`、`"unknown"`、`"foreign"`、`"base-mismatch"`、`"not-red"`、`"malformed"` 或 `"inadmissible"`）：引用的 `redProofId` 在本 mission 没有记录，或回执不可采信。警告点明检查与回执 id 并给出原因（陈旧的会同时给出记录时的末端与当前末端）以及重跑补救。

`tower_complete` 在回复的 `warnings[]` 数组中返回按完成时分支末端解析的同样警告（包括 `checks-unverified` 与红证警告码）；`tower_inspect({view:"preflight"})` 按 `branchTip` 重新解析每条声明的检查，并用绑定末端的行替换这些未绑定末端的警告，所以末端移动后警告会重新出现。preflight 与 completion 都通过 `checks[].redProof` 暴露状态，从而把“声称但未核验的红证”与“已核验回执”区分开。与 `checks-unverified` 一样，红证警告绝不阻塞合并。

`tower_mission` 使用 `id`（别名 `missionId`）；其他所有 mission 级工具使用 `missionId`
（别名 `id`）。其他输入别名：`task_done`/`taskDone`、`task_drop`/`taskDrop`、
`task_drop_reason`/`taskDropReason`、`clear_blockers`/`clearBlockers`、
`include_read`/`includeRead`、`dry_run`/`dryRun`、`timeoutMs`/`timeout_ms`、
`tower_finding` 上的 `mission_id`/`missionId`、interrupt 上的
`agent_id`/`agentId`、`tower_inspect` status 视图上的 `include_gate`/`includeGate` 与
`include_archived`/`includeArchived`、`tower_init({op:"adopt"})` 上的
`retire_missing`/`retireMissing` 与 `retireUnreadable`/`retire_unreadable`。
别名仍被服务端接受，但不再出现在工具 schema 中（#163 Phase 2），因此不会在每次请求中占用字节。
输出始终使用规范的 camelCase 字段名。

子会话（worker、reviewer 或 survey）在有未读消息时，其通过标准注册路径（`define()`）注册的工具的每次成功调用结果还会附带一个可选的
`inbox` 提示：`{unread, latest: [{from, subject, at, broadcast}]}`。它是只读的——只有 `tower_inbox`
会消费消息——最多列出三条，每条主题截断到 60 个字符，绝不包含正文；发给 `all` 的消息标记为
`broadcast: true`；`tower_inbox` 自身的结果不带该字段，tower 调用从不携带，被拒绝的调用也从不附加。
参见 [ADR 0015](../../adr/0015-child-inbox-note.md)。

## 基线一致性检查

`tower_plan` 与 `tower_spawn` 在检出不是记录的基线时拒绝执行。它们在任何状态写入或启动 agent 之前
比较实时 HEAD 与 `state.base`；分支不同（或 HEAD detached）会抛出 `[tower:base-mismatch]`，同时给出
两侧与两种补救方式：检出记录的基线，或在确认该检出就是目标基线且没有进行中的 mission 时运行
`tower_init({base:"<branch>", reanchor:true})`。被拒绝的调用不写任何状态，因此在错误分支上规划不会
再“成功”到合并时才让 mission 搁浅（#215）。`tower_inspect` 的 `status` 并排显示 `base` 与 `head`，
两者不同时追加 `baseWarning`；`headDetached` 标记 detached 检出。`tower_init({reanchor:true})` 在存在
非终态 mission 时仍会拒绝，并列出阻塞的 mission id。

## 每个仓库只有一个姿态

Tower 模式与 Ralph 循环（`@deepseek-ai/dsh-tool-ralph`、社区版 `dsh-ralph`，或同一姿态的任何其他实现）
在每个仓库上互斥：Tower 模式激活期间 `/ralph` 命令会被遮蔽（命令不是工具，由命令属主表覆盖）、
其工具名由 #161 的属主派生 `mode.denyTools` 默认值拒绝——该清单完整应用于处于 Tower 模式的会话，
而仅因其他会话持有 workspace 锁而被阻塞的会话会保留其会话本地工具（见 [workspace 锁](#workspace-锁)）——
带活跃循环进入 Tower 模式会停止并记录该循环或拒绝进入
（`mode.ralphPolicy`，默认 `stop`），且仓库处于 Tower 模式期间 round agent 会被拒绝——因此改名的入口
无法在活跃控制塔下重启循环。`tower_inspect` 的 `doctor` 视图把活跃循环报告为环境事实。Tower worker **内部**的
Ralph 循环不是冲突：worker 在自己的隔离 worktree 里拥有一个 mission，并通过 `tower_complete` 汇报。
见 [ADR 0010](../../adr/0010-tower-ralph-mutual-exclusion.md)。

## worker 上下文、有界 Tower 摘要、检查点与幂等尝试（#264，ADR 0019）

`tower_spawn` 新增三个可选字段；不传时保持历史 `fresh` 行为不变：

- `context: "fresh"`（默认）启动全新托管子代理。`context: "worker:<roster-name>"` 只能指向**同一 mission**、角色为 `worker`、所属 mission 为带分支 worktree 的 build 形状（build 或 artifact）的**已停止** roster 行；reviewer、survey、跨 mission、运行中/active/reserved、已退役/superseded（`retired`，旧子代理绝不唤醒；请指向当前 owner worker 行或 fresh）、未知目标都会在任何写入前以 `invalid-argument`/`invalid-transition` 拒绝。`context: "tower"` 会启动一个**全新** worker，并通过 `instructions` 传入有界的 Tower 编写摘要（见下文“Tower 编写的有界摘要”）；绝不静默当作 fresh，也绝不 fork 或读取任何 transcript。只有带分支 worktree 的 build 形状 mission（build 或 artifact）上的 worker 才能使用 `worker:<name>` 或 `tower`；reviewer、survey 及其他角色或形状会在任何写入前以 `invalid-argument` 拒绝。`op:"takeover"` 不能与 worker 上下文或 `context:"tower"` 组合。
- `environment: "auto" | "reuse" | "recreate"`（默认 `auto`）只在 `context:"worker:<name>"` 下有效。`auto`：记录的环境可证明有效时原地 resume，否则从检查点重建；`reuse`：只允许原地 resume，无效环境直接拒绝（不回退、零写入）；`recreate`：绝不唤醒旧子代理，始终在检查点 tip 的新分支/worktree 中启动全新 worker。`context:"fresh"` 或 `context:"tower"` 携带 `environment` 会以 `invalid-argument` 拒绝且不写入（`tower` 总是启动新 worker，绝不复用子代理环境）。
- `attemptId` 是可选的调用方幂等令牌：1–120 个 `[A-Za-z0-9._:-]` 字符，首字符字母数字。它以 `AttemptRecord.requestId` 持久化，与 Tower 生成的 `attempt-<uuid>`（`attemptId`）不同。首次持久化 attempt 写入即消耗令牌；同一令牌在所有 mission/roster 名下最多只能启动/激活一个 worker。重复请求确定性地以 `invalid-transition` 拒绝（`details.reason:"duplicate-attempt-token"`、`details.existing`、`details.attemptId`，并提示去掉令牌或换新令牌重试）；同一令牌用于不同 mission/目标也会拒绝并在 `details.mismatch` 列出差异。不会发生第二次激活或 `sendMessage`。在首次 attempt 写入之前被拒绝的调用（校验错误、预写环境/停止状态拒绝）不会消耗令牌。已消耗令牌还会镜像进持久化的增量字段 `state.attemptTokens`（`{requestId, attemptId, missionId, rosterName, environment, context, agentId, state}`），与 attempt 在同一状态锁写入，并随 agentId 附着和 ended 刷新。普通 `state.attempts` 账本仍只保留 500 条（超出时裁剪最旧 ended attempt），但 `attemptTokens` **永不随普通裁剪删除**：即使拥有它的 attempt 记录已离开 `state.attempts`，fresh/reuse/recreate 仍在状态锁内查询同一持久索引，旧令牌依旧确定性返回 `duplicate-attempt-token`、相同的 `details.attemptId`/`details.existing` 与 remedy。该字段在 schema v5 上为可选增量，并由 state semantics 校验（令牌语法、requestId/attemptId 唯一、非空 mission/roster、已知 environment/state）。

**Tower 编写的有界摘要（`context:"tower"`，Phase 2）。** `instructions` 是唯一已有的输入字段，也是该有界摘要的唯一来源；没有第二个摘要字段，也不调用任何转录/fork API。配合 `context:"tower"` 时它必填、不得为空白，并限制为 **8,000 个 Unicode 字符**（码点；`summaryChars` 报告同一计数）。缺失、非字符串、空白/仅含空白字符或超长的摘要会在任何预检、预约、attempt 或写入之前以 `invalid-argument` 拒绝，错误中给出实测长度与 8,000 上限（`details {reason:"tower-summary-missing"|"tower-summary-invalid"|"tower-summary-blank"|"tower-summary-too-long", field:"instructions", length, max:8000}`）并带 `nextAction`。reviewer/survey 角色与形状、`op:"takeover"` 以及显式 `environment` 也会在任何写入前被拒绝。被拒绝的调用不改变 state revision、roster 行、attempt、owner generation，也不启动子代理。有效调用只走普通 fresh 冷启动路径：创建新的 checkout，并在 `worker` preset 下调用一次 `subagents.startActivation`，使用常规 worker 协议；绝不调用 `subagents.sendMessage`/唤醒，绝不复用、恢复或附着到旧子代理，也绝不读取 Tower 或 worker 的会话日志。简报保留 repo、mission、worktree 与 Rules 各段，并新增一个专门的 **Tower-authored context summary** 段，其标题说明这是 Tower 为该 worker 编写的有界摘要、**不是旧会话记录**，也不是 fork 或继承的会话；摘要正文就是 `instructions` 原文。它不会再次作为 `Extra tower instructions` 重复（该段只保留给 `fresh` 与 `worker:<name>`）。未写入摘要的信息不会到达 worker：只在 Tower 对话中出现、未写进摘要的决定不会出现在简报中。`fresh` 默认路径与 `worker:<name>` 的简报字节与语义保持不变。spawn 返回、roster 行与 attempt 记录 `context:"tower"`、`environment:"fresh"`、`summarySource:"tower"` 与 `summaryChars:<N>`（摘要正文本身永不持久化）；持久 attempt token 行与 spawn 活动行携带同样的来源与长度。`attemptId` 遵循同一幂等规则：首次持久 attempt 写入消耗令牌，同一令牌（即使摘要相同）的重试会以 `duplicate-attempt-token` 拒绝，不会发生第二次激活或 `sendMessage`；预写阶段被拒绝的调用不消耗令牌。状态 schema 仍为 v5；`summarySource`/`summaryChars` 是 schema v5 上可选增量的 attempt、roster 与 token 索引来源字段，由 state semantics 校验（`summarySource:"tower"` 只能与 `context:"tower"` 同现，`summaryChars` 为 1–8,000 的整数）。

**已安装宿主的实测限制（DSH 0.3.0-rc.4，M302 证据）。** 现成托管 `subagents.startActivation` 总是新建独立子代理，没有 fork/resume/source/cwd 参数；已停止的 `tower-worker` 子代理不能通过现成托管 API fork。Phase 1 唯一的原地（warm）resume 途径是现有消息驱动的 `subagents.sendMessage(exec.agent, target.agentId, [briefing], {signal})`：只有环境谓词全部通过后才向指定已停止子代理调用恰好一次，由宿主恢复同一会话及其保存的 preset/cwd。不使用私有宿主 API 或底层 `ctx.agents.resume`。原地 resume 在消息送达时返回 `resumed:true`、`messageId`、`environment:"reused"`，其激活对象没有完成结果 promise（`wait:true` 会返回 `waitUnsupported:true`）；后续完成/看门狗、interrupt 或死亡写入会正常关闭新的 attempt/turn。Tower 不声称复制 transcript：原地 resume 能看到自己的旧 transcript，而重建 worker 只有全新上下文 + 有界检查点简报，**不会复制 transcript**。

**原地复用谓词（全部满足才复用）。** 目标必须是本 mission 的已停止 worker 行并具有记录中的 `agentId`；目录观测必须是权威的（至少一个后代）且报告该子代理未运行（不在目录中只是缺少证据，不等于停止）；该行没有仍 open 的旧 attempt；mission 记录了 worktree，路径是真实目录（非符号链接/junction）、是本仓库已注册的 git worktree（相同 git common dir）并通过 Tower 所有权校验（真实路径、附着在记录的分支上、非 detached）；roster 的 `cwd`/`branch` 与 mission.worktree 一致；记录的父会话匹配当前 Tower 会话；HEAD 是可读的完整 commit，且是旧 attempt 记录 tip（`lastTip ?? startTip`）的后代，记录 tip 本身可取回。允许脏文件和未跟踪文件，并在原地保留。停止状态无法证明（目录不可读/为空/unknown，或旧 attempt 仍 open）时 fail closed，不唤醒。

**原地 resume。** Tower 在状态锁内先写入新 attempt 与短暂的 `resumeClaim`，恰好调用一次带截断检查点简报的 `sendMessage`，成功后在一次状态写入中确认：同一行/同一 agentId 回到 `active`，获得新的 `spawnedAt`、`generation`、`environment:"reused"`、`context`、`checkpointId`、`resumeOf`，并打开一条 `wake` turn（`promptedBy` 为消息 id）。旧结果事实保留为 `previousOutcome`、`previousState`、`previousAttemptId` 等；旧 attempt 保持 ended。新 attempt 记录 `environment:"reused"`、`context`、`requestId`、`checkpointId`、`resumeOf`、`priorCause`、`priorResumable`、`startTip`、`lastTip`。若 `sendMessage` 抛错或未送达，Tower 清除 claim，把该行标为 `failed`（绝不保持 active），并以分类后的 cause、`resumable`、`remedy` 关闭新 attempt；调用方得到 `invalid-transition`（宿主报不可恢复时为 `agent-not-resumable`），`details {reason, resumable, remedy}` 给出提示。恢复是一次使用新令牌的显式调用。

**从检查点重建环境。** 环境无效/缺失/外源/陈旧时，`auto`（或总是 `recreate`）绝不唤醒旧子代理：选择 tip 是可取回的完整 commit、且是旧 attempt 记录 tip（`lastTip ?? startTip`）祖先（或相等）的最新检查点；tip 缺失、不是 commit 或不是祖先的检查点会被跳过；若没有有效检查点则以 `invalid-transition`（`details.reason:"no-valid-checkpoint"`、`resumable:false`）拒绝并提示记录检查点或使用 `context:"fresh"`，绝不静默回退 fresh。否则在状态写入中退役旧行（`retired`、`outcome:"replaced by <新名>"`、保留 `previousOutcome`），在检查点 tip 创建**全新**分支/worktree（`<mission 分支>-r2`、`-r3`…，位于 worktree root 下，绝不复用/覆盖旧 checkout 或旧分支），以默认下一个空闲名（`<target>-2`…）启动一个全新 worker（除非显式给出未占用 `name`），并在 attempt/roster 行记录 `environment:"recreated"`、`checkpointId`、`resumeOf`、`priorCause`、`priorResumable` 与新 `worktree`。检查点简报追加在常规 worker 简报后并限制总长 6000 字符：包含检查点 id/序号/tip、任务快照计数、开放任务（最多 20 条、文本截断）、最后 worker 报告/残留摘录（≤1200 字符）、有界 `git diff --stat`（≤1200 字符），并如实说明未复制 transcript、旧 checkout 中未提交改动不在新 checkout 中。重建是检查点引导的全新上下文，不是原生 transcript 继承。

**检查点（`mission.checkpoints`，schema v5 增量可选）。** 条目为 `{id, seq, at, tip, tasks, note, source, attemptId?, rosterName?}`：`id` 为 `ckpt-<missionId>-<seq>`（单调递增、永不复用），`at` 为 epoch ms，`tip` 为可取回的完整 40 位 commit，`tasks` 为紧凑快照 `[{text, status}]`，`note` 最多 500 字符，`source` 为 `explicit` 或 `task_done`，并带捕获时该 mission 的 **worker attempt**/roster 来源：按当前 worker roster 属主（`mission.owner` 匹配的 worker 行，否则最新非 retired worker 行）取该行最新 attempt；即使 reviewer attempt 是 mission 上最新启动的 attempt，也绝不算作 worker 来源；若没有 worker attempt（如 mission 尚未 spawn，或由 tower 直接记录且无 worker 行）则省略来源且不推进 `lastTip`。每个 mission 最多 **24** 条、序列化后最多 **32,768 UTF-8 字节**，超出时先裁剪最旧条目；任务快照最多 **40** 条、每条文本截断到 **160** 字符。`mission.checkpointSeq` 记录最后分配的序号；当检查点 tip 是 worker attempt 先前记录 tip（`lastTip ?? startTip`）的后代时推进该 attempt 的 `lastTip`。推进是在状态锁内的 compare-and-swap：锁外准备返回 ancestry 证明看到的 recorded tip（`expectedTip`），锁内仅当同一 worker attempt 当前 recorded tip 仍等于该值时才推进。较旧的捕获若晚于较新推进才提交，仍作为检查点记录，但绝不回退 `lastTip`；有效候选选择也会优先更靠后的有效祖先 tip，而不是 seq 更高的迟到旧 tip 捕获。Survey 不携带检查点。显式捕获为 `tower_mission({id, checkpoint:{note?}})`：仅 Tower 可用的单 mission 动作（worker/reviewer 得到 `not-authorized`，bulk 形式拒绝），在状态锁内记录当前 mission 分支 tip 与任务快照；分支 tip 不是有效完整 commit 或形状不允许时干净拒绝。`task_done`（单条与原子 bulk，每次完成一个一致快照）自动捕获：每个 mission 先在锁外读取一次分支 tip，再与任务编辑写入同一 state revision，note 为 `task done: <text>`；无有效分支 tip 时 `task_done` 仍成功，不写入伪造 sha，并追加 `checkpoint skipped after task_done: …` 活动行。`tower_inspect` 的 `missionId` status detail 在 `detail.mission.checkpoints` 与 `detail.checkpoints` 展示有界检查点列表（最旧在前，默认 dashboard 行不带）；attempt 投影含 `requestId`、`environment`、`context`、`checkpointId`、`resumeOf`、`priorCause`、`priorResumable`、`startTip`、`lastTip`、`tip`；单 agent 的 roster/status 行展示 `environment`、`context`、`checkpointId`、`resumeOf`、`lastAttemptId` 及旧结果事实。

## 角色

roster 角色由 `exec.agent` 与 roster 共同决定。mission 级工具（`tower_interrupt`、
`tower_init`、`tower_plan`、`tower_spawn`、`tower_merge`、`tower_rebase`、`tower_teardown`）
**仅限控制塔**，`tower_init({op:"adopt"})` 与 `tower_mode` 的写操作也一样。`tower_complete` 与 `tower_review` 分别由 worker/survey 与 reviewer 角色会话挂载；控制塔会话不挂载它们，误用会得到 `not-authorized` 提示并给出 `tower_spawn` 角色入口或切换模式的替代路径。`tower_reload`
仅限控制塔，并且是 `host/tool-profiles.js` 中唯一登记为仓库可选的工具：它可以在没有仓库时
运行以重载损坏的 profile；#274 下无仓库逃生通道保持可用；该工具不接受仓库参数，传入的 `repoRoot` 会作为未声明键以 3.0.0 迁移消息拒绝（#277，仍受 `tower-hmr` 组件行控制）。
`tower_batch` 的 create/close/abandon、`tower_resource` 的 acquire/release、`tower_import`
以及 review-exemption 规划仅限控制塔；`tower_import` 的只读 `status` 动作对 roster 角色开放。worker 调用 `tower_mission` 时只能使用
`task_done`/`task_drop`/`task_start`/`task_stop`/`blocker`/`note` 以及一个待决的 widen 请求
（`request:{scope,reason,allowMissingScope?}`）；状态变更、scope 编辑与扩大、`deferred`、`clear_blockers`、`resolveWiden` 与 `completed`
仅限控制塔（完成必须走 `tower_complete`）。roster 中的 reviewer 可以读取 finding，但不能修改；它可在自己的 `tower_review` 结论上附带一个待决 `request`。所有请求都只由控制塔通过 `tower_mission({resolveWiden})` 处置。
违规会抛出 `[tower:not-authorized]` 或 `[tower:invalid-transition]`。

## 工具

| 工具 | 参数 | 用途 / 说明 |
|---|---|---|
| `tower_init` | `op?`（`init` 默认 / `adopt`）、`base?`、`auto_git_init?`、`snapshot_dirty?`、`reanchor?`、`retire_missing?`、`retireUnreadable?`（别名 `retire_unreadable`）、`confirm?` | `op:"init"` 创建 `<git-common-dir>/dsh-tower/state.json`。它不接受仓库参数，只初始化会话 cwd；自 3.0.0 起携带 `repoRoot` 的调用会作为未声明键以 3.0.0 迁移消息拒绝（#277），即使值等于 cwd 也一样。非 Git cwd 仅在该确切 cwd 且 `init.autoGitInit` 已启用时可被初始化：Host 在取得任何锁或执行 `git init` 之前先通过 `userQuestions` 询问人类（规范化 cwd、现有文件数量、未跟踪且不会进入 mission worktree 的警告、确切的 `git init` + 一次空初始提交 + `tower_init` 步骤；选项 `Initialize anyway`/`initialize` 与 `Cancel`/`cancel`）；只有 `initialize` 回答才会运行不带额外参数的 `git init`（遵循 `init.defaultBranch`）并创建一次空初始提交（已配置的 `user.name`/`user.email`，否则 `dsh-tower <dsh-tower@localhost>`），而 `auto_git_init:false` 总是拒绝且不弹提示，`auto_git_init:true` 只能确认已启用的策略。拒绝/取消/未回答返回 `approval-declined` 且零副作用，同一回合直接失败不再询问，后续回合可重新询问；没有 `userQuestions` 服务时为 `approval-unavailable`。获批的引导会在 `<git-common-dir>/dsh-tower/init-authorization.json` 原子写入权限 `0600` 的 marker；`tower_init` 失败时保留仓库与 marker，重试会将其折叠进可选 `state.authorization`（schema 仍为 v5）而不再询问，随后删除 marker。现有 `tower/init` 结果/事件与一条 init 活动行记录授权摘要；doctor 不新增旧仓库授权检查。损坏的 `.git` 一律拒绝且绝不交给 `git init`，已有 Git 根目录但 HEAD 处于 unborn 或 orphan 时会以“先创建初始提交”拒绝，不弹提示也不自动提交。`snapshot_dirty` 记录一个游离快照提交作为 mission 基线；`reanchor` 仅在没有非终态 mission 时修改基线（拒绝时会列出阻塞的 mission id）。`op:"adopt"` 把 roster 与持久目录对账：可证明已消失的 agent 会被标记为 retired（默认），或标记为 `missing`（`retire_missing:false`）。`op:"adopt"` 还会返回 `missions[]`：对每个有 worktree 记录的非终态 mission 做只读残留报告，字段为 `{id, status, branch, tip, lastCommit:{sha, at}, worktreePath, dirty:{files, paths, sample}, lastActivityAt, class, suggestedAction}`；`class` 为 `dirty`、`clean`、`unmerged`、`missing`、`external` 或 `unknown`，`suggestedAction` 给出下一步（干净时为 `none`）。它不改变 `retire_missing` 语义。adopt 的读取是有界的：每个不同父目录的读取都会与一个单父截止时间（20000 毫秒，观测默认值）赛跑，未在时限内回答的父目录在 `parentStatus` 中记为 `unavailable: observe-timeout`，`parentAuthoritative[parent]` 为 false，`activity` 只保留真正观测到的行——超时的目录绝不会被当成空目录。回复带有 `counters {parents, deadlineMs, timedOut, unreadable, cancelled, empty, authoritative}` 以及两条活动行 `adopt: catalog` 与 `adopt: worktrees`。无法读取的父目录会让其行保持 `unjudged`；受支持的出路是操作者动作 `retireUnreadable:true`（或一个 roster 名称）并同时给出 `confirm:"RETIRE_UNREADABLE_CATALOG"`：它只退休同一调用中父目录确实读不到的行，在每行写入 `outcome`/`outcomeAt` 与 `retiredBy:"tower"`，并追加一条点名父目录与失败原因的活动行；缺少或错误的 `confirm`、已退休的行、以及目录已给出权威回答的行都会被拒绝（权威回答证明该行仍然存活，因此不属于“目录不可读”退休）。两个 op 都仅限控制塔。 |
| `tower_plan` | `missions[]`（`title`——可打印 Unicode，NFC 规范化，≤120 字符、`scope[]`、`tasks[]?`、`deps[]?`、`kind?`——`build`/`survey`/`artifact`、`artifacts[]?` ≤20、`context?`、`references[]?` ≤20、`reviewPolicy?`、`reviewExemptionReason?`、`allowMissingScope?`、`key?`），`dry_run?` | 创建 mission `M1..`；重叠的 build scope 会自动加依赖；拒绝未知依赖与依赖循环。`dry_run:true` 执行全部校验但不写状态、不创建 mission、不递增 revision：返回 `{dry_run, ok, revision, missions:[{index, key?, wouldBeId, title, kind, scope, deps, overlaps}], problems}`，其中 `wouldBeId` 是该 mission 将获得的 id，`deps` 已解析为 id，`overlaps` 列出与之 scope 重叠的已规划或开放 mission，`problems` 是完整问题列表（`kind` 为 `scope`/`mission`/`key`/`deps`/`cycle`/`component`），而不是只报第一个错误。真实创建失败时也会在 `details.problems` 中给出同一完整问题集。每个 mission 的 `key` 是本次调用中供 `deps` 引用的 plan 局部句柄（去除首尾空白、≤64 字符、不能呈 `M<n>` 形态、必须唯一且不会持久化）；依赖可以写已有 mission id、key 或 would-be id，循环仍会在创建任何内容之前被拒绝。它会先检查检出：HEAD 不是 `state.base` 时以 `[tower:base-mismatch]` 拒绝（同时给出两侧与补救路径），且不写任何状态。mission id 保持 ASCII（`M1`、`M2`）；不可见字符与超长标题会以 `invalid-argument` 拒绝。`kind:"artifact"` 在 `artifacts[]` 声明具体的交付物路径（不能是 glob，且必须位于 scope 内）；完成前这些路径必须已提交在分支末端，合并还要求人类接受该末端。`reviewPolicy:"none"` 需要非空理由；审查门禁开启时，preflight 还要求 `gates.allowReviewExemption`。`scope` 是相对仓库根目录的文件 glob 列表；目录形态的条目（`docs/guide/`，或规划时已存在的裸 `docs/guide`）会存成显式的子树 glob `docs/guide/**`——见下文“scope 条目”。规划时每个条目都会与 `git ls-files` 对照：落在已跟踪目录内却匹配不到任何已跟踪文件的条目会以 `invalid-argument` 拒绝，并指出最近的已存在前缀与该目录下最多 5 个已跟踪候选。若该路径确实是 mission 将要创建的，在对应 mission 上传 `allowMissingScope:true`；接受行为会记录为一条 `scope.unverified` 活动条目，存储的 scope 不变。在已有 planned/active build 工作时规划 `**` mission 还会返回非阻塞的 `broad-scope` 警告（见下文“planned 编辑、defer 与暂停”），指出它会把哪些 mission 挡在围栏外。 |
| `tower_mission` | `id`（别名 `missionId`）或 `missions[]`（每项 `{id, ...同名字段}`）/ `ids[]` 简写、`atomic?`、`status?`、`task_done?`、`task_drop?`+`task_drop_reason?`、`task_add?`、`task_start?`、`task_stop?`、`blocker?`、`clear_blockers?`、`note?`、`scope?`（完整列表或增量 `{add, remove}`）、`allowMissingScope?`、`widen?`、`request?`、`resolveWiden?`、`deferred?`、`pause_cause?`、`authorization?`、`record_check?`、`fold_notes?`、`accept?`、`accept_note?`、`full?` | 更新单个 mission。`task_add` 在任务列表尾部追加 1–20 个非空字符串（每个 ≤200 字符），状态为 `open`，且不会重排既有任务索引；planned、active、paused、blocked 的 mission 都允许，completed、merged、abandoned 会以 `invalid-transition` 拒绝且不改变状态。因此追加的 `open` 任务会一直阻止 `tower_complete`，直到被完成或丢弃。`task_start` 启动第一个包含该文本的任务（`open` → `in_progress`）；每个 mission 最多只有一个进行中的任务，因此第二次 start 会以 `invalid-argument` 拒绝、点名正在运行的任务并给出两条出路（`task_done` 或 `task_stop`），若匹配到 `done`/`dropped` 任务则点名它当前的状态。`task_stop` 把进行中的任务退回 `open`；没有进行中任务、或文本指向另一个任务时拒绝。`task_done` 可以完成进行中的任务。`in_progress` 持久化在 `state.json`（schema v5，无需迁移），是任务状态而非 mission 生命周期状态；暂停或放弃 mission 会在同一次状态写入中把进行中的任务退回 `open`。worker 可安全使用的字段是 task/blocker/note；不能在这里设置 `merged`。暂停的 mission 记录 `pause_cause`（user/failure/resource/dependency）；planned mission 暂停时必须显式给出原因，`status:"planned"` 会把暂停的 mission 退回规划（清除原因，无需授权），而恢复到 `active` 仍遵循 `mode.requireResumeAuthorization`。`scope` 编辑 planned mission 的围栏（保持 planned）、扩大 active 或 completed 的围栏（并启动它），遵循与规划相同的“必须匹配已跟踪文件”规则与目录展开。`scope` 搭配 `allowMissingScope:true` 可接受尚不匹配任何已跟踪文件的条目（mission 将要创建的路径），适用于 plan、planned 编辑或扩大；接受行为记录为一条 `scope.unverified` 活动条目，该标志不会写入 mission。`deferred` 让 planned 或 active 的拥有路径（build 或 artifact）mission 退出 widen 排序：为 true 时，其他 mission 的编辑或扩大可以与其 scope 重叠，传 false 重新加入；该标志只在 mission 处于 planned/active 时影响排序决策。仅 worker 可用的 `request:{scope,reason,allowMissingScope?}` 在 mission 的有界 `widenRequests` 历史中记录一条待决 widen 请求（`wreq-<mission>-<n>`；每 mission 最多 50 条，只淘汰最旧的已处理记录，绝不在未解决时静默丢弃），不改变 scope、scopeGeneration、status、deferred 或 owner：同一 revision 写入记录、一条 `mission` 活动行并通知控制塔 inbox。`scope` 同时接受增量 `{add, remove}` 形状且保留未列出的路径；`resolveWiden:{requestId,approve,mode?,status?,dryRun?}` 是仅限控制塔的原子决策（同一决策幂等、重新校验已跟踪路径、只提升一次 revision、不遗留邻居 deferral、`dryRun` 只预览不写状态）。详见[widen 请求与原子 resolveWiden](#widen-请求与原子-resolvewiden-251)。`fold_notes:true`（仅控制塔、仅单条形式）是 review note 通道的审计动作：把本 mission 自己的 open review note 标为 `folded`，并为每条 note 追加一条 `done` 历史任务（`folded review note N3.2: …`），供发版准备引用为完成证据。整个调用只提升一个 revision、只记一条 activity，从不重开或阻塞 mission，并拒绝 review 行属于其他 mission 的 note。详见[阻塞性 finding、review note 与 filed finding](#阻塞性-findingreview-note-与-filed-finding)。`record_check:{ name, ok, commit?, detail? }`（仅单条形式）记录一次在 Tower 之外执行的检查（手工 gate、CI 任务），只对完成报告已声明的 check 生效：它把 `{name, ok, commit, recordedAt}`（以及 `detail`）追加到 mission 的 `checkRuns`（最多 50 条），并只提升一个 revision。`name` 必须是完成报告已声明的 check（`completionReport.checks`）；未声明的名字会以 `invalid-argument` 拒绝并列出已声明的 check，且该字段不能与同一次调用中的其他更新同时使用。`commit` 默认取 mission 分支末端，显式传入时必须是 40 位小写 sha。preflight 每次读取都会把记录的 commit 与分支末端比较：在末端运行的记录解析为 `passed at <sha>` 或 `failed at <sha>`；rebase 后留在旧 commit 上的记录显示为 `no recorded run at <tip>`（旧 sha 仍可见）并重新给出警告。`accept:true` 记录人类对 artifact mission 已提交末端的接受：工具会通过 DSH 审批通道询问人类，并把当前分支末端写入记录；没有该通道时以 `approval-unavailable` 拒绝，任何参数都不能让接受变成 agent 自批（worker 调用会以 `acceptance-human-only` 拒绝）。批量形式是一个封闭对象：`missions` 每项携带与单条形式相同的字段（除 `accept`/`accept_note`，接受仍只限单条），`ids` 只应用生命周期字段，`atomic`（仅批量、默认 `true`）使整批 all-or-nothing——只增加一个 revision，每个 mission 一条活动外加一条 `mission.bulk` 记录，非法或未知 id 会在任何写入前回滚整批；`atomic:false` 按顺序应用并逐项报告 `{id, ok, mission?, error?, code?}` 与成功的 mission。默认回复是摘要 `{revision, mission: missionSummary, changed}`（批量：`{revision, atomic, missions, results}`，逐项带 `changed`），`changed` 点名被触碰的字段（`status`、`note`、`tasks`、`scope`、`blockers`、`deferred`、`folded_notes` 等），调用方无需完整对象即可知道发生了什么；`full:true` 返回此前的完整对象。 |
| `tower_inspect` | `view`（`status`/`roster`/`diff`/`preflight`/`findings`/`doctor`）、`missionId?`（diff/preflight/findings 必填）、`maxBytes?`、`offset?`、`limit?`、`includeGate?`、`includeArchived?`、`format?`、`checks?`、`compact?`、`fields?`、`reviews?`（`none`/`verdicts`/`full`；带 `missionId` 的 `status` 默认 `verdicts`；其他视图以及不带 `missionId` 的 `status` 忽略）、`detailFields?`（别名 `detail_fields`；带 `missionId` 的 `status`：投影后只保留 `detail` 的顶层键）、`sinceRevision?`（别名 `since_revision`）、`agent?`、`tail?`、`stat?`、`plan?`（preflight：默认 true；`false` 跳过 resolution plan） | 六个只读视图共用一个工具（#163 Phase 3；`findings` 由 #282 新增）。`findings`：每个 Tower 分配的 id 一行，包含 `severity`、`file`、`line`、`status`、`openedRound` 与 `closedRound`；`findingsLegacy` 保留 #282 之前没有 id 的散文轮次（不回填 id），`open` 按 severity 计数。`status`（面板、单个 mission 详情、分页与 markdown 看板；面板与详情都报告 `pendingWidenRequests:{count, oldestAgeMs}`（空队列为 0/0），带 `missionId` 时 `detail.mission.widenRequests` 携带请求历史；`offset`/`limit` 分页（缺省 20，最大 100；回复包含 `total`/`offset`/`limit`/`nextOffset`——一页绝不是整张表，见 [status 的分页契约](#status-的分页契约)）；`fields:["id","status"]` 把每个 mission 行精确投影为指定字段，绝不作用于 `detail`；`detailFields:["mission","reviewCount"]` 在投影后只保留 `missionId` 详情的这些顶层键（未知键会被省略，两个参数不会跨层级生效）；`reviews` 与 `detailFields` 在所有视图上都可接受，只在带 `missionId` 的 `status` 上生效；`reviews` 决定带 `missionId` 的 `status` 详情返回多少 review 内容（#250）：`verdicts`（默认）为每条关联 review 行保留一个紧凑裁决头（`id`、`seq`、`round`、`status`、`mergeVerdict`、`reviewer`、`reviewerRole`、`reviewedCommit`、`at`），不返回 `notes`/`findings`/`decision`/`checks` 正文；`none` 返回 `reviews: []`；这两种有界模式都附带 `reviewCount`（详情加载的关联 review 行数）；`full` 返回与以前相同的回复（忽略键顺序）：同样的顶层信封、完整 review 行且不附带 `reviewCount`；`verdicts` 与 `none` 只投影 `detail.reviews` 并新增 `reviewCount`（加载进详情窗口的关联 review 行，最新至多十条）；默认已从 `full` 改为 `verdicts`，需要正文时传 `reviews:"full"`；归档 mission 详情遵循同样的投影规则；`missionId` 读取只 enrich 所请求的 mission，绝不组装整个 mission 索引，但仍读取一次紧凑归档索引，因此回复保留历史数值型 `archivedMissions` 与 `archive` 视图；归档 mission 仍读取其归档摘要与记录；每个 mission 行与 `missionId` 详情还带有派生的 `execution`（有任务处于 `in_progress` 时为 `executing`，否则为 `idle`）与 `taskInProgress`（进行中任务的文本，或 `null`）——这是任务列表的投影，不是生命周期状态；`format:"markdown"` 始终渲染完整看板，`sinceRevision` 只过滤 JSON 输出；`sinceRevision` 只保留在该 state revision 之后被逐行标记的行：`missions` 是过滤后的 mission 列表，`roster` 是过滤后的 roster 行**数**——roster 行本身来自 `roster` 视图（`agent`/`tail`），该视图忽略 `sinceRevision`；只有 spawn、interrupt 与 roster 写路径会给行打标记，而 `tower_plan`、`tower_mission`、`tower_complete`、`tower_test`（test-run 回执）、merge、review 与 worktree 写路径不写标记，正数时会漏掉这些变化（`0` 表示不过滤并返回全部行）；带 `missionId` 的 `status` 返回该 mission 的投影详情（见上文的 `reviews`/`detailFields`）并忽略 `sinceRevision`；归档摘录不带标记，因此正数时 `includeArchived` 不会追加任何归档；test-run 回执（`testRuns`）只出现在 `missionId` 详情中，列表行里没有；每条回执带有持久 `id`（`run-N`），completion check 可用 `runId` 引用；带 worktree 的非终态 mission 还带 `worktreeDirty` 与 `uncommittedPathCount`，每个 mission 最多做一次有界 `git status` 读取，读不到时值为 null）、`roster`（子代理目录的实时活动、`stale` 标记、`lastObservedAt`（最后一次权威目录观测），以及死 agent 诊断字段 `failureReason`（最近一次激活失败的原因；任何非失败结果都会清除它）与 `previousOutcome`（被替换者退休前的 outcome）；`agent` 按名称或 agent id 选一行，`tail` 只保留最新 N 行；带 `agent` 时，`roster` 只返回该行的 `{agent, activity: [{at, event, text}]}`，不返回整张表（`tail` 默认 5，最大 50），`status` 带 `agent` 时只返回该行及其绑定 mission 与有界活动，而不是整个面板（`agent` 与 `missionId` 互斥；`status` 不带 `agent` 时是面板，没有可截断的 tail：`status` 上的 `tail` 必须搭配 `agent`，否则以 `invalid-argument` 拒绝而不是静默忽略（`roster` 不带 `agent` 时 `tail` 仍只保留最新 N 行）。带 `compact:true` 时，这两个 agent 视图只保留身份 `{name, role, missionId, state}`（`status` 还保留绑定 mission 的 `{id, status, kind}`），有界活动仍作为独立字段。）、`diff`（mission 分支的 merge-base diff；`stat:true` 用逐文件 `{path, added, deleted}` 计数替代 `patch`/`truncated`，二进制文件两项的值是 `null`，绝不返回 patch 字节；`git diff --numstat` 探测与其余范围读取共享同一次 `tower.diff` 的预算、abort 信号与 raced deadline（F293-3）：numstat 卡住/超时/溢出时返回显式的 `degraded`/`budgetExceeded`/`truncated` 降级视图且不伪造 `stat`，视图绝不自行补发探测或在可能为空的降级 ref 上运行 Git）、`preflight`（合并门禁结果 `{ok, status, blockers[], warnings[], order[], cycle, ...}`；`status` 为 `"complete"`，或视图自身的 60000 毫秒预算在全部检查完成前耗尽时的 `"partial"`——partial 回复还带 `phase`（花掉预算的检查：`activity`、`gate`、`state` 或 `plan`）、`unfinished`（每个未执行的检查及原因）、`hint`、`elapsedMs` 与 `deadlineMs`；已经算出的 blocker 仍留在 `blockers[]`，但 partial 结果绝不是干净的结论：只有 `status:"complete"` 且 `blockers[]` 为空才表示“没有 blocker”；`warnings` 只作提示，绝不进入 `blockers[]`，也不改变 `ok`——例如已声明的 completion check 在 mission 当前分支末端没有已记录 run 时给出 `checks-unverified`（带 `state` 与 resolution：`passed at <sha>`，带来源时为 `passed at <sha> (worker|reviewer receipt by <name>)`；`failed at <sha>` 同样可带来源后缀；`no recorded run`；只有旧 commit 有记录时的 `no recorded run at <tip>`；回执来自其他 mission 或来源不可接受时的 `not admissible (<原因>)`；带来源的通过行还带 `by` 与 `role`；结果另带 `checks` 数组，为每个 check 给出解析），以及 mission 的 review 仍带有 open note 时给出 `review-notes-open`（#221）；每个 blocker 带有序的 `resolution`，结果顶层带 `order`——依赖合并按祖先优先，随后是 `rebase`，再是其余步骤——以及 `cycle`：`null`，或一个指出相关 mission id 的 `dependency-cycle` 结论与 `break-dependency-cycle` 步骤；不能合并的依赖（survey）给出的步骤是完成它（`complete-mission`），而不是合并它；这里只做诊断，绝不自动 merge 或 rebase；`plan:false` 跳过 resolution plan——一旦存在 blocker，这是最贵的一步：回复保留门禁的 `blockers` 但去掉 `resolution`，`order:[]`、`cycle:null`，只有确实有 plan 可省略时才带 `hint`；artifact mission 报 `acceptance-missing`/`acceptance-stale`，而不是 review blockers）、`doctor`（环境与 state/git 锁健康，含 Ralph 姿态；`checks:true` 只返回 `{ok, checks}` 且保留完整检查行；`compact:true` 返回有界摘要 `{ok, total, counts, checks}`（#368）：`total` 是完整检查行数，`counts` 按状态计数（始终包含 `pass`/`warn`/`fail`/`skip`，并计入报告中实际出现的其他状态）且总和等于 `total`，`checks` 只列出未通过的行并完整保留其原有字段（`id`、`status`、完整 `detail`、`action` 及文案）。通过的行被省略（数量即 `counts.pass`）；`checks` 缺失或格式错误时退化为零行而不抛错；两者同时给出时 compact 优先）。从不写状态或 git；输出与原来的独立工具一致，并带 `view` 字段。diff/preflight 需要 `missionId`；roster/diff 仅对已知 roster 角色开放。 |
| `tower_spawn` | `missionId`（别名 `id`）、`op?`（`spawn` 默认 / `takeover`）、`role`（`worker`/`reviewer`）、`name?`、`instructions?`（额外 tower 指令；`context:"tower"` 时为必填的有界 Tower 摘要）、`worktreeRoot?`、`wait?`、`includeDirtyBase?`、`context?`（`fresh` 默认 / `worker:<name>` 已停止 worker 恢复 / `tower` 有界 Tower 编写摘要）、`environment?`（`auto`/`reuse`/`recreate`，仅 `worker:<name>` 上下文）、`attemptId?`（可选幂等令牌，≤120 个安全字符）、`full?` | 准备或复用 worktree 并启动子代理。`context:"tower"`（ADR 0019 Phase 2）要求 `instructions` 为非空、至多 8,000 个 Unicode 字符的 Tower 编写摘要；缺失、空白或超长摘要，reviewer/survey 角色或形状，`op:"takeover"` 与显式 `environment` 都会在任何写入前以 `invalid-argument` 拒绝且不启动子代理。有效的 tower 调用只走普通 fresh 冷启动、使用 worker preset：绝不 fork 或读取 Tower 对话或任何 transcript，绝不发送 warm 消息或恢复旧子代理，只在简报中新增一个明确标注为有界 Tower 摘要且不是旧会话记录/不是 fork 的段落（摘要不作为 Extra instructions 重复，未写入摘要的事实不会出现），保持 fresh 与 `worker:<name>` 的语义和字节不变，并在 spawn 返回、roster 行与 attempt 记录 `context:"tower"`、`environment:"fresh"`、`summarySource:"tower"`、`summaryChars`（token 索引与活动行只记来源与长度，绝不记录摘要正文）。`worker:<name>` 的条件、复用谓词与检查点回退见上文“worker 上下文、有界 Tower 摘要、检查点与幂等尝试”。worker 使用 `tower-worker`；reviewer 要求 mission 为 `completed`，并使用只读的 `tower-reviewer`；`review.mode:off` 时 reviewer 角色会以 `[tower:review-disabled]` 被拒绝。`op:"takeover"` 替换已不再运行的 worker 条目（ownerGeneration 递增）；旧的 `takeover:true` 字段会以替代路径报错。`wait:true` 等待结果，上限由 `spawn.maxWaitMs`（默认 90000）决定；旧的 `waitMs` 字段会指向该配置路径报错。每个 mission 只能有一个活跃 worker；`spawn.maxLiveWorkers` 限制整个仓库。报告在 `worktree` 里给出放置方式：分支工作树为 `{path, branch, baseCommit}`，读取共享检出或游离 sandbox 的 survey 为 `null`。spawn 在准备前执行同样的基线检查，检出不匹配时不会启动任何 agent。`spawn.nodeModules:"link"` 时，spawn 会把 `<worktree>/node_modules` 创建为指向基线检出已安装 `node_modules` 的 junction，并在 `mission.worktree.nodeModulesLink` 与 roster 行上记录 `{target, path, createdAt}`；目标必须已经存在（否则以 `invalid-argument` 与补救建议拒绝），报告中的 `nodeModulesLink` 与之相同。整个预检——仓库队列加上直到 roster 预约的每一次读取与写入——都在同一个
`spawn.preflightTimeoutMs` 截止时间（默认 180000）之下运行，因此无法推进的 spawn 不会挂起，而是以
`[tower:spawn-unavailable]` 与 `details {phase, elapsedMs, rollback?}` 失败并指出它到达的阶段。只有本
mission 自己的非终态 roster 行会贡献目录读取（#239），因此全新 spawn 不读取任何目录，而 takeover 只读取
一个父会话并复用那次观测。在 `observe` 阶段到期时，错误会指出该阶段、已耗时间以及慢在目录读取，并建议
重试或提高该键，而不是建议启用一个已经应答的服务。`rollback` 从可能写入的阶段（`provision` 起）开始出现，之前没有，因为那时还没有写入任何东西。截止时间会
在两次写入之间真正中止预检：预检已经完成的写入（预约、worktree、游离 sandbox）会在失败返回之前被释放，
`details.rollback` 逐项报告 released、removed、`none`，或无法撤销时的 `kept` 及路径与原因——只有这种情况
才把清理留给你。`reviewer` 是看起来反常但正确的放置方式：它只为简报借用被评审 mission 已完成的 branch
worktree，自己创建的只有分离的 review checkout，因此 `rollback.worktree` 为 `kept`，而它真正创建的
checkout 会按路径单独清理。该释放最多等待两秒：若 unwind 仍在运行，`details.rollback` 会是
`{status:"pending", note}` 而不是逐项报告，最终结果记入活动日志——`pending` 意味着去读日志，而不是
那些写入仍然存在。同一个仓库内等待其他 spawn 超过该上限时，以 `phase:"queue"` 与 `{waitedMs, depth}` 失败，
`tower_inspect({view:"status"})` 以 `spawn.depth` 与 `spawn.oldestWaitMs` 报告实时队列。`wait:true` 超时会在报告里返回 `timedOut:true` 与 `timeoutMs`，并写入一条活动日志；它绝不改变 roster 行（子代理可能仍在运行，仍可被 takeover）。预检中的一次测试发现运行由 `tests.timeoutMs` 累计约束。同一个 mission 的前任只在存活判定为 `live` 时被拒绝。`quiet` 的前任会拒绝普通 spawn；传入 `op:"takeover"` 替换它，并以一条活动记录写下这次 takeover。`gone` 或 `unknown` 的前任不会阻塞：spawn 继续，退休前一行，并追加一条点名其判定的活动记录——内部 takeover 只是记账，不代表声称该 agent 已应答。默认回复是放置摘要：报告中的小字段（`name`、`agentId`、`role`、`missionId`、`preset`、`provider`、`worktree`、`nodeModulesLink`、`sandbox`、`created` 等）、`rosterEntry` 与 `activation:{childId}`；`wait:true` 的回复还会带上子代理的 `output`、`stopReason`、`timedOut`、`timeoutMs` 与 `diagnostic`，`full:true` 则额外给出 report 专属字段（`maxDepth`、`agentOptions`）并原样返回 receipt。 |
| `tower_send` | `to`、`subject`、`body`、`scope?`、`interrupt?`、`wake?`、`consentRef?` | 向 roster 名称、`tower` 或 `all` 发送持久消息。运行中的 roster agent 会被 steer 进当前回合；已停止的 agent 会保留消息，等下次运行时读取。`interrupt:true`（仅 tower）先停止运行中的回合再投递；它绝不终止所有权：该行保持存活并仍归原 owner，回合停止记录为 `turnInterruptedAt`/`turnInterruptReason` 以及一条 `turn interrupted: …` 活动日志——只有 `tower_interrupt` 会记录 `state:"interrupted"`。`wake:true` 为已停止的 agent 启动新回合；一旦回合启动，它会修复该行（`state:"active"`、新的 `spawnedAt`、`wokeAt`/`wokeFrom`、清空终止性结果字段），使 precheck、watchdog 与 `tower_inspect` 都能看到新回合；若该 agent 无法恢复，则抛出 `agent-not-resumable`，且该行保持不变。无法观测的活动状态（目录报错或返回空列表）绝不会被当成已停止：当该行仍存活时，`wake:true` 返回 `woke:false` 并说明未声称唤醒；当该行已非存活（`inactive`、`retired`、`failed`、`interrupted`、`missing`、`stale`）时，会在投递前拒绝该目标的唤醒并返回 `pushed:false`，消息仍留在收件箱排队、该行保持不变，等目录恢复后即可重试（`tower_inspect` 的 roster 视图可查看该行）；显式 `interrupt:true` 仍会尝试并如实回报，而不是被静默跳过。当调用方显式传入 `interrupt:true`（仅限塔）、或仓库配置设置 `send.interruptDefault: true` 时，会刻意跳过这次唤醒拒绝：这属于显式中断而非被拒绝的唤醒，因此该组合是有意设计而不是缺陷（N225.1）。每个目标的投递都受 `SEND_DELIVERY_DEADLINE_MS`（20000 毫秒，模块常量，不是配置项）与调用方的取消信号共同约束。某个目标的宿主在预算内没有应答，不会拖住整个调用或广播中的其他目标：它的回执为 `{target, pushed:false, interrupted:false, woke:false, delivered:false, timedOut:true, reason, details:{deadlineMs, waitedMs, phase:"deliver"}}`——消息仍持久化在该 agent 的收件箱中，roster 行不会被修复，也不会为该目标声称唤醒或回合停止。投递只是未确认，并非被证伪：调用返回后宿主仍可能送达该消息，因此在派生替代者之前先读取 roster（参见英文 runbook 的 “A wake that does not answer” 一节）。每个超时都会写入一条 `type:"send"`、`phase:"deliver"` 的活动日志。若调用方的信号在投递期间中止，调用会在 `recordDelivery` 之前以目录化的 `cancelled` 失败，并带有 `details.phase:"deliver"`，同时写入一条对应的活动日志。`consentRef` 记录用于审计。受 `send.maxPerMinute` 限速。 |
| `tower_inbox` | `limit?`、`include_read?`、`minWaitMs?`（0–60000，默认 0） | 读取并确认发给调用者的消息；回复报告 `counts {pending, deadLetter, total}` 并标记返回的死信；`pending` 只统计仍需要决定的消息，而不是普通的子代理完成（#333）；未读消息会阻止 `tower_complete`。确认以每位读者的 `ackAt` 持久保存（#253）。当 `minWaitMs` 大于 0 且没有未读邮件时，调用会有界等待（等待期间不持有 state 锁），直到收到新邮件或超时，并在回复中给出 `waitedMs` 与 `timedOut`；widen 请求有了结果会通知请求者，使 worker 可在同一回合等到结果。详见[有界 inbox 等待](#有界-inbox-等待-251)。 |
| `tower_complete` | `missionId`（别名 `id`）、`report`、`checks?`、`files?`、`resolves?`、`async?` | worker 报告完成（mission 变为 `completed`，可进入 preflight 与可选审查）。要求当前 owner、无未完成或进行中的任务/blocker、≥1 个提交、无未读消息；artifact mission 还要求全部声明的交付物都出现在已提交的末端。若仍有任务处于 `in_progress`，则以 `tasks-in-progress` gate blocker 拒绝（错误为 `invalid-transition`，`details.blockers` 携带该代码），直到用 `task_done` 完成它或用 `task_stop` 退回 `open`；mission 保持当前状态。`report` 受 `gates.maxReportBytes`（默认 32768 UTF-8 字节）硬上限约束：超限会以 `invalid-argument` 拒绝并给出 `nextAction`（把全文写进 mission worktree 的文件），绝不截断；存储时会记录 `reportBytes`。`checks` 记录 `{name, runId?, redProofId?, command?, exitCode?, evidence?}` 证据：`runId` 指向本 mission `testRuns` 中的回执（由 `tower_test` 的 discovery 或 `tower_verify` 产生），未知或属于其他 mission 的 id 会在任何状态写入之前以 `invalid-argument` 拒绝；属主 worker 可以在引用前用 `tower_verify` 记录验证回执（#252）。`redProofId`（#342）指向 `mission.redProofs` 中由 `tower_verify({kind:"red"})` 返回的已记录红证回执：未知 id、其他 mission 的 id，或形状／来源／mission 基线不可采信的回执，都会在任何状态写入之前以 `invalid-argument` 拒绝；来自旧末端的回执会被接受为引用并报告为不可采信／stale。检查的 `name`、`command` 或 `evidence` 声称红证而没有已核验回执时，会得到 `red-proof-unverified` 警告（引用有问题时为 `red-proof-inadmissible`）；绑定在当前分支末端的已核验回执不产生红证警告。回复的 `warnings[]` 携带这些提示性警告以及 `checks-unverified`，按完成时的末端解析，且绝不把它们变成 blocker。红证回执、精确判定与警告规则见[红证回执](#红证回执342)与[红证警告](#红证警告声称与回执342)。`command`/`exitCode` 声称或引用的回执在当前分支末端没有任何可采信的通过 run 佐证时，preflight 会给出提示性 `checks-unverified` 警告并附解析（`passed at <sha>`，有来源时带来源后缀；`failed`；`no recorded run`；`no recorded run at <tip>`；或 `not admissible`），而不是 blocker；被引用的回执只有在它是本 mission 在末端记录的通过 run、且由属主 worker 或获派 reviewer 产生时才通过；外部运行用 `tower_mission({id, record_check})` 记录，末端移动（rebase）后警告会重新出现。`gates.requireChecks` 可以强制要求 checks。配置了测试发现时还会自动运行并添加 `tests` 检查；失败会抛出 `[tower:tests-failed]`。若该 mission 的 worker 已经停止——该行状态为 `retired`、`failed`、`interrupted`、`missing` 或 `stale`——则以 `[tower:invalid-transition]` 拒绝，消息为 `agent <name> is <state>; a stopped worker cannot report completion`，绝不会被静默接受。这条拒绝带有 `nextAction`（渲染为 `— next: …`），指明受支持的路径：在同一个 mission 上 spawn 一个短命的记账 worker，重新跑门禁并调用 `tower_complete`；绝不手工把状态设为 `completed`，因为手工设置的完成不会记录 report、checks 与证据（#232）。当死掉的行带有 `residue` 时，`nextAction` 会引用它（`the stopped worker left 3 file(s) changed on <branch>`）。`files` 是 worker 自己声明的、它碰过哪些路径（1–500 个仓库相对路径，每个 ≤400 字符，去重并排序）。它只是声明，不是权威：记录的 footprint 由完成时的分支 diff 推导。该 diff 以已记录基线与 mission 分支末端的 merge base 为锚点——与 `tower_inspect({ view: "preflight" })` 使用同一锚点——因此当其他 mission 落地后又被 rebase 的分支只会报告它自己的文件，绝不会把 rebase 重放到其下的基线侧路径算进来。存储的 report 带有 `footprint: {scope, scopeGeneration, widenAt, widenedTo, changed, insideScope, outsideScope, declared, mismatch, mismatchNote}`。`changed` 是 diff 与声明的并集，因此 worker 声明过但从未提交的文件仍会被点名；`insideScope`/`outsideScope` 用完成时的 mission 围栏、按该 checkout 检测到的大小写比较模式切分这个并集，因此记录与合并门禁不可能给出相反结论（只读形态会把全部路径放进 outsideScope）；`declared` 回显归一化后的声明；`widenAt` 是抬高 `scopeGeneration` 的那次 widen 活动记录的 `at` 时间戳，从未 widen 时为 `null`；当 `scopeGeneration > 1` 时 `widenedTo` 是完成时的 scope，否则为 `null`，这样后来的读者能区分计划内的围栏与 widen 后的围栏。声明与 diff 的不一致绝不会导致拒绝：`mismatch` 列出 `<file> (declared, absent from the branch diff)` 与 `<file> (changed, not declared)`（只有在存在声明时才产生），`mismatchNote` 用一句话重复它们。diff 无法读取时 footprint 会被省略，因为 git 失败绝不会让完成被拒绝。当完成落在围栏之外时，`tower_inspect` 的 `preflight` 视图会在 `out-of-scope` blocker 的 `detail` 中点名这些路径，并把完整列表放在 `blocker.details.outsideScope` 中。reviewer 简报只有在存在内容时才渲染 outside-scope 切分、mismatch 说明与 widen 说明，因此围栏内的完成不会给提示词增加噪音。footprint 搭载在既有的 `tower.mission.completed` 事件（`{missionId, revision, at}`）上；本次发布不为它新增事件。 测试发现为一次累计运行，由 `tests.timeoutMs` 约束，之后才写回执并获取完成锁。`resolves`（可选，至多 100 个 finding id，如 `["F188"]`）声明本 mission 解决哪些 finding（#343）。id 此时即对本仓库账本校验：未知 id 在任何写入前以 `finding-not-found` 点名拒绝，已关闭 id 被容忍并报告。声明保存在 `completionReport.resolves` 上；完成时不关闭任何 finding——它们保持 open，直到 `tower_merge` 把本 mission 记为 merged，并在同一次 state 写入中把每个仍 open 的 finding 标为 `fixed`、写入合并提交、时间与 `resolvedBy`。给出 `resolves` 时回复带 `resolves: {declared, pending, alreadyClosed:[{id,status}]}`。见[合并时闭合 finding（#343）](#合并时闭合-finding343)。 |
| `tower_interrupt` | `to?`（roster 名称）、`agentId?`、`reason?` | 通过 `subagents.interrupt` 中断一个运行中的 roster agent，并记录 `state:"interrupted"`——但只能基于证据。目录读取先判定存活状态（#287）：`live` 保持 #287 之前的行为；`quiet` 会投递停止请求，但只记录 `turnInterruptedAt`/`turnInterruptReason` 与一条 `turn interrupted (unconfirmed): …` 活动日志，绝不写入终止性的 `interrupted` 状态、也绝不关闭 attempt，回执为 `{ok:true, interrupted:false, requested:true, reason, details:{liveness}, note}` 并说明停止无法确认；`gone` 会退休该行，而不是让它继续 `active`：判定通过 adopt 路径自己的退休写入器（`tower.markRetired`，一次状态写入）落地，回执为 `{ok:true, interrupted:false, retired:true, entry, reason, details:{liveness, retired}, nextAction}`；已经处于终止状态的行会以 `retired:false` 报告且不会被重写。目录读取超时属于弱证据，因此走 `quiet` 路径而不是拒绝。只有 `unknown` 会以 `invalid-argument`、`details.liveness` 与补救建议拒绝，且不写入任何状态。首次等待之前，调用会以不占状态锁的方式追加恰好一条 `interrupt.requested` 活动记录（目标、原因、执行者）；它只是证据而非闩锁，停止落地由常规的 interrupt/adopt 记录承载。整条路径有界：`tower_interrupt` 的声明预算（120000 毫秒）减去 15000 毫秒缓冲，构成 roster 读取、目录读取、停止与状态写入共享的唯一绝对截止时间；超时会返回 `{ok:false, interrupted:false, pending:true, requested, reason, details:{budgetMs, declaredBudgetMs, waitedMs, phase}, nextAction}`，绝不会是裸的宿主超时。`requested:true` 表示停止已经投递、只是状态写入未完成；`nextAction` 会说明重试或让下一次 `tower_spawn`/reconcile 退休该行。弱证据绝不会变成 `interrupted` 状态；`tower_send({interrupt:true})` 仍只是停止回合。 |
| `tower_finding` | `op?`（`report` / `list` 默认 / `update`）、`id?`、`status?`、`note?`、`fixCommit?`、`resolvedBy?`、过滤（`type?`、`severity?`、`missionId?`、`resolvedBy?`、`open?`、`limit?`）、`compact?`、`full?`、`title?`、`summary?`、`details?`、`suggested_fix?`、`location?` | 一个 finding 生命周期（#163 Phase 4；来源与修复链接 #343；compact 列表行 #368）。`report` 需要 `type`（bug/improve/vuln/idea）、`title`、`summary`、`details`、`suggested_fix`，新 finding 初始为 `open`。来源记录报告者：`by` 与 `reportedByRole`（并保留历史字段 `reportedBy`），当调用属于某个 mission 时 `missionId` 默认取该 mission；显式给出的已知 `missionId` 优先。`list` 按 `id` 读取单条，或按 `status`（`open`/`triaged`/`fixed`/`wontfix`/`all`）、`type`、`severity`、`missionId`（finding 涉及的 mission）与 `resolvedBy`（修复它的 mission）过滤；列表行携带审计字段。默认 `list` 原样返回这些完整摘要行（`limit` 默认 50、最大 200，最新在前），按 `id` 单条读取始终返回完整存储的 finding（含 `details`、`suggested_fix` 与 `notes`）用于诊断。`compact:true`（#368）只对列表行投影为跟进所需的字段白名单——`id`、`title`、`type`、`severity`、`status`、存在时的 `missionId`/`location`、`fixCommit`、`resolvedBy`，以及 fixed 时的 `fixedAt`——省略正文（`summary`、`details`、`suggested_fix`、`notes`）和簿记元数据（`seq`、`branch`、`reportedBy`、`by`、`reportedByRole`、`at`、`updatedAt`、`closedAt`）；计数 `counts`、`total`、`filtered`、`action:'list'`、所有过滤条件与相同 limit 保持不变，并在回复中标出 `compact:true`。`full:true` 是默认完整行的显式写法，形状与今天完全一致；`compact:true` 与 `full:true` 同时给出会以 `invalid-argument` 拒绝（省略其中一个）。即使传 `compact:true`，按 `id` 的单条读取仍返回完整记录。`update` 需要 `id` 加上 `status`、`note`、`fixCommit` 和/或 `resolvedBy`；状态为 `open → triaged → fixed`/`wontfix`，允许重新打开。标为 `fixed` 时会写入 `fixedAt` 与 `closedAt`，并可同时给出显式链接：`fixCommit` 为 7–40 位十六进制字符（按小写存储），`resolvedBy` 必须是已知 mission（否则 `mission-not-found`）。`fixCommit`/`resolvedBy` 也可以在没有状态边的情况下回填到已经 fixed 的 finding，但对未 fixed 的 finding 会被拒绝；重新打开会清除 `closedAt`、`fixedAt`、`fixCommit` 与 `resolvedBy`。只有控制塔或 worker 能修改；reviewer 只能列出/读取。见[合并时闭合 finding（#343）](#合并时闭合-finding343)。 |
| `tower_review` | `missionId`（别名 `id`）、`status`（`clean`/`p1-Nitems`/`p2-Nitems`）、`merge`（`merge`/`fix-then-merge`/`hold`）、`findings`、`decision`、`checks?`、`notes?`（≤10 条，每条 ≤400 字符）、`breakGlassReason?`、`request?`（`{scope, reason, allowMissingScope?}`） | 绑定当前 tip 的 reviewer 结论。`findings` 必须是结构化 finding 对象数组——`severity`（`p1`/`p2`/`p3`）、可选 `id`、`file`/`line`、`requirement`、可选 `status`（`open`/`fixed`/`wontfix`）与 `note`——`checks` 必须是每项非空的字符串数组。Tower 分配 `F<mission>-<n>` 形式的 id：新 finding 省略 `id` 并以 `open` 开始；后续轮次必须携带每个仍 open 的 id 并用 `fixed` 关闭（或 `wontfix` 加说明）；clean 结论要求所有 finding 都已关闭。散文 findings 会以形状示例被拒绝；#314 的拒绝方式已被结构化数组取代（#282）。reviewer 必须是获派的 reviewer（或由控制塔使用 break-glass）。可选 `request` 与结论在同一 revision 中记录为该 mission 的待决 widen 请求：形状与已跟踪路径校验在写入前完成，结论仍会落盘，请求由控制塔用 `resolveWiden` 批准或拒绝。`review.mode:off` 时不注册；仓库层为 `off` 时提交会以 `[tower:review-disabled]` 被拒绝。非 clean 结论使 mission 回到 active 后，其他 route 仍可为同一 reviewed tip 提交结论：追加到同一轮（`appended:true`），不再改变状态；tip 已移动时会被明确拒绝。同一轮内以记录顺序（`seq` 最大）最新的结论为准，merge gate、已落地合并检测、status 与 briefing 使用同一规则：同一轮中较晚的 clean 结论会取代较早的非 clean 结论。`notes` 是非阻塞通道：一组记录在 review 行上的简短观察，永远不属于 `findings`、不构成状态、也不构成 blocker——它不改变结论、mission 状态或 `ok`，preflight 只把它们计入一条建议性 `review-notes-open` warning——`clean` + `merge` 的结论可以携带 note 并照常合并。详见[阻塞性 finding、review note 与 filed finding](#阻塞性-findingreview-note-与-filed-finding)。 |
| `tower_merge` | `missionId`（别名 `id`）、`timeoutMs?`（别名 `timeout_ms`）、`record?`、`full?`、`async?` | 门禁全绿后合并。`async:true`（默认 `false`）不设 `ok` 标志，返回可去重的已接受任务句柄，并把同一流水线作为持久后台任务运行（见[持久后台任务](#持久后台任务259adr-0013)）；默认或 `false` 时同步结果字节不变。若合并提交已落地则记录（`reconciled`）；若命令失败但提交已存在则恢复（`recoveredFromFailure`）；区分 `merge-hook-failed` 与 `merge-conflict`。默认回复是提交事实（`mergedCommit`、`baseTip`、`branchTip`、`parents` 等）；`full:true` 额外返回 mission 摘要与已记录的 `merged` 标记。若 mission 的完成报告声明了 `resolves`，记录 merged mission 的同一次 state 写入会把每个仍 open 的已声明 finding 标为 `fixed`，写入 `fixCommit`（合并提交）、`resolvedBy`（本 mission）与 `fixedAt`/`closedAt`；回复带 `resolvedFindings: {missionId, mergedCommit, declared, closed:[{id,status,resolvedBy,fixCommit,fixedAt}], alreadyClosed:[{id,status}], unknown?}`。已关闭的 finding 会被报告并保留原证据，绝不让合并失败。被拒绝或失败的合并不关闭任何 finding；从未合并的声明 mission 让其 finding 保持 open。`record` 路径与 reconcile 已落地合并同样闭合。见[合并时闭合 finding（#343）](#合并时闭合-finding343)。 |
| `tower_rebase` | `missionId`（别名 `id`）、`externalTip?`、`adoptTip?`、`continue?`、`abort?` | 在 worktree 内把分支 rebase 到基线。判定依据是分支真实的 `HEAD`，而不是记录中的 tip：每次判定分支 tip 的回复都带 `recordedTip`、`recordedBase`、`actualTip`、`actualMergeBase` 与 `baseTip`，记录中的 tip 已偏离真实 tip（分支被外部改写，或真实 tip 不再包含记录中的 tip）时返回 `status:"externalTip"`、`externalTip:true` 和一条指向 `adoptTip` 的 `hint`——这种情况永远不会是 `alreadyUpToDate`。若记录中的 tip 确实是真实 tip 的祖先（分支只是在其之上前进），则不需要为记录本身 rebase：基线尚未包含时调用照常把它 rebase 到基线；基线已包含时回答 `externalTip` 且 `needsRebase:false`——绝不会是 `alreadyUpToDate`，因为该 tip 已不是被评审的提交。`externalTip:true` 是同一比较的只读形式（记录一致时 `externalTip:false`，绝不执行 rebase）。`adoptTip:true` 在一次状态写入中把真实 tip 重新记录为新 tip（`mission.rebase = {at, oldTip: recordedTip ?? actualTip, newTip: actualTip, baseTip}`），清除 `rebase-conflict` blocker 并返回 `status:"adopted"`；下一次调用才会做真实比较。冲突仍会中止 git rebase（worktree 保持干净）、阻塞 mission，并记录 `mission.rebase = {at, oldTip, newTip: null, baseTip, conflict: {paths, base, ours, theirs}}`；同一组事实同时出现在结果的 `conflict` 与 `blockers[0].details` 中，三个 sha 读自未合并索引（某一 stage 不存在时为 `null`，例如 add/add 冲突没有 stage 1）。`continue:true` 结束该冲突——rebase 仍在进行时执行编辑器被抑制的 `git rebase --continue`，或接受操作者已在外部完成的分支——返回 `status:"continued"`；由于回放在冲突处停下，解决后的 tip 已在评审之后改动代码，因此记录带有 `conflictResolved:true`、`reviewWaived` 为 `false`，陈旧 tip 门禁仍要求重新评审——只有无冲突的 rebase 才会豁免重审。再次冲突会重新报告事实并让 mission 保持阻塞。`abort:true` 执行 `git rebase --abort`，恢复 rebase 前的 tip，删除冲突事实与 blocker、保留 `newTip: null` 的记录，返回 `status:"aborted"`。四个开关互斥（`invalid-argument`）；worker 运行中或 worktree 脏时拒绝（`continue`/`abort` 是例外，因为冲突必然使 worktree 变脏）。分支已包含在基线中时返回 `alreadyMerged` 且保持分支不动；只有真实 tip 已包含基线、且没有记录过 tip 或记录正好是真实 tip 时才回答 `alreadyUpToDate`。 |
| `tower_teardown` | `force?`、`exclude?`、`orphans?`、`dry_run?`（别名 `dryRun`）、`full?` | 移除符合条件的 merged/abandoned worktree 与分支；运行中的 agent 始终保留。存活判定只依据本次调用真正掌握的观测证据，并遵循 #242 的 fail-closed 规则（#287）：判定为 `live`、`quiet` 或 `unknown` 的行会保留其 worktree，决策原因点名该判定；只有 `gone` 会被移除。当 subagent 目录无法读取（报错，或返回空列表）时，仍处于存活状态（`reserved`/`active`）的 roster 行属于 `quiet`/`unknown`，保留其 worktree，决策原因点名目录读取失败；权威读取报告该行 `inactive`/`missing` 或未列出该 agent 时为 `gone`，允许移除。landed 判定会依次用 `refs/heads/<base>`、已记录的 `baseCommit` 锚点、`baseTag`、`refs/remotes/origin/<base>` 解析记录的 base：base 分支名已删除但记录锚点仍存在时，已完成的 mission 仍会得到 `record it first`（先记录合并）而不是被当作分支缺失；只有完全无法解析 base 才会抛出 `git-failed`。每次移除对临时锁（EPERM/EBUSY/EACCES）最多重试三次，决策中带有 `attempts`；永久失败会保留 mission 记录并报告最终错误。各候选相互独立，移除通过固定四条泳道的池执行（命名常量 `TEARDOWN_CONCURRENCY`，绝不使用无界的 `Promise.all`）：单个候选失败只保留它自己，决策顺序始终与 mission 顺序一致。所有成功移除在同一个状态锁下只提交一次，写入前重新校验 revision，因此 N 个移除只写一次 `state.json`；若 revision 在批次中途变化，调用会以 `[tower:stale-base]` 失败关闭，重跑即可记录已被移除的检出。最后一次归档扫描在 `tower-archive` 组件行挂载时按 `archive` 策略执行，`archived` 列出被归档的 mission id。`dry_run` 不写入任何内容，并返回 `archivePreview`（`{missions: [{missionId, reason}], year}`），它由同一策略输入计算，并按本次运行计划完成的 worktree 移除与 detached sandbox 清理后的状态投影，因此在清理成功的前提下，相同输入的真实运行会归档同一批 id。`orphans: true` 显式启用对配置 root 下、没有任何 mission/sandbox/review 记录引用的 git worktree 的清扫（#185）：每个 git 登记项各得到一条决策，只移除干净的检出（脏检出保留，目录已消失的登记会被 prune），主检出、所有被 state 引用的路径以及 root 之外的路径始终保留。报告为 `orphanWorktrees: {root, decisions, removed, pruned, leftovers, leftoversRemoved, leftoversReleased}`，dry run 只预览、不移除也不 prune。不传 `orphans` 的调用从不查看这些检出。已登记的 `node_modules` junction（`spawn.nodeModules:"link"`）会在 git 移除前被 unlink，其目标绝不会被触碰；工作树顶层出现未登记的链接或 junction 时，整个检出会以 `keep` 决策保留，并在 `links` 中给出原因（teardown 绝不跟随或删除不是自己创建的链接）。移除后，顶层残留项会在不递归的前提下处理：登记过的链接被 unlink，未登记的链接与文件保留，只删除已证明为空的目录；每个结果列在 `residuals` 中，被删除的登记链接列在 `nodeModulesLink` 中。同一次清扫也会删除 git 已不再登记的 review checkout 空壳：root 下直属目录只有在为空、或其中每一项都是规范目标位于仓库内或工作树根内的链接时（即 `spawn.nodeModules:"link"` 留下的形态）才可移除。这类链接只会被 unlink、绝不跟随，其目标不受影响；其他任何项（真实文件、目录，或指向别处的链接）都会保留该空壳，并在原因中点名该项。`leftoversReleased` 统计因 `worktreeRemovedAt` 标记被释放给清扫的已登记 worktree 路径，因此 `leftovers` 为空时语义不含糊。未匹配任何 mission 或 roster 行的 `exclude` id 会出现在 `unmatchedExclude` 中，并附带 `keep` 决策（原因为 `exclude did not match any mission`）。不会删除任何数据；`archive.afterDays:0` 会立即归档刚拆除的 mission。默认回复是 `{ok, dryRun, removed, counts, decisions}`：决策为单行 `{missionId, action, reason, branch?, repaired?}`，`orphanWorktrees` 摘要为单行加计数，绝不含 checkout 路径；`full:true` 原样返回决策对象（checkout 路径、`attempts`、`residuals`、链接目标）。 |
| `tower_mode` | `active?`（`true`/`false`/`"takeover"`）、`reason?`、`authorization?` | 不传 `active`：报告模式、最近修改、被暂停的 goal、被拒绝的工具、store 路径、插件版本、HMR 可用性、workspace 锁持有者，以及进入策略所依据的 Ralph 姿态（`ralph: {policy, runs, rounds, liveRounds, detail}`）。传 `active`：`true` 进入、`false` 退出、`"takeover"` 在获得用户明确批准后从已停用的属主转移仓库所有权。写操作需要非空 `reason` 且 `mode.allowAgentControl:true`；`takeover` 还必须提供 `authorization`（记录在活动条目上的审计引用）。进入时如有活跃 Ralph 循环：默认 `mode.ralphPolicy:"stop"` 会释放循环并在结果中报告 `ralphReleased`，设为 `"refuse"` 时以 `[tower:invalid-transition]` 拒绝进入。从非 Git cwd 进入或接管是允许的，结果附带在该目录运行 `tower_init` 的 `notice`；从子目录、linked worktree、损坏的 `.git` 或外来仓库进入/接管会以 `repo-invalid` 拒绝。 |
| `/tower takeover <reason>` | — | 人类专用的所有权转移命令；即使 `mode.allowAgentControl:false` 也可用。 |
| `/tasks`、`/tower tasks` | — | 人类可用的只读实时 roster 面板：每个存活 roster agent 一行（mission、角色、名称、短分支名、状态、距其最近一条记录事件的静默时长、该事件本身），最静默者在前，最多 20 行，页脚给出 `N live, M stale` 计数与 `tower_interrupt` 处置提示。不消耗模型回合，也不做任何写入（不触碰 `state.json`、activity 日志或 modes store）。过期判定与 `tower_inspect` 的 `roster` 视图及合并门禁使用同一条 `spawn.staleMs` 规则。仅当宿主 profile 未定义其他 `tasks` 命令时插件才注册 `/tasks`；`/tower tasks` 是始终可用的别名，当前 profile 实际采用哪个会在命令描述中说明（#160）。 |
| `tower_reload` | — | 仅开发用：请求 DSH HMR 对账 profile 并从磁盘重载 Host 插件。`tower-hmr` 组件行开启时注册（该行随包关闭）；在工具结果返回后调度（默认 50 ms）；没有 HMR 时以 `reload-unavailable` 失败。它在 `host/tool-profiles.js` 中登记为唯一的仓库可选工具，因此可以在没有仓库时修复损坏的 profile；#274 下无仓库逃生通道保持不变；自 3.0.0 起该工具不接受仓库参数，传入的 `repoRoot` 会作为未声明键以 3.0.0 迁移消息拒绝（#277）。 |
| `tower_recover` | `action`（`status`/`clear-stale-lock`/`clear-workspace-lock`）、`confirm?`、`force?` | 恢复诊断，以及针对 state 写锁、短暂存在的 state 提交互斥锁（`state.commit.lock`）和仓库 workspace 锁（`<git-common-dir>/dsh-tower/tower.lock`）的显式 stale 锁修复。当变更报 `state-locked`/`state-commit-busy`，或 `tower_inspect` 的 doctor 报告遗留 `commit-lock` 时，用 `status` 查看 `stateLock` 与 `commitLock`：能解析时返回持有者 `{pid, startedAt, ageMs, heartbeatAgeMs, stale}`，文件存在但无法解析（撕裂写入）时返回 `{unreadable:true, path, error}`（不可读记录是死锁，不是“没有锁”）。`clear-stale-lock` 需要 `confirm:"CLEAR_STALE_LOCK"`，只把 PID 已被证明死亡的记录改名为唯一的数字备份 `.recovered-<timestamp><tick>`（同一毫秒内的两次恢复也不会互相覆盖；输出中的 `backup` 为 state 锁备份，`commitBackup` 为提交互斥锁备份）。`force:true` 还能清理 PID 仍存活但心跳静默（PID 被复用或进程已停止）的记录以及不可读记录；不带 `force` 时不可读记录会以 `state-commit-lock-unreadable`/`state-lock-unreadable` 拒绝并给出可执行的 `nextAction`。被移动的记录始终只改名、绝不 unlink。`status` 还会返回仓库 workspace 锁的 `workspaceLock`：`{path, bytes, mtime, held, self, stale, corrupt, unreadable, torn, aged, reclaimable, pid, sessionId}`。撕裂记录（空、纯空白或不是锁对象）只有在 mtime 超过 30 秒 torn 宽限期后，才会被下一次获取自动回收并改名为 `tower.lock.recovered-<ts>`；新产生的撕裂文件以及所有可解析记录保持原有行为。`clear-workspace-lock` 需要 `confirm:"CLEAR_WORKSPACE_LOCK"`；不带 `force` 时只移动超过宽限期的撕裂记录或 PID 已被证明死亡的记录，活着的持有者、无法证明死亡、新撕裂文件和不可读文件都会被拒绝，并给出路径、字节数、mtime 与可执行的 `nextAction`。`tower_recover` 在 workspace 锁门之前运行（其他仓库工具仍会报 `workspace-busy`，消息现在会带上锁路径、大小与 mtime），但恢复仍绑定 Tower 属主。恢复不会重置状态或 worktree；清理提交互斥锁不替代写者围栏：每次提交仍会校验 state 锁 token 与 `state.json` 的确切字节并对落地修订号分类，因此竞争失败的写者会失败关闭。 |
| `tower_wait` | `missionId?`（别名 `id`）或 `agent?`（二者恰好一个）、`until?`（默认 `settled` / `completed` / `inactive` / `any-change` / `verdict`）、`timeoutMs?`（1000–600000，默认 30000） | 针对单个 mission 或 roster agent 的一次有界阻塞等待（#201）。每轮只读一次 `state.json`，等待期间从不持有 state 锁，从不写入 state 或 activity，并在轮次之间让出事件循环。只返回一种结论：条件满足时为 `{status:"reached", waitedMs, target, detail}`；`until:"verdict"` 下审查者未提交轮次就结束时为 `{status:"died", waitedMs, target, detail}`，点名审查者、原因、理由与最后一次活动（见下文“等待审查结论”）；超时未满足时为 `{status:"timeout", waitedMs, target, last}`（最后一次有界观测，绝不返回整表）；目标不存在（立即回答）或状态始终不可读时为 `{status:"unknown", waitedMs, target, reason}`——临时的读取失败会在等待自身的预算内重试，立即终结的 `not-initialized`/`ENOENT` 回答带 `attempts:1`，截止时间耗尽则带重试次数，二者都带 `lastReason`——目标不存在绝不会被伪装成 timeout。`until:"verdict"` 只能等待 `missionId` 目标；`agent` 目标会以 `invalid-argument` 拒绝。仅限控制塔；见下文“等待单个目标”。 |
| `tower_test` | `missionId`（别名 `id`）、`async?` | 运行 worktree 的 `package.json` 中 `tower.testDiscovery` 配置的发现命令并记录回执；失败时 `ok:false`。回执携带 `{id, missionId, commit}`：`commit` 是运行时通过 git 适配器读取的 worktree `HEAD`，因此末端移动后该回执不再算通过（#310）。以 `0` 退出却没有执行任何测试的运行是 `inconclusive`（`ok:false`、`inconclusive:true`、`reason`），绝不是通过（#279）；输出中没有任何 runner 汇总的运行也绝不是通过（#320）：`tower_verify` 记为 `inconclusive`，`tower_test` 则记为 `malformed-output` 或 #279 的 `inconclusive`。自动准入检查请用 `tower_complete`。 一次测试发现运行由 `tests.timeoutMs` 累计约束。 |
| `tower_batch` | `action`（`create`/`status`/`close`/`abandon`）、`missionIds?`、`exclusions?`、`requiredChecks?`、`receiptPaths?`、`batchId?`、`checks?`、`treeTip?`、`receiptHashes?`、`reason?` | 有限证据批次。create 冻结成员/检查/回执；close 校验每条必需检查与回执哈希；`merged` 成员也可参与 close；abandon 可退掉过期的 open batch 且不删除 mission。成员关系不可变。 |
| `tower_resource` | `action`（`acquire`/`release`/`status`）、`name?`、`holder?`、`token?`、`ttlMs?`、`force?` | 每个仓库的咨询式租约，位于 `<common>/dsh-tower/leases.json`。没有 OS CPU/内存硬上限；过期的租约需要显式 `force` 与正确 token。 |
| `tower_import` | `op?`（有 `sourcePath` 时推断为 `snapshot`，否则 `map`）、`sourcePath?`、`action?`（`map`/`status`）、`sourceHash?`、`oldId?`、`newMissionId?` | 一个遗留资源工具（#163 Phase 4）。`snapshot`：只读导入旧版 DSH `state.json`，完整 payload 存到 `<common>/dsh-tower/legacy/<sha256>.json`，state 中只保存摘要。`map`：仅审计用途的旧 id 映射，映射只追加；`action:"status"` 列出映射。绝不激活/接管/恢复暂停的 mission。除只读 `status` 动作外仅限控制塔。 |

### 未声明的参数会被拒绝，而不是被丢弃

每个工具都声明封闭的输入对象，调用中若带有该工具未声明的顶层键，会在处理函数运行之前以
`[tower:invalid-argument]` 被拒绝，并指出这些键、工具名和插件版本，绝不会返回 `ok:true`
（#230：2.9.7 把 `task_add` 发给并未声明它的 `tower_plan`，所有 task 都被丢弃，而调用仍报告成功）。
接受集合是该工具自己声明的键，加上上表所列的别名。自 3.0.0 起 `repoRoot` 不再被接受：它已从所有工具
移除（#277），携带它的调用——即使值等于会话 cwd 或为 `undefined`——都会经同一路径被拒绝，并附带点名
该移除的 3.0.0 迁移消息。会话 cwd 是唯一的仓库身份（#274）；不存在替代的仓库选择参数。嵌套值不会被
重新校验。

### 只读取视图的一部分

只读视图支持投影，调用方可以压缩大响应。多数投影是可选的、不改变任何默认输出；唯一有意改变的默认值是带 `missionId` 的 `status` 详情（#250）：review 行现在默认返回 `verdicts` 而不是完整的 `full` 行——需要旧回复时传 `reviews:"full"`。每行都是一个工具的一种调用：

```json
{"tool":"tower_inspect","arguments":{"view":"doctor","compact":true}}
{"tool":"tower_inspect","arguments":{"view":"doctor","checks":true}}
{"tool":"tower_inspect","arguments":{"view":"status","missionId":"M7"}}
{"tool":"tower_inspect","arguments":{"view":"status","missionId":"M7","reviews":"none","detailFields":["mission","reviewCount"]}}
{"tool":"tower_inspect","arguments":{"view":"status","missionId":"M7","reviews":"full"}}
{"tool":"tower_inspect","arguments":{"view":"status","fields":["id","status","owner"]}}
{"tool":"tower_inspect","arguments":{"view":"status","sinceRevision":41}}
{"tool":"tower_inspect","arguments":{"view":"status","offset":20,"limit":20}}
{"tool":"tower_inspect","arguments":{"view":"roster","agent":"worker-m1","tail":5}}
{"tool":"tower_inspect","arguments":{"view":"diff","missionId":"M7","stat":true}}
```

`sinceRevision` 使用逐行的 `revision` 标记。只有 spawn、interrupt 与 roster 写路径会给行打标记（spawn 的 reserve/outcome、interrupt，以及 roster 的观测/退休/watchdog 变更）；`tower_plan`、`tower_mission`、`tower_complete`、`tower_test` 的 test-run 回执、merge、review 与 worktree 写路径（`tower_spawn` 的 worktree 供给、`tower_rebase`、`tower_teardown`）只递增 `state.revision` 而不会给行打标记，因此正数会漏掉这些变化。test-run 回执存放在 `testRuns` 中，只出现在 `missionId` 详情里，列表行中没有。在 JSON 看板中，`missions` 是过滤后的 mission 列表，`roster` 是过滤后的 roster 行**数**；roster 行本身来自 `roster` 视图（`agent`/`tail`），该视图忽略 `sinceRevision`。带 `missionId` 的 `status` 返回该 mission 的投影详情并忽略 `sinceRevision`；归档摘录不带标记，因此正数时 `includeArchived` 不会追加任何归档。传 `0` 读取全部行（不过滤）。该过滤只作用于 JSON 输出：`format:"markdown"` 始终渲染完整看板。`compact` 在 `doctor` 上返回 `{ok, total, counts, checks}`（#368）：`total` 是完整检查行数，`counts` 是各状态计数（`pass`/`warn`/`fail`/`skip` 始终存在，实际报告的其他状态也会计入，总和等于 `total`），`checks` 只保留未通过的行，并完整保留每行原有的 `detail`、`action` 及文案字段。通过行被省略——数量即 `counts.pass`——因此更小的 doctor 报告绝不会隐藏失败或警告。`checks:true` 单独使用时仍返回不含诊断章节的 `{ok, checks}` 与全部检查行，默认报告保持完整诊断。`tower_finding({op:"list",compact:true})` 以同样思路约束 finding 账本：保留 `counts`/`total`/`filtered` 与白名单化的身份/定位/状态行，省略元数据与正文；默认列表与单条读取保持完整。带 `missionId` 时，详情还会带上 `turns`：该 mission 最近三条回合账本记录（见[回合账本](#回合账本每个提交由谁产生295)）。

`reviews` 决定带 `missionId` 的 `status` 详情返回多少 review 内容（#250）。`verdicts`（默认）为每条 review 行保留一个紧凑裁决头 `{id, seq, round, status, mergeVerdict, reviewer, reviewerRole, reviewedCommit, at}`，去掉 `notes`、`findings`、`decision`、`checks` 等正文。`none` 返回 `reviews: []`。这两种有界模式都会附带 `detail.reviewCount`，即加载进详情窗口的关联 review 行数（最新的至多十条，不一定是历史上记录的全部轮次）。`full` 返回与以前相同的回复（忽略键顺序）：同样的顶层信封（数值型 `archivedMissions` 与 `archive` 视图）加完整 review 数组且不附带 `reviewCount`。默认已从 `full` 改为 `verdicts`；需要 review 正文时请传 `reviews:"full"`。`verdicts` 与 `none` 相对旧回复只改变 `detail.reviews` 并新增 `reviewCount`。归档 mission 遵循同样的投影规则。`detailFields` 只保留最终 `detail` 的指定顶层键（在 review 投影以及 `turns`/`attempts` 补充之后；未知键会被省略）。`fields` 仍然只投影 `missions` 行，绝不作用于 `detail`；`detailFields` 也绝不改变 `missions` 行。`reviews` 与 `detailFields` 在所有视图以及不带 `missionId` 的 `status` 上都会被接受，但会被忽略。`missionId` 读取对热 mission 与归档 mission 都保留历史顶层信封：它会读取一次紧凑归档索引，因此 `archivedMissions` 保持数值计数（索引不可读时为 `null`、`archive.unreadable: true` 并带诊断消息），`archive` 保持归档视图。它仍绝不调用整索引的 `status()` 路径，也不组装 mission 索引：只 enrich 所请求的 mission，热 mission 的回复不会向 `missions` 追加归档摘要行（归档 mission 仍会加载其归档摘要与记录）。

`tail` 一次只截断一个目标：带 `agent` 时截断 `status` 与 `roster` 里该 agent 的活动摘要；
`roster` 不带 `agent` 时保留最新 N 行。`status` 不带 `agent` 时渲染的是面板，没有可截断的
tail，因此该组合会以指出 `agent` 的 `invalid-argument` 拒绝，而不是被静默忽略。

### 同步读快路径与有界 inspect 视图（#349）

Tower 工具默认保持同步：#349 缩短读取路径，不把任何工具改成异步。（2.13.0 之后只对 `tower_merge`、`tower_verify`、`tower_test` 与 `tower_complete` 增加了显式选择的 `async:true`；见[持久后台任务](#持久后台任务259adr-0013)。）六种 fixture 矩阵上的 before/after 实测表见[性能报告 #349](../../operations/perf-349.md)。

- **仓库解析缓存（`adapters/repo-cache.js`）。** `resolveRepo` 只缓存成功的解析，并在每次命中时依据定义答案的文件系统事实重新校验：`.git` 条目/指针、`commondir` 与 `HEAD`（处于已附着分支）。切换/检出分支、仓库删除或重建、linked worktree 移动/移除以及任何不可读事实都会失配；错误路径绝不缓存失败。每个基于探测的缓存（仓库解析、worktree 注册表与状态、提交范围事实与结构化范围条目）都在启动 Git **之前**捕获校验指纹，并只在探测后指纹仍完全相同时存储答案（返工 F293-4）：与探测并发的编辑、配置变更、切换分支或增删 worktree 会跳过存储，绝不会把旧答案存在新指纹下。#240 的按调用 frame 记忆仍会合并同一调用内的重复解析。
- **文件系统 Git 事实。** 分支末端、远程 ref 以及记录的 base/anchor 直接从共享 git 目录的 loose 或 packed refs 读取（`app/refFacts.js`），缺失或特殊 ref 回退到原来的 Git 命令。worktree 注册表（`git worktree list --porcelain`）与检出状态（`git status --porcelain=v1 -z`）按文件系统指纹缓存，指纹覆盖 HEAD、index、config、exclude 以及工作树的每个条目（`adapters/worktree-cache.js`、`adapters/worktree-change-cache.js`）：任何工作区编辑、暂存或已提交变更、增删、切分支或仓库配置编辑都会强制重新探测。状态探测运行 `git --no-optional-locks status --porcelain=v1 -z`，因此这条读路径绝不改写 index 的 stat 缓存；若指纹仍然移动（例如并发编辑或配置变更）则跳过存储，之后稳定的探测会从缓存回答。不可变的提交范围事实（merge-base、name-status、numstat、log，以及不超过 512 KiB 的 patch）仅在范围两端都是完整小写提交 id 时缓存（`adapters/range-cache.js`）；`main..HEAD` 这类符号范围绝不缓存。worktree 归属校验（`adapters/worktreeOwnership.js`）对普通已附着 worktree 直接由 `.git` 条目、HEAD 与 `commondir` 证明，任何不匹配或特殊布局都保留原来的 Git 探测。
- **单次快照与缓存校验（`adapters/stateFile.js`、`app/read.js`）。** 只读 `tower_inspect` 加载在 state 文件 stat 身份（有限正数 mtime/ctime/size 加 inode）不变时复用一个已解析且通过 schema 与语义校验的快照；一次 state 写入、迁移/更新/损坏文档或任何错误都会立即丢弃它。内存或合成 store 若其 stat 只报告零 mtime 就没有可证明的身份，快照对它禁用，每次读取都重新解析（返工 N372.1）。变更型加载与 `persist:true` 始终重新解析并校验。派生查找（任务/review/finding 映射与按调用分支末端映射）都基于同一个快照计算，不会为每个子视图重新加载文档。
- **有界活动尾部（`adapters/activity-tail.js`）。** `readActivityTail(file, limit)` 从文件末尾开始以 8 KiB 窗口先读 live 日志、再按从新到旧读取轮转段，一旦收集到 `limit` 条有效行就停止。结果仍按时间顺序并容忍损坏/截断行；读路径绝不为展示尾部而读取或解析整个活动日志。超过 `ACTIVITY_TAIL_MAX_LINE_BYTES`（1 MiB）的无换行/损坏行在向后扫描时像其他损坏行一样被跳过，不会持有或反复拼接其字节（返工 N372.3）；比它更旧的有效行仍会返回。
- **读路径不写任何东西。** status、roster、findings、diff、doctor、`tower_finding op:list`、`tower_batch action:status`、`tower_recover action:status`、`tower_resource action:status` 与 `tower_import op:"map" action:"status"` 不写 state、activity、board 或锁文件。读写混合工具传入 board 谓词（`host/tool-runtime.js`）：只有其变更操作才刷新 board。`preflight` 保持 #294 契约——完整求值只追加一条 `gate.aggregate` 活动记录，绝不写 state、board 或锁；partial 求值不写任何记录。
- **有界的 diff 与 doctor。** `diff` 有 10000 ms 读取预算（`app/read.js`，`DIFF_BUDGET_MS`），`doctor` 有 10000 ms 读取预算（`host/doctor.js`、`host/inspect-budget.js`，`DOCTOR_BUDGET_MS`）。每个 Git 探测都收到 abort 信号与剩余时间；doctor 的 worktree 状态探测在一次注册表读取之后以最多 6 个并发重叠执行，`assertWorktree` 在该调用内复用这次注册表读取。正常输入保持 #349 之前的精确形状且不新增标记键；`maxBytes` 对 patch 的截断仍是普通的 `truncated:true`，不带降级标记。预算耗尽、Git 探测超时或 patch 超过 Git 适配器输出缓冲时，视图返回显式部分数据：`diff` 增加 `degraded:true`、`budgetExceeded:true`、`truncated:true`、`degradedReason`、`budgetMs`、`elapsedMs` 与 `hint`（范围读不到时 `files`/`commits`/`patch` 为空）。带 `stat:true` 的 `diff` 在同一次 `tower.diff` 调用的同一预算、abort 信号与 raced deadline 内运行其 `git diff --numstat` 探测（返工 F293-3）；视图绝不自行补发探测，也绝不在可能为空的降级 ref 上运行 Git；卡住/溢出的 numstat 返回同样的显式降级标记且不伪造 `stat`，成功的 `stat:true` 保持历史形状（`{...rest, stat}`，不含 `patch`/`truncated`）。`doctor` 返回 `ok:false`、同样的显式 `degraded`/`budgetExceeded`/`truncated` 标记以及 `degradedReason`、`budgetMs`、`elapsedMs`、`skippedChecks`，增加一条 warn 的 `budget` 检查行，并为未检查的 `worktrees`、`worktree-links` 与 `worktrees-orphans` 给出部分 warn 行。预算在 worktree 检查期间耗尽时，`worktree-links` 审计没有完成（或根本没开始）：它出现在 `skippedChecks` 中，并报告为显式的 **warn** 部分/未检查行，说明链接检查了多少个 worktree，且明确不是干净通过——绝不会是 `pass`/`no dangling or unrecorded worktree links`（返工 F293-2）；只有完整审计才使用普通的链接渲染器。忽略 abort 信号的探测仍受 raced deadline 约束。没有任何工具变成异步。

### 聚合门禁只报告，不阻塞（#294）

一次完整的 `tower_inspect({ view: "preflight" })` 恰好写入一条 `gate.aggregate` 活动记录——`status:"partial"` 的求值不写，因为被截断的读取不是裁决——记录 mission、被判断的分支末端、比较的基线，以及该末端上已佐证（corroborated）的声明检查数量（`corroborated N/M declared checks`）。该记录复用 `checks-unverified` 警告相同的解析，只报告门禁看到的事实：它不是第二种意见，不改变任何 blocker，也不让 `tower_merge` 等待。

`tower_inspect({ view: "doctor" })` 增加一行建议性 `aggregate` 检查，报告最新一条可用完整门禁记录（其基线不晚于当前基线，N 为之后的合并提交数）的三种状态之一：

- `aggregate: last full gate passed at <sha>; N mission(s) merged since`：该记录的 `ok` 为 true；
- `aggregate: last full gate completed with blockers at <sha>; N mission(s) merged since`：求值完成但门禁拒绝——拒绝永远不会被报告成通过；
- `aggregate: no recorded full gate`：没有可用记录。

该行始终为 `warn`：永不失败，也不改变 doctor 的 `ok`。记录与这一行都不门禁任何东西；它们让过期的发布波次可见，读取它们的发布步骤见[发布清单（英文）](../../guide/release.md#1-prepare-the-release-commit)。

### 收据只能声称真正执行过的内容（#279）

`tower_test`、自动 `tests` 检查以及每个 test 类 `tower_verify` 检查读取的都是 runner 自己的汇总，
而不只是退出码。`node --test`（以及 `tap`）在选择为空时以 `0` 退出——glob 写坏、`--test-name-pattern`
过期、文件被改名都会如此——因此只有在 runner 报告至少执行了一个测试时，零退出才算通过。

以 `0` 退出却报告零个测试的运行是 **inconclusive**（不确定），绝不是 `passed`：

- 存储的回执保留 `ok:false` 与 `exitCode:0`，带上 runner 的最后一行输出（`stdoutTail`），并加上
  `inconclusive:true`、`reason:"no tests ran: the command exited 0 without executing a test"`；
- `tower_test` 返回同样的判定（`ok:false`、`inconclusive:true`、`reason`），而不是绿色回执；
- `tower_verify` 把该检查记为 `status:"inconclusive"`、`inconclusive:true` 并附同样的 `reason`；
  由于没有任何检查通过，调用的顶层 `ok` 为 `false`，所以这一轮永远无法被当作通过证据；
- `tsc` 等所有非 test 检查仍按退出码判定：没有编译任何文件的类型检查仍以退出码为准。

test 类运行的输出中**完全没有**汇总行，是另一种未知（#320）：命令以 `0` 退出，但输出里没有任何内容
说明执行了测试。`tower_verify` 会把它记为 `inconclusive`，并带有自己的
`reason:"no test-runner summary: the command exited 0 but printed no test count"`：计数未知，而不是零。
`tower_test` 声明的发现命令会按配置的格式解析输出，解析不了的内容已是 `malformed-output`，绝不会是
通过；若非零退出，则无论有没有汇总都仍是 `failed`。

当 Tower 自身运行在 Electron 中时，test 类子进程以 `ELECTRON_RUN_AS_NODE=1` 启动（#320），因此
`process.execPath` 会以 Node 启动，而不是第二个应用实例。该变量位于 discovery 环境允许列表；过滤后的
环境在其他方面没有任何变化。

不确定的运行不是失败的运行——没有证明代码有问题；它也不是证据——没有证明套件是绿的。请用真正会
执行测试的选择重新运行，或者换一个会打印汇总的 runner。

### 确认（acknowledgement）意味着什么（#253）

`tower_inbox` 会确认它返回的**直投**消息。确认是每位读者一个持久时间戳 `ackAt: {<reader>: <ms>}`，
由返回该消息的那次读取在与整页相同的单个 state 锁、同一个 revision 内写入——不再在展示时从
`readBy`/`readAt` 推导。广播没有可确认的收件人：按读者记录在 `readBy`/`readAt` 里，`ackAt` 保持
null，也不会编造一份确认。`readBy` 与 `readAt` 保持原有含义；在 `ackAt` 出现之前已读过的消息会在下一次
读取时用其 `readAt` 回填，因此一次读取就能把整个积压结算一次。

回复还会在不读取任何正文的情况下报告队列形态：

```json
{"reader":"tower","counts":{"pending":3,"deadLetter":1,"total":49}}
```

- `pending` 只统计仍需要决定的消息：目标尚未确认的直投消息，但不包括死信（它们永远无法被回答），也不包括已结算的
  旧式纯文本普通子代理结束通知（#333）。广播没有可确认的收件人，永远不计入。正常完成的子代理——原因为 `report`，
  且其 roster 行健康地进入终态 `inactive`——会写入尝试账本，但完全不发送 inbox 消息。因此，带有结构化尝试字段
  （`kind` 和/或 `cause`）的已存消息一律属于异常结束，在目标确认之前始终计入 pending，即使其原因为 `report`、
  其行处于 `inactive` 或后来被替补 `retired`。只有排队中的纯文本旧式通知——没有 `kind` 也没有 `cause`、发给
  `tower`、主题恰好为 `<name> died: report` / `<name> ended: report`，或正文某一行匹配旧模板
  `attempt <id> for <name> on <missionId> ended: report`（可选 ` (signal)` 后接 `.`）——才允许根据 roster 行
  结算：该行处于 `inactive`，或在报告之后被替补 `retired` 时，它们不抬高 `pending`；在普通读取中仍会列出直至被读取，
  历史不会被改写。这类旧行无法区分普通报告与异常报告；其他任何行状态，以及仅在行文中提到 `ended: report`
  的普通邮件，仍然计入 pending。该规则由已存消息与 roster 行推导，不迁移任何已存状态。
- `deadLetter` 统计目标 roster 行状态为 `retired`、`failed`、`missing` 或 `interrupted`，**且**其
  mission 没有存活替代行的消息。返回的每条消息在适用时带 `deadLetter:true`。死信是可见的，不是错误，
  也不会被静默丢弃：发给 `inactive` 或 `stale` 行的消息、或 mission 仍有存活行的消息，仍然是 pending。
- `total` 是全部已记录消息。

这些计数描述整个消息库，而不是读者自己的那一片。没有新增输入键：`limit` 与 `include_read` 含义不变，
`include_read` 读取只会再次报告同样的确认（第二次读取不会再确认任何消息，也不会写 state）。

### status 的分页契约

不带 `missionId` 的 `status` 只返回一页 JSON，并把这个页描述清楚，因此调用方仅凭回复就能预测下一次调用（#233）。
指名一个 mission 仍然是最省的读法；只有在不得不列清单时才需要分页。`format:"markdown"` 是例外：它渲染完整看板，不分页。

| 字段 | 含义 |
|---|---|
| `limit` | 实际生效的页大小：调用方请求的 `limit` 被夹到 1–100，缺省为 **20**。每个分页响应都会回显，因此被夹过的请求不会成为意外。 |
| `offset` | 实际生效的页起点：请求的 `offset` 是正整数时取该值，否则为 `0`。 |
| `total` | 当前过滤条件（`includeArchived`、`sinceRevision` 等）命中的 mission 总数，不是本页行数。 |
| `nextOffset` | 下一页的 `offset`；已是最后一页时为 `null`。等价判断是 `offset + missions.length < total`。 |

由此有三条性质，且都不取决于 state 有多大：

- **一页是有界的。** `missions.length <= limit`，而且即使调用方要求更大，`limit <= 100`，
  因此没有任何一次调用能返回整张大表——#233 背后的事故就是一次回复 104 行 mission 与 422 行 roster。
- **分页必然结束。** 沿 `nextOffset`（`0, nextOffset, …`）走，会在 `ceil(total / limit)` 次调用内到达
  `total`，最后一页报 `nextOffset: null`。offset 超出末尾得到空页加 `nextOffset: null`，不是错误。
- **分页是稳定的。** 所有页都从同一份有序 id 列表上切分，因此一次遍历的并集恰好是全部命中的 mission，
  各出现一次，顺序与看板一致。

`missionId` 是替代分页而不是与分页叠加：它返回那一个 mission 的行加 `detail`（`reviews`
默认 `verdicts`，可用 `detailFields` 选择 `detail` 的顶层键），并忽略
`offset`/`limit`/`sinceRevision`；`missionId` 读取不组装整个 mission 索引——只 enrich 所请求的 mission——但仍读取紧凑归档索引，因此顶层数值型 `archivedMissions` 与 `archive` 视图与历史回复一致。`roster` 视图的同类收窄是 `agent`（一行加该 agent 的有界活动 tail），
`tail` 截断这个 tail（缺省 5，最大 50）；不带 `agent` 时 `tail` 改为保留最新 N 行。`doctor` 用
`compact`（各状态计数加仅未通过行）或 `checks`（不含诊断的全部检查行）得到它的有界形态。消息从不属于 status 页：用 `tower_inbox` 读取，它按自己的
`limit` 分页。

### 死掉的 worker 留下什么

当 watchdog 把一行标记为 `stale`（子代理目录超过 `spawn.staleMs` 仍无活动回答）时，这次扫描同时记录该
worker 留下的残留，这样就不必再用 `git status` 加逐 hunk 读 diff 去重建死亡现场（#231）。只有一条记录，
且只含计数与 sha：

```json
{"at":1760000000000,"filesChanged":3,"branch":"tower/m7-…","tip":"4f2a…","dirty":true,"cause":"interrupted"}
```

`filesChanged` 是 `git status --porcelain` 的条目数，`tip` 是 worktree 的 `HEAD`，`dirty` 等于
`filesChanged > 0`，`cause`（没有则缺省）是该行原本就带的有界原因。每个字符串字段上限 120 字符；记录
绝不包含文件内容、diff 或逐文件清单，worktree 不存在时退化为 `filesChanged: 0`，而不是让整次扫描失败。

它只出现在两处，且都不是默认页面：

- **仅限单 agent 详情。** `tower_inspect({view:"roster",agent:"worker-m1"})` 以 `agent.residue` 返回；
  `compact:true` 只保留身份字段、不含残留。默认 `roster` 表格、`/tasks` 面板与 `status` 看板都绝不携带
  它，因此长 mission 不会把它们撑大。
- **后继 spawn。** worker 的死亡会被写到 mission 上作为 `predecessorResidue`，`tower_spawn` 再把它写到新的
  roster 行（`report.rosterEntry.predecessorResidue`），worker briefing 会渲染出
  `A previous worker on this mission died before completing:` 段落，并带上真实计数、分支与 tip。干净的
  前驱不留记录，也不产生段落。

只有 worker 的死亡才算 mission 消息：死掉的 reviewer 保留自己的行级残留，但绝不会出现在 worker briefing 的
“previous worker” 段落里。这条记录代表最近一次 worker 死亡，而不是历史档案——带残留的死亡会替换上一条记录，
干净的死亡会删掉它，因此段落始终描述紧邻的前驱。F73 复活会删除该行的残留，并在 mission 记录指向该行时一并
删除 mission 上的副本：被证明还活着的 worker 不是死亡。成功接受的 `tower_complete` 也会清除这条记录，因为
后继已经解决了警告所指的问题；之后为 review 修复轮 spawn 的 worker 不会再听到旧的死亡消息。

每次死亡会在通常的 `stale <names>; idle <names>` 行之后追加一条 `watchdog` 活动：
`residue worker-m1: 3 file(s) changed on tower/m7-… at 4f2a…`。恢复流程见运行手册的
“A worker died mid-mission”。

### 活着的子代理却什么也不产出（#309）

`running` 只说明目录仍然列出该 agent。2.9.13 波次中有一个 worker 以 `running` 状态持续 75 分钟，零编辑、
会话却涨到 743 KB，而唯一的发现办法是在它的 worktree 里手工执行 `git status`。现在 roster 会记录每次激活
**实际产出了什么**，采样只来自 mission worktree——绝不读取会话转录：

| 字段 | 含义 |
| --- | --- |
| `spawnedAt` | 本次激活的开始时间；`wake:true` 的行会得到新的值，绝不继承上一回合的时间 |
| `lastEventAt` | 该行最后一次表现出生命迹象的时刻；从 `spawnedAt` 起算，只在观测到实际工作时前进（改动集合变了、提交数增加、文件 mtime 更新）——目录里的“仍在运行”绝不算事件 |
| `lastWriteAt` | 已改动文件中最新的 mtime；子代理还没写过时为 `null`，之后单调不减 |
| `edits` | 工作树中有改动的条目数（`git status --porcelain` 计数） |
| `commits` | 本次激活起点之后的提交数（`progressBase..HEAD`，通过 `git rev-list --count` 读取）；第一次采样固定 `progressBase`，唤醒会把该字段重置，让恢复后的回合从真实 `HEAD` 起算并报 0，绝不继承上一回合的提交数 |
| `progressUnknown` | 上一次采样读不到；事实是“未知”，不是零 |

当 `now - max(lastWriteAt ?? spawnedAt, lastEventAt) > STALLED_WINDOW_MS` 时，存活的行被判为 `stalled`；
`STALLED_WINDOW_MS` 为 20 分钟（`host/tool-progress.js` 中的模块常量，不是配置键）。
`tower_inspect({view:"roster"})` 在读取时判定，因此上一轮节拍之后才越过窗口的行在下次读取就会被标出，
并同时渲染支撑判定的数字：

```json
{"name":"worker-m1","state":"active","stalled":true,
 "progress":{"edits":0,"commits":0,"lastWriteAt":null,"lastEventAt":1760002460000,
             "lastWrite":"never","lastEvent":"41 min ago",
             "summary":"edits: 0, commits: 0, last write: never, last event: 41 min ago"}}
```

事实未知的行绝不会是 stalled：视图返回 `stalled:false`，并用 `stalledReason` 点名失败原因
（`facts unknown: git status failed`）。尚无采样、窗口被关闭的行同样如此。未知既不能证明有产出，也不能
证明没有：它既不进入也不离开该判定，因此之后的采样会延续同一个转变，而不是再写一条记录。

采样有界且便宜。每次真正走到 roster 扫描的 watchdog 节拍都会对每个记录了自己所拥有检出的存活行采样：
对 worktree 做一次 `store.stat`、一次 `git status`（适配器提供 `worktreeChanges` 时用结构化读取）、一次
`git rev-list --count`，两次 git 读取各带 2 秒超时，最多再取 32 个文件 mtime。survey 行从不采样，reviewer 行
也不采样：两者的放置都是只读的（survey 读共享检出或游离 sandbox，reviewer 读的是一个没有 shell 可写的
游离评审检出），周边的脏文件和提交并不属于它的产出，而按写入判定的结果会让每个较长的只读评审或 survey
都被误判为停摆。worktree 不存在时什么都不记录；任何读取失败都会把该次采样标为未知，而不是写入零。只有事实
或判定真的变化时才写 state，因此空转的子代理每轮只花两次 git 读取，不产生 state 写入。

转变本身也是消息：一行进入判定时恰好写一条 `stalled <name>: <数字>` 活动，观测到实际工作、判定结束时恰好
写一条 `recovered <name>: <数字>`。两者都是普通的 `watchdog` 活动行，在 state 锁下追加，因此
`tower_inspect({view:"status"})` 已渲染的常规活动 tail 无需专门读取就能看到该转变；而判定未变的节拍不写任何东西。

### roster 上的推理健康（#365）

`stalled` 只度量 worktree 产出（#309）。provider 正在重试的子代理可能仍然活着并在思考，却可以超过窗口仍然零编辑。
因此 `tower_inspect({view:"roster"})` 为每一行以及非 compact 的单代理 roster 回复附加三个读取时字段
（`compact:true` 仍只保留 `{name, role, missionId, state}`，`status` 视图不变）：

| 字段 | 含义 |
| --- | --- |
| `health` | `working`、`retrying`、`idle` 或 `unknown` |
| `modelRetries` | Host `llmRetry` 投影当前步骤各条目中记录的最大 `retry`；`health` 已知时存在，`unknown` 时省略 |
| `healthReason` | `health` 为 `unknown` 时说明原因的有界稳定 token；只在 `unknown` 时存在 |

观测来自存活的 Host，而不是文件或转录：

- `ctx.get('agents').get(agentId)` 是实时 agent 注册表。存活 agent 的 `status` 是 `running` 或 `idle`。没有 handle 表示没有存活的 agent，得到 `health:"unknown"` 与 `agent-not-live`；仅凭这一点既不是 `idle` 也不是 `stalled`。
- 对存活的 agent，`ctx.get('sessionProjections').stateOf(agent.session, 'llmRetry')` 读取 Host `llm-retry` 插件注册的 `llmRetry` 会话投影（stateVersion 1，不是 wire 投影）。`agent.session` 只作为不透明 handle 传入；Tower 绝不读取会话日志、转录或事件。状态是以 provider 与 policy 为键的普通记录，每个值为 `{retry: 大于等于 0 的整数, retryId: string}`。`modelRetries` 是所有有效条目中最大的 `retry`，空记录为 0。

判定如下：

- `running` + 可读且存在正的 retry 的 `llmRetry` 记录 -> `health:"retrying"`，`modelRetries` 为该最大值。Host 在 `llm/retry` 时设置 `llmRetry`，只在 `step/start` 或 `turn/end` 时重置为 `{}`；`llm/retry-started` 不会重置。因此运行中步骤上的非空记录表示“当前步骤已经尝试过 provider 重试”。重试成功后它仍会保留到下一个步骤或回合边界，所以 `retrying` 并不证明此刻正在休眠或处于退避等待；该投影也没有时间戳，Tower 不会报告 `lastModelActivityAt` 或重试时刻。
- `running` + 有效但为空或全零的记录 -> `health:"working"`，`modelRetries: 0`。
- 存活的 `idle` -> `health:"idle"`。除非可读投影报告残留值，否则 `modelRetries` 为 0；该残留值绝不会让 idle 行变成 `retrying`。idle 由实时 `status` 得出，因此投影不可用或格式错误不会把存活的 idle 行变成 `unknown`。
- 其他任何不确定情况 -> `health:"unknown"`，带 `healthReason`，不带 `modelRetries`：缺少或敌意的 agents 服务（`agents-unavailable`、`agents-lookup-threw`）、agent 查询抛错（`agent-lookup-threw`）、没有存活 handle（`agent-not-live`）、status 不可读或不在预期内（`status-unavailable`、`status-unknown`）、缺少 session（`session-unavailable`）、投影服务或 `stateOf` 缺失/不可用（`projections-unavailable`、`projections-lookup-threw`）、投影读取抛错（`projection-read-threw`）、投影状态为 `undefined`（`projection-unavailable`），或者记录/条目不是 `retry` 为有限非负整数的普通对象（`projection-malformed`）。空白或非字符串 `agentId` 为 `invalid-agent-id`；意料之外的兜底捕获为 `probe-threw`。token 都是固定字符串，绝不携带 Host 错误文本，探针也绝不会把异常抛进视图。

边界与限制：

- 这是已安装的 DSH 桌面 Host 0.3.0-rc.4 上核验的形状。读取入口是 `sessionProjections.stateOf`，该 Host 已将其标记为弃用并按注册表记录一次警告；它被可选地守护，如果某个 Host 没有它或改变了投影，字段会退化为 `unknown` 而不是猜测。未知既不是停摆的证据，也不是在工作的证据。
- 只同步探测被选中的行，每行一次：`agent`/`tail` 先收窄 roster。不读取目录、转录，不使用定时器或轮询。没有新增配置键、schema 字段、工具参数、state 写入或活动行；`health`、`modelRetries`、`healthReason` 每次读取都重新计算，绝不持久化到 roster 行。
- `stalled` 与 `progress` 保持 #309 的 worktree 规则不变。零编辑的重试中子代理在 20 分钟窗口之前是 `{health:"retrying", stalled:false}`，之后是 `{health:"retrying", stalled:true}`；working 或 unknown 的子代理独立地越过同一 worktree 窗口。

### 有界的目录读取（#239、#286、#316）

每一次 roster 观测都走同一个入口 `observeCatalog`（`host/tool-observers.js`），并且有双重上限：每个父目录
读取与调用方 `AbortSignal`、`OBSERVE_PER_PARENT_MS`（20000 毫秒，取值同
`OBSERVATION_DEADLINE_MS`）赛跑；整个观测不超过 `OBSERVE_DEADLINE_MS`（30000 毫秒）；同时最多
`OBSERVE_CONCURRENCY`（4）个读取在飞。这些预算是模块常量而不是配置键，并且始终小于宿主工具超时。它是
上限而不是缓存：之后的调用会重新读取目录。同一个读取入口服务于 merge/rebase/spawn 门禁、
`tower_init({op:"adopt"})`、`tower_send`、`tower_interrupt`、watchdog 每轮扫描，以及 status、roster、
preflight 视图。

有一次调用例外：`tower_spawn` 预检自身的读取由该预检的预算约束，而不是上述常量。预检把解析后的
`spawn.preflightTimeoutMs` 转发给读取器，读取器为读取之后的阶段留出一个余量项（`TOOL_DEADLINE_SLACK_MS`，
60000 毫秒），因此读取窗口是 `max(min(20000, 预算), 预算 - 60000)` —— 默认 180000 毫秒预算下为
120000 毫秒。预算高于读取器的 20000 毫秒下限时，观测因而在预检截止时间之前结束，拒绝信息才得以点出
操作者可以调高的预算；预算不高于该下限时，窗口就是预算本身，预检截止时间可能先到，拒绝退回到点出同一配置键的
预飞截止文案。配置上限先于该折算生效。未显式指定上限且处于
`tower_spawn` 调用帧内时，读取继承同一折算（#316）。

超时、被取消或失败的读取不会被悄悄丢弃：观测会为每个请求的父目录保留一条条目，并在
`unfinished:[{parent, reason, elapsedMs}]` 里点名所有未覆盖的父目录，`reason` 是 `deadline`、`aborted`
或 `unreadable` 之一。超时与被取消都是正常结果，只有 roster 视图本身损坏才会抛出。父目录给出了空子列表时
读取是完整的但非权威（#F73），因此不会进入 `unfinished`。

工具返回部分结果而不是看起来完整。`tower_inspect` 的视图只在至少一个父目录未完成时附加顶层
`observation:{unfinished, elapsedMs, deadlineMs}`：`status` 的单代理读取与 `includeGate`、`roster` 的表
与单代理读取都携带它；`preflight` 返回 `status:"partial", phase:"activity"`，为每个未完成的父目录给出一条具名
`unfinished` 行，并点出未完成或未运行的下游检查；`tower_send` 把它附加到投递结果；`merge`/`rebase`/
`teardown`/`adopt` 把它附加到各自结果。超时的父目录记为 `unavailable: observe-timeout` 且
`parentAuthoritative[parent] = false`，因此部分读取永远不能证明缺失，也不会进入 watchdog 的 stale 计数。

`preflight` 的目录观测只覆盖本次判断的 mission（#339）：只读取该 mission 存活 roster 行的父目录；该 mission
没有存活行时不读取任何父目录，因此无关的挂起父目录不会耗尽其预算。活动读取仍然超时或留下未读父目录时，
`preflight` 保持 `status:"partial"` 与 `partial:true`，但仍会用已有的观测求值确定性的合并门禁并计算有序计划
（未观测的目录按"没有任何父目录被证明为 `ok`"传入，绝不按干净传入）。部分结果保留真实的 `blockers`、`order`、
`cycle`、`warnings` 与 `checks`，设置 `liveness:"unproven"` 并追加一条 `liveness-unproven` 警告；父目录无法
读取的存活 roster 行同时带有门禁的 `worker-status-unknown` blocker。活动预算用尽后，门禁与 state/plan 还有
至多 15000 毫秒的有界裁决宽限，仍落在 `tower_inspect` 声明的 90000 毫秒上限内。部分求值仍不写
`gate.aggregate` 记录，也绝不是干净的裁决；`tower_merge` 会自行重新求值门禁，不把部分 preflight 当作批准。

看到目录超时的 spawn 预检会拒绝，而不是启动 worker：`[tower:spawn-unavailable]`，`details
{phase:"observe", reason:"observe-timeout", elapsedMs, budgetMs,
observation:{timedOut, parents, deadlineMs, unfinished:[{parent, reason}]}}`。
消息点名限定该次读取的预算以及可以调高它的键（`spawn.preflightTimeoutMs = N 毫秒`）；`nextAction`
先给出重试，再提示调高 `spawn.preflightTimeoutMs` 让一次完整目录读取落在预检之内，最后点名 adopt 的
`retireUnreadable` 操作者确认，因此卡住的目录不再需要手工编辑 `state.json` 来解决。spawn 不会声称该行
已停止；它说明在目录回答或操作者退休该行之前，这一行保持未证明。

watchdog 一次只跑一轮（单飞：一轮运行期间到达的调用返回 `skipped:"in-flight"`，而不是再堆一次读取），
既限制整轮（180000 毫秒）也限制每次目录读取，并为每个仓库分别记录上一轮——时长、读取的父目录数、
超时父目录数、未完成父目录数、失败读取数、最后一次跳过原因——以及该仓库累计的完成/跳过/挂起计数。
发生超时的一轮会让该行变为 `warn`；被拒绝的一次节拍不属于任何仓库，因此只作为进程级明细
（`N skipped, H hung`）出现，而不是某个检出的判定——卡住的目录仍然不会看起来像空闲目录。计数器按仓库根目录区分：一个检出中
变差的轮次不会给另一个检出带来警告；该行只看被检查仓库自己最近完成的一轮，因此一次干净的轮次会清除
先前的 `warn`，而累计数字仍留在明细里。`tower_inspect({view:"doctor"})` 以仅警告的
`catalog-observations` 行渲染它（紧邻 `observation` 行）：发生跳过或留下未完成父目录的一轮是 `warn`
而绝不是 `fail`，因为健康状态不能取决于远端目录是否回答。

### 尝试账本：每一次死亡都有死因

只有 roster 行无法说明子代理为什么停止：重启之后它只是一个没有故事的状态。`state.attempts` 是
每次 spawn 背后的持久账本（#265）。它是可选的顶层数组——不提升 schema 版本，与 `baseCommit`
同类——单条记录形如：

```json
{"attemptId":"attempt-…","missionId":"M7","rosterName":"worker-m7","agentId":"child-3","startedAt":1760000000000,"endedAt":1760000012345,"at":1760000012345,"state":"ended","cause":"provider","code":"tool-internal","signal":null,"message":"provider crashed: 503","lastEvent":"activation failed after the child started","checkpointId":null,"resumable":true,"remedy":"wait for the provider to recover, then spawn a replacement; the worktree is kept","partialOutputRef":null}
```

记录形状是固定的，而原始账本之外的字段都是可选的，因此更早写下的文档在 schema 版本 5 上仍然
校验通过：`at` 重复结束时间，`resumable` 说明派生一个替补能否续跑，`remedy` 是通知里重复的
具体下一步，`partialOutputRef` 指向死掉的子代理留下的产出（没有则为 `null`）。打开的记录不携带
这些字段。

`tower_spawn` 在预留 roster 行或调用 `startActivation` **之前**先写入 `started` 记录。这个顺序就是
保证：若进程在这两个窗口中的任何一个死亡，下一个读者仍有一条 started 尝试可分类，而不是一行没有
死因、甚至没有行。激活返回后，`recordSpawn` 会把子代理 id 补到记录上。

每一种结束都通过同一个封闭词表分类：`report`（子代理完成或报告）、`crash`、`quota`、`timeout`、
`cancelled`、`interrupted`、`provider` 或 `unknown`。只有 `tower_interrupt` 可以写入
`interrupted`。`unknown` 永远不是终态：它记录此刻无法观测到死因，并让尝试保持 `started`，下一次
**权威**观测必须把它解析成具体死因（目录确认消失解析为 `crash`——行在没有报告的情况下消失——行已
inactive 解析为 `report`，被回收的停滞预留解析为 `timeout`）。这就是把 #241 的规则用到死亡上——未知观测绝不变成
状态事实。`failed` 行是记账而非观测：激活后的拒绝路径会写下 `failed`，而它启动的子代理可能仍在运行，
因此权威目录只要仍报告该子代理 `running`，尝试就保持打开，直到子代理真正停止。

词表命名的是死亡本身，而不是导致它的工具。#265 的设计表因此映射到它上面：`report`、`timeout`、
`quota`、`provider` 与 `unknown` 保留原名；蓄意 **kill** 在激活前是 `cancelled`，对
`tower_interrupt` 是 `interrupted`（只有 interrupt 写入者可以记录它）；**目录确认**（catalog-confirmed）
的消失是 `crash` 并带 `code:"catalog-confirmed"`——子代理没有报告，权威目录证明它已不在。任何读者
都无法归类的死因是 `unknown`，绝不是沉默：它保持打开，把观测写进 `lastEvent`，由下一次权威巡检归类。
打开的记录不携带结束字段，因此它自身没有 `remedy`——remedy 随归类后的结束一起写入。

非预期结束（`crash`、`timeout`、`quota`、`provider`）不得让 mission 停在 `active` 却没有活着的
worker。关闭尝试的同一次 state 写入会把 mission 标为 `blocked`，携带 `worker-died` blocker，其文本
点名 attempt、死因与 remedy——spawn 替补，或明确清除 blocker。mission 若还有另一条活着的 roster 行
则不动；`report`、`cancelled`（蓄意停止）与 `interrupted` 只结算行而不阻塞。
`tower_inspect({view:"status",missionId:"M7"})` 按从新到旧投影最近十条尝试（打开或结束）；
`tower_inspect({view:"doctor"})` 增加 `dead-attempts-recovery` 行：当“死掉的尝试在未结算 mission
上没有替补”，或“打开的尝试超过 orphan 宽限却完全没有 roster 行”时告警。

每一种结束都只写一次，且只由一个写入者在同一个 state 锁下完成：尝试结束与 roster 状态转换
（`failed`；蓄意停止为 `interrupted`；普通 `report` 把行留在 `inactive`）。按死因取词的辅助函数（#333）
决定尝试写入者的活动措辞：`report` 绝不会被称为死亡——`recordAttemptDeath` 关闭尝试时（包括 outcome
写入被吞掉后的兜底）写作 `<name> ended: report — attempt <id>`，巡检解析时写作 `<name> ended: report
(attempt <id>)`——蓄意 interrupt 在这些行里是 `<name> interrupted`，其他所有终态死因保留
`<name> died: <cause>…`。常规的 `recordSpawnOutcome` 与 `recordInterrupt` 路径不使用该辅助函数：
它们写自己的 spawn 活动行（`<name> <state>: <outcome>`，例如 `worker-m1 inactive: completed`；或
`<name> interrupted: <outcome>`），因此正常完成在这里同样不会被描述为死亡。

普通结束——原因为 `report`，且 roster 行健康地进入终态 `inactive`——既不是死亡，也不是塔需要决定的事：
持久尝试记录照常写入，但不发送任何 inbox 消息。每一种异常结束——`crash`、`quota`、`timeout`、
`cancelled`、`provider`、`interrupted`，或让行停在非 `inactive` 状态（或根本没有行）的 `report`——
都会写入恰好一条发给 `tower`、`kind:"agent-died"` 的 `state.messages`。主题复用同一套按死因措辞：
`<name> ended: report`、`<name> interrupted`，或 `<name> died: <cause>`。消息携带 `attemptId`、
`missionId`、死因（已知时附 `code`/`signal`）、子代理能否恢复，以及下一步动作；因此 `tower_inbox`
既是通知也是去重凭据：同一个 `attemptId` 第二次上报是空操作，绝不会产生第二条消息。这个保证在被吞掉的
错误中依然成立：当 outcome 写入本身抛错时，兜底路径仍会记录结束与 mission 转换，因此不可见的错误无法变成
不可见的死亡。账本上限 500 条，只淘汰最老的 **ended** 尝试——`started` 记录是证据，绝不驱逐。

### 回合账本：每个提交由谁产生（#295）

尝试账本说明一个回合如何结束；`state.turns` 说明存在过哪些回合、每个回合产出了什么。它同样是一个
可选的顶层数组，schema 版本仍为 5，因此没有该字段的旧文档原样加载：

```json
{"id":"turn-…","missionId":"M7","agentId":"child-3","rosterName":"worker-m7","reason":"wake","openedAt":1760000000000,"closedAt":1760000012345,"outcome":"completed","tip":"a1b2c3d","promptedBy":"message-…"}
```

`tower_spawn` 激活子代理时打开回合（`reason:"spawn"`），`tower_send({wake:true})` 让已停止的 worker
重新开始时打开回合（`reason:"wake"`，`promptedBy` 为持久化消息 id）。回合只关闭一次，并与结束它的
事实写在同一次 state 写入中：`tower_complete` 写入 `completed` 与分支 `tip`（尽力而为：读不到 ref 时
记录 `null`），interrupt 写入 `interrupted`，记录到的死亡写入 `died`（`cancelled` 尝试关闭为
`cancelled`）。每个 agent 最多只有一个打开的回合；新回合打开时，若上一回合没有记录的结束，则把丢失的
结束关闭为 `interrupted`。未确认的 interrupt（`interrupt:true` 搭配 `wake:true`）会故意让回合保持
打开，因为子代理可能仍在运行（#287）。

账本上限 500 条，只淘汰最老的 **closed** 回合——打开的回合是证据，绝不驱逐。
`tower_inspect({view:"status",missionId:"M7"})` 在 mission 详情中投影最近三个回合；它保持只读。
它回答的审计问题是同一 agent 的返工：最新的 `completed` 回合点名该回合结束时的提交，以及促使恢复
回合的 wake 消息；而 completion 与 review 仍然绑定提交。

## 持久后台任务（#259，ADR 0013）

`tower_merge`（#259）、`tower_verify`、`tower_test` 与 `tower_complete`（#260）各自接受可选布尔值
`async`（默认 `false`）。省略或为 `false` 时走既有同步路径，返回与旧版完全一致的字节：包括 merge
的 `record` 与已落地 reconcile 路径、verify 的逐检查回执结果、test discovery 的无损 payload 以及
完成回复。非布尔 `async` 在任何任务行创建前返回 `invalid-argument`。

为 `true` 时保持与今日相同的授权与校验后才铸造任务。`tower_merge` 是仅控制塔授权加 `timeoutMs`、
`record` 校验（未知 mission 返回现有 `mission-missing` blocker 结果；无分支 shape 抛出
`invalid-transition`；无 worktree 返回现有 `branch-missing` blocker）。`tower_verify` 是
worker/reviewer 授权、mission 参与关系、封闭白名单与 `tests/*.test.mjs` 路径规则、超时边界与 worktree
检查。`tower_test` 是同样的执行者/worktree 检查、`tower-tests` 组件开关以及 worktree `package.json`
的 `tower.testDiscovery` 校验；组件被禁用、未启用或未声明 discovery 时直接返回既有同步
`configured:false` 拒绝 payload，不创建任务行。`tower_complete` 是完整的 `tower.checkCompletion` 准入
（属主、任务/blocker、提交、交付物、引用的 `runId`/`redProofId`、报告大小与无未读 inbox）；拒绝会抛出
既有错误且不创建任务行。错误授权/形状总是沿用既有错误；无中止时同步输出字节保持不变，同步调用
与后台流水线共用相同的写前回执/完成取消边界。

接受后回复是输出联合的第二支，没有 `ok` 标志：

```json
{"accepted":true,"job":{"id":"job-1","kind":"verify","status":"running","missionId":"M1","requestedAt":1760000000000},"deduplicated":true,"nextAction":"job-1 (verify M1) is running; …"}
```

`kind:"merge"`、`"verify"`、`"test"` 与 `"complete"` 都声明同一支（`tower_merge` 的示例使用 `merge`）。
铸造与启动后台分开：一次短暂的 state 锁写入任务行，随后任务在全新的、脱离调用帧的 async-local 帧中
运行，使用自己的 Tower 实例（绝不重用调用作用域的 Tower 或 state 缓存）与运行时自己的
AbortController 信号。每种类型复用唯一一条既有流水线而不是复制品，因此同步字节与后台工作不会漂移：

- **`tower_verify`** 在新 Tower 上重新校验封闭白名单并运行同一个顺序 runner：每个白名单检查都会运行，
  failed、timeout、error、unavailable、inconclusive 或 non-red 的检查绝不阻止下一项。每项 test-run 回执
  与 red-proof 回执只在其写入于取消之前开始时才会以接受时捕获的 `source`（`by`、`role`、`agentId`）
  和 tip 绑定记录。取消阻止任何新命令及新回执/red-proof 写入开始：每次写入前立即检查信号，并把信号
  传入 recording 层可取消的 state 锁等待与写前边界。全部通过结算为 `completed`，结果是有界的
  `result:{ok:true, summary, runIds, data}`（紧凑检查列表）；任一非通过检查结算为 `failed`，使用编目的
  `error.code:"tests-failed"`，消息点名每个非通过检查/状态，有界 `details.checks` 携带对应 `runId`。
  已经持久提交的回执或 red proof——包括中止竞态时已在途并落地的写入——仍留在 `mission.testRuns` /
  `mission.redProofs` 作为真实证据，绝不回滚。若在下一个写入开始前观察到中止，任务结算为 `cancelled`，
  `result:null` 且 error code 为 `cancelled`（绝不声称 pass），并在 `details.receipts` 点名已落地回执；
  若最终回执/red-proof 写入就是最后动作且已落地，流水线返回实际 pass/fail 结果，任务据此结算
  `completed`/`failed`。因此失败或 inconclusive 检查绝不被 completed verify 报告为 `ok:true`；被取消
  的任务绝不携带 result 或声称 pass。
- **`tower_test`** 在新 Tower 上运行既有 `runMissionDiscovery` 流水线，保留 `tower-tests` 组件开关与
  “零测试即 inconclusive、绝不算通过”规则。discovery 命令与回执写入边界同样遵守上述规则：中止会杀掉/
  阻止新命令，并阻止尚未开始的回执写入；因此命令完成后、回执写入开始前观察到中止会以 `cancelled`
  结算且不产生回执。回执写入自身在锁等待前与 state 写入前检查信号；已经在途并落地的回执事务返回为真实
  证据，且因它是本流水线的最后写入，任务按实际结果结算——已配置且结论性通过结算为 `completed`，结果
  有界且 `runIds:[receipt.id]` 并带紧凑计数；失败、未配置或零测试/inconclusive 照旧记录回执，并以
  `tests-failed` 与有界诊断结算为 `failed`；超出 discovery 时间预算的命令以 `tests-timeout` 结算为
  `failed`。被取消的任务 `result:null`，绝不声称 pass。任务结算绝不改变 mission 状态。
- **`tower_complete`** 保留有序流水线：接受时由 `checkCompletion` 校验准入，`tests.admission` 为
  `complete` 时后台运行 discovery，随后 `tower.complete` 在全新状态上于自身准备与结算/写入事务中重新
  校验准入。discovery 回执在完成尝试之前记录；若观察到中止时回执写入尚未开始则不会记录，而已经记录的
  回执（包括中止竞态时在途写入已落地者）在完成被拒或被取消时仍留在 `mission.testRuns` 作为证据。链接
  信号被传入完成事务的 state 锁等待与事务内写前守卫：在等待该锁之前或期间中止，或在完成 mutation/state
  写入开始前中止，都会以 `cancelled` 结算且不写入完成（mission 保持 active，无 completion report）。
  一旦完成 state 写入持久落地，即使中止在写入期间或刚结束后到达，任务也结算为 `completed`，带真实有界
  结果（包括已完成 mission 投影、提交数、未读数）与 `completed` 通知；已落地完成绝不被报告为 cancelled，
  且这一真实 `completed` 结果会像其他已完成任务一样唤醒捕获的存活属主。
  拒绝或其他接受后失败结算为 `failed`，保留底层编目 code（`invalid-argument`、`tests-failed`、
  `git-failed`、`stale-base` 等）与消息；准入被拒时不尝试完成写入。
- **`tower_merge`** 保持 #259 已交付的同一条合并流水线（`observeActivity` → gate → 记录 `mergeIntent`
  → `gitMutex` → 合并 → 写 mission 记录）及其 `merge.timeoutMs` 窗口。

按属主决定 2，`merge` 任务在提交回合被中断后继续运行，绝不绑定该回合的信号。`verify`、`test` 与
`complete` 任务随提交回合取消：工具仅在接受后把调用实时的 `exec.signal` 交给运行时，运行时把它链接到
任务自己的 controller（`merge` 忽略它）；显式回合中止会中止运行信号，从而由既有适配器杀掉正在运行的
子进程，并让各流水线在显式边界观察取消。正在运行的子进程仍会被杀掉，任务以先到先赢结算为
`cancelled`，`error.code:"cancelled"`、`result:null`，写入一条 `tower-jobs` 通知且不 wake。

取消只在开始新工作或新持久写入之前的边界生效，绝不追溯改写已落地内容：

- **中止后不开始新命令或新回执/red-proof 写入。** Verify 的逐检查回执与 red-proof 写入、以及 discovery
  的回执写入（tower_test 与完成期 discovery）在每次写入前立即检查信号；应用 recording 层
  （`recordTestRun`、`recordRedProof`）也接受可选信号，并在锁等待前、取得锁后、以及 state mutation/
  写入前检查，因此 state 锁等待可取消，已中止的调用不会取锁也不会写入任何内容。运行时不再在事后把
  成功返回一概改写为 `cancelled`。
- **已经提交的回执或 red proof 保留为证据。** 中止到达时已经在途的事务允许落地：已提交回执/red proof
  留在 `mission.testRuns`/`mission.redProofs`，绝不回滚，后续写入也不再开始。若它是流水线的最后写入且
  流水线报告了实际结果，任务按该真实结果结算（真正通过为 `completed`，否则为 `failed` 并带底层 code，
  例如 `tests-failed`）。若在下一个写入开始前观察到中止，流水线抛出编目的 `cancelled` 错误，任务以
  `cancelled` 结算、`result:null`；其错误在 `details.receipts` 点名已落地回执，它们仍是证据，但绝不会
  被呈现为已取消任务的通过结果。被取消的任务绝不携带 result，也绝不声称 `ok:true`。
- **完成提交边界。** 链接信号经由 `commitCompletion` 传入 `tower.complete` 的 state 锁获取与写前守卫。
  在等待该锁之前或期间中止，或取得锁后在完成 mutation/state 写入开始前中止，都会抛出编目的
  `cancelled` 结果且不写完成（mission 保持 active、无 completion report、无 completed 通知）。一旦完成
  state 写入持久落地，即使中止在写入期间或刚结束后到达，任务也会以 `completed` 结算并带真实结果
  （已完成 mission 投影、提交数、未读数）与一条 completed 通知；已落地完成绝不被结算为 cancelled。

已经中止的信号走既有接受期取消且不创建任务行；接受后才观察到已中止则不再启动工作，仍把已铸造的行结算
为 cancelled。正常结束的回合不会中止 `exec.signal`，因此任务会跑完；监听器在结算/释放时移除。插件释放/
HMR 会中止运行时 controller 并抑制旧实例结算，未完成的行只留给 `unknown` 对账。任务只在本 DSH 进程
内运行，不恢复执行。

**任务账本。** `state.json` 在 schema 版本 5 上新增可选根字段 `jobs` 与 `jobSeq`——无需迁移，旧文档仍
有效。行字段为 `{id:"job-<n>", kind, status, missionId, agentId, agentName, inputDigest,
requestedAt, startedAt, settledAt, host:{pid,boot}, result, error, noticeId, notifiedAt}`。`kind`
可为 `merge|verify|test|complete`（#259 产生 `merge`，#260 产生 `verify`、`test` 与 `complete`）；
`status` 为 `running` 或终态 `completed|failed|cancelled|unknown`。`inputDigest` 是对实质输入的规范
JSON 取 sha256，排除 `async`、`full` 与 `signal`（仓库身份从不是输入参数；`repoRoot` 键在进入处理函数前
即被拒绝，#277）：merge 哈希 `missionId` 与提供的
`timeoutMs`/`record`；verify 哈希 `missionId`、提供的 `checks` 与显式 `timeoutMs`；test 哈希
`missionId`；complete 哈希 `missionId` 与每个出现的 `report`/`result`/`checks`/`files`/`resolves`
（规范键序）。`jobSeq` 单调递增，`job-<n>` 绝不复用。每个仓库保留最新
100 条终态/`unknown` 行，`running` 永不裁剪。结果 `{ok, summary, runIds?, data?}` 与错误
`{code, message, details?}` 摘要上限 8 KiB，超出时以确定性的 `… [truncated]` 标记截断；证据仍在合并
记录与 mission 的 `testRuns` 中，不在此复制。

**接受键与单飞。** `(kind, missionId, inputDigest)` 为幂等键。同键在任务 `running` 时返回该任务并带
`deduplicated:true`，不启动第二个 runner；已结算的匹配行不会阻塞新调用，而是铸造下一个 id。每个仓库
至多一个活动的 `merge` 任务，每个 mission 在三种仓库代码类任务（`verify|test|complete`）中合计至多
一个活动任务。活动任务期间不同 async 键或类型，或仓库代码任务持有该 mission 时的任何同步
`tower_verify`、`tower_test`、`tower_complete`（以及 merge 任务活动时的同步 `tower_merge`），都以
编目的 `job-active` 错误拒绝，消息与 `details.holder` 点明持有者；本版本不排队，无活动持有者时同步
调用行为与旧版完全一致。

**结算与通知。** 单次 state 锁事务遵循先到先赢：只有 `running` 能进入一个终态，写入有界的 `result`
或 `error`，并通过既有消息存储在同一个事务中向接受时捕获的提交属主（根会话为 `tower`，或对应 roster
地址）追加一条来自合成发送者 `tower-jobs` 的消息。消息 id 存入 `noticeId`；终态事务本身绝不唤醒任何
人，并把 `notifiedAt` 留为 `null`。迟到或重复结算不能覆盖终态
行，也不能追加第二条通知；通知存储失败时终态行仍持久化，`noticeId` 为 `null`。该通知是 `tower_inbox`
可见的持久信号，沿用既有 inbox 计数与确认规则，未读通知仍会阻止 `tower_complete`。后台失败（例如门禁
`stale-base` blocker、合并/钩子失败、未通过的 verify 检查、失败或 inconclusive 的 test discovery、
被拒绝的 completion 准入，或抛出已编目错误）结算为 `failed`，`result:null`，底层 code 在
`error.code`、消息在 `error.message`；工具调用本身已经成功，这不是工具错误。被取消任务结算为
`cancelled`，`error.code:"cancelled"`；`unknown` 仅是崩溃对账状态。结果摘要绝不在底层工作未真正通过时
声称 `ok:true`，所有结果/错误仍限制在 8 KiB 内。

**属主唤醒（#262，ADR 0013）。** 只在上述终态事务提交任务行与持久 `tower-jobs` 通知**并且** Tower state 锁释放之后，执行首次胜出结算的那个后台 runner 才针对真实的终态 `completed` 或 `failed` 结果做一次尽力而为的唤醒交接。对 `cancelled`（包括边界前的回合中止取消）、`unknown`、崩溃/reload 对账、重复或迟到结算（`settled:false`）、teardown，或在结算进行中已 dispose 的 runtime，绝不唤醒。仅在最终完成/回执写入落地后才到达的回合中止所导致的已结算 `completed` 仍是真实 `completed` 结果，照常唤醒。通知存储失败（`noticeId:null`）会跳过唤醒，因为没有可点名的持久通知；绝不编造通知 id。

- **只唤醒捕获的提交属主。** 接受时记录 `agentId = String(exec.agent.id)`（Host Agent/Session id）与 roster 地址 `agentName`（根为 `tower`，子代理为 worker/reviewer 名称）。结算时重新解析同一 id；不广播、不向其他代理发唤醒、不在子代理缺失时以根代理、不伪造发送者。唤醒文本的 source kind 为 `tower-jobs`，不是 `tower_send`。
- **精确 Host 接缝（已安装 Host 0.3.0-rc.3，M296）。** ADR 0013 早先的 `subagents.sendMessage` 方案已被取代：它需要另一个存活树成员作为发送者且拒绝唤醒 `tower`。组合后的 Host 服务是 `ctx.get('agents')`（`AgentRegistry.get(ownerId)`），与随 Host 发布的 `dsh-tool-jobs` 使用同一接缝。Tower 不把 `agents` 加入插件 `inject` 列表；服务缺失必须使组合降级而不是致命失败。`host/job-wake.js` 在结算时通过可选 `ctx.get('agents')?.get(ownerId)` 惰性查找。若上下文/服务/注册表/属主缺失或属主已不再存活，结果为 `{attempted:false, delivery:"skipped", reason}`，唯一投递是持久 inbox 通知。对于 worker/reviewer 子代理，正常结束的子代理空闲时会被释放并移出注册表；只有仍存活的子代理才会被唤醒，否则无唤醒且不代理到根。根 `tower` 会话空闲时仍保持注册，是指定的旗舰目标。
- **同步的 idle/busy 分支。** 属主存活时：`owner.status === "idle"` 调用 `owner.followup(message)` 并返回 `{attempted:true, delivery:"followup"}`：Host 为被唤醒属主启动/排队一个新回合（`maintenance` 阶段报告 `idle`，因此唤醒会锁存到维护结束）。其他状态调用 `owner.inject(message)` 并返回 `{attempted:true, delivery:"inject"}`：作为当前回合的 next-step 消息，不开启新回合。状态读取与调用在同一个同步段内；结算绝不 `await whenIdle()`、模型响应或定时器，也没有重试队列或重试计数。唤醒调用发生在所有 Tower state 锁之外，使被唤醒属主可立即重新进入 Tower 工具与 state 锁。读取状态或调用 `followup`/`inject` 时抛出会被捕获为 `{attempted:true, delivery:"skipped", reason:"wake-threw"}`，并记录在 runtime 内存中的有界诊断里；绝不会以 rejection 逃入后台任务。
- **消息形状。** `host/job-wake.js` 中的纯构造器不导入任何 Host 包，返回新的普通深度冻结 UserMessage：`{id: randomUUID(), role:"user", content:[{type:"text", text}], source:{kind:"tower-jobs", form:"notice", summary}}`。每次尝试唤醒生成唯一 id。文本只点名 job id、kind、`completed`/`failed` 状态、mission id 与 inbox 通知 id（`Tower job notice: job-1 (merge) settled completed for mission M1; inbox notice msg-1.`）；不含指令、提示、结果摘要或错误正文。`notice` 摘要同样点名 job/status/kind/mission/notice 事实，并限制在 120 字符内。只能为 `completed` 或 `failed` 构造消息。
- **`notifiedAt` 是尝试标记，不是成功声称。** 终态事务将其留为 `null`。只有 `wakeJobOwner` 实际调用了 `followup` 或 `inject`（`attempted:true`，包括该调用抛出）后，runtime 才执行一次短暂的尽力而为第二 state 锁事务 `markJobNotified`，把 `notifiedAt` 设为该同一插件 boot 中同一条 `completed`/`failed` 行的尝试时间戳。除 `notifiedAt`（及常规 `revision`/`updatedAt`）外不改任何内容：status、result、error、`noticeId`、消息与 `jobSeq` 保持不变，因此不会追加第二条通知，第一次时间戳胜出。被跳过的查找（`agents-unavailable`、`owner-not-live`、查找抛出）不算投递尝试，`notifiedAt` 保持 `null`；cancelled、unknown、对账与 teardown 行始终为 `null`。`notifiedAt` 只证明 Tower 做了尝试，不证明新回合已开始、消息被接纳或模型已回复。若标记写入自身失败，runtime 记录有界诊断且不重试唤醒或写入；终态行与持久通知仍是权威，错误绝不成为任务失败。
- **限制。** 只有仍在 `ctx.get('agents')` 中存活的属主能被唤醒。没有冷会话恢复、没有 `session_send_message`、没有 `await whenIdle()`，也不会在子代理缺失时以根代理；DSH 退出、HMR reload、会话关闭或子代理自然释放后，持久 inbox 通知等待下一次回合。若某个 runtime 在最终结算写入在途时被 dispose，会抑制过时唤醒：已提交的终态行和通知仍在，`notifiedAt:null`；若在提交前被抑制，行保持 `running`，留待下一实例对账为 `unknown`。不新增配置键、注入 Host 依赖、事件名、根字段或任务读取界面；唤醒只有针对 `completed`/`failed` 的一个固定行为。
- **实机验证状态（2.13.0）。** 已安装 Host 源码做过静态调查（M296）；本接线由 `tests/job-wake.test.mjs` 的 fake-Host 单元测试与 `tests/job-wake-integration.test.mjs` 的真实异步工具集成测试覆盖。发布负责人在真实已安装的 Desktop DSH `0.3.0-rc.3` 上对候选 `e2f6824` 记录的实机根唤醒探测，其 go/no-go 为 **GO，仅限所观测的空闲根会话、合并完成路径**：根会话提交 `tower_merge({missionId:"M299", async:true})` 并收到受理的 `job-1`（`running`，无 `ok`）；根回合 376 于 `2026-12-18T02:51:32.964Z` 结束；任务于 `02:52:13.485Z` 结算 `completed` 并将 M299 合并为 `62cb05c15c9d1b40fd570baaf3fa0cae5ba6cf6b`，留下持久 `tower-jobs` 通知 `msg-206`；尽力而为的唤醒记录了 `notifiedAt`；根会话于 `02:52:13.591Z` 自动启动回合 377，`02:52:13.727Z` 的 `user/message` 来源为 `{kind:"tower-jobs", form:"notice", summary:"job job-1 completed (merge) for mission M299; notice msg-206"}`，没有人工输入。该实机观测只覆盖空闲根会话针对已完成合并任务的 `followup`。繁忙属主的 `inject` 路径、失败任务的唤醒、实机 `cancelled`/`unknown` 或对账路径、实机 HMR/disposal，以及仅通知的重启/冷路径，均未在实机探测中执行；它们依赖 fake-Host 单元测试、真实工具集成测试或原因核对的静态覆盖。[运维手册](../../operations/runbook.md)记录协议与其已记录的结果。

**崩溃对账。** 仅当 `host.pid` 仍存活且 `host.boot` 等于当前插件实例的 boot id 时，`running` 行才被
信任。精确触发点是**已授权且未被取消的变更类工具调用**：`define()` 仅在授权、角色检查、workspace 锁
之后，并在 handler 帧内调用运行时的 `reconcileAuthorizedMutation`，且只有显式只读谓词没有将该调用归为
纯读取、并且工具没有声明 `skipReconcile` 时才调用。通用 `openTower(root)` 保持纯净、绝不对账：授权预打开、被拒绝的调用、已取消的调用
（包括其取消记录）以及所有只读调用，即使存在陈旧的 `running` 行，也绝不对账，且不改动 state 字节、
revision、消息、任务行、通知与锁。被拒绝的调用不改动活动日志。纯读取绝不对账，也不写入任何对账或
`type:"job"` 活动；普通纯读取（`tower_inspect` 非 `preflight` 视图、`tower_wait`、`list`/`status`
模式、导入状态查询）不改动活动日志。唯一已记录的例外是 `tower_inspect` 的 `preflight` 视图：完整求值仍会
追加其唯一一条 `gate.aggregate` 活动行（partial 不追加），且绝不写 state、board 或锁。已取消调用沿用既有
#285 取消记录器，可能仍会追加一条获准的 `type:"cancelled"` 活动行，但不会由此产生任何对账或
`type:"job"` 活动（state 字节、revision、消息、任务行与锁保持不变）。纯读取包括 `tower_inspect`
（全部视图；仅完整的 `preflight` 追加其已记录的 `gate.aggregate` 活动行）、`tower_wait`，以及混合工具
的只读模式：`tower_finding` 默认/`list`、`tower_batch` `status`、`tower_resource` `status`、
`tower_recover` `status`、`tower_import` `op:"map"` `action:"status"`，另有预览/检查模式
`tower_plan` `dry_run:true`、`tower_teardown` `dry_run:true`、`tower_rebase` `externalTip:true`
（后三者同时不刷新派生的 board）。`tower_inbox` 会写入已读回执，因此属于变更类；没有显式 `readOnly`
分类的工具默认按变更类处理，所以新工具会触发对账。`tower_recover` 是唯一退出对账的变更类工具：
它的 `clear-stale-lock` 与 `clear-workspace-lock` 动作自行修复锁记录，直接进入 handler 而不先对账，
因此 `clear-stale-lock` 能自己观察并改名那份已死亡的 state 锁，而不会被一次隐式的锁获取抢先回收；
`status` 本来就是纯读取。

插件实例的第一次已授权变更会用非缓存 Tower（`stateMemo:false`、全新解析；只读快照既不会被传入，也不会
被新实例替代）在 state 锁下把该仓库不受信任的 running 行**一次性**改写为 `unknown`。该写入落地终态行，
每行追加一条 `tower-jobs` 通知、不做唤醒尝试且 `notifiedAt:null`，并在本 boot 后续变更中缓存为空操作。新的 DSH 进程或进程内 HMR
reload（同 pid、不同 boot）在它的第一次已授权变更时同样对账；在那之前，读取如实显示磁盘上原始
`running` 行。并发已授权变更在锁上串行，第二个对账只看到终态行，不写入。对账失败不缓存，稍后的已授权
变更会重试；由于它绝不修改只读缓存快照，随后的 `tower_inspect` 只会看到已持久化状态。存活 pid 加当前
boot 保持 `running`。这是只记录持久性：DSH 退出后不恢复任何执行，新调用重新跑工作。接受与结算过渡还会
追加自由形式的 `type:"job"` 活动行（以行本身为准）。本次增量没有任务读取视图：`tower_inspect` 与
`tower_wait` 契约不变，操作者从 state 中的账本或 inbox 通知读取结果。

## 存活判定：live、quiet、gone、unknown

`state.roster` 只说 Tower 最后一次写了什么，无法说明子代理是否仍在应答。因此 `roster` 视图的每一行与单 agent 的 `status` 视图都带一个小对象 `liveness`（#287）：

```json
{"catalog":"present","verdict":"live","reason":"the subagent catalog reports this agent running","lastObservedAgoMs":1200,"lastHeardAgoMs":1200,"attemptId":null}
```

| 判定 | 证据 |
|---|---|
| `live` | 目录读取报告该 agent 为 `running`。它优先于 Tower 写入的任何行状态：一个陈旧行永远不能把已被证明存活的子代理说成死亡。 |
| `quiet` | 既未被证明停止也未被证明运行：目录读取缺失、不可读或非权威，或该行是终态但仍有打开的尝试，或它在 `spawn.staleMs` 内写过。无法观测的工作中子代理是 quiet，不是 dead。 |
| `gone` | 权威读取报告该行为 `inactive`/`missing`，或对其父会话权威且未列出该 agent；或该行为 `interrupted`；或它是终态且没有打开的尝试。 |
| `unknown` | 没有权威读取能定论，且该行在静默窗口内没有写入、也没有打开的尝试。Unknown 是诚实答案，绝不是伪装的 `gone`。 |

`catalog` 记录读取本身确立了什么：`present`（父会话已应答）、`absent`（父会话已应答但未列出该 agent）、`unreadable`（目录抛错、返回空列表，或父会话不权威）或 `unknown`（未提供观测）。`lastObservedAgoMs` 只衡量目录观测；`lastHeardAgoMs` 衡量最新的 roster 时间戳；`attemptId` 点名让终态行保持 `quiet` 的打开尝试。

三条调度规则使用同一个对象，因此不会互相矛盾：

- **`tower_interrupt`** 中断 `live`；`quiet` 会投递停止请求，但只记录回合停止（`turnInterruptedAt`/`turnInterruptReason` 与一条 `turn interrupted (unconfirmed): …` 活动日志），绝不写入终止性的 `interrupted` 状态、也绝不关闭 attempt，并返回 `{ok:true, interrupted:false, requested:true, …}` 说明停止无法确认；`gone` 会通过 adopt 路径自己的写入器（`tower.markRetired`，一次状态写入）退休该行，返回 `{ok:true, interrupted:false, retired:true, entry, details:{liveness, retired}}` 与 `nextAction`，已经处于终止状态的行保持不变（`retired:false`）。每次调用都会在首次等待之前追加一条不占状态锁的 `interrupt.requested` 活动记录；目录读取超时则按 `quiet` 处理而非拒绝。只有 `unknown` 以 `invalid-argument`、存活证据与补救建议拒绝，且不写入任何状态。
- **`tower_spawn`** 只拒绝 `live`。`quiet` 在没有 `op:"takeover"` 时拒绝，而 takeover 会记录为一条活动日志；`gone`/`unknown` 继续，并追加一条点名前任判定的活动记录。
- **`tower_teardown`** 保留 `live`、`quiet` 与 `unknown`，只移除 `gone`（#242 fail-closed）；每条保留原因都点名判定。

当一次权威扫描以终态死亡（普通的 `report` 结束除外——已报告的 worker 仍可调用 `tower_complete`）结束某个仍为 `active` 的 mission 的最后一条打开尝试时，同一次状态写入会把该 mission 标为 `blocked`，并带上已注册的 `worker-died` blocker：其详情点名死因、attempt id 与补救，同时写入一条活动记录；记录替代 worker 时，会在那次 spawn 的状态写入中清除该 blocker（手动路径仍是 `tower_mission({clear_blockers:true})`）。若该 mission 还有另一个存活 worker，则保持不动。doctor 的 `dead-attempts` 行会对最近 24 小时内仍无替代行、mission 也没有移动的意外死亡（crash、timeout、quota、provider）重复这条警告；`stopped-attempts` 行则报告没有完成 mission、也没有替代者的普通结束（report、cancelled、interrupted）。

## 等待单个目标

`tower_wait` 是有界读取的另一半（#201）。调用方不必循环轮询 `tower_inspect`，只需指定一个 mission 或一个
roster agent，就能拿到唯一一种结论：

```json
{"tool":"tower_wait","arguments":{"missionId":"M7","until":"settled","timeoutMs":120000}}
{"tool":"tower_wait","arguments":{"agent":"worker-m7","until":"any-change"}}
```

| 结论 | 条件 | 载荷 |
|---|---|---|
| `reached` | 某轮观测时条件已满足：mission 达到 `completed`/`merged`（`completed`）、状态为 `completed`/`merged`/`blocked`/`paused`/`abandoned`（`settled`）或它的每一行都已结算且零行也算 inactive（`inactive`）；agent 行状态已结算（或该行已消失）；或观测投影发生变化（`any-change`——mission 摘要、agent 摘要，或该任务目标 mission 的 roster 行；不含任务列表、note、blocker 或 test-run 回执）。 | `status`、`waitedMs`、`target`、`detail`（`until` 值及 mission/agent 摘要）。 |
| `timeout` | 超时前条件始终未满足。 | `status`、`waitedMs`、`target`、`last`——最后一次有界观测（revision、目标行，以及最多 5 行 roster；绝不返回完整 mission/roster 表）。 |
| `unknown` | 目标不存在，或状态在超时前始终不可读。 | 目标不存在会立即回答，载荷为 `status`、`waitedMs`、`target` 与 `reason`；不可读状态还带 `attempts`（失败的读取次数）与 `lastReason`（最后一次失败）——立即终结的 `not-initialized`/`ENOENT` 回答同样带它们，其 `attempts` 为 1、`lastReason` 与 `reason` 相同。不要盲目重试同一目标；先重新读取 roster 或 mission 列表。 |

一次失败的 `state.json` 读取本身不是结论（#315）。在负载较高的机器上，某一轮轮询可能输给正在重命名该文件的写者，因此等待会在自身预算内重试失败的读取——首次间隔 250 毫秒，随后每次翻倍、上限 2 秒，且绝不越过截止时间。只有当截止时间耗尽而状态仍不可读时才回答 `unknown`（由 `attempts` 与 `lastReason` 说明失败）；在一次或多次失败后成功的读取会照常继续等待，`reached`/`timeout` 回执保持不变。唯一例外是等待的首次读取发现控制塔从未初始化：该回答立即且终结，因为没有可观测的目录，等待也无法创建它。

`until:"settled"` 是默认值。对 agent 目标，它表示该 roster 行处于 `inactive`、`retired`、`failed`、`interrupted`
或 `missing` 之一——与绑定的 mission 状态无关，且等待期间行消失按 `missing` 计（`settled`、`inactive` 与 `any-change` 都是如此）；`stale`、`reserved` 与 `active`
不是已结算，因为 stale 是观测健康事实而非生命周期事实（#210/#211）。对 mission 目标，已结算表示 mission 状态为
`completed`、`merged`、`blocked`、`paused` 或 `abandoned`；`until:"inactive"` 表示该 mission 的每一行都已结算，
因此没有任何行的 mission 会立即被视为 inactive。`until:"completed"` 表示绑定的 mission 已 `completed` 或
`merged`，目标为 agent 时同样如此。

`until:"any-change"` 每轮比较目标的一个有界投影：mission 摘要（`id`、`status`、`kind`、`owner`、`title`）、
agent 摘要（`name`、`agentId`、`role`、`missionId`、`state`），以及 mission 目标下该 mission 的每一行 roster。
任务列表、note、blocker 与 test-run 回执不在其中，因此只改动这些不会唤醒等待；需要它们时用带 `missionId`
的 `status` 读取。

### 等待审查结论

`until:"verdict"`（#300）是仅限 mission 目标的模式；对 `agent` 目标使用它会以 `invalid-argument` 拒绝。审查者是在 mission 已经 `completed` 之后才被派生的，因此默认的 `settled` 等待会在结论出现之前就返回。verdict 等待改为等待该 mission 的一个审查轮次，或者等待它的审查者在没有提交轮次的情况下结束：

```json
{"tool":"tower_wait","arguments":{"missionId":"M7","until":"verdict","timeoutMs":120000}}
```

每轮轮询都通过同一次只读的 `state.json` 加载来读取该 mission 的 review 行、reviewer roster 行和 attempt 账本。**被等待的审查者**是该 mission 最新的 reviewer 激活：即该 mission 最新的一条 reviewer roster 行，按其激活起点（`spawnedAt`、`wokeAt`、`reservedAt` 中最新的时间；一次 wake 会开始新的激活）排序。

一条 review 轮次只有在可归属于该激活时，才属于该激活并可能满足 `until:"verdict"`（#300/R340）：

- 它属于这个 mission，且其 `reviewer` 就是被等待 roster 行自己的 `name`；其他审查者迟到的轮次不是本次激活的结论；
- 它不是控制塔破例轮次（`reviewerRole:"tower"`，reviewer 为 `"tower"`）。tower break-glass review 是控制塔对 mission 的运维结论，绝不是被等待的 reviewer 激活的结论，因此**不会**满足 `until:"verdict"`：等待会继续，审查者仍存活时最终返回 `timeout`；若审查者没有提交自己的轮次就结束，则返回 `died`；
- 它的 `at` 不早于激活起点——在激活之前记录的轮次都是历史；且
- 当被等待的 roster 行记录了非空 `reviewCommit`（派生的 reviewer 被绑定到的 tip）时，它的 `reviewedCommit` 必须等于该已记录的 commit。同一审查者针对过期或不同 tip 的结论属于历史，不是被等待的结论。没有 `reviewCommit` 的旧 roster 行回退为审查者身份加激活时间。

当同一激活有多条可归属轮次时，取最新记录的那条。不匹配的轮次绝不会把之后审查者的死亡变成 `reached`：若被等待的审查者在没有自己可归属轮次的情况下结束，等待返回 `died`。

| 结论 | 条件 | 载荷 |
|---|---|---|
| `reached` | 存在可归属于被等待激活的审查轮次（审查者同名、记录时间不早于激活起点、设置了 `reviewCommit` 时 `reviewedCommit` 与之相等，且绝不是 tower break-glass 轮次）：它可能在等待开始时就已经记录（第一轮轮询会立即返回它，即使 mission 已是 `completed`），也可能在等待期间出现。若同一激活期间有多条轮次，取最新记录的那条。 | `status`、`waitedMs`、`target`、`detail`：`until:"verdict"`、mission 摘要（`id`、`status`、`kind`、`owner`、`title`）以及 `verdict`——`id`、`seq`、`round`、`status`、`mergeVerdict`、`reviewer`、`reviewerRole`、`reviewedCommit`、`at`。该结论是有界的：findings、notes、checks 与 decision 正文只留在已存储的 review 行上。 |
| `died` | 被等待的审查者结束了，却没有为其激活提交任何轮次。证据是 attempt 账本的结束记录（该审查者的一条 `ended` attempt，且其结束时间不早于激活起点）和/或终态的 roster 行（`inactive`、`retired`、`failed`、`interrupted` 或 `missing`，包括等待期间消失的 reviewer 行）。`stale` 是未经确认的缺席而非结束，因此会继续等待。在当前激活之前记录的 attempt 结束（被唤醒审查者的旧回合）会被忽略。 | `status`、`waitedMs`、`target`、`detail`：`until:"verdict"`、mission 摘要、`reviewer`（`name`、`agentId`、`role`、`missionId`、`state`，以及该行存在的时间戳、有界 `outcome` 与已持久化的 `stalled` 标志）、`cause`（账本记录了结束时为 attempt 的终态原因，否则为 roster 状态）、`reason`（一句有界说明，点名审查者以及它为何结束）和 `lastActivity`——`{at, event, source}`：`event` 是 attempt 最后记录的事件、roster outcome 或 roster 状态。当账本记录了结束时，`attempt` 携带该 attempt 的有界账本记录（`attemptId`、`state`、`cause`、`code`、`signal`、`startedAt`、`endedAt`、`lastEvent`、`message`、`resumable`）。`died` 既不是成功也不是超时。 |
| `timeout` | 审查者仍在运行，或尚未派生任何审查者时预算已耗尽；没有属于当前激活的轮次。 | 通常的有界 `last` 观测（revision、mission 摘要、最多五行 roster）加上 `last.reviewer`——被等待的 reviewer 行的身份、状态、时间与有界 outcome——以及已知处于 started 或 ended 的 `last.attempt`。 |

`died` 与 `reached` 携带 `detail` 而不带 `last`；`timeout` 携带 `last` 而不带 `detail`。等待在运行期间仍然从不写入 state 或 activity，轮询之间不持有锁，并在下一个轮询边界响应取消；被取消的等待只会留下包装器写入的一条 `cancelled` 活动行（见下文“取消与已声明的预算”）。它不把轮询 `state.reviews` 作为独立服务：结论就是同一次有界等待结果的一部分，未提交就结束的审查者会被报告为 `died`，而不是静默的成功或一个只有超时的空泛回答。

保证：

- **有界。** `timeoutMs` 是 1000–600000 的整数（默认 30000）。等待绝不会无限阻塞；越界值以及同时给出
  `missionId` 与 `agent` 的目标会以 `invalid-argument` 拒绝，并指出边界；对 `agent` 目标使用 `until:"verdict"` 也会被同样拒绝。
- **只读。** 等待每轮只读一次 `state.json`，不持有 state 锁，不写 state 或 activity，并在轮次之间让出
  事件循环（轮询间隔 500 毫秒；读取失败会以 250 毫秒起、逐次翻倍至 2 秒上限退避，且绝不越过截止时间），
  因此不会饿死并发写者。
- **仅限控制塔。** 该工具只暴露在 tower profile 与 `host:active`；worker、reviewer 与 survey preset 都不
  挂载它。worker 通过 `tower_complete` 汇报进度，角色 preset 必须保持非阻塞。

## scope 条目

`scope` 条目是相对仓库根目录的**文件 glob**，由 `fileInScope` 作为纯 glob 匹配：
`*` 只匹配同一路径段内的字符，`**` 匹配任意深度（包括零层），`?` 匹配一个非分隔符
字符，其余字符都按字面处理。因此 scope 条目命名的是文件，而不是目录：字面条目
`docs/guide` 只匹配名字恰好是 `docs/guide` 的文件，不会匹配该目录下的任何文件。

`tower_plan` 不改变这个匹配器，只在保存新计划时把目录形态的条目规范化；通过
`tower_mission` 编辑 planned mission 的 scope 或扩大 scope 时也做同样处理：

| 写入的条目 | 存储的 scope | 原因 |
|---|---|---|
| `docs/guide/` | `docs/guide/**` | 尾部分隔符明确表示“目录”，即使它尚不存在。 |
| `docs/guide` | `docs/guide/**` | 规划时所在的 checkout 在该路径上确有目录（规划时探测一次）。 |
| `docs/guide`（不存在该目录） | `docs/guide` | 它可能是已有文件，也可能是 mission 将要创建的文件；保持字面。 |
| `docs/guide/**` | `docs/guide/**` | 已经是显式的子树 glob；保持不变。 |
| `docs/*.md` | `docs/*.md` | glob 条目是文件模式；保持不变。 |
| `.` | `**` | 仓库根就是整棵树。 |

存储的 scope 始终是显式 glob，而不是目录写法，因此门禁、briefing 和
`tower_inspect` 看到的围栏完全一致。只有**新输入**会被规范化：mission 上已经存储的
scope 永远不会被改写，因此在新规则之前规划、仍保存字面条目的 mission 会继续拒绝该
目录下的文件，直到控制塔显式扩大 scope。目录探测失败时条目保持字面，不会让规划失败。

目录子树推荐写成 `docs/guide/**` 或 `docs/guide/`。避免只写裸 `docs/guide`：它只有在
规划时该目录已经存在才会展开，因此同一段文本可能随仓库状态代表一个文件或整棵子树。

### scope 条目必须指向真实内容

上文的展开只决定条目如何存储；“是否存在”决定它能否被规划。规划会先把原始条目与
`git ls-files` 对照，再规范化，因此拼写错误会在 mission 建立前被发现，而不是在 spawn
之后——那时只能放弃并重新规划（#200）。

以下条目直接通过：`**`、`.`、目录形态条目（尾部分隔符，或规划 checkout 中确实存在的
裸路径），以及至少匹配一个已跟踪文件的条目。若条目的静态前缀（第一个 `*`、`?`、`[`
之前、到最后一个分隔符为止的文本）不在任何已跟踪树内，也通过：规划无法知道 mission
是否会创建该树，因此 README-only 仓库中的 `src/**` 是未来树，不是拼写错误。根级字面
条目（没有目录前缀）同样无法验证，保持合法，这样未知依赖仍保留自己的错误，门禁也
照旧围栏该路径。

其余情况属于“存在但无匹配”的已知区域：前缀已被跟踪（或 checkout 中存在），但条目
匹配不到任何已跟踪文件时，以 `invalid-argument` 拒绝。只匹配被忽略文件的 glob 也在
此列。错误会指出第一个失败条目、最近的已存在前缀，以及该目录下最多 5 个已跟踪候选；
`details.problems` 逐条给出 `{entry, reason, closestPrefix, candidates}`，
`details.operation` 则标明被拒绝的是规划（`plan`，包括 planned mission 的 scope 编辑）还是扩大（`widen`）：

```text
[tower:invalid-argument] no tracked file matches "tests/teardown*.test.mjs"; nearest
existing prefix "tests"; tracked files there: tests/cleanup.test.mjs — next: use a
tracked path such as "tests/cleanup.test.mjs", or pass allowMissingScope: true to
accept a path a mission will create
```

存在性比对会折叠大小写：仅大小写不一致属于门禁的比较判定（#90），不是路径缺失，且
不会改写任何内容。若条目确实是 mission 将创建的路径，在 `tower_plan` 的对应 mission
上传 `allowMissingScope:true`，或在 `tower_mission` 的 `scope` 中同时传入该标志。调用会
接受这些条目而不做证明，并记录一条 `scope.unverified` 活动条目列出它们。该标志是输入
决策，不会写入 mission，存储的 scope 也不变。`tower_mission` 使用同一规则校验新条目：
planned mission 是编辑围栏并保持 planned 排序，active 或 completed 是扩大围栏并启动它；
`allowMissingScope:true` 在两种情况下都可用。两者只在被拒绝条目的 `details.operation`
（`"plan"` 或 `"widen"`）上不同：两种拒绝都会说明上文的“存在性”规则，且 next action
明确命名 `allowMissingScope:true`，因此确知 mission 会创建该路径的调用者仍可显式选择接受。

scope 为 `**` 的 mission 拥有未来所有路径，因此其他在途 mission 之后的规划编辑或扩大都会与
它重叠。于是 `tower_plan` 在已有 planned/active 的拥有路径 mission 时规划新的整仓库
mission，会返回非阻塞的 `broad-scope` 警告：警告列出会被该围栏挡住的 mission，并建议把
release 准备 mission 放到最后规划、标记 deferred，或在其他 mission 扩大前暂停它。规划本身
仍然成功。

### planned 编辑、defer 与暂停

planned mission 尚未开始，因此 `tower_mission` 把它的 `scope` 当作规划编辑：替换围栏、
`scopeGeneration` 递增，mission 保持 `planned`。存在性与目录规则与规划相同，
`allowMissingScope:true` 同样适用于 mission 将要创建的路径。

planned 或 active 的拥有路径（build 或 artifact）mission 可以设置 `deferred:true` 退出
widen 排序：deferred 期间它的 scope 不再阻止其他 mission 的规划编辑或扩大，因此可以把
release 准备放在最后规划，而不必重写围栏。`deferred:false` 重新加入排序；mission 进入终态后该标志不再影响
任何决策。

从 `planned` 暂停必须显式提供 `pause_cause`。`status:"planned"` 会把暂停的 mission
退回规划、清除原因且无需授权；只有 `status:"active"` 遵循
`mode.requireResumeAuthorization`。暂停的 mission 会被 widen 重叠检查跳过，因此暂停也是
解除排序阻塞的一种方式。

### widen 模式：一次调用取代手工编排（#219）

过去扩大围栏会被任何一个重叠的 planned 或 active 邻居挡住：调用方若确实需要该围栏，只能先手工
defer 邻居、扩大、恢复自身状态、再逐个 un-defer——N 个邻居就要 2N+2 次 `tower_mission`，
而且在 spawn reviewer 之前还得手工补一次状态。单 mission 形式新增一个可选的 `widen` 对象，
让同一次调用决定这些行为：

| `widen` 字段 | 含义 |
|---|---|
| `mode:"refuse"`（默认） | 不改变任何状态。新围栏与邻居重叠时调用失败，并**逐个**列出每个冲突邻居及其状态与 kind——`widened scope overlaps mission M2, M3; retire them, pause them, mark them deferred, or add an explicit ordering (M2: planned build, M3: active build)`。不写入任何内容。 |
| `mode:"defer-conflicts"` | 在同一次调用里先 defer 可 defer 的邻居再扩大：每个冲突的 **planned** 邻居获得 `deferred:true`，接收方把它们记入 `deferralsCreated`，`scopeGeneration` 只递增一次，整个调用只产生一次 revision 递增。 |
| `restoreDeferrals:true` | 只清除本接收方记录在 `deferralsCreated` 里的标志，并删除该记录。人工手动 defer 的邻居不受影响。可带 `scope`，也可单独使用。 |
| `keepStatus:true` | 已启动的接收方保持原状态，而不是被打回 `active`。对 completed mission 即保持 `completed` 且 `scopeGeneration+1`，于是 `tower_spawn role:"reviewer"` 可立即使用，无需中间状态补丁。planned 编辑忽略该字段（本来两种情况都保持 `planned`）。 |

只有 planned 邻居会被自动 defer。**active 或 blocked** 的邻居有正在进行的工作，
`defer-conflicts` 会拒绝而不会 defer 它：`a deferral would strand in-flight work: M3: active build; only a planned neighbour can be deferred`。
completed 邻居则以 `only a planned neighbour can be deferred` 拒绝。所有拒绝都发生在第一次
变更之前，因此失败的 widen 会让状态保持原样——邻居保留其标志，接收方保留其 scope 与状态。

返回值在 `{revision, mission}` 之外携带 widen 描述 `{mode, deferred, restored, statusKept}`，
调用方能看出它移动了哪些邻居。planned mission 的 scope 编辑返回同样的 `{revision, mission}`
形状，其中 `scope` 与 `scopeGeneration` 已更新而状态不变（`widen` 为 `null`），调用方据此区分
两条路径：编辑保持 `planned`，扩大则启动 mission（或凭 `keepStatus` 保持原状态）。

本次调用移动的每个邻居都会在 `<git-common-dir>/dsh-tower/activity.jsonl` 留下自己的
activity 记录（`{at, type:"mission", missionId, text}`）：接收方记录 `scope widened`
（以及 defer/restore 句子），被 defer 的邻居记录 `deferred by widen of M<n>`，被恢复的邻居记录
`deferral restored by M<n>`。它们共享同一个 `revision`，因为整个调用是一次原子写入——
[events.md](events.md) 里的进程内事件不携带按邻居拆分的记录，邻居变更的审计要查 activity 日志。

`widen` 仅限单 mission 形式：批量 `missions[]` 会以
`tower_mission widen is only available on the single-mission form` 拒绝，因为一次调用修改邻居
无法按批次逐项应用；`ids` 简写也只接受生命周期字段。

当 `git ls-files` 失败或返回空列表时，无法证明存在性，规划会跳过该检查；门禁仍按
原样围栏存储的 scope。


### 增量 scope 形状（#251）

控制塔直接编辑 `scope` 时既接受历史上的完整数组，也接受增量对象 `{ add?: string[], remove?: string[] }`。完整数组仍是替换语义；增量形式从已存 scope 出发，精确删除 `remove` 中当前存在的条目，再追加 `add` 条目，因此新增一个路径无需重述、也不会丢弃其他路径。未知键、空对象、`{add:[],remove:[]}`、同一路径同时出现在两个列表、删除当前不存在的路径、以及删除后使 scope 为空的请求都会以 `invalid-argument` 拒绝且不写入。`add` 条目执行与完整列表相同的目录展开和已跟踪文件存在性检查；`allowMissingScope:true` 对它们生效并记录一条 `scope.unverified` 活动行。planned mission 保持规划编辑秩序并仍为 `planned`；active 或 completed 则扩大围栏。

在 widen 请求中，完整数组表示批准时要**新增**的路径（保留当前 scope），`{add, remove}` 则显式给出增删两侧；已存请求保留规范化后的请求形状。批准时解析为最终 scope，并在结果中报告 `added`、`removed`、`scopeBefore` 与 `scopeAfter`。

### widen 请求与原子 resolveWiden（#251）

`tower_mission({ id, request: { scope, reason, allowMissingScope? } })` 是仅 worker 可用的扩围申请入口。它在写入前校验 scope 形状、reason 与非空跟踪路径（含目录展开），随后向 `mission.widenRequests` 追加一条记录 `{id:"wreq-<mission>-<n>", scope, reason, requestedBy, requestedRole:"worker", requestedAt, status:"pending", allowMissingScope?}`（每个 mission 最多 50 条；只按最旧优先淘汰已处理记录，绝不丢弃 pending 记录，全部 pending 时再申请会被拒绝）。请求 id 来自永不复用的 `mission.widenRequestSeq`。请求本身不改变 `scope`、`scopeGeneration`、`status`、`deferred` 或 `owner`，也不启动任何状态迁移；同一 revision 记录它、追加一条 `mission` 活动行并向 `tower` inbox 发送一条点名请求 id 的消息。worker 在请求 pending 期间尝试 `scope`、`widen`、`deferred` 或 `resolveWiden` 会被拒绝，错误文本包含该待决请求 id。

`tower_inspect({ view: "status" })` 报告 `pendingWidenRequests: { count, oldestAgeMs }`（队列为空时两者均为 0）；带 `missionId` 的 status 还会在 `detail.mission.widenRequests` 中返回有界请求历史。

`tower_mission({ id, resolveWiden: { requestId, approve, mode?, status?, dryRun? } })` 是仅控制塔可用的单 mission 决策；`request`、`resolveWiden` 与 `id`/`actor` 不能与其他更新或批量形式组合。未知 id 的拒绝会点名该 id；批准阶段的每条校验失败也都带请求 id。对已处理请求重复同一决策是幂等的（返回 `{ ok:true, requestId, status, alreadyResolved:true, changed:[], outcome }`，不写入、不提升 revision、不发消息、不追加活动）；之后相反的决策会带请求 id 与当前状态被拒绝。

- `approve:false` 在同一 revision 中把请求标为 `declined`，写入 `resolvedAt`、`resolvedBy` 与 `outcome:{decision:"declined", scopeChanged:false}`；scope、scopeGeneration、status 及所有邻居均不变，并向请求者发送一条结果消息。
- `approve:true` 原子地应用请求路径。默认 `mode:"defer-conflicts"` 会临时让出每个冲突的拥有路径的非终态邻居（`planned`、`active`、`blocked`；paused、deferred 与终态仍排除）并在同一 revision 内恢复——不留下任何 `deferred` 标志、`deferralsCreated` 记录或第二次 restore 调用。outcome 报告 `{decision:"approved", mode, scopeBefore, scopeAfter, added, removed, conflicts:[{id,status,kind}], deferred, restored, statusBefore, statusAfter, statusKept, scopeGenerationBefore, scopeGenerationAfter}`，回复还带 `widen:{mode, deferred, restored, statusKept}`。`mode:"refuse"` 在任何冲突时拒绝并点名每个邻居。批准保持 mission 状态：planned 仍为 `planned`，active 仍为 `active`，completed 仍为 `completed`（可接受的 `status:"keepStatus"` 也是默认值），因此 reviewer 可无需状态补丁直接启动。
- `dryRun:true` 执行同样校验并返回计算出的 `outcome`（以及顶层 `scope`、`conflicts`、`deferred`、`restored`、`statusKept` 与 `widen`），但不写状态、不提升 revision、不入队消息、不追加活动；非法请求仍会失败。
- 除非请求带有 `allowMissingScope:true`，批准会重新执行已跟踪文件校验；失败时沿用现有存在性检查辅助函数，点名请求 id、最近前缀与候选已跟踪文件，并让请求保持 pending、状态不变。未验证的批准会记录一条 `scope.unverified` 活动行。

批准与拒绝都会在同一事务中向 `requestedBy` 入队一条结果消息（`from:"tower"`，主题含请求 id 与结果）。`tower_review` 接受同样的可选 `request` 形状（`{scope, reason, allowMissingScope?}`），并以 `requestedRole:"reviewer"` 记录在被审查 mission 上：形状与路径校验在写入前完成，结论行仍在同一 revision 内落盘，`tower_inspect` 将其计入同一个 `pendingWidenRequests` 队列，控制塔一次 `resolveWiden` 即可批准。

### 有界 inbox 等待（#251）

`tower_inbox` 接受可选的 `minWaitMs`（0–60000 的整数，默认 0）。当其大于 0 且调用者没有未读邮件时，调用会在不持有 state 锁的情况下等待（约每 25ms 只读轮询 state），直到该读者收到新邮件或超时；随后返回普通 inbox 载荷并加上 `waitedMs` 与 `timedOut`（收到邮件或未请求等待时为 false）。仍只确认返回的消息；超时不写任何状态并如实报告有界等待时间。resolveWiden 的结果消息会唤醒同一回合中等待的 worker。超出 0–60000 或非整数会以 `invalid-argument` 拒绝。
## 阻塞性 finding、review note 与 filed finding

reviewer 有三个地方可以放观察，选错通道正是让一次 review 要么昂贵、要么不诚实的根源（#221）：

| 通道 | 何时使用 | 代价 |
|---|---|---|
| **阻塞性 finding** —— `status:"p1-Nitems"` / `"p2-Nitems"` 配 `findings` 与 `merge:"hold"` 或 `"fix-then-merge"` | 分支是错的：改变行为的缺陷，或让某条有文档的声明变成假话 | mission 退回 `active`，worker 需要一轮返工；`review.mode:required` 下在记录 clean 结论前合并被阻塞 |
| **review note** —— 任何结论（包括 `clean` + `merge`）上的 `notes:["…"]` | 分支可以正常落地，但仍有值得一看的东西：过期计数、措辞小问题、重复注释、润色 | 没有代价：结论、mission 状态和合并门禁都不变；note 留在 review 行上，直到控制塔 fold 它 |
| **filed finding** —— `tower_finding({op:"report"})` | 观察对象不是这个分支（别的 mission 的文件、仓库级模式、工具缺陷） | 一条独立于本分支存在的 finding 行，可单独分诊 |

note 不是"更弱的 finding"，而是另一条通道：`notes` 不能携带结论、不能设置状态，
也绝不进入 `tower_inspect({ view: "preflight" })` 的 `blockers[]`、不改变它的 `ok`，同样不改变
`tower_merge` 给出的答案。preflight 报告的是数量：每个还有 open note 的 mission 得到一条与
`checks-unverified` 同形的建议性 `review-notes-open` warning，让发版准备不必自己记着这些 note。钉住这一点的两个测试是 `tests/review-modes.test.mjs`（带 note 的
clean 结论产生的 blocker 集合与不带 note 的完全相同，`gates.requireChecks` 开关两种情况都测）
和 `tests/review-lifecycle.test.mjs`（带 note 的 clean 结论仍让 `gate.ok:true`）。
不要用沉默代替 note：2.9.8 那一波里，被要求"只报阻塞缺陷"的 reviewer 让中文 README 里过期的
工具数一路带进发版，因为沉默没有归属人。

note 有上限（每份结论最多 10 条，每条最多 400 字符），并按 round 累积：`p1` 返工保留 `R1`
上的第 1 轮 note，第 2 轮结论把新的 note 追加到 `R2`，不会替换任何东西。`tower_inspect` 的
`view:"status", missionId:"M1"` 返回带 `notes` 的 review 行（`{id, reviewId, round, reviewer, at, text, state}`）；
分页的 mission 行只保留紧凑的 `{id, round, status, mergeVerdict, reviewer, reviewerRole, reviewedCommit, at}`
摘要，从不携带 note。

note 从不阻塞任何东西，因此也不能被悄悄遗忘：`tower_inspect({ view: "doctor" })` 报告一条
`review-notes` 检查，只要有
note 处于 open 就是 `warn`（点名 mission id 与 note id），全部处理完则 `pass`；`warn` 从不改变
`ok`，`view:"preflight"` 把同一事实作为建议性 `review-notes-open` warning 报告。清除两者的审计动作是 fold：

```text
tower_mission({ id: "M42", fold_notes: true })
```

该调用把本 mission 自己的 open note 标为 `folded`（写 `foldedAt`），为每个 note 追加一条 `done`
任务，使任务列表携带已 fold 的历史，并记录一条 activity 记录——总共只提升一个 revision。
它仅限控制塔（`only the tower can fold review notes`）且仅限单 mission 形式：批量调用或批量条目
携带 `fold_notes` 会以 `tower_mission fold_notes is only available on the single-mission form`
拒绝，而不是被报成未知字段；review 行属于别的 mission 的 note 会被拒绝而不是被认领。
fold 出来的任务文本上限 200 字符，被截断时以 `…` 标记，长 note 是可见地裁剪而不是悄悄丢弃。
发版准备 mission 因此可以引用 `folded N review notes into the task list` 作为完成证据。

## 合并时闭合 finding（#343）

finding 由证据关闭，而不是靠事后记得更新。修复 mission 用 `tower_complete({ resolves: ["F188", ...] })`
声明它解决哪些 finding；这些 id 在完成准入时对本仓库的 finding 账本校验，并存入
`mission.completionReport.resolves`。未知 id 会在任何 state/activity 写入之前以 `finding-not-found`
点名拒绝；账本属于单个仓库，所以另一个仓库的 id 在这里就是未知 id。已关闭的 id（`fixed` 或
`wontfix`）被容忍并报告在完成结果的 `resolves.alreadyClosed` 中；仍处于 open/triaged 的 id 是
`resolves.pending`。完成本身绝不关闭任何 finding：从未合并的 mission 让其声明的 finding 保持 open，
普通 state 写入也不会碰它。

`tower_merge` 负责闭合声明的 finding。闭合应用在与 merged mission 记录相同的 state 草稿上，并由同一次
state 写入（因此同一个 revision）在合并的 state 锁内持久化：每个仍 open/triaged 的 finding 变为
`fixed`，`fixCommit` 为完整合并提交、`resolvedBy` 为合并的 mission id、`fixedAt`/`closedAt`/`updatedAt`
为合并时间戳。git 步骤失败、hook 拒绝提交或门禁拒绝的合并不触碰 finding；不存在一个可能与合并记录不一致的
更早或更晚的闭合写入。持久化的 mission 携带 `resolvedFindings` 回执
（`{at, commit, closed, alreadyClosed, unknown?}`）；它使闭合幂等，并保证之后被手动重新打开的 finding
不会被无关的 state 写入悄悄再次关闭。reconcile 已落地合并以及控制塔 `record:{reason,commits}` 路径都经过
同一个持久化入口，因此同样会闭合声明的 finding。已关闭的 id 出现在合并结果的
`resolvedFindings.alreadyClosed` 中，保留原有证据，绝不会让合并失败。每个新闭合的 finding 在写入成功后
追加一条 `finding` 活动记录，例如 `F188 fixed (merged M252 <合并提交前缀>)`，与合并活动记录并列。

`tower_finding({ op: "update" })` 也可以手动记录同样的链接，这也是为陈旧条目回填的途径：`id` 加上
`status:"fixed"`，可选 `fixCommit`（7–40 位十六进制字符，按小写存储）与 `resolvedBy`（已知 mission id，回填时可指向已归档的已合并 mission；否则
`mission-not-found`）。`fixCommit`/`resolvedBy` 也可以在不需要状态边的情况下补写到一个已经
fixed 的 finding 上，但对未 fixed 的 finding 会被拒绝。重新打开（`status:"open"`）会清除
`closedAt`、`fixedAt`、`fixCommit` 与 `resolvedBy`。

每次 report 都携带来源：`by` 是报告者名称，`reportedByRole` 是其角色，`missionId` 在调用属于某个
mission 时默认取该 mission（显式给出的已知 `missionId` 优先）。历史字段 `reportedBy` 仍会写入。
所有这些字段都是 state schema v5 上的可选新增；#343 之前写入的 finding 与报告原样加载，列表行对缺失的
链接字段显示 `null`。`tower_finding({ op: "list" })` 按 `status`（包括 `open`）、`missionId`
（finding 涉及的 mission）与 `resolvedBy`（修复它的 mission）过滤，因此复盘可以问“还有什么 open”
“哪些涉及 M1”或“M252 关闭了什么”。列表有界（`limit` 默认 50、最大 200，最新在前）。`compact:true`（#368）把每个列表行收窄为 `{id,title,type,severity,status,missionId?,location?,fixCommit,resolvedBy,fixedAt?}`，同时保留 `counts`/`total`/`filtered`/`action` 并标出 `compact:true`；默认与 `full:true` 行保留今天的摘要行与审计字段，按 `id` 的单条读取返回完整记录（包含 `summary`、`details`、`suggested_fix` 与 `notes`）。`compact:true` 与 `full:true` 同时给出会被拒绝。

`tower_inspect({ view: "findings", missionId })` 是 #282 的 review-finding 投影（某个 mission 的结构化
review finding，带 `openedRound`/`closedRound`），不是这个账本。账本的读取面是 `tower_finding` 的
list/read、`tower_inspect` 的 `status` 面板与 mission 详情（计数与 `recentFindings`/`findings` 读取
同一份 state）以及下面的 doctor 行；它们立即反映合并闭合。

`tower_inspect({ view: "doctor" })` 新增一条仅警告的 `findings` 行：针对仍为 `open` 或 `triaged`，且
（a）被某个已合并 mission 的 `resolves` 列表或持久回执声明修复却仍未关闭（历史不一致数据），或（b）陈旧：
超过 14 天没有更新（从 `updatedAt` 起算，缺失时退回 `at`）的 high/critical finding。该行最多点名五条
finding，给出 severity、status 与原因（claimed by a merged mission，或 stale N days）；没有时为 pass，
且绝不报告 `fail`：健康状态与合并结果都不依赖它。其 action 指向上面的回填 update。

## workspace 锁

当 `mode.workspaceLock:true` 时（随包 patch 开启），Tower 模式会话的第一次仓库级 Tower 工具调用会
获取 `<git-common-dir>/dsh-tower/tower.lock`；另一个会话会得到 `[tower:workspace-busy]`，直到持有
者执行 `/tower off`，或记录的 PID 被证明已死亡、撕裂记录已超过宽限期后由 `tower_recover`
（`action:"clear-workspace-lock"`、`confirm:"CLEAR_WORKSPACE_LOCK"`）清除。`mode.workspaceStaleMs`
只是诊断用的过期窗口：活着的其他会话持有者绝不会因为心跳变旧而被接管。
`mode.workspaceLockScope:"mutations"` 会跳过只读工具的锁。代码默认关闭；随包 patch 开启，以提供与
Kimi 兼容的“单活跃控制塔”行为。

这把锁不会把完整拒绝清单转嫁给被阻塞的会话（#238）。仅因外部锁而被阻塞的会话保留会话本地工具
（`todo_write`、`create_goal`、`get_goal`、`update_goal`），只被拒绝编排类工具；拒绝信息会指出持有
会话、其 root 与持锁开始时间（记录中的 `since`；缺少该字段的旧记录用最后心跳显示为 `last active`），
并且只有在持有者是本进程内活跃的 Tower 模式条目时才指出其 branch——跨进程的持有者不打印 branch
（F147）。出路同样按字面可执行：在持有会话中执行 `/tower off`，或仅在持有者被证明已消失后，用
`tower_recover`（`action:"clear-workspace-lock"`、`confirm:"CLEAR_WORKSPACE_LOCK"`）清除记录并重试；
活着的其他会话持有者绝不会被原地接管。自身处于 Tower 模式的会话仍使用完整清单。
无法读取或损坏的锁保持失败关闭：编排继续被拒绝，持有者显示为 `another Tower session`。
`mode.denyTools` 仍配置完整清单；较窄的外部锁范围由 owner 清单派生，不是配置键。
见 [deny.md](deny.md#适用范围tower-模式与外部-workspace-锁238)。

### 每次调用的计时信封（#271）

`diagnostics.timing:true`（默认关闭）让每次 Tower 工具调用报告自身耗时，而不改变其他任何字段。成功结果
只增加一个可选键 `timing:{requestedAt, completedAt, durationMs}`（epoch 毫秒）：`completedAt` 绝不早于
`requestedAt`，`durationMs` 正是两者之差。信封由注册包装器在工具主体返回之后添加，因此 `ctx.emit` 与看板
刷新看到的仍是不带信封的返回值。

被拒绝的调用把 `timing` 挂在抛出的 `TowerToolError` 上（失败调用唯一可编程的通道）；其消息与
`[tower:<code>]` 前缀与关闭时逐字节相同。两个 Tower mode guard 只能返回原因字符串，因此开启时的拒绝会
原样保留拒绝原因，并在其后追加 ` [timing: {"requestedAt":…,"completedAt":…,"durationMs":…}]`——排队/guard
阶段的拒绝与处理器失败一样被计时。

它不会被持久化：没有 state 字段、没有 activity 行、没有 review 或 evidence 记录。关闭该键时，同一次调用
的返回结果与拒绝结果都与之前逐字节相同，且完全不存在 `timing` 键。若某个工具返回值本来就带有 `timing`
字段，那属于契约缺陷；包装器会抛出指明 #271 的 `TypeError`，而不是替换它。

### 取消与已声明的预算（#245、#246）

Host 可以通过中止传给工具的 `exec.signal` 来取消一次已开始的调用。Tower 会在所有可能超出单回合的阻塞
阶段响应该信号：spawn 队列等待、catalog 读取（`tower_interrupt` 与 spawn 预检）、每一次 state 锁与 git
互斥锁等待、测试发现与 `tower_verify` 子进程、`tower_wait` 轮询循环，以及正在运行的 git 子进程
（`tower_merge` 的 merge 命令及其 `pre-merge` hook，进程树会被杀掉）。工具包装器会把本次调用的信号安装为
处理期间的 ambient 上下文，因此即使处理函数没有手工传递信号，锁等待也可被取消——包括 `tower_init` 与
`tower_review`。若调用开始前信号已经中止，它会在 `phase:'entry'` 被拒绝，不会校验参数或获取任何锁。
被拒绝的 spawn 回滚自己写下的内容时，本次调用剩余部分的取消会被抑制，因此释放预约不会被同一个中止拒绝；
其余主阶段仍会响应该信号。被取消的调用停在该 phase，并以目录中的 `cancelled` code 失败：
`details:{cancelled:true, tool, phase, elapsedMs}` 指出停在哪里；`tower_spawn`
还会带上 `details.rollback`（激活之后则是 `details.agent:{name, agentId}` 与 `details.started:true`）。
被取消的 `tower_merge` 只在合并子进程被杀（`phase:'git'`）时才带上 `details.mergeLanded` 与末端事实；
在 git 互斥锁或 state 锁等待中被取消只报告相位。若合并提交已经存在，该拒绝不是合并失败——再次运行调用
会对账并记录它，而不是再合并一次；若什么都没有落地，intent 会保留，调用可以安全重试。
取消绝不会被报告为 `tool-internal` 或超时。每次被取消的调用都由包装器在 `activity.jsonl` 中恰好写入一条类型为
`cancelled` 的活动行：`{at, type:"cancelled", tool, phase, elapsedMs, missionId?}`。（被取消的 `tower_send` 还会保留其
原有的 `{type:"send", outcome:"cancelled"}` 行；该行的类型是 `send`，不是 `cancelled`。）它与 spawn 预检行走同一个
尽力而为的 `appendActivity` 路径，只有一次写入，不持有 state 锁，也绝不修改 mission 状态、回执、roster 或
blocker。`phase` 是实际消耗预算的阶段——授权之前的 `entry`、`queue`、spawn 预检的每个阶段（`open`、
`resolve`、`observe`、`roster`、`ownership`、`services`、`provision`、`discovery`、`reserve`、
`activate`、`record`）、merge 的 `state-lock`/`merge`/`git` 阶段，以及各工具自己的阻塞阶段（`wait`、
`verify`、`deliver`、`discovery`、`catalog`、`state-lock`、`git-mutex`）；只有不带相位事实的通用竞态才回退到
`handler`。`missionId` 只在参数确实点名 mission 时携带：显式的 `missionId` 或 `mission_id` 别名，以及仅在输入把
`id` 映射为 mission 的工具上的 `id`（`tower_mission`、`tower_complete`、`tower_inspect`、`tower_merge`、
`tower_rebase`、`tower_review`、`tower_spawn`、`tower_test`、`tower_verify`、`tower_wait`）。`tower_finding` 的
`id` 是 finding id，因此被取消的 finding 调用只有在同时提供 `missionId`/`mission_id` 时才归属 mission。该行仅是
活动记录，从不属于 26 个进程内事件；非取消错误和从未被取消的调用都不会写入 `cancelled` 行。`tower_inspect` 的
status 投影会给每个 mission 行（以及 `missionId` 回复的 `detail.mission`）加上 `cancellationsLastHour`：该
mission 的 `at` 落在最近一小时内的 `cancelled` 行数，没有时为 `0`。status 回复本身已带有有界的近期活动尾部；
该尾部没有 `cancelled` 行时，零计数不会额外读取任何内容；只有尾部出现取消时，才额外执行一次有界的
`readActivityTail`（最多读取最新的 500 条）来统计该时间窗。因此该计数是有界的而非穷尽的：最近一小时内、但早于
这最新 500 条活动行的取消不会被计入。没有 mission id 的行无法归属，因此不计入。在相位边界观察到的中止在该 phase 之后不写入 state（仅写入
包装器的那一条 `cancelled` 活动行）；若中止落在取锁之后、临界区回调开始之前，锁会被释放、回调不会执行，报告的仍是同样的 `cancelled` 事实（F154 条目 3）。
已经离开队列的 spawn 被取消后仍占用队列槽位，直到被放弃的预检到达下一个 gate 并停止，因此
`spawn.depth` 会把它计入，重试将排在它后面，而不是与它重叠。它可以从存活的回合重试；若 spawn 报告
worker 已经启动，先查看 roster，并且不要复用同一名字。为宿主测试替身保留了鸭子类型 `{aborted:true}` 的
容忍。

一次测试发现运行由 `tests.timeoutMs` 作为累计预算，而不是每条命令各给一次：第一条命令拿到配置值，之后的
每条命令拿到该值与剩余时间中的较小者；从未启动的命令会被记录为 `run budget was spent` 错误，而不是悄悄
消失。因此一次运行不会花掉 `MAX_COMMANDS ×` 配置预算。

每个随包工具还声明了高于其包装内部预算的外层 `ToolDefinition.timeoutMs`，使 Host 超时策略能够停止超出
回合的调用并报告 `TOOL_TIMEOUT`。已声明的上界不会引入第二个旋钮：声明在注册时固定，而仓库配置与每次调用
的参数不是，因此它是对所有可接受取值的上界，由文档化的最大预算加 60 秒余量推导；`tower_inspect` 例外：其 preflight 视图在 60000 毫秒预算处返回 `status:"partial"`，因此声明只加 30000 毫秒，停在 90000 毫秒，低于 Host 调用上限。预算会计算该路径可能进入
的每一次锁等待：每个锁一次 60000 毫秒 state 锁等待；若该路径可能排在 merge 持有者之后，还要加上持有者在
窗口内的等待（一个 merge 窗口加两次 state 锁等待）与 git 锁余量。若一条路径可能多次进入 git 互斥锁，则每一次
都单独计算：`tower_init` 的 act 与 restore 段、`tower_review` 的 checkout 与 record 段，以及
`tower_teardown` 的两个移除段。`tower_init` 的 adopt 路径还会为每个不同的父会话读取一次父目录，
每次读取都受读取器 20000 毫秒观察期限的约束；声明按文档化的 live roster 上限
（`spawn.maxLiveWorkers`，schema 最大 64）以 64 × 20000 毫秒串行计入这些读取，因此即使读取器
最多同时重叠四次读取，处于该上限的 roster 上的 adopt 仍在该上界之内。adopt 会读取每一行（含已退役行）
的父会话（不只是 live 行），所以比 live roster 上限更宽的 roster 可能超出声明上界；每次父会话
读取仍受 20000 毫秒限制。按仓库的配置仍可通过
`deadlineFor(name, config)` 得到相应答案；`tower_merge` 会把实际窗口收敛到 1800000 毫秒的
`mergeWindowMs` 上限，因此更大的 `merge.timeoutMs` 或 `timeoutMs` 参数会被约束，而不是悄悄超出宿主期限。

| 工具 | 包装的预算（取其上界） | 声明的 `timeoutMs` |
|---|---|---|
| `tower_merge` | 排在 merge 持有者之后的 git 互斥锁等待（一个 1800000 毫秒窗口 + 两次 60000 毫秒 state 锁等待 + 60000 毫秒余量）+ 自己的一个窗口与两次 state 锁等待 | 3960000 |
| `tower_spawn` | 一次 1800000 毫秒测试发现运行 + 600000 毫秒预检上限 | 2460000 |
| `tower_complete` | 1800000 毫秒测试发现运行 + 回执与完成两次 state 锁等待（2 × 60000 毫秒） | 1980000 |
| `tower_test` | 1800000 毫秒测试发现运行 + 其回执 state 锁等待 | 1920000 |
| `tower_wait` | 其 600000 毫秒上限 | 660000 |
| `tower_verify` | 最多 10 项检查 ×（600000 毫秒上限 + 60000 毫秒 state 锁回执） | 6660000 |
| `tower_init` | 排在 merge 持有者之后的两次 git 互斥锁等待（其 act 与 restore 段；每次一个 1800000 毫秒窗口 + 两次 60000 毫秒 state 锁等待 + 60000 毫秒余量）+ 其提交 state 锁等待 + adopt 目录读取（live roster 上限：64 个父会话 × 20000 毫秒；比该上限更宽的 roster 可能超出） | 5360000 |
| `tower_review` | 排在 merge 持有者之后的两次 git 互斥锁等待（checkout 与 record 段）+ 两次 state 锁等待 | 4140000 |
| `tower_rebase` | 排在 merge 持有者之后的 git 互斥锁等待 + 三次 state 锁等待 | 2220000 |
| `tower_teardown` | 排在 merge 持有者之后的两次 git 互斥锁等待（两个移除段）+ 三次 state 锁等待 | 4200000 |
| `tower_inspect` | 其 60000 毫秒 preflight 预算（视图在此返回 `status:"partial"`） | 90000 |
| 其他所有工具 | 60000 毫秒的 state 锁上限 | 120000 |

该表由 `host/tool-deadline.js` 生成；新增工具若没有声明，`tests/cancellation.test.mjs` 的全表面遍历会失败。
非默认配置会改变配置敏感的答案（R233 回归把 `merge.timeoutMs: 60000` 固定为 `480000`——两个 60000 毫秒
窗口加四次 60000 毫秒 state 锁等待、git 锁余量与 slack），而声明本身是默认遍历看到的上界。

## Tower 会话投影（Host 只读 Remote，#269，ADR 0022）

Host 入口在其 apply effect 内以 `towerUi` 键提供一个只读 Cordis 服务。它是投影，不是工具：不注册任何工具、提示、事件、配置键、错误码、state 字段或 activity 记录。已安装的 DSH 0.3.0-rc.4 Typert Gateway 通过通用 SRC 路径发现它：实例上挂冻结的 `typertRemote` 绑定 `{service, serviceKey:'towerUi', namespace:'towerUi'}`，类原型上挂冻结的字符串键描述符 `"@deepseek-ai/dsh-typert-protocol/remote-methods"`，值为 `{version:1, methods:[{method:'snapshot', invocation:{kind:'direct'}, resources:<冻结的 reader 映射>}, {method:'taskDetail', invocation:{kind:'direct'}, resources:<冻结的 reader 映射>}]}`。两个 marker 共享同一个冻结的 `resources` 映射 `{towerUi: <冻结的 reader 函数>}`，该 reader 故意返回空列表。Gateway 的 `callResources()` 把 reader 返回空列表视为无效 resources（`undefined`），因此每个非 owner Peer 都会在咨询 `ctx.remoteAccess.decide()` 之前以 `remote-access/denied`、原因 `resource-invalid` 被拒绝，与任何宽松的策略绑定无关；owner Peer 跳过资源解析并获准调用。若完全不声明 readers，`callResources()` 会回退到 GLOBAL 资源并交给 `remoteAccess` 策略决定，所以这些 readers 是 owner-only 访问的必要条件。不需要生成 strict artifact、codegen 包、Gateway 私有 import、Typert protocol 运行时 import 或新依赖。

| Wire 端点 | Host 方法 | Wire `args` |
|---|---|---|
| `towerUi/snapshot` | `async snapshot(request, signal)` | `{request:{sessionId, cursor?, limit?}}` |
| `towerUi/taskDetail` | `async taskDetail(request, signal)` | `{request:{sessionId, missionId, taskIndex?}}` |

`signal` 是 Host 方法的最后一个参数，由 Gateway 注入，不是 wire 字段。客户端在仅 owner 可用的 `/api` 通道按原始 RPC 形状调用，例如 `connection.rpc.call('/api', 'towerUi/snapshot', {args:{request:{sessionId, cursor, limit}}}, signal)`，得到 Gateway 信封 `{ok:true, value}` 或 `{ok:false, error}`。TypeScript 消费方可在[发布的类型声明](../../../types/index.d.ts)中取得精确形状：`TowerUiSnapshotRequest`、`TowerUiTaskDetailRequest`、`TowerUiSnapshotResult`、`TowerUiTaskDetailResult`、`TowerUiService` 以及其他 `TowerUi*` 声明。每个成功响应都是全新的普通 JSON-safe 对象，不含 `undefined` 成员：缺省可选值为 `null`。

### 会话门禁与不可用结果

服务通过 `ctx.get('agents')?.get(request.sessionId)` 懒取 live Agent（不加入插件 inject 依赖），并按 Agent 的键检查 Tower mode（`agentKey(agent)`，取不到时回退到请求的 `sessionId`）。任何返回都不泄露 cwd 或路径。`sessionId` 缺失、为 null 或空串、没有 agents 服务、Agent 不存在、Agent 不可读、cwd 缺失或非字符串、或 cwd 解析不到仓库时，返回 `active:false, available:false` 且不读 state。`sessionId` 类型错误（例如数字）是 `invalid-argument`。

- snapshot 不可用结果：`{active:false, available:false, reason:'mode-off'|'session-unavailable', revision:null, missions:[], nextCursor:null, totals:{missions:0,done:0,open:0,inProgress:0,executing:0}}`。
- taskDetail 不可用结果：`{active:false, available:false, reason:'mode-off'|'session-unavailable', revision:null, missionId, mission:null, tasks:null, task:null}`。回显已校验的 `missionId`；该形状不含 `taskIndex`。

live Agent 存在但 Tower mode 关闭时立即返回 `reason:'mode-off'`；两种不可用情形都不读取 state。

### `towerUi/snapshot`

请求：`sessionId` 为 live 会话 id；`cursor` 为此前返回的 `nextCursor` 不透明字符串（第一页省略）；`limit` 为整数页大小。默认 `limit` 为 **40**，最大 **100**，最小 **1**。0、负数、非整数、非数字、大于 100、非字符串 cursor 以及格式非法的 cursor 一律以 `invalid-argument` 拒绝（绝不静默截断）。未知的多余请求字段被忽略。

成功形状（字段按此顺序；`cursorReset` 仅在为 true 时出现）：

```
{
  active: true, available: true, revision: <state.revision 数字>,
  totals: { missions, done, open, inProgress, executing },
  missions: [{ id, title, kind, status, execution, owner,
               tasks: { total, done, open, dropped, inProgress }, updatedAt }],
  nextCursor: <不透明字符串 | null>,
  cursorReset?: true
}
```

- `revision` 为持久化的 `state.revision`（非负整数）；state 文件缺失或文档没有可用 revision 时投影为 `0`。
- `missions` 只含当前页的 live `state.missions` 行，顺序稳定且与 locale 无关：`updatedAt` 降序（缺失时间排最后），相同时间按 `id` 的 UTF-16 码元升序，再按持久化顺序。每行只含所列字段，绝不返回 scope、blockers、任务文本、notes、reviews、报告、artifacts 或其他原始 mission 对象。
- `owner` 为持久化的 roster 名称或 `null`；`updatedAt` 为 epoch 毫秒，缺失时为 `null`。`kind` 与 `status` 为持久化值。`execution` 是派生值（存在 `status:'in_progress'` 的任务时为 `'executing'`，否则 `'idle'`），从不持久化。
- `tasks` 使用既有 `taskCounts(tasks)` 并新增显式 `inProgress` 计数，且该计数已从 `open` 中扣除：`total = done + open + dropped + inProgress`，`inProgress` 绝不计入 `open`。旧任务没有 `in_progress` 时投影 `inProgress:0`，其余计数与以前一致。
- `totals` 是全部 live mission 的工作区级合计，不只是当前页：`missions` 为 live mission 总数；`done` 统计 `completed` 或 `merged` 的 mission；`open` 统计 `planned`、`active`、`blocked` 或 `paused` 的 mission（`abandoned` 两者都不计）；`inProgress` 统计全部 live mission 中 `in_progress` 任务数；`executing` 统计派生 `execution` 为 `'executing'` 的 mission 数。因此页眉无需读取其他页即可显示 `done/missions` 进度以及 `inProgress`/`executing` 指示。
- `nextCursor` 是不透明字符串：客户端不得自行构造或解析。内部携带签发会话与仓库 state 文件的不透明绑定 token、revision 与下一页偏移。cursor 仅对同一会话和仓库有效；从另一会话或另一仓库复用它（即使 revision 相同）一律 `invalid-argument`，因此绝不会在过期偏移处续页。翻页从上一页末尾继续，不漏不重，最后一页 `nextCursor:null`；同一 revision 下越过末尾的 cursor 得到空末页。同一会话/仓库的下一次请求若发现 `state.revision` 已变，不会静默沿用旧位置：返回新 revision 的第一页并带 `cursorReset:true` 及其 `nextCursor`。不是合法服务端游标的 cursor 一律 `invalid-argument`。

### `towerUi/taskDetail`

请求：`sessionId` 同上；`missionId` 为精确字符串（任意值，不限于 `M<n>`），最多 200 个 Unicode 码点；空串或仅空白的 `missionId` 以 `invalid-argument` 拒绝；`taskIndex` 可选，存在时必须是非负整数（从 0 开始）。`missionId` 或 `taskIndex` 的类型/范围错误为 `invalid-argument`；`null` 不视为省略。只搜索 live `state.missions`，从不读取 archive 或历史，因此已归档或不存在的 mission 返回 `mission:null`，不抛异常。对存在的 mission 传入越界的整数 `taskIndex` 时返回 `task:null`，同时附带小型 mission 摘要。

不带 `taskIndex`（mission 展开）的成功形状：

```
{
  active: true, available: true, revision: <数字>, missionId,
  mission: { id, title, kind, status, execution, owner, updatedAt,
             scope: { total, entries: string[], truncated },
             blockers: { total, entries: string[], truncated },
             tasks: { total, done, open, dropped, inProgress } },
  tasks: [{ index, text, status, note }],
  tasksTruncated: <boolean>
}
```

- 未找到时返回 `{active:true, available:true, revision, missionId, mission:null, tasks:null, task:null}`。
- `scope` 最多返回 **20** 条持久化条目；`total` 是完整持久化数量，超过时 `truncated:true`。`blockers` 使用同样的有界 `{total, entries, truncated}` 形状，最多 **20** 条。
- `tasks` 最多返回 **200** 行任务，保留原始 0-based `index`；mission 任务更多时 `tasksTruncated:true`。每行只含 `index`、`text`、持久化 `status`（`open`/`in_progress`/`done`/`dropped`）以及 `note`（持久化的任务备注字符串，缺失时为 `null`）。
- 每个投影字符串（标题、owner 名称、scope/blocker 条目、任务文本与备注）最多 **500 个 Unicode 码点**；被截断的字符串以 `…`（U+2026）结尾，且绝不拆开代理对。`total`/`truncated` 标志描述持久化列表，不描述字符串截断。
- 当前 state 模型除 `text`、`status`、`note` 外没有每任务的时间戳、证据、checks 或阻断原因字段；投影不返回 `evidence`、`testRuns`、`checks`、`notes`、`reviews` 或原始 mission 对象，也绝不伪造这些字段。

带 `taskIndex`（单任务查询）的成功形状：

```
{
  active: true, available: true, revision: <数字>, missionId, taskIndex,
  task: { index, text, status, note } | null,
  mission: { id, title, status, execution, owner, updatedAt } | null
}
```

任务使用与上面相同的有界字段。mission 存在但 index 越界时保留六字段 mission 摘要并返回 `task:null`；mission 不存在时 `mission:null` 与 `task:null`。此模式不返回 `tasks` 数组。

### 只读保证、缓存、取消与失败

- **不产生任何写入。** 服务只解析仓库（纯计算）、通过 `loadState(tower, {persist:false})` 读取 live state 并在内存中投影。从不调用 `tower_init`、reconcile、doctor mutations、`openTowerFor`、加锁、`writeState`、`appendActivity`、`writeBoard`、archive 写入或临时文件创建。不创建目录、state 文件、workspace 锁、activity 行、board 文件或临时文件，也不修改真实 Tower state 或 profile。
- **state 缺失视为空，不初始化。** `state.json` 不存在时，snapshot 返回 `{active:true, available:true, revision:0, missions:[], nextCursor:null, totals:{...全零}}`，taskDetail 返回 `revision:0, mission:null, tasks:null, task:null` 形状。不会为了表示该状态而创建任何内容。
- **损坏或半写读取明确失败。** 除 state 缺失以外的读取错误（例如半写 JSON、不支持的 schema 版本或校验失败）会使调用 reject；缓存条目被删除，旧的良好缓存绝不会作为成功或 stale 结果返回。UI 显示其错误状态。文件修复后下一次读取恢复正常。
- **有界且以 stat 为依据的缓存。** 每个服务实例维护一个按 state 文件路径为键的有界 LRU（最多 **16** 个 state 文件）。命中要求 stat 签名一致（有限正的 `mtimeMs` 与 `size`，以及文件系统报告时的 `ctimeMs`/`ino`）；任何变化都会重新加载并校验。未命中时会在读取之前和读取之后各取一次签名，只有两次签名仍然一致才写入缓存（与 `app/read.js` 一致），因此并发写入绝不会被缓存到过期的读取前签名之下。`stat` 不可用或没有真实身份时，每次调用直接走 loader 且不缓存。缓存的 state 文档被深冻结；每个响应都是全新普通副本，调用方修改不会影响缓存或其他响应。不持有或等待跨进程锁，也不引入全局无限缓存。
- **感知取消。** 最后的 `signal` 在任何工作之前及每次 await 之后检查。已取消或中途取消的调用以 `TowerToolError` 代码 `cancelled` reject（不创建超时 timer，也不写取消记录）。服务 dispose 会中止其生命周期、清空缓存，使后续及进行中的调用以 `cancelled` reject。
- **生命周期与优雅降级。** Host 入口在 `ctx.effect` 内安装服务；HMR/unload 撤销 Cordis provision（Gateway 不再发现任何 `towerUi` claim）并 dispose 服务，重新加载的入口可再次注册且不冲突。没有 `ctx.provide` 的旧 Host 静默跳过投影（不记录警告）；只有已存在冲突 `towerUi` provision 时才记录警告并跳过。两者都不会让插件 apply 失败；Tower 工具不受影响，也不依赖 Gateway 存在。
- **错误。** 非法请求抛出带 `nextAction` 的 `TowerToolError` 代码 `invalid-argument`；直接调用 `ctx.typertGateway.invoke()` 能看到该错误身份，经 `/api` 则得到 Gateway 的 RPC 信封 `{ok:false, error}`（非 `RemoteError` 的业务错误作为 `gateway/internal` 携带 `[tower:invalid-argument]` 消息，取消调用为 `gateway/cancelled`，非 owner 拒绝为 `remote-access/denied`、原因 `resource-invalid`，来自无效的 reader resources，发生在任何策略决定之前）。客户端把任何 `ok:false` 视为错误状态，绝不把它展示为 live 数据。

## 失败结果

门禁类工具返回 `{ok:false, blockers:[{code, detail}]}`；code 列表见 [blockers.md](blockers.md)。
抛出的工具错误带稳定的 `[tower:<code>]` 前缀（见 [errors.md](errors.md)）。成功的变更会发出进程内
事件（见 [events.md](events.md)），并在挂载 `tower-board` 组件行时刷新
`<git-common-dir>/dsh-tower/MISSIONS.md`。看板位置仍由 `docs.boardLocation` 决定；原先的
`docs.board` 开关现在是组件行（#133）。
