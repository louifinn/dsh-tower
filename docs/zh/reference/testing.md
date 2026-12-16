# 测试、发现与证据

[English](../../reference/testing.md) | **简体中文**

Tower 2.1 可以执行仓库声明的测试发现，并把结果变成持久的完成证据。发现是**按配置选择性启用**的：
worktree 没有 `package.json.tower.testDiscovery` 块时，行为与之前完全一致。

## 受支持的运行环境

Tower 只发布一条支持基线：Node.js 24.9+ 与 DeepSeek Harness `0.3.0-rc.2`（host 的
`engines.node` 声明为 `>=24.9.0`）。`scripts/support.json` 是唯一的清单；当 package engines、
lock 根 engines、mount-smoke host pin、live CI 矩阵或 [COMPATIBILITY.md](../../../COMPATIBILITY.md)
最新行与它不一致时，`npm run support:check` 会失败。离线套件就是 `node --test`；会启动固定 host
的 job 使用 Node 24。

## 配置

`package.json`（testDiscovery 第 1 版）：

```json
{
  "tower": {
    "testDiscovery": {
      "version": 1,
      "commands": [
        {
          "id": "unit",
          "command": "node --test dist/tests/*.test.js",
          "format": "node-tap",
          "minCount": 1,
          "required": ["smoke"]
        }
      ]
    }
  }
}
```

| 字段 | 含义 |
|---|---|
| `id` | 唯一，`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`；也用于诊断文件名。 |
| `command` | 以 worktree 为 cwd 执行的 shell 命令（Windows 用 `pwsh`，POSIX 用 `bash`）。 |
| `format` | `node-tap`（TAP 的 `ok N - name` / `not ok`）或 `json-array`（`{name, ok?}` 的 JSON 数组）。 |
| `minCount` | 该命令至少应发现的测试数（默认 1）。 |
| `required` | 必须出现且通过的测试名。 |

Tower 配置中的 `tests.*` 控制准入、超时、输出上限以及是否允许 package discovery。
`tests.admission` 取 `spawn`（worker 启动前运行；fail-closed，不启动子代理）、`complete`
（在 `tower_complete` 时运行；默认）或 `off`（只在显式 `tower_test` 时运行）。

## 回执与门禁

每次运行都会在 `<git-common-dir>/dsh-tower/test-runs/<mission>-<stamp>/` 下保存回执，包含
stdout/stderr 文件、SHA-256 哈希、退出码、计数、required 名称、worktree tip 以及总体 `ok`。
`state.missions[].testRuns` 保留最近的 50 条回执。失败时工具返回带诊断的 `ok:false`；自动发现失败时
`tower_complete` 会抛出 `[tower:tests-failed]`。

- `tower_test({missionId})` 按需运行发现并记录回执。
- `testRuns` 中的回执是唯一的证据形态；`tower_complete` 不再向完成报告复制 `tests` 检查，完成检查、批次关闭
  与 `gates.requireChecks` 读取同一份回执。
- `gates.requireChecks` 要求任意已记录检查或回执；`gates.requireTests` 要求针对当前 mission 分支 tip 的
  通过回执（`tests-missing`）。测试门禁与审查独立：即使策略为 `review.mode:optional`（默认）或
  `off`，测试门禁仍检查分支 tip。

## 完成证据与 run id（#206）

完成检查只是一条声明，不是回执。旧形态 `{name, command?, exitCode?, evidence?}` 仍然可用，
手写检查不受影响；`checks` 正是 `gates.requireChecks` 读取、review 与 preflight 展示的内容。

`tower_test` 把每次运行记录为回执，并分配持久 `id`（`run-1`、`run-2`…），在 mission 内唯一，
并与回执同寿命（只保留最近 50 条）。`tower_complete` 接受 `checks: [{name, runId}]`，其中
`runId` 必须指向该 mission `testRuns` 中的回执：未知 id 或属于其他 mission 的 id 会在任何状态
写入之前以 `invalid-argument` 拒绝。存储的检查就是 `{name, runId}`；同时携带 `command`、
`exitCode` 或 `evidence` 也允许并会一并存储。

