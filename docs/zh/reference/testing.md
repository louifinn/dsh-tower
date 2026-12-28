# 测试、发现与证据

[English](../../reference/testing.md) | **简体中文**

Tower 2.1 可以执行仓库声明的测试发现，并把结果变成持久的完成证据。发现是**按配置选择性启用**的：
worktree 没有 `package.json.tower.testDiscovery` 块时，行为与之前完全一致。

## 受支持的运行环境

Tower 只发布一条支持基线：Node.js 24.9+ 与 DeepSeek Harness `0.4.0-rc.1`（host 的
`engines.node` 声明为 `^24.22.3 || >=26.13.1`，与 0.3.0-rc.4 相同；Tower 的 Node 下限保持 `>=24.9`）。`scripts/support.json` 是唯一的清单；当 package engines、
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
（在 `tower.mission.complete` 前运行发现，只有通过才允许完成）或 `off`（默认：只有显式
`tower.test.run` 才运行仓库代码）。

## 回执与门禁

每次运行都会在 `<git-common-dir>/dsh-tower/test-runs/<mission>-<stamp>/` 下保存回执，包含
stdout/stderr 文件、SHA-256 哈希、退出码、计数、required 名称、worktree tip 以及总体 `ok`。
`state.missions[].testRuns` 保留最近的 50 条回执。被拒绝或失败的运行由 facade 返回
`{ ok: false, output, fields }` 与诊断；`tower.mission.complete` 的自动发现失败会产生
`[tower:tests-failed]`（同步调用为 refusal；异步接纳后在 durable completion job 上结算）。

- 在 `tower_script` 内调用 `tower.test.run({ missionId })` 可按需运行发现并记录回执。它与其他
  job-backed 方法一样默认返回 detached durable job（`{ ok: true, detached: true, fields: { jobId } }`）；
  传 `async: false` 可取得同步结果。
- `testRuns` 中的回执是唯一的证据形态；`tower.mission.complete` 不再向完成报告复制 `tests` 检查，
  完成检查、批次关闭与 `gates.requireChecks` 读取同一份回执。
- `gates.requireChecks` 要求任意已记录检查或回执；`gates.requireTests` 要求针对当前 mission 分支 tip 的
  通过回执（`tests-missing`）。测试门禁与审查独立：即使策略为 `review.mode:optional`（默认）或
  `off`，测试门禁仍检查分支 tip。

## 完成证据与 run id（#206）

完成检查只是一条声明，不是回执。旧形态 `{name, command?, exitCode?, evidence?}` 仍然可用，
手写检查不受影响；`checks` 正是 `gates.requireChecks` 读取、review 与 preflight 展示的内容。

`tower.test.run({ missionId })` 把每次运行记录为回执，并分配持久 `id`（`run-1`、`run-2`…），
在 mission 内唯一，并与回执同寿命（只保留最近 50 条）。
`tower.mission.complete({ missionId, report, checks: [{ name, runId }] })` 中的 `runId` 必须指向该
mission `testRuns` 中的回执：未知 id 或属于其他 mission 的 id 会在任何状态写入之前以
`invalid-argument` 拒绝。存储的检查就是 `{name, runId}`；同时携带 `command`、`exitCode` 或
`evidence` 也允许并会一并存储。

在 `tower_script` 内调用 `tower.mission.preflight({ missionId })` 时，声称的 `command` 或
`exitCode` 若没有任何 mission 回执中的命令佐证，会作为提示性警告 `checks-unverified` 报告。它绝不进入
`blockers[]`，也不改变 `ok`，并在消息中给出补救方式：用 `tower.test.run({ missionId })` 记录运行、
在 `tower.mission.complete` 上以 `checks: [{ name, runId }]` 引用它，或删除该声明。
`gates.requireChecks` 不变，默认仍为关闭；`tower.mission.get({ missionId })` 会展示该 mission 的
`testRuns`，每条都带 `id`。

## 在负载下隔离红灯（#302）

离线套件是每个文件一个 `node --test` 进程，因此在繁忙主机上跑完整套件时，对时序敏感的测试会与
agent 会话、杀毒扫描器和搜索索引服务争抢资源。这样跑出的红灯是有歧义的：它要么是真实缺陷，要么是
只在负载下出现的时序失败。受限运行器（`npm run test:shards`，见
[tests/README.md](../../../tests/README.md)）已经把同一批文件按顺序分片执行；`--isolate` 负责回答
这个歧义：

```powershell
node scripts/test-shards.mjs --isolate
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
node scripts/stress.mjs                    # 已知负载敏感文件，同时跑 4 个
node scripts/stress.mjs --concurrency 8    # 施加更大压力
```

`scripts/stress.mjs` 会并发运行 `LOAD_SENSITIVE_FILES` 中的文件——即来自 #302 与 #312 的负载敏感清单，
其中包含曾经真实红过一次的 `tests/doctor-ownership.test.mjs`（F164）——然后逐个单独重跑每个失败。
单独运行通过的文件报告为 `load-sensitive`，不会让通道失败；仍然失败的文件是 `real`，会让通道失败。
因此退出码只在可复现的失败或清单无效时为 1：通道保持诚实，同时不会把主机慢当成产品红灯。

在启动任何子进程之前，通道会针对仓库根目录校验整份清单（默认清单或 `--files` 覆盖）：每个条目都必须
存在且是普通文件。缺失或不是文件的条目属于配置错误，而不是测试结果——通道会点名每一个有问题的路径，
不打印任何运行信息、不启动任何测试，并以 1 退出，绝不把任何东西分类为 `load-sensitive` 或 `real`
（#398）。因此过期或改名后的清单条目会作为清单漂移明确失败，而不会伪装成可复现的产品红灯。已移除的
`tests/wait.test.mjs`（#357，ADR 0025）也已出于同样的原因从默认清单中删除。

