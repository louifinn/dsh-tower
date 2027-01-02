# Doctor

[English](../../reference/doctor.md) | **简体中文**

在 `tower_script` 内调用 `tower.repo.doctor({})` 是只读的。它从不获取 state 锁、写状态或改动 Git。它返回：

<!-- tower-surface-sample: sample activity-log counters from a doctor run, not surface measurements -->
```json
{
  "ok": true,
  "checks": [
    { "id": "git", "status": "pass", "detail": "git version 2.55.0" },
    { "id": "state", "status": "pass", "detail": ".../state.json revision 7" },
    { "id": "workspace-identity", "status": "pass", "detail": "session cwd D:/repo matches state repoRoot D:/repo and commonDir D:/repo/.git" },
    { "id": "activity-log", "status": "pass", "detail": "activity.jsonl 1024 B live + 2 rotated segment(s) 8192 B (cap 4194304 B, retention 5)" },
    { "id": "ralph-stance", "status": "pass", "detail": "no live Ralph loop in this repository" },
    { "id": "foreign-capabilities", "status": "pass", "detail": "no non-Tower capability is available; 4 known types checked" }
  ],
  "stateLock": {
    "held": true,
    "pid": 4242,
    "startedAt": 1761280000000,
    "at": 1761280120000,
    "alive": true,
    "ageMs": 121000,
    "heartbeatAgeMs": 1000,
    "staleAfterMs": 3000,
    "stale": false
  },
  "gitLock": {
    "held": true,
    "pid": 4242,
    "phase": "merge",
    "heldMs": 92000
  },
  "ownership": {
    "owner": "session-abc",
    "caller": null,
    "sameOwner": false,
    "ownerMode": "off",
    "modeStoreStatus": "ok",
    "modeStoreFile": "D:/home/tower-mode/modes.json",
    "modeStoreError": null,
    "ownerLock": false,
    "foreignLock": false,
    "liveRoster": [],
    "unreadMessages": 0,
    "orphanLock": false,
    "blockers": [],
    "takeoverAvailable": true
  },
  "archive": {
    "missions": 3,
    "archivedMissions": 12,
    "stateBytes": 48211,
    "archiveBytes": 190244,
    "years": [2026],
    "files": 2,
    "unreadable": [],
    "policy": { "enabled": true, "afterDays": 30, "maxMissions": 100 }
  },
  "environmentContract": {
    "platform": "win32",
    "gitVersion": "git version 2.55.0",
    "repoRoot": "D:/repo",
    "commonDir": "D:/repo/.git",
    "stateDir": "D:/repo/.git/dsh-tower",
    "caseInsensitive": true,
    "comparisonMode": "case-insensitive",
    "ralphLoop": {
      "scopedRounds": 0,
      "liveScopedRounds": 0,
      "processRuns": 0,
      "detail": null
    }
  }
}
```

`stateLock`（以及 `state-lock` 检查）报告锁的年龄（`ageMs`，从记录的 `since` 起算）与心跳新鲜度
（`heartbeatAgeMs`，从最后一次 `at` 起算），并对照过期窗口（`staleAfterMs = 3 × 1000 ms`）。
PID 存活并不等于写者存活：停止心跳的持有者会报告 `stale: true`，但“存活但静默”的持有者
**绝不会被自动回收**。只有 PID 被证实已死亡的锁才会由下一次 mutation 原子回收。要回收
“存活但静默”的锁，需要操作者确认进程已消失，并运行
在 `tower_script` 内调用 `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })`；该操作会把锁记录
移到备份，而不是删除它。这样无需手工读取 `state.lock` 就能诊断 PID 被复用的情况。

`commitLock`（以及 `commit-lock` 检查）报告短命的 state 提交互斥 `state.commit.lock`：
`{held, unreadable, path, error, bytes, mtime, mtimeMs, pid, token, at, alive, ageMs,
heartbeatAgeMs, staleAfterMs, stale}`。该互斥只围住一次 serialize→rename→read-back 窗口，因此比其进程活得更久的记录就是遗留栅栏，之后每次 state 写入都会以 `state-commit-busy` 失败。已死亡持有者由下一次 mutation 原子回收；存活但静默的持有者绝不会被自动回收。自 #459 起，零字节或截断的记录（字节根本不是 JSON 锁对象）会在下一次 state mutation（包括通过 `tower.repo.init` 进行的首次写入）时自动回收，前提是 Tower 能证明前一个写者已经消失：该 mutation 在磁盘上持有携带自己 token 与 PID 的新鲜 state 锁记录（固定锁顺序使提交持有者必然同时持有 state 锁）、撕裂字节中可恢复出的 PID 没有指向存活进程、且记录的墙钟 mtime 已超过 5000 ms 撕裂宽限期并早于该 state 锁的获取时间。坏字节会被重命名为唯一的数字 `.recovered-<timestamp><tick>` 备份（绝不删除），并追加一条操作者可见的 `type:"lock-recovered"` 活动行，记录 `lockPath`、`backup`、`bytes`、`mtime`、`pid` 与证明。该活动行以备份旁的待写入意图与移动一同持久化：若追加失败，mutation 会以 `state-io-failed` 失败关闭（`details.reason:"commit-lock-recovery-audit-pending"`，给出备份与待写入意图路径），下一次 state mutation 在提交任何内容之前会先追加这条待写入的行。存活持有者、没有可证明 PID 的可解析记录、尚新鲜的撕裂记录、以及在本会话取得 state 锁之后产生的任何记录，都绝不会被自动回收。确认写者已消失（或已停止）后，在 `tower_script` 内调用 `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })`；记录会被重命名为同类备份（recover 输出中的 `commitBackup`），绝不删除。不可读互斥（崩溃留下的 JSON 记录前缀）会报告 `unreadable: true` 及其 `error`、`bytes` 与 `mtime`，检查为 `warn` 而非 `pass`：证明不可用时它仍是每次写入都失败的一道栅栏。不带 `force` 的显式恢复会以 `state-commit-lock-unreadable` 拒绝，并给出路径、字节数、mtime 与该确切恢复调用；带 `force` 时原始字节被重命名为同类备份。普通 `state-commit-busy` 失败同样携带 `lockPath`/`bytes`/`mtime` 事实、作为 `details.recovery` 并在 `nextAction` 中给出的确切恢复调用，以及自动恢复拒绝的原因（`details.autoRecovery.reason`，如 `torn-fresh`、`not-torn`、`holder-alive` 或 `no-state-lock-proof`）。doctor 只报告该记录，绝不清理它。清理互斥不会削弱写者栅栏：每次提交仍在重命名前校验 state 锁 token 与确切的 `state.json` 字节，并在之后按 revision 分类落地文档，因此输掉竞态的旧写者会 fail closed，而不会覆盖后继者的文档。