preflight 会把声称的 `command` 或 `exitCode` 没有任何 mission 回执中的命令佐证的检查，作为
提示性警告 `checks-unverified` 报告。它绝不进入 `blockers[]`，也不改变 `ok`，并在消息中给出
补救方式：用 `tower_test` 记录运行、以 `checks: [{name, runId}]` 引用它，或删除该声明。
`gates.requireChecks` 不变，默认仍为关闭；带 `missionId` 的 `tower_inspect`（`view:"status"`）
会展示该 mission 的 `testRuns`，每条都带 `id`。

## 在负载下隔离红灯（#302）

离线套件是每个文件一个 `node --test` 进程，因此在繁忙主机上跑完整套件时，对时序敏感的测试会与
agent 会话、杀毒扫描器和搜索索引服务争抢资源。这样跑出的红灯是有歧义的：它要么是真实缺陷，要么是
只在负载下出现的时序失败。受限运行器（`npm run test:shards`，见
[tests/README.md](../../../tests/README.md)）已经把同一批文件按顺序分片执行；`--isolate` 负责回答
这个歧义：

```powershell
npm run test:shards -- --isolate
```

不带 `--isolate` 时运行器行为不变：同样的批次、同样的输出、任一批次失败则以退出码 1 结束。带上它
之后，失败批次的输出会被解析出失败的测试文件：默认 reporter 会为每个失败的测试打印一行
`test at <file>:<line>:<column>`，而 import 阶段崩溃或超时的文件打印的是文件级的 `✖ <file>` 行。
两种扫描对每个失败批次都会运行，然后每个失败文件都会**单独**重跑，每次只跑一个 `node --test <file>` 进程：

| 判定 | 含义 | 对退出码的影响 |
|---|---|---|
| `real` | 单独运行时仍然失败。 | 非零。与必需门禁看到的红灯相同。 |
| `load-only` | 单独运行时通过——首次单独运行即通过，或首次失败后在确认重跑中通过。 | 零。会大声打印并写入摘要，但不构成门禁失败。 |
| `unparsed` | 批次失败但输出没有给出任何文件名。 | 非零：运行器 fail closed，而不是猜测。 |

批次总数不变，摘要行仍是 `N batch(es), F file(s), K failed`；隔离阶段随后追加一行，给出 real 与
load-only 的计数，并对每个被排除的失败打印 `!!! LOAD-ONLY <file>`。分类器会记录它取了几个样本：
首次单独运行就通过的文件是 `load-only`（`attempts: 1`）；首次单独失败会重跑一次，只有重跑通过才
判为 `load-only`（`attempts: 2`、`confirmed: false`）；连续两次失败则保持 `real`
（`confirmed: true`）。单次负载下的结果是证据，不是判决。reporter 回退扫描对**每个**失败批次都运行，
而不只在找不到 `test at` 行时运行，因此 import 阶段崩溃的文件即使同批次点名了其它文件也会被分类。`load-only` 并不表示测试没问题：
它表示断言预算对负载主机来说太紧，这是需要修改的地方，而不是反复重试到变绿的理由。`--isolate` 依赖
默认 reporter 的输出，因此转发 `--test-reporter` 会以用法错误被拒绝。

### 运行摘要

`--summary <path>` 会写出一个 JSON 文档，使后来的读者能够区分“隔离后变绿”和“本来就绿”。带
`--isolate` 且未给 `--summary` 时，默认写到 `<git dir>/test-shards-<stamp>.json`：即 git 目录，绝不
落在工作区里的被跟踪文件中（worktree 的目录布局也会正确处理）。运行器会打印实际写入的路径。

文档包含 `version`、`generatedAt`、`command`（`size`、`isolate`、转发的参数）、`totals`（`files`、
`batches`、`failedBatches`、`failedFiles`、`real`、`loadOnly`、`unparsedBatches`）、逐批次的
`batches[]` 以及扁平的 `isolated[]` 条目。区分三种绿色的是 `outcome` 字段：`green`（没有任何批次
失败）、`green-after-isolate`（所有红灯都是 load-only）与 `red`（仍有 real 或 unparsed 失败）。每个
失败记录 `{file, verdict, isolatedDurationMs, isolatedCommand, exitCode, firstLines, attempts,
confirmed, confirmation?}`；`isolatedCommand` 是可以手工重跑的那条确切命令，`attempts` 是判定取了
几个隔离样本，`confirmed` 只在 `real` 连续失败两次时为 true，`confirmation` 是确认重跑的
`{exitCode, durationMs}`（若执行过）。

