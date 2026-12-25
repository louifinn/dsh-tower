# 自动清理（`worktrees.autoCleanup`）

> **升级警告——自动清理默认开启，且不设宽限期。**
> 下一个支持该功能的 3.0 预发布候选 `3.0.0-rc.4` 包含 #408–#412。启动该构建并将其 Host 插件 attach 到仓库后，首次真实清理触发（一次已提交的持久 Tower 状态写入，或首次成功获得授权且确实非读取、非 dryRun 的变更操作——纯读取不算）就可能立即回收**升级前已存在**的已合并工作树与其他满足下述同一证据规则的记录。没有迁移标记、没有宽限期，也不要求已有任何标记。若要保留旧检出，请在**启动并 attach 该构建之前**在 profile 配置和/或仓库配置中设置 `worktrees.autoCleanup.enabled: false`。已被清理删除的干净检出无法由 Tower 恢复。对 A/B 主工作树，dirty、HEAD 已移动、证据不足与未知项会保留；`includeAbandoned: false` 只排除 abandoned A/B/D，已结束 survey 的 sandbox 在 `includeSandboxes: true` 下仍在清理作用域内，dirty 或 detached 的 review checkout 仍可丢弃。可用只读的 `tower.repo.cleanup({})` 报告查看生效设置、库存、决定与近期事件；该报告绝不清理、写入或武装清理。
>
> `3.0.0-rc.4` 是本页描述的下一候选。本页不声称它已发布、已打 tag、CI 全绿，也不声称 3.0.0 已稳定发布。

自动清理是 Host 运行时在 3.0 中默认开启的行为（#408–#412，父规格 #403）。它只回收有界且有证据支持的那几类遗留 worktree 数据。`state.json` 是剩余记录的权威来源；`activity.jsonl` 是有界、尽力而为的历史。被清理的检出与分支不会被先备份或归档。

## 它会清理什么，绝不触碰什么

字母 A–F 是规格中的类别名；报告中的机器类别为 `worktree`（A/B）、`sandbox`（C）、`review-checkout`（D）与 `leftover`（F）。

| 类别 | 对象 | 自动清理可能做什么 |
|---|---|---|
| **A** | 状态为 `merged` 的 mission 仍记录且实际存在的主工作树 | 只有经证明干净、归属明确、位于生效 worktree 根目录内，且正是记录合并 tip 处 Git 注册的 checkout 时才删除。记录写入 `worktreeRemovedAt`；只尝试安全 `git branch -d`。 |
| **B** | 状态为 `merged` 的 mission 已记录、但目录已经消失的主工作树 | 以 `reconciled` 补记 `worktreeRemovedAt`，只尝试安全 `git branch -d`；绝不重建目录。 |
| **C** | 已结束 survey 的可丢弃 sandbox | 对 `completed` 或 `abandoned` 且仍记录 `sandbox`、无 live owner、归属与根目录位置有效的 survey，回收其 sandbox；目录经证明缺失时补记。允许 dirty。 |
| **D** | roster 条目仍记录的 review checkout | 对 `merged` mission（或经显式 opt-in 的 abandoned mission）中已知非活跃、未预留且归属/根目录有效的 roster 条目，回收 checkout 或补记经证明缺失的目录。允许 dirty 或 detached checkout。 |
| **E** | 生效根目录内 Git 已注册、但 Tower state 既未记录也未预留的 worktree | **只作 advisory**，在报告中显示为 `unrecorded-worktree`；绝不是可删除候选，也没有 opt-in 开关。报告中的 F 行也会把 Git 已注册 worktree 保留为 `registered-worktree`。 |
| **F** | 生效 worktree 根目录下直接的真实子目录遗留壳 | 只有完全为空，或只含 Tower 已登记的 `node_modules` 目录链接且解析后的目标身份与记录的基线目标一致时才删除。 |

以下对象**绝不自动删除**：

- **E**——未记录的已注册 worktree（只作 advisory；不存在 opt-in 键）。
- **G**——根目录下的普通文件与符号链接，以及其他不符合 F 壳形态的非 worktree 内容。
- **H**——生效 worktree 根目录之外的 Git worktree。
- **I**——没有可回收的已记录 worktree 的分支。只有 A/B 删除或补记时记录的分支才会被考虑，并且只通过安全 `git branch -d`。

