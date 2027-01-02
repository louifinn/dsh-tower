# 安装、升级与迁移

[English](../../guide/install-upgrade-migration.md) | **简体中文**

## 环境要求

- DSH **`0.3.0-rc.2`+ 且提供 `ctx.ptcRuntime`**（3.0.0 硬性宿主下限；已验证安装版本 `0.4.0-rc.1`）。缺失或不支持时启动以 `host-unsupported` 失败、doctor 的 `ptc-runtime` 行失败并给出升级 remedy，没有旧工具回退。每个版本实际验证过的 host 构建见
  [COMPATIBILITY.md](../../../COMPATIBILITY.md)
- Node.js 24.9+
- Git（本地 worktree；不需要网络访问）

## 安装

```bash
dsh plugin --profile web add dsh-tower
```

或在 DSH 内执行：`plugin_manager({ action: "install_bundle", target: "dsh-tower" })`。从本地 checkout 安装：

```bash
dsh plugin --profile web add github:louifinn/dsh-tower
```

Host 插件在 DSH 启动时加载：**安装或更新后需要重启 DSH**。

## 升级

### 从 3.0.0-rc.6 升级到 3.0.0-rc.7（预发布）：命名空间安全、撕裂提交互斥恢复、审查者轮次与手工唤醒收尾（#469、#459、#461、#423）

`3.0.0-rc.7` 是继 `3.0.0-rc.6` 之后的下一个预发布候选。它只包含有界缺陷修复与仅测试的守卫加固（#469、#459、#461、#464、#423，对应 M379–M383）以及仅文档的 ADR 0030 记录更新（#472）；不重新罗列 3.0 行为，也不新增功能。它只发布到 npm `next`，**绝不**发布到 `latest`；在稳定版 3.0.0 发布前 `latest` 保持 2.16.0，rc.7 不是稳定版 3.0.0。按 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)，切出 rc.7 会重置 72 小时 soak，计时从 rc.7 发布起重新计算。本页描述该候选；不声称 rc.7 已发布、已打 tag、CI 全绿或有 GitHub Release，也不声称 3.0.0 已稳定。rc.1 的全部破坏性变更与迁移步骤，以及 rc.2 的平台 shell 行为、rc.3 的守卫、rc.4 默认开启的自动清理与 rc.5/rc.6 的稳定性、宿主适配及归属/恢复行为仍然适用。

**无需数据迁移；schema 仍为 v5，配置表面未变。** 既有状态仍为 schema **v5**。rc.7 不新增运行时配置键、默认值、迁移命令、模型可见工具、审批门或 UI 布局：配置仍为 **83** 个键 / **24** 个 section，`tower_script` 仍为 **71** 个方法 / **15** 个命名空间（tower 71、worker 28、reviewer 26、survey 25、survey-sandbox 25），注册工具仍为 **3** 个（默认挂载 **2** 个），可见组件 **12** 个，进程内事件 **28** 个，持久自动事件 **16** 个具名类型、来自 **9** 个来源，稳定工具错误码 **60** 个，blocker/failure 注册表仍为 **49** 个 code（33 gate、15 merge、3 rebase）。唯一的状态形状新增是 #461 在既有 turn 记录上写入的可选证据字段 `acceptedReviewId`/`acceptedReviewAt`：它们是 schema v5 的可加可选字段，旧文档与已关闭轮次保持有效，不重写任何既有字段。#459 由 `tower.repo.doctor({})` 报告的 `commitLock` 的 `bytes`/`mtime`/`mtimeMs` 只是只读派生报告，不是新状态字段。无需手改 `state.json`，也无需添加运行时配置。照常重新安装或更新包（或使用下方升级脚本），重启 DSH，刷新打开的 Web Client 页面，并确认 `tower_mode` 的 `pluginVersion` 报告 `"3.0.0-rc.7"`。3.0.0 的宿主硬性下限仍为 DSH **`0.3.0-rc.2`+ 且提供 `ctx.ptcRuntime`**，已安装并实测的验证 pin 仍为 DSH **`0.4.0-rc.1`**；Node.js **24.9+** 不变。

> **回滚安全。** 照常保留升级前的 `state.json` 备份。rc.7 不运行迁移，也不改写历史记录；它只在审查者裁决被接受时追加可选轮次证据。若必须回滚到 rc.6，请恢复该备份，而不是手改 rc.7 写入的字段。

> **升级警告——自动清理仍默认开启，且不设宽限期。**
> rc.7 继续包含 rc.4 引入的自动清理（#405–#413），五个 `worktrees.autoCleanup` 键与默认值不变。已 attach 的 rc.4、rc.5 或 rc.6 部署沿用其生效设置。若从 rc.3 或更早版本升级，或尚未 attach 过包含该功能的构建，下方 rc.4 段的完整首次 attach 前警告仍然适用：升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即回收**升级前已存在**的合格记录，没有迁移标记、宽限期或既有标记要求。若要保留旧 checkout，必须在**启动并 attach 该构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`。已被清理删除的干净检出无法由 Tower 恢复。证据规则与边界见[自动清理指南](automatic-cleanup.md)。

**这对操作者、计划与审查者意味着什么。** 以下均为修复带来的行为后果，不是数据变换；rc.7 不运行迁移命令，也不编造历史事实。

- **命名空间字符串化不再到达 RPC 桥（#469）。** `tower.*` 命名空间是 Proxy，其语言级探测现在本地回答：`String(tower.verify)`、模板插值、`+ ""`、`toLocaleString()` 与 `Symbol.toPrimitive` 返回 `tower.<命名空间>`；`valueOf()` 返回命名空间自身；`JSON.stringify` 视其为空对象；`Object.prototype` 的反射辅助（`hasOwnProperty`、`isPrototypeOf`、`propertyIsEnumerable`、`__defineGetter__`、`__defineSetter__`、`__lookupGetter__`、`__lookupSetter__`）由原型回答；`__proto__` 与既有的 `then`、`toJSON`、`inspect`、`constructor`、`prototype` 一样返回 `undefined`。这些操作都不再派发 facade RPC，因此 `inspect(tower.verify)` 或 `String(tower.test)` 不会再变成对不存在的 `verify.toString`/`test.toString` 的调用，其未知方法拒绝过去会导致 Host 致命退出。真正不存在的未知方法名仍照常派发并以 `unknown-method` 拒绝：脚本失败，Host 保持存活，后续脚本照常执行。不新增或删除任何方法。
- **撕裂的 `state.commit.lock` 只在有证明时恢复，证据被保留（#459）。** `state.commit.lock` 是围住一次 state 重命名的短命互斥；Host 重启可能把它留成零字节或截断字节，过去这会让每次普通状态写入都卡在 `state-commit-busy`，直到人工强制清理。现在下一次状态写入（包括通过 `tower.repo.init` 进行的首次写入）会自动回收这种撕裂/不可读记录，但只在证明前一个写者已消失之后：本次写入在磁盘上持有携带自己 token 与 PID 的新鲜 `state.lock`，撕裂字节中可恢复出的 PID 没有存活进程，且提交记录的墙钟 mtime 至少已过 5000 ms 撕裂宽限期并早于该 state 锁的获取时间。坏字节被移到唯一的数字后缀 `.recovered-<timestamp><tick>` 备份（绝不删除），并追加一条操作者可见的 `type:"lock-recovered"` 活动行，记录锁路径、备份、字节数、mtime、PID 与证明。恢复审计以“待写入意图”先于移动落盘：若追加失败，本次写入以 `state-io-failed`（`details.reason:"commit-lock-recovery-audit-pending"`，点名备份与待写入意图）失败关闭，下一次状态写入在提交任何内容前先补写该行，期间出现的新存活提交互斥只被记录、字节保持不变。存活持有者（包括撕裂字节中命名了存活 PID 的情况）、没有可证明 PID 的可解析记录、尚新鲜的撕裂记录、以及在本会话取得 state 锁之后产生的记录一律不会被自动回收：此时锁被保留、写入被拒绝，`state-commit-busy` 给出锁的 `path`、`bytes`、`mtime`，在 `details.recovery` 与 `nextAction` 中给出确切恢复调用，并在 `details.autoRecovery.reason` 报告拒绝自动恢复的原因（`torn-fresh`、`not-torn`、`holder-alive`、`no-state-lock-proof`）。显式恢复调用仍是 `tower_script` 内通过 Tower 脚本接口发起的 `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` 调用；不带 `force` 时不可读记录以 `state-commit-lock-unreadable` 拒绝，并给出路径、字节数、mtime 与该调用；带 `force` 时其原始字节会被移动到备份。`tower.repo.doctor({})` 保持只读，并在其 `commitLock` 报告中给出互斥的 `bytes`/`mtime`/`mtimeMs`；`tower.lock.status({})` 同样只读，但不会暴露提交互斥的这些字节/mtime 事实；两者都绝不移动该记录。不新增配置键或状态字段。
- **成功的审查者轮次记为 `completed`，而不是 `died`（#461）。** 在运行轮次账本（`state.turns`）中，被接受的审查者裁决现在只在审查者仍打开的轮次上记下 `acceptedReviewId`/`acceptedReviewAt` 作为证据，不关闭轮次。轮次在审查者存活期间保持打开，只有在其普通 `report` 结束时经 `endAttemptInState` 才关闭为 `completed`，且要求同一打开轮次记录了已接受裁决。没有已接受裁决的报告、崩溃、配额失败、取消与中断仍保留 `died`/`cancelled`/`interrupted` 结果。worker 的轮次结束语义不变：`tower.mission.complete` 关闭为 `completed`，未完成 mission 的 worker 报告仍为 `died`。没有该标记的旧文档回退为在该打开轮次时间窗内查找同一 mission、同一 roster 名称的已接受审查者裁决记录，因此前一轮的裁决绝不会完成后来被唤醒的新轮次。`state.turns` 之外的持久 `reviewer-died` 保留与调度对账映射不变。
- **暂停调度器下的手工唤醒保持归属，并如实关闭唤醒轮次（#423）。** 全局调度器暂停（`mission.pauseScheduler`、`scheduler.workflow.status: "paused"`）只是调度门禁：它停止新的 DAG 准入、审查者与合并启动，绝不暂停、fence、中断或重新归类已被接受的手工唤醒。一旦 `agent.send({wake:true})` 登记了持久的 manual-owned 尝试且投递后的 `reconcileWokenTurn` 事务把 worker 节点置为 `active`/有属主，Host 目录证明该尝试存活期间反复的 attention tick 会保留手工属主、active 节点状态与打开的唤醒轮次——没有 `in-progress-unowned`/`active-unowned` 注意、没有自动暂停、没有第二个 worker、没有中断也没有调度器动作，重复的存活 tick 是空操作。若目录无法确认存活身份，沿用 #451 的失败关闭规则：持久手工属主保持 `owner-preserved unknown` 与 `manual-owner-preserved-liveness-unknown` 注意，且绝不复用。实际交付的代码修复在收尾一侧：手工唤醒不创建运行态 `state.attempts` 行，运行态解析器过去看不到它的结束，唤醒轮次可能一直打开。新增的 `resolveObservedIdleWakeAttemptsInState`（经 `resolveObservedAttempts` 接入 roster 扫描）只在权威 roster 观察确认绑定行 `inactive`（目录空闲）且没有运行态尝试行时动作：它把活动的 manual-owned 计划尝试在同一扫描写入中结算为 `terminal`/`failed`（仅当 mission 已完成、已合并或已放弃时才为 `completed`），保留 `owner: "manual"` 并给出真实的 `manual-attempt-held` 操作者选择注意，同时把打开的唤醒轮次关闭为 `died` 并写入非空 `closedAt`。弱、陈旧或缺失观察绝不关闭轮次或结算尝试。对已记录被接受裁决的手工唤醒审查者，裁决结算已把尝试结算为 `completed` 并归还属主，同一权威空闲观察只关闭其关联的仍打开唤醒轮次为 `completed`，冻结的终态尝试保持不变；重复空闲扫描是空操作。campaign 的计划周期已归档时，扫描只读水化并校验归档权威，以同一空闲唤醒候选规则分类：仅终态轮次关闭时，紧凑关闭指针与归档字节保持不变，不产生重复的 `plan-cycle-<N+1>`；只有必须结算的活动手工尝试才会恢复并重开归档权威。`tower.mission.complete` 仍关闭唤醒轮次 `completed` 并原子归还属主；显式中断仍关闭为 `interrupted` 并 fence 绑定尝试；对计划节点的 `mission.update({status:"active"})` 仍以 `plan-lifecycle-owned` 拒绝且不追加任何记录。非计划旧式唤醒轮次保持历史行为。
- **仅测试守卫，无运行时行为（#464）。** `tests/property-harness.test.mjs` 与源码分析器 `tests/property/helpers/harness-guard.mjs` 现在要求 `tests/property/**/*.prop.mjs` 中每个属性都经共享 `runProperty` harness 注册并遵循文档化的分层算术（PR：3 个固定种子 × 100 个生成输入；long：1 个种子 × 2,000 个输入），拒绝未列入允许列表的 `numRuns` 覆盖，以及三个旧 `plan-*` 文件的窄版本化允许列表之外的所有直接 `fc.assert`/`fc.check` 调用，并把文档中记录的字面输入计数与从源码重算的计数比对。它只改变测试与文档；已交付代码、配置、状态与工具不受影响。

**步骤。**

1. **从 rc.3 或更早版本升级时，在首次 attach 前行动。** 若升级前已有的合格干净已合并主工作树、已结束 survey 的 sandbox、review checkout 或遗留壳需要保留，请按下方 rc.4 段与[自动清理指南](automatic-cleanup.md)所述，在启动并 attach rc.7 **之前**在 profile 和/或仓库配置中把生效的 `worktrees.autoCleanup.enabled` 设为 `false`。若已 attach 过 rc.4、rc.5 或 rc.6，其生效清理设置原样继续适用；随时可在 `tower_script` 内用只读的 `await tower.repo.cleanup({})` 查看。
2. **用 rc.7 升级脚本从现有 rc.6 profile 更新已安装的包。** 例如从 3.0.0-rc.7 发布 checkout 运行；试运行不写入任何内容：

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.7
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.7 --apply
   ```

   `--apply` 把 `package.json`/`pnpm-workspace.yaml` 备份为 `.bak-3.0.0-rc.7`，把 `dsh-tower` 依赖钉为 `3.0.0-rc.7`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.7`，在 profile 内运行 `pnpm install --prefer-offline` 并在有限窗口内等待安装后的版本；它绝不重载或启动 Host，失败时按字节恢复 profile。profile 内自带的旧 rc.4 脚本早于 #416 恢复逻辑，遇到非 TTY 清理拒绝或仍钉住旧版的过期锁文件时仍可能停止；请优先使用上面的 rc.7 脚本，或在 rc.7 已就位后运行新安装的 rc.7 脚本并传入 `--version 3.0.0-rc.7 --apply`。随后在 profile 目录验证：

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.7
   ```

3. **重启 DSH 并确认。** 替换包后重启 DSH（若环境支持也可重载 Host/profile），并刷新打开的 Web Client 页面。`tower_mode` 应报告 `pluginVersion: "3.0.0-rc.7"` 及符合预期的 `allowAgentControl`；在 `tower_script` 内运行 `inspect(await tower.repo.doctor({}))` 可看到当前 `ptc-runtime`/`workspace-identity` 及条件行。无需状态编辑或迁移命令；既有 rc.6 计划记录、权威账本与 `legacy / unknown-provenance` 标注按原样读取。若 Host 停止留下了撕裂的 `state.commit.lock`，下一次状态写入只在上面的证明成立时自动恢复，并把原始字节保留在 `.recovered-*` 备份、追加一条 `lock-recovered` 活动行；若写入仍报告 `state-commit-busy`，请阅读其 `path`/`bytes`/`mtime`、`details.autoRecovery.reason` 与 `details.recovery`，仅在确认没有 Tower 写者活动后使用点名的 `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` 调用。审查者与 worker 的提示词或配置无需修改。
4. **从 2.16.0 或更早版本升级、从 rc.1 跳过后继候选，或跳过了部分 3.0 迁移步骤**，请继续按下方 rc.6、rc.5、rc.4、rc.3、rc.2 与 rc.1 章节操作，把其中命令的目标版本写为 `3.0.0-rc.7`。此前全部破坏性说明、shell 与守卫行为以及 rc.4 的自动清理首次 attach 前保留警告仍然适用。

**验证边界。** rc.7 的真实挂载冒烟在 Windows 主机、DSH `0.4.0-rc.1` 上实测；POSIX `bash` 路径仍由离线平台测试与 Linux CI 矩阵覆盖，此处不声称已本地实测 POSIX 宿主。实测发布证据记录在最新 [COMPATIBILITY.md](../../../COMPATIBILITY.md) 行中。本指南不声称 rc.7 已发布到 npm、已打 tag、已有 CI 结果或已创建 GitHub Release。

### 从 3.0.0-rc.5 升级到 3.0.0-rc.6（预发布）：权威计划修订、尝试归属与恢复（#443）

`3.0.0-rc.6` 是继 `3.0.0-rc.5` 之后的下一个预发布候选。它交付 #443——hot-edit 时间域、持久执行归属与恢复功能，含子票 #444–#455（M363–M374）以及仅测试的 CI 稳定性加固；不重新罗列 3.0 行为。它只发布到 npm `next`，**绝不**发布到 `latest`；在稳定版 3.0.0 发布前 `latest` 保持 2.16.0，rc.6 不是稳定版 3.0.0。按 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)，切出 rc.6 会重置 72 小时 soak，计时从 rc.6 发布起重新计算。本页描述该候选；不声称 rc.6 已发布、已打 tag、CI 全绿或有 GitHub Release，也不声称 3.0.0 已稳定。rc.1 的全部破坏性变更与迁移步骤，以及 rc.2 的平台 shell 行为、rc.3 的守卫、rc.4 默认开启的自动清理与 rc.5 的稳定性/宿主适配仍然适用。

**无需数据迁移；schema v5 可加增量，不新增运行时配置。** 既有状态仍为 schema **v5**。新增的权威账本（`plan.revisionLog[]`、`plan.attemptLog[]`、`plan.evidenceLog[]`、`plan.legacyResolutions[]`、`plan.cycle` 及相关可加字段）均为可选，存在时失败关闭地严格校验；rc.6 不新增运行时配置键、默认值、迁移命令、模型可见工具、审批门或 UI 布局。配置仍为 **83** 个键 / **24** 个 section，注册工具仍为 **3** 个、默认挂载 **2** 个，可见组件 **12** 个，进程内事件 **28** 个，持久自动事件 **16** 个具名类型、来自 **9** 个来源，稳定工具错误码 **60** 个均不变。blocker/failure 注册表增至 **49** 个 code（33 gate、15 merge、3 rebase），`tower_script` 增至 **71** 个方法 / **15** 个命名空间（tower 71、worker 28、reviewer 26、survey 25、survey-sandbox 25），新增下述六个仅 tower 可调用的方法。无需手改 `state.json`，也无需添加运行时配置。照常重新安装或更新包（或使用下方升级脚本），重启 DSH，刷新打开的 Web Client 页面，并确认 `tower_mode` 的 `pluginVersion` 报告 `"3.0.0-rc.6"`。3.0.0 的宿主硬性下限仍为 DSH **`0.3.0-rc.2`+ 且提供 `ctx.ptcRuntime`**，已安装并实测的验证 pin 仍为 DSH **`0.4.0-rc.1`**；Node.js **24.9+** 不变。

> **回滚安全。** 新增的只追加修订、尝试、证据与周期账本一旦由 rc.6 写入即成为权威。持久状态含有这些记录后，靠安装旧版 Tower 二进制回滚不是受支持的数据路径。请保留升级前的 `state.json` 备份；若必须回滚，恢复该备份，而不是删除或手改 rc.6 字段。

> **升级警告——自动清理仍默认开启，且不设宽限期。**
> rc.6 继续包含 rc.4 引入的自动清理（#405–#413），五个 `worktrees.autoCleanup` 键与默认值不变。已 attach 的 rc.4 或 rc.5 部署沿用其生效设置。若从 rc.3 或更早版本升级，或尚未 attach 过包含该功能的构建，下方 rc.4 段的完整首次 attach 前警告仍然适用：升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即回收**升级前已存在**的合格记录，没有迁移标记、宽限期或既有标记要求。若要保留旧 checkout，必须在**启动并 attach 该构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`。已被清理删除的干净检出无法由 Tower 恢复。证据规则与边界见[自动清理指南](automatic-cleanup.md)。

**这对计划、操作者与审查者意味着什么。** 以下均为已交付特性带来的行为与兼容后果，不是数据变换；rc.6 不运行迁移命令，也不编造历史事实。

- **权威计划修订（#444）。** `mission.hotEdit({ expectedRevision, operations })` 继续使用 compare-and-set。每个被接受的编辑推进 `plan.revision` 一次，并追加一条不可变完整修订记录（含可重放快照/摘要）；拒绝、陈旧或无效编辑不占用修订号也不留记录。`mission.planDag` 可重放保留的修订或尝试；缺失或 legacy 修订报告 `available:false`。编辑只影响尚未开始且经声明依赖边可达的节点，作废旧修订的待领取自动意图，永不改写既有快照、证据或历史。
- **冻结尝试与绑定证据（#445）。** 调度器 claim 先持久提交一个 scheduler-owned 尝试（不复用的 `attemptId`、冻结的 `planRevision`、节点输入摘要与完整输入快照），再调用 Host。重执行始终是新尝试与新快照。review、证据与已落地合并的接受绑定到实际执行的 `(planRevision, inputDigest, attemptId, reviewedCommit)` 元组：旧 verdict 保留为历史，但新修订或新尝试须自行取得适用证据，不能继承旧的通过。
- **手工归属必须登记并受约束（#446）。** 在 plan-bearing 节点上，`agent.spawn`、暖恢复与符合条件的 `agent.send({ wake: true })` 在任何 Host 启动前先登记独立 manual-owned 尝试、当前修订的冻结快照与经审计的 acquire；向运行中的属主发送普通消息或 steer 不改变任何归属。该节点未开始的调度 pending intent 被原子取代，手工/接管尝试与调度器共用 `spawn.maxLiveWorkers` 容量，在线转移不释放槽位。对 plan 节点直接 `mission.update`/`mission.updateMany` 生命周期或 plan-bearing scope 补丁会被拒绝并指引改用 `mission.hotEdit`、调度器门禁或归属感知操作；非 plan mission 保留旧手工语义。此前直接补丁 plan 节点生命周期或 scope 的集成必须迁移到这些路径。
- **在线转移与显式 takeover（#447）。** 在 plan 节点上，`agent.takeover` 对运行中的 scheduler-owned 尝试做原地转移（同一 attempt ID、worker 继续运行，不 stop、不 fence、不重启），记录完整审计动作并只停止该节点的调度推进。对未开始的 planned 节点，它原子作废未领取的 pending intent，并以当前修订新建 manual-owned 尝试。终态或不合格目标及 worker/reviewer 调用者被拒绝且零写入。已 fenced 尝试只有在新确认停止证据齐备后才可替换。非 plan 旧 mission 的陈旧 roster 替换语义不变。
- **先落栅栏再取消、首终态胜出、完成自动归还（#448）。** 在绑定计划尝试的行上，`agent.interrupt` 在状态锁内先提交 `fenced`、fence/动作审计与取消意图，然后才请求 Host 取消。fenced 尝试永不恢复写权；超时、回调返回、错误或重启不确认停止，迟到 completion/failure/verdict/evidence/merge 只追加隔离记录，对节点、证据、合并、归属或调度零影响。只有当前拥有且未 fenced 的尝试可写终态：首个写入胜出并留下不可变回执，相同重试幂等且零写入，冲突结果拒绝并隔离。被接受的 manual 完成在同一事务自动归还归属给调度器（暂停时持久保留，resume 前不自动推进下一步）；失败保持 held，等待显式操作者选择。
- **新鲜确认停止才可替换（#449）。** 新增仅 tower 可调用的 `agent.confirmStop({ attemptId })`，只有新鲜、权威且绑定到该尝试的 Host 子代理目录观察明确报告其已 inactive 时，才追加不可变 confirmed-stop 证据。超时、回调返回/错误、roster/catalog 缺失、目录不可读、重启或仅凭 fence 本身均被拒绝且不写确认。确认不会解封或终结旧尝试；确认前替换或新 `agent.spawn` 仍被拒，确认后的新尝试获得新 attempt ID、当前修订快照与新运行身份，旧记录保持不变。被 fenced 的计划身份不会被自动唤醒。
- **显式失败选择（#450）。** 新增仅 tower 可调用的 `agent.returnForRetry({ attemptId, reason })`、`agent.releaseWithoutRetry({ attemptId, reason })` 与 `agent.releaseOwnership({ attemptId, reason })`（可选 `callRef`），仅适用于 held manual 尝试。`returnForRetry` 追加经审计、首胜的归还并释放手工归属，由正常调度策略决定未来准入；它绝不启动、spawn、清除暂停或门禁，也不复用旧尝试。`releaseWithoutRetry` 释放归属并把 active/planned 节点停为 paused，同时写入跨 tick、resume 与 reopen 阻止自动重试的持久屏障。`releaseOwnership` 只释放归属声明标签，不改生命周期、任务、计划、门禁、证据或 worktree，同样写入持久不自动重试屏障。普通 release 从不重试，这些选择也都不是自动的。
- **重启恢复与未知存活（#451）。** 恢复只从持久权威加新鲜观察派生。Host 不可读、缺席、超时或部分事实均为显式 `unknown`；持久 owner、冻结快照与容量在 attention 下保留，绝不自动转移、重试或宣告死亡。scheduler-owned 的 unknown/gone 尝试保持 active 且 blocked/attention；未知的手工归属由操作者显式解决。新增仅 tower 可调用的 `agent.cancelUnlaunchedAttempt({ attemptId, reason })` 只用于已证明从未请求 Host 启动的当前 active scheduler-owned 尝试：它写入首胜终态 `cancelled` 回执、经审计动作，清除陈旧 claimed pending 标记并原子结算关联未启动运行行。一旦持久记录了激活意图（在每次 Host 启动前记录），尝试即不再被证明未启动，会以 blocked/attention 拒绝。`mission.planDag` 与 `mission.schedulerStatus` 现暴露 `stopGates`、恢复观察/派生与合法的操作者下一步动作。
- **旧版来源明确标注，绝不编造（#452）。** 没有新权威元数据的 rc.6 之前计划记录仍可读取且字节不变，读取时投影为 `legacy / unknown-provenance`。读取或解决它们不会合成 attempt、owner、修订、快照、confirmed stop、时间戳或证据。未解决的 legacy active-unowned 节点拒绝内容编辑、隐式 spawn 或自动接管；仅 tower 可调用的 `agent.resolveLegacy({ missionId, outcome, reason })` 记录显式操作者证明：`stopped` 应用既有 `active → paused` 生命周期（`pauseCause: "user"`），`abandoned` 应用既有 abandon 生命周期且不绕过其守卫或 review/merge 门禁。`plan.legacyResolutions[]` 持久条目首胜、经审计，同结果幂等（冲突结果拒绝），本身不授予重试或新执行。非 plan 旧记录不受影响。
- **完整保留与归档连续性（#453）。** 一个周期的每条修订、尝试、证据、fence、confirmed stop、隔离记录与终态回执全部保留，不再滚动裁剪；分页与活动轮转从不删除权威。campaign 关闭将完整热权威原样复制到不可变 `archive/plan-cycles/plan-cycle-N.json`，热计划压缩为归档指针；读取会水化归档，合法热编辑或后续执行先重载归档、开启下一周期并继续单调修订/尝试序列，不丢失、不重编号旧记录。陈旧重放被 CAS 拒绝，已关闭周期对调度 tick 不动作。
- **按角色分离的审计与只读 doctor 差异（#454）。** `mission.planDag` 保持有界默认输出；tower/操作者可用 `auditOffset`/`auditLimit` 选择获取完整分页的 `ownershipAudit`（owner、含 actor/role/time/ref/有界 reason 的有序动作、fence、confirmed-stop 新鲜度、隔离、终态回执与所需操作者动作），并重放任意保留尝试/修订。worker 与 reviewer 只能看到自己的尝试身份、冻结输入快照/摘要与必要状态，永远看不到操作者审计、他人 reason/ref 或已撤回修订快照；`mission.schedulerStatus` 与恢复投影同样按角色脱敏。账本与投影只含受限元数据，不含凭据、Bearer、原始 prompt、原始 tool 输出、转录、推理或报告（既有受访问控制的原始 mission completion 存储不变）。`tower.repo.doctor({})` 新增只读 `plan-ownership` 差异行，标记权威与派生视图不一致及所需操作者动作，绝不自动修复或从派生数据写回权威。
- **手工 provisioning 与 Tower 自身的自动后台写入串行化（#470）。** 变更型前台调用现在从状态准备、两阶段 Git 工作开始一直持有同一仓库前台区段直到调用结算。在唯一模型入口上，这落实于 `host/facade-runtime.js` 的真实 `tower_script` facade 边界（`tower.agent.spawn`、`tower.agent.takeover` 及所有其他真正变更型 facade 方法），而不再仅依赖传统 `define()` 工具包装；持久前台 job（`host/job-runtime.js`）以及直接 merge/teardown（`app/tower.js`）也持有同一共享前台区段与 cleanup 前台区段。Tower 默认开启的自动写入——调度器 drain（含自动 worker/reviewer spawn）、roster watchdog 进度轮与自动 cleanup 轮——每仓库一次只通过共享门闸运行一个。已在执行的轮先结算，调用才读取状态；期间到达的写入延后且绝不半写：调度 tick 在最后一个前台区段结束后重新武装，watchdog 在下一次心跳重试，被延后的 cleanup 轮在固定去抖窗口后重排；其他自动写入排在活跃后台区段之后，不与它并发。调度器 drain 把自身的后台区段所有权令牌交给内部自动 merge，因此受支持的 `scheduler.autoMerge: true` 在其自身后台区段内不会等待自身，同时仍与独立前台调用和其他自动写入互斥。因此手工 spawn 不会仅因 Tower 自身推进状态 revision 而以可重试 `stale-base` 回滚或竞态成重复启动。外部写入者不受影响，仍以 `stale-base` 失败关闭；手工/调度归属、fencing 与历史不变，正常生产中的调度器、watchdog 与 cleanup 仍默认开启。自行驱动手工 spawn 的测试通过 ordinary-host 的显式 `scheduler: false` / `watchdog: false` 接缝（与既有 `cleanup: false` 并列）退出；不新增运行时配置键。

**步骤。**