## 压力通道（#312）

负载敏感这一类问题真实存在，但不应该由发布 PR 来发现，所以由一条永远不会阻塞 PR 的通道每晚主动测量：

```powershell
npm run test:stress                    # 已知负载敏感文件，同时跑 4 个
npm run test:stress -- --concurrency 8 # 施加更大压力
```

`scripts/stress.mjs` 会并发运行 `LOAD_SENSITIVE_FILES` 中的文件——即 #302 清单与 #312 时序敏感列表的
并集，其中包含曾经真实红过一次的 `tests/doctor-ownership.test.mjs`（F164）——然后逐个单独重跑每个
失败。单独运行通过的文件报告为 `load-sensitive`，不会让通道失败；仍然失败的文件是 `real`，会让通道
失败。因此退出码只在可复现的失败时为 1：通道保持诚实，同时不会把主机慢当成产品红灯。

该通道接在 `.github/workflows/test.yml` 中一个仅定时运行（schedule-only）的 job 上（每日 cron 与
`workflow_dispatch`，绝不在 push 或 pull request 上运行），也不属于任何必需上下文，因此永远不会阻塞
合并。它的规则就是发布规则：负载形态的红灯要么被修复（调整预算或断言，并在改动中写明诊断），要么带
证据归档——断言、预算以及运行时的负载。反复重试到变绿不算解决；`--isolate` 可以在本地红灯上按需给出
同样的 real/load-only 区分。

## 工具延迟基准测试框架（#347）

工具延迟基准是延迟计划的开发者专用测量基准：它在六种确定性 fixture 形态上，用**真实的、已注册的 Tower handler**
产出逐工具、逐视图的实测延迟分布。它只能手动选择性运行：`npm run bench:tools` 不属于 `npm test`、`npm run check`、
必需 CI 上下文或任何发布门禁；本次改动不引入阈值或策略门禁（#348/#349 属于后续工作）。它的确定性单元测试
（`tests/bench-tools.test.mjs`）会在离线套件中运行，但其中**没有任何墙钟断言**。

### 运行方式

```powershell
# 完整矩阵，同时输出两种报告与提交基线格式
npm run bench:tools -- --json bench-report.json --md bench-report.md --baseline baseline.json

# 单个 fixture、减少重复次数的快速冒烟
npm run bench:tools -- --fixtures small --reps 3 --warmup 1 --md bench-smoke.md

# 单独验证慢盘注入自检
npm run bench:tools -- --fixtures injected-slow-disk --reps 3 --warmup 1 --json slow.json --md slow.md

# 将 Markdown 输出到 stdout（未给任何输出参数时也是默认行为）
npm run bench:tools -- --fixtures small --reps 1 --warmup 0
```

| 参数 | 含义 |
|---|---|
| `--json <path>` | 写入完整机器可读报告 JSON（`-` 写到 stdout）。 |
| `--md <path>` | 写入人类可读 Markdown 报告（`-` 写到 stdout）。 |
| `--baseline <path>` | 以提交基线格式写入可比较的基线文档（`-` 写到 stdout）。 |
| `--fixtures <ids>` | 逗号分隔的 fixture 子集：`small`、`medium`、`large`、`many-worktree`、`large-diff`、`injected-slow-disk`（默认全部六个，按此顺序）。 |
| `--reps <n>` | 每行的实测调用次数（默认 15）。 |
| `--warmup <n>` | 每行实测前丢弃的预热调用次数（默认 2）。 |
| `--slow-disk-ms <n>` | `injected-slow-disk` 中每个被包装的 StorePort I/O 调用增加的延迟毫秒数（默认 10；自检要求它为正数）。 |
| `--help` | 打印用法。 |

在 Windows PowerShell 中，`npm.ps1` 包装脚本可能吞掉参数前的 `--` 分隔符，导致 `--fixtures small` 变成位置参数；
遇到这种情况请使用 `npm.cmd run bench:tools -- --json ...`，或直接运行 `node scripts/bench-tools.mjs --json ...`；
两者调用的是同一个 `bench:tools` 入口。