Tower **没有每仓库的 worktree 数量硬上限**，不会为了达到某个目标数量而驱逐，也不会因库存大而阻断 provision 或调度。报告中的计数只用于诊断。

## 自动清理何时运行

Host 为每个插件实例创建一个清理运行时；它不是模型可调用的工具，也绝不启动 mission 调度器。工作按各仓库解析后的 Git common dir 分组：不同仓库计时与在飞状态彼此独立，同一仓库严格串行。

**生产 attach 是被动的。** 为仓库打开 Tower 会安装状态提交钩子，但绝不武装定时器。纯读取（如 `tower.repo.cleanup({})`、`tower.repo.status({})`、doctor、roster 或 gate 视图）、dryRun 预览，以及被拒绝或未授权的调用，都不会武装或运行清理。

每个仓库的首轮自动清理由以下真实触发之一武装：

- 一次**已提交的持久 Tower 状态写入**，经已安装的提交钩子（任何已提交的状态写入，不只 merge 或清理成功）；
- **首次成功获得授权且确实非读取、非 dryRun 的 Tower facade 操作**（通常是变更性的 `tower_script` 调用，绝不是纯读取或 dryRun），每仓库/运行时至多武装一次初始轮。

后台 job 与获批 takeover 的 Tower 同样只被动 attach，因此它们的持久提交也能到达同一钩子。显式公开的嵌入方/测试 API `runtime.attach(tower)` 仅为显式调用方保留 attach 即武装语义；生产 `openTower` 绝不调用它。

由此可得：

- **升级前的既有记录无需等待新的 merge。** 升级后的构建 attach 且发生上述首次真实触发后，初始轮按同一规则评估既有 state。没有宽限期、没有迁移标记，也不要求存量记录带任何标记。
- **首轮使用固定 250 ms 去抖窗口**，从该仓库第一条真实通知起算。窗口内的后续通知合并进同一轮，绝不重置或延长窗口。
- **每个仓库同一时刻至多一轮。** 运行中到达的提交不会并发开轮，只置一个排队重跑标志（一个布尔值，不是不断增长的队列）。观察到该标志的一轮结束后，运行时针对新鲜持久态执行一次有界重跑。在该重跑期间到达的通知可再请求一次收敛轮；当某一轮结束时没有新的请求，drain 即停止。
- **成功会收敛。** 会写 state 的清理成功（A/B/C/D）经普通提交钩子写入状态，可能排定一次最终收敛轮；该轮看到已标记或已清除的记录后什么都不写。F 不写 state，因此不触发钩子；无候选或只有保留/禁用候选的轮次不写 state、不递增 `revision`、不追加 cleanup 事件，也不自我维持。
- **运行时独立于 mission 调度器。** 调度器暂停或禁用、没有存活的 mission owner agent 都不会停止清理。这要求已 attach 的 Host 进程正在运行；没有常驻 daemon 或跨进程 worker。
- **生效设置在轮次开始时快照。** 在 250 ms 窗口内或轮次在飞期间修改配置，从下一正常轮起生效，不会中途改变本轮。
- **停止、HMR 重载或重启会取消未来定时器。** dispose 丢弃未来通知，并在协作检查点中止在飞工作；已经越过最后检查点的工作仍可能完成已提交的成功状态写入与尽力活动行。重启后新运行时被动 attach，等待下一次持久提交或成功授权的变更操作，再从持久 state 与新鲜 Git/文件系统事实重新推导。跨重启没有内存中的 pending 日志。

## 配置

`worktrees.autoCleanup` 是现有 `worktrees` 分组下的嵌套对象，profile 配置与仓库配置（`<git-common-dir>/dsh-tower/config.json`，通常 `.git/dsh-tower/config.json`）都可设置。五个键是彼此独立的严格布尔值：