1. **从 rc.3 或更早版本升级时，在首次 attach 前行动。** 若升级前已有的合格干净已合并主工作树、已结束 survey 的 sandbox、review checkout 或遗留壳需要保留，请按下方 rc.4 段与[自动清理指南](automatic-cleanup.md)所述，在启动并 attach rc.6 **之前**在 profile 和/或仓库配置中把生效的 `worktrees.autoCleanup.enabled` 设为 `false`。若已 attach 过 rc.4 或 rc.5，其生效清理设置原样继续适用；随时可在 `tower_script` 内用只读的 `await tower.repo.cleanup({})` 查看。
2. **用 rc.6 升级脚本从现有 rc.5 profile 更新已安装的包。** 例如从 3.0.0-rc.6 发布 checkout 运行；试运行不写入任何内容：

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.6
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.6 --apply
   ```

   `--apply` 把 `package.json`/`pnpm-workspace.yaml` 备份为 `.bak-3.0.0-rc.6`，把 `dsh-tower` 依赖钉为 `3.0.0-rc.6`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.6`，在 profile 内运行 `pnpm install --prefer-offline` 并在有限窗口内等待安装后的版本；它绝不重载或启动 Host，失败时按字节恢复 profile。profile 内自带的旧 rc.4 脚本早于 #416 恢复逻辑，遇到非 TTY 清理拒绝或仍钉住旧版的过期锁文件时仍可能停止；请优先使用上面的 rc.6 脚本，或在 rc.6 已就位后运行新安装的 rc.6 脚本并传入 `--version 3.0.0-rc.6 --apply`。随后在 profile 目录验证：

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.6
   ```

3. **重启 DSH 并确认。** 替换包后重启 DSH（若环境支持也可重载 Host/profile），并刷新打开的 Web Client 页面。`tower_mode` 应报告 `pluginVersion: "3.0.0-rc.6"` 及符合预期的 `allowAgentControl`；在 `tower_script` 内运行 `inspect(await tower.repo.doctor({}))` 可看到当前 `ptc-runtime`/`workspace-identity` 及条件行。无需状态编辑或迁移命令。既有计划记录以 `legacy / unknown-provenance` 只读标注；若需处理未解决的 legacy active-unowned 节点，先用 `await tower.mission.planDag({})`/`tower.repo.doctor({})` 只读查看，再用仅 tower 可调用的 `tower.agent.resolveLegacy({ missionId, outcome: "stopped"|"abandoned", reason })` 记录显式选择。审查者与 worker 无需修改提示词或配置；他们只能看到自己尝试的冻结输入与摘要。
4. **从 2.16.0 或更早版本升级、从 rc.1 跳过后继候选，或跳过了部分 3.0 迁移步骤**，请继续按下方 rc.5、rc.4、rc.3、rc.2 与 rc.1 章节操作，把其中命令的目标版本写为 `3.0.0-rc.6`。此前全部破坏性说明、shell 与守卫行为以及 rc.4 的自动清理首次 attach 前保留警告仍然适用。

**验证边界。** rc.6 的真实挂载冒烟在 Windows 主机、DSH `0.4.0-rc.1` 上实测；POSIX `bash` 路径仍由离线平台测试与 Linux CI 矩阵覆盖，此处不声称已本地实测 POSIX 宿主。实测发布证据记录在最新 [COMPATIBILITY.md](../../../COMPATIBILITY.md) 行中。本指南不声称 rc.6 已发布到 npm、已打 tag、已有 CI 结果或已创建 GitHub Release。

### 从 3.0.0-rc.4 升级到 3.0.0-rc.5（预发布）：稳定性与 DSH 0.4.0-rc.1 适配

`3.0.0-rc.5` 是继 `3.0.0-rc.4` 之后的下一个预发布候选。它只包含稳定性与宿主兼容波次（#416–#422、#442，M356–M361），不新增功能，也不重新罗列 3.0 行为。它只发布到 npm `next`，**绝不**发布到 `latest`；在稳定版 3.0.0 发布前 `latest` 保持 2.16.0，rc.5 不是稳定版 3.0.0。按 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)，切出 rc.5 会重置 72 小时 soak，计时从 rc.5 发布起重新计算。本页描述该候选；不声称 rc.5 已发布、已打 tag、CI 全绿或有 GitHub Release，也不声称 3.0.0 已稳定。rc.1 的全部破坏性变更与迁移步骤，以及 rc.2 的平台 shell 行为、rc.3 的守卫行为与 rc.4 的默认开启自动清理行为仍然适用。

**无需数据迁移，也没有新增运行时配置。** 既有状态仍为 schema **v5**：rc.5 不新增、移除或改写任何 state 字段、schema 版本、配置键、默认值、迁移命令、注册工具、`tower_script` 方法、事件或错误码。配置表面仍为 **83** 个键 / **24** 个 section（包括 rc.4 的五个 `worktrees.autoCleanup` 布尔键），facade 仍为 **65** 个方法 / **15** 个命名空间，注册工具 **3** 个、默认挂载 **2** 个，可见组件、事件、错误码与 blocker 码均不变。本次升级无需手改 `state.json`，也无需添加任何运行时配置。照常重新安装或更新包，重启 DSH，刷新打开的 Web Client 页面，并确认 `tower_mode` 的 `pluginVersion` 报告 `"3.0.0-rc.5"`。3.0.0 的宿主硬性下限仍为 DSH **`0.3.0-rc.2`+ 且提供 `ctx.ptcRuntime`**，已安装并实测的验证 pin 现为 DSH **`0.4.0-rc.1`**；Node.js **24.9+** 不变。

> **升级警告——自动清理仍默认开启，且不设宽限期。**
> rc.5 继续包含 rc.4 引入的自动清理（#405–#413），五个 `worktrees.autoCleanup` 键与默认值不变。已 attach rc.4 的部署沿用其生效设置。若从 rc.3 或更早版本升级，或尚未 attach 过包含该功能的构建，下方 rc.4 段的完整首次 attach 前警告仍然适用：升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即回收**升级前已存在**的合格记录，没有迁移标记、宽限期或既有标记要求。若要保留旧 checkout，必须在**启动并 attach 该构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）把生效的 `worktrees.autoCleanup.enabled` 设为 `false`。已被清理删除的干净检出无法由 Tower 恢复。证据规则与边界见[自动清理指南](automatic-cleanup.md)。

**本次升级为你修复了什么。**

- **非 TTY 终端的 profile 升级（#416，M356）。** `scripts/upgrade-profile.mjs` 现在对两类常见非交互安装状态自动恢复一次：过期/旧锁文件（`ERR_PNPM_OUTDATED_LOCKFILE`，例如锁文件仍钉住上一个 `dsh-tower` 预发布版）与非 TTY 的依赖目录清理拒绝（`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`）。该唯一重试显式使用 `--no-frozen-lockfile`，并在 pnpm 子进程环境中设置 `CI=true`、移除继承的 `npm_config_frozen_lockfile`；既有的损坏锁文件恢复（#308）仍只在继承环境中以 `--fix-lockfile` 重试。绝不启动第三次尝试，release-age/解析策略拒绝绝不重试。成功输出与自动恢复耗尽时的后续步骤只列出实际使用的参数与环境；任何失败仍按字节恢复 `package.json`、`pnpm-workspace.yaml` 与 `pnpm-lock.yaml`（或移除重试创建的锁文件），绝不留下任何 exclude 写入。
- **DSH 0.4.0-rc.1 上的计划自动审查（#442，M361）。** 已验证宿主 pin 移至 `0.4.0-rc.1`，该宿主移除了子代理结构化输出（`outputSchema` 与 `structured`）。计划自动审查仍默认关闭（`plan.autoReview.enabled: false`），既有配置键全部保留。启用后，审查者被要求在**最终助手文本中给出一个原始 JSON 对象**（无说明文字、无 Markdown 代码围栏），Tower 不发送 `outputSchema`，并忽略任何旧 `structured` 字段。Tower 先检查 `stopReason` 再读取文本：只有 `completed` 可以携带裁决；`refusal` 记为 `reviewer-refused`，`error` 记为 `reviewer-error`，`max-tokens` 记为 `reviewer-truncated`，`aborted`、缺失或任何其他原因记为 `reviewer-incomplete`；畸形或非文本输出记为 `reviewer-invalid-verdict`。所有非 pass、非 `needs-human` 的结果都失败关闭为持久 `needs-human` 行，附阻塞 finding 与建议，mission 不会 spawn；`revise` 或 `reject` 这类契约外的字面值属于无效文本，不是决定。人类 pass/revise/reject 仍是经审计的 `userQuestions` 决定。受保护的 Host 读取已在安装的 `0.4.0-rc.1` 包上重新实测，真实挂载冒烟也在 DSH `0.4.0-rc.1` 上通过。
- **清理与合并的协调（#418、#419，M358）。** 自动清理现在会等待或让位于活跃的前台变更型工具工作，不再与其争夺状态 revision。前台工作期间到点的清理轮会合并记录为一个延后的待处理扫描，并在最后一个前台区段结束后运行，因此扫描只是延迟而不会丢失。已在 Git 落地的合并提交，即使合并运行期间其他写入者推进了状态 revision，也会被如实记录；若无法自动记录，则返回可重试的恢复结果，携带 `mergeLanded: true` 与精确的 `reconcile` 调用，不要再次合并。没有已落地提交的失败合并仍失败关闭。
- **诊断与 inspect 视图（#420–#422，M359–M360）。** doctor 与操作者补救建议现在只点名可调用的 3.0 工具或 `tower_script` facade 调用，不再点名已退役的直接 `tower_*` 工具；对 `mode.denyTools` 的十个旧名称，doctor 报告违规配置索引及可调用的 `tower_mode` 或 facade 替代调用。诊断路径泄漏 oracle 与平台无关，并覆盖被取消的运行。每个已声明的只读 inspect 视图都通过生产 `tower_script` 方法可达或被明确列为内部专用；`tower_inspect` 仍是内部投影，不是新的模型工具，调用方无需采取动作。
- **可移植的性能门禁（#417，M357）。** 开发者/CI 性能门禁只把报告与同一 runner 类别的基线捕获比较，拒绝跨类别或混来源比较，校验每个捕获各自的测量块，并提供确定性的 `node scripts/perf-gate.mjs --reports <run1>,<run2>,...` 复判模式。这不改变插件运行时行为或配置。

**步骤。**

1. **从 rc.3 或更早版本升级时，在首次 attach 前行动。** 若升级前已有的合格干净已合并主工作树、已结束 survey 的 sandbox、review checkout 或遗留壳需要保留，请按下方 rc.4 段与[自动清理指南](automatic-cleanup.md)所述，在启动并 attach rc.5 **之前**在 profile 和/或仓库配置中把生效的 `worktrees.autoCleanup.enabled` 设为 `false`。若已 attach 过 rc.4，其生效清理设置原样继续适用；随时可在 `tower_script` 内用只读的 `await tower.repo.cleanup({})` 查看。
2. **用 rc.5 升级脚本从现有 rc.4 profile 更新已安装的包。** 例如从 3.0.0-rc.5 发布 checkout 运行；试运行不写入任何内容：

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.5
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.5 --apply
   ```

   `--apply` 把 `package.json`/`pnpm-workspace.yaml` 备份为 `.bak-3.0.0-rc.5`，把 `dsh-tower` 依赖钉为 `3.0.0-rc.5`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.5`，在 profile 内运行 `pnpm install --prefer-offline` 并在有限窗口内等待安装后的版本；它绝不重载或启动 Host，失败时按字节恢复 profile。profile 内自带的旧 rc.4 脚本早于 #416 恢复逻辑，遇到非 TTY 清理拒绝或仍钉住 rc.4 的过期锁文件时仍可能停止；请使用上面的 rc.5 脚本，或在 rc.5 已就位后运行新安装的 rc.5 脚本并传入 `--version 3.0.0-rc.5 --apply`。随后在 profile 目录验证：

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.5
   ```

3. **重启 DSH 并确认。** 替换包后重启 DSH（若环境支持也可重载 Host/profile），并刷新打开的 Web Client 页面。`tower_mode` 应报告 `pluginVersion: "3.0.0-rc.5"` 及符合预期的 `allowAgentControl`；在 `tower_script` 内运行 `inspect(await tower.repo.doctor({}))` 可看到当前 `ptc-runtime`/`workspace-identity` 及条件行。无需状态编辑或迁移命令。若你使用计划自动审查，上述最终文本 JSON 裁决与失败关闭的 `stopReason` 处理无需你修改提示词或配置。
4. **从 2.16.0 或更早版本升级、从 rc.1 跳过后继候选，或跳过了部分 3.0 迁移步骤**，请继续按下方 rc.4、rc.3、rc.2 与 rc.1 章节操作，把其中命令的目标版本写为 `3.0.0-rc.5`。此前全部破坏性说明、shell 与守卫行为以及 rc.4 的自动清理首次 attach 前保留警告仍然适用。

**验证边界。** rc.5 的真实挂载冒烟在 Windows 主机、DSH `0.4.0-rc.1` 上实测；POSIX `bash` 路径仍由离线平台测试与 Linux CI 矩阵覆盖，此处不声称已本地实测 POSIX 宿主。实测发布证据记录在最新 [COMPATIBILITY.md](../../../COMPATIBILITY.md) 行中。本指南不声称 rc.5 已发布到 npm、已打 tag、已有 CI 结果或已创建 GitHub Release。

### 从 3.0.0-rc.3 升级到 3.0.0-rc.4（预发布）：自动清理默认开启——请在首次 attach 前行动（#405–#414）

`3.0.0-rc.4` 是继 `3.0.0-rc.3` 之后的下一个预发布候选：新增默认开启的自动清理（#405–#412，用户文档 #413）以及 npm 12 `pack:check` 修复（#414）。它只发布到 npm `next`，**绝不**发布到 `latest`；在稳定版 3.0.0 发布前 `latest` 保持 2.16.0，rc.4 不是稳定版 3.0.0。按 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)，切出 rc.4 会重置 72 小时 soak，计时从 rc.4 发布起重新计算。rc.1 的全部破坏性变更与迁移步骤，以及 rc.2 的平台 shell 行为与 rc.3 的守卫行为仍然适用。对既有状态没有移除或重写任何 state 字段、schema 版本、配置键或迁移命令：状态仍为 schema **v5**，无需数据迁移；但自动清理是默认行为变更，具有下文所述的真实删除效果。

> **升级警告——行为默认改变，且不设宽限期。**
> 下一个支持该功能的 3.0 预发布候选 `3.0.0-rc.4` **默认开启**自动清理。本页描述该候选；不声称 `3.0.0-rc.4` 已发布、已打 tag、CI 全绿，也不声称 `3.0.0` 已稳定。升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发就可能立即删除满足与新增合并工作相同证据规则的**升级前已存在** checkout。没有迁移标记、没有宽限期、没有新 state 字段，也不要求已有标记。若要保留旧 checkout，请在**启动并 attach 升级构建之前**在 profile 和/或仓库配置中设置 `worktrees.autoCleanup.enabled: false`。已被清理删除的干净检出无法由 Tower 恢复。

**升级改变了什么。** 既有 state 原样读取。升级构建启动并 attach 后，首次真实触发就评估既有记录，无需等待新 merge：

- `merged` mission 仍记录、仍在该记录合并 tip 处 Git 注册的干净主工作树可被删除（A 类）；已记录但目录经证明已缺失的已合并主工作树可被补记（B 类）；A/B 随后都只尝试安全 `git branch -d`；
- 已结束（`completed` 或 `abandoned`）且仍记录 `sandbox` 的 survey，在既有 liveness 规则证明无 live owner 时可回收其可丢弃 sandbox（C 类，`includeSandboxes: true`）；
- `merged` mission 中仍记录可丢弃 `reviewCheckout` 的非活跃、未预留 roster 条目，其 checkout 可被回收（D 类，`includeReviewCheckouts: true`）；
- 生效 worktree 根目录的直接真实子目录若完全为空，或只含 Tower 已登记且规范目标与记录基线目标一致的 `node_modules` 目录链接，可被回收（F 类，`includeLeftovers: true`）。

对 A/B 主工作树，dirty 工作树、HEAD 已移动、合并证据缺失或不一致（`merge-evidence-missing`）、未注册、根外或归属不明确项、未知或部分遗留内容以及被禁用类别都会带稳定理由保留，不执行自动动作；C survey sandbox 与 D review checkout 即使 dirty 或 detached 仍可丢弃，只保留其各自的所有权与可用性等安全理由。**Abandoned A/B/D 默认保持不动：** `includeAbandoned` 为 `false`，所以原本合格的 abandoned A/B/D 行保留 `status-not-merged`。设置 `includeAbandoned: true` 是显式 opt-in（需 `enabled: true`，D 还需 `includeReviewCheckouts: true`），只有既有 liveness 规则证明该 mission 所有非终态 roster 行均为 `gone` 后才允许 abandoned A/B/D：abandoned A 仍要求经证明归属的干净 checkout，不要求合并 tip 证据；abandoned B 要求可证明目录缺失且不重建任何内容；abandoned D 要求非活跃、未预留 roster 条目（dirty/detached 可丢弃），且只清除其记录的 checkout。`completed` 与 `abandoned` survey 的 sandbox 只受 `includeSandboxes` 控制，遗留壳只受 `includeLeftovers` 控制。E 类未记录的已注册 worktree 只作 advisory，绝不自动删除；G/H/I（根目录非 worktree 内容、根外 worktree 与没有合格已记录 worktree 的分支）不在自动作用域内。

**已合并运行时的实际时机。** 在生产中启动 DSH 并 attach Tower 是被动的：Host 为每仓库安装状态提交钩子，但不武装定时器。纯读取（如 `tower.repo.cleanup({})`、`tower.repo.status({})`、doctor、roster 或 gate 视图）、dryRun 预览以及被拒绝或未授权的调用都不做任何事。初始 250 ms 轮由首次**已提交的持久 Tower 状态写入**（任何经钩子的已提交状态写入），或由**首次成功获得授权且确实非读取、非 dryRun 的 Tower 操作**武装（每仓库/运行时至多一次）；获批 takeover 与后台 job 的 Tower 也到达同一钩子。它独立于 mission 调度器暂停或启用，也不需要存活的 mission owner agent。attach 并触发后，轮次在固定 250 ms 去抖后运行，合并通知，单飞且至多一次排队重跑；成功可能再排一次无害的收敛轮。只有显式嵌入方/测试 API `runtime.attach(tower)` 才在 attach 时直接武装；生产 `openTower` 绝不调用它。重启/HMR dispose 取消未来定时器；重启后的下一次正常触发从持久 state 重新推导。Host 未运行时没有后台 daemon。

**若要保留既有工作。** 在首次启动并 attach `3.0.0-rc.4` 之前，在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）关闭生效总开关。分层按每个键为代码默认 < profile < 仓库，因此仓库显式的 `enabled: true` 会覆盖 profile 的 `enabled: false`；只读报告中的 `settings` 才是权威。仓库配置写 `enabled: false` 保护该仓库；两层都写是更保守的整套默认。

```yaml
# dsh-tower 插件行下的 profile 配置
worktrees:
  autoCleanup:
    enabled: false
```

```json
{
  "worktrees": {
    "autoCleanup": {
      "enabled": false
    }
  }
}
```

若只想停用一个类别而保留 A/B 清理，设置 `includeSandboxes: false`（仅 C）、`includeReviewCheckouts: false`（仅 D）或 `includeLeftovers: false`（仅 F）。Abandoned A/B/D 本就需要单独的 `includeAbandoned: true` opt-in。五个键都是严格布尔值；非普通对象的分组或非布尔值以 `config-invalid` 失败，未知嵌套键以 `config-unknown-key` 失败，不做类型转换，也没有环境变量、CLI 或按次调用覆盖。`enabled: false` 时自动运行时不加锁、不写 state/activity、不删除，而显式手动 `tower.repo.teardown({})`、手动 review 清理、merge、状态提交与调度器保持工作。对 A/B 主工作树，dirty 或未知项保持不动；未启用 `includeAbandoned: true` 时只有 abandoned A/B/D 保持不动，已结束 survey 的 sandbox 仍在 `includeSandboxes: true` 作用域内，dirty 或 detached 的 review checkout 仍可丢弃。清理器从不调用归档、不新增归档规则、不创建备份；清理写入的既有标记可以在归档正常路径上满足其既有资格。

**先做只读检查。** 在 `tower_script` 内，`await tower.repo.cleanup({})` 返回生效 `settings`、只由 state 得出的 `inventory`、E 类 `advisory`、纯预览 `plan`（带稳定理由的逐项决定与聚合计数）以及有界近期真实清理 `activity`。它绝不清理、删除、写 state/activity、加锁、武装定时器或调用运行时；无论清理启用还是禁用都保持惰性。可在任何真实触发之前（或总开关关闭时）用它查看当前规则会保留或删除什么，事后也可查看记录了哪些真实结果。State 仍是权威；`activity.jsonl` 是有界、尽力而为的历史。

**步骤。**