输出路径可相对于当前目录，缺失的父目录会自动创建。退出码：成功为 0；慢盘自检失败、覆盖不完整、实测调用抛错或临时
fixture 无法清理为 1；用法错误为 2。自检失败时仍会先写出请求的报告并记录失败原因，再以 1 退出。临时仓库位于 OS 临时
目录，并在任何情况下都通过共享的有界重试清理助手删除。

### 测量内容

框架用最小化的记录型 Cordis 上下文应用真实的 Tower 组合（与 `tests/perf-latency.test.mjs` 相同的技术）：
`registerTowerTools(ctx, { deps })`，其中 `deps` 来自 `createDefaultDeps()`。每个实测行都以 tower 调用者身份执行
**已注册工具定义的真实 `execute`**；被测量的操作没有任何部分被 stub 替换。框架调用
`configureTiming({ diagnostics: { timing: true } })` 开启 #271 计时信封，每个样本就是返回信封中实测的 `durationMs`。
在当前提交，#271 信封恰好只暴露 `{ requestedAt, completedAt, durationMs }`（没有 `waitMs` 或 `phases` 字段），
因此每次调用只取这一个实测值。信封缺失、不是整数或前后不一致都视为框架失败；框架绝不用别的时钟替代，也绝不修改样本。

唯一的 Host 边界替身是 `ctx.get('subagents')` 返回的确定性进程内 `subagents.listDescendants` 目录服务（roster 视图和
doctor 的“服务已挂载”检查需要该服务，而独立框架没有真实 DSH 进程）。它只报告 fixture 中处于 inactive 状态的 roster
行；Tower handler、授权、观察代码、roster 投影、仓库解析与看板刷新仍然全部是真实代码。注册表面是完整的进程内构建表面；
`tower_mode` 由 Host 入口直接注册而不是经 `registerTowerTools`，因此以明确的 N/A 行和原因列出。

实测的调用 SLO 行：

| 工具 | 视图 / 操作 | 说明 |
|---|---|---|
| `tower_inspect` | `status` 仪表盘 | 完整状态加载与仪表盘投影 |
| `tower_inspect` | 带 `missionId` 的 `status` | 任务详情，包含 review 投影 |
| `tower_inspect` | `roster` | 通过确定性 Host 目录服务观察 fixture 的全部 inactive roster 行 |
| `tower_inspect` | `diff` | fixture 的 diff 任务（`M1`）补丁；默认 64 KiB 补丁上限 |
| `tower_inspect` | `preflight` | `M1` 的合并门禁读取（带 blockers 的完整门禁结论） |
| `tower_inspect` | `findings` | fixture findings 任务的结构化 review finding |
| `tower_inspect` | `doctor` | 健康检查 |
| `tower_finding` | `op:"list"` | 只读列表投影 |
| `tower_recover` | `action:"status"` | 只读锁状态 |
| `tower_resource` | `action:"status"` | 只读租约状态 |
| `tower_batch` | `action:"status"` | 只读批次摘要 |
| `tower_import` | `op:"map", action:"status"` | 只读旧任务映射列表 |

当前提交注册的每个 `tower_inspect` 视图（`status`、`roster`、`diff`、`preflight`、`findings`、`doctor`）都有自己的
实测行。`plan` 在当前提交**不是**注册的 `tower_inspect` 视图（`domain/vocabulary.js` 的 `INSPECT_VIEWS` 没有该
项），因此报告会带原因地把它列为 N/A 视图。`status` 的 missionId 详情模式单独计行。

`tower_wait` **单独**放在 `blocking` 区段，并从调用 SLO 行与聚合中排除：它是故意阻塞的工具，会轮询到条件满足或超时。
框架在一个已经 completed 的 fixture 任务上采样它（`until:"completed"`），因此它会立即返回，使框架保持有界；但运行的
仍然是真实注册的、带计时的 `tower_wait` handler。

