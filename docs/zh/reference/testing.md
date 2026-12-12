# 测试、发现与证据

[English](../../reference/testing.md) | **简体中文**

Tower 2.1 可以执行仓库声明的测试发现，并把结果变成持久的完成证据。发现是**按配置选择性启用**的：
worktree 没有 `package.json.tower.testDiscovery` 块时，行为与之前完全一致。

## 受支持的运行环境

Tower 只发布一条支持基线：Node.js 24.9+ 与 DeepSeek Harness `0.2.2-rc.5`（host 的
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

## 信任边界

发现命令是仓库控制的代码。`tests.allowPackageDiscovery:false` 会禁用 package 块；CI 或策略 profile
在克隆不受信任仓库时应设置它。命令以与 DSH 相同的 OS 权限、在 mission worktree 中运行，Tower 不会
为它增加网络访问。输出上限为 `tests.maxBytes`（默认 16 MiB），一整轮 discovery 受 `tests.timeoutMs`
（默认 60 秒）限制；超出预算的运行 fail closed。