| 键 | 默认值 | 生效作用 |
|---|---|---|
| `enabled` | `true` | 全部自动清理的总开关。`false` 只停用自动清理：不自动加锁、不写 state/activity、不删除。显式手动 teardown、merge、状态提交与调度器保持原行为。 |
| `includeAbandoned` | `false` | 对 abandoned mission 的 A/B 主工作树与 D review checkout 的显式 opt-in。它不控制 C 或 F，merged D 也不读取它。 |
| `includeSandboxes` | `true` | 只控制 C，即已结束 survey 的可丢弃 sandbox。C 从不读取 `includeAbandoned`。 |
| `includeReviewCheckouts` | `true` | 只控制 D。经 opt-in 的 abandoned mission D 还需同时满足 `includeAbandoned: true` 与 `includeReviewCheckouts: true`。 |
| `includeLeftovers` | `true` | 只控制 F，即根目录直接子目录遗留壳。它不开启也不关闭 A/B/C/D。 |

按类别的生效门槛：

- **A/B merged：** `enabled: true`。
- **A/B abandoned：** `enabled: true` 且 `includeAbandoned: true`，并通过 liveness 规则证明。
- **C：** `enabled: true` 且 `includeSandboxes: true`（`completed` 与 `abandoned` survey 都适用）。
- **D merged：** `enabled: true` 且 `includeReviewCheckouts: true`。
- **D abandoned：** `enabled: true`、`includeAbandoned: true`、`includeReviewCheckouts: true`，并通过 liveness 规则证明。
- **F：** `enabled: true` 且 `includeLeftovers: true`。

开关绝不掩盖危险。关闭只替代原本合格的动作：总开关关闭报告 `auto-cleanup-disabled`；类别关闭报告 `category-disabled`；未 opt-in 的 abandoned 行报告 `status-not-merged`。真正的安全保留理由（如 `dirty`、`head-moved`、`merge-evidence-missing`、`live-owner`、`liveness-unavailable`、`review-checkout-active`、`active-reservation`、`registered-worktree`、`state-referenced` 或 `leftover-*`）即使在开关关闭时也继续如实显示。

### 分层与部分对象

解析顺序为**代码默认 < profile 配置 < 仓库配置**。每个键独立解析：

- 缺少 `worktrees`、缺少 `autoCleanup` 或空对象 `{}` 都得到上述五个默认值；
- 部分对象只让省略的键继承；
- 显式 `false` 在写出它的那一层被保留；
- 仓库层对显式写出的键胜过 profile 层。profile 中的 `enabled: false` **不能**阻止仓库配置显式写出 `enabled: true`。权威答案是报告中的生效 `settings`。

若要保留旧检出，应让**生效的**总开关为 false。仓库配置写 `enabled: false` 足以保护该仓库（即使 profile 保持默认）；profile 写 `enabled: false` 则覆盖所有未自行覆盖的仓库。对一组仓库都保守起见，可在两层都写。

profile 示例（位于 `tower-host` / `dsh-tower` 插件配置的 `config` 下）：

```yaml
worktrees:
  autoCleanup:
    enabled: false
```

仓库示例（`<git-common-dir>/dsh-tower/config.json`）：

```json
{
  "worktrees": {
    "autoCleanup": {
      "enabled": false
    }
  }
}
```

### 严格校验，没有环境变量或 CLI 覆盖

每一原始层都在解析前严格校验：

- `autoCleanup` 不是普通对象——`null`、数组、字符串、数字或布尔值——以 `config-invalid` 失败；
- 五个已知键中任一个给出非布尔值——包括显式 `null`、`"true"`、`0`、`1`、数组或对象——以 `config-invalid` 失败；绝不把值强制转成布尔值，也不静默替换为默认值；
- 任何未知嵌套键以 `config-unknown-key` 失败；拼写错误绝不静默忽略。

这些键**没有环境变量、CLI 或按次调用覆盖**，也没有数值阈值键。报告的输入严格为空对象 `{}`（或无参数）；传入 `enabled`、`view` 等键会以 `invalid-argument` 拒绝，不能按次覆盖清理配置。其他键既有的仅限 profile 限制（例如 `ui.enabled`）保持不变。完整的键/默认值见[配置参考](../reference/config.md)，生成的键表见[生成的配置参考](../../reference/config.generated.md)，机器契约见[工具参考](../reference/tools.md)。