其余每一个已注册的 Tower 工具都在报告的覆盖区段中有明确的 N/A 条目与原因：变更类工具（`tower_init`、`tower_plan`、
`tower_mission`、`tower_review`、`tower_merge`、`tower_rebase`、`tower_teardown`、`tower_complete`、`tower_inbox`），
外部进程或 Host 交互类工具（`tower_spawn`、`tower_send`、`tower_interrupt`、`tower_test`、`tower_verify`、
`tower_reload`），以及 Host 入口的会话工具 `tower_mode`。运行器按实际注册的工具名与 `INSPECT_VIEWS` 计算覆盖；
缺失行、缺失原因、重复归账或未注册的实测名称都会让框架失败（退出码 1）。

### 六种确定性 fixture

每个 fixture 都是 `os.tmpdir()` 下全新的本地 Git 仓库，使用固定本地配置、固定作者/提交日期（`2026-01-01T00:00:00Z`）、
固定文件内容、无网络，并且不依赖操作者的全局/系统 Git 配置（`GIT_CONFIG_NOSYSTEM=1`，`GIT_CONFIG_GLOBAL` 指向临时
根目录内一个不存在的文件，`GIT_TERMINAL_PROMPT=0`）。固定本地设置包括 `user.name "Tower Bench"`、
`user.email bench@tower.local`、`core.autocrlf false`、`core.safecrlf false`、`core.fsmonitor false`、
`commit.gpgsign false`、`tag.gpgsign false`、`gc.auto 0`、`maintenance.auto false`、`protocol.file.allow always`。
固定内容的 README.md 是唯一种子提交。状态文档由真实的 `tower_init` 与 `tower_plan` 工具创建（任务标题
`Bench mission M<n>`，各自独立的 scope `src/m<n>/**` 并带 `allowMissingScope`，每任务 `tasksPerMission` 个任务），
随后被标记为目标形态。

| Fixture | 任务数 | 每任务 task 数（总 task） | 活跃链接 worktree | merged | completed | planned | roster 条目 | review 轮次 | 存储的 review finding | 注入的 activity 行 | Diff 文件数 × 字节/文件（新增字节） |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `small` | 4 | 2（8） | 1 | 1 | 1 | 1 | 2 | 3 | 2 | 10 | 1 × 96（96） |
| `medium` | 12 | 4（48） | 3 | 4 | 3 | 2 | 6 | 9 | 12 | 40 | 10 × 1,024（10,240） |
| `large` | 60 | 8（480） | 10 | 20 | 16 | 14 | 20 | 42 | 72 | 300 | 24 × 1,024（24,576） |
| `many-worktree` | 24 | 3（72） | 20 | 2 | 2 | 0 | 24 | 8 | 12 | 120 | 8 × 512（4,096） |
| `large-diff` | 16 | 4（64） | 2 | 4 | 4 | 6 | 6 | 10 | 12 | 60 | 120 × 2,048（245,760） |
| `injected-slow-disk` | 12 | 4（48） | 3 | 4 | 3 | 2 | 6 | 9 | 12 | 40 | 10 × 1,024（10,240） |

`injected-slow-disk` 的状态形态与 `medium` 完全相同，只多出显式的 StorePort 慢延迟。每次运行的构造都相同：

- **任务与状态。** 前 `activeWorktrees` 个任务变为 `active`；随后 `mergedMissions` 个变为 `merged`；再后
  `completedMissions` 个变为 `completed`；其余 `plannedMissions` 保持 `planned`。merged 与 completed 任务保留其被
  review 的分支引用（`tower/bench-r<n>`，指向种子提交），但没有注册的 worktree。`M1` 始终是 diff/preflight 目标；
  findings 目标是第一个 completed 任务（所有行使用的 mission id 都记录在 fixture 元数据中）。
- **真实 worktree。** 每个 active 任务在 `<root>/worktrees/m<n>` 获得真实链接 worktree，分支为
  `tower/bench-m<n>`（`git worktree add -b ... <baseCommit>`），并包含一个真实提交。`M1` 在 `src/m1/` 下写入
  `diff.files` 个文件（`file-001.txt`……），每个恰好 `diff.bytesPerFile` 字节的确定性内容；其余 active worktree
  各写入一个 `src/m<n>/change.txt`。因此链接 worktree 数恰好等于 `activeWorktrees`（1 / 3 / 10 / 20 / 2 / 3）。