该通道接在 `.github/workflows/test.yml` 中一个仅定时运行（schedule-only）的 job 上（每日 cron 与
`workflow_dispatch`，绝不在 push 或 pull request 上运行），也不属于任何必需上下文，因此永远不会阻塞
合并。它的规则就是发布规则：负载形态的红灯要么被修复（调整预算或断言，并在改动中写明诊断），要么带
证据归档——断言、预算以及运行时的负载。反复重试到变绿不算解决；`--isolate` 可以在本地红灯上按需给出
同样的 real/load-only 区分。

## 工具延迟基准测试框架（#347）

工具延迟基准是延迟计划的开发者专用测量基准：它在六种确定性 fixture 形态上，用**真实的、已注册的 Tower handler**
产出逐工具、逐视图的实测延迟分布。它在本地只能手动选择性运行：`npm run bench:tools` 不属于 `npm test`、`npm run check`、
必需 CI 上下文或任何发布门禁。自 #348 起，独立的 CI `perf` 任务运行有界基准与双轨性能门禁，doctor 的 `perf-latency`
行报告最新一次已记录运行（见[双轨性能门禁（#348）](#双轨性能门禁348)）。自 #417 起，已提交的门禁基线按
runner class 区分且每次采集保持一致：主采集是完整的 84 行 Linux CI 测量
（`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`），另有一份独立的完整本地 Windows 采集
（`local:local:windows-10:windows-x64:node24`）作为单独类别保存，而不是把不同主机的行拼接在一起。门禁只把报告与
同一 runner class 的基线采集比较，并在报告与门禁输出中展示 runner 出处（OS、label、image，以及记录到的 CPU/load
上下文）；#347 框架仍是产出报告的测量预言机。噪声受控或定时精度基准上的精确 SLO 跟踪仍属于后续工作，且不是已提交基线。#349 的 Phase-1 同步快路径已实现，并在本矩阵上完成实测——见[同步快路径实测（#349）](#同步快路径实测349历史直接工具测量)
与[性能报告 #349](../../operations/perf-349.md)。它的确定性单元测试（`tests/bench-tools.test.mjs`）会在离线套件中运行，
但其中**没有任何墙钟断言**。

### 运行方式

```powershell
# 完整矩阵，同时输出两种报告与提交基线格式
node scripts/bench-tools.mjs --json bench-report.json --md bench-report.md --baseline baseline.json

# 单个 fixture、减少重复次数的快速冒烟
node scripts/bench-tools.mjs --fixtures small --reps 3 --warmup 1 --md bench-smoke.md

# 单独验证慢盘注入自检
node scripts/bench-tools.mjs --fixtures injected-slow-disk --reps 3 --warmup 1 --json slow.json --md slow.md

# 将 Markdown 输出到 stdout（未给任何输出参数时也是默认行为）
node scripts/bench-tools.mjs --fixtures small --reps 1 --warmup 0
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

在 Windows PowerShell 中，`npm run bench:tools -- --json ...` 不是可移植写法：`--` 之后 PowerShell 会丢掉分隔符；
npm 接着把 `--json`（以及所有其它 `--flag`）当成自己的配置消费，脚本只收到裸位置值或什么都收不到，于是打印用法并
以非零状态退出。直接运行 `node scripts/bench-tools.mjs --json ...` 在 PowerShell、cmd 与 bash 中都可用，调用的是同一个
`bench:tools` 入口；npm 写法只保留在明确标注仅限 bash/CI、并同时给出这一 PowerShell 注意事项与直接 node 替代命令的说明中。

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

唯一的 Host 边界替身是 `ctx.get('subagents')` 返回的确定性进程内 `subagents.listDescendants` 目录服务
（doctor 的“服务已挂载”检查需要该服务，而独立框架没有真实 DSH 进程）。它只报告 fixture 中 inactive 的 roster 行；
facade dispatcher、ACL、仓库解析、handler、state 锁与真实读写都未替换。生产表面是三个真实工具：`tower_script`、
直接 `tower_mode` 与可选的直接 `tower_reload`。框架只把该 facade 表面报告为已注册工具；每个实测行都调用真实注册的
`tower_script` 定义，并通过有界 VM 运行时 await 一个生成的 `tower.*` 方法。

实测的调用 SLO 行（工具列全部是真实 `tower_script` 注册）：

| Facade 方法 | 报告关注点 / 变体 | 真实操作 |
|---|---|---|
| `tower.repo.status({})` | `status` / dashboard | 完整状态加载与仪表盘投影 |
| `tower.mission.get({ missionId })` | `status` / mission-detail | 任务详情，包含 review 投影 |
| `tower.agent.roster({})` | `roster` / default | 通过确定性 Host 目录服务观察 fixture 的全部 inactive roster 行 |
| `tower.mission.diff({ missionId })` | `diff` / patch | fixture 的 diff 任务补丁；默认 64 KiB 补丁上限 |
| `tower.mission.preflight({ missionId })` | `preflight` / default | 合并门禁读取（带 blockers 的完整门禁结论） |
| `tower.mission.findings({ missionId })` | `findings` / mission | fixture findings 任务的结构化 review finding |
| `tower.repo.doctor({})` | `doctor` / default | 有界健康契约 |
| `tower.repo.cleanup({})` | `cleanup` / default | 只读清理报告：生效清理设置、仅由 state 得出的剩余库存、E 类未记录工作树 advisory、纯 A/B/C/D/F 预览计划与决定/聚合，以及带显式截断的有界近期真实清理活动窗口（#406–#412） |
| `tower.finding.list({})` | 无 / `list` | 只读 reported-finding 列表投影 |
| `tower.lock.status({})` | 无 / `status` | 只读 state/commit/workspace 锁状态 |
| `tower.job.list({})` | 无 / `tower-jobs` | 只读 durable-job 账本 |
| `tower.mission.update({ missionId, note })` | 无 / `note` | 对 fixture `M1` 的真实 state 变更（state 锁、校验、原子 state 写入） |
| `tower.agent.send({ to, subject, body })` | 无 / `queued-worker` | 向 inactive fixture worker 真实持久化消息（排队，不唤醒） |
| `tower.inbox.list({ limit: 20 })` | 无 / `tower-read` | tower 调用方通过纯 facade 路径真实读取收件箱 |

即每个 fixture **14 条真实 `tower_script` 行**，六个 fixture 共 84 行。报告中的七个关注点标签（`status`、`roster`、
`diff`、`preflight`、`findings`、`doctor`、`cleanup`）用于按关注点比较的读关注点，不再是直接 Host 工具；前六个保留
历史标签，`cleanup` 是 #406 通过只读 `repo.cleanup` facade 方法新增的第七个已注册读关注点；#407–#412 在同一只读回复中继续加入 worktree 计划、sandbox C、review-checkout D、遗留壳 F、经 opt-in 的 abandoned A/B/D 决定以及有界真实清理活动窗口，均未新增工具或实测行。
`plan` 仍是显式 N/A 关注点，原因是历史 inspect 词汇从未注册它。自 3.0.0 起没有故意阻塞的 live 工具；报告为 schema
与历史兼容保留的 `blocking` 区段始终为空。

已注册表面恰好是三个工具。只有 `tower_script` 被实测（每个 fixture 14 行）；另外两个注册工具以带原因的 N/A 条目列出：
`tower_mode` 是 Host 入口的公开会话模式能力，不在脚本 handler 矩阵内；可选的 `tower_reload` 请求 Host HMR 重载插件，
不是 Tower 数据路径。运行器按 live facade 注册与读关注点标签计算覆盖；缺失行、缺失原因、重复归账或未注册实测名称都会
让框架失败（退出码 1）。fixture 构造只使用 bench 本地兼容辅助层调用收集到的内部命令定义来塑造确定性临时仓库；这些
辅助不是随包发布或面向模型的工具。每个实测行都使用真实生产 `tower_script` 注册。

### 六种确定性 fixture

每个 fixture 都是 `os.tmpdir()` 下全新的本地 Git 仓库，使用固定本地配置、固定作者/提交日期（`2026-01-01T00:00:00Z`）、
固定文件内容、无网络，并且不依赖操作者的全局/系统 Git 配置（`GIT_CONFIG_NOSYSTEM=1`，`GIT_CONFIG_GLOBAL` 指向临时
根目录内一个不存在的文件，`GIT_TERMINAL_PROMPT=0`）。固定本地设置包括 `user.name "Tower Bench"`、
`user.email bench@tower.local`、`core.autocrlf false`、`core.safecrlf false`、`core.fsmonitor false`、
`commit.gpgsign false`、`tag.gpgsign false`、`gc.auto 0`、`maintenance.auto false`、`protocol.file.allow always`。
固定内容的 README.md 是唯一种子提交。状态文档由 bench 本地 fixture 构造器通过其兼容上下文调用内部命令定义创建
（任务标题 `Bench mission M<n>`，各自独立的 scope `src/m<n>/**` 并带 `allowMissingScope`，每任务 `tasksPerMission` 个任务），
随后被标记为目标形态。这些辅助仅用于 fixture，从不属于随包发布的 facade 注册。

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

在测量注入行之前，框架以开启计时的方式对真实注册的 `tower_script` 定义做 3 次探针，每次调用 `tower.repo.status({})`。每次探针记录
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
  `fixtureVersion`、`source`（基准检出目录的 `commit`/`dirty`）、`environment`（`node`/`platform`/`arch`）、
  `runner`/`runnerClass`（#417：provider、runner label、规范化 image 家族及 image 版本、OS 家族、架构、Node 主版本、
  CPU 型号/核数/内存，以及 OS 暴露时的 load average）、`calibration`（作业内计时器参考样本：workload、配置延迟、名义健康
  延迟、逐行参考值、中位数与最大值）与 `parameters`（`fixtures`、`repetitions`、`warmup`、`slowDiskDelayMs`、
  `quantileMethod`、`timingEnvelope`、`sample`）。
- `fixtures[]` —— `{ id, shape, actual }`，包含精确声明形态与实际构建大小。
- `rows[]` —— 每个 `(fixture, tool, view, variant)` 一条：`calls`（仅实测调用；预热被丢弃）、`stats`
  （毫秒 `p50`、`p95`、`p99`、`min`、`max`）、`samplesMs`（按调用顺序的原始实测 `durationMs` 样本）、`flags`
  （`truncated`、`degraded`、`budgetExceeded`：该行**任一**实测调用返回该条件即为 true）、`flagCounts`
  （在 `calls` 中有多少条）、`runnerClass`（从 `meta.runner` 盖印的类别），以及 `referenceMs`（#417：紧接该行之前和之后
  测得的作业内计时器参考样本；runner 负载较高时，门禁用它显式缩放正容差的余量）。
- `blocking[]` —— 历史上故意阻塞工具的同形行；自 3.0.0 起没有此类注册工具，因此始终为空。
- `slowDisk` —— 自检结果（未选择 `injected-slow-disk` 时为 `null`）：`ok`、`reason`、`delayMs`、`hits`、
  `minHitsPerProbe`、`measuredDelayMs`、`nominalDelayMs`、`requiredMeasuredDelayMs`、`injectedSamples`
  （每次探针的 `{ durationMs, hits, delayedMs }`）。
- `coverage` —— `registeredTools`、`measuredTools`、`blockingTools`、`na`（`{tool, reason}`）、
  `inspectViews`（`registered`、`measured`、带未注册 `plan` 原因的 `na`）以及 `problems`（成功时为空）。

**分位规则：nearest-rank（最近秩）。** 将实测样本升序排序；对于 `q ∈ (0, 100]`，`rank = ceil(q / 100 × n)`
（从 1 开始），取 `sorted[rank - 1]`。它离散、返回真正测量到的样本、不做插值；偶数个样本时 p50 是下中位数。
零毫秒信封是真实测量，保留在计算中。绝不引入估算、平滑、镜像或丢弃样本。

标记含义：`truncated` 是载荷被截断（diff 的 `truncated` 字段、`patchTruncated`、`testsTruncated`，或降级 diff/doctor 结果上的显式 `truncated`）；`degraded`
是降级回退结果（status 的 `stateError`、有界 diff/doctor 结果的显式 `degraded` 或部分 `observation`）；`budgetExceeded` 是结果在自身预算处
返回（preflight 的 `status:"partial"` / `partial:true`，或有界 diff/doctor 结果的显式 `budgetExceeded`）。只能在同一个 fixture 内比较各行：
不同 fixture 的状态、worktree、diff 与 roster 大小是刻意不同的，而 `injected-slow-disk` 用来展示显式延迟的影响，
不代表真实磁盘速度。Markdown 由同一个报告对象渲染，因此其中每个数字、标记计数、自检值与 N/A 原因都与 JSON 一致。

<!-- r417-historical:begin: #349 direct-tool measurements, superseded by the 84-row facade baseline -->
### 同步快路径实测（#349，历史直接工具测量）

> **仅属历史。** 本小节的 before/after 数字测的是已移除的 2.x 直接工具，只作为优化历史保留，并不代表当前 live 工具名或当前基线；请以上方 #417 runner-class facade 采集为准。

实测 before/after 表见[性能报告 #349](../../operations/perf-349.md)。before 数字来自完整六 fixture 矩阵、框架默认参数
（`--reps 15 --warmup 2`，基线提交 `d91b72a`）；after 数字来自干净提交
`dad096ac2daf45be9d236d3b411ab4e7163e72b0` 上的同一命令。所有 Phase-1 热目标行在六个 fixture 上都达到 p99 ≤ 300 ms：
`tower_finding` list 最差 p99 65 ms、`tower_inspect` status 面板 209 ms、status 单任务详情 158 ms、roster 80 ms、
preflight 227 ms、`tower_mission` note 206 ms、`tower_send` queued worker 193 ms、`tower_inbox` read 63 ms。
整个 after 矩阵最差行是有预算的 `injected-slow-disk/tower_inspect[doctor]`，p99 263 ms；diff 最差 p99 为 127 ms。
没有任何正常行处于降级或超预算状态：`large-diff` 的 diff 仍然只因 64 KiB 补丁上限报告普通的
`truncated:true`。确定性缓存、有界尾部、读路径与 diff/doctor 预算测试位于 `tests/sync-cache.test.mjs`、
`tests/sync-read-path.test.mjs`、`tests/activity-tail.test.mjs` 与 `tests/inspect-budget.test.mjs`。

<!-- r417-historical:end -->

### 提交基线格式

`--baseline <path>`（或纯函数 `toBaseline(report)` / `serializeBaseline(report)`）输出 #348/#417 门禁消费的稳定
已提交格式：schema `dsh-tower.bench-tools.baseline`，版本 `2`，键为 `schema`、`version`、`provenance`
（`harnessVersion`、`fixtureVersion`、`sourceCommit`、`sourceDirty`、`runnerClass`、`runner`）、`measurement`
（`repetitions`、`warmup`、`slowDiskDelayMs`、`quantileMethod`、`timingEnvelope`、`sample`、`fixtures`、
`reference`）、`fixtures`、`rows`、`blocking`、`slowDisk`、`coverage`，以及可选的 `additionalCaptures`
数组（保存其它 runner class 的采集）。每次采集对应一个一致的测量环境：`provenance.runner` 记录 provider、runner
label、规范化 image 家族/版本、OS 家族、架构、Node 主版本，以及记录到的 CPU/load 上下文；每一行都带有与出处相同的
`runnerClass`，新框架生成的行还带有实测的 `referenceMs`。易变的 `generatedAt` 时间戳与原始报告 `environment` 留在完整报告
元数据中；`parseBaseline(text)` 校验 schema、版本、行形态、runner 出处与每行/每次采集的类别，显式拒绝注入易变时间戳、缺少
runner 出处，以及任何 `runnerClass` 与所属采集不一致的行（`mixed-host baseline rows cannot be silently committed`）。
`toBaseline` 不可能产出、`parseBaseline` 也不可能接受混合两个主机的单次采集；不同类别只能作为显式分开的采集保存
（`captureFromBaseline` 保留包括 `measurement` 在内的完整采集，`withAdditionalCaptures` 拒绝重复类别）。每次采集
（主采集或附加采集）都必须带有并被校验其**自己的**完整 `measurement` 块：正整数 `repetitions`、非负整数 `warmup`、
有限非负 `slowDiskDelayMs`、非空 `quantileMethod`/`timingEnvelope`/`sample`、非空且无重复的 `fixtures` 列表，以及
必需的 `reference` 键（`null` 或有效实测参考记录）。`parseBaseline` 对缺失或格式错误的附加采集 measurement 抛出结构化
`baseline additionalCaptures[i] ...` 错误，绝不回退到主采集的块。门禁把传入报告的参数与 fixture 集合和**匹配的**采集
`measurement` 比较（例如 Windows 报告对 Windows 15/2/10 块，Linux 报告对 Linux 块）。

已提交基线必须在运行门禁的 runner class 上完整采集，绝不能从开发机拼接行。已提交基线为
[`scripts/perf-baseline.json`](../../../scripts/perf-baseline.json)，以框架作为测量基准、使用框架默认参数
`--reps 15 --warmup 2`：每个 fixture 有 14 条真实 `tower_script` 调用 SLO 行，六个 fixture 每个 runner class
**84 行**（含实测 `repo.cleanup` 读关注点）。每一行都通过已注册的 `tower_script` 调用生成的 `tower.*` 方法，已移除的 2.x
工具名不再是实测行。七个读关注点（status、roster、diff、preflight、findings、doctor、cleanup）保留各自标签；
`tower_mode` 与可选的 `tower_reload` 是仅有的两个带原因 N/A 工具。#417 将其重采为两份一致的采集（共 168 行测量）：

- **主 Linux CI 采集**（`provenance.sourceCommit` 为干净提交
  `7e321da12787474b661bfe645cb2c3aab4c04579`，`sourceDirty:false`，类别
  `github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`）：GitHub 托管 `ubuntu-latest` 上的 `perf` 任务输出的完整
  84 行报告（runner image `ubuntu-26.04` 版本 `20261214.36.1`，Node v24.9.0，linux/x64；CI 日志未记录 CPU 型号和
  POSIX load average，因此这些上下文字段如实为 `null`）。最差行是 `many-worktree/tower_script[cleanup]`，p99 **276 ms**，因此默认 `perf.ciCoarseCeilingMs` 30,000 ms 约为该最差行的 **108 倍**。慢盘自检 hits 33、nominal
  330 ms、实测 in-shim 延迟 **334 ms**。该采集早于逐行参考样本，`measurement.reference` 为 `null`；门禁保守地使用计时器
  workload 的名义健康延迟 10 ms 作为参考回退。
- **附加本地 Windows 采集**（`additionalCaptures[0]`，类别 `local:local:windows-10:windows-x64:node24`，其自身出处
  记录干净源码提交）：真实框架在 Windows 主机上的另一份完整一致的 84 行采集，记录 OS/label/image（`windows-10` /
  `10.0.26200`）、Node v24.22.3、CPU 型号/核数/内存，load 如实为 `null`（Windows 不暴露 POSIX load average），它**自己的**
  完整实测 `measurement` 块（`--reps 15 --warmup 2 --slow-disk-ms 10`；只由真实框架运行产生，绝不手填），以及来自作业内
  计时器 workload 的逐行 `referenceMs` 与实测 `measurement.reference`（`node-timer-median`、真实观测中位数与 84 个逐行
  参考值）。其干净采集最慢行是 Windows `many-worktree` cleanup 行（仍低于同一个 30,000 ms 上限）；它是显式分开的类别，
  绝不与 Linux 采集比较或被拼接进去。所有采样值、标记、artifact、measurement 与出处都在
  [`scripts/perf-baseline.json`](../../../scripts/perf-baseline.json)，`npm run perf:gate` 会往返核对。

之前的混合主机基线（干净 Windows `15a23d2` 的 84 行，其中六个 Linux cleanup 行单独重采）、M323 重采（同一参数下从干净
`c3ef7d5361d04b6f973e707da57301df5e8c49ca` 测得 78 行，最差 p99 389 ms）、更早的 #349 90 行 `dad096a`
（`--reps 5 --warmup 1`，最差 252 ms）与 72 行 `8d5eed3`（11,150 ms）基线只属历史，不再是当前基线（后两者记录在
[#349 性能报告](../../operations/perf-349.md)）。策略阈值只存在于 `perf` 配置小节与门禁中，绝不进入基线文档。只有明确
需要更新文档所载测量配置时，才在运行门禁的 CI runner class 上用上述参数与同一 runner label/image 重新生成对应采集，并在
同一变更中更新文档；绝不从其它主机复制单行。

## 双轨性能门禁（#348）

#347 框架仍是测量基准。#348 新增可调的 `perf` 配置小节、提示性的 doctor `perf-latency` 行与
`npm run perf:gate`；#348 本身不将任何工具改为异步。2.13.0 随后新增了可选异步工具（#259、#260、#262），
但 #347 框架仍只记录同步调用行，本节描述的是它的同步测量。

### 阈值集合

- **目标 SLO** 描述工具应该有多快。同步调用目标是每个调用 SLO 行的 `perf.syncP99TargetMs`（自然数
  `1..600000`，默认 `1000` ms）；Phase-1 热点工具的 p99 ≤ 300 ms（#349）是独立的优化目标，不是另一个键。异步受理
  目标是 `perf.asyncAcceptanceP99TargetMs`（自然数 `1..600000`，默认 `200` ms），只通过校验并报告为不适用，
  因为 #347 框架只记录同步调用行、不测量异步工具，即使 2.13.0 已新增可选异步工具。该框架也不测量异步受理或按任务
  种类的 job 延迟。它记录同步实测 p99，提示性 doctor 行将最新记录报告与同步目标比较；共享 runner 绝不把它们当作硬性目标。
- **CI 双轨门禁** 描述共享 runner 何时失败：粗粒度绝对上限 `perf.ciCoarseCeilingMs`（自然数 `1..600000`，默认
  `30000` ms，约为已提交主 Linux CI 采集 84 行中 276 ms 最差行的 **108 倍**；该采集来自干净 `7e321da`，类别
  `github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`，`--reps 15 --warmup 2`）加上由
  `perf.baselineRegressionTolerancePct`（自然数 `0..1000`，默认 `200` %）驱动的基线回归规则，并且**只与同一 runner
  class 的基线采集比较**。其它类别的报告是显式的跨类错误；来自另一个 OS、runner label/image 或不支持主机的墙钟计时绝不
  静默比较。容差为正时，只有 **持续性**变慢才算回归：实测 p99 **与**实测中位数 p50 都必须超过各自按对应基线统计量算出的
  余量 `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`，因此固定的 **50 ms 绝对噪声底** 仍然保护
  低于噪声水平的基线（`allowed p99 = baseline p99 + max(baseline p99 × tolerancePct / 100, 50 ms)`）。默认 200%
  下 4 ms 行允许到 54 ms（4 ms → 18 ms 通过；4 ms → 54 ms 恰好是边界并通过；4 ms → 55 ms 违规），而 400 ms 行仍
  允许到 1200 ms。噪声底只是共享 runner 上单数字毫秒调度抖动的防护，绝不是允许漂移：真正超出噪声底的跳升仍会
  违规。中位数约束存在的原因是：五个样本算出的 p99 就是行最大值，共享 runner 上单个调度打嗝（CI 实测
  `[5, 5, 362, 5, 5]` 对 28 ms 基线）否则会被判成 13 倍回归。这样的行会通过，并以具名 `[tail-spike]` 提示说明它
  被忽略，因此门禁绝不隐藏自己跳过的内容；同时推动中位数的变慢仍会失败。
  **作业内参考样本（#417）：** 框架在每一实测行之前和之后都会测一个与代码无关的极小 10 ms 计时器 workload（`referenceMs`；
  报告还记录 `calibration` 摘要）。容差为正时，若该实测参考值至少达到同一 runner class 基线参考值的文档化 1.25 倍负载阈值，
  门禁在用相对容差与 50 ms 噪声底之前，先按实测比值缩放基线 p99 和 p50（上限 8 倍）。这不是静默放宽容差：每个受影响行都会
  出现在 JSON 的 `loadAdjustments` 数组中，并以 `[runner-load]` 提示列出实测/基线参考值与生效基线，任何违规文本也带上
  该系数。绝对上限绝不缩放；代码回归不会拖慢参考 workload，因此正常负载下的持续性回归仍会失败。早于逐行参考样本的基线行
  （主 Linux CI 采集）回退到 workload 名义健康延迟 10 ms；没有真实 runner 出处的旧式合成基线保持完全静态。容差 `0` 对
  p99 保持严格的“任何增长都违规”语义，不使用噪声底也不应用负载缩放；基线 p99 为 0 而实测为正时属于无界回归。门禁绝不
  读取 `perf.syncP99TargetMs`，也**不**强制执行 300 ms 的 Phase-1 目标或 1000 ms 的同步目标：它只在匹配的 runner
  class 上检查粗粒度上限与基线回归规则。
- **异步准入** 仍由 ADR 0013 的独立门禁管理：同步 p95 > 120 秒、超过 5% 的调用接近声明截止时间、或超过 10% 的
  合并中 git 互斥锁等待 > 60 秒，并须有优化档案与独立 `fully-optimized` 裁定。这些数字不是 `perf` 键，本子任务不做
  任何异步转换。详见 [ADR 0017](../../adr/0017-latency-slos-and-perf-gate.md) 与
  [config.md](config.md#性能阈值perf348) 中的键。

### 运行方式

```powershell
# 1. 测量与已提交基线一致的有限样本配置。
node scripts/bench-tools.mjs --reps 15 --warmup 2 --json perf-report.json --md perf-report.md

# 2. 将报告与已提交基线以及粗粒度上限加基线回归规则
#    （相对容差附带 50 ms 噪声底）比较。
node scripts/perf-gate.mjs --report perf-report.json

# 3. 同样的比较，并把报告记录到标准最新路径
#    （<git-common-dir>/dsh-tower/perf-latest.json），让 doctor 行报告它。
#    只要报告带有预期的 schema/version 就会原样复制供诊断：违规运行、
#    格式错误的行以及缺少可用来源信息的报告也会被记录，doctor 提示行会
#    如实警告，绝不会报告通过。JSON 无法解析或 schema/version 不符则拒绝记录。
node scripts/perf-gate.mjs --report perf-report.json --record-latest

# 供工具使用的机器可读结果：
node scripts/perf-gate.mjs --report perf-report.json --json
```

| 参数 | 含义 |
|---|---|
| `--report <path>` | 完整报告 JSON。默认：`<state dir>/perf-latest.json`，即每个仓库的 Tower 状态路径 `<git-common-dir>/dsh-tower/perf-latest.json`。 |
| `--reports <paths>` | 确定性模式（#417，R467 接入生产 CLI）：两个或更多独立实测的真实报告文件，可重复 `--reports <path>` 或用逗号分隔。每个文件都由同一个生产门禁、匹配的同类基线、阈值与豁免评估。命令打印/返回 `stable-pass`、`stable-fail` 或 `flipped` 摘要，包含逐次判定、错误、违规与 `determinism.flips`，仅当所有独立运行都通过时退出 `0`，稳定失败或判定翻转时退出 `1`，用法错误（少于两个路径、重复路径，或与 `--report`/`--record-latest` 合用）退出 `2`。它本身绝不运行基准，也不能与 `--record-latest` 合用。 |
| `--baseline <path>` | #347/#417 基线 v2 格式（带 runner class 采集）的基线文件。默认：`scripts/perf-baseline.json`。 |
| `--waiver <id>` | 按 id 引用一条豁免记录；可重复或用逗号分隔（`--waiver W-1,W-2`）。不带该参数时任何豁免都不压制违规。 |
| `--waivers <path>` | 豁免记录文件。默认：`scripts/perf-waivers.json`。 |
| `--record-latest` | 报告解析为带预期报告 schema 与版本的 JSON 对象后，将其原样复制到 `<state dir>/perf-latest.json`（必要时创建状态目录）。违规运行也会被记录，让 doctor 行如实警告；格式错误的行或缺少/不可用来源信息的报告也会被复制，但 doctor 行只如实给出 `warn`，绝不报告通过。绝不改写输入报告。 |
| `--json` | 打印机器可读判定结果，而不是 `perf gate:` 摘要行。 |
| `--help` | 打印用法。 |

退出码：所有行通过或每个违规都被已引用的有效豁免覆盖时为 `0`；存在失败违规或无效输入（报告、基线或豁免文件缺失/
格式错误，引用了未知/已过期/格式错误的豁免，行或测量配置不匹配）时为 `1`；未知参数或通配符豁免 id 等用法错误为 `2`。
门禁从 schema 默认值与（存在时的）仓库层 `<state dir>/config.json` 叠加解析阈值（`resolveTowerConfig`）；
无效的仓库层是显式错误，绝不静默回退默认值。门禁自身从不运行基准。

### 门禁规则

- **绝对上限：** 实测 p99 > `perf.ciCoarseCeilingMs` 时以 `[absolute-ceiling]` 失败，并给出工具、视图（如有）、
  fixture、variant、实测 p99、上限与基线 p99。
- **基线回归：** `perf.baselineRegressionTolerancePct` 大于 `0` 时，只有**持续性**变慢才以 `[baseline-regression]`
  失败：实测 p99 **与**实测中位数 p50 都必须超过 `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`，
  其中基线统计量各取对应值。相对分支用交叉相乘比较，精确百分比边界不会因浮点舍入被判成违规；噪声底分支按整数毫秒
  差值与 `NOISE_FLOOR_MS`（50 ms）比较，因此在两个统计量上都是 4 ms → 54 ms 通过、4 ms → 55 ms 违规。失败信息给出
  该行、实测与基线 p99、容差、计算出的回归百分比、生效的噪声底、允许 p99，以及同样四个中位数字段（例如
  `measured p99=700ms, baseline p99=400ms, tolerance=30%, regression=75%, noise floor=50ms, allowed p99=520ms,
  measured p50=690ms, baseline p50=395ms, allowed p50=513ms`）。噪声底只是低于噪声水平的基线的防护；真正超出底线的
  跳升仍违规，且它绝不放宽大基线的相对余量。若某行 p99 超限而中位数仍在余量内，它会通过并被具名报告为被忽略的
  `[tail-spike]` 提示，因为五个样本算出的 p99 就是行最大值，单个共享 runner 打嗝属于噪声而非漂移。
  `perf.baselineRegressionTolerancePct: 0` 保持严格语义：超过基线 p99 的任何增长都违规，噪声底不生效，也不应用中位数
  约束与负载缩放。基线 p99 为 0 而实测 p99 为正时属于无界回归。容差为正时，实测作业内参考值若至少达到同一 runner class
  基线参考值的 1.25 倍，会显式缩放基线 p99 和 p50 并报告 `[runner-load]`/`loadAdjustments`；绝对上限绝不缩放。#347
  框架仍是测量预言机。
- **Runner class 出处：** 报告的 `meta.runner`（或行标签）指向一个 runner class；只有基线中精确匹配该 class 的采集才
  会被比较。没有 runner class 出处的报告、行之间混合类别或与 `meta.runner` 不一致的报告、基线采集里找不到的报告类别，
  以及缺少或与所属采集不一致的 `runnerClass` 行/采集，都是显式错误。跨类错误不会对外来计时做任何违规比较；门禁打印
  `perf gate: provenance — ...` 行命名双方（记录到的 label、image、Node、CPU/load 上下文），并注明
  `no cross-class comparison applied`；同类运行注明 `same-class comparison`。
- **两类独立：** 每一行都独立评估两类违规，因此同一行可同时带有两类。只比较 `rows`（调用 SLO 行）；`blocking` 为空，并按契约留在调用 SLO 之外。
- **显式错误，绝不静默通过：** 报告必须是 schema `dsh-tower.bench-tools.report` v1、`rows` 非空且每行 `stats.p99`
  为数值；基线必须能解析为带 runner 出处且每次采集只有一个一致 runner class 的
  `dsh-tower.bench-tools.baseline` v2。重复行、报告中有同类基线没有的行、基线中有报告没有的行、报告测量参数
  （`repetitions`、`warmup`、`slowDiskDelayMs`、fixture 集合）与**匹配采集**的基线测量不一致、主采集或任一附加采集缺失/
  格式错误的 measurement、混合主机的行、缺少 runner 出处以及跨类报告，全部是错误。通过时输出一行 `perf gate: PASS`，包含行数、同一 runner class、阈值（上限、相对容差以及正容差时的
  基线噪声底）、显式缩放负载的行数（若有）、豁免数、被忽略的 tail-spike 数与最慢实测 p99；下一行是 provenance 行。
  `--json` 同时暴露 `reportRunner`、`baselineRunner`、`baselineRunnerClasses`、`loadAdjustments` 与
  `sameRunnerClass`。

### 豁免记录

豁免是提交到仓库的记录，[`scripts/perf-waivers.json`](../../../scripts/perf-waivers.json) 默认为空，schema 为
`dsh-tower.perf-waivers` v1：

```json
{
  "schema": "dsh-tower.perf-waivers",
  "version": 1,
  "waivers": [
    {
      "id": "W-2026-001",
      "owner": "tower-maintainer",
      "date": "2026-12-17",
      "expires": "2027-01-31",
      "reason": "tracked catastrophic regression in the doctor view; optimization mission owns the fix",
      "issue": "#272",
      "ref": "docs/adr/0017-latency-slos-and-perf-gate.md",
      "scope": {
        "tool": "tower_script",
        "view": "doctor",
        "fixture": "many-worktree",
        "variant": "default",
        "breach": "absolute-ceiling"
      }
    }
  ]
}
```

- 豁免必须由门禁调用**显式引用**（`--waiver W-2026-001`），且必须存在于指定豁免文件中。未被引用的记录只会被计数
  并忽略，绝不压制任何违规。
- `id`、`owner`、`reason` 与精确的 `scope`（`tool`、`view`——无视图工具为 `null`——`fixture`、`variant`、`breach`）
  都是必填字面量。`date` 是授予日期，`expires` 是最后有效日（均为真实 `YYYY-MM-DD` 日期，且 `expires` 不早于
  `date`）；门禁按当前 UTC 日期比较，到期日当天仍然有效。`issue` 与 `ref` 是可选出处字符串。
- `breach` 只能是 `absolute-ceiling` 或 `baseline-regression`。一条豁免只压制精确的那一行与那一类违规：同一行的另一类
  违规以及其他所有行仍然失败，必须分别豁免。
- 任何 `*` 或 `?` 通配符、空白或一刀切的 scope、缺少 owner/reason/id、非法日期、到期日早于授予日或未知字段都被判为
  格式错误。不支持一刀切规则，也不存在“忽略全部”参数或自动豁免。
- 引用未知 id、格式错误记录或已过期记录是显式错误，且不压制任何违规。未给 `--waiver` id 时，门禁从不查看豁免。

### Doctor 行与最新报告

`host/doctor-perf.js` 为 `tower_script` 内的 `tower.repo.doctor({})` 增加提示性的 `perf-latency` 行。它只读取
`<git-common-dir>/dsh-tower/perf-latest.json`（即 `tower.paths.dir` 下与 `state.json` 同级的 `perf-latest.json`），
最多读取 512 KiB，只读且不获取状态锁。缺失、空文件、非文件、超过上限或格式错误的报告都会如实给出 `warn` 并说明
`no benchmark result recorded yet`；有效运行会给出记录的源码 tip 与时间、`perf.syncP99TargetMs` 是通过还是**警告**
（最多列出三个最差违规行：工具或工具/视图、fixture、variant、实测 p99 与目标，以及其余违规行数量）、说明
`perf.asyncAcceptanceP99TargetMs` 不适用（只测同步的框架不测量异步工具），并给出报告路径。detail 限制在 600 字符以内，action 在 400 字符以内。
该行仅作提示：状态只会是 `pass` 或 `warn`，绝不会是 `fail`，因此不能改变 doctor 的 `ok`。用
`node scripts/perf-gate.mjs --report <report.json> --record-latest` 记录一次运行；框架把报告写到传给 `--json` 的路径，
门禁再把带有预期 schema 与版本的报告复制到标准最新路径（违规运行也会被复制，让 doctor 行如实警告；格式错误的
报告在那里绝不会成为通过）。

### CI 接线

[`.github/workflows/test.yml`](../../../.github/workflows/test.yml) 有独立的 `perf` 任务（上下文 `perf`，
`ubuntu-latest`，Node 24.9，`timeout-minutes: 45`，`cache: npm`）。它不属于四个必需的 canonical 上下文，也不在
`npm run check` 与 `npm test` 中运行。自 #417 起该任务用任务级 `DSH_PERF_RUNNER_LABEL: ubuntu-latest` 声明 runner
类别；框架把它与 GitHub 托管 image（`ImageOS`/`ImageVersion`）、OS、架构和 Node 主版本组合，使报告类别匹配已提交的
主采集（`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`），而不是静默地与外来主机比较。每次 push、pull
request 与定时/手动运行都会执行 `npm ci`、有界基准
（`node scripts/bench-tools.mjs --reps 15 --warmup 2 --json "$RUNNER_TEMP/perf-report.json" ...`），随后运行门禁
（`node scripts/perf-gate.mjs --report "$RUNNER_TEMP/perf-report.json" --record-latest`）。豁免 id 只能通过显式引用的仓库变量
`PERF_WAIVER_IDS`（逗号分隔，默认空）传入，该步骤将其转换为 `--waiver <id>` 参数；不存在自动豁免。定时与手动运行
中，只有在有界基准与门禁都成功后才还会以框架默认值（15 次重复、2 次预热）记录一份精度报告；该步骤没有
`always()` 条件，前面的步骤失败时它会被跳过。该报告仅用于提示性跟踪；没有任何门禁读取它，push/PR 运行保持
与已提交基线匹配的有限样本。报告以 `perf-reports` artifact 上传并保留 7 天。共享 runner 任务只执行粗粒度上限加
基线回归门禁，绝不提及或断言 `perf.syncP99TargetMs`。夜间失败报告器同样监视 `perf`。`scripts/check-workflow.mjs`
与 `tests/workflow-contract.test.mjs` 钉住任务存在、步骤顺序、测量参数、显式豁免变量、记录到的 runner 类别
（`runs-on: ubuntu-latest` 加 `DSH_PERF_RUNNER_LABEL: ubuntu-latest`）、不得在任务中硬编码阈值覆盖，以及基准/门禁不得
出现在 `npm run check` 或 canonical 腿中；`evaluatePackageWire` 拒绝将重基准或门禁加入 `check`/`test`。

### 确定性测试

`tests/perf-config.test.mjs` 钉住 perf 默认值、类型/边界拒绝、组件分类与生成参考覆盖；`tests/perf-gate.test.mjs`
用合成报告、基线与豁免以及显式 `today` 驱动纯门禁（绝对、相对、双类、边界、豁免范围/匹配、未引用/未知/过期/
格式错误/一刀切记录、缺失或不匹配行、参数漂移、格式错误输入），并针对已提交基线做 CLI 往返；`tests/perf-runner-class.test.mjs`
（#417）钉住 Linux/Windows/macOS 输入上的可移植 runner class 推导、逐行基线出处与混合主机拒绝（含真实临时 Git 的 CLI
往返）、仅同类比较、注入的持续性回归在每个主机类别上都失败、参考负载缩放显式报告且不隐藏大回归也不缩放上限、
逐采集 measurement 保留/校验与匹配类别的参数检查，以及已提交采集的一致性。它的 R467 生产集成测试在真实临时 Git 仓库里
写出真实报告 JSON，并启动生产 `scripts/perf-gate.mjs --reports ...` CLI：一次通过与一次失败报告产生被检测的 PASS/FAIL
翻转、非零退出并发布 `stable/flipped/verdicts/runs` 输出；两次通过报告得到 `stable-pass`（退出 0）；两次失败报告得到
`stable-fail`（退出 1，不当作翻转）；用法错误退出 2。纯 `checkVerdictDeterminism` 校准 workload 用例保留为补充单元覆盖；
这些测试只用假定时器/注入上下文，不断言墙钟延迟。`tests/doctor-perf.test.mjs` 覆盖缺失、格式错误、超大、通过与
违规运行、有界输出、runner class 出处展示和仅作提示的行为；`tests/workflow-contract.test.mjs` 覆盖 CI 任务，包括删除
或更改 perf 任务 runner 类别的篡改测试。

## 信任边界

发现命令是仓库控制的代码。`tests.allowPackageDiscovery:false` 会禁用 package 块；CI 或策略 profile
在克隆不受信任仓库时应设置它。命令以与 DSH 相同的 OS 权限、在 mission worktree 中运行，Tower 不会
为它增加网络访问。输出上限为 `tests.maxBytes`（默认 16 MiB），一整轮 discovery 受 `tests.timeoutMs`
（默认 60 秒）限制；超出预算的运行 fail closed。