## 各类别的证据、清洁度与安全规则

所有类别共用同一套纯决策规则：只读预览与执行运行时读取同一计划。运行时在仓库 Git 操作权内，对每个候选在变更前立即重新校验持久 state 与新鲜 Git/文件系统/liveness 事实；释放 Git 权后再取短状态写锁。在状态锁内再次核对原记录仍拥有该路径，且没有新的声明、owner 或预留出现；新 owner 永不被覆盖。路径按规范真实目标比较，而非字符串前缀或 basename。

### A——仍存在的已合并主工作树

mission 状态必须恰为 `merged`，有活 `worktree` 记录且没有 `worktreeRemovedAt`。只有以下条件全部成立才删除：

- 记录格式合法且拥有其路径；没有其他 state 声明、重复规范目标或活动 provision 预留；
- 规范真实路径严格位于规范生效 worktree 根目录内，不是 symlink/junction 重定向，并且正是 Git 在该目标、记录的 branch 上注册的 worktree；
- worktree 经确认干净（有未提交或未跟踪改动时绝不强制删除）；
- 期望合并 tip 来自可信的持久证据：Tower PR landing 必须有记录的 forge 合并观察 `landing: "pr"`、有效 `landingOrigin`、`pr.state: "merged"`、无 stale 标记、完整 SHA 的 `pr.headSha` 与 `pr.mergedCommit` 且与 `mission.mergedCommit` 一致；期望 tip 恰为 `pr.headSha`。本地分支合并且 `landing` 缺失或为 `"branch"`、无 PR/origin 时，记录的 `mergedCommit` 必须恰有两个真实父提交，且记录的基线经证明位于第一父提交的谱系上；期望 tip 是第二父提交。证据缺失、畸形、过期或不一致都是 `merge-evidence-missing`；Tower 绝不从远端 head 或一般祖先关系猜测；
- 可读的完整 40 位十六进制 worktree HEAD 等于期望 tip。可读但不等是 `head-moved`；不可读是 `merge-evidence-missing`。

成功时删除 checkout，写入 `worktreeRemovedAt` 与 `updatedAt`，递增 `revision`，并只尝试安全 `git branch -d`。若分支删除被拒绝或失败，分支保留并写入 `branchDeleteError`；顶层结果仍是 `removed`，活动带 `branch: { name, outcome: "retained", error }`，不会改写为失败或追加第二条失败事件。分支删除成功会清除陈旧 `branchDeleteError`。

### B——已记录、目录已消失的已合并主工作树

只有 `lstat` 证明目录确实缺失（而不只是不可读）、记录格式合法且拥有其路径、期望规范位置严格位于规范根目录内、没有竞争声明或预留，且 Git catalog 观察可用时，才符合 B。它不需要逐记录的注册匹配、清洁度或 HEAD 探测。已存在但未注册的目录不是 B，而按 A 规则保留为 `not-registered`。

成功时只写入 `worktreeRemovedAt` 与 `updatedAt`、递增 `revision`、报告 `reconciled`，并只尝试安全 `git branch -d`；不重建目录，也不修改 Git 注册。

### C——已结束 survey 的可丢弃 sandbox

只有 `survey` mission 状态为 `completed` 或 `abandoned`，仍记录非空绝对 `sandbox` 且没有 `sandboxRemovedAt` 时才考虑。条件：

- 记录与归属有效：没有其他 state 声明、重复真实目标、与活 worktree 的目标冲突、活动预留或缺失规范根目录；目标严格位于规范根目录内；
- 既有 liveness 规则证明无 live owner：不存在仍处于非终态/活跃状态的 roster 行时为 `gone`；在权威 catalog 下报告 `live` 或 `quiet` 保留为 `live-owner`；catalog 缺失、不可读、非权威或无法判定时保留为 `liveness-unavailable`，绝不当作 gone；
- 目录存在时，它必须正是规范目标处实际 Git 注册的 checkout（detached 或其他均可；不要求 branch 或清洁度），且 Git catalog 可读；经证明缺失的目录只有 catalog 可读时才可补记。