1. **在首次 attach rc.4 前决定并设置保留策略。** 若升级前已有的干净已合并主工作树、已结束 survey 的 sandbox、review checkout 或遗留目录壳需要保留，请在启动并 attach 升级构建**之前**把生效的 `worktrees.autoCleanup.enabled: false` 写入 profile 和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）（见上方 YAML/JSON 示例）。分层逐键以仓库优先：仓库显式 `enabled: true` 会覆盖 profile 的 `enabled: false`，两层都设为关闭是更保守的整套默认。若只需停用某一类别，保持 `enabled: true` 并分别设置 `includeSandboxes: false`（仅 C）、`includeReviewCheckouts: false`（仅 D）或 `includeLeftovers: false`（仅 F）；abandoned A/B/D 仍需要单独的 `includeAbandoned: true` opt-in。
2. **使用 rc.4 升级脚本从现有 rc.3 profile 更新已安装的包。** 从 3.0.0-rc.4 发布 checkout 运行 `scripts/upgrade-profile.mjs`（或在 rc.4 已就位后运行新安装包中的同名脚本）；试运行不写入任何内容：

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.4
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.4 --apply
   ```

   rc.3 profile 内自带的升级脚本早于 #390：它能固定版本并安装 rc.4，但不能执行旧 UI 迁移。如果你改用该 rc.3 脚本而不是上面的 rc.4 脚本，请在它安装 rc.4 之后再运行新安装的 rc.4 脚本 `node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.4 --apply`，以在重启前完成旧 UI 残留的检测与迁移。

   rc.4 脚本的 `--apply` 把 `package.json`/`pnpm-workspace.yaml` 备份为 `.bak-3.0.0-rc.4`，将 `dsh-tower` 依赖设为 `3.0.0-rc.4`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.4`，在 profile 内运行 `pnpm install --prefer-offline` 并在有限窗口内等待安装后的版本；失败时恢复 profile，绝不重载或启动 Host。rc.4 脚本会检测旧的 `dsh-tower-ui`/`tower-ui` profile 残留并在 `PENDING LEGACY UI MIGRATION` 下列出；其 `--apply` 带备份迁移它们，或安全停止并给出确切修复命令。随后在 profile 目录验证：

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.4
   ```

3. **替换包后重启 DSH**（若环境支持，也可重载 Host/profile），然后刷新打开的 Web Client 页面。升级脚本本身从不重载 Host。步骤 1 的保留设置在首次 attach 时就必须已经生效；不要依赖事后修改或宽限期。rc.4 本身不需要状态编辑或迁移命令，本次升级不要手改 `state.json`（替换包前仍建议按 rc.1 的备份建议操作）。
4. **确认并做只读检查。** `tower_mode` 应报告 `pluginVersion: "3.0.0-rc.4"` 及符合预期的 `allowAgentControl`；在 `tower_script` 中运行 `inspect(await tower.repo.doctor({}))` 应显示与之前相同的 `ptc-runtime`/`workspace-identity` 及条件行。`inspect(await tower.repo.cleanup({}))` 显示生效 `settings`（分层后权威）、只由 state 得出的 `inventory`、`advisory`、纯预览 `plan` 与有界近期 `activity`，且不清理、不写入、不武装清理。`enabled: false` 时自动运行时不加锁、不写入、不删除，而显式手动 `tower.repo.teardown({})`、手动 review 清理、merge、状态提交与调度器保持工作。日后若想恢复自动回收，移除禁用覆盖并执行一次正常的 Tower 变更或状态提交；首轮即可在无需新 merge 的情况下回收升级前已存在的合格记录。
5. **从 2.16.0 或更早版本升级、从 rc.1 跳过 rc.2/rc.3，或跳过了部分 3.0 迁移步骤**，请继续按下方 rc.3、rc.2 与 rc.1 章节操作（把其中命令的目标版本写为 `3.0.0-rc.4`）。rc.1 的全部破坏性说明、rc.2 的 shell 行为与 rc.3 的守卫行为仍然适用。

**验证边界。** rc.4 的真实挂载冒烟在 Windows 主机、DSH `0.3.0-rc.4` 上实测；POSIX `bash` 路径仍由离线平台测试与 Linux CI 矩阵覆盖，此处不声称已本地实测 POSIX 宿主。实测发布证据记录在最新 [COMPATIBILITY.md](../../../COMPATIBILITY.md) 行中。本指南不声称 rc.4 已发布到 npm、已打 tag、已有 CI 结果或已创建 GitHub Release。

完整的五类证据与边界、失败/对账行为与保留清单见[自动清理指南](automatic-cleanup.md)；逐键默认值生成行见[配置参考](../reference/config.md)，只读报告完整契约见[工具参考](../reference/tools.md)。

### 从 3.0.0-rc.2 升级到 3.0.0-rc.3（预发布）

`3.0.0-rc.3` 是针对 `3.0.0-rc.2` 候选的定向预发布修正，只包含三项修复、没有其他产品行为变更：感知记录的链接的完成干净检查（#395，M332）、worker briefing 默认要求绑定当前 tip 的验证回执（#396，M333）、stress 测试清单在运行前校验（#398，M334）。它不是稳定版 3.0.0：与更早候选一样只发布到 npm `next`，绝不发布到 `latest`；在稳定版 3.0.0 发布前 `latest` 保持 2.16.0。按 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)，切出 rc.3 会重置 72 小时 soak，计时从 rc.3 发布起重新开始。rc.1 的全部 3.0 破坏性变更与迁移步骤，以及 rc.2 的平台 shell 行为仍然适用。

**无需数据迁移。** 宿主下限与已验证 pin 未变：DSH **`0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`**（已在 **`0.3.0-rc.4`** 验证），Node.js **24.9+**。状态仍为 schema **v5**；状态字段、schema 版本、配置键与迁移命令都没有变化，因此本次升级无需手改 `state.json`（替换包之前仍建议按 rc.1 的建议备份）。契约表面与 rc.2 相同：配置 **78 个键 / 24 个 section**；注册工具 **3** 个、默认挂载 **2** 个（`tower_script` 与 `tower_mode`，可选 `tower_reload` 仅在 `tower-hmr` 开启时注册）；`tower_script` 共 **64** 个方法 / **15** 个命名空间（角色计数 tower 64 / worker 27 / reviewer 25 / survey 24 / survey-sandbox 24）；可见组件 **12** 个；进程内事件 **28** 个；自动事件 **16** 个具名类型、来自 **9** 个来源；工具错误码 **60** 个；blocker 码 **48** 个。`ui.enabled`、调度器/计划审查、forge/PR landing、模型路由、cwd 身份与需人类批准的 `autoGitInit` 均保持既有默认值和配置。

**rc.3 的改动。**

- **完成干净检查识别 Tower 自己记录的 `node_modules` 链接（#395，M332）。** 工作区型 mission 如果其 Git 变更**仅**是 Tower 自己记录的 `node_modules` 链接这一条未跟踪条目，现在可以完成：该条目必须仍是 `<worktree>/node_modules` 处的符号链接/junction，规范化目标必须等于记录的目录，且目标当前仍是目录；缺失、改指向、被替换、未记录或无法解析的链接都失败关闭为脏。该豁免仅限完成检查：通用 `isClean`、teardown 与 doctor 仍保持严格，任何其他暂存/已跟踪/未跟踪/重命名条目或额外文件仍会使干净不变量失败。这是缺陷修复，不新增配置或状态字段，也不改变 Git 忽略规则。
- **worker briefing 默认要求绑定当前 tip 的验证回执（#396，M333）。** 对带工作区的 mission（build、artifact），生成的 worker briefing 与 worker 协议 skill 现在要求先提交，再在 `tower_script` 内以固定的只读白名单（`tests`、`tsc`、`shards` 或单文件 `red`）调用 `tower.verify.run({ missionId, checks })`。每次实际执行的检查都作为回执保存在 `mission.testRuns`，绑定其运行时的提交；同步结果的 `fields.checks[]` 携带回执 id（`runId`），异步作业结算后使用 `result.runIds`。完成时以 `tower.mission.complete({ missionId, report, checks: [{ name, runId }] })` 引用回执；任何后续提交（包括修复或 rebase）都会使 tip 前移、旧回执过期，worker 必须在新 tip 重跑。完成仍接受只报告 `command`、`exitCode`、`evidence` 的检查，但它们是没有回执佐证的声明，`tower.mission.preflight` 会报告建议性的 `checks-unverified` 警告（不是 blocker，也不改变 `ok`）。`tower.verify.record` 仍只用于白名单无法执行的外部运行，只佐证完成报告中已经声明的检查名（未声明的名称被拒绝且不写任何记录），并且只有通过的外部运行的提交等于 preflight 所读 tip 时才清除警告。不新增或删除任何工具、`tower_script` 方法、配置键、状态字段或错误码。
- **stress 测试清单在运行任何测试前校验（#398，M334）。** 该改动属于开发者与定时运行的 `scripts/stress.mjs` 泳道，不改变插件运行时行为。`LOAD_SENSITIVE_FILES` 移除已随 `tower_wait` 表面删除的陈旧条目 `tests/wait.test.mjs`，默认清单与 `--files` 都会在启动任何子进程之前检查：缺失路径或非常规文件会以具名的 `StressInventoryError` 配置错误前置失败并列出全部坏条目，而不再被分类为 `load-sensitive` 或 `real` 产品失败。无效清单同样以退出码 1 失败：它是在启动任何测试之前抛出的具名 `StressInventoryError` 配置错误，不是产品红灯。因此退出码 1 表示两种失败之一：单独重跑后仍可复现的真实产品失败，或无效的清单配置；仅负载敏感（单独重跑通过）的失败绝不会让泳道失败。该契约记录在 EN/ZH 测试参考中。

**步骤。**

1. 从现有 rc.2 profile 更新已安装的包。运行 profile 自带的升级脚本（或使用发布 checkout 中的 `scripts/upgrade-profile.mjs`）；试运行不写入任何内容：

   ```bash
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.3
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.3 --apply
   ```

   `--apply` 把 `package.json`/`pnpm-workspace.yaml` 备份为 `.bak-3.0.0-rc.3`，将 `dsh-tower` 依赖设为 `3.0.0-rc.3`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.3`，在 profile 内运行 `pnpm install --prefer-offline` 并在有限窗口内等待安装后的版本；失败时恢复 profile，绝不重载或启动 Host。随后在 profile 目录验证：

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.3
   ```

2. **替换包后重启 DSH**（若你的环境支持，也可重载 Host/profile）；若 Web Client 页面开着请刷新。升级脚本本身从不重载 Host。rc.3 本身不需要任何新的配置或状态编辑；rc.2 的条件 shell 行在该次升级后继续生效。
3. 确认 `tower_mode` 的 `pluginVersion` 报告 `"3.0.0-rc.3"` 且 `allowAgentControl` 符合预期；在 `tower_script` 中运行 `inspect(await tower.repo.doctor({}))`，`ptc-runtime`/`workspace-identity` 以及适用时的 `model-routing`/`legacy-ui-bundle`/`plan-review`/`forge` 行应与 rc.2 一致。rc.3 本身不需要任何配置或状态编辑。
4. 若你从 2.16.0 或更早版本升级、从 rc.1 直接跳过 rc.2，或跳过了部分 3.0 迁移步骤，请继续按下方 rc.2 与 rc.1 章节操作（把其中命令的目标版本写为 `3.0.0-rc.3`）。rc.1 的全部破坏性说明与 rc.2 的 shell 行为仍然适用。

**验证边界。** rc.3 的真实挂载冒烟在 Windows 主机、DSH `0.3.0-rc.4` 上实测；POSIX `bash` 路径仍由离线平台测试与 Linux CI 矩阵覆盖，此处不声称已本地实测 POSIX 宿主。实测发布证据记录在最新 [COMPATIBILITY.md](../../../COMPATIBILITY.md) 行中。本指南不声称 rc.3 已发布到 npm、已打 tag、已有 CI 结果或已创建 GitHub Release。

### 从 3.0.0-rc.1 升级到 3.0.0-rc.2（预发布）

`3.0.0-rc.2` 是针对已发布 `3.0.0-rc.1` 候选 shell 策略的定向预发布修正（#393，M330），只包含平台感知的 preset-shell 修复；rc.1 的全部 3.0 破坏性变更与迁移步骤仍然适用。与 rc.1 一样，它是仅面向 npm `next` 的预发布版，绝不发布到 `latest`；在稳定版 3.0.0 发布前 `latest` 保持 2.16.0。按 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)，切出 rc.2 会重置 72 小时 soak，计时从 rc.2 发布起重新开始。

**无需数据迁移。** 宿主下限与已验证 pin 未变：DSH **`0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`**（已在 **`0.3.0-rc.4`** 验证），Node.js **24.9+**。状态仍为 schema **v5**；状态字段、schema 版本、配置键与迁移命令都没有变化，因此本次升级无需手改 `state.json`（替换包之前仍建议按 rc.1 的建议备份）。契约表面未变：配置 **78 个键 / 24 个 section**；注册工具 **3** 个、默认挂载 **2** 个（`tower_script` 与 `tower_mode`，可选 `tower_reload` 仅在 `tower-hmr` 开启时注册）；`tower_script` 共 **64** 个方法 / **15** 个命名空间（角色计数 tower 64 / worker 27 / reviewer 25 / survey 24 / survey-sandbox 24）；可见组件 **12** 个；进程内事件 **28** 个；自动事件 **16** 个具名类型、来自 **9** 个来源；工具错误码 **60** 个；blocker 码 **48** 个。`ui.enabled` 不变：仍是仅限 profile 的严格布尔键，默认 `true`；调度器/计划审查、forge/PR landing、模型路由、cwd 身份与需人类批准的 `autoGitInit` 均保持 rc.1 的默认值和配置。

**rc.2 的改动 —— 原生平台 shell。**

- `tower-worker` 与可写的分离式 `tower-survey-sandbox` 现在声明并使用**恰好宿主机平台的 shell**：Windows（`win32`）为 `pwsh`，POSIX（所有非 `win32` 平台）为 `bash`。只读的 `tower-reviewer` 与共享只读 `tower-survey` 在两类平台上仍**不带任何 shell**。该变化仅适用于可写 worker/survey-sandbox preset，不新增工具名、`tower_script` 方法、配置键或权限。
- `cordis.patch.yml` 现在随包提供实现该契约的条件 shell 行：对 `tower-worker` 与 `tower-survey-sandbox` 各有一个在 Windows 上禁用的 `dsh-tool-bash` 行和一个在非 Windows 上禁用的 `dsh-tool-pwsh` 行，使用与 DSH Web preset 相同的 `!!js process.platform` 极性。这些条件行是随包补丁的一部分；不要把它们替换为无条件 shell 行，也不要手动给只读 preset 添加平台 shell。Windows 上可写 preset 获得 `pwsh`，POSIX 上获得 `bash`。
- rc.2 的挂载冒烟检查宿主报告的 preset composition（`compositionInventory`）：两个可写 preset 必须恰好启用匹配平台的 shell 模块，两个只读 preset 必须一个也不启用。

**步骤。**

1. 从现有 rc.1 profile 更新已安装的包。运行 profile 自带的升级脚本（或使用发布 checkout 中的 `scripts/upgrade-profile.mjs`）；试运行不写入任何内容：

   ```bash
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.2
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.2 --apply
   ```

   `--apply` 把 `package.json`/`pnpm-workspace.yaml` 备份为 `.bak-3.0.0-rc.2`，将 `dsh-tower` 依赖设为 `3.0.0-rc.2`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.2`，在 profile 内运行 `pnpm install --prefer-offline` 并在有限窗口内等待安装后的版本；失败时恢复 profile，绝不重载或启动 Host。随后在 profile 目录验证：

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.2
   ```

2. **替换包后重启 DSH**（若你的环境支持，也可重载 Host/profile）；在 Windows 上升级后请重启/重载，再启动 worker，以便 profile 按 rc.2 的条件 shell 行重新组合。若 Web Client 页面开着请刷新。升级脚本本身从不重载 Host。
3. 确认 `tower_mode` 的 `pluginVersion` 报告 `"3.0.0-rc.2"` 且 `allowAgentControl` 符合预期；在 `tower_script` 中运行 `inspect(await tower.repo.doctor({}))`，`ptc-runtime`/`workspace-identity` 以及适用时的 `model-routing`/`legacy-ui-bundle`/`plan-review`/`forge` 行应与 rc.1 一致。rc.2 本身不需要任何配置或状态编辑。
4. 若你从 2.16.0 或更早版本升级，或跳过了部分 3.0 迁移步骤，请继续按下方 rc.1 迁移说明操作（从旧 profile 移除 `dsh-tower-ui`、把已移除的模型键迁移到 `spawn.models`/`spawn.defaults`，并把 rc.1 步骤中的目标版本写为 `3.0.0-rc.2`）。rc.1 的全部破坏性说明仍然适用。

**验证边界。** rc.2 的真实挂载冒烟在 Windows 主机、DSH `0.3.0-rc.4` 上实测，实证的是 Windows 的 `pwsh` 组合；POSIX `bash` 路径由离线平台测试与 Linux CI 矩阵覆盖，此处不声称已本地实测 POSIX 宿主。本指南不声称 rc.2 已发布到 npm、已打 tag、已有 CI 结果或已创建 GitHub Release。

### 从 2.16.0 升级到 3.0.0-rc.1（预发布）

`3.0.0-rc.1` 是 3.0.0 功能完备的第一个外部预发布候选：包含全部十项实现（#263、#266、#267、#274、#275、#276、#277、#357、#358、#359），并且是**只发布到 npm `next` 的预发布版**，绝不发布到 `latest`。在 3.0.0 稳定版发布之前，`latest` 保持 2.16.0。请勿把本候选当作稳定版 3.0.0；soak 与发布策略见 [ADR 0024](../../adr/0024-release-channels-and-issue-delivery.md)。本指南即 2.16.0 → 3.0.0-rc.1 的迁移路径。当前 `3.0.0-rc.6` 候选请先看上方 rc.5 → rc.6、rc.4 → rc.5、rc.3 → rc.4、rc.2 → rc.3 与 rc.1 → rc.2 小节；本 rc.1 迁移仍是有效历史记录，也仍是 2.16.0 出发的基础迁移路径（其中命令的目标版本写为 `3.0.0-rc.6`）。

**环境要求与宿主下限。**

- DSH **`0.3.0-rc.2+` 且提供 Host PTC 服务 `ctx.ptcRuntime`** 是硬性下限。本候选已安装并验证的宿主为 **`0.3.0-rc.4`**（Node.js `>=24.9`；实测 Node v25.8.1 / npm 11.21.3）。请先升级 DSH。服务缺失或不支持时插件启动以 `host-unsupported` 失败，`tower.repo.doctor({})` 报告失败的 `ptc-runtime` 行并给出升级 remedy；绝不回退旧工具。
- Node.js **24.9+**、Git；运行 profile 升级脚本需要 `PATH` 上有 `pnpm`。

**升级前备份状态。** `state.json` 仍为 schema **v5**，3.0 的改动均为可选增量字段（见下文“状态、schema 与重载”），无需状态编辑命令。仍建议在替换包之前备份主 checkout 的状态。在主 checkout 根目录执行：

```powershell
# PowerShell
Copy-Item .git\dsh-tower\state.json .git\dsh-tower\state.json.before-3.0.0-rc.1
```

```bash
# bash
cp "$(git rev-parse --git-common-dir)/dsh-tower/state.json" "$(git rev-parse --git-common-dir)/dsh-tower/state.json.before-3.0.0-rc.1"
```

不要手动编辑 `state.json` 来迁移配置：配置位于 DSH profile 和仓库的 `<git-common-dir>/dsh-tower/config.json`；被移除的模型键在你修改配置前会一直失败关闭。

**第 1 步 —— 用升级脚本更新 profile。** 脚本默认试运行，并接受预发布版本字符串：

```bash
node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.1
node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.1 --apply
```

`<profile-dir>` 是存放 profile `package.json` 的目录；DSH profile 位于 `<DSH_HOME>/profiles/<name>`（`DSH_HOME` 默认 `~/.dsh`）。试运行打印五个步骤与确切改动，不写任何字节。`--apply` 把 `package.json` 复制为 `package.json.bak-3.0.0-rc.1`、把 `pnpm-workspace.yaml` 复制为 `pnpm-workspace.yaml.bak-3.0.0-rc.1`，把 `dsh-tower` 依赖设为 `3.0.0-rc.1`，在 `minimumReleaseAgeExclude` 的 `dsh-tower@…` 条目后追加 `|| 3.0.0-rc.1`，然后在 profile 内运行 `pnpm install --prefer-offline`。折行的普通 YAML 排除项按完整折叠值解析，版本追加到最后一条续行；脚本无法精确编辑的形状在写入前拒绝。安装成功后脚本在约 3 秒的有限窗口内轮询 `node_modules/dsh-tower/package.json` 直到出现期望版本。脚本只需要 Node.js，不会重载运行中的 Host，也不会启动服务。自 2.9.13 起安装包自带该脚本，之后的升级也可以运行 `<profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs`。

同一次显式升级也会检测旧的独立 UI profile 残留（#390）：`package.json` 中的 `dsh-tower-ui`/`tower-ui` 依赖、`dsh.profile.bundles` 条目，以及 profile `cordis.patch.yml` 中的遗留行。试运行会在 `PENDING LEGACY UI MIGRATION` 警告下列出它们，因此无需等待按需 doctor 调用即可看到。`--apply` 会移除可编辑的依赖、bundle 选择与 loader 行，保留 `package.json.bak-<version>`、`pnpm-workspace.yaml.bak-<version>` 以及（若编辑）`cordis.patch.yml.bak-<version>`，把包管理器可能遗留的 `node_modules/dsh-tower-ui`/`tower-ui` 移到同目录 `.bak-<version>` 备份，并在报告成功前校验不剩任何遗留条目。若某条旧行无法安全编辑，脚本不写入任何文件、以非零退出并打印醒目的待迁移警告及精确处置方式：从 profile 的 `cordis.patch.yml` 删除旧的 `tower-ui`/`dsh-tower-ui` 行（或在 profile 中运行 `pnpm remove dsh-tower-ui` / `dsh plugin --profile <name> remove dsh-tower-ui`），重新加载 DSH 后再运行升级脚本。随后根 `dsh-tower` Client 接管合并后的 Web UI；不会重新引入独立 UI 包。

如果编辑写入后任一步失败（安装被拒绝、策略阻止，或在有限等待后版本仍缺失/错误），脚本把 profile 逐字节恢复为运行前状态：`package.json`、`pnpm-workspace.yaml`、`pnpm-lock.yaml` 还原为运行前内容（若 lockfile 是 pnpm 本次新建则删除），备份文件保留。当非 Tower 依赖漂移时，安装可能因 lockfile 过期而失败（`Broken lockfile: no entry for '<package>@<version>' in pnpm-lock.yaml`，`ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`）；脚本以 `--fix-lockfile` 重放一次安装。若 pnpm 随后因 profile 的发布年龄策略（`minimumReleaseAge`）拒绝某版本，报告会点名违规的 `package@version` 并打印要加入 `<profile-dir>/pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 精确行。被拒绝的安装不会留下任何新增排除项：外来依赖的行只打印供手动加入；`dsh-tower` 始终是显式策略决定（脚本不会留下本次运行添加的 `dsh-tower` 排除项）。只有确认 profile 策略允许后，才手动加入打印的行并重跑升级：

```bash
node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.1 --apply
node -p "require('./node_modules/dsh-tower/package.json').version"   # 必须输出 3.0.0-rc.1
```

脚本报告的第 2 步会自行校验安装的依赖版本；上面的 `node -p` 是在 profile 目录中的独立检查。继续完成下面的迁移步骤后再重启 DSH。

**第 2 步 —— 从旧 profile 移除独立 UI 包（#276、#390）。** `dsh-tower-ui` 不再作为独立 bundle 或独立版本存在。第 1 步的显式升级会检测并带备份清理旧的依赖、`dsh.profile.bundles` 条目与 profile `cordis.patch.yml` 行（若无法安全编辑旧行则以可操作的待迁移警告停止）。手动路径仍然可用：在 profile 目录用其包管理器移除，例如 `pnpm remove dsh-tower-ui`，或使用 DSH 插件 CLI（`dsh plugin --profile <profile> remove dsh-tower-ui`）；若 `tower-ui`/`dsh-tower-ui` 行是手动加进 profile 的 `cordis.patch.yml`，同时删除该行。Doctor 的只读 `legacy-ui-bundle` 检查仍会在一个次版本兼容窗口（3.0.x 预发布与补丁；3.1.0 前必须移除）内警告并点名这些行且给出处置方式。若旧模块 id 仍注册，根 bundle 会跳过自身重复的 UI 注册，确保表面绝不重复注册；要获得 3.0 根 UI 行为，请移除旧包/行。升级脚本本身现在会在按需 doctor 调用之外呈现并清理该迁移状态。新 profile 只安装 `dsh-tower`。

**第 3 步 —— 迁移模型配置（#359，ADR 0027）。** 2.x 的键 `spawn.workerModel`、`spawn.reviewerModel`、`spawn.surveyModel` 已移除。仍含其一的 profile 或仓库配置会在加载、保存、spawn 时以 `config-unknown-key` 失败，并给出点名 `spawn.models` 与 `spawn.defaults.<worker|reviewer|survey>` 的显式迁移提示；绝不静默映射。在 DSH profile 定义命名路由与角色默认值，例如：

```yaml
spawn:
  models:
    cheap:
      provider: deepseek-account
      model: deepseek-flash
      description: Routine implementation and surveys.
      reasoningEffort: low
      fallback: [strong]
    strong:
      provider: deepseek-account
      model: deepseek-pro
      description: Hard implementation and review.
      maxTokens: 8192
  defaults:
    worker: cheap        # 池别名或 inherit；省略则继承父会话
    reviewer: inherit    # 省略则继承控制塔/当前模型
    survey: cheap
  followMain: false      # true 时运行时上下文才列出保留值 inherit
  rule:
    enabled: false
    text: ''
    requireApproval: true
  agentCanEditRule: false
```

- 每个 `spawn.models.<alias>` 必须有非空的 `provider` 与 `model`；`description`、`reasoningEffort`、`maxTokens`（正整数）与 `fallback` 可选，未知路由键被拒绝。`inherit` 保留，不能作为别名。
- `spawn.defaults.{worker,reviewer,survey}` 取已定义池别名或 `inherit`。仓库 `dsh-tower/config.json` **只能**设置这三个选择；`spawn.models`、`spawn.followMain`、`spawn.rule`、`spawn.agentCanEditRule` 归 profile 所有，在仓库文件中以 `config-invalid` 拒绝。仓库选择必须引用 profile 中已定义的别名。
- fallback 只能是池别名的直接有序列表：与主别名一起去重，含主别名最多四个候选，绝不递归，`inherit` 永远不是候选。只有 spawn 时、任何 child 启动之前的模型解析/路由/预启动失败（例如 provider 不可用、配额、模型未找到）才推进 fallback；参数/ACL/域/取消失败与启动后失败绝不推进，已启动的 child 永不被切换。已类型化的非路由 Host 失败（如 `UNSUPPORTED_CAPABILITY`、`CONTINUATION_UNAVAILABLE`、`UNAUTHORIZED`、`INVALID_REQUEST`、`MODEL_SELECTION_DISABLED`、`INVALID_MODEL_SELECTION_SETTINGS`）端到端保留自身 code，绝不重试其他别名。
- 逐次选择只有 `tower.agent.spawn` 与 `tower.agent.takeover` 上的可选严格 camelCase `spawnModel`（池别名或 `inherit`）；省略则用角色默认值。其他任何方法都不接受，`mission.plan` 永不绑定模型：例如 `tower.agent.spawn({ missionId: "M1", spawnModel: "strong" })`。
- 当 Host `subagentModelSelection` 启用且允许列表非空时，每个池别名与默认路由在配置加载/保存、doctor 的 `model-routing` 行与 spawn 时都必须位于 `allowedRoutes()` 内。已启用但无效/不可读的 Host 设置以 `model-selection-invalid` 失败关闭；只有有效 disabled 或服务真正缺失才不受限。`ctx.llm` 目录仅作提示；绝不使用 Host `defaultModel`。
- 每次 spawn 都在 roster `modelAssignment`、mission `latestAssignment` 与有界 activity 记录请求别名、来源（`default|override|fallback`）、经 Host 父选项合并后的实际生效 child provider/model/reasoningEffort/maxTokens、每次尝试/失败 code 与结果。旧行读取为 `{known:false,status:"unknown"}`；原地续跑时显式传入不同的 `spawnModel` 不会被应用，并在回执中追加 `modelWarning`。
- 稳定路由错误：`model-alias-unknown`、`model-selection-invalid`、`model-route-not-allowed`、`model-route-unavailable`、`model-fallback-exhausted`。例如多个尝试均失败为 `model-fallback-exhausted`，仅单个主别名失败/被拒为 `model-route-unavailable`/`model-route-not-allowed`。
- `spawn.rule { enabled, text, requireApproval }` 与 `spawn.agentCanEditRule`（默认 false）控制操作规则。只有控制塔可在 `agentCanEditRule:true` 时调用 `tower.rule.set({ text })`；只能改 `text`，默认经 `userQuestions` 收集人类批准，审批缺失/被阻止/不可用返回 `approval-unavailable` 且不写入，拒绝/取消返回 `approval-declined`；获批编辑经 Host settings API 持久化为 volatile `spawn.rule.text` 并记录结构化规则审计活动。运行时上下文以关闭插值、有界的方式注入当前池别名/描述/推理强度与启用的规则原文。

**第 4 步 —— 把脚本、提示词与 allow-list 迁到 `tower_script`（#358，ADR 0026）。** 所有旧 `tower_*` 工具已移除且无别名。五种角色（tower、worker、reviewer、survey、survey-sandbox）都只暴露 `tower_script({ code, timeoutMs? })`，另有仅塔可用的直接工具 `tower_mode` 与可选 `tower_reload`（仍只在 `tower-hmr` 开启时注册）。把 profile preset、工具 allow/deny 列表与保存的提示词中旧 Tower 工具名改为 `tower_script`。脚本是带顶层 `await` 的异步函数体，调用按资源分组的生成全局 `tower.*`。每个方法只接受一个普通对象，键必须是严格 camelCase；旧 `op`/`ids` 多路复用、批量 `ids` 简写、snake_case 拼写、历史别名与任何 `repoRoot` 整段以 `invalid-argument` 拒绝。`inherit` 只保留给模型路由，绝不是方法或别名。

预算与隔离：每脚本最多 **64** 次 `tower.*` 调用；默认超时 **60000 ms**、最大 **120000 ms**；输出最多 **12,000 字符 / 500 行**；`code` 最多 **12,000 字符 / 500 行**；超限中断。Tower 在自有隔离 `node:vm` PTC provider 中运行：每次新建上下文，禁用字符串/Wasm 代码生成、无动态 import 加载器，只注入按角色过滤的 `tower.*` 绑定以及 ECMAScript、标准定时器、`console`、`inspect` 与 `Image`。脚本中**没有任何 Node.js API**（`process`、`require`、`module`、`Buffer`、`fs`）、没有 `fetch`，也没有 sleep/poll/wait/subscribe 助手，不能在其中导入 Node 模块或执行通用 npm/Node 命令。`tower.verify.run` 是固定的只读白名单运行器，不是任意 shell：`tests` 对列出的 `tests/*.test.mjs` 文件运行 `node --test`，`tsc` 以 `--noEmit` 运行 mission worktree 的 TypeScript 编译器，`shards` 只运行 `tests/*.test.mjs` 分片计划中的一批，`red` 在 tip 与 mission 基线各运行一个列出的测试文件以记录 red proof；`tower.test.run` 运行仓库自身声明的测试发现。需要运行其他命令时使用代理自身工具。该 VM **不是安全边界**；文件与网络策略仍由 Host 负责。

ACL 矩阵生成每个角色可用的 `tower.*` 键。最终表面为 **15 个命名空间中的 64 个方法**（tower 64、worker 27、reviewer 25、survey 24、survey-sandbox 24）；读取广泛开放，管理/全局方法仅塔可用，`job.list`/`job.get` 仅塔或任务 owner，`verify.record` 仅控制塔加所属 worker 或指派 reviewer 并通过所有权校验。调用角色不允许的方法抛出 `not-authorized`（角色禁止的方法不会出现在该角色的 `tower.*` 绑定中）；未知方法名或所属可选组件关闭的方法不出现在任何角色的绑定中，直接调用抛出 `unknown-method`。读取返回结构化对象；动作返回 `{ ok, output, fields, detached? }`；业务/操作拒绝返回 `{ ok: false, output, fields }` 而不抛出；参数/schema/ACL/未知方法/读取失败整段抛出且不创建 job。

只有**四个方法默认异步**：`verify.run`、`test.run`、`mission.complete`、`mission.merge`。它们复用持久 job 层并返回 `{ ok: true, detached: true, fields: { jobId } }`；传 `async: false` 获取同步结果。用 `tower.job.list`/`tower.job.get` 读取 job 记录；结算通过有限自动事件目录以一条 inbox 通知加至多一次尽力唤醒送达。接受前错误/业务拒绝不创建 job；接受后失败落在 job 上。其他方法均为同步且拒绝 `async` 输入。同步人类门禁为 `mission.accept`、`rule.set`、需要 `autoGitInit` 授权的 `repo.init`、以及仅塔的 `mission.revisePlan`（以及在 `tower_script` 之外的直接 `tower_mode` takeover）；缺少审批通道或策略拒绝返回 `approval-unavailable`/`approval-declined`，获批的真实回答只记录一次 `human.answer`。`inbox.list` 是纯读取；`inbox.ack` 显式确认；未确认的直投邮件仍阻止完成。`agent.send` 用 `preempt`（取代 `interrupt`）：仅塔可用，只抢占投递回合，绝不停止 agent 或写 roster `interrupted`；`wake` 保留，`agent.interrupt` 才是生命周期停止。

**2.16 工具到 3.0.0 方法的映射：**

| 2.16 工具 | 3.0.0 替代 |
|---|---|
| `tower_init` | `repo.init`；adopt 用 `repo.adopt` |
| `tower_plan` | `mission.plan`（`dryRun`） |
| `tower_mission` | `mission.update`（单条）、`mission.updateMany`（原子批量）、`mission.accept`、`mission.requestWiden`、`mission.resolveWiden`、`mission.foldNotes`；外部检查记录改用 `verify.record` |
| `tower_inspect` | `repo.status`、`repo.gate`、`repo.doctor`、`mission.list/get/diff/preflight/findings`、`agent.roster/get/transcript` |
| `tower_spawn` | `agent.spawn`；takeover 用 `agent.takeover` |
| `tower_send` | `agent.send`；`interrupt` 改名 `preempt`（仅塔可用的投递抢占，绝不停止 agent 或写 roster `interrupted`）；保留 `wake` |
| `tower_inbox` | `inbox.list`（纯读取）与 `inbox.ack`（显式确认）；移除 `minWaitMs` |
| `tower_complete` | `mission.complete`（默认异步） |
| `tower_interrupt` | `agent.interrupt` |
| `tower_finding` | `finding.report`、`finding.list`、`finding.update`；`suggestedFix` 为 camelCase |
| `tower_review` | `review.submit`（可选 `request` 仍原子提交） |
| `tower_verify` | `verify.run`（默认异步）与 `verify.record`（仅控制塔 + 所属 worker + 指派 reviewer） |
| `tower_merge` | `mission.merge`（默认异步） |
| `tower_rebase` | `mission.rebase` |
| `tower_teardown` | `repo.teardown` |
| `tower_recover` | `lock.status`、`lock.clearStale`、`lock.clearWorkspace` |
| `tower_test` | `test.run`（默认异步；仅 `tower-tests` 开启时可用） |
| `tower_batch` | `batch.status/create/close/abandon`（`tower-batch`） |
| `tower_resource` | `lease.status/acquire/release`（`tower-leases`） |
| `tower_import` | `import.snapshot/map/status`（`tower-import`） |
| `tower_wait` | **已移除**，无替代；自动事件、通知与 job 取代等待/轮询 |
| `tower_mode`、`tower_reload` | 保留为直接工具（后者仍只在 `tower-hmr` 开启时注册） |

例如，把直接工具提示改为：

```js
// tower_script({ code: `...` }) —— 顶层 await；只有 return/inspect 输出进入模型上下文
inspect(await tower.repo.init({}))                    // 原 tower_init，仅会话 cwd
const plan = await tower.mission.plan({ missions: [{ title: "Feature A", scope: ["src/a/**"], tasks: ["implement"], kind: "build" }] })
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
inspect(await tower.mission.preflight({ missionId: "M1" }))
const job = await tower.mission.merge({ missionId: "M1" })   // 默认异步：{ ok:true, detached:true, fields:{ jobId } }
inspect(await tower.job.get({ jobId: job.fields.jobId }))    // 或者结束回合，等待自动通知唤醒
```

完整生成 ACL 矩阵、每角色方法列表、所有权规则与全部输入见 [tower-script.generated.md](../../reference/tower-script.generated.md)；策展指南见 [tools.md](../../reference/tools.md)；简明命令配方见 [quickstart.md](quickstart.md)。

**第 5 步 —— 仅以 cwd 作为工作区身份并移除 `repoRoot`（#274、#277，ADR 0028）。** 主会话只有在规范化 cwd 正好是 Tower 仓库根目录（拥有 `<git-common-dir>/dsh-tower/state.json` 的主 checkout）时才能使用仓库级 Tower 方法。路径以 realpath 规范化、去掉末尾分隔符、Windows 下大小写不敏感。子目录、作为主会话的 linked worktree、外来仓库、损坏的 `.git`，以及与 cwd 不一致的 Tower 状态/workspace 锁绑定都会以 `repo-invalid` 拒绝并列出当前与所需规范化路径；被拒绝的调用不写任何状态或活动。workspace 锁只能确认 cwd 所在仓库，不能再选择另一个仓库。

`repoRoot` 已从所有工具与方法契约中移除：没有工具接受、广告、文档化或读取它，也没有替代选择器。向任意注册工具（包括 `tower_mode`、`tower_reload`、`tower_script` 内方法与 `repo.init`）传 `repoRoot` 都会作为未声明键以 `invalid-argument` 与 3.0.0 迁移消息拒绝——即使值等于 cwd 或为 `undefined`——且发生在授权、任何人类提示或任何状态/活动/看板/锁写入之前。`repoRoot` 只保留为已存储的身份字段 `state.repoRoot`（schema v5）与 `tower/*` 事件 payload 字段。

迁移方式：

- **交互式会话：** 结束旧会话，将新会话的 cwd 设在主 checkout 根目录（不是子目录或 mission worktree）。从保存的提示词、preset、包装脚本与示例中移除所有 `repoRoot` 参数。切换仓库需要在另一个主 checkout 根目录启动新会话（或先 `/tower off`），不能传参数。
- **无头与嵌入式调用方：** 从工作目录为仓库根目录的会话/进程运行每个工具并省略 `repoRoot`。嵌入式宿主必须提供调用 agent 的会话 cwd（`agent.cwd`），不能再指定另一个仓库。包、HTTP 与工具 schema 中已不再有此字段。
- **非 Git cwd：** `tower_mode` 仍可进入 Tower 模式并返回在该处运行 `repo.init` 的 `notice`；仓库级工具保持暴露并返回点名 `repo.init({})` 的 `repo-invalid`。`tower_reload` 保留无仓库逃生通道。
- **损坏或未出生仓库：** 损坏的 `.git` 一律拒绝且绝不会在其上初始化。已有 Git 根目录但 HEAD 尚无提交（unborn/orphan HEAD）时，需自行创建初始提交；Tower 不提示也不自动提交。
- **被 spawn 的 worker/reviewer：** 仍可在 mission worktree 中运行，因为其 cwd 必须解析到父仓库的同一 Git common dir，记录为可选 roster 字段 `expectedCommonDir`（schema v5，旧行继续有效）。解析到别处的子代理在工具执行前以 `repo-invalid` 拒绝。
- **诊断：** 在 `tower_script` 运行 `tower.repo.doctor({})`，只读 `workspace-identity` 行会以 pass/warn/fail 报告会话 cwd、状态 `repoRoot`/`commonDir` 与生效中的 workspace 锁绑定，并给出可执行 remedy。

**第 6 步 —— 通过人类对话框授权 `autoGitInit` 或手动初始化（#275，ADR 0029）。** `repo.init` 只初始化规范的会话 cwd。当 cwd 不是 Git 仓库且 `init.autoGitInit:true`（随包 patch 启用该策略）时，Host 在取得任何 workspace/state/git 锁或运行 `git init` **之前**通过 DSH `userQuestions` 询问人类。对话框给出规范化 cwd、现有文件数量、现有文件保持未跟踪且不会出现在 mission worktree 中的警告，以及确切步骤：在该 cwd 用用户 `init.defaultBranch` 执行普通 `git init`；使用已配置 `user.name`/`user.email`（缺失时回退 `dsh-tower <dsh-tower@localhost>`）创建一次空初始提交；然后运行 `repo.init`。稳定选项为 `Initialize anyway`（`initialize`）与 `Cancel`（`cancel`）。只有单个不带自定义文本的 `initialize` 回答才授权。任何模型参数、字符串、环境变量或配置都不能替代：`init.autoGitInit` 是策略总开关（设为 `false` 即拒绝且不提示），`auto_git_init:false` 总是拒绝且不提示，`auto_git_init:true` 只能确认已启用策略。