`base`（以及 `base` 检查，#249）单独报告记录下来的 base 锚点与 base 分支。`state.base` 仍能解析成本地分支时
为 `pass`，并给出该提交。分支已删除、但记录的 `state.baseCommit`（或 tag/origin 引用）仍能解析时为 `warn`，
详情会指出缺失的 `refs/heads/<base>`、幸存下来的锚点提交，以及可直接执行的补救命令：
`git branch <base> <commit>`，然后 在 `tower_script` 内调用 `tower.repo.init({ base: "<base>", reanchor: true })`。对于仍能基于锚点完成
merge 的仓库，它绝不会判为 `fail`：发布分支被删除并不等于仓库已死。两者都无法解析时不添加 `base` 行，
因为 merge/provision 闸门已经会用同样的重建步骤阻止操作——doctor 不重复报告同一个失败。

`ownership`（以及 `tower-owner`/`workspace-lock` 检查）与 在 `tower_script` 内调用 `tower.repo.status({})` 返回同一个只读所有权快照；
state 或所有权事实无法读取时为 `null`。字段包括 `owner`、`caller`、`sameOwner`、`ownerMode`、
`modeStoreStatus`、`modeStoreFile`、`modeStoreError`、`ownerLock`、`foreignLock`、`liveRoster`、
`unreadMessages`、`orphanLock`、`blockers` 与 `takeoverAvailable`。`modeStoreStatus` 为
`missing`、`ok` 或 `corrupt`。为 `corrupt` 时，`ownerMode` 是 `unknown`（绝不会是 `off`），
`blockers` 的第一项为 `mode-store-corrupt` 并附带修复动作，`takeoverAvailable` 为 `false`：
takeover 会 fail closed，而不会把不可读的模式存储误判为属主不活动。doctor 与 status 通过
这个字段保持一致。