C 不要求 `merged`、干净 checkout、合并 tip 证据或 `includeAbandoned`。dirty 不阻止 C，因为 survey sandbox 本就可丢弃。成功时写入 `sandboxRemovedAt`，清除 `sandbox` 与陈旧 `sandboxCleanupError`，更新 `updatedAt`/`revision`，追加一条 `category: "sandbox"` 的 `removed` 或 `reconciled` 活动。物理失败时不写任何 state 字段——尤其不写 `sandboxCleanupError`、`sandboxRemovedAt` 或 `revision`——只追加一条如实的 `failed` 活动。

### D——仍记录的 roster review checkout

只有仍记录非空 `reviewCheckout` 的 roster 条目才考虑。对 `merged` mission（忽略 `includeAbandoned` 与 liveness）：

- 条目必须属于恰好一个当前 `merged` mission，且处于已知非活跃 roster 状态——绝不是 `active`（`review-checkout-active`）、不是 `reserved`（`active-reservation`），也不是未知/缺失状态（`ownership-unclear`）；
- 没有活动 provision 预留或其他 state 声明占用记录路径或规范目标；规范位置严格位于生效根目录内；
- 活 checkout 必须是规范目标处唯一的 Git 注册 worktree；catalog 不可用或畸形时保留；零匹配为 `not-registered`，重复匹配为 `ownership-unclear`；经证明缺失的目录同样只在 catalog 可读时才可 `reconcile`；
- dirty 文件与 detached HEAD 绝不阻止 D，且 D 绝不删除分支。

成功时只清除该所属 roster 条目的 `reviewCheckout`；`reviewCommit` 及其他行/mission 字段全部保留，state `revision` 与顶层 `updatedAt` 递增一次，追加一条 `category: "review-checkout"` 的 `removed` 或 `reconciled` 活动。物理拒绝/失败不写任何 state 字段，只追加一条如实的 `failed` 活动。abandoned D 见下文 opt-in 一节。

### F——根目录直接子目录遗留壳

F 没有 mission 依赖：不要求 `merged`、任何 mission 状态、清洁度、HEAD 或 liveness，并忽略 `includeAbandoned`。

- 只有生效（规范）worktree 根目录的直接真实子目录才是候选。根目录自身、普通文件、根处符号链接、嵌套目录与根外路径都不是候选。
- 候选被活 state 声明（活 worktree、仍记录的 sandbox 或 roster `reviewCheckout`，含配置根/规范根别名拼写）时保留为 `state-referenced`；被 provision 预留时保留为 `active-reservation`。
- 候选路径上有任何 Git 注册 worktree 都保留为 `registered-worktree`，即使是未记录的 E 孤儿。Git 注册绝不是 F 授权。
- 完全空的目录以非递归 `rmdir` 删除。
- 非空壳只有每个直接条目都满足以下条件才合格：是位于 `<shell>/node_modules` 的符号链接/junction，由恰好一条属于该确切 worktree 壳的 Tower `worktree.nodeModulesLink` 记录登记，该记录写明绝对基线目标，且链接解析到当前存在、规范目标身份与记录基线目标一致的目录。已登记链接逐个 unlink 且绝不跟随目标；每个链接在 unlink 前立即复核，只有新鲜目录读取证明壳已为空后才运行 `rmdir`。
- 任何其他内容保留整个壳，带稳定理由，如 `leftover-file`、`leftover-directory`、`leftover-unregistered-link`、`ownership-unclear`、`leftover-link-not-directory`、`leftover-link-unresolvable`、`leftover-link-unverifiable`、`leftover-link-mismatch` 或 `leftover-unknown-entry`。未知或部分不可读内容绝不被当作空壳。

成功不写任何 mission 或 roster state，不触发 state 钩子，只追加一条 `category: "leftover"` 的 `removed` 活动。失败或部分尝试追加一条如实的 `failed` `leftover` 活动，理由为 `removal-failed`；纯保留与 already-gone 竞态不追加任何活动。部分 unlink 后残留的壳可由之后正常触发再次分类。

## Abandoned mission：仅显式 opt-in