拒绝、取消、关闭、超时或未回答返回 `approval-declined` 且零副作用（不创建 `.git`、状态、marker 或目录改动）；同一回合直接失败不再弹窗，后续回合可再次询问。没有 `userQuestions` 服务或通道失败返回 `approval-unavailable` 且不创建任何内容。损坏的 `.git`、子目录、作为主会话的 linked worktree、外来仓库/状态、任何携带 `repoRoot` 的调用与 unborn HEAD 都在提示或初始化之前拒绝。获批后 Tower 在 `<git-common-dir>/dsh-tower/init-authorization.json` 原子写入权限 `0600` 的待决 marker。若随后 `repo.init` 失败，已初始化仓库保留且无 Tower 状态；在新会话重试 `repo.init({})` 即可完成，无需再次询问；结构化授权折叠进可选顶层 `state.authorization`（schema v5；旧状态原样加载；旧构建忽略该增量字段），成功后删除 marker。cwd 不匹配、畸形或损坏的 marker 绝不被信任或消费；重复折叠同记录是幂等的。获批初始化在现有 `tower/init` 结果/事件与一条 init 活动行中记录授权；不新增事件/工具/配置键，doctor 不为旧仓库新增检查。

迁移方式：从主 checkout 根目录启动；新目录要么启用 `init.autoGitInit`，在其中调用 `tower.repo.init({})` 并批准对话框，要么在启动 Tower 前自行初始化：

```bash
git init
git add -A
git commit -m "chore: initialize repository"
```

手动提交请使用你自己的 Git 身份。任意路径初始化与静默/自动初始化已移除。

**第 7 步 —— 自主调度器、计划审查与 forge 默认值（#263、#267、#266）。** 使用新默认值的仓库无需操作；这些特性在 schema v5 上均为可选增量。要关闭或配置，可在 profile 或仓库配置中设置：

```yaml
scheduler:
  enabled: true             # 默认 true；设 false 保持纯手动推进
  autoMerge: false          # 默认 false；门禁通过的任务停在 merge-awaiting-human
  fallbackIntervalMs: 30000 # 仅 Host 内部有界兜底定时器
plan:
  autoReview:
    enabled: false          # 默认 false；启用有下述前提
    reviewerPreset: tower-reviewer
    reviewerModel: ""       # 启用时必填，必须是 spawn.models 中的别名
    maxRounds: 3
    timeoutMs: 120000
    onReviewerError: needs-human
forge:
  provider: none            # 默认 none = 仅 branch landing
  remote: origin
landing:
  default: branch           # 默认 branch；设 pr 使新规划 mission 默认 PR
  mergeMethod: merge        # merge | squash | rebase
```

- **调度器（#263，ADR 0018）：** `scheduler.enabled:true`（默认）在事件上（state 提交、worker 结算、计划编辑、人类动作与 Host 内部有界兜底定时器）通过内部 Tower 服务推进已完成计划的 ready mission；受 `spawn.maxLiveWorkers` 预算约束，采用确定性拓扑顺序、priority、饥饿保护与 64 队列上限。它至多派生一个必需 reviewer，artifact 仍等待人类验收，只经既有门禁合并，绝不自动 teardown。保持纯手动推进请设 `scheduler.enabled:false`；直接 `tower_script` 调用仍为显式手动/覆盖路径。自动合并另行显式开启：`scheduler.autoMerge:false`（默认）把门禁通过的已完成 mission 显示为 `merge-awaiting-human`；设为 true 也只在所有门禁已通过时调用同一内部 merge，拒绝记录为 hold，绝不绕过 review/acceptance/blocker/测试/基线检查，也不循环重试。死亡/缺席 worker 对账为暂停节点与持久 attention，绝不静默重生。计划编辑经 `tower.mission.hotEdit({ expectedRevision, operations })` 对 `state.plan.revision` 做 compare-and-set；用 `tower.mission.planDag({})`/`tower.mission.schedulerStatus({})` 读取；用 `tower.mission.pauseScheduler({})`/`tower.mission.resumeScheduler({})` 暂停/恢复自动推进。调度引擎直接调用内部服务，绝不经过 `tower_script`；没有专用工具、`tower_inspect view:"plan"` 或等待/轮询方法。旧状态读取为计划修订 0 / idle，在下一次计划或编辑前绝不自动 spawn。
- **计划自动审查（#267，ADR 0021）：** 默认 `plan.autoReview.enabled:false`，不改变计划与 spawn 行为。启用前 profile 必须注册内置只读 `tower-reviewer` preset（活跃的 `dsh-tower/reviewer` 策略与只读文件工具），并在 `spawn.models` 定义独立的审查者路由；设置 `reviewerPreset:"tower-reviewer"` 与显式的 `reviewerModel` 池别名——空、`inherit`、未知别名、任意/可写 preset、损坏或不可读的 registry 元数据，以及与存活规划者相同的路由都失败关闭为 `needs-human`。激活后校验真实 child 路由并记录为 `reviewerRoute`。每个计划修订在首次 spawn 前运行所需的有界审查轮；`pass` 必须无阻塞发现并绑定修订与摘要。任何错误、超时、畸形输出、非独立身份或同修订摘要漂移均失败关闭（needs-human，或丢弃结论并开启新的有界轮次）；任何计划编辑使先前的 pass 失效。审查者失败写入持久 hold，阻止重生与 merge 直到显式 resume/编辑。needs-human/exhausted 提交后，Host 运行时在存活属主会话且 `userQuestions` 可用时至多打开一个后台 `tower-plan-review` 问题（Pass / Revise / Reject）；Revise 只记录意见，仍须显式 `tower.mission.revisePlan` 编辑；pass/reject 决定有审计。审查者崩溃或缺失绝不伪造 pass。真实模型审查者冒烟与真实连接 UI 对话框冒烟仍属发布环境检查，离线套件不声称已运行。
- **Forge 与 PR landing（#266，ADR 0020）：** 默认仅 branch——`forge.provider:"none"`、`landing.default:"branch"`、`landing.mergeMethod:"merge"`、`forge.remote:"origin"`；已有 mission 绝不被后续配置切换，省略 `landing` 读作 `branch`，schema 仍为 v5。**没有 token 或凭据键**：`forge.token`、`landing.tokens` 等未知键以 `config-unknown-key` 拒绝。启用 PR landing：添加 GitHub remote，并在 profile 或仓库配置设置 `forge.provider:"github"`、`forge.remote:"origin"`，可选 `landing.mergeMethod` 与 `landing.default:"pr"`。凭据逐请求解析：先经可选 Host `ctx.get('credentials').resolve('GITHUB_TOKEN')`（`resolve` 抛错即以 `unauthenticated` 失败关闭，不回退），再读 Host 进程 `process.env.GITHUB_TOKEN`，最后用 `gh` CLI 自身已认证会话。规划时指定 `landing:"pr"` 或依赖仓库 `landing.default:"pr"`；纯 forge 的规划拒绝抛出 `forge-unavailable` 且不写入——绝不自动回退 branch。`landing` 仅塔可改，且只能在 mission 为 `planned`/`paused`/`blocked` 且尚无 PR/intent 时改。PR 模式的构建 mission 即使 `review.mode:optional` 也要求绑定 PR head 的干净 Tower review；artifact 保持绑定 head 的人类 acceptance。通过 `tower_script` 调用 `tower.landing.open({ missionId })`（首次只 push 缺失的远端分支；已打开 PR 仅在安全 fast-forward 时刷新 tip，绝不 force-push）、`tower.landing.status({ missionId })`（纯读取，所有角色）、`tower.landing.sync({ missionId })`（刷新 checks/head，对账外部合并/关闭/stale）与 `tower.landing.land({ missionId })`（仅塔可用的同步带门禁合并）；PR 模式的 `tower.mission.merge({ missionId })` 仍是四个默认异步方法之一，并复用既有持久 merge job。合并同时守卫接受的 reviewed/acceptance SHA 与 provider head；移动返回同时命名双方完整 SHA 的 `stale-head`。外部/人工合并对账为 `merged` 且 `landingOrigin:"pr-external"`；未合并即关闭的 PR 记录 `closed` 与 `pr-closed`，绝不报告为 merged。失败分类带 remedy：`unauthenticated`、`unreachable`、`stale-head`、`protected`、`method-not-allowed`，以及 `forge-unavailable`、`pr-closed`、`forge-intent-pending` 与合并竞态 `stale-base`。实验性原始 forge 插件仍为 `warn+allow` 且仅报告、绝不自动禁用；Tower PR 运行期间请保持它未挂载或一次只走一条带门禁的路径。真实 GitHub 分支保护/必需 checks/推送认证组合与 live GitHub smoke（仅当 `TOWER_FORGE_LIVE` 恰为 `1` 且已设置 `GITHUB_TOKEN` 时启用，否则干净跳过；启用后必须提供并通过断言 `TOWER_FORGE_LIVE_REPO=owner/repo`）默认不运行，仍属发布环境验证。