- **Review 与 finding。** 每个 merged 任务有一轮 clean review（`status:"clean"`、`mergeVerdict:"merge"`、
  `reviewedCommit` 指向其分支 tip）。其余 `reviewRounds - mergedMissions` 轮先轮询 completed 任务，再从 `M2` 起
  轮询 active 任务；finding 精确均摊到这些轮次（最多相差 1），id 为 `F<任务编号>-<n>`，严重级别循环
  `p1`/`p2`/`p3`，每第三个 finding 为 `fixed`（其余 `open`）。存储的 review finding 总数恰好为 `reviewFindings`，
  每个 review 状态都是合法的 `clean` 或 `p2-<n>items` 结论。
- **Activity 与 roster。** 在工具写入的 init/plan 行之后，再向 `<git-common-dir>/dsh-tower/activity.jsonl` 追加
  `activityLines` 条确定性 JSONL 行。`rosterEntries` 个 inactive worker 行（`bench-worker-<n>`、
  `bench-agent-<n>`、`parentSessionId:"bench-tower"`）写入状态。
- **实际大小。** 报告同时记录上表的声明形态与临时仓库实际构建出的大小（`state.json` 字节数、activity 字节数与总行数、
  任务数、task 数、review 数、存储的 review finding 数、roster 条目数、链接 worktree 数、种子提交与 diff 分支 tip）。
  `large-diff` 新增 245,760 字节补丁，超过默认 64 KiB 补丁上限，因此其 `diff` 行报告 `truncated: true`。

### 注入慢盘与自检

注入 fixture 包装的是**真实的 StorePort 适配器接缝**——`createStorePort()` 返回、经 `createDefaultDeps({ store })`
提供给应用的对象。shim 不包装 `pathsFor`、`stateLockToken` 这类同步/纯辅助函数，而是让每个被包装的异步磁盘 I/O 方法
（例如 `readJson`、`stat`、`exists`、`readActivityTail`、`readText`、`readdir`、锁读取与写入）先 `await` 一个显式
定时器延迟。它统计每个被包装调用（`hits`），并累加自己真正花在 `await` 延迟里的墙钟毫秒数（`delayedMs`）——在实际
`await` 前后用 `Date.now` 测得。延迟为 0 是故意的空操作注入：仍然计数命中。计时样本始终是真实 handler 返回的信封；
shim 从不制造或修改样本。

在测量注入行之前，框架以开启计时的方式对真实的 `tower_inspect` `status` 仪表盘 handler 做 3 次探针。每次探针记录
返回信封的 `durationMs`、被包装调用次数与实测 shim 内延迟。自检只有在以下条件全部满足时通过：

1. 配置延迟是正的毫秒数；
2. 每次探针至少发生一次被包装的 StorePort 调用（`hits > 0`）；
3. 每次探针实测的 shim 内延迟至少达到其名义延迟的一半（`floor(delayMs × hits × 0.5)`，最小 1 ms）——只计数
   却不等待的 shim 实测约 0 ms，会失败；
4. 每次返回信封的实测 `durationMs` 包含实测的 shim 内延迟（容差 1 ms）——声称有延迟但实测信封中不包含它，会失败。

任何失败都会写入报告（`slowDisk.ok:false`、`slowDisk.reason`），并使 CLI 以 1 退出。该检查是因果性的、不惧负载，
而不是噪声很大的“对照组 vs 注入组”墙钟比较。纯函数 `evaluateSlowDiskInjection` 与 shim 由
`tests/bench-tools.test.mjs` 确定性钉住（已知证据通过；延迟 0、零命中、只计数、等待过短、信封不包含、非数值样本
全部失败；用假时钟驱动 shim，不做任何真实休眠）。

### 阅读报告

完整报告 JSON 的 schema 为 `dsh-tower.bench-tools.report`，版本 `1`：

- `meta` —— 明确的元数据，不属于基线数据：`generatedAt`（易变 ISO 时间戳）、`harness`、`harnessVersion`、
  `fixtureVersion`、`source`（基准检出目录的 `commit`/`dirty`）、`environment`（`node`/`platform`/`arch`）与
  `parameters`（`fixtures`、`repetitions`、`warmup`、`slowDiskDelayMs`、`quantileMethod`、`timingEnvelope`、
  `sample`）。