`includeAbandoned` 默认 **`false`**。默认情况下，原本安全且 liveness 合格的 abandoned A/B/D 行保留为 `status-not-merged`；不执行任何 abandoned 动作，也不为它们写 state 或 activity。`enabled: false` 优先并报告 `auto-cleanup-disabled`。

设置 `includeAbandoned: true` 是明确决定：abandoned mission 可恢复的 worktree checkout 可能被回收。它只在 `enabled: true` 时生效，D 还要求 `includeReviewCheckouts: true`：

```yaml
worktrees:
  autoCleanup:
    enabled: true
    includeAbandoned: true
    # abandoned D review checkout 还需 includeReviewCheckouts: true
```

opt-in 允许的后果：

- **Abandoned A（build/artifact 主工作树）：** 记录的主工作树必须是真实、干净、归属明确、位于根目录内、在记录 branch 上 Git 注册的 checkout。不要求 HEAD 等于合并 tip，也不要求合并证据。dirty 仍是 `dirty`，绝不强制删除。成功时删除它，写入 `worktreeRemovedAt`/`updatedAt`，递增 revision，只尝试安全 `git branch -d`。
- **Abandoned B（已缺失的主工作树）：** `lstat` 必须证明记录目录缺失，归属/根目录位置有效且 Git catalog 可读。以 `reconciled` 补记 `worktreeRemovedAt`；不重建任何内容；只尝试安全 `git branch -d`。
- **Abandoned D（仍记录的 review checkout）：** mission 必须是唯一的 abandoned mission；roster 条目仍记录 `reviewCheckout`、处于已知非活跃状态（不是 `active`/`reserved`/未知）、未被预留，规范归属/根目录位置清晰，并通过 liveness 门槛。dirty 或 detached 都可丢弃。成功只清除该所属 roster 条目的 `reviewCheckout`，保留 `reviewCommit` 与其他字段；不删除分支。

**Abandoned A/B/D 的 liveness 门槛。** 该 mission 的每一条非终态 roster 行都必须经证明为 `gone`。终态 roster 行无关；没有非终态行也不构成阻碍。在权威 catalog 下，规范化的 `live`、`quiet` 或 `unknown` 保留为 `live-owner`；catalog 缺失、不可读、非权威或否则不可用保留为 `liveness-unavailable`。未知绝不当作 gone。在状态锁内，运行时还会把新鲜非终态 roster 行键与 Git 权下已证明 gone 的集合比较；新出现的行会保留该项。

**C 与 F 不依赖此 opt-in。** `completed` 与 `abandoned` survey 的 sandbox 都只受 `includeSandboxes` 控制；遗留壳只受 `includeLeftovers` 控制。因此默认 `includeAbandoned: false` 既不保护也不阻止 abandoned survey 的 sandbox：只要 `includeSandboxes: true` 且其安全/liveness 条件成立，C 仍会回收或补记它。该默认只保留原本合格的 abandoned A/B/D。

## 失败、重试行为与崩溃恢复

只有真实结果才会写入清理历史。真正删除追加 `removed`；对经证明缺失目录的补偿追加 `reconciled`；实际物理尝试失败追加 `failed`。保留候选、被禁用轮次与纯预览不写 state、不加活动。