**第 8 步 —— 重启/重载并确认。** 完成 profile 升级与配置编辑后重启 DSH（安装或替换 Host 插件需要重启；升级脚本不会重载运行中的 Host）。Web Client 页面若打开请刷新。`ui.enabled` 与 `spawn.rule.text` 是 volatile 设置：profile 的审查策略设置与 UI 表面可不重挂载即时切换，但重启仍是验证新包的干净方式。然后用 `tower_mode` 检查：`pluginVersion` 应报告 `3.0.0-rc.1`，`allowAgentControl` 符合预期。在 `tower_script` 中运行 `inspect(await tower.repo.doctor({}))`，确认 `ptc-runtime`、`workspace-identity` 以及在适用时的 `model-routing`/`legacy-ui-bundle`/`plan-review`/`forge` 行符合预期；`doctor` 的 `compact:true` 只返回未通过的行。若升级脚本报告了 `PENDING LEGACY UI MIGRATION` 阻塞，请先清理点名的 `tower-ui`/`dsh-tower-ui` 条目（或删除无法编辑的旧行后重新运行显式升级），再把迁移视为完成。不要用 `plugin_manager` 升级，也不要在 Host 插件加载期间用它卸载：`remove_bundle dsh-tower` 会返回 `bundle-in-use`，因为它读取运行中 loader，而 loader 仍为 `tower-host` 行提供 bundle——该行不在 `list_plugins` 中且不可寻址。请退出 DSH，使用[卸载](#卸载)中的 CLI 路径。

### 状态、schema 与重载

- **状态 schema 仍为 `v5`。** 2.16.0 状态不需要迁移命令或手动编辑。3.0 的改动均为可选增量：根 `state.plan`、`state.scheduler`（旧状态读取为计划修订 0 / idle，在下一次计划/编辑前绝不自动 spawn）、可选根 `state.events`/`eventSeq` 与带事件标记的 `state.messages`、获批 `autoGitInit` 后的可选 `state.authorization`、roster `expectedCommonDir` 与 `modelAssignment`、mission `latestAssignment`/`landing`/`pr`/`landingOrigin`、根 `forgeIntent`/`forgeSeq`。旧状态照常加载；可选字段存在时严格校验。`watches`/`watchSeq` 与被移除的模型键在出现处被拒绝。更旧 schema 版本仍按既有 locked-write loader 自动迁移并保留 `state.json.v<N>.bak` 备份，与 2.x 相同。
- **备份与回滚安全。** 保留本指南开头的备份。由于 schema 版本未移动，2.16.0 状态仍可被 rc.1 读取；如果候选需要回滚，请恢复备份，而不是删除或手改 3.0 新增字段。
- **重启与缓存。** 更换安装包后重启 DSH；打开的 Web Client 页面请刷新。profile 配置在启动时读取，除非明确为 volatile（`ui.enabled`、`spawn.rule.text`）。`state.json` 只由 Host 在其锁下写入；升级时不要让第二个 Tower 进程访问同一状态。

## 迁移说明

- **3.0.0-rc.5 → 3.0.0-rc.6 —— 预发布交付 #443 权威计划修订、持久尝试归属/恢复与可加 schema v5，无需数据迁移**：请按上文“升级”中的“从 3.0.0-rc.5 升级到 3.0.0-rc.6（预发布）”操作。rc.6 交付 #444–#455：只追加权威计划修订与重放（#444）、调度器/尝试冻结输入快照与绑定到实际执行元组的证据（#445）、统一手工归属登记与容量记账（#446）、原地在线转移与显式 takeover（#447）、先落 fence 再取消且首终态胜出/隔离/完成自动归还（#448）、替换前新鲜确认停止（#449）、显式失败选择 `returnForRetry`/`releaseWithoutRetry`/`releaseOwnership`（#450）、重启恢复与未知存活处理以及针对已证明从未启动的调度 claim 的 `cancelUnlaunchedAttempt`（#451）、读取时 `legacy / unknown-provenance` 标注与不编造事实的显式 `resolveLegacy` 证明（#452）、完整周期保留与归档连续性（#453）、按角色分离的审计与只读 doctor 差异（#454），以及对抗性集成矩阵、有界持久性属性与变异证据（#455），另含仅测试的 CI 稳定性加固。状态仍为 schema **v5**，新账本为可选增量字段：没有迁移命令、手动编辑、新运行时配置键、模型工具、审批门或 UI 布局。配置仍为 **83** 个键 / **24** 个 section，工具 **3** 个（默认挂载 **2** 个），可见组件 **12** 个，进程内事件 **28** 个，自动事件 **16** 个具名类型、来自 **9** 个来源，稳定工具错误码 **60** 个；blocker 变为 **49** 个 code（33 gate、15 merge、3 rebase），`tower_script` 变为 **71** 个方法 / **15** 个命名空间（tower 71、worker 28、reviewer 26、survey 25、survey-sandbox 25），新增仅 tower 可调用的 `agent.confirmStop`、`agent.returnForRetry`、`agent.releaseWithoutRetry`、`agent.releaseOwnership`、`agent.cancelUnlaunchedAttempt` 与 `agent.resolveLegacy`。既有 rc.4/rc.5 计划记录仍以 legacy/unknown-provenance 只读且字节不变；未解决的 legacy active-unowned 节点拒绝内容编辑与隐式 spawn，直到操作者显式证明；非 plan 旧 mission 不受影响。rc.6 一旦写入新的只追加账本，回滚需要恢复变更前的状态备份，而不是仅安装旧版二进制。Node `>=24.9`、DSH 硬性下限 `0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`，以及已验证安装 pin `0.4.0-rc.1` 均不变。把包更新到 `3.0.0-rc.6`（profile 升级可使用上文 `scripts/upgrade-profile.mjs --version 3.0.0-rc.6`），重启 DSH，并确认 `tower_mode` 报告 `3.0.0-rc.6`。自动清理仍默认开启，五个 `worktrees.autoCleanup` 键与默认值不变：若从 rc.3 或更早版本升级，下方 rc.4 段的首次 attach 前保留警告仍然适用。rc.5、rc.4、rc.3、rc.2 与 rc.1 的全部说明仍适用。本指南不声称 rc.6 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release。

- **3.0.0-rc.4 → 3.0.0-rc.5 —— 预发布稳定性与宿主兼容波次，无需数据迁移**：请按上文“升级”中的“从 3.0.0-rc.4 升级到 3.0.0-rc.5（预发布）”操作。rc.5 适配 DSH `0.4.0-rc.1`（已安装并实测的验证 pin；硬性下限仍为 `0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`），只包含稳定性修复：非 TTY/过期锁文件的 profile 升级自动恢复（#416）、按 runner 类别比对的便携性能门禁与确定性报告复判（#417）、前台协调的延后清理与已落地合并对账（#418、#419）、inspect 视图生产可达性（#420）、跨平台路径泄漏诊断与可调用的 3.0 doctor/deny 指引（#421、#422），以及 DSH 0.4.0-rc.1 上失败关闭的原始文本 JSON 计划自动审查裁决（#442）。状态仍为 schema **v5**，Node `>=24.9`、**83** 个配置键 / **24** 个 section、**3** 个工具（默认挂载 **2** 个）、**65** 个 `tower_script` 方法 / **15** 个命名空间、**12** 个可见组件、**28** 个进程内事件、**60** 个工具错误码与 **48** 个 blocker 码均不变；不需要新的运行时配置键或数据迁移。把包更新到 `3.0.0-rc.5`（profile 升级可使用上文 `scripts/upgrade-profile.mjs --version 3.0.0-rc.5`），重启 DSH，并确认 `tower_mode` 报告 `3.0.0-rc.5`。自动清理仍默认开启：若从 rc.3 或更早版本升级，下方 rc.4 段的首次 attach 前保留警告仍然适用。rc.4、rc.3、rc.2 与 rc.1 的全部说明仍适用。

- **3.0.0-rc.3 → 3.0.0-rc.4 —— 预发布，自动清理默认开启，无需数据迁移**：请按上文“升级”中的“从 3.0.0-rc.3 升级到 3.0.0-rc.4（预发布）”操作。rc.4 新增默认开启的自动清理（#405–#412，用户文档 #413），并修复 `pack:check` 对 npm 12 按键 JSON 的支持（#414）。**在首次启动并 attach rc.4 之前**，若升级前已有的合格干净已合并主工作树、已结束 survey 的 sandbox、已合并 mission 的 review checkout 或遗留目录壳需要保留，请把生效的 `worktrees.autoCleanup.enabled: false` 写入 profile 和/或仓库配置：没有宽限期或迁移标记，首次真实清理触发即可立即删除它们，且被清理删除的干净检出无法由 Tower 恢复。五个 `worktrees.autoCleanup` 布尔键均为严格类型，默认 `enabled: true`、`includeAbandoned: false`、`includeSandboxes: true`、`includeReviewCheckouts: true`、`includeLeftovers: true`；逐键分层为代码默认 < profile < 仓库，非普通对象分组或非布尔值以 `config-invalid` 失败，未知嵌套键以 `config-unknown-key` 失败，没有环境变量/CLI/按次调用覆盖。对 A/B 主工作树，dirty、HEAD 已移动、不可证明或未知证据都会保留；默认 `includeAbandoned: false` 只排除 abandoned A/B/D；`completed` 或 `abandoned` survey 的 sandbox 即使 dirty 或缺少合并/HEAD 证据仍在 `includeSandboxes: true` 作用域内；dirty 或 detached 的 review checkout 仍可丢弃；C 与 F 从不读取 `includeAbandoned`。用只读的 `await tower.repo.cleanup({})` 查看生效设置、库存、预览计划与近期活动，它不清理、不写入、不武装清理。手动 teardown 仍可用，归档策略不变，失败是真实历史而非重试队列。宿主下限（`0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`，已在 `0.3.0-rc.4` 验证）、Node `>=24.9`、状态 schema **v5**、**83** 个配置键 / **24** 个 section、**3** 个工具（默认挂载 **2** 个）、**65** 个 `tower_script` 方法 / 15 个命名空间、12 个可见组件、28 个进程内事件、来自 9 个来源的 16 个自动事件类型、60 个工具错误码与 48 个 blocker 码继续适用；其余保持 rc.3 的默认值。把包更新到 `3.0.0-rc.4`，重启 DSH，并确认 `tower_mode` 报告 `3.0.0-rc.4`。下文 rc.3、rc.2、rc.1 的全部说明仍适用。

- **3.0.0-rc.2 → 3.0.0-rc.3 —— 预发布修复，无需数据迁移**：请按上文“升级”中的“从 3.0.0-rc.2
  升级到 3.0.0-rc.3（预发布）”操作。rc.3 让完成干净检查识别 Tower 自己记录的完整 `node_modules`
  链接（#395），让绑定当前 tip 的 `tower.verify.run` 回执成为 worker briefing 的默认要求（#396），
  并让缺失或非文件的 stress 清单在启动前以具名的 `StressInventoryError` 配置错误失败、而不是
  产品红灯（#398）。宿主下限（`0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`，已在 `0.3.0-rc.4` 验证）、
  Node `>=24.9`、状态 schema **v5**、**78** 个配置键 / **24** 个 section、**3** 个工具（默认挂载
  **2** 个）、**64** 个 `tower_script` 方法、`ui.enabled` 以及其余既有默认值全部不变；没有数据迁移。
  把包更新到 `3.0.0-rc.3`，重启 DSH，并确认 `tower_mode` 报告 `3.0.0-rc.3`。下文 rc.1 的全部
  破坏性说明与 rc.2 的平台 shell 行为仍然适用。

- **3.0.0-rc.1 → 3.0.0-rc.2 —— 预发布 shell 修正，无需数据迁移**：请按上文“升级”中的“从
  3.0.0-rc.1 升级到 3.0.0-rc.2（预发布）”操作。rc.2 只让可写的 `tower-worker`/`tower-survey-sandbox`
  preset 使用宿主机平台 shell（Windows 为 `pwsh`，POSIX 为 `bash`；`cordis.patch.yml` 携带条件行），
  `tower-reviewer` 与共享 `tower-survey` 仍无 shell。宿主下限（`0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`，
  已在 `0.3.0-rc.4` 验证）、Node `>=24.9`、状态 schema **v5**、**78** 个配置键 / **24** 个 section、
  **3** 个工具（默认挂载 **2** 个）、**64** 个 `tower_script` 方法、`ui.enabled` 以及 rc.1 的其余
  默认值全部不变；没有数据迁移。把包更新到 `3.0.0-rc.2`，重启 DSH（Windows 上请重启/重载以便
  preset 重新组合），并确认 `tower_mode` 报告 `3.0.0-rc.2`。下文 rc.1 的全部破坏性说明仍然适用。

- **2.16.0 → 3.0.0-rc.1 —— 预发布，含破坏性变更**：请按上文“升级”中的“从 2.16.0 升级到
  3.0.0-rc.1（预发布）”逐步迁移。要点：DSH `0.3.0-rc.2+` 且提供 `ctx.ptcRuntime` 是硬性下限
  （已在 `0.3.0-rc.4` 验证），`host-unsupported` 无回退；旧 23 个 `tower_*` 模型工具（含
  `tower_wait`）全部移除且无别名，64 方法的 `tower_script` facade 是唯一编排入口（`tower_wait`、
  `minWaitMs`、`spawn wait`/`waitMs` 被拒绝；自动事件与四个默认异步方法取代等待；脚本中无 Node API）；
  仓库身份只认规范化会话 cwd，`repoRoot` 在所有工具上被拒绝；`autoGitInit` 需通过 `userQuestions`
  获得明确人类批准；已移除的 `spawn.workerModel`/`reviewerModel`/`surveyModel` 以 `config-unknown-key`
  失败，须迁移到 profile 的 `spawn.models` + `spawn.defaults`；独立 `dsh-tower-ui` 包退役（显式升级脚本会
  检测并带备份清理 `dsh-tower-ui`/`tower-ui` profile 残留，或以便于操作的待迁移警告停止；旧 profile 须在
  3.1.0 前移除），`ui.enabled` 是默认 true 的严格 profile 布尔键；调度器默认启用（`scheduler.autoMerge`
  与 `plan.autoReview` 默认 false）；forge PR landing 默认关闭（`forge.provider:"none"`、
  `landing.default:"branch"`）。状态 schema 仍为 **v5**，新增字段均为可选增量；升级前备份
  `state.json`，更换包后重启 DSH/重载并刷新打开的页面。最终表面：3 个工具（默认挂载 2 个）、
  78 个配置键 / 24 个 section、12 个可见组件、28 个进程内事件、9 个来源的 16 个自动事件类型、
  60 个工具错误码与 48 个 blocker code，包版本 `3.0.0-rc.1`。命令与细节见升级章节；更早版本的
  迁移历史保持在下文不变。

- **2.15.0 → 2.16.0 —— 次版本，无需迁移**：状态 schema 仍为 **v5**，既有状态字段没有变化，也没有新增
  状态字段，旧状态文档仍然有效并按原样加载，因此不需要任何状态编辑或迁移。配置面未变，仍为 **67
  个键 / 19 个 section**（不新增配置键或 section）；注册工具数仍为 **23**（默认挂载 18 个，不新增
  工具），可见组件面仍为 **13**，进程内事件仍为 **26**，blocker 注册表仍为 **40** 个 code，工具错误码
  注册表仍为 **47** 个；支持的宿主 pin 移至 DSH `0.3.0-rc.4`（Node.js `>=24.9`），它是本版本经真实
  mount smoke 验证的支持宿主（见 [COMPATIBILITY.md](../../../COMPATIBILITY.md)）。独立私有 Web Client
  bundle `dsh-tower-ui` 保持 **0.3.0** 与相同的十个 chunk；没有破坏性或默认工具输出形状的 schema
  变更——唯一的新增是可选增量字段——Web 渲染器也不变。需要注意的行为：
  - **可选的读取时 roster 健康信息（#365）。** `tower_inspect({view:"roster"})` 的每条行以及非 compact
    的单代理 roster 回复可能额外带有 `health`（`working`/`retrying`/`idle`/`unknown`）、`modelRetries`
    （当前步骤 Host `llmRetry` 投影中最高的 `retry`；`health` 已知时存在）与 `healthReason`（仅
    `unknown` 时存在）。这些字段是可选的增量：每次读取时从存活的 Host agent 及其 `llmRetry` 会话投影
    计算，绝不持久化，也绝不从 worktree 沉默或经过的时间推断，不读取转录或日志。存活 agent 的状态是
    权威的：存活且 `idle` 的 agent 即使投影缺失、不可读或畸形也仍为 `idle`（可读到残留的 retry 时如实
    报告，否则 `modelRetries:0`）；存活且 `running` 的 agent 在投影查询失败或畸形时降级为省略
    `modelRetries` 的 `unknown`。只要 `health` 已知就一定存在 `modelRetries`。`agents` 注册表缺失或
    不可用、句柄已不存活、状态无法判定，或 running agent 的投影失败时，返回带有限稳定原因 token 的
    `unknown`，绝不猜测或携带 Host 错误文本。不新增配置键、工具参数、状态 schema 字段或状态写入；
    `compact:true` 的 roster/status 形状以及 `stalled`/`progress` 的含义均保持原样。
  - **紧凑的监督读取（#368）。** `tower_inspect({view:"doctor", compact:true})` 现在返回
    `{ok, total, counts, checks}`：`total` 是完整检查行数，`counts` 统计每一种状态（始终包含
    `pass`/`warn`/`fail`/`skip`，且总和等于 `total`），`checks` 只包含未通过的行，每行完整保留原有的
    `id`、`status`、完整 `detail`、`action` 与文案；通过行被省略并计入 `counts.pass`。单独使用
    `checks:true` 仍返回不含诊断的全部检查行，两者同时给出时 compact 优先，默认完整 doctor 报告不变。
    `tower_finding` 的 `op:"list"` 接受 `compact:true`，把每个列表行投影为跟进所需的白名单字段
    （`id`、`title`、`type`、`severity`、`status`、存在时的 `missionId`/`location`、`fixCommit`、
    `resolvedBy` 以及 fixed 时的 `fixedAt`），省略正文（`summary`、`details`、`suggested_fix`、
    `notes`）与簿记元数据，同时保留 `counts`、`total`、`filtered`、`action` 与过滤条件不变，并标出
    `compact:true`。`full:true` 是默认完整行的显式写法；`compact:true` 与 `full:true` 同时给出会以
    `invalid-argument` 拒绝。默认列表、按 `id` 的单条完整读取、过滤与 `limit` 均不变。这些只是供调用方
    显式选择的响应形状，不需要任何状态迁移。
  - **文档中的 PowerShell 安全命令（#355）。** 当前说明改为直接命令，例如
    `node scripts/test-shards.mjs -- --test-concurrency=1`、`node scripts/bench-tools.mjs --json ...`
    与 `node scripts/perf-gate.mjs --report ...`，它们在 PowerShell、cmd 与 bash 中都可用。在 Windows
    PowerShell 中，把参数放在分隔符之后的 npm-run 写法会丢掉分隔符并让 npm 把这些参数当成自身配置，
    因此 `npm run docs:check` 现在会拒绝当前文档中任何未加限定的该写法（包括跨行折行）；只有明确点名
    PowerShell 并同时给出直接 node 替代命令的陷阱说明，或明确限定 bash/CI 的说明，才可引用它。doctor
    的性能建议（`host/doctor-perf.js`）也打印同样的直接 node 形式。这只影响文档与建议文本，不改变已安装
    版本的运行时行为。
  - **文档中受守卫的数值常量（#367）。** 已接受的 ADR 与参考页引用由导出常量拥有的数值时，现在在同一行
    内联于正文之后使用成对标记，例如 `<!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const -->`；
    `npm run docs:check` 从被检查的树导入所属模块并比较声明的数值与实时导出值，漂移时指出文件、行、
    常量、所属模块、期望值与实际值。未知、畸形、非数字、位于行首或未闭合的标记都 fail-closed；代码中的
    示例不参与检查，注册表不保存数值。本次还把 ADR 0023 的概览任务行上限由 50 更正为 20 行，与导出的
    `DSH_GO_MAX_MISSIONS` 和 `DSH_GO_SNAPSHOT_LIMIT` 一致——这只是文档更正，不改变运行时行为，也不声称
    任何 3.0 功能。该约定记录于 `CONTRIBUTING.md` 与 `docs/reference/testing.md`。
  - **发布证据工具仅供开发使用（#366）。** `scripts/release-evidence.mjs` 及其库从真实测量生成临时的
    结构化 facts 文件，并对最新 `COMPATIBILITY.md` 行做 fail-closed 校验；它们被排除在 npm 包之外，
    不新增随包发布的命令、工具、配置键或运行时行为。facts JSON 从不提交，`docs:check` 中常开的占位符
    守卫也只影响文档检查。已安装用户无需为此项做任何事。
  重启 DSH 或重装插件以加载更新后的包文件、重新生成的工具描述、schema 与类型；Web Client 保持打开时
  请刷新页面。不需要状态迁移、配置编辑、新增 section 或 UI bundle 变更。
- **2.14.0 → 2.15.0 —— 次版本，无需迁移**：状态 schema 仍为 **v5**，既有状态字段没有变化，也没有新增
  状态字段，旧状态文档仍然有效并按原样加载，因此不需要任何状态编辑或迁移。配置面未变，仍为 **67
  个键 / 19 个 section**；注册工具数仍为 **23**（默认挂载 18 个），可见组件面仍为 **13**，进程内事件
  仍为 **26**，blocker 注册表仍为 **40** 个 code，工具错误码注册表仍为 **47** 个；支持的宿主 pin
  仍是 DSH `0.3.0-rc.2`（Node.js `>=24.9`）。独立私有 Web Client bundle `dsh-tower-ui` 保持
  **0.3.0** 与相同的十个 chunk；工具输出 schema、Web 渲染器或 UI bundle 逻辑均不变。需要注意的
  行为：
  - **可选的 `dshGo` 清单与 `ctx.dshGo` 桥接（#360，ADR 0023）。** `package.json` 新增可选增量的
    `dshGo` 清单（协议 v1，`minApp: "2.1.0"`，中英双语），贡献一个输入框动作 `tower-open`（静态
    `open` 效果，打开 `panel:tower-overview`，从不调用 Tower 命令或处理函数）、一条输入框状态条
    `tower-strip`（单行，最多 24 个 Unicode 码点，点按打开概览）以及一个只读概览面板
    `tower-overview`（放在 `session.tab` 与 `chat.panel`，显示本地化标题、四项指标与最多 20 条最近
    任务线）。在没有 `dshGo` 桥接的宿主（包括 DSH Web）上，清单被忽略，可选的
    `ctx.inject(['dshGo'], ...)` 注册不会执行，`dshGo` 从不进入顶层 `inject`，插件加载与行为与之前
    完全相同。存在桥接时，Host 只注册只读的状态条/面板数据读取器：数据只来自既有的有界 `towerUi`
    投影，并且只使用当前订阅自身的会话；首次读取在订阅时立即开始，刷新按固定两秒间隔有界进行且
    不与在途读取重叠，仅在数据变化时发出；取消或卸载会停止定时器、中止并丢弃在途工作；服务缺失、
    读取被拒绝或快照畸形时降级为明确的不可用视图。原生界面的任何部分都不写 `state.json`、活动
    日志、锁、roster 或模式存储，也不新增配置键、状态字段、事件或组件。App 低于 `minApp` 时宿主
    只隐藏原生贡献。
  - **只读范围与有意省略项。** DSH Go 界面绝不切换 Tower 模式或所有权、回应审查、派生 worker、合并、
    批准或修改设置；这些操作仍以 Host 工具/配置和 DSH Web 界面为权威。2.15.0 有意不移植：原生设置
    或任何写操作控件、被拒绝工具行、临时悬浮层或 toast、回合脚注、消息/会话动作以及输入框工具。
  - **原生 `dsh-go/view` 工具卡片（#360，ADR 0023）。** 十二个工具（`tower_mode`、`tower_init`、
    `tower_inspect`、`tower_plan`、`tower_spawn`、`tower_mission`、`tower_review`、`tower_verify`、
    `tower_test`、`tower_complete`、`tower_merge`、`tower_wait`）通过 `output.presentationMeta`
    附加可选的只读卡片元数据 `{"dsh-go/view": <view>}`。每张卡片都是对已返回结果的纯函数、有界
    （JSON 至多 8 KiB、40 个组件节点、6 层）摘要；由于该 API 没有语言参数，摘要使用语言无关的字段
    键。畸形、超大、抛错或未知的结果不产生视图，并回退到通用行。Web 宿主忽略该元数据，其余工具
    保持原生通用行，工具输出 schema 与 Web 渲染器不变。
  - **DSH Go 目标与验证边界。** `dshGo.minApp` 为 `2.1.0`。清单与视图已按已发布的 DSH Go 协议
    schema 验证，并由确定性构建器与假桥接测试覆盖；真实 DSH Go 2.1.0 宿主上的实时渲染与交互
    **仍待验证、本次不声称**（本地没有可用的 DSH Go 运行时）。DSH 桌面 mount smoke 与离线套件仍
    针对固定的 DSH `0.3.0-rc.2` 宿主运行，它们不是 DSH Go 证据。完整的只读契约与省略项见
    [DSH Go 原生只读界面](../reference/dsh-go.md)。
  重启 DSH（或 DSH Go）或重装插件以加载更新后的包清单；Web Client 保持打开时请刷新页面。既有工具
  描述、schema、类型与 UI bundle 均未变化。
- **2.13.0 → 2.14.0 —— 补丁版本，无需迁移**：状态 schema 仍为 **v5**，既有状态字段没有变化。所有新增
  字段都是可选增量：mission 的 `checkpoints`/`checkpointSeq`（仅 build 与 artifact mission 携带，
  survey 不带）；attempt 的 `requestId`、`environment`、`context`、`summarySource`、`summaryChars`、
  `resumeOf`、`priorCause`、`priorResumable`、`startTip` 与 `lastTip`；roster 的来源/先前结果字段；
  以及根 `attemptTokens` 持久令牌索引。不含这些字段的旧状态文档仍然有效并按原样加载，因此不需要任何
  状态编辑或迁移。配置面未变，仍为 **67 个键 / 19 个 section**；注册工具数仍为 **23**（默认挂载
  18 个），可见组件面仍为 **13**，进程内事件仍为 **26**，blocker 注册表仍为 **40** 个 code，工具
  错误码注册表仍为 **47** 个；支持的宿主 pin 仍是 DSH `0.3.0-rc.2`（Node.js `>=24.9`）。独立私有的
  Web Client bundle `dsh-tower-ui`（`ui-bundle/package.json`）从 **0.2.2** 升至 **0.3.0**：chunk 从
  9 个增至 **10** 个，新增 `ui-bundle/client.section.js`；实测逻辑总行数为 **3,073** 行，处于属主
  2026-12-18 在 ADR 0011 同日修正案中批准的上限 **3,300** 行之下（此前为 2,600），1,782 行下限、
  每文件（含 `client.locales.js`）**400** 行上限与 locale 数据守卫均不变。重启 DSH 或重装插件以加载
  重新生成的工具描述、schema、类型与更新后的 UI bundle；Web Client 保持打开时请刷新页面。需要注意的
  行为：
  - **可选的 spawn 上下文、环境策略与幂等尝试令牌（#264 阶段一，ADR 0019）。** `tower_spawn` 新增
    三个可选增量输入；全部省略时保持历史 `fresh` 冷启动与结果字节不变。
    `context:"worker:<roster-name>"` 只指向同一 mission、分支 worktree 的 build 形状（build 或
    artifact）mission 上一个**已停止**的 Tower 属主 `worker` roster 行。reviewer、survey、其它
    角色/形状、跨 mission、运行中/active/保留的行、`retired`/被取代的行与未知目标在任何写入前以
    `invalid-argument`/`invalid-transition` 拒绝；被取代行的旧子代理绝不被唤醒。
    `environment:"auto" | "reuse" | "recreate"`（默认 `auto`）只能与 `worker:<name>` 同用；与
    `context:"fresh"` 或 `context:"tower"` 同用、或与 `op:"takeover"` 组合时在写入前拒绝。`auto`
    仅在复用谓词证明已记录环境时原地恢复：目标为该 mission 已停止的 worker 行；已记录路径为本仓库
    真实且已注册的 worktree 目录，所有权、真实路径、已附着分支与 roster 的 `cwd`/`branch` 均匹配；
    后代目录观察是权威的并报告子代理未运行；该行没有仍打开的旧 attempt；且 HEAD 是完整提交并自前一
    attempt 记录末端（`lastTip ?? startTip`）下降。脏文件与未跟踪文件允许原地保留。原地恢复只通过
    既有的消息驱动宿主路径 `tower_send(wake:true)` 相同的、恰好一次受保护的
    `sendMessage(exec.agent, target.agentId, [briefing], {signal})` 完成，保留同一 roster 行与
    `agentId`，记录新的 attempt/turn/generation，并把先前结果保留为 `previousOutcome` 等相关字段。
    它在投递时返回（`resumed:true`、`environment:"reused"`；`wait:true` 报告
    `waitUnsupported:true`），随后由完成/看门狗、中断或死亡写入者关闭新 attempt。`sendMessage` 未
    投递时该行保持 `failed`（绝不 active），新 attempt 以分类后的原因、`resumable` 与 `remedy`
    关闭，恢复需用**新**令牌再发起一次显式调用。环境缺失、失效、属于他人或无法验证时绝不唤醒旧子
    代理：`auto` 与显式 `recreate` 选取最新检查点中 `tip` 为可取回完整提交且是（或等于）前一
    attempt 记录末端祖先的检查点，退休旧行（保留 `previousOutcome`），在**新的**分支/worktree
    （`<mission branch>-r2`、`-r3`…；旧 checkout/分支原样保留且绝不被接管或采用）上于该检查点
    末端启动全新 worker，并附上至多 6000 字符的检查点简报：检查点 id/序号/末端、紧凑任务计数与最多
    20 条未完成任务、上次 worker 报告/残差摘录（≤1200 字符）与 `git diff --stat`（≤1200 字符），
    并如实说明未复制任何 transcript、旧 checkout 的未提交改动不在新 checkout 中。没有有效检查点时
    以 `invalid-transition`（`details.reason:"no-valid-checkpoint"`、`resumable:false`）拒绝，并
    给出记录检查点或改用 `context:"fresh"` 的补救；绝不静默回退到 fresh。显式 `reuse` 在环境无效时
    拒绝，不回退且不写入。
  - **检查点（#264 阶段一，schema v5 增量）。** 检查点是已提交分支末端加紧凑任务快照，绝不包含未提交
    工作。塔通过 `tower_mission({id, checkpoint:{note?}})` 显式记录（仅塔可用的单 mission 形式；
    worker/reviewer 得到 `not-authorized`，批量形式被拒绝，没有有效分支/提交末端的 mission 会被干净
    拒绝）。`task_done`（单个与原子批量形式）在与任务编辑相同的状态修订中自动捕获，备注为
    `task done: <text>`；没有可取回分支末端时任务仍完成、不记录伪造 sha，并写入一条
    `checkpoint skipped after task_done: …` 活动行。每项为 `{id, seq, at, tip, tasks, note, source,
    attemptId?, rosterName?}`，`id` 为单调且永不复用的 `ckpt-<missionId>-<seq>`，`source` 为
    `explicit` 或 `task_done`。每个 mission 最多保留 **24** 条 / **32,768 个 UTF-8 字节**的序列化
    检查点（先裁最旧条目）；任务快照最多 **40** 条任务，文本裁剪到 160 字符；`note` 至多 500
    字符。`mission.checkpointSeq` 记录最后分配的序号。来源只指向捕获时该 mission 的 **worker**
    attempt/roster 行（当前 worker 属主，否则最新非退休 worker 行），绝不选择 reviewer attempt
    （即使它更新）；没有 worker attempt 时省略来源且不移动 `lastTip`。`lastTip` 仅在检查点末端自
    该 attempt 已记录末端下降时，通过状态锁内的比较并交换推进；迟到的较旧捕获仍作为检查点追加，但
    绝不回退 `lastTip`，有效候选选择优先采用最前进的有效祖先末端。survey 不携带检查点。
    `tower_inspect` 在单 mission `status` 详情的 `detail.mission.checkpoints` 与
    `detail.checkpoints` 中显示（有界、最旧在前），从不出现在 dashboard 行；attempt 投影新增
    `requestId`、`environment`、`context`、`checkpointId`、`resumeOf`、`priorCause`、
    `priorResumable`、`startTip`、`lastTip` 与 `tip`，按 agent 的 roster/status 行新增
    `environment`、`context`、`checkpointId`、`resumeOf`、`lastAttemptId` 与先前结果字段。
  - **`attemptId` 幂等与持久令牌索引（#264 阶段一）。** `attemptId` 是可选调用方令牌：1–120 个
    字符，取自 `[A-Za-z0-9._:-]` 并以字母数字开头。它保存在 attempt 的 `requestId`，区别于 Tower
    生成的 `attempt-<uuid>` `attemptId`。第一次持久 attempt 写入在状态锁下原子消费该令牌；同一令牌
    跨所有 mission 与 roster 名称至多启动或激活一个 worker。用同一令牌重试（或把它用于另一
    mission/目标）会以确定的 `invalid-transition` 拒绝（`details.reason:"duplicate-attempt-token"`、
    `details.existing`、`details.attemptId`，以及 `details.mismatch` 或改用新令牌的补救），绝不进行
    第二次激活或 `sendMessage`。在第一次 attempt 写入之前被拒绝的调用（校验错误及写入前环境/停止
    状态拒绝）不消费任何令牌。已消费令牌同时镜像到 schema v5 可选的持久根索引
    `state.attemptTokens`（`{requestId, attemptId, missionId, rosterName, environment, context,
    agentId, state, summarySource?, summaryChars?}`）。普通 `state.attempts` 台账仍在超过 500 条
    已结束记录时裁剪，但 `attemptTokens` **刻意永不裁剪**，所以所属 attempt 行被裁掉后旧令牌仍会被
    拒绝。
  - **有界 Tower 编写摘要 `context:"tower"`（#264 阶段二，ADR 0019）。** 使用
    `context:"tower"` 时，既有 `instructions` 输入是唯一摘要来源：必填、非空白，且最多 **8,000 个
    Unicode 字符**（按码点计，`summaryChars` 报告该计数）。缺失、非字符串、仅空白或超长的摘要在任何
    预检、预留、attempt 或写入之前以 `invalid-argument` 拒绝，携带 `details.reason`
    `tower-summary-missing` / `tower-summary-invalid` / `tower-summary-blank` /
    `tower-summary-too-long`、`field:"instructions"`、`length`、`max:8000` 与 `nextAction`。
    reviewer/survey 角色与形状、`op:"takeover"` 及显式 `environment` 在写入前拒绝。有效调用走普通
    fresh 冷启动路径启动一个**新** worker：配置新 checkout 并以 `worker` preset 调用一次
    `subagents.startActivation`；绝不调用 `sendMessage`/唤醒，不恢复、复用或附着旧子代理，不读取
    Tower 或 worker 会话日志，也绝不 fork 或继承对话 transcript。简报保留常规段落，并新增一个专用
    **Tower-authored context summary** 段，标题说明它是 Tower 编写的有界摘要、不是旧 transcript、
    也不是 fork/继承会话；摘要正文即 `instructions` 原文，不会作为 `Extra tower instructions` 重复
    出现（该块只留给 `fresh` 与 `worker:<name>`）。摘要中省略的决定不会到达 worker。spawn 结果、
    roster 行、attempt 记录、持久令牌行与 spawn 活动行记录 `context:"tower"`、
    `environment:"fresh"`、`summarySource:"tower"` 与 `summaryChars:<N>`；摘要正文绝不写入状态、
    令牌索引或活动日志。`attemptId` 遵循同一幂等规则。`summarySource` 与 `summaryChars` 是经状态
    语义校验的可选增量 attempt/roster/token 来源字段（`summarySource:"tower"` 仅可配
    `context:"tower"`，`summaryChars` 为 1–8,000 的整数）。在已安装 DSH `0.3.0-rc.4` 上原生托管
    API 没有 fork/resume/source 选项（M302 静态核对）；因此 Tower 只提供上述消息驱动的原地恢复与
    检查点引导的全新重建，不声称原生 transcript 克隆或 fork。本版本的行为由真实临时仓库与假宿主
    服务的离线测试覆盖，本次发布的实测证据没有在已安装宿主上执行这些调用。
  - **只读 `towerUi` 投影与 Gateway Remote（#269，ADR 0022）。** Host 入口在 `apply` 的 effect
    内提供只读 Cordis 服务 `towerUi`。它是投影而非工具：不注册任何工具、提示词、事件、配置键、错误
    码、状态字段或活动记录。在已安装 DSH `0.3.0-rc.4` 上，Typert Gateway 通过通用 SRC 路径发现它：
    冻结的 `typertRemote` 绑定 `{service, serviceKey:"towerUi", namespace:"towerUi"}`，加上类原型上
    冻结的 `"@deepseek-ai/dsh-typert-protocol/remote-methods"` 描述符，其 `snapshot` 与
    `taskDetail` 方法各自声明冻结的 `resources` reader 映射
    `{towerUi: <返回空列表的冻结函数>}`。Gateway 把空 reader 列表视为无效资源，因此在任何
    `remoteAccess` 策略判定之前以 `remote-access/denied` 原因 `resource-invalid` 拒绝所有非属主
    Peer（与任何宽松策略绑定无关）；属主 Peer 跳过资源解析而被允许。客户端通过仅属主的 `/api`
    通道调用 `connection.rpc.call('/api', 'towerUi/snapshot', {args:{request}}, signal)` 或
    `towerUi/taskDetail`，收到 `{ok:true, value}` 或 `{ok:false, error}`；`signal` 是 Gateway
    注入的最后一个 Host 参数，从不是线上字段。`snapshot` 接收 `{sessionId, cursor?, limit?}`，
    `limit` 默认 **40**、接受范围 **1–100**（非法值或格式错误/异属游标以 `invalid-argument` 拒绝，
    绝不静默钳制），返回 `{active:true, available:true, revision, totals:{missions, done, open,
    inProgress, executing}, missions:[{id, title, kind, status, execution, owner, tasks:{total,
    done, open, dropped, inProgress}, updatedAt}], nextCursor, cursorReset?}`。mission 行采用稳定的
    与语言环境无关的顺序（`updatedAt` 降序，再按 `id` 升序）；`totals` 始终是全部实时 mission 的
    工作区全量，不只是当前页，且 `inProgress` 从 `open` 单列（绝不同时计入 `open`）。`nextCursor`
    是不透明游标，绑定签发会话与仓库状态文件；同一修订上继续分页无缺口、无重复，若期间修订改变则
    返回新修订第一页并带 `cursorReset:true`。`taskDetail` 接收 `{sessionId, missionId, taskIndex?}`，
    只搜索实时 `state.missions`：mission 展开返回有界 `scope` 与 `blockers`（各最多 **20** 条，
    带完整总数与 `truncated`）以及最多 **200** 行任务（保留原始 0 起 `index`，带
    `tasksTruncated`）；单任务查询只返回该任务与小型 mission 摘要。所有投影字符串按 Unicode 码点
    裁剪到最多 **500** 字符并以 `…` 结尾，绝不拆开代理对。只投影真实持久字段：当前任务行只有
    `index`、`text`、`status` 与 `note`；该状态模型没有逐任务时间戳、证据、检查、测试运行、
    备注、评审或 blocker 原因字段，绝不编造。归档与历史 mission 从不读取。缺失/非法会话或会话的
    Tower 模式关闭时返回 `{active:false, available:false, reason:"mode-off" |
    "session-unavailable", ...}` 且不读取状态。缺少状态时如实返回修订 0 的空投影，不创建目录、状态
    文件、锁、看板或活动行；损坏或撕裂的状态读取显式失败、丢弃缓存条目，绝不返回较旧的缓存文档。
    缓存为以状态文件路径为键、最多 **16** 个文件的 LRU，命中要求读取前后两次 stat 签名一致；缓存
    文档深度冻结，每次响应都是新的纯 JSON 安全对象（缺失可选值为 `null`）。调用遵守 `signal`，
    已中止或随后中止时以 `cancelled` 拒绝；`dispose()` 清空缓存并取消在途调用。HMR/卸载撤回
    Cordis 提供并释放服务；没有 `ctx.provide` 的 Host 静默跳过，只有既有冲突提供才告警并跳过，
    两者都不使插件 apply 失败，也不影响 Tower 工具。TypeScript 形状见 `types/index.d.ts` 的
    `TowerUi*` 声明。
  - **原生会话面板内的 Tower 区段与独立 UI bundle 0.3.0（#269，ADR 0022）。** 可选私有 bundle
    `dsh-tower-ui` 从 0.2.2 升至 **0.3.0**，在原生 0.3.0 会话面板卡片**内部**新增一个 Tower 区段，
    绝不替换、克隆或 fork 原生卡片。它只注册一个 `conversation.session.panel.section` 列表条目
    （`id:"tower"`、`order:150`、`locale:"tower-ui"`、本地化 `label` thunk）和一个带键
    `conversation.session.panel.section.actions` 条目（`key:"tower"`），用于尾部 `done/total`
    进度、本地化进行中数量与简短陈旧标记；除既有卡片/停靠栏/拒绝行/覆盖条表面外不注册任何其它
    条目。每个 `sessionId` 的首次有界 `towerUi/snapshot` 探针决定可见性：`active:false`
    （`mode-off` 或 `session-unavailable`）时两个组件都返回 `null` 并停止轮询，原生面板保持纯原生
    状态与布局。同一面板保持打开期间切换模式，会在区段重新挂载（重新打开面板或刷新页面）时被察觉。
    原生头部拥有唯一的全局折叠；mission 与任务行使用原生 `DisclosureRow` 原语（点击或键盘
    Enter/Space、原生 `aria-expanded`），不添加第二个标题卡或切换按钮，原生语义在折叠时隐藏正文并使
    其不可聚焦。区段只通过惰性解析的 `ctx.get('connection')` 读取上述两个 `towerUi` RPC；新区块
    没有状态/活动/锁写入、工具调用、`localStorage`/`sessionStorage`/cookie、`fetch`、WebSocket
    或额外 DOM 写入（整个 bundle 唯一的 DOM 写入仍是既有受保护的 style 标签注入）。加载、空、错误、
    不可用与陈旧状态均有 EN/ZH 本地化呈现：错误提供重试且绝不渲染原始 RPC/Host 文本、代码或路径；
    陈旧只在已有较早实时数据后一次刷新失败时发生，保留旧行并显示明确的过时横幅，下次成功刷新即清除；
    绝不把历史推导快照当作实时，历史回退未实现。轮询为每 **1,500 ms** 的单飞递归 `setTimeout`；
    每个挂载生命周期一个 `AbortController`，卸载时中止、清除计时器并忽略迟到结算。分页使用默认
    `limit:40` 与本地化“加载更多”按钮读取 `nextCursor`，页面错误保留已加载行并允许重试；
    `cursorReset:true` 或修订改变时以新修订第一页替换列表。mission 与任务详情在首次展开时按需加载、
    按修订缓存，只渲染真实投影字段（缺失时如实显示未记录备注/无更多详情）。展开状态只存在于控制器
    内存，按 mission id 与 `(missionId, taskIndex)` 键控：对仍存在的 id 在实时更新间保留，新节点
    从折叠开始，折叠 mission 保留任务展开与详情缓存，消失的 id 被清理，页面刷新全部重置。可见文本、
    按钮与 aria 标签来自 `tower-ui` 的 EN/ZH 词典（**211** 个键对；`client.locales.js` 258 行）。
    bundle 共 **10** 个 chunk，包括新增的 `ui-bundle/client.section.js`（377 行）；实测逻辑 **3,073**
    行，处于 ADR 0011 2026-12-18 修正案的 **3,300** 行上限之下，每个 `.js` 文件（含 locale 目录）
    仍至多 **400** 行，1,782 行下限与 locale 数据守卫不变。没有配置键或功能开关控制该区段：由该会话
    Tower 模式开启决定。#276（将 UI 合并进主 bundle）仍搁置且未启用。重启 DSH 或重装插件并刷新页面
    以加载更新后的 bundle。本次发布的实测证据是离线假加载器/假 hooks/假计时器测试
    （`tests/ui-bundle.test.mjs` 及预算负向变异证明）。发布负责人另外把合并候选 `8bcbf3e` 打包加载
    到已安装的 Desktop DSH `0.3.0-rc.4`，在真实 Web 外壳中看到原生会话面板的 Tower 区段
    （`90/101`），并展开 M307 mission 行看到本地化详情与 12 个已完成任务；折叠/键盘、任务详情
    按需展开、分页与像素级几何/视觉验收未实机演练。
- **2.12.0 → 2.13.0 —— 次版本，无需迁移**：状态 schema 仍为 v5，既有状态字段没有变化。持久任务台账只新增
  可选根键 `jobs` 与 `jobSeq`；不含它们的旧状态文档仍然有效并按原样加载，因此不需要任何状态编辑或迁移。
  配置面未变，仍为 **67 个键 / 19 个 section**；注册工具数仍为 **23**（默认挂载 18 个），可见组件面仍为
  **13**，进程内事件仍为 **26**，blocker 注册表仍为 **40** 个 code；工具错误码注册表因新增 `job-active`
  从 46 增至 **47** 个。没有新增工具、配置键、组件、section、事件或任务查询界面。支持的宿主 pin 仍是
  DSH `0.3.0-rc.2`（Node.js `>=24.9`）。重启 DSH 或重装插件以加载重新生成的描述、schema 与文档；使用
  UI 时请刷新页面。需要注意的行为：
  - **四个工具的可选 `async`；默认同步路径不变（#259、#260）。** `tower_merge`、`tower_verify`、
    `tower_test` 与 `tower_complete` 接受可选布尔参数 `async`（默认 `false`）。缺省或 `false` 时保持
    原有的同步管线与结果字节不变；非布尔 `async` 在写入任何任务行之前以 `invalid-argument` 拒绝。
    `async:true` 先执行相同的授权与校验，然后返回受理句柄 `{accepted:true, job:{id, kind,
    status:"running", missionId, requestedAt}, deduplicated, nextAction}`，**没有 `ok` 标志**。后台
    工作在全新的分离 async-local 帧中用自己的 Tower 实例与 AbortController 复用同一条既有管线。
    `(kind, missionId, inputDigest)` 是幂等键：同一调用在该任务仍 `running` 时重复提交，会返回同一
    任务并带 `deduplicated:true`，不重复启动任何工作；已结算的匹配行不阻止新调用，新调用取得下一个
    任务 id。每个仓库最多一个活动 `merge` 任务，`verify`/`test`/`complete` 三类合计每个 mission 最多
    一个活动任务。冲突的异步调用，或持有者存在时被持有类型/任务的同步调用，以新编目的 `job-active`
    错误拒绝，消息与 `details.holder` 点名持有者；任务不排队。没有活动持有者时，同步调用的行为与之前
    完全相同。
  - **持久任务行与通知；崩溃对账而非继续执行（#259、#260、#262）。** 可选根数组 `jobs` 与单调
    `jobSeq` 位于 state v5。任务行记录 `id`（`job-<n>`，永不复用）、`kind`
    （`merge|verify|test|complete`）、`status`（`running`，随后进入一个终态
    `completed|failed|cancelled|unknown`）、`missionId`、捕获的提交者 `agentId`/`agentName`、
    `inputDigest`、各时间戳、`host:{pid, boot}`、有界的 `result`/`error` 摘要、`noticeId` 与
    `notifiedAt`。每个仓库保留最新 100 条终态或 `unknown` 行；`running` 行从不裁剪。结果与错误摘要
    限制在 8 KiB 内并用确定性的 `… [truncated]` 标记截断；完整证据仍保存在既有的合并与 mission
    记录中。后台失败结算为 `failed`、`result:null`，在 `error.code`/`error.message` 保留底层已编目
    code 与消息；它不会作为工具错误抛出，也不改变任何 mission 状态。结算是一个首次胜出的 state
    事务：写入终态行，并由合成发送者 `tower-jobs` 向捕获的提交属主（根会话 `tower` 或子代理的
    roster 地址）追加恰好一条持久 inbox 通知，其 id 记为 `noticeId`；终态事务本身绝不唤醒，并将
    `notifiedAt` 留为 `null`。迟到或重复结算不能覆盖终态行或追加第二条通知；通知存储失败时终态行仍
    保留且 `noticeId:null`。通知是持久信号，在 `tower_inbox` 中可见，沿用既有未读计数与确认规则，
    未读通知仍阻止 `tower_complete`。**崩溃、DSH 退出或 reload 后没有任何工作会继续执行。** 只有
    `host.pid` 仍存活且 `host.boot` 等于当前插件实例 boot id 时，`running` 行才被信任。新进程或进程内
    HMR reload 的首次已授权且未被取消的变更类工具调用，会在 state 锁下把不可信的 `running` 行一次性
    改写为 `unknown`，每行写一个 `job.settled` 自动事件与一条持久 `tower-jobs` 通知；终态写入把
    `notifiedAt` 留为 `null`。锁释放后，运行中的实例向仍在注册表中存活的捕获属主做标准的一次
    至多一次尽力唤醒尝试（ADR 0025）。纯读取（包括
    `tower_inspect`；只有完整的 `preflight` 仍追加其既有 `gate.aggregate` 活动行）、被拒绝的调用与
    已取消的调用绝不对账。`tower_recover` 的锁记录修复动作（`clear-stale-lock`、`clear-workspace-lock`）
    跳过这项前置对账，让工具本身能够观察并移走它正在恢复的锁。在授权变更发生前，读取会如实显示持久化的
    原始 `running` 行。失败的对账会在后续授权变更时重试。崩溃对账只是记录型的持久性：重新运行工作需要
    新调用并生成新任务。
  - **结算唤醒是尽力而为；属主对回合中断的决定（#262，经 ADR 0025 #357 更新）。** 只有在终态行、
    其 `job.settled` 自动事件及持久通知提交**并且** Tower state 锁已释放之后，运行中的实例才做至多
    一次尽力而为的唤醒尝试，适用于每种真实终态：`completed`、`failed`、`cancelled` 与对账得到的
    `unknown`。重复或迟到结算不产生新尝试；teardown、已释放的运行器、缺席/冷属主或 agents 服务不可用
    不进行尝试，持久通知仍是可靠信号。结算通过已安装 Host 的可选注册表
    `ctx.get('agents')?.get(ownerId)` 重新解析捕获的 `agentId`；Tower 不新增注入依赖，也不使用
    `subagents.sendMessage`、广播、冷会话恢复，或在子代理缺失时代理到根会话。仍存活的 `idle` 属主
    收到 `followup`，启动一个新回合；其他任何仍存活状态都是忙碌，收到 `steer`，通知进入当前回合且
    不开启第二个并发回合。不存在 `inject` 路径。`user/message` 携带
    `source:{kind:"tower-jobs", form:"notice", summary}`，正文只点名任务 id、类型、状态、mission id 与
    通知 id。`notifiedAt` 只是实际调用 `followup`/`steer`（`attempted:true`，包括被隔离记录为 skipped
    的抛出）后，由一次短暂的尽力而为第二事务写入的尝试时间戳；它不证明回合已开始、消息被接纳或模型
    已回复。跳过查找、teardown 或已释放的运行器会将其留为 `null`；通知不可用时不唤醒；标记写入失败
    时持久事件/通知仍然权威。读取状态或调用 `followup`/`steer` 抛出会被隔离并记录一次
    （`wake-threw`）。没有重试、重试队列或新配置键。
    按属主决定，`merge` 任务**不**绑定提交回合的信号，会越过回合中断继续运行；`verify`、`test` 与
    `complete` 任务链接到提交回合的信号，随该回合一起取消。取消只在显式边界发生：观察到中止后不再
    启动新命令、测试回执或红证明；已经提交的回执/红证明仍是真实证据且绝不回滚；`cancelled` 任务的
    `result:null` 且绝不声称通过；完成写入已持久落地的 `complete` 任务仍结算为 `completed` 并照常
    唤醒。完整契约见[工具参考](../reference/tools.md#durable-jobs-259-adr-0013)与
    [运维手册](../../operations/runbook.md#a-wake-that-does-not-answer)。
  - **实机验证范围：已安装宿主探测证明了什么、没有证明什么。** 发布负责人在真实已安装的 Desktop Host
    `0.3.0-rc.3` 上对候选 `e2f6824` 记录的 go/no-go 为 **GO，仅限所观测的空闲根会话、合并完成路径**：
    根会话提交 `tower_merge({missionId:"M299", async:true})` 并收到受理的 `job-1` 句柄（`running`，
    无 `ok`）；根回合 376 于 `2026-12-18T02:51:32.964Z` 正常结束；任务于 `02:52:13.485Z` 结算
    `completed` 并将 M299 合并为 `62cb05c15c9d1b40fd570baaf3fa0cae5ba6cf6b`，留下持久
    `tower-jobs` 通知 `msg-206`；尽力而为的唤醒记录了 `notifiedAt`；根会话在无人工输入的情况下于
    `02:52:13.591Z` 自动启动回合 377，`02:52:13.727Z` 的 `user/message` 来源为
    `{kind:"tower-jobs", form:"notice", summary:"job job-1 completed (merge) for mission M299;
    notice msg-206"}`。该实机探测**没有**覆盖繁忙属主的 `inject` 路径、失败任务的唤醒、实机的
    `cancelled`/`unknown` 或对账路径、实机 HMR/disposal，以及仅通知的冷路径/重启路径；这些只依赖
    fake-Host 单元测试、真实异步工具集成测试或原因核对的静态覆盖，并非实机观测。DSH 退出、HMR
    reload、会话关闭或子代理自然释放后，只剩持久 inbox 通知等待下一次回合：绝不恢复冷会话。
- **2.11.5 → 2.12.0 —— 次版本，无需迁移**：状态 schema 仍为 v5，既有状态字段没有变化，因此不需要任何状态迁移
  或手工编辑。配置面从 63 个键 / 18 个 section 增至 **67 个键 / 19 个 section**：新增可选的 `perf` 调优段
  （`syncP99TargetMs` 默认 `1000`、`asyncAcceptanceP99TargetMs` 默认 `200`、`ciCoarseCeilingMs` 默认 `30000`、
  `baselineRegressionTolerancePct` 默认 `200`，适用处为自然数边界 `1..600000` 与 `0..1000`）；既有键与默认值
  不变。注册工具数仍为 23，可见组件面仍为 13，blocker 与错误码注册表仍为 40 与 46。支持的宿主 pin 仍是
  DSH `0.3.0-rc.2`（Node.js `>=24.9`）。重启 DSH 或重装插件以加载重新生成的描述与文档；使用 UI 时请刷新页面。
  需要注意的行为：
  - **基准框架与双重性能闸门（#347、#348）。** `npm run bench:tools` 是仅开发者使用的测量框架：在六个夹具
    （`small`、`medium`、`large`、`many-worktree`、`large-diff`、`injected-slow-disk`）上通过
    `diagnostics.timing` 信封驱动真实注册的 handler，并输出报告与稳定的基线投影；它不进入发布的 npm 包，
    也不在 `npm test` 或 `npm run check` 中运行。独立的 `perf` CI 作业按提交基线所用配置运行该框架，然后执行
    `node scripts/perf-gate.mjs --report <report> --record-latest`。
  - **闸门阈值与豁免（#348）。** 闸门同时执行粗粒度绝对 p99 上限（`perf.ciCoarseCeilingMs`，默认 `30000 ms`）与
    相对已提交基线的回归（`perf.baselineRegressionTolerancePct`，默认 `200`）。正容差下，只有**持续性**变慢才失败：
    实测 p99 **与**中位数 p50 都必须超过按对应基线统计量算出的 `allowed = baseline + max(baseline × pct / 100, 50 ms)`，
    因此固定 **50 ms 绝对噪声底** 让单毫秒基线上的共享 runner 调度抖动不再误报——单个 p99 打嗝会通过并记一条被忽略的
    `[tail-spike]` 提示——而真正的跳变仍会失败。容差 `0` 保持严格（p99 任何增长都失败，无噪声底、不应用中位数约束），
    零基线出现任何正测量值都是回归。违规默认失败，除非调用显式引用 `scripts/perf-waivers.json`
    （当前为空）、`--waivers <path>` 或 CI 的 `PERF_WAIVER_IDS` 变量中的具名、带日期、精确范围豁免；已过期、
    格式错误、整批或未被引用的记录不抑制任何违规。该闸门不是 #349 的 300 ms 优化目标，也不在共享 runner 上
    断言墙钟 p99。
  - **doctor 延迟行与报告来源（#348）。** `tower_inspect` 的 doctor 新增仅提示的 `perf-latency` 行，最多读取
    512 KiB 的已记录最新报告（`<git-common-dir>/dsh-tower/perf-latest.json`），只报告 `pass` 或 `warn`，绝不改变
    doctor 的 `ok`。缺少、空、超大、格式错误或缺少可用来源信息的报告都如实给出 `warn`，绝不伪造通过。
    `--record-latest` 在报告 schema 与版本可解析后原样复制，即使违规或行格式错误、来源不可用，也仅供诊断；
    闸门会明确拒绝缺少可用完整 `meta.source.commit` 或 ISO-8601 `meta.generatedAt` 的报告。
  - **同步快路径与有界视图（#349）。** 仓库、worktree、引用、范围与 state 快照按受校验的文件系统/revision
    指纹缓存，指纹变化即失效；活动日志尾部从最新处开始按有界窗口跨轮转段读取，不再解析整份日志；
    `tower_inspect` 的 `diff` 与 `doctor` 共用 10,000 ms 读预算，只在降级时给出 `truncated`、`degraded` 或
    `budgetExceeded`，正常结果形状不变。读路径仍不写 state、看板或锁（preflight 保留其既有的一条
    `gate.aggregate` 活动行）；本次发布没有任何工具改为异步。测量前后数字、剩余目标与 90 行提交基线见
    `docs/operations/perf-349.md` 与 ADR 0017。
- **2.11.4 → 2.11.5 —— 补丁版，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个 section），
  注册工具数仍为 23，组件面未变，blocker 注册表仍为 40 个 code，因此不需要任何配置或状态迁移，2.11.4 之前写下的
  状态可直接加载。支持的宿主 pin 仍是 DSH `0.3.0-rc.2`（Node.js `>=24.9`）；`0.2.2-rc.5` 只是更早的
  COMPATIBILITY 已验证行，不再是 pin。重启 DSH（或重载/重装插件）让宿主加载新的工具描述与 schema；使用 UI 时
  请刷新页面。所有新增状态字段都是可选增量。需要注意的行为变化：
  - **待处理的 widen 请求与单次调用 `resolveWiden`（#251）。** worker 可用
    `tower_mission({ id, request: { scope, reason, allowMissingScope? } })` 为自己的 build 或 artifact mission
    申请更宽范围；已指派的 reviewer 可在 `tower_review` 裁决中附带同一 `request`，请求与裁决落在同一 revision。
    请求写入前校验范围形状、非空 `reason`、目录展开与已跟踪文件存在性（`allowMissingScope:true` 时跳过后者），
    以 `pending` 状态存入有界的 `mission.widenRequests` 台账：每 mission 最多 50 条，已裁决记录按最旧优先裁剪，
    待处理记录绝不丢弃，全部待处理时拒绝新请求；请求 id 为 `wreq-<mission>-<n>`，永不复用。请求不改变 `scope`、
    `scopeGeneration`、状态、`deferred` 或 owner，只写一个 revision、追加一条 `mission` 活动行并向 `tower` 收件箱
    投递点名请求 id 的消息。请求待处理期间，worker 再尝试 `scope`、`widen`、`deferred` 或 `resolveWiden` 会被拒绝，
    并点名该请求 id。tower 用 `tower_mission({ id, resolveWiden: { requestId, approve, mode?, status?, dryRun? } })`
    原子裁决（仅 tower、仅单 mission，不能与其它更新合并）。`approve:false` 记录 `declined`、`resolvedAt`、
    `resolvedBy` 与 `outcome:{decision:"declined", scopeChanged:false}`，不改范围、代次、状态或任何邻居。
    `approve:true` 应用请求的路径（完整数组按新增处理并保留现有范围，`{add, remove}` 显式增删），`scopeGeneration`
    加一且保持原状态：planned 仍为 planned、active 仍为 active、completed 仍为 completed（`status:"keepStatus"`
    为默认且唯一取值）。默认 `mode:"defer-conflicts"` 在同一 revision 内临时让出所有冲突的 planned/active/blocked
    路径所有者并当场恢复，不留下 `deferred` 标志、`deferralsCreated` 或第二次恢复调用；`mode:"refuse"` 在任一冲突时
    点名全部冲突邻居并拒绝。未带 `allowMissingScope:true` 的审批会重新校验已跟踪文件存在性；依赖该标志的审批只为
    实际新增的路径追加一条 `scope.unverified` 活动行。`dryRun:true` 执行相同校验并返回计算出的 `outcome` 与顶层字段，
    不写状态、不升 revision、不投递消息也不写活动。未知请求 id 被拒绝并点名；对已裁决请求重复同一决定幂等返回
    （不写状态、不升 revision、不投消息也不写活动），相反的后续决定被拒绝并点名请求 id 与当前状态。批准或拒绝均在
    同一事务内向请求者投递一条来自 `tower` 的结果消息，使有界收件箱等待随裁决结果醒来。
  - **加法式 `scope`、待处理队列摘要与有界收件箱等待（#251）。** tower 直接编辑 `scope` 时除历史完整数组外还接受
    `{ add?: string[], remove?: string[] }`。加法形式以当前存储范围为基础，只删除 `remove` 点名的现有条目并追加
    `add` 中尚未存在的新条目；未知键、空对象、`{add:[],remove:[]}`、同一路径同时出现在两个列表、删除不存在的条目
    或删除后范围为空均以 `invalid-argument` 拒绝且不写入。`add` 适用相同的目录展开与已跟踪文件校验
    （`allowMissingScope:true` 可接受未验证路径）；planned mission 保持 `planned`，active 或 completed 则扩展范围。
    对 widen 请求，完整数组表示批准时要新增的路径（保留当前范围），`{add, remove}` 显式给出增删。
    `tower_inspect({view:"status"})` 在仪表盘与单 mission 回复顶层新增 `pendingWidenRequests:{count, oldestAgeMs}`
    （无待处理时均为 0），带 `missionId` 的状态详情还返回该 mission 有界的请求历史 `detail.mission.widenRequests`。
    `tower_inbox` 新增可选整数 `minWaitMs`（0–60000，默认 0）：大于 0 且调用者没有未读邮件时，在不持有状态锁的
    情况下只读轮询（约每 25 ms）直到新邮件到达或超时；每次收件箱回复现在都另外携带 `waitedMs` 与 `timedOut`
    （收到邮件或未请求等待时 `timedOut` 为 `false`）。超时不写任何内容，只有实际返回的消息照旧被确认。
    没有新增工具、配置键、错误码或 blocker code；`widenRequests` 与 `widenRequestSeq` 是 build 与 artifact mission
    上可选的 state v5 增量字段（survey 不携带）。
  - **记录过的 worktree 依赖链接按实际目标校验（#345）。** 使用 `spawn.nodeModules:"link"` 时，doctor 的
    `worktree-links` 检查现在比较链接解析后的规范目标与记录的 `target`（Windows 上大小写折叠）。不一致报告为
    `retargeted` 警告，点名 mission、记录路径、记录目标与实际目标；规范路径解析器不可用或解析失败则为 `unverifiable`
    警告（失败关闭）。既有的 `dangling`、`missing`、`replaced` 与 `unrecorded` 读取不变；doctor 从不创建或删除链接。
    teardown、残留清理与 provision 回滚只有在规范目标仍与记录的 `target` 匹配时才解除记录链接；被改指向其它目标的
    retargeted 记录链接或无法验证身份的记录链接一律保留原处并按未记录链接处理，因此持有它们的 checkout 也会连同原因
    一起保留。顶层目录枚举或 `lstat` 不可用、失败（`ENOENT`/`ENOTDIR` 之外）时 teardown 同样失败关闭：保留 checkout
    并点名无法检查的条目或路径，不再假定其中没有链接；残留清理保留未知或不可检查的条目。默认仍是 `"none"`。

- **2.11.3 → 2.11.4 —— 补丁版，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个
  section），注册工具数仍为 23，blocker 注册表仍为 40 个 code，因此不需要任何配置或状态迁移，2.11.4 之前写下的
  状态可直接加载。支持的宿主 pin 仍是 DSH `0.3.0-rc.2`（Node.js `>=24.9`）；`0.2.2-rc.5` 只是更早的
  COMPATIBILITY 已验证行，不再是 pin。重启 DSH（或重载/重装插件）让宿主加载新的工具描述与 schema；使用 UI 时
  请刷新页面。所有新增状态字段都是可选增量。需要注意的行为变化：
  - **被取消的 Tower 调用留下一条活动记录，并按 mission 给出有界计数（#285）。** 每次被取消的调用恰好追加一条
    活动行 `{at, type:"cancelled", tool, phase, elapsedMs, missionId?}`；它只写活动日志（不持状态锁，不写
    mission、收据、roster 或 blocker），也不属于注册的进程内事件。`missionId` 来自显式的
    `missionId`/`mission_id`，通用 `id` 只对 `id` 本身是 mission id 的工具读取——`tower_finding.id` 是
    finding id，绝不会被当作 mission。`tower_inspect({view:"status"})` 给每个 mission 行和 `detail.mission`
    增加 `cancellationsLastHour`：该 mission 最近一小时内 `cancelled` 行的数量。该计数是**有界**的而非穷尽：
    非零路径只读最新的 500 条活动行，窗口内更早的取消可能未计入。被取消的 `tower_send` 仍保留原有的
    `{type:"send", outcome:"cancelled"}` 行；它的类型是 `send`，不参与计数。
  - **回归测试的红转绿证明收据（#342）。** `tower_verify` 接受 `kind:"red"` 的检查，只允许恰好一个
    `tests/*.test.mjs` 文件。它先在 mission tip 上运行该测试，再在 mission base 提交的干净临时分离 worktree
    中（用 tip 的那份测试文件覆盖）运行同一测试，两次运行共用该检查的 `timeoutMs` 截止时间与取消信号。只有
    base 运行点名失败的测试点且 tip 运行通过时才记录收据：它作为 `red-N` 存在 `mission.redProofs`（最多
    50 条，失败名最多 20 个且有界，摘要为单行），同时该次运行照常写入 `testRuns` 并标 `kind:"red"`。在 base
    也通过的测试是 `not-red`；加载/导入崩溃、零测试运行或超时是 `inconclusive`，二者都不记录收据。
    `tower_verify` 返回 `redProofId` 与 `redProof`；`tower_complete` 的检查项接受可选的 `redProofId`。
    未知、属于其他 mission 或不可采纳的 `redProofId` 在任何状态写入之前被拒绝，而 tip 已过期的收据仍可引用，
    只在报告中视为不可采纳。`tower_complete` 现在也返回与 preflight 一致的提示性 `warnings`
    （`checks-unverified`、`red-proof-unverified`、`red-proof-inadmissible`）；它们只是建议，绝不是 blocker
    code。
  - **finding 记录来源，并可由修复它的 mission 在合并时关闭（#343）。** `tower_finding report` 记录 `by` 与
    `reportedByRole`，并在调用归属于某 mission 时让 `missionId` 默认取该 mission（`reportedBy` 为旧读者保留）。
    `tower_finding list` 的每条 finding 行经投影新增 `by`、`reportedByRole`、`fixedAt`、`fixCommit` 与
    `resolvedBy`（未修复时为 `null`；旧记录缺 `by` 时回退到 `reportedBy`）；`tower_finding read` 返回存储记录本身，未修复的 finding 没有
    `fixedAt`/`fixCommit`/`resolvedBy` 键，旧记录保留原字段。`tower_finding list` 新增 `resolvedBy` 过滤。
    `tower_finding update` 接受可选的
    `fixCommit`（7–40 位十六进制，存为小写）与 `resolvedBy`（已知 mission id，活动或已归档），可随
    `status:"fixed"` 给出，也可为已 fixed 的 finding 补录；重开时清空。`tower_complete` 接受可选的
    `resolves:["F…"]`（最多 100 个 id）：未知 id 以 `finding-not-found` 拒绝，已关闭的 id 被报告并跳过，
    声明的 id 存入 `completionReport.resolves`。完成阶段不关闭任何 finding。只有 `tower_merge` 记录该
    mission 已合并时——包括对已落地合并的核对记录与 `record:{reason, commits}` 路径——同一份带令牌校验的状态
    写入才把每个仍开放的声明 finding 标为 `fixed`，盖章 `fixCommit`（合并提交）、`resolvedBy` 与
    `fixedAt`/`closedAt`，在 mission 上持久化 `resolvedFindings` 收据，在合并回复中返回
    `resolvedFindings`，并为每个新关闭的 finding 追加一条 `finding` 活动行。被拒绝或失败的合并不关闭任何
    finding。doctor 新增仅提示的 `findings` 行，列出仍为 open/triaged 且超过 14 天未更新、或被已合并 mission
    声称已修复的 high/critical finding；它绝不阻塞合并。finding 账本由 `tower_finding` 的 list/read 与
    `tower_inspect({view:"status"})` 展示；`tower_inspect({view:"findings"})` 仍是评审 finding 投影，不读
    该账本。
  - **状态锁持有记录点名持锁的 operation（#303）。** `lock-holds.jsonl` 的新采样在原有 `at`/`ms`/`pid`
    之外新增 `op` 与 `phase`；git 互斥锁持有也带 `op`，但仍被排除在状态锁分位数之外。doctor 的
    `lock-holds` 行现在能在归因成立时点名 p95 持有者——恰好位于 p95 的每条采样必须同一 operation，且它至少
    拥有 p95 尾部的一半，例如 `p95 22463ms held by tower_teardown (mutate) across 12 samples`；否则行文为
    `no single operation dominates`，旧版或无标签采样绝不被猜测。没有配置键或状态字段变化。
  - **记录过的 worktree 依赖链接得到端到端校验（#284）。** 选择加入的 `spawn.nodeModules:"link"` 不变，
    默认仍是 `"none"`。重试的 spawn 只在记录的路径仍是链接且解析到记录的基线目标时才沿用该 junction；消失的
    链接会重建，而外部、被替换或悬空的手工链接按占用拒绝，绝不认领。doctor 的 `worktree-links` 警告点名
    mission id 与陈旧路径；teardown 解除记录路径上的 junction（目标内容保留），未记录路径上的手工链接保留；
    记录路径上被换成另一个现存目标的 junction 目前不会因目标不符而被识别，仍会被当作记录过的链接解除（#345）。
    没有新的配置或状态字段。
  - **UI 的 dock、模式 chip 与状态条采用原生交互形态（#256）。** 升级后请刷新页面。dock 提示与最新摘要使用
    原生 `Tooltip` 行为；摘要打开原生模态详情对话框，带 Copy summary，成功/失败反馈显示在对话框内部（关闭/
    重开时重置，焦点回到触发按钮）。模式 chip 与未知状态是 `PlanChip` 形按钮，带悬停着色与仅
    `:focus-visible` 的焦点环：on 状态芯片提供复制 `/tower off` 的 `×` 动作（未知状态复制 `/tower`）；
    它不伪造 Host 模式切换，因为 Web bundle 仍没有为此提供 Client RPC。overlay toast 获得 Copy 与 Dismiss
    动作。交互态位于注入的 `dsh-tower-ui/dock-pill.css` 样式表；九个 UI chunk、工具面与配置都未变。ADR 0011
    的客户端逻辑预算上限现为 2,600 行（实测 2,578 行），只是维护者预算。
  - **卸载指南现在写明已实测的路径（#304）。** 先退出 DSH，再运行
    `dsh plugin --profile <profile> remove dsh-tower`：在一次性 profile 上用 `dsh-tower` 2.11.3 与已发布的
    DSH 0.3.0-rc.2 CLI 实测，该命令删除依赖与 `dsh.profile.bundles` 条目、已安装包以及其 lockfile 条目。
    手工删除依赖再运行 `pnpm install` 会留下过期的 `dsh.profile.bundles`（DSH 警告
    `dsh: skipping profile bundle "dsh-tower"`）；见[卸载](#卸载)。Host 插件加载期间 `remove_bundle` 的拒绝
    只经源码确认。这是文档变更，不是运行时变更。
  - **记录了面向 agent 的调用形状与 Windows shell 陷阱（#313）。** `docs/agents/workflow.md` 现在列出可用的
    `tower_spawn`、`tower_mission`、`tower_wait`、`tower_finding`、`tower_teardown`、`tower_review`
    调用形状及每条陷阱背后的原因，并逐行记录 PowerShell/`gh` 陷阱。没有工具输入或输出变化。

- **2.11.2 → 2.11.3 —— 补丁版，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个
  section），注册工具数仍为 23，因此不需要任何配置或状态迁移，2.11.3 之前写下的状态可直接加载。支持的
  宿主仍是 DSH `0.3.0-rc.2`。重启 DSH（或重载/重装插件）让宿主加载新 schema 与 worker preset 新增的
  工具；使用 UI 时请刷新页面。需要注意的行为变化：
  - **任务所有者 worker 也能记录验证收据（#252）。** `tower_verify` 的授权角色从仅 `reviewer` 扩为
    `worker` + `reviewer`，并由 worker preset 挂载（该 preset 因而多暴露一个工具；实测表面数字见
    `docs/reference/surface-budget.md`），因此 mission 的所有者 worker 可以运行与 reviewer 相同的固定只读白名单（`tests`、`tsc`、一批 `shards`），并在
    `tower_complete.checks` 中引用返回的 `runId`。仍只有该 mission 的所有者 worker 或被指派的
    reviewer 能通过 mission-participation 守卫；工具仍不在 tower profile 与 survey preset 上暴露，
    `tower_test` 发现不变。收据现在记录来源（`by`、`role`、`agentId`，以及同时写入 `commit` 与
    `tip` 的完整 worktree HEAD sha）；结果行回显 `by`/`role`/`tip`，顶层带 `by`/`role`。门禁与
    preflight 的检查裁决会点名来源——`passed at <sha> (worker receipt by <name>)` 或 `(reviewer receipt
    by <name>)`、`failed at <sha> …`——并新增 `inadmissible` 状态：属于其他 mission、来自非所有者
    worker、来自其他角色、或 `by`/`role` 只有其一的被引用收据不可采纳并给出原因与补救命令。旧版
    无来源收据与 `tower_test` 发现收据（本来就不带来源）保持可采纳，外部 `record_check` 运行不变。
    `checks-unverified` 警告仍只是建议，绝不阻塞合并。
  - **`tower_wait({until:"verdict"})` 等待被观察评审者自己的裁决轮次（#300）。** 新模式仅限 mission：
    传 `missionId`；`agent` 目标以 `invalid-argument` 拒绝。只有归属于该 mission 最新 reviewer 激活的
    轮次才返回 `reached`——同一 roster 行自己的 reviewer 名、记录时间不早于激活起点、不是 `tower`
    break-glass 轮次，且在该行记录了 `reviewCommit` 时 `reviewedCommit` 必须与之相等；没有
    `reviewCommit` 的旧 roster 行退化为评审者身份加激活时间。被观察的评审者结束却没有自己的轮次时返回
    `died`（尝试账本中不早于激活起点的结束，或已终止的 roster 行；单独的 `stale` 不算结束，继续等待）；
    评审者仍存活或尚未 spawn 而预算到期时返回 `timeout`，携带通常的有界 `last` 观察以及
    `last.reviewer`（已知时还有 `last.attempt`）。`reached`/`died` 带 `detail` 而不带 `last`；裁决头是
    有界的（不含 findings、notes、checks、decision 正文）。其他 `until` 模式不变，等待仍不写任何东西。
    限制：只观察最新的 reviewer 激活；其他评审者的轮次、过期 tip 或 tower break-glass 裁决永远不满足
    等待；没有 `reviewCommit` 的旧 roster 行无法拒绝同名评审者在激活之后于另一 tip 记录的轮次。
  - **`tower_inspect` 的 mission status detail 默认返回有界评审（#250）。**
    `tower_inspect({view:"status", missionId})` 现在默认 `reviews:"verdicts"`：每个关联评审行只保留
    一个小头（`id`、`seq`、`round`、`status`、`mergeVerdict`、`reviewer`、`reviewerRole`、
    `reviewedCommit`、`at`），不含 `notes`/`findings`/`decision`/`checks` 正文，并在 `detail` 上带
    `reviewCount`（已加载进 detail 窗口的关联评审行数，最新最多十轮，不一定是历史上全部轮次）。
    `reviews:"none"` 返回 `reviews: []` 与相同的 `reviewCount`。依赖旧回复读取评审正文的调用方必须传
    `reviews:"full"`，它恢复完整的已存储评审行并且不出现 `reviewCount`。新增的 `detailFields` 在评审
    投影以及 turns/attempts 等补全之后只保留 `detail` 中点名的顶层键（未知键省略）；`fields` 仍只裁剪
    `missions` 行。两个选项在所有 view 上都被接受，但只在 `status` + `missionId` 生效。带 `missionId`
    的读取只为该 mission 做补全，不再组装整张索引，但仍从紧凑归档索引返回历史顶层数字
    `archivedMissions` 与 `archive` 视图。`InspectInput` 与 `tower_inspect` 的描述相应扩展以广告新选项（仍在
    300 字符的描述预算内）；实测表面数字记录在 `docs/reference/surface-budget.md`。
  - **活动观察不完整或耗尽预算时 preflight 返回 `partial`，但保留真正的确定性裁决（#339）。** 活动读取只覆盖该
    mission 活着的 roster 行的父目录，没有存活行就不读。当目录读取超时、有父目录未读完，或观察阶段耗尽
    60000 ms 预算时，preflight 仍返回 `status:"partial"`、`partial:true`、`phase:"activity"`，并在
    最多 15000 ms 的有界宽限内（仍落在 `tower_inspect` 声明的 90000 ms 内）给出真正的 `ok`、
    `blockers`、`order`、`cycle`（计划可算时）、`warnings`、`checks`、`branchTip`、`baseTip`、
    `changedFiles`、`review`，以及 `unfinished`、`hint`、`elapsedMs`、`deadlineMs`。只有活动观察不完整（超时或
    父目录未读完）时才设置 `liveness:"unproven"` 并追加 `liveness-unproven` 警告；未观察到的目录按“没有父目录被证明 ok”传入，
    因此父目录未能读取的存活 worker 同时带门禁的 `worker-status-unknown` 阻塞。一次完整但超出预算的观察仍保留可用证据并报告 partial，不会带上 liveness-unproven 标记。限制：部分结果永远不是
    干净裁决，不写 `gate.aggregate` 行，`tower_merge` 会自己重算门禁——不要把 partial 回复上的
    `ok:true` 当成批准；状态快照或计划未完成时，无法计算的检查/order/cycle 保持为空并在 `unfinished`
    中点名。
  - **Electron 宿主上 `tower_verify` 运行真正的 Node 并点名失败的测试（#325）。** 在 Electron 宿主上，
    Node 类检查（`tests`、`shards`、`tsc`）现在从 `PATH`（以及各平台常见的 Node 安装目录）解析独立的
    `node`/`node.exe`，而不是启动 Electron 可执行文件；只有未安装时才回退到
    `process.execPath` + `ELECTRON_RUN_AS_NODE=1`。普通 Node 宿主仍用 `process.execPath`。收据现在携带
    解析出的逐测试点 `tests: [{name, ok, directive?}]` 与 runner 报告的执行计数 `count`；最多存储 100
    个点，截断时标 `testsTotal`/`testsTruncated`（解析出的列表超过存储窗口时失败点排在前面）。失败
    运行的 `summary` 用有界的 `<失败数> failed: <测试名…> (+N more)` 行点名失败的测试，而不是断言末尾
    的标点。若 `PATH` 上有普通 Node，检查会在该解释器上运行，而不是 Electron 自带的 Node。
  - **表面同步与清理重试属于维护者/测试工具（#340、#341）。** `scripts/surface-baseline.json` 是门禁
    约束的表面数字的唯一存储来源；`npm run surface:sync` 重新生成 README 与
    `docs/reference/surface-budget.md` 中八个带标记的说明块，`npm run surface:check` 拒绝任何漂移。
    这不改变运行时行为。`ENOTEMPTY` 与 `EPERM`/`EBUSY`/`EACCES` 一起进入测试清理助手的有界瞬时
    重试集合，并新增确定性测试；它只是内部测试工具。
- **2.11.1 → 2.11.2 —— 补丁版，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个
  section），工具数仍为 23，因此不需要任何配置或状态迁移，2.11.2 之前写下的状态可直接加载。支持宿主
  的下限移到 DSH `0.3.0-rc.2`（ADR 0016 Q5 承诺的后续：0.3.x 完成活体验证之后才移动）；`0.2.2-rc.5`
  仍作为更旧的已验证行保留。用升级脚本更新插件后重启 DSH（或重载插件），并刷新页面以加载新的评审卡片。
  需要注意的行为变化：
  - **普通结束不再被记成死亡（#333）。** 结束在健康终态（`inactive`）行上的普通 `report` 不再写
    `agent-died` 收件箱消息、不计 pending。抵达 `reserved`/`active` 行的 report 会先把该行结清为 `inactive`，同样是普通结束。只有让行仍
    不处于 `inactive` 的 report（failed/missing/stale/interrupted/retired）或没有对应行，以及任何非 report 的终止
    原因，仍恰好写一条并保持 pending 直到目标确认。只有旧式纯文本报告通知才按 roster 判定；普通
    邮件里只是提到 `ended: report` 的内容保持 pending。旧版本写下的 agent-died/report 消息现在会保持
    pending 直到读取。
  - **评审卡片逐条渲染结构化 findings（#326）。** `tower_review` 结果的 `findings` 是结构化数组时，
    每条 finding 显示一行：id、严重度、状态、位置与要求；旧式字符串裁决的显示不变。刷新页面加载新 bundle。
  - **`upgrade-profile` 可以自愈（#328、#335）。** 它会短暂等待安装结果可见，向折行写的
    `minimumReleaseAgeExclude` 条目追加而不是写坏它，并在 pnpm 安装失败或安装验证失败（含版本龄期策略拒绝）时回滚 profile。
- **2.11.0 → 2.11.1 —— 补丁版，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个
  section），工具数仍为 23，因此不需要任何配置或状态迁移，2.11.1 之前写下的状态可直接加载。需要重启
  （或重装插件）才能加载新 bundle。在 DSH 0.3.x 上有一处行为变化与一行新的 doctor 行：
  - **角色子 agent 真正只拿到自己的 allow-list（#F188）。** 在 0.3.0 上，每个 preset 的
    `tools.restrict({ allow })` 都会抛错，因为列表里写着 0.3.0 已不再注册的 `skill`；preset 策略吞掉
    了这个异常，而 #164 阶梯对 preset agent 弃权，于是角色子 agent 收到整套已注册的工具表面。现在 preset
    allow-list 先按 host 可限制的名字裁剪再安装（被裁掉的名字会记录），agent 自身 scope 的 deny 掩码
    再减去该 preset 自己的 allow-list，因此随附的四个 preset 终于按它们声明的
    `tower-worker` / `tower-reviewer` / `tower-survey` / `tower-survey-sandbox` 列表生效。在
    `0.2.2-rc.5` 上没有任何变化：host 无法枚举名字，列表原样传入，暴露仍由 `{ when }` 条件逐步决定。
  - **doctor 新增 `tool-masks` 行。** 它报告最近一次掩码推导：为哪个 preset 减掉了几个名字、哪些
    allow-list 名字不得不被裁掉、以及是否有 preset 的 `restrict()` 安装失败。该行只读、只告警；一个
    没有注册任何 Tower 工具的 composition 会通过，除非有 preset 的 `restrict()` 安装失败。
  - **0.3.0-rc.1 的支持已修复，但尚未活体验证。** 生产验证仍是 `0.2.2-rc.5`：这就是已验证的下限，
    也是 `scripts/mount-smoke/host.json`、`scripts/support.json` 与 CI matrix 里的 pin。0.3.x 的修复
    追踪于 #329，只有活体 mission 与 UI 卡片检查在该版本上通过后才会移动 pin。
- **2.10.0 → 2.11.0 —— 补丁版，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个
  section），工具数仍为 23，Host 下限仍是 `0.2.2-rc.5`，因此不需要任何配置或状态迁移，2.11.0 之前
  写下的状态可直接加载。需要重启（或重装插件）才能加载新 bundle。在 registry host（DSH 0.3.x）上
  有两处变化值得注意：
  - **工具暴露改为每个 agent 一个掩码（#329、ADR 0016）。** 0.3.x 用单个参数注册工具，并静默丢弃
    Tower 传入的第二个 `{ when }`，于是 ADR 0009 的步时阶梯在那里不再隐藏任何东西，而注册与拒绝仍
    照常工作。Tower 现在保留原注册，把同一个决定改为每个存活 agent 一个
    `agent.ctx.tools.restrict({ deny })` 掩码——插件装载时对既有 agent 安装、`agent/created` 时安装、
    `agent/disposed` 时解除——因此一个角色不得使用的工具重新从其工具列表与 prompt 中消失。掩码在每次
    Tower 工具调用之后、以及模式切换后的下一个 `agent/pre-step` 重新推导；一次步内的变更可能让该步
    沿用上一版掩码。空掩码不安装，能力按检测而非版本判断，任何失败都保持表面开放而不是隐藏它。在
    `0.2.2-rc.5` 上仍由 `{ when }` 条件逐步决定暴露，与 2.10.0 完全一致，因此支持的 pin 不变。
  - **mount 探针读取注册表面。** host 没有根 `schemas()` 时，`npm run smoke:mount` 改读
    `tools.getAll()`（PR #330），因此在 0.3.0-rc.1 上报告真实表面而不是假失败。
    `scripts/mount-smoke/host.json` 的 pin 仍是 `0.2.2-rc.5`，等活体 mission 与 UI 卡片在 0.3.x 上
    通过后再提。
- **2.9.15 → 2.10.0 —— 小版本，评审结论改变形状**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个
  section），工具数仍为 23，Host 下限仍是 `0.2.2-rc.5`，因此不需要任何配置迁移，2.10.0 之前写下的状态
  可直接加载、无需迁移。阻塞项注册表新增下面的合并阻塞项，需要重启（或重装插件）才能加载新 bundle。
  两处调用方可见的契约变化与一处信息性变化：
  - **评审结论是结构化的（#282、ADR 0014）。** `tower_review.findings` 从一段散文变为 finding 对象
    数组。新 finding 为 `{ severity: "p1"|"p2"|"p3", requirement: "...", file?, line?, status?: "open" }`；
    Tower 受理时分配 `id`（`F<mission>-<n>`）。关闭 finding 意味着在后续轮次以同一 `id` 交回
    `status: "fixed"`，或 `"wontfix"` 加 `note`；重审必须提到该 mission 每一个仍开启的 id，漏掉会以
    id 点名拒绝且不写评审。`clean` 现在等价于“所有 finding 都是 `fixed` 或 `wontfix`”；`findings: []`
    的 clean 评审取代旧的 `"none"` 字符串，散文会以 `invalid-argument` 拒绝。本版之前记录的散文轮次
    （ADR 0014 定稿时实测 134 轮，其中 56 轮的散文不是 `none`）保留散文并按 legacy 展示：它们不关闭任何
    finding id、也不点名任何 finding，后续结构化轮次取代它们；若某条 legacy 轮次仍是该 mission 最新的
    非 clean 评审，旧的通用 `not-clean` 阻塞会一直生效，直到结构化 clean 结论取代它。被评审的 tip 上仍有 `p1` finding 开启时
    `tower_merge` 拒绝并点名这些 id。`tower_inspect({ view: "findings", missionId })` 按 id 显示每个
    finding 开启与关闭的轮次。
  - **子会话的收件箱提示（#280、ADR 0015）。** 返回给子会话（worker、reviewer、survey）的每个 Tower
    工具结果，在该子会话有未读消息时附带一个可选的 `inbox` 字段：

    ```json
    "inbox": { "unread": 2, "latest": [
      { "from": "worker-m12", "subject": "handoff: the diff is on the branch", "at": 1797120030000,
        "broadcast": false },
      { "from": "tower", "subject": "steer: stop after the current file", "at": 1797120000000,
        "broadcast": false }
    ] }
    ```

    最多三条、主题截断到 60 字符、绝不含正文。只读：只有 `tower_inbox` 会消费消息，因此该提示绝不
    替子会话确认已读。发给 `all` 的消息计入并标记 `broadcast: true`。tower 自身的调用不携带它，被拒绝
    的调用也不携带。
  - **`tower_inspect` 广告六个只读视图。** 第六个是 `findings`；描述仍在 300 字符预算内，没有新增输入
    字段，因此调用方不需要任何改动。
- **2.9.15 → 2.9.16 —— 补丁版本，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个 section），
  工具数仍为 23，阻塞项注册表仍为 39 条，因此不需要任何配置或状态迁移。state 形状没有变化，2.9.16 之前
  写下的状态可直接加载，无需迁移。Host 下限仍是 `0.2.2-rc.5`，需要重启（或重装插件）才能加载新 bundle。
  脚本可能观察到的行为变化：`tower_interrupt` 以声明的预算减去锁余量为界，截止时返回带回执的
  `pending:true` 而不是被杀掉，目录里已经不存在的行退休为 `retired:true` 而不是留着 `active`（#319）；
  `tower_wait` 在预算内重试失败的 `state.json` 读取，预算耗尽才回答 `unknown`，且该回答带
  `attempts` 与 `lastReason`；第一轮就读到 `not-initialized` 或 `ENOENT` 时立即终态（`attempts:1`）（#315）；在队列等待中被取消的 spawn 会在下一个存活检查处停下、不写状态，
  取锁之后才落下的取消会释放锁且不运行临界区（#305）；`upgrade:profile` 对外部依赖漂移用
  `--fix-lockfile` 只恢复一次，pnpm 拒绝某个版本时打印确切的 `minimumReleaseAgeExclude` 行（#308）。
- **2.9.14 → 2.9.15 —— 补丁版本，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个 section），
  工具数仍为 23，不需要任何配置或状态迁移。升级后的 state 可能新增可选的回执字段（`id`、`missionId`、
  `commit`、`recordedAt`）与 `tasks[].status: "in_progress"`；两者都是增量可选，2.9.15 之前写下的状态可直接
  加载，无需迁移。Host 下限仍是 `0.2.2-rc.5`，需要重启（或重装插件）才能加载新 bundle。
  脚本可能观察到的三处行为变化：退出码为 0 但没有打印测试摘要的测试类运行现在是 `inconclusive`
  而不是 `passed`（#320）；有任务处于 `in_progress` 时 `tower_complete` 以新的 `tasks-in-progress`
  门禁阻塞项拒绝（#268）；preflight 把每个已声明的检查解析到 mission 的 tip，旧提交上的回执不再佐证它（#310）。
- **2.9.13 → 2.9.14 —— 补丁版本，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个 section），
  不需要任何配置或状态迁移。升级后的 state 可能新增可选的尝试字段（`at`、`resumable`、`remedy`、
  `partialOutputRef`）与 `mission.rebase.conflict`；它们都是增量可选字段，2.9.14 之前写下的状态可直接
  加载，无需迁移。Host 下限仍是 `0.2.2-rc.5`，需要重启（或重装插件）才能加载新 bundle。
  - **死掉的子代理留下记录（#265）。** 意外结束的尝试带上 `at`（结束时间）、`resumable`、`remedy` 与
    `partialOutputRef`；仍为 `active` 的 mission 的最后一个 worker 死亡时，同一次 state 写入把 mission
    标为 `blocked` 并附 `worker-died`，status、doctor 与 `tower_inspect` 都会投影它。doctor 还新增
    `dead-attempts-recovery` 行。
  - **观测读取有界，并返回已读到的部分（#239）。** 每次活动观测都走同一次有界读取：整轮 30 秒、
    每个父目录 20 秒；目录慢或读不到时，返回已经拿到的结果，并把其余部分记在
    `observation.unfinished`（`{parent,reason,elapsedMs}`），而不是挂死工具。roster watchdog 在一轮
    进行中时跳过下一轮；doctor 新增按仓库统计的 `catalog-observations` 行，其判定取自最近一次完成的
    读取。
  - **活着的子代理没有产出时可见（#309）。** live worker 行带上进度事实（edits、commits、last write、
    last event），20 分钟没有产出时带上 `stalled`/`stalledAt`；读不到 checkout 的行保持
    `progressUnknown`，reviewer 与 survey 行从不采样。唤醒会重置提交计数，行离开 live 集合时判定
    被清除。
  - **`tower_rebase` 按真实 tip 判断，并能完成冲突（#311）。** 在 Tower 之外移动过的 mission 分支
    会得到 `externalTip` 与两个 sha，而不是 `alreadyUpToDate`；`adoptTip:true` 写回真实 tip，
    `externalTip:true` 只读比较。冲突后的重放会记录冲突路径与 base/ours/theirs 的 sha，
    `continue:true` 完成它，`abort:true` 恢复 rebase 前的 tip；`conflictResolved:true` 表示重放由
    手工解决，因此 `reviewWaived` 为 `false`，合并门禁要求新的审查。四个模式互斥。
- **2.9.12 → 2.9.13 —— 补丁版本，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个 section），
  不需要任何配置或状态迁移。升级后的 state 可能新增一个 `turns` 数组（回合账本）；它是增量可选字段，
  2.9.13 之前写下的状态可直接加载，无需迁移。Host 下限仍是 `0.2.2-rc.5`，需要重启（或重装插件）才能
  加载新 bundle。2.9.13 发布时卸载路径尚未验证；#304 已验证的 CLI 路径见[卸载](#卸载)。
  - **preflight 有自己的预算，可能返回 `partial`（#301）。** `tower_inspect` 的 preflight 最多花 60 秒，
    之后返回 `status:"partial"`、`unfinished` 中未完成的检查以及一条 `hint`，而不是在宿主的 120 秒调用
    上限处被杀掉、什么都不返回。传 `plan:false` 可跳过解析计划，或等慢检查结束后重跑；partial 明确不是
    clean 判定。工具声明的超时从 120 秒降到 90 秒，让部分结果先于宿主的强杀返回。
  - **发送有投递上限（#296）。** `tower_send` 最多等 20 秒让接收方的 Host 接收消息，超时返回带
    `timedOut:true` 的诚实回执：消息仍持久化在收件箱，roster 行不被修补，也不声称唤醒成功；本次发送
    照常记入活动日志，消息会在接收方的下一个回合投递。
  - **回合账本成为持久记录（#295）。** `tower_spawn` 开一个回合，每次成功唤醒各开一个；
    `tower_complete` 关闭它完成的回合，`tower_send` 的显式中断关闭它停止的回合；`tower_inspect` 的
    mission 详情显示最近三个。账本有上限，并保留仍打开的回合作为证据，不需要 schema 变更。
  - **零测试运行不再算通过（#279）。** 测试类命令退出码为 0 却没有执行任何测试时，`tower_test` 与
    `tower_verify` 把 test 类检查记为 `ok:false`、`inconclusive:true`，`reason` 以 “no tests ran” 开头；
    保留退出码与输出尾部。TypeScript 与文档类检查不受影响。
  - **收件箱为直接消息持久化确认时间（#253）。** `tower_inbox` 在一次锁写中为整批消息的每个读者持久化
    真正的 `ackAt`；第二次 `include_read` 读到同一时间戳且 `unreadRemaining` 为 0。返回值新增
    `counts:{pending,deadLetter,total}`；目标行已 retired/failed/missing/interrupted 且没有 live 替代者的
    直接消息标记为 `deadLetter`。广播只按读者记入 `readBy`/`readAt`：`tower_inbox` 只确认直接消息，
    广播携带 `ackAt: null`，没有确认时间。
  - **升级 profile 有了命令（#298）。** `node scripts/upgrade-profile.mjs --profile <profile-dir>
    --version 2.9.13` 只打印五个步骤，不写任何字节；加 `--apply` 才会备份两份文件、改写依赖、
    执行 `pnpm install --prefer-offline` 并核对安装版本。脚本随 2.9.13 发布，因此第一次升级可以
    直接运行随包带来的副本：
    `node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir>
    --version 2.9.13 --apply`。
  - **通过 CLI 卸载，不要用 `remove_bundle`（#304）。** 退出 DSH 后运行
    `dsh plugin --profile <profile> remove dsh-tower`，它会移除依赖、`node_modules` 中的目录及
    `dsh.profile.bundles` 中的选择项，无需经过运行中的插件管理器；参见[卸载](#卸载)。
- **2.9.11 → 2.9.12 —— 补丁版本，无需迁移**：状态 schema 仍为 v5，配置面未变（63 个键 / 18 个 section），
  不需要任何配置或状态迁移。升级后的 state 可能新增一个可选的 `attempts` 数组（尝试账本）；它是增量
  可选字段，与本次发布读取的 roster 字段一样。Host 下限仍是 `0.2.2-rc.5`；需要重启（或重装插件）才能
  加载新 bundle。
  - **死亡有死因，也有账本记录（#265）。** 子代理消失时，Tower 对结束分类（`crash`/信号、`timeout`、
    `quota`、`provider`、`cancelled`、`interrupted`、`report`），并在一次 state 锁内只写一次：尝试结束、
    roster 迁移、一条活动行；异常结束还会恰好写入一条发给 `tower` 的 `agent-died` 消息。自 #333 起，
    在健康终态（`inactive`）行上的普通 `report` 结束不发送 `agent-died` 消息（异常的 report 和其他任何
    死因仍会发送）。同一 attempt id 再次上报是 no-op，因此 `tower_inbox` 既是通知也是去重记录。账本最多
    保留 500 条记录，且只裁剪最早的**已结束**
    尝试——`started` 记录是证据，绝不被逐出。目录仍报告该子代理 `running` 时尝试保持打开（#287），
    所以 `failed` 行只是记账，不是死亡证明。
  - **新增 `worker-died` 阻塞码（共 38 个）。** 一次权威目录巡检结束某个仍为 `active` 的 mission 的最后
    一个打开尝试时，同一次 state 写入把它标为 `blocked` 并附 `worker-died`；detail 点名死因、attempt id
    与补救方式。记录替代 worker 会在该次 spawn 的 state 写入中清除该阻塞（手工途径仍是
    `tower_mission({clear_blockers:true})`）；仍有其他 live worker 的 mission 不受影响。
  - **roster 与 status 行现在带 liveness 判定（#287）。** `live`、`quiet`、`gone`、`unknown`，各自携带
    所依据的目录事实。`quiet` 表示“既不能证明已停止，也不能证明仍在运行”——无法观测的工作中子代理是
    quiet，**绝不是**已死。调度规则遵循同一对象：`tower_interrupt` 对 `live` 执行中断；对 `quiet` 会投递
    停止，但只记录 turn 停止，绝不写终态 `interrupted`，也不关闭尝试（回复说明停止无法确认）；`gone`
    是幂等 no-op；`unknown` 拒绝且不写状态。`tower_spawn` 只拒绝 `live`，替换 `quiet` 需
    `op:"takeover"`，对 `gone`/`unknown` 放行并在活动行点名该判定。`tower_teardown` 保留
    `live`/`quiet`/`unknown`，只移除 `gone`。
  - **每次目录读取都有界（#286）。** 单次父目录读取上限 20 秒；adopt 与 spawn 预检共用该读取器，超时的
    父目录记为 `unavailable: observe-timeout`，绝不会被改写成空目录。roster watchdog 为 single-flight，
    读阶段期限 180 秒；doctor 的 `observation` 行把超时的一轮报为 `warn`，而非健康。由于 `tower_init`
    的 adopt 路径按文档化的 live roster 上限（64 个父会话 × 20000 毫秒，串行计入），其声明的
    `timeoutMs` 从 4080000 变为 **5360000**。该声明是 live-roster 上限下的上界：adopt 读取每一行（含已退役行）
    的父目录，因此更宽的 roster 可能超出声明；每次读取仍受 20 秒限制。
  - **变更类回复改为摘要（#290/#292）。** `tower_spawn`、`tower_mission`、`tower_teardown`、
    `tower_merge` 默认只返回变更事实；`full:true` 返回此前的完整对象。`actor` 传裸字符串 `"tower"`
    会被规范化为 `{name:"tower", role:"tower"}`，而不是报一个不说清形状的授权错误；其他字符串会以
    期望形状被拒绝。
  - **stale-base 拒绝现在区分“落后”与“已落地”（#291）。** 基线不包含分支时仍是带 `tower_rebase`
    步骤的 `stale-base` 阻塞；若基线已包含分支 tip，同一 code 带 `details.landed:true`，解析计划要求
    `tower_merge({missionId, record:{reason, commits}})`，因为 rebase 只会回答 `alreadyMerged`。
  - **修正中文 2.9.10 说明（#288）。** 现在写明配置面由 60 个键 / 16 个 section 变为 62 个键 /
    17 个 section，与英文页一致。
- **2.9.10 → 2.9.11 — 补丁版本，无需迁移**：状态 schema 仍为 v5，配置面新增一个 section：diagnostics.timing（62 → 63 个键 / 17 → 18 个 section；默认关闭），
  Host 下限仍为 `0.2.2-rc.5`，没有迁移步骤。
  - **Tower Codex 导入格式已移除。** `tower_import` 只接受 dsh-tower 自己的旧版 DSH 状态文件；
    Tower Codex 快照会以 `invalid-argument` 拒绝，并在错误里点名最后一个仍支持它的版本
    （`<= 2.9.10`），且不写任何东西：不生成快照、不创建 `legacy/` 目录、不改状态。请在升级前先导入，
    或先用 `2.9.10` 迁移一次。已经记录过 Tower Codex 快照的状态文档仍可加载——
    `legacySnapshots`/`legacyMaps` 保持不透明，schema 版本未变。
  - **每次 Tower 调用都会声明超时并响应取消。** 每个工具声明 `ToolDefinition.timeoutMs`，预算由你
    配置的 `merge`/`tests`/`spawn` 窗口加上该路径实际持有的锁推导；中止调用会返回目录化的
    `cancelled`（可重试），并给出当时所处的相位。被取消的 `tower_merge` 只在合并子进程被杀（`phase:'git'`）时附带
    落地事实（`mergeLanded` 与 tip）；在 git 互斥锁或 state 锁等待中被取消只报告相位。在相位边界
    观察到的中止不写入任何东西；若中止落在取锁之后、临界区回调之前，锁会被释放、回调不会执行，也不会写入任何东西（#305）。
  - **外层天花板按工具逐个声明。** 每个值是该工具最长路径的内部预算再加 60 秒余量，不是第二个旋钮；
    真正的预算仍由上面的配置窗口决定，声明只约束 Host 的超时策略——因此被停止的调用由 Host 报
    `TOOL_TIMEOUT`，不会留下写了一半的结果。

  | 工具 | 声明的 `timeoutMs` |
  |---|---|
  | `tower_merge` | 3960000 |
  | `tower_spawn` | 2460000 |
  | `tower_complete` | 1980000 |
  | `tower_test` | 1920000 |
  | `tower_wait` | 660000 |
  | `tower_verify` | 6660000 |
  | `tower_init` | 4080000 |
  | `tower_review` | 4140000 |
  | `tower_rebase` | 2220000 |
  | `tower_teardown` | 4200000 |
  | 其他所有工具 | 120000 |

  - **外部 workspace 锁只拒绝编排面。** 仅因另一会话持有 workspace 锁而被阻塞的会话，保留不会破坏
    Tower 状态的会话本地工具（`todo_write`、`create_goal`、`get_goal`、`update_goal`），只失去编排
    行。拒绝信息指出持有会话、其 root 与持锁开始时间（记录的 `since`；没有该字段的旧记录显示最后心跳
    并标为 `last active`，绝不当作开始时间），且只有当持有者的模式条目仍在本进程内时才打印 branch。
    出路按字面可执行：在持有会话执行 `/tower off`，或仅在记录的 PID 被证明已死、或撕裂记录已过宽限期
    时用 `tower_recover`（`action:"clear-workspace-lock"`、`confirm:"CLEAR_WORKSPACE_LOCK"`）移开
    记录后重试。活着的其他会话持有者绝不会被原地接管，不可读的锁仍失败关闭。
  - **`tower_test` 的发现阶段只有一份运行预算。** `tests.timeoutMs` 现在是整轮发现的预算（不是每条
    命令）；预算没轮到的命令会明确报“未启动”，而不是静默跳过。

- **2.9.9 → 2.9.10 —— 修补版，无需迁移**：state schema 仍为 v5，配置表面恰好增加两个调优键
  （`lockHolds.maxBytes`、`lockHolds.retention`），由 60 个键 / 16 个 section 变为 62 个键 / 17 个 section，
  宿主下限仍是 `0.2.2-rc.5`，不需要任何迁移步骤。base 锚点（`baseCommit` 与可选的 `baseTag`）由下一次
  `tower_init` 写入；同名 reanchor 会为既有 state 回填，操作者配置的内容都不需要改。
  - **`spawn.preflightTimeoutMs` 默认值由 30000 改为 180000。** 一次目录读要把该 parent 对整个会话日志的
    投影读完，大 Host 上是数十秒级，旧默认值会让 takeover 在健康机器上也超时；全新 spawn 不读任何目录。
    observe 阶段超时现在会说明慢在读目录，并提示"重试或调高预算"，不再建议去启用 subagents 服务。
  - **`tower_merge` 可以记录已经发生的落地。** `{record: {reason, commits?}}` 只在分支 tip 的内容已在
    base 里时成功（祖先，或 `git cherry` 证明补丁等价），并写下 `mergedCommit`、`landedBasis` 与一条
    activity。手工合并、cherry-pick、评审后 tip 前移的情况都用它；新 blocker `landed-unrecorded` 会点名。
    `tower_init({reanchor:true})` 与 `tower_teardown` 用同一套落地判断，已落地但未记录的 mission 不再挡住
    reanchor，其工作树也会保留到记录完成。
  - **`tower_send({interrupt:true})` 变成本轮级。** 它只标记本轮（`turnInterruptedAt`、
    `turnInterruptReason`），roster 行保持存活，被重定向的 worker 仍然能 `tower_complete`；只有
    `tower_interrupt` 会写终态 `interrupted`。停止态代理接受唤醒后行会被修回 `active`；目录读不出来时
    `wake:true` 会明确拒绝并说明原因，而不是谎称已唤醒。
  - **`tower_teardown` 会保留更多，这是有意的。** 目录读不出来时，行仍为 `reserved`/`active` 的签出一律
    保留，并在 reason 里写明行状态与读取失败；孤儿清扫只删空目录或"只含依赖链接"的目录，且从不跟随链接
    走出工作树根。
  - **`lockHolds` 给 `dsh-tower/lock-holds.jsonl` 加上界。** 默认每份 4 MiB、保留 5 份；设
    `lockHolds.maxBytes: 0` 可保持此前无界的行为。doctor 行在 64 KiB 预算内采样最新文件，同时仍报出各分段
    的字节总数。
  - **删掉 release 分支不再破坏记录的 base。** 解析顺序为 `refs/heads/<base>` → 记录的 `baseCommit` →
    `refs/tags/<baseTag>` → `refs/remotes/origin/<base>`，来源会写进 blocker 与 footprint；名字解析不出来时
    `tower_init` 会拒绝该次 reanchor（而不是丢掉锚点）。建议在落地提交处、分支还在时就 reanchor。
- **2.9.7 → 2.9.8 —— 修补版，无需迁移**：state schema 仍为 v5，配置表面恰好增加一个调优键
  （`spawn.nodeModules`），由 58 个键变为同样 16 个 section 下的 59 个键，宿主下限仍是
  `0.2.2-rc.5`，不需要任何迁移步骤。既有 mission 记录与 roster 行保持有效：新字段
  （`worktree.nodeModulesLink`、`failureReason`、`previousOutcome`、`lastObservedAt`）在写入前只是
  不存在；配置里从不提 `spawn.nodeModules` 时仍然沿用 `none` 默认值。操作者配置的内容都不需要改：
  - **`tower_plan` 与 `tower_spawn` 在检出不是记录的基线时拒绝执行。** 两者在写入任何 state、
    启动任何 agent 之前比较当前 HEAD 与 `state.base`，不一致（在别的分支上，或处于 detached
    HEAD）时抛出 `[tower:base-mismatch]`。错误会同时点名两侧，并给出两条补救路径：检出记录的基线，
    或者——当这个检出确实是预期基线且没有 mission 在途时——执行
    `tower_init({base:"<branch>", reanchor:true})`。`tower_inspect` 的 `status` 视图会显示 base 与
    head 并带警告。被拒绝的调用不写入任何 state，因此过去「先在错误分支上规划、等到合并时才失败」
    的流程现在会立刻失败。
  - **`tower_send` 仍然默认不打断。** 这里自 2.9.7 起就没有变化：普通发送只把消息送达运行中的
    接收者，`interrupt: true` 仍为 tower-only，`wake: true` 让已停止的 agent 启动新回合。重申一次，
    是因为 2.9.8 在它旁边新增了工具。
  - **`tower_test` 与 `tower_verify` 超时后现在会杀掉整棵进程树。** 超时的运行报告
    `status: "timeout"`，且没有任何后代进程活过这次击杀：Windows 上顺序是
    `taskkill /pid <pid> /T /F` **先于**任何直接 kill（先给子进程发信号会让 taskkill 以 128 退出，
    根本枚举不到后代）；POSIX 上则**先**读进程表（`ps -A -o pid=,ppid=`）拿到全部后代，再杀进程组、
    再逐个给收集到的后代发信号；只杀进程组不够，以 `detached: true` 派生的后代会调用 `setsid(2)`
    进入新的会话**和**新的进程组，从而活过这次击杀。两个 adapter 共用 `adapters/process-tree.js`，因此
    超时后不会再有 `node --test` 的逐文件子进程占着管道。
  - **`spawn.nodeModules` 默认为 `none`。** 除非以 `spawn.nodeModules: "link"` 启动 mission，
    派生出的 worktree 没有 `node_modules`；`link` 会把 `<worktree>/node_modules` 建成指向基线检出
    的 junction，并记录 `{target, path, createdAt}`，teardown 会断开该记录路径上的 junction（目标内容保留），但这本身并不证明链接一定由 Tower 创建——记录路径上被手工换成其他目标的 junction 仍会被解除（见 2.11.4 下关于 #345 的说明）。链接目标
    不存在时 spawn 会被拒绝，而不是悄悄留下一个空目录。既有 mission 不受影响，不会追溯补链。
  - **大批量 `tower_mission` 可以原子地批处理。** `missions[]`（逐项字段）或生命周期简写
    `ids[]` 在同一把 state 锁内生效、只推进一次 revision；`atomic` 默认为 `true`，任何一项非法
    就整批回滚。`atomic: false` 按顺序逐项应用并逐项报告。过去要循环调用的一批操作现在只产生
    一次 revision——如果你轮询 `state.json` 的 revision 或以 `sinceRevision` 过滤
    `tower_inspect`，这一点会直接可见。
  - **新增 `tower_wait`，新增只属于 reviewer 的 `tower_verify`。** `tower_wait` 是唯一的受限阻塞
    触及（`missionId` 或 `agent`、`until`、`timeoutMs` 1000–600000）：它绝不持有 state 锁、绝不
    写 state，所以过去要轮询的脚本现在可以一次调用。`tower_verify` 在 mission worktree 内运行固定
    的只读白名单（选定的 `tests/*.test.mjs` 文件、`tsc --noEmit`，或一个 shard 批次），并把每次
    结果记成可引用的 `runId`。reviewer 预设挂载它，tower 与 worker 会话不挂载。需要 worktree
    依赖的 reviewer 会话必须以 `spawn.nodeModules: "link"` 派生。
  - **`tower_plan` 新增 `dry_run` 与 `key`，`tower_mission` 新增 `task_add`。** `dry_run: true`
    报告完整的校验结果（`wouldBeId`、解析后的依赖、重叠、全部问题）而不写入 state；plan 局部的
    `key` 让同一次调用的 `deps` 点名它正在创建的 mission。`task_add` 追加至多 20 个任务，且不会
    重排既有索引。
  - **`tower_complete` 的检查可以引用 `runId`，`tower_init({op:"adopt"})` 会报告残留。**
    runId 必须存在于该 mission 的 `testRuns` 中；没有任何已记录运行能佐证的 `command`/`exitCode`
    主张只会触发 preflight 的提示性 `checks-unverified` 警告，绝不阻断。`adopt` 还会把每个非终结
    mission 的 worktree 归类为 `dirty`、`clean`、`unmerged`、`missing`、`external` 或 `unknown`
    并给出 `suggestedAction`，且绝不代为修复。
  - **`release-notes` 拒绝错误参数，空的 review 检出外壳会被清扫。** release-notes 脚本对重复的
    `--since`、未知旗标、非法版本、`since >= version` 或空窗口都以退出码 2 拒绝。teardown 与
    doctor 现在会清扫内容已被删掉（因而 `git worktree list` 不再报告）的检出目录而不递归，且能
    区分真正空的根目录与放着外来 worktree 的根目录。
  - **没有迁移步骤。** state schema 仍为 v5，配置为 16 个 section、59 个键，宿主下限保持
    `0.2.2-rc.5` 不变。更新插件并**重启 DSH**；刷新或重启 DSH 界面以加载客户端 bundle。

- **2.9.6 → 2.9.7 —— 修补版，无需迁移**：state schema 仍为 v5，配置表面未变（仍为 16 个 section、
  58 个键），宿主下限仍是 `0.2.2-rc.5`，不需要任何迁移步骤。既有 mission 记录保持有效：新的
  `deferred` 标志在设置前只是不存在。操作者配置的内容都不需要改：
  - **scope 条目必须落在跟踪文件上。** `tower_plan` 现在会在既有的目录展开之前，用 `git ls-files`
    校验每个条目：目录先被收集以便校验器识别目录形条目，存下来的围栏仍是展开后的形式。如果条目
    的地界内有跟踪文件、但条目本身匹配不到任何跟踪文件，则以
    `invalid-argument` 拒绝；信息会点名第一个失败条目、最近的存在前缀和至多五个候选，
    `details.problems` 逐条列出。`**`、`.`、目录形条目、当前无跟踪文件的整棵未来树以及仓库根下的
    字面量仍然合法。确实要创建新路径时显式传 `allowMissingScope: true`；它只在输入里生效（不会
    持久化），并记录一条 `scope.unverified` 活动。
  - **计划中的 mission 可以改自己的 scope 而不启动。** `tower_mission({scope})` 对 `planned`
    mission 会替换围栏、把 `scopeGeneration` 加一并保持 `planned`；它不会启动 mission，只绕过
    「scope 只能由 active/completed 修改」这条状态规则，仍然走 widen 重叠检查：新围栏与另一个
    拥有路径、尚未 merged/abandoned 的 mission 重叠时仍会被拒绝，除非对手已暂停或标记 `deferred`；
    拒绝信息点名重叠的 mission，并提示显式排序。`active`/`completed` 仍按 widen 语义（扩大并
    启动）。`allowMissingScope` 逃生口现在在这里和之后的 widen 中都可用了，widen 被拒时也会直接
    指向它，而不是建议只能改计划的绕路。
  - **`deferred` 让 mission 暂时退出排序。** tower-only 的 `deferred: true` 适用于 `planned` 或
    `active` 的 build/artifact mission，把它移出 widen 重叠检查，直到 `deferred: false`；该字段
    持久化在 mission 上，并显示在 `tower_inspect` 的 mission 摘要中。计划中的 mission 还可以携带
    显式的 `pause_cause` 暂停，并在不提供授权引用的情况下回到 `planned`（只有 `→ active` 会查询
    `mode.requireResumeAuthorization`）。
  - **整仓计划会先给出警告，而不是之后才让人意外。** 新建 mission 的 scope 为 `**`，而其它拥有
    路径的 `planned`/`active` 非 deferred mission 仍在途时，plan 返回一条非阻断的 `broad-scope`
    警告，点名这些 mission id，并建议放到最后、标记 `deferred` 或暂停。该码属于稳定的 blocker
    注册表，生成参考会为每个 warning 行渲染自己的段落。
  - **`tower_send` 默认不再打断。** 普通发送只把消息送达运行中的接收者，不结束它的回合；
    `interrupt: true` 仍为 tower-only，并记录 roster interrupt。`wake: true` 用于让已停止的 agent
    启动新回合：消息先持久化，目标无法恢复时返回新的 `agent-not-resumable` 错误并带下一步；activity
    目录读不出来时绝不会被报告成唤醒。每次投递的结果都带
    `{target, pushed, interrupted, woke}`；有需要报告的情况时另带 `reason`。
  - **没有迁移步骤。** state schema 仍为 v5，配置仍为 16 个 section、58 个键，宿主下限保持
    `0.2.2-rc.5` 不变。更新插件并**重启 DSH**；刷新或重启 DSH 界面以加载客户端 bundle。

- **2.9.5 → 2.9.6 —— 修补版，无需迁移**：state schema 仍为 v5，配置表面未变（仍为 16 个 section、
  58 个键），也不需要任何迁移步骤。操作者配置的内容都不需要改：
  - **宿主下限提升到 DSH `0.2.2-rc.5`。** 请先把 DSH 更新到 `0.2.2-rc.5` 或更新版本，再更新 Tower；
    rc.1/rc.2 仍通过旧 spawn 契约可用，但公开下限与实测构建是 rc.5。`npm run support:check` 会让
    package engines、mount pin、live CI 矩阵与最新兼容性行保持一致。
  - **teardown 更不容易被瞬时错误卡住。** 删除 mission 工作树时对 `EPERM`/`EBUSY`/`EACCES` 最多重试
    三次，并在结果里报告实际尝试次数，而不是第一次失败就报错。`tower_teardown` 的 `dry_run` 还会
    预览哪些到期 mission 会被归档；`exclude` 中未匹配任何 mission 的 id 会作为 `keep` 决定返回，
    不再被静默忽略。
  - **等待 teardown 的状态可见了。** doctor 视图会报告还有多少个终态 mission 的工作树在等待
    teardown；它不会自动删除任何东西，也没有新增配置键。
  - **孤立工作树清理是显式可选的。** `tower_teardown({orphans:true})` 会清理由 mission、沙箱或审查
    记录都未引用的干净 checkout；脏 checkout 保留，主检出与所有已记录路径受保护，dry run 只预览。
    普通 teardown 不会碰它们。`create_worktree` 在 Tower 模式中仍然可用，未被记录的外部 checkout
    现在会出现在 doctor 视图里，而不是无声存在。
  - **新增 doctor 建议页与拒绝清单页。** `worktrees-orphans` 与 `foreign-capabilities` 列出 Tower
    看得见但并不拥有的东西，并给出记录在案的立场和处理方式；新的「被拒绝的能力与替代」页面逐条
    记录每个被拒绝或仅警告的能力的代价与替代。没有设置发生变化。
  - **原生界面 chrome。** 工具卡片重新获得原生的文件链接、图片预览、inspect 入口与展开/收起（用
    滚动区取代六行截断）；Tower 浮层改用原生 toast 的位置与 token，composer chip 与原生
    `StatsPills` 共用基座。客户端 bundle 在 DSH 启动时加载，所以更新后请**刷新或重启 DSH** 以加载
    新 bundle。
  - **没有新配置键，也没有新状态字段。** state schema 仍为 v5，配置仍为 16 个 section、58 个键。
    更新插件并**重启 DSH**。

- **2.9.4 → 2.9.5 —— 修补版，无需迁移**：配置表面未变（仍为 16 个 section、58 个键），state schema 仍为
  v5，DSH 下限仍是 `0.2.2-rc.3`。操作者配置的任何内容都不需要迁移：
  - **撕裂的 workspace 锁可以从工具路径修复。** 会话被强行终止时可能留下写了一半的
    `<git-common-dir>/dsh-tower/tower.lock`。这条无法解析的记录此前会让所有 Tower 工具——包括
    `tower_recover`——都以 `[tower:workspace-busy]` 拒绝，会话无法自救。可解析记录的行为保持完全
    不变；`tower_recover` 现在不再被 workspace 门禁挡住，`status` 会报告 `workspaceLock` 记录
    （路径、字节数、mtime、持有者以及撕裂/不可读状态），新增的 `action: "clear-workspace-lock"`
    需要 `confirm: "CLEAR_WORKSPACE_LOCK"`，并把记录改名为 `tower.lock.recovered-<timestamp>`——
    绝不删除。
  - **撕裂记录必须满 30 秒。** 下一次获取只有在空、纯空白或无法解析记录的 mtime 超过 30 秒宽限期后
    才会自动回收，并重试一次独占创建；更新鲜的记录仍然拒绝。
  - **拒绝信息会指出文件。** `workspace-busy` 信息现在包含锁文件路径、字节数与 mtime，便于区分
    陈旧记录与另一个活跃会话。
  - **没有新配置键，也无需迁移。** schema 仍为 v5，配置键仍为 58，确认串属于领域词汇而不是开关。
    更新插件并**重启 DSH**。

- **2.9.3 → 2.9.4 —— 修补版，无需迁移**：配置表面未变（仍为 16 个 section、58 个键），state schema 仍为
  v5。操作者配置的任何内容都不需要迁移：
  - **纯客户端界面变更。** 没有工具 schema、输出或 wire format 改动，也没有新增配置键或状态字段，随包的
    九个 `dsh-tower-ui` chunk 不变。Tower 工具卡片收起时改用宿主自己的进程行，展开时使用宿主通用的
    io-card 表面；Tower 模式拦截行同样是原生行，显示本地化工具名与「Tower 模式中不可用」，解释（原因 /
    下一步）移入展开体，不再手绘卡片。宿主原始的英文拒绝句不再是可见文案。
  - **重启或刷新 DSH 后生效。** Host 插件没有变化，但 Web 客户端持有已加载的 bundle：重启 DSH（或刷新
    页面）以拾取新的客户端 chunk。
  - 无需迁移 state 或配置。更新插件并**重启 DSH**。

- **2.9.2 → 2.9.3 —— 修补版，无需迁移**：配置表面未变（仍为 16 个 section、58 个键），state schema 仍为
  v5。操作者配置的任何内容都不需要迁移：
  - **界面、工具与 wire format 均未变。** 客户端体积预算现在只对客户端**逻辑**求和，中英翻译目录
    单独计量，并由自己的数据守卫约束（en/zh 键集一致、133 键下限与 260 键上限、值不超过 240 字符、
    目录内不出现可执行代码）。随包的九个 chunk 不变，加载器未动，所有工具 schema 与输出也未变；这是
    记入 ADR 0011 的内部预算决定。
  - **Windows 测试不再受负载影响。** 独占创建锁记录只在 1.5 秒预算内重试 `EPERM`/`EBUSY`/`EACCES`
    这三个瞬时共享错误（`EEXIST` 仍然永不重试）；心跳与合并用例改为等待可观察状态，不再押注固定
    墙上时钟。机器再慢，也不会把没碰过的测试文件判红。
  - **开发者多了可选的有界运行入口。** `npm run test:shards` 把 `tests/*.test.mjs` 按 25 个文件一批
    顺序执行（更忙的主机可用 `node scripts/test-shards.mjs --size 10`）。这是受限机器上的本地便利，不是
    新要求：CI 仍运行 `npm run check`，其中包含 `npm test`。
  - 无需迁移 state 或配置。更新插件并**重启 DSH**。

- **2.9.1 → 2.9.2 —— 修补版，无需迁移**：配置表面未变（仍为 16 个 section、58 个键），state schema 仍为
  v5。操作者能观察到的变化：
  - **计划 scope 覆盖其子树。** `tower_plan`（以及 `tower_mission` 的 scope 放宽）中的裸目录条目，或带
    尾分隔符的条目，现在展开为子树：`docs/guide/` 存成 `docs/guide/**`，`.` 展开为整棵树（`**`）。
    glob、文件与未知路径保持字面写法；已存在任务线上的 scope 永远不会被重写。
  - **执行代理的停滞判定改为持续证据。** `spawn.staleMs` 默认值现在为 30000，随包补丁也设为同一
    30 秒窗口。看门狗只有在“连续 2 次缺失、跨 2× 窗口”后才记为缺席，空的或无法读取的父 catalog 不构成
    证据。执行代理自己的 `tower_complete` 到达宿主时，会在完成任务的事务内复活自己的行并记为
    `completed (self-report)`；其他终态仍然拒绝。
  - **`tower_init({op: "adopt"})` 不会因空 catalog 而退休。** 只有非空的 `listDescendants` 回答才是缺席
    证据；空回答或失败父会话下的行会进入新的 `unjudged` 列表并附 `parentStatus` 原因，观测计数保持
    不变。`retire_missing` 在权威 catalog 下保持原义。
  - **`tower_recover` 也恢复提交互斥。** `status` 与 `clear-stale-lock` 同时检查 `state.commit.lock` 与
    状态锁，返回 `commitBackup`；记录在读取后变化时拒绝移动；`force` 会先清提交互斥再移动状态锁。
    不可读记录报告为 `{unreadable: true, path, error}` 并重命名到备份，绝不删除。
  - **宿主版本来源有明确的信任顺序。** 先是非空的 `DSH_VERSION`、`DSH_HOST_VERSION` 与
    `npm_config_dsh_version`；然后是 `DSH_INSTALL_DIR` 及其父目录、对应 `app.asar.unpacked` 副本中
    首个可读的 `package.json`；接着是已挂载的服务；最后才是 profile 安装的依赖，作为明确标注的非权威
    提示。父目录的包不再能顶替 `DSH_INSTALL_DIR` 指定的包；profile 命中永远只给警告，不会判 pass。
  - **发布类型面现在被真实检查。** `types:check` 增加 `types:check:declarations`，以
    `skipLibCheck: false` 检查 `types/index.d.ts` 本身。`TowerConfig` 现在解析为真实配置类型而不再是
    `any`，因此使用方可能看到更严格、但正确的类型。
  - 无需迁移 state 或配置。更新插件并**重启 DSH**。

- **2.9.0 → 2.9.1 —— 修补版，无需迁移**：配置表面未变（仍为 16 个 section、58 个键），state schema 仍为
  v5；唯一的状态形状变化是派工预留时名册行上的可选 `reservationId`，2.9.0 读取时会忽略，因此回退是安全
  的。调用工具时能观察到的变化：
  - `tower_spawn` 输出：`worktree` 仍为必填，但现在允许 `null`。survey 派工不建分支工作树，因此报告
    `null`，而不是在 worker 其实已经启动之后被判成输出校验失败；分支工作树仍为
    `{path, branch, baseCommit}`。
  - `tower_teardown` / `tower_inspect` 的 `doctor` 视图：终态任务的工作树若被 Tower 之外删除，不再是一条
    无法清除的记录。`tower_teardown` 会补写 `worktreeRemovedAt` 并返回 `repaired: true`，原因为
    `worktree directory was already gone; the removal was recorded`；doctor 把这类情况在 `worktrees`
    检查里降为 advisory warn（活跃任务的工作树缺失仍 fail、脏工作树仍 warn），并统计已记录的移除数。
  - 宿主版本：桌面构建现在可从 `DSH_INSTALL_DIR`（或其父目录）下的 `package.json` 识别，0.2.2-rc.3 无需
    手工设置版本环境变量即可报告为已验证；所有来源都无答案时，详情会列出探测过的每个来源。
  - Windows 行尾：Git 写类命令带 `core.autocrlf=false` 运行，用户级 `core.autocrlf=true` 不再让 Tower
    自己的检出看起来像越界改动；`status`/`diff` 等读类命令仍沿用环境设置。
  - 派工失败：卡住的 `reserved` 名册行（`agentId: null`）在 60 秒宽限后分两阶段收割；每份预留带自己的
    `reservationId`，陈旧清理不会收走别的派工正在用的行。若一次性 review checkout 无法删除，该行会保留：
    spawn 预检以带路径与处置建议的错误报出，`tower_init({op:"adopt"})` 则在 `unreaped` 列表里给出。
  - 配置键没有变化。更新插件并重启 DSH，其余无需迁移。

<!-- tower-retired-names:begin 2.9.0-migration -->
<!-- tower-surface-history 2026-11-12: the 2.9.0 migration note states that release's counts, not today's -->
- **2.8.0 → 2.9.0（#163、#176、#160、#164、#162、#159、#161）—— 工具表面收敛**：构建表面从 29 个工具
  降到 21 个（默认 profile 注册 16 个）。五个只读工具（`tower_status`、`tower_roster`、`tower_diff`、
  `tower_preflight`、`tower_doctor`）现在是 `tower_inspect` 的 `status`、`roster`、`diff`、`preflight`
  与 `doctor` 视图；`tower_control`、`tower_adopt`、`tower_findings`、`tower_import_legacy` 与
  `tower_legacy_map` 分别并入 `tower_mode`、`tower_init({op:"adopt"})`、`tower_finding`、
  `tower_import({op:"snapshot"})` 与 `tower_import({op:"map"})`。写入 `mode.denyTools` 的旧名仍会被
  接受并改写为替代项，直接调用则返回可操作的 unknown-tool 错误。塔会话现在按角色与阶段暴露工具
  （模式关闭仅 `tower_mode`；空闲时加上 `tower_init`；活跃时为 14 个默认准入工具），
  worker/reviewer/survey preset 各有 allow-list，`tower_complete`/`tower_review` 不再向塔会话广告。
  `/tasks` 新增只读 roster 面板。Tower 与活跃 Ralph 循环按仓库互斥：Tower 模式期间 `/ralph` 被遮蔽，
  Ralph round agent 被拒绝，`mode.ralphPolicy`（默认 `stop`，或 `refuse`）决定进入时是停止并记录循环
  还是给出原因拒绝。第三种 mission 形状 `artifact` 用人类接受替代审查，并经 DSH 审批通道记录。state
  schema 保持 v5，配置表面从 57 增至 58 个键、16 个 section，错误目录增至 42 个（35 个阻塞码）。
<!-- tower-retired-names:end 2.9.0-migration -->

- **2.8.0 → 2.9.0 —— DSH 0.2.2-rc.3 主机契约**：rc.3 移除了 `subagents.list()` 并把
  `startActivation` 改为扁平字段，2.8.0 在升级后的 host 上无法 spawn（`subagents.list is not a
  function`；旧嵌套 request 还会让 `spec.parent` 为 undefined）。2.9.0 在 `app/host-contract.js`
  运行时探测契约：rc.1/rc.2 保留嵌套 request，rc.3 收到带存活 parent agent、prompt 数组与调用方
  signal 的扁平 spec。provider 解析依次尝试 `spawn.provider`、`getProvider("spawn")`、旧 `list()`，
  否则以点名 `spawn.provider` 的可操作消息失败。无需 state 或配置迁移；更新插件并**重启 DSH**。
  rc.3 为实际验证的构建。
- **2.7.1 → 2.8.0（#M71）—— 支持基线提升到 Node.js 24.9+ 与 DSH 0.2.2-rc.1**：DSH 0.2.2-rc.1
  声明 `engines.node >=24.9.0`，因此 Tower 在 package engines 与 package-lock 根节点发布同一条基线。
  `scripts/support.json` 是唯一的清单：mount-smoke host pin、live CI 矩阵与 COMPATIBILITY 最新行
  必须与它一致，任何不一致都会让 `npm run support:check`（属于 `npm run check`）失败。没有 state
  或配置迁移；安装 2.8.0 前把 Node 升级到 24.9+，升级后重启 DSH。
- **2.7.0 → 2.8.0（#M66）—— 移除 `review.requireReview`**：2.6.0 引入的、保留一个版本的布尔别名已彻底移除。
  `review.mode`（`off`、`optional` 或 `required`）是唯一的审查策略键；仍在 profile 或仓库配置中写入
  `review.requireReview` 的配置会以 `config-unknown-key` 被拒绝，错误带日期注记，点名 `review.mode`
  并给出映射（`true` → `required`，`false` → `optional`）作为升级办法。三种模式的解析与之前完全一致，
  因此不需要迁移 state 或审查策略；配置键数量从 56 降到 55。从插件页保存只写入 `review.mode`；
  doctor 现在报告从未固定 `review.mode` 的 profile，而不再归一化别名。
- **2.5.0 → 2.6.0（#M39/#M40）—— 审查模式取代布尔开关**：审查策略是插件页 `dsh-tower` 配置区里的
  一个三态控件，配置键为 `review.mode`：`off`、`optional`（默认）或 `required`。
  - `off` 是受支持且有文档的模式：不注册 `tower_review`，拒绝 reviewer spawn，合并门禁忽略审查。
  - `optional` 保留 `tower_review`，但从不阻塞合并。
  - `required` 保留合并门禁：已完成 mission 必须有绑定分支 tip 的 clean 审查（原有的单 mission
    豁免仍适用）。
  `review.requireReview` 是已弃用、保留一个版本的别名：`true` 解析为 `required`，`false` 解析为
  `optional`，不设置则为 `optional`。`true` 与非 `required` 的显式 mode 同时出现会以 `config-invalid`
  拒绝；`false` 不会覆盖显式 mode。从插件页保存时总是写入 `review.mode`，并把别名归一化为 `false`。
  该策略不是组件行，也不存在互斥的审查行：`preset-tower-reviewer` 仍是策略可以不使用的可选能力。
  `review.mode` 为 `off` 或 `optional` 时该行可以关闭；当 `review.mode` 为 `required` 且该 reviewer
  行关闭时，规划与模式进入会以带解释的 `preset-missing` 错误拒绝该组合。
  以 `off` 启动的 profile 从未注册 `tower_review`；切换到 `optional` 或 `required` 会立即改变合并门禁，
  但工具本身要等 DSH 重启（或 profile 重载）后才出现，插件页在保存后会说明这一点。
  升级方式：把 `review.requireReview: true|false` 替换为 `review.mode: required|optional`。该别名只保留
  一个版本，已在 2.8.0 中移除（见 2.7.0 → 2.8.0 条目）；继续保留它的配置会被拒绝，而不是被静默解析。
  不需要迁移 state。

- **state schema v1 → v2（未发布）**：`state.json` 会自动迁移。升级后的第一次**写入**会保留
  `state.json.v1.bak` 备份、`revision` 只 +1，并向 `activity.jsonl` 追加 `state.migrated {from,to}`；
  只读工具仍可读取 v1 文件且不改写它。`tower_inspect` 的 `view: "doctor"` 视图 报告磁盘上的版本与待执行的迁移。由更新插件
  写入的文件会以 `[tower:state-version-unsupported]` 拒绝，绝不会被重写或降级；迁移抛错会报
  `[tower:state-migration-failed]`，原文件保持字节不变。
- **state schema v2 → v3（未发布，#90）**：scope 匹配跟随检出目录所在文件系统的行为。迁移把
  `caseInsensitive` 回填为 `null`（“尚未探测”）；迁移不会读取文件系统，因此升级后的第一次
  `tower_init` 会探测一次并记录 `true`/`false`。在此之前使用安全的 `case-sensitive` 比较，
  `tower_inspect` 的 `view: "doctor"` 视图 会把未知模式报告为 `warn`（`case-mode`）。在大小写不敏感的检出上，
  `src/Api/**` 与 `src/api/**` 从此视为重叠，仅大小写不同的改动不再被 out-of-scope 门禁拒绝。
  存储的 scope 文本永远不会被改写：看板仍显示操作者输入的原样。
- **2.3.0 → 2.4.0（未发布）**：所有能力合一的 `tower-bundle` 组行已移除。`cordis.patch.yml`
  现在随包提供强制的 `tower` host 锚点（Host 插件与 worker preset 是它的内部 section），以及可单独
  开关的顶层行：`tower-skills`、`tower-batch`、`tower-import`、`tower-leases`、`tower-tests`、
  `tower-hmr`（随包关闭）与 `preset-tower-reviewer`（受审查策略 `review.mode` 条件约束）。
  `tools` 配置组与 `dev.hotReload` 已删除：仍带这些键的 profile 现在会作为未知键被拒绝
  （`config-unknown-key`），在删除它们之前 host 不会挂载，因此不再存在静默无效的开关。请改为在插件页
  使用对应的组件行；`tower-hmr` 随包关闭，因此在为联动开发 profile 开启它之前，`tower_reload` 与
  `/tower reload` 会报告为 “disabled by component tower-hmr”。`tower_inspect` 的 `view: "doctor"` 视图 与 `tower_recover`
  在任何配置下都会注册，无需配置键。策略为 `off` 或 `optional` 时 reviewer 行可以关闭；策略为
  `review.mode:required` 时，规划与模式进入会以带解释的错误拒绝该组合。不需要迁移 state。
- **2.0.4 → 2.1.0-beta.1**：不需要迁移 config；state 会按上述说明自动迁移（v1/v2 → v3）。
  这是发布到 `next` dist-tag 的**预发布**，
  `latest` 仍指向 2.0.4——请用 `dsh plugin --profile web add dsh-tower@next`（或精确版本号）安装。
  运行时行为未变；本版本承载的是交付闸门（CI 中的 mount smoke、`npm run release:check`、证据约定
  与追踪策略），而不是工具变化。本文档先于人工发布步骤合入：只有在[发布清单（英文）](../../guide/release.md)执行
  `npm publish --tag next` 之后，`next` 才会解析到 2.1.0-beta.1；`latest` 在稳定版发布前保持 2.0.4。
- **2.0.3 → 2.0.4**：不需要迁移 state/config。本版本是安全加固与完整性修复（授权、merge SHA 绑定、
  dirty worktree 完成拒绝、stale lock 恢复、限制 test/git 进程环境、`tower_recover`、UI 0.2.2）。
  升级后请按威胁模型重新检查审查策略（`review.mode`；已弃用的 `review.requireReview` 别名已在 2.8.0 中移除）、
  `tests.admission` 与 worker 工具权限。
- **2.0.1 → 2.0.3**：不需要迁移状态。2.0.3 起独立审查**默认可选**（即今天的
  `review.mode:optional`）；若要保留旧的审查门禁行为，请显式设为 `review.mode:required`。
  2.0.1 为 `tower_batch` 增加 `abandon`、允许 merged
  成员 close、让 doctor 跳过已 teardown 的 worktree，并修复终态 mission spawn/preflight 边界。
  可选 `ui-bundle` 0.2.1 增加常驻 Tower 模式 chip 与模式感知的 disabled 工具行。
- **1.x → 2.0（已发布）**：不需要迁移状态（`schemaVersion` 保持 1；新字段都是可选的）。需要留意的
  行为变化：Tower 模式激活期间，`mode.denyTools` 现在还会拒绝 `workflow`、`ralph`、`subagent`、
  `subagent_fork`、`wait_agent` 与 `team_task_list`（可用显式列表覆盖）；`spawn.maxLiveWorkers`
  默认为 4；`mode.workspaceLock` 代码默认关闭、随包 patch 开启。worker 不能再直接完成/放弃/扩大
  mission 的 scope——请使用 `tower_complete`。新工具：`tower_interrupt`，以及 HMR 可用时的
  `tower_reload`。升级后重启一次 DSH；见[热重载](hot-reload.md)。
- **1.3 → 1.4**：不需要迁移状态。新增：仓库级配置（`<git-common-dir>/dsh-tower/config.json`）、
  稳定的 `[tower:<code>]` 工具错误、findings 台账（现为 `tower_finding`），以及 `id`/`missionId`
  与 snake/camel 输入别名。既有调用保持可用；重启 DSH 以加载新工具面（findings 台账与更新的
  output schema）。
- **1.2 → 1.3**：reviewer 从共享的 `tower-worker` preset 迁移到新的只读 `tower-reviewer` preset。
  重新安装/重启，确保两个 preset 行都存在。`tower_spawn role=reviewer` 现在要求 mission 为
  `completed`。
- **1.1 → 1.2**：合并失败新增 `merge-hook-failed`、`cleanup` 与对账行为；不需要迁移状态。
- **1.0 → 1.1**：包名从 `@local/dsh-tower` 改为 `dsh-tower`。先移除旧 bundle
  （`remove_bundle` 目标 `@local/dsh-tower`），再安装 `dsh-tower`。

## 3.0 升级说明：Tower 自有 forge 与 PR landing（#266，ADR 0020）

- **默认行为不变。** 既有仓库与 mission 保持 branch landing。`forge.provider` 默认 `none`、`landing.default` 默认 `branch`、`landing.mergeMethod` 默认 `merge`、`forge.remote` 默认 `origin`。未配置 provider 即仅 branch，forge-by-default 关闭。没有 `landing` 的旧 mission 读作 `branch`；状态 schema 仍为 v5，旧状态无需迁移。
- **新增可选配置键**（本次在 `forge` 与 `landing` 两个 section 中新增四个键；3.0.0-rc.1 最终共 **78 个配置键 / 24 个 section**）：`forge.provider`、`forge.remote`、`landing.default`、`landing.mergeMethod`。**没有 token 键**，`forge.token`/`landing.tokens` 作为未知键拒绝。启用 PR landing：配置 `forge.provider:"github"`，`forge.remote` 指向无凭据的 GitHub URL，并通过 Host 凭据服务的 `GITHUB_TOKEN` 引用或 `gh auth login` 认证；然后规划 `landing:"pr"` 或设置仓库 `landing.default:"pr"`。缺少 provider、remote、适配器、凭据或 review gate 时以 `forge-unavailable` 预先拒绝规划；Tower 绝不半落地或自动回退。
- **新增 `tower_script` 方法**（本次新增四个；3.0.0-rc.1 最终 facade 共 **64 个方法**）：`landing.status`（所有角色可读），`landing.open`、`landing.sync`、`landing.land`（仅塔可用的同步动作，不默认异步）。不注册新工具；`tower_mode`、`tower_reload` 与三工具构建面不变。`mission.update` 仅可在 mission 为 `planned`、`paused`、`blocked` 且尚无 PR/intent 时接受可选 `landing: "branch" | "pr"`；landing 编辑仅塔可用（worker/survey 在任何前置探测或写入前得到 `not-authorized`）。纯 forge 的 PR 规划拒绝抛出 `forge-unavailable` 并保留聚合 `details.problems`/next action 与 forge class；混合非 forge 计划错误保持聚合 `invalid-argument`，但保留 forge 问题行及其 class。`mission.merge` 仍是四个默认异步方法之一，PR 模式 mission 在既有持久 merge job 内经 forge 落地。
- **PR 模式更严格而非更宽松。** 构建 mission 的 PR 模式即使 `review.mode:optional` 也要求绑定 PR head 的 `clean` + `merge` Tower review；artifact 保持绑定 head 的人类 acceptance。provider 合并携带接受的 `headSha`；squash/rebase 由 provider 产生落地 commit，Tower 记录为 `mergedCommit` 与 `landingOrigin:"pr-tower"`。外部或人工合并对账为 `merged` 与 `landingOrigin:"pr-external"`，绝不双重合并。未合并即关闭的 PR 记录 `closed` 与 `pr-closed`，不标记 mission merged。
- **新增增量可选状态字段：** `mission.landing`、`mission.pr`、`mission.landingOrigin`、根 `forgeIntent`/`forgeSeq`。新增显式自动事件：`tower.mission.pr-opened`、`tower.mission.pr-merged`、`tower.mission.pr-stale`、`tower.mission.pr-closed`（各一条持久通知，经既有路由至多一次尽力唤醒）。新增稳定错误 `forge-unavailable` 与 merge blocker：`forge-unavailable`、`unauthenticated`、`unreachable`、`stale-head`、`protected`、`method-not-allowed`、`pr-closed`、`forge-intent-pending`（最终计数：60 个工具错误码、48 个 blocker code、自动事件 9 个来源 / 16 个具名类型）。
- **原始实验性 forge 插件：** Tower 现在拥有带门禁的路径，但 foreign 插件仍为 `warn+allow`，doctor 仅报告、绝不自动禁用。Tower PR 运行期间请保持它未挂载（或一次只走一条路径），避免原始 forge 工具成为无保护的第二旁路。
- **可选 live smoke：** `tests/forge-github-adapter.test.mjs` 仅当 `TOWER_FORGE_LIVE` 恰为 `1` 且已设置 `GITHUB_TOKEN` 时才启用真实 GitHub 检查，否则干净跳过；启用后必须提供并通过断言 `TOWER_FORGE_LIVE_REPO=owner/repo`。默认测试使用 fake fetch、fake gh 二进制以及基于本地 bare remote 的 fake provider，不访问网络。候选包版本为 **3.0.0-rc.6**（预发布，仅发布到 `next`，不是稳定版 3.0.0）。详见 [forge.md](../../zh/reference/forge.md)。

## 卸载

先退出 DSH，再用 DSH CLI 从 profile 移除包：

```bash
dsh plugin --profile <profile> remove dsh-tower
```

该路径已在随 Desktop 发布的 DSH 0.3.0-rc.2 CLI（自带 pnpm 11.28.5）上，用 `dsh-tower` 2.11.3 在一次性
临时 profile 上实测：命令退出码为 0，从 `<profile>/package.json` 的 `dependencies` 和
`dsh.profile.bundles` 中移除了 `dsh-tower`，删除了 `<profile>/node_modules/dsh-tower`，且
`pnpm-lock.yaml` 不再包含任何 `dsh-tower` 条目。`<profile>/pnpm-workspace.yaml` 的
`minimumReleaseAgeExclude` 中已有的 `dsh-tower@…` 项会保留，它无害。命令结束后重新启动 DSH。

等价的包管理器做法——从 `<profile>/package.json` 删除 `dsh-tower` 依赖，再在 profile 中运行
`pnpm install --prefer-offline`——同样会移除 `node_modules/dsh-tower` 及其 lockfile 条目，但不会改写
`dsh.profile.bundles`。在同时删除该条目之前，DSH 组装 profile 时会警告
`dsh: skipping profile bundle "dsh-tower"`。上面的 CLI 命令会替你完成这两处修改。

Host 插件加载期间不要用 `plugin_manager({ action: "remove_bundle", target: "dsh-tower" })` 卸载。
2.9.12 上该调用会以 `bundle-in-use` 拒绝：检查读取的是 live loader，而它指向的 `tower-host` 行既不在
`list_plugins` 里，也无法用 `set_plugin` 寻址；随后再执行 `install_bundle` 会报 `already-installed`。
已安装的 DSH 0.3.0-rc.2 插件管理器仍在 `removeBundle` 中保留这一拒绝路径：当它贡献的 row 仍有 live
loader 条目时抛出 `bundle-in-use`。

`<git-common-dir>/dsh-tower/` 下的 mission state 与
`<主检出父目录>/.dsh-tower-worktrees/` 下的 worktree 会保留；确认没有活跃 mission 后再手工清理。