- `fixtures[]` —— `{ id, shape, actual }`，包含精确声明形态与实际构建大小。
- `rows[]` —— 每个 `(fixture, tool, view, variant)` 一条：`calls`（仅实测调用；预热被丢弃）、`stats`
  （毫秒 `p50`、`p95`、`p99`、`min`、`max`）、`samplesMs`（按调用顺序的原始实测 `durationMs` 样本）、`flags`
  （`truncated`、`degraded`、`budgetExceeded`：该行**任一**实测调用返回该条件即为 true）与 `flagCounts`
  （在 `calls` 中有多少条）。
- `blocking[]` —— `tower_wait` 的同形行，与 `rows` 分开并排除在调用 SLO 之外。
- `slowDisk` —— 自检结果（未选择 `injected-slow-disk` 时为 `null`）：`ok`、`reason`、`delayMs`、`hits`、
  `minHitsPerProbe`、`measuredDelayMs`、`nominalDelayMs`、`requiredMeasuredDelayMs`、`injectedSamples`
  （每次探针的 `{ durationMs, hits, delayedMs }`）。
- `coverage` —— `registeredTools`、`measuredTools`、`blockingTools`、`na`（`{tool, reason}`）、
  `inspectViews`（`registered`、`measured`、带未注册 `plan` 原因的 `na`）以及 `problems`（成功时为空）。

**分位规则：nearest-rank（最近秩）。** 将实测样本升序排序；对于 `q ∈ (0, 100]`，`rank = ceil(q / 100 × n)`
（从 1 开始），取 `sorted[rank - 1]`。它离散、返回真正测量到的样本、不做插值；偶数个样本时 p50 是下中位数。
零毫秒信封是真实测量，保留在计算中。绝不引入估算、平滑、镜像或丢弃样本。

标记含义：`truncated` 是载荷被截断（diff 的 `truncated` 字段、`patchTruncated`、`testsTruncated`）；`degraded`
是降级回退结果（status 的 `stateError`、显式 `degraded` 或部分 `observation`）；`budgetExceeded` 是结果在自身预算处
返回（preflight 的 `status:"partial"` / `partial:true`，或显式 `budgetExceeded`）。只能在同一个 fixture 内比较各行：
不同 fixture 的状态、worktree、diff 与 roster 大小是刻意不同的，而 `injected-slow-disk` 用来展示显式延迟的影响，
不代表真实磁盘速度。Markdown 由同一个报告对象渲染，因此其中每个数字、标记计数、自检值与 N/A 原因都与 JSON 一致。

### 提交基线格式

`--baseline <path>`（或纯函数 `toBaseline(report)` / `serializeBaseline(report)`）输出供 #348 后续消费的稳定格式：
schema `dsh-tower.bench-tools.baseline`，版本 `1`，键为 `schema`、`version`、`provenance`（`harnessVersion`、
`fixtureVersion`、`sourceCommit`、`sourceDirty`）、`measurement`（`repetitions`、`warmup`、`slowDiskDelayMs`、
`quantileMethod`、`timingEnvelope`、`sample`、`fixtures`）、`fixtures`、`rows`、`blocking`、`slowDisk`、
`coverage`。基线只包含可比较的测量数据：易变的 `generatedAt` 时间戳与 `environment`（`node`/`platform`/`arch`）
留在完整报告的元数据中，绝不进入基线；`parseBaseline(text)` 校验 schema、版本与行形态，并拒绝注入易变时间戳。
本次提交不包含策略阈值或门禁。后续 #348 若提交机器相关基线，请用本格式在安静参考主机上重新生成，而不是照抄负载下
一次运行的数字。

## 信任边界

发现命令是仓库控制的代码。`tests.allowPackageDiscovery:false` 会禁用 package 块；CI 或策略 profile
在克隆不受信任仓库时应设置它。命令以与 DSH 相同的 OS 权限、在 mission worktree 中运行，Tower 不会
为它增加网络访问。输出上限为 `tests.maxBytes`（默认 16 MiB），一整轮 discovery 受 `tests.timeoutMs`
（默认 60 秒）限制；超出预算的运行 fail closed。