- **物理拒绝/失败。** 若删除被拒绝、失败或在 `already-gone` 竞态中落败，A/B/C/D 不写任何 state 成功（不写移除标记、不清字段、不写 `sandboxCleanupError` 或其他旧错误字段、不递增 revision），只追加一条尽力而为的 `failed` 活动，带稳定 `reason`（`removal-refused`、`removal-failed` 或 `removal-already-gone`）与有界原始 `error`。F 不写 state，只追加一条 `failed` leftover 活动，理由 `removal-failed`；若失败前已 unlink 部分已校验链接，活动文本会记录这部分工作，残留壳之后可重新分类。
- **一次失败不阻止其他候选。** 同轮其他独立候选继续处理。
- **其他失败不会伪造结果。** 在任何破坏性尝试之前发生的失败（例如锁/Git 操作权错误、dispose 中止或无法获得观察证据）只保留或记录日志，不写成功或失败的 state/activity。Git、位置、清洁度或 liveness 证据不可用时，报告给出稳定保留理由，绝不报告为合格。
- **没有重试队列、退避或兜底扫描。** 失败候选不会被立即重新排队，也不会为它创建重试定时器、最大尝试策略、后台 daemon 或定期低频兜底。既有的低层可丢弃检出 helper 在那一次物理尝试内部保留其有界瞬态重试预算；那不是针对失败清理候选的重试策略。之后的正常触发——一次持久状态提交或成功授权且非读取、非 dryRun 的操作——会从新鲜证据重新评估该候选并可能再试。同一次 drain 中，失败候选被再次查看的唯一途径是成功兄弟提交 state 后引起的普通一次有界排队重跑。
- **物理删除成功，但记账失败。** 若物理删除成功但状态提交失败，或进程在成功 state/roster 字段写入前停止，则没有移除标记，也没有成功事件。下一次正常触发从已提交 state 与 Git/文件系统事实重新推导：已消失的 A 在符合条件时按 B 以 `reconciled` 补记（abandoned A 还要求 opt-in 仍生效）；已消失的 C sandbox 或 D checkout 以 `reconciled` 补记；残留为空或只剩链接的 F 壳重新分类并回收。不会删除两次。没有内存 outbox、pending 日志或 write-ahead 标记把它带到下一次触发。
- **活动是物理结果之后的尽力历史。** 对 A/B/C/D，成功时先提交 state，再尽力追加清理事件；若追加失败或进程在两者之间停止，已提交 state 仍是权威，历史事件可能缺失。F 没有 state 提交；它在物理删除后尽力追加那一条 `removed` 事件，因此在追加前崩溃可能缺少事件，但壳已经被删除。state 与 activity 不是跨文件事务。
- **会写 state 的清理成功只安排收敛，不产生永久工作。** A/B/C/D 的普通状态写入经过提交钩子，可能排定那一次排队重跑；下一轮看到已标记或已清除的记录后不写任何东西。F 不写 state，也不触发重跑。失败不写 state，因此不能自我触发重试。
- **Tower 不提供恢复。** 清理器不创建备份、快照、回收站或自动归档。干净 checkout 一旦被清理删除，Tower 无法恢复它；分支是否存在取决于安全 `git branch -d` 的结果。

## State、activity 与只读报告

**State 是权威。** `state.json` 通过既有字段记录剩余状态：`worktreeRemovedAt`（A/B）、`sandboxRemovedAt` 并清除 `sandbox`/`sandboxCleanupError`（C）、只清除所属 roster `reviewCheckout`（D），以及常规的 revision/时间戳与 A/B 的 `branchDeleteError`。F 不写 state。state 不新增清理计数器、`lastCleanup`、`pending`/outbox、新失败字段或迁移标记；schema 仍为 v5。仅仅保留某项不写 state。

**Activity 是有界历史，不是库存。** 真实清理结果向既有只追加 `activity.jsonl` 追加 `type: "cleanup"` 行，受既有轮转策略（`activity.maxBytes`/`activity.retention`）约束。类别为 `worktree`、`sandbox`、`review-checkout` 与 `leftover`；结果为 `removed`、`reconciled` 与 `failed`。A/B 成功可带 `branch` 注记；分支保留绝不把顶层结果从 `removed`/`reconciled` 改成 `failed`。不要从活动日志反推当前库存。

**只读报告是在 `tower_script` 内执行 `await tower.repo.cleanup({})`**（所有角色可用，输入严格为空，默认异步为否，无人类门禁）。它返回：

- `settings`——分层后的五个生效布尔值；
- `inventory`——只由 state 得出的剩余主工作树、sandbox 与 roster review checkout 计数，按 mission 状态分组（roster checkout 无所属 mission 时落入 `unlinked`）；开关关闭时仍显示；
- `advisory`——E 类：根目录内 Git 已注册但未被 state 记录或预留的 worktree，或 `available: false` 加稳定理由；
- `plan`——在当前生效配置下用新鲜事实计算的纯只读预览 `{ category: "cleanup", readOnly: true, decisions, aggregates }`。每条决定有 `category`、`missionId`、`path`、`action`（`remove`、`reconcile` 或 `keep`）、稳定机器 `reason` 与独立的 `advisories`。被禁用或安全保留都会说明；报告绝不执行 `remove`/`reconcile`；
- `activity`——最新活动行（任何类型，`tailLimit: 200`）的有界窗口，只投影真实 `type: "cleanup"` 事件，明确给出 `truncated`（`true`、`false`，尾部不可读时为 `null`）、`inspected`，以及仅覆盖窗口内的按结果/类别/分支聚合。它不是全生命周期账本；窗口之前看不见的历史既不是成功也不是失败。