`workspace-lock` 检查报告 `free`、`held by <session-id>`（记录的 heartbeat 较旧时附带 ` (stale)`）、
`unreadable or corrupt`，或无法检查该锁。活跃持有者绝不会被自动降级：过期锁是 `warn`，修复手段是
一次记录理由的 takeover。这把锁也不会把完整拒绝清单转嫁给其他会话——仅因它被阻塞的会话保留会话
本地工具；见 [deny.md](deny.md#适用范围tower-模式与外部-workspace-锁238) 与
[tools.md](tools.md#workspace-锁)。

`workspace-identity` 检查（#274）是只读的，核对调用会话的规范化 cwd、已加载状态的 `repoRoot`、
其 `commonDir`，以及生效中的 workspace 锁绑定（若存在）是否指向同一个 Tower 仓库。一致时为
`pass` 并列出规范化路径；直接只读嵌入调用方没有会话 cwd，或 Tower 状态尚未加载时为 `warn`，绝不
伪造通过；当 cwd 缺失、是子目录、linked worktree、非 Git 或损坏的仓库，或者 `state.repoRoot`、
`state.commonDir`、锁的 `commonDir` 不一致时为 `fail`，并列出当前与所需路径以及可执行的补救动作。
这里的 `repoRoot` 指已存储的状态字段；自 3.0.0 起显式 `repoRoot` 工具输入参数已移除（#277），因此 doctor
绝不读取调用方的仓库参数。补救动作会指出所需的会话 cwd（锁绑定过期时还会给出 `/tower off`）。doctor 绝不改写状态、锁或 Git，
并且有意不检查缺失的授权记录：在 #275 之前创建的旧仓库绝不会被提示。经人类授权的 `git init` 记录是
可选顶层 `state.authorization`（schema v5），通过现有的 `tower/init` 结果/事件与一条 init 活动行审计
（[ADR 0029](../../adr/0029-human-authorized-auto-git-init.md)）。

`model-routing` 检查（#359，ADR 0027）只读诊断 profile 模型池与路由面。以下情况报告 `fail` 并给出可执行补救：无效的 `spawn.models`/`spawn.defaults`/`spawn.followMain`/`spawn.rule`/`spawn.agentCanEditRule` 形状或悬空别名（包括被篡改的已解析配置）；原始 profile 中仍存在已移除的 2.x `spawn.workerModel`、`spawn.reviewerModel` 或 `spawn.surveyModel` 键（错误点名替代的 `spawn.models` + `spawn.defaults.<slot>`）；Host `subagentModelSelection` 启用且允许列表非空时，某池别名的 provider/model 不在实时 `allowedRoutes()` 集合内（点名别名、路由、允许路由与补救；绝不读取或使用 Host `defaultModel`）。`pass` 摘要别名数量/名称、worker/reviewer/survey 默认值、`followMain`、启用规则长度、`agentCanEditRule`、Host 允许路由策略与目录列出的路由数。`ctx.llm` 目录探测是尽力而为的提示：目录不可用、模型未列出或目录出错只给 `warn`，并明确保持 spawn 为权威，因为适配器可能接受未列出的 id。真正缺失的 Host 选择服务不可用时如实报告策略不可用，绝不伪造通过或失败；但已存在的服务若实时 `allowedRoutes()` 抛错（rc.4 对启用的空/格式错误/重复 `allowedModels` 抛 `INVALID_MODEL_SELECTION_SETTINGS`）或暴露格式错误/空/重复的路由列表，则 doctor 以稳定错误码 `model-selection-invalid` 报告 **fail**，点名无效的 Host 子代理模型选择配置，并给出修复 `allowedModels` 或关闭启用模型选择的补救；绝不把它当作不受限。该行不写状态、配置或活动，也绝不读取 `defaultModel`/`defaultRoute()`。

`gitLock`（以及 `git-lock` 检查）报告仓库级 git 互斥锁：被 merge/rebase/init/teardown/provision 持有时为
`{held, pid, phase, heldMs}`，空闲时为 `{held: false}`。merge 可以合法持有到配置的 merge 超时（默认 15 分钟），
因此“被持有”是 `warn` 而不是失败；持有者的阶段与时长让卡住的控制塔可被诊断。在 `tower_script` 内调用 `tower.repo.status({})` 返回同一个
`gitLock` 对象。

`lock-holds` 检查读取 `dsh-tower/lock-holds.jsonl` 最新的有界采样窗口（在采样的 64 KiB 尾部内最多
200 条 state 锁持有记录，跨轮转分段从新到旧读取），并报告
`N state sample(s): p50 <ms>, p95 <ms> in sampled last ...`。锁释放时写出的每条持有记录都包含
`at`、`ms`、`pid`、`op` 与 `phase`：`op` 是持有该锁的操作（调用方显式的 tool 选项，否则取环境
tool 帧，两者都没有时如实记为 `unknown`）；state 锁的 `phase` 取调用方的 phase 选项，缺省为
`state`。git 互斥锁的持有记录同样带有 `op`，并保留原有的 `kind`、`phase`、`budgetMs` 与
`waitedMs` 字段，但不计入 state 锁的百分位。

当 p95 可以归因时，该行会点名持有 p95 最坏情况的操作，例如
`; p95 22463ms held by tower.repo.teardown (mutate) across 12 samples`。归因规则是确定性的：p95 尾部
是采样中所有延迟大于或等于 p95 的 state 锁持有记录；延迟恰好等于 p95 的每条记录必须带有同一个
操作标签，并且该操作必须拥有 p95 尾部中至少一半的记录。句中的计数是该操作在采样窗口内全部
state 锁持有记录数；括号中的 phase 取自 p95 那条记录。若没有操作同时满足这两个条件，该行改写
`; no single operation dominates`。归因功能之前写出的旧记录没有 `op`（或为 `unknown`），doctor
绝不猜测：若 p95 记录全部没有标签，该行写
`p95 <ms> is unlabelled (legacy or unknown holder: no operation was recorded)`；带标签与不带标签
的记录在 p95 处打平则写 no single operation dominates。原始 JSONL 记录除新增的 `op`/`phase`
字段外保持不变，仍可直接读取以进一步排查。原有告警仍适用：轮转被禁用、活动日志超过上限的两倍，
或 p95 超过 1000 ms。

`board` 报告 `MISSIONS.md` 位置（`docs.boardLocation`）以及 `tower-board` 组件行是否挂载。该行关闭时
检查为 `warn`，说明看板不会被写出（已有看板会变陈旧）并指出该行名；所有状态工具与门禁仍然工作。

`archive` 报告终态任务归档：活跃 `missions`、`archivedMissions` 与 `stateBytes`，归档目录的
`archiveBytes`/`years`/`files`，每条 `unreadable` 诊断，以及调优字段 `policy`（`afterDays`、
`maxMissions`）。`policy.enabled` 反映 `tower-archive` 组件行，而不是配置键：该行关闭时策略行说明
归档被组件禁用，终态任务留在热状态，`state.json` 持续增长。归档目录不存在是健康的空归档
（`archive` 检查为 `pass`）；截断的 index/year 文件是
`warn` 并附带诊断，且归档会暂停而不是覆盖它——归档不可读期间没有数据会丢失，符合条件的 mission 仍留在
`state.json`。

检查覆盖：git 可用性、仓库身份、state schema/加载、仓库配置是否存在、worker/reviewer preset 名称、
subagents 与 HMR 服务、workspace 锁持有者/是否过期、实时 roster、worktree 是否存在/归属/是否脏、
test-discovery 策略、完成报告大小、归档健康度、旧版快照、batch 与租约。被 `tower.repo.teardown` 正常清理的 mission worktree 会被
跳过（检查中会注明已移除数量），不会被误报为 missing。仍持有 worktree 且没有实时 roster 行的终态 mission 会得到
`N terminal mission worktree(s) awaiting teardown; in tower_script, run tower.repo.teardown({ dryRun: true }) to preview, then tower.repo.teardown({}) to remove them` 提示，action 给出同一当前 3.0 调用路径（在 `tower_script` 内先预览，再去掉 `dryRun` 执行真正的 teardown）；doctor 不会自动移除 worktree，
也没有自动 teardown 策略或配置键。`warn` 是提示；`fail` 表示仓库在 spawn/merge 前需要

`caseInsensitive` 是 `tower.repo.init` 在检出目录所在文件系统上一次性探测的结果；`null` 表示“尚未探测”，
此时 `case-mode` 检查为 `warn`。`comparisonMode` 是 scope 匹配实际使用的比较方式：
`case-insensitive` 会折叠双方大小写，`case-sensitive` 则保持逐字节精确。doctor 从不执行探测（探测会
创建临时文件，只读调用不能写入）；在没有可用写权限的检出上在 `tower_script` 内运行 `tower.repo.init({})` 会记录该模式，在此之前
使用安全的 `case-sensitive` 默认值。

`environmentContract.ralphLoop`（以及 `ralph-stance` 检查）把活跃的 Ralph 循环报告为环境事实：
本仓库有一个进行中的循环，Tower 无法与之共同持有它（见
[ADR 0010](../../adr/0010-tower-ralph-mutual-exclusion.md)）。round 按其父会话的 cwd 归属到本检出
（`scopedRounds`、`liveScopedRounds`）；第一方 workflow run 不携带 cwd，因此 `processRuns`
按进程计数，且仅当尚无 round 匹配到本仓库时才据此告警。`warn` 的 action 会说明
`mode.ralphPolicy` 的两种结果；循环本身不由 doctor 停止。

检查覆盖：git 可用性、仓库身份、state schema/加载、已探测的大小写模式、仓库配置是否存在、
worker/reviewer preset 名称、subagents 与 HMR 服务、state 锁年龄/心跳、workspace 锁持有者/是否过期、实时 roster（统计存活行数；带四向判定——`live`、`quiet`、`gone`、`unknown`——的 `liveness` 对象由 `roster` 视图与单 agent `status` 视图逐行携带，因此“在工作但无法观测”的子代理在那里不会被误判为死亡）、
worktree 是否存在/归属/是否脏、test-discovery 策略、旧版快照、batch、租约，以及可编排代理或落地变更的非 Tower 能力姿态。被 `tower.repo.teardown`
正常清理的 mission worktree 会被跳过（检查中会注明已移除数量），不会被误报为 missing。仍持有 worktree 且没有实时
roster 行的终态 mission 会得到 `N terminal mission worktree(s) awaiting teardown; in tower_script, run tower.repo.teardown({ dryRun: true }) to preview, then tower.repo.teardown({}) to remove them` 提示，
action 指向在 `tower_script` 内用 `tower.repo.teardown({ dryRun: true })` 预览、再用 `tower.repo.teardown({})` 移除；
doctor 不会自动移除 worktree，也没有自动 teardown 策略或配置键。`warn` 是提示；`fail` 表示仓库在 spawn/merge 前需要
处理。state 加载失败会作为失败的检查报告而不是抛出，因此 doctor 在损坏的仓库上仍然有用。

没有报告就结束的子代理记录在尝试账本（`state.attempts`）里，doctor 以两个检查读取它（#265、#287/R248）。`dead-attempts` 覆盖意外死亡（`crash`、`timeout`、`quota`、`provider`）：最近 24 小时内的结束，如果其 mission 上仍没有替代 roster 行，且 mission 没有移动（仍为 `active`，`updatedAt` 不晚于结束时间），会得到 `warn`——detail 点名 roster 名称、mission、死因、attempt id 与时间，action 给出补救：在 `tower_script` 内用 `tower.agent.spawn` 生成替代 worker，或用 `tower.mission.update` 关闭 mission。`stopped-attempts` 对普通结束（`report`、`cancelled`、`interrupted`）应用相同的窗口、替代与移动过滤，但说的是该尝试“ended without completing the mission”，而不称其为死亡：一个报告过但没有完成 mission 的子代理仍需要替代者或关闭 mission，但它并没有消失。mission 已移动、同一 mission 上出现更新的 roster 行、或结束早于窗口时为 `pass`。仍是 `state:"started"` 的尝试意味着结束尚未被分类：死因暂时不可观测（`unknown`），或进程在尝试写入与激活记录之间死亡。doctor 在这里刻意不猜测：它不关闭任何尝试、不写死亡消息，也不把 started 记录当成故障。下一次权威 watchdog 观测（`spawn.staleMs` 背后的目录巡检）会解析它；在那之前，诚实的解读是“尚未记录”，绝不是“没有死亡”。见 [tools.md](tools.md#尝试账本每一次死亡都有死因)。

`observation` 行读取上一轮 roster-watchdog 扫描的计数器（#286）：时长、读取的父目录数、其中超时的数量、
监听的仓库数，以及最后一次跳过原因——仅在该轮并非健康时渲染（`ok` 不是跳过，因此健康的一轮不显示跳过行）。发生超时的一轮是 `warn`，绝不是健康的 `pass`：detail 说明超时的一轮
没有确认任何缺失、也没有写入任何内容，action 给出有界读取的补救——当某一行的父目录持续不可读时，使用 adopt
的 `retireUnreadable` 操作者确认。`no roster-watchdog tick has completed in this process yet` 属于
`pass`，因为尚未存在的计数器不是故障；下一次轮询会填入它。该行按设计是进程内的：重启后从“没有扫描”开始，
doctor 自己从不启动扫描。

`catalog-observations` 行（#239）是有界读取的姊妹行：它读取被检查仓库自己的 watchdog 记录——上一轮
（读取的父目录数、超时父目录数、未完成父目录数、失败读取数、最后一次跳过原因）以及该仓库累计的
完成/跳过/挂起计数。判定跟随该仓库最近完成的一轮：跳过、超时、失败或留下未读父目录的一轮是 `warn`，
同一仓库的下一次干净轮次会清除它，而累计数字仍留在明细里。计数器按解析后的仓库根目录区分，因此一个
检出中变差的轮次不会给另一个检出带来警告；被拒绝的一次节拍不属于任何仓库，只作为进程级明细出现。
该行仅警告：健康状态不能取决于远端目录是否回答，未读的目录永远不会被报成缺失。

`findings` 行（#343）是仅警告的陈旧账本提示。它覆盖仍为 `open` 或 `triaged` 的 high/critical
finding，且满足以下任一条件：被已合并 mission 的 `resolves` 列表（或持久化的 `resolvedFindings` 回执）
声明修复却仍未关闭——历史不一致数据；或者过旧——超过 14 天没有更新，从 `updatedAt` 起算并回退到 `at`。
detail 最多点名五条 finding，给出 severity、status、原因（`claimed by merged M…` 或 `stale Nd`）以及阈值；
没有任何条目符合时为 `pass`，且绝不会是 `fail`，因此健康状态与合并结果不依赖它。它的 action 给出回填途径：
在 `tower_script` 内调用 `tower.finding.update({ id, status: "fixed", fixCommit, resolvedBy })`。由尚未合并的 mission 声明的
finding 不会被该 mission 认领为 claimed；其声明保持 pending，直到 `tower.mission.merge`（在 `tower_script` 内）。见
[tools.md](tools.md#合并时闭合-finding343)。

没有任何 state 记录持有的 git 登记由独立的 `worktrees-orphans` 检查报告（#185）：发现时 `warn`
并给出数量与处置方式（在 `tower_script` 内先用 `tower.repo.teardown({ orphans: true, dryRun: true })` 预览，再去掉 `dryRun` 重复以执行清扫），为零时 `pass` 且 detail 为
`no unrecorded worktrees`。该检查把干净检出（可移除）、脏检出（保留）和目录已消失的登记（可
prune）分开，自身从不移除任何东西；只有显式的 `orphans: true` 选项会移除，且只处理 worktree root 内的
干净路径。主检出、所有被 state 引用的路径（mission worktree、sandbox、review checkout）以及 root
之外的路径都是硬性排除，因此一个检出可以被列出却仍然不可移除。

同一检查还会统计残留目录（#214、#227）：review checkout 的内容被移除后，可能在工作树根目录下留下一个
普通目录；git 已不再登记它，因此任何 worktree 行都看不到它。这类空壳会以 `warn` 报告，detail 写出
数量、最多五个目录名，并给出当前 3.0 的“先预览、再清扫”调用路径：在 `tower_script` 内先运行
`tower.repo.teardown({ orphans: true, dryRun: true })` 预览 orphan 清扫，再去掉 `dryRun` 重复，仅移除为空
或只含链接的未登记目录；action 会要求在编排脚本中运行同一预览调用，再去掉 `dryRun` 重复，并说明它绝不
触碰主检出或 worktree root 之外的路径，也不会自动移除任何东西。该清扫只删除严格位于 root
内、为空或只包含依赖链接（即 `spawn.nodeModules:"link"` 创建的 `node_modules` junction，其目标必须
解析到仓库内或 root 内）的目录。其他任何项都会保留该目录，并在原因中点名该项；doctor 自身仍然不做任何
删除。review checkout 清理会在检出消失后立即删除自己的空壳，因此这条告警针对的是被中断或绕过 Tower 的
清理所留下的空壳。

路径只在仍然有效时才是硬性排除（#234）。teardown 运行过的 mission 会保留 `worktree` 记录并带有
`worktreeRemovedAt` 标记；该被标记的路径会被释放，因此在其上重新创建的空壳会被报告并清扫，而不会被
一条已不再描述检出的记录掩盖。没有该标记的已登记路径仍然受保护。`tower.repo.teardown` 会以
`orphanWorktrees.leftoversReleased` 报告被标记释放的路径数量，因此干净的 `leftovers: []` 不会被误认为
一次从未真正查看过的扫描。

目录枚举是 store 的可选能力（#214）。当配置的 store 不提供该能力时，检查无法判断某个目录是否为空壳，
因此会以 `warn` 报告这一限制而不是 `pass`：该限制会说明在 `tower_script` 内用 `tower.repo.teardown({ orphans: true })`
也无法清理这些空 review checkout 空壳，清扫无法处理这些空壳，不支持的 store 也不会被误认为
工作树根目录干净。

git 记录在 worktree root **之外** 的检出属于其他工具，不属于 Tower（#214）。它仍会出现在同一检查
中，但位于 `pass` 行：不属于 Tower 管理，不计入未登记 worktree 或空壳数量，也永远不会被 Tower
移除。操作者在 Tower 之外回收或接受它。

工作树可能带有已登记的 `node_modules` junction（`spawn.nodeModules:"link"`，#218）。`worktree-links`
检查把以下状态报告为 `warn`：登记的目标已缺失（`dangling`）、登记的路径已消失或不再是链接
（`missing`/`replaced`）、链接仍存在但其规范化解析后的目标与记录的 `target` 规范化路径不一致
（`retargeted`；告警会写出 mission、路径、记录的目标与实际目标）、无法验证目标身份（缺少规范化路径
解析器或解析失败时为 `unverifiable`，按 fail-closed 处理），以及 `<worktree>/node_modules` 处存在
未登记的链接。doctor 从不跟随、创建或删除链接。teardown 只在现有链接的规范化目标仍与记录目标一致时
才删除该登记链接；目标不匹配或无法验证的链接会被当作未登记链接保留，绝不会被删除；含未登记链接的
检出也会保留，因此这条告警能解释检出为何被留下；通过时的 detail 为
`no dangling or unrecorded worktree links`。若 store 无法枚举检出顶层条目或对某个条目执行 lstat
（`readdir`/`lstat` 不可用，或失败原因不是 `ENOENT`/`ENOTDIR`），teardown 同样按 fail-closed
处理：保留检出并报告无法检查的条目或路径，而不是假定它不是链接。

位于 mission 待 provision 路径上的检出会被报告为 in flight，而不会被当作未登记的缺陷：当一个
尚无 worktree 记录的 mission 仍可能开始 provision（planned、active、paused 或 blocked）时，该检查
会在 detail 中追加 `N checkout(s) in flight (kept)`，并且不给出处置动作。以 `completed`、`merged`
或 `abandoned` 关闭的 mission 不会再次 provision，因此不再保留其路径；声明不创建 worktree 的
shape（survey）同样不会保留，所以留在 `<worktree root>/<mission id>` 的干净检出就是普通的可移除
orphan。该保留还采用 fail-closed：如果无法读取 mission 的 kind，其预期路径会被保留并在 decision
中写明原因，而不是被移除。只有当没有保留、没有空壳且没有外部检出的情况下才会使用裸 `pass` 文本；
否则 detail 会在对应情况存在期间写明 in flight 数量、空壳数量或外部检出。

Tower 模式不会拒绝 worktree 工具的 `create_worktree`（#187）。姿态是“允许并让 Tower 看得见”：
未登记的检出是这项检查报告的事实，而不是 Tower 试图禁止的操作。deny 条目会破坏该工具在所有仓库
中的使用，而且仍然不会让 Tower 获得检出记录；orphan 模式是清理路径，并且需要显式启用。这里不会有
任何自动移除。

`loader-conflicts` 检查读取已挂载 loader 的配置行。随包 `cordis.patch.yml` 把宿主插件作为嵌套行
（`id: tower-host`、`name: dsh-tower`）挂在必需的 `tower` `cordis:group` 锚点下，因此该锚点及其
子树中的行都属于 Tower 自身，永远不会被算作冲突。单独一条启用的 `dsh-tower` 行无论出现在哪里都是
Tower 自己的挂载；锚点之外再出现第二条启用的 `name: dsh-tower` 的行——另一个已安装包声明了同名插件
行——才是 `fail`，detail 会写明冲突行的 id，action 要求从 profile 的
`cordis.patch.yml` 移除或禁用该重复行、重启 DSH 并重新运行环境健康检查。被禁用的行属于已安装但
未挂载，因此永远不算冲突。loader 清单无法读取时该
检查为 `warn`（`loader inventory unavailable`），绝不是 `pass`。

`legacy-ui-bundle` 检查覆盖 3.0.0 UI 合并的一个次版本兼容窗口（#276、#390）。自 3.0.0 起，Tower Web UI
随 `dsh-tower` 主包的单一 Client 入口（`client.js` 及其内部 `client.*.js` 分块）发布，并由仅限
profile 的 `ui.enabled` 配置键（默认 `true`）整体控制；独立的 `tower-ui` 行 / `dsh-tower-ui` 包身份及其
独立版本已不存在。当 loader 清单仍列出 id 为 `tower-ui` 或包名为 `dsh-tower-ui` 的行（无论启用或禁用），
doctor 发出 `warn`，点名这些遗留行并给出迁移处置：运行显式 profile 升级
（`node scripts/upgrade-profile.mjs --profile <profile-dir> --version <version> --apply`）以检测并带备份
清理遗留的 `dsh-tower-ui`/`tower-ui` 依赖、`dsh.profile.bundles` 条目与 loader 行，或从该 profile 移除旧包/行
（例如在该 profile 中运行 `pnpm remove dsh-tower-ui`，或运行 `dsh plugin --profile <name> remove dsh-tower-ui`），
随后重新加载 profile，只保留 `dsh-tower`。显式升级会在按需 doctor 调用之外呈现迁移状态：试运行打印
`PENDING LEGACY UI MIGRATION` 警告并点名每个条目，`--apply` 要么带备份清理可编辑条目并校验不剩任何残留，
要么以醒目的待迁移警告与精确处置方式停止。当旧模块仍与 3.0 同时注册时，根入口会检测到它并跳过自身重复的
UI 注册，因此界面表面绝不会重复注册；该兼容窗口仅限 3.0.x 次版本线，3.1.0 之前必须完成移除。doctor 绝不自动
移除或修改任何内容，仍是只读的拉取式检查；没有旧行且 loader 清单可读时该行为 `pass`，清单不可读时报告 `warn`
而不是臆断为通过。不会重新引入独立 UI 包。

### 非 Tower 能力（#188、#189）

其他能力也可以不经过 Tower 编排代理或落地变更。doctor 在 `foreign-capabilities` 检查与
`foreignCapabilities` 字段中为每种已知类型记录姿态：

| 能力 | 检测方式 | 姿态 | 拒绝的代价 |
| --- | --- | --- | --- |
| Forge 变更请求 | `@deepseek-ai/dsh-experimental-forge` 的加载器行，或已挂载的 `forge` 服务 | warn+allow | forge 会失去变更请求与按请求合并的路径，Tower 也不会留下它拒绝了什么的记录 |
| 实时共享 | `@deepseek-ai/dsh-experimental-liveshare` 的加载器行，或已挂载的 `liveshareShares` 服务 | warn+allow | 共享会话会失去查看与受限写入，Tower 也不会留下共享的记录 |
| 插件管理器 | 可见的 `plugin_manager` 工具、已挂载的 `pluginManager` 服务，或 `@deepseek-ai/dsh-plugin-manager` 的加载器行 | warn+allow | 该 profile 无法再从会话中安装或启用插件，Tower 也不会留下变更记录 |
| 自动审查 | 已注册的 `auto` 权限预设，或 `auto-review` 加载器行 | warn+allow | Auto 会从所有会话（包括无人值守运行）中移除，而 Tower 并不替代该审查者 |

拒绝不是默认姿态：Tower 并不替代上述任何一种能力，因此 deny 条目会破坏真实工作流，而且仍然
不会让 Tower 获得它拒绝了什么的记录。`warn+allow` 报告该能力、写出一行拒绝代价，并让它继续
工作。每行还带有可行时的处置方式：保留该能力并一次只通过一条路径落地变更，或在其必须通过 Tower
落地变更的运行中关闭它的行。doctor 在这里是只读的：它从不拒绝、禁用或移除任何能力，只读取下面
这些探测源。

只有当表面可证明干净且每种类型都可检测时，该检查才通过：加载器清单可读且没有匹配行、工具注册表
没有列出 `plugin_manager` 工具、权限预设目录没有列出 `auto` 预设、也没有匹配的服务被挂载。存在
的 `warn+allow` 能力与任何 doctor 无法检测的类型都会让同一个检查成为 `warn`，绝不是
`pass`——当加载器清单不可用且没有服务被挂载时，该类型会被报告为不可检测，而不是假定不存在。
被禁用的加载器行属于“已安装但未挂载”：它出现在 `pass` 的 detail 中，不产生告警。姿态集合还包括
`deny`、`compatibility` 与 `deployment-config`；若存在 `deny` 行会是 `fail`，因为 doctor
无法强制执行一个它只负责报告的姿态（目前没有能力使用该姿态）。存在的 `compatibility` 行会被
报告为“supported”；`deployment-config` 行会被报告为“configured at deployment”，因为它的处置
（如果有）是在构建部署时决定的，而不是在这里。目前没有行使用 `deployment-config`；新增这样一行
属于同一次清单变更。

自动审查是 #188 固定下来的组合。选择 `auto` 权限预设会让审查者挡在每次原生与 PTC 工具调用之前，
而 DSH 会把被委派子代理的审批策略固定为 `never`：执行代理被拒绝的调用会 fail closed，既没有审批
提示也没有升级路径，而父代理中的同样拒绝会询问用户。doctor 把 Auto 报告为 `warn+allow` 而不是
`compatibility`：compatibility 意味着审查者已经理解 Tower 协议调用，而教会它这一点是
auto-review 包中的变更，不是 Tower 的变更，因此在这里声称兼容会是 Tower 无法兑现的承诺。该行带有
`failureMode` 字段记录这句话；当 Auto 是当前选中的预设时，检查 detail 会重复它。

清单只对它列出的类型封闭。一个能够编排代理或落地变更的新能力，必须在引入它的同一次变更中获得
姿态；在此之前 doctor 无法报告它，而“不可检测”的告警正是让这个缺口保持可见而不是静默的方式。
当能力自身的契约变化时重新审视姿态——例如审查者学会 Tower 协议调用后，Auto 的姿态可以变为
`compatibility`。

`warn` 是提示；`fail` 表示仓库在 spawn/merge 前需要处理。

`reports` 检查会指出仓库中最大的完成报告（`<bytes> B on <mission>`，对照 `gates.maxReportBytes` 上限），
同样的数据也以 `reports: { count, largest: { missionId, bytes } | null, capBytes }` 返回。上限生效前写入的
报告只会产生 `warn`，doctor 绝不会重写它们。

环境契约仅供参考；它不是身份或授权证明。`tower.repo.init` 仍要求控制塔角色，`tower.agent.spawn` 仍会检查
实时子代理目录。

`subsystems` 逐个列出五个默认关闭的组件行（`tower-batch`、`tower-import`、`tower-leases`、
`tower-tests`、`tower-hmr`），字段为 `{id, enabled, tool, enable}`；每一行的工具仍留在全开 23 个之中（2.9.0 为 21 个）。
`components` 检查会写明该行是关闭而非删除，并给出开启步骤。`deprecated-tool-names` 检查扫描
`mode.denyTools` 中 #163 合并或移除的十个旧名（`tower_control`、`tower_adopt`、`tower_findings`、
`tower_import_legacy`、`tower_legacy_map`、`tower_status`、`tower_roster`、`tower_diff`、
`tower_preflight`、`tower_doctor`），对每个旧条目报告出错的配置下标与当前可调用的 3.0 替代面，
不会静默忽略，也不会把已退役的配置值当作建议重复打印：模式控制是
`mode.denyTools[<index>] -> tower_mode`，其余旧条目是精确的 `tower_script` facade 调用，例如
`tower.repo.status({})`、`tower.repo.doctor({})`、`tower.repo.adopt({})`、`tower.agent.roster({})`、
`tower.finding.list({})`、`tower.mission.diff({ missionId: "M1" })`、
`tower.mission.preflight({ missionId: "M1" })`、
`tower.import.snapshot({ sourcePath: "/path/to/legacy-state.json" })` 与
`tower.import.map({ oldId: "M1", newMissionId: "M2" })`。detail 与 action 都会写出可调用的替代面，
被移除的条目不会拒绝任何工具。

`tool-masks` 只读地报告 ADR 0016 的作用域暴露掩码。`pass` 会写明有多少在线 agent 带着掩码、最近一次
推导减掉了什么（或说明该组合里没有注册任何 Tower 工具）。以下情况会改为 `warn`：某个 preset agent
的掩码什么都没减掉或安装时抛错；某个 preset 的 `restrict()` 安装失败（首次安装，或 rc.2 deny 掩码
后到的 `tools/change` 刷新）；或者某张 preset allow-list 丢弃了 host 实际提供的已声明名字——这类
detail 会点名 preset 与被丢弃的名字。丢弃 `skill` 这类 0.3.x host 并不提供的已退役未知名字不会让
该行变成告警。在 0.3.0-rc.2 上，preset 掩码反转为 deny 列表，声明的原生工具保持可见，并在
`apply_patch`、`read_image` 这类未声明 fs 工具后注册时由 `tools/change` 扩展掩码，该行因此为
`pass`；见 [tools.md](tools.md#按-agent-的暴露掩码03xadr-0016)。

## 有界 doctor 报告（#349）

Doctor 在 10000 ms 读取预算内运行（`DOCTOR_BUDGET_MS`，`host/inspect-budget.js`），并保持严格只读：绝不获取锁，也不写 state、board、activity 或 Git。worktree 注册表每次调用只读取一次并与归属校验共享；检出状态探测以最多 6 个并发重叠执行，每个探测都收到 abort 信号与剩余预算。读路径使用的缓存（仓库解析、worktree 注册表/状态、不可变提交范围事实）在每次命中时都依据文件系统/修订事实重新校验，因此任何工作区、index、分支、配置或 state 变化都会被下一次 doctor 运行观察到。每个基于探测的缓存还在启动 Git 之前捕获指纹，并只在探测后指纹仍完全相同时存储答案，因此与探测并发的变更绝不会污染下一次运行（返工 F293-4）。

正常报告保持 #349 之前的精确形状：`ok`、`checks` 以及既有顶层字段，不带降级键，也没有 `budget` 行。预算耗尽、探测被中止/超时，或无法在时限内检查某个 worktree 时，报告成为显式部分结果：`ok:false`、`degraded:true`、`budgetExceeded:true`、`truncated:true`、`degradedReason`、`budgetMs`、`elapsedMs` 与 `skippedChecks`；一条 warn 的 `budget` 检查行点名阶段、耗时与跳过的检查，部分的 `worktrees`、`worktree-links` 或 `worktrees-orphans` 行说明已检查多少个登记的 worktree，并明确该部分结果不是干净通过。审计未完成时 `worktree-links` 绝不会报告为 `pass`：如果预算在 worktree 检查期间耗尽，它出现在 `skippedChecks` 中，其检查行是显式 `warn`，说明链接审计未完整检查/是部分结果、已检查多少个 worktree 的链接，并报告那些已检查检出中已经发现的链接问题（返工 F293-2）；只有完整审计才使用普通的通过/问题渲染器。视图在截止时间耗尽后停止启动新探测，并在下一个建议性阶段可能超预算之前返回。降级报告绝不会把健康状态变成通过，也不会隐藏它已经发现的真实失败。#347 基准报告会把部分 doctor 结果的这些显式标记分类为 `degraded` 与 `budgetExceeded`。