```js
const report = await tower.repo.cleanup({})
inspect({
  settings: report.settings,
  inventory: report.inventory,
  decisions: report.plan.decisions.filter((row) => row.action !== 'keep'),
  recentCleanupEvents: report.activity.events,
})
```

该调用绝不触发清理：不调用运行时、不武装定时器、不获取锁、不写 state/activity、不删除或改动 Git/文件。即使证据不可用，也只返回如实的保留/不可用结果，绝不落入清理路径。完整 schema、所有稳定理由与逐类优先级见[工具参考](../reference/tools.md)；生成的输入/输出/ACL 行见[生成的 tower_script 参考](../../reference/tower-script.generated.md)。

## 手动 teardown 与归档相互独立

- **手动操作保持可用且不变。** 无论自动清理开启还是关闭，显式 `tower.repo.teardown({})`（包括其既有显式选项与语义）仍然可用。将 `worktrees.autoCleanup.enabled` 设为 `false` 不会禁用手动 teardown，自动清理也不会替换、代理或改变它。merge、状态提交与 mission 调度器同样不受总开关关闭影响。
- **归档策略不变。** 自动清理器从不调用归档，也绝不绕过归档自身的配置或资格。成功清理写入既有标记/字段（例如 `worktreeRemovedAt` 或清空字段）；这些普通状态变化可能使记录满足归档既有资格，之后由归档在自己的正常路径上按自己的策略决定。清理器不归档 mission 记录、不创建备份，也不增加第二套归档规则。

## 3.0 升级与保留清单

1. **启动升级构建之前先决定。** 若既有干净已合并 checkout、已结束 survey 的 sandbox、已合并 mission 的 review checkout 或遗留壳需要保留，请在启动并 attach 包含 #408–#412 的构建之前设置生效配置。
2. **在生效层关闭。** 在仓库配置中为该仓库设置 `worktrees.autoCleanup.enabled: false`，或在 profile 配置中为所有未自行覆盖的仓库设置；若仓库可能含有相反的覆盖，两层都设置。若只想停用一个类别而保留 A/B 清理，分别设置 `includeSandboxes: false`、`includeReviewCheckouts: false` 或 `includeLeftovers: false`；默认 `includeAbandoned: false` 下 abandoned A/B/D 本就不处理。
3. **更新后重启 DSH。** 配置只从 profile/仓库层读取；没有环境变量或 CLI 安全覆盖。
4. **需要时只读检查。** `await tower.repo.cleanup({})` 报告生效 `settings`、`inventory`、`advisory`、`plan` 与 `activity`，不清理、不武装。总开关关闭时仍显示库存与真实安全保留，把原本合格的动作标为 `auto-cleanup-disabled`。首次真实触发之后，报告中的近期事件显示真实结果；触发之前尚未清理任何东西。
5. **若希望自动回收**，移除禁用覆盖并执行一次普通 Tower 变更或状态提交。首轮无需等待新 merge 即可回收既有合格记录；对 A/B 主工作树，dirty、HEAD 移动、证据不足与归属不明确项会保留；`includeAbandoned: false` 只排除 abandoned A/B/D，已结束 survey 的 sandbox 仍在 `includeSandboxes: true` 作用域内，dirty 或 detached 的 review checkout 仍可丢弃。
6. **不要把清理当备份。** 已被删除的干净 worktree 无法由清理器恢复。

完整升级说明见[安装、升级与迁移](install-upgrade-migration.md)；逐键默认值见[配置参考](../reference/config.md)；精确机器契约见[工具参考](../reference/tools.md)。
