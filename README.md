# dsh-tower

[![CI](https://github.com/louifinn/dsh-tower/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/louifinn/dsh-tower/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/dsh-tower.svg)](https://www.npmjs.com/package/dsh-tower)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/louifinn/dsh-tower)
[![Listed on dshfind](https://dshfind.com/api/badge/louifinn/dsh-tower)](https://dshfind.com/en/plugins/louifinn/dsh-tower?ref=badge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[English](README.en.md)

**Tower** 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的多代理编排插件。它把一个 agent 会话变成一个小型工程团队：会话本身是*控制塔*，worker agent 在隔离的 Git worktree 里实现任务，改动经 scope/合并门禁合入基线分支；独立审查可在配置中强制开启。

Tower 模式与 mission/审查工作流的灵感来自 Moonshot AI 的 **Kimi Code** 中实验性的 Tower 模式（[Kimi Code](https://www.kimi.com/code)）。本项目是面向 DSH 的独立实现，与 Moonshot AI 无隶属关系；详见[致谢](#致谢)。

仓库根目录**就是** DSH bundle 包根：`package.json` 声明 `dsh.bundle.patch`，`cordis.patch.yml` 位于根目录，符合 DSH 插件规范。

## 特性

- **可配置的 Tower 模式。** `/tower` 切换会话级模式：收窄工具面并注入 Tower 协议；`/tower on|off <指令>` 还能把指令作为下一步用户消息转发给模型。默认也允许 Agent 通过 `tower_mode({active:true/false})` 带理由进出；设 `mode.allowAgentControl:false` 可改为仅人类控制。
- **显式的所有权交接。** 仓库状态绑定初始化它的会话。旧会话结束后，新会话可用 `/tower takeover <原因>` 接管（人类命令，任何配置都可用）；模型也可在 Tower 模式中通过 `tower_mode({active:"takeover", authorization:"<审计引用>"})` 请求接管，但必须得到用户明确批准。旧属主仍活跃、仍有运行中的 roster Agent 或外部工作区锁时会拒绝；交接保留全部历史与未读消息，并写入一条 `takeover` 活动记录，不会自动释放所有权。
- **任务级隔离。** 每个 mission 使用独立分支和 Git worktree，worker 不会碰到你的主检出。
- **三种 mission 形状，一个注册表。** 每个 mission 是 `build`、`survey` 或 `artifact`，其状态、完成证据、
  供给方式、路径权限与 spawn 契约都由 shape 拥有，不再散落 `if (kind === …)` 分支。survey 只读：
  固定一个 `readCommit`（默认在 detached sandbox 中）即可完成，不需要提交、分支或合并。artifact 与
  build 一样使用 worktree，声明具体的交付物路径，并且只凭人类对已提交末端（tip）的接受记录合并，
  而不是审查。
  `npm run shape:audit` 会拒绝第二套词汇、`domain/shapes/` 之外的按 kind 条件、
  `domain/evidence.js` 之外的证据读取，以及角色检查与 shape 检查混合的写法。
- **审查门禁合并。** 审查策略是插件页上的一个三态控件：`off`、`optional`（默认）或 `required`（配置键 `review.mode`）。设为 `required` 时，审查者针对当前分支 tip 给出 `clean` / `merge` 结论；合并门禁重新校验 scope、分支新鲜度、任务完成度、审查记录与 worktree 归属，通过后才执行 `--no-ff` 合并。独立审查默认可选；策略为 `required` 时，单个 mission 可用 `reviewPolicy:"none"` + 理由并开启 `gates.allowReviewExemption:true` 做更窄豁免。升级提示：旧的布尔审查开关是保留一个版本的别名；映射关系见[安装、升级与迁移](docs/zh/guide/install-upgrade-migration.md)。
- **通过 Tower 自有 forge 的 PR landing（3.0.0，ADR 0020）。** branch landing 仍是默认，forge-by-default 关闭。配置 `forge.provider:"github"` 与 `forge.remote`（凭据每次调用经 Host credential seam 或 `gh` CLI 自身认证解析——绝不进入配置/状态/日志），规划 mission 时设 `landing:"pr"` 或仓库 `landing.default:"pr"`。`tower_script` 中仅塔可用的 `tower.landing.open/sync/land` 推送分支、幂等地查找或创建唯一 PR，并且只通过同一 Tower review/acceptance 门禁、配置的 `merge`/`squash`/`rebase` 方法与 head-SHA 守卫合并。外部或人工合并对账为 `merged` 并记录 `landingOrigin:"pr-external"`，绝不双重合并；squash/rebase 记录 provider 返回的落地 commit；失败归类为带 remedy 的显式 `unauthenticated`/`unreachable`/`stale-head`/`protected`/`method-not-allowed` blocker。`landing.status` 是纯读取；默认异步仍只有原有四个方法。详见 [forge.md](docs/zh/reference/forge.md)。
- **可恢复的协作状态。** roster、inbox、findings、reviews 与 mission 状态持久化在 `.git/dsh-tower/` 下，重启不会丢计划。
- **自动清理：下一个 3.0 候选（`3.0.0-rc.4`，#406–#412）默认开启。** 升级后的 Host attach 且首次真实触发后（一次持久状态提交，或首次成功获得授权、确实非读取、非 dryRun 的 Tower 操作——纯读取从不触发），每仓库以固定 250 ms 去抖、单飞地运行一轮，独立于调度器和任何存活 mission owner。它只回收经证明合格的项：位于记录合并 tip 的干净已合并主工作树（A）；经证明缺失的已合并记录，只补记不重建（B）；已结束 survey 的可丢弃 sandbox（C）；已合并 mission 非活跃 roster 条目仍记录的可丢弃 review checkout（D）；以及根目录下完全为空，或只含 Tower 已登记且目标匹配的 `node_modules` 链接的遗留壳（F）。对 A/B 主工作树，dirty、HEAD 移动、证据不足与归属不明确项保留；已结束 survey 的 sandbox 与 dirty 或 detached 的 review checkout 仍可丢弃；E 类未记录的已注册 worktree 只作 advisory，绝不删除；G/H/I 不在作用域内。Abandoned A/B/D 需要显式 `includeAbandoned: true` 加 liveness 证明（默认 `false`）；C 受 `includeSandboxes`（`true`）控制，D 受 `includeReviewCheckouts`（`true`）控制，F 受 `includeLeftovers`（`true`）控制，全部受总开关 `enabled`（`true`）控制。`state.json` 是权威记录，`activity.jsonl` 是有界历史；没有重试队列、退避或兜底扫描，清理器从不调用归档。在 `tower_script` 内执行 `await tower.repo.cleanup({})` 可获得只读预览/报告，它绝不清理或武装；手动 `tower.repo.teardown({})` 与归档策略不变。**升级警告：** 若要保留旧检出，请在首次 attach 前设置 `worktrees.autoCleanup.enabled: false`——见[自动清理](docs/zh/guide/automatic-cleanup.md)。
- **受控的状态增长。** worktree 已移除的终态任务在达到 `archive.afterDays`/`archive.maxMissions` 后移入 `.git/dsh-tower/archive/`，保留 tasks、reviews、findings 与完成报告；此后 mutation 只重写活跃工作。`tower.repo.status({includeArchived:true})` 列出压缩后的归档摘要，`tower.repo.doctor()` 报告归档大小、数量与策略。
- **默认安全。** Tower 模式开启期间拒绝 `create_goal`、`update_goal(resume)`、`todo_write`、Team 任务板与 `spawn_teammate`；被暂停的 goal 不会被自动恢复。
- **可追溯的 finding 生命周期。** `tower.finding.report/list/update` 管理上报 finding 账本（`open → triaged → fixed` / `wontfix`，也可重新打开）；mission 审查 finding 通过 `tower.mission.findings` 读取。
- **仓库级配置。** 每个仓库可用 `<git-common-dir>/dsh-tower/config.json` 覆盖 review/merge/worktree/spawn 策略，工具参数再覆盖仓库配置；无需为不同仓库改 profile。
- **稳定错误码。** 工具失败统一带 `[tower:<code>]` 前缀（如 `mission-not-found`、`preset-missing`、`config-invalid`），调用方可稳定分支处理。
- **角色强制与可控中断。** 五种角色都只看到同一个 `tower_script` 工具，各自生成仅含 ACL 允许方法的 `tower.*` 绑定；worker 不能直接完成/放弃 mission 或扩界（完成必须走 `tower.mission.complete` 证据门），tower 可用 `tower.agent.interrupt` 停止跑偏 agent；`tower.agent.send({preempt:true})` 仅塔可用，只抢占对方运行中的 turn 使消息生效，绝不停止 agent 或写入 roster `interrupted`。
- **仓库互斥与限流。** 可选 `mode.workspaceLock` 让同一仓库只有一个 Tower 会话；`spawn.maxLiveWorkers`、`send.maxPerMinute`、roster stale 标记约束并发与消息风暴。
- **热重载。** 在带 DSH HMR 的 profile 中，`/tower reload`、直接工具 `tower_reload` 与 `npm run dev:hmr` 让 linked 插件代码改动无需重启即生效；`plugin_manager` 安装/更新本身即时生效。
- **测试证据门与事件。** worker 可在 `tower.mission.complete` 记录 `checks`，`gates.requireChecks` 可强制；每次 mutation 发射 `tower/*` 事件并刷新 `MISSIONS.md`。完成、合并、验证与测试的默认异步 job 通过自动事件与通知在结算时唤醒属主，脚本无需轮询。
- **3.0.0 脚本化 facade 与自动事件。** `tower_script({code,timeoutMs?})` 是五种角色唯一的编排入口，直接工具只剩 `tower_mode` 与可选的 `tower_reload`。DSH `0.3.0-rc.2+` 且提供 `ctx.ptcRuntime` 是硬性宿主下限，启动与 doctor 明确失败并给出升级 remedy，没有旧工具回退。Tower 自有隔离 VM PTC 运行时只注入生成的 `tower.*` 绑定（严格 camelCase、单一 ACL 矩阵），预算为 64 次调用、默认 60 秒/最大 120 秒、输出 12,000 字符/500 行、代码 12,000 字符/500 行；没有 Node API、fetch、sleep、poll 或 subscribe。仅 `verify.run`、`test.run`、`mission.complete`、`mission.merge` 默认异步（`async:false` 同步），`job.list`/`job.get` 读取 job，`inbox.list` 纯读取、`inbox.ack` 显式确认。`test.run` 以及 `batch.*`、`lease.*`、`import.*` 仅在对应组件行开启时出现在绑定中。
- **验证与运营。** `tower.verify.run` 在 mission worktree 执行固定只读白名单并记录 receipt；`tower.verify.record` 仅允许 tower、所属 worker 或指派 reviewer 记录外部检查。`tower.repo.doctor()` 是只读健康契约（含 `ptc-runtime` 宿主下限行）；`batch.*`、`lease.*`、`import.*` 与 `test.run` 是可选方法。

## 截图

以下截图均在隔离的一次性 DSH `0.3.0-rc.2` profile 中使用 dsh-tower `2.11.2` 捕获。

![DSH 插件页：已安装插件列表中的 Tower 行](assets/screenshots/plugins.png)

![Tower 详情页：v2.11.2 版本徽标](assets/screenshots/plugin-detail.png)

![Tower 审查策略与组件列表](assets/screenshots/review-policy.png)

## 何时使用 Tower

Tower 是**面向 Git 仓库变更的交付协议**，不是所有多代理场景的默认答案。它适合：

- 一个特性/重构能拆成 2–8 个 scope 清晰、可独立审查的 mission；
- 有依赖顺序、需要分支新鲜度与 scope 约束的迁移；
- 敏感仓库、发布绑定变更，或需要"可审计合并 + 测试证据"（需要时开启独立审查）的工作；
- 跨上下文压缩、重启、多天协作，需要从本地状态恢复的工作；
- 需要把"完成"定义成任务 + 测试（可选独立审查），而不是聊天里的一句"好了"。

不适合：单文件/一行 hotfix、需求仍在探索、开放式研究、大量极小的独立任务、交互式 UI 配对、或跨仓库工作。判断标准：**如果你不会为它开 PR，Tower 很可能太重。**

与其他模式的区别（详见[完整指南](docs/guide/scenarios-and-philosophy.md)）：

- **普通并行子代理**：便宜、灵活，适合只读探索/试方案；没有 worktree、审查与合并门禁。
- **Agent Teams**：共享任务板与多人/多 agent 协作，适合设计、研究、横切决策；集成通常由人做，没有 Git 隔离的硬门禁。
- **Ralph 循环**：用新鲜 agent 对同一目标反复尝试，适合迭代搜索/修复；没有 mission 契约与合并审查。
- **Workflow 编排**：脚本化高扇出/流水线，适合批量分析、审计、验证；不做 Git 分支隔离与合并门禁。
- **Tower**：少量 mission + 隔离写入 + 可选独立审查 + 证据 + 合并门禁，适合"决定要做、需要安全落地"的仓库变更。

Tower 模式会拒绝 Team/Workflow/Ralph/普通 subagent 工具并清除 plan mode，避免两套编排协议同时驱动一个会话；请按阶段组合，例如先用 Workflow/Team 分析决策，再用 Tower 执行仓库变更。

## 环境要求

- DeepSeek Harness **`0.3.0-rc.2` 或更新**——3.0.0 硬性宿主下限，且组合必须提供 `ctx.ptcRuntime`（已验证安装版本为 `0.3.0-rc.4`，见 [COMPATIBILITY.md](COMPATIBILITY.md)）。缺失或不支持时启动报 `host-unsupported`，doctor 的 `ptc-runtime` 行失败并给出 remedy；不会回退到旧 Tower 工具。
- 在 `0.3.x` host 上，第二个 `{ when }` 参数被忽略，暴露改为每个 agent 一个
  `tools.restrict({ deny })` 掩码（ADR 0016），按能力检测、失败开放；tower、worker、reviewer、survey、survey-sandbox 五种角色都看到同一个 `tower_script` 工具，只有主塔会话另有直接 `tower_mode` 与（仅 `tower-hmr` 开启时的）`tower_reload`
- Node.js 24.9+
- Git（worktree 在本地创建，不需要联网）

`scripts/support.json` 是唯一的公开支持基线。当 package engines、mount-smoke host pin、live CI 矩阵
或 COMPATIBILITY 最新行与它不一致时，`npm run support:check` 会失败。

## 安装

把已发布的包安装到 DSH profile：

```bash
dsh plugin --profile web add dsh-tower
```

在 DSH 中也可以用插件管理器指定同一目标：

```text
plugin_manager({ action: "install_bundle", target: "dsh-tower" })
```

开发时改为从 GitHub 安装或链接本地 checkout：

```bash
dsh plugin --profile web add github:louifinn/dsh-tower
dsh plugin --profile <profile> add <本仓库的绝对路径>
```

Host 插件在 DSH 进程启动时加载，**安装或更新后需重启 DSH**。卸载时先退出 DSH，再用 DSH CLI 移除：`dsh plugin --profile <profile> remove dsh-tower`。该命令会移除 `dsh-tower` 依赖、`node_modules/dsh-tower` 及 `dsh.profile.bundles` 中的选择项，完成后重新启动 DSH。这一路径已在随 Desktop 发布的 DSH 0.3.0-rc.2 CLI 上用 `dsh-tower` 2.11.3 实测（见[卸载](docs/zh/guide/install-upgrade-migration.md#卸载)）。插件加载期间不要用 `plugin_manager` 的 `remove_bundle`：它读取 live loader，会以 `bundle-in-use` 拒绝（见 #304）。

自 3.0.0 起（#276），Tower Web UI 已合并进 `dsh-tower` 主包的单一 Client 入口（`client.js` 及其内部 `client.*.js` 分块），**不需要也不存在单独的 `dsh-tower-ui` 安装**：安装或启用 `dsh-tower` 即同时获得 Host 与 Web UI。`ui.enabled` 配置键默认 `true`，可一次性关闭全部 Tower UI 表面（工具卡片、输入框 dock、模式感知的 denied 行、模式 chip、overlay 状态条、原生会话面板 Tower 区段与 UI 词典），而配置校验与插件页审查策略表单继续工作；它是 profile 级开关，仓库配置不能设置。旧 profile 若仍单独列出 `dsh-tower-ui`/`tower-ui` 行，3.0.x 的兼容窗口内启动时会跳过重复的根 UI 注册且 doctor 的 `legacy-ui-bundle` 检查会警告；请在该 profile 中移除旧包/行（例如 `pnpm remove dsh-tower-ui`，或用 `dsh plugin --profile <profile> remove dsh-tower-ui`），然后重新加载 profile；3.1.0 起不再提供该兼容窗口。迁移与命令细节见[安装、升级与迁移](docs/zh/guide/install-upgrade-migration.md)。

> **升级警告——下一个 3.0 预发布候选（`3.0.0-rc.4`，#408–#412；下一支持候选，尚未发布，也不是稳定版）默认开启自动清理。** 升级后的构建一旦启动且 Host 插件 attach 到仓库，首次真实清理触发（一次持久状态提交，或首次成功获得授权、确实非读取、非 dryRun 的 Tower 操作——纯读取从不触发）即可按与新增工作相同的规则立即回收**升级前已存在**的合格记录，**没有宽限期、迁移标记或既有标记要求**：位于记录合并 tip 的干净已合并主工作树、经证明缺失的已合并记录、已结束 survey 的可丢弃 sandbox、已合并 mission 中非活跃 roster 条目仍记录的可丢弃 review checkout，以及根目录下完全为空或只含已登记链接的遗留壳。对 A/B 主工作树，dirty、HEAD 已移动、证据缺失与归属不明确项保留；已结束 survey 的 sandbox 仍在 C 作用域内（`includeSandboxes: true`），dirty 或 detached 的 review checkout 仍可丢弃；默认 `includeAbandoned: false` 下 abandoned A/B/D 保持不动；E 孤儿只作 advisory，G/H/I 不在自动作用域内。若要保留旧检出，请在**启动并 attach 该构建之前**在 profile 配置和/或仓库配置（`<git-common-dir>/dsh-tower/config.json`）设置 **`worktrees.autoCleanup.enabled: false`**；只想停用一个类别可设 `includeSandboxes: false`（C）、`includeReviewCheckouts: false`（D）或 `includeLeftovers: false`（F）。已被删除的干净检出无法由清理器恢复。关闭自动清理不会禁用显式手动 `tower.repo.teardown({})`、merge、状态提交或调度器，清理器也从不调用归档。可在 `tower_script` 内用只读的 `await tower.repo.cleanup({})` 报告查看生效设置、只由 state 得出的库存、计划中的保留/回收与近期真实事件；它绝不清理、写入、加锁或武装清理。详见[自动清理](docs/zh/guide/automatic-cleanup.md)与[3.0 升级说明](docs/zh/guide/install-upgrade-migration.md)。

### 已知冲突

不要同时安装 `dsh-plugins-tower`（第三方包）。它的 loader row 也使用 `name: dsh-tower`，会解析到
本包，导致本包被加载两次或对方代码不生效。doctor（`tower.repo.doctor()` / `tower_script`）的 `loader-conflicts` 检查会报告该情况；
卸载冲突包并重启 DSH。

## 快速开始

请在 `D:\work\repo` 启动会话：自 3.0.0 起会话 cwd 是唯一的仓库身份，不存在 `repoRoot` 参数（携带它的调用会被拒绝）。

```text
/tower on

// tower_script({ code: `...` }) 是唯一模型工具；所有方法均为异步并接受一个 camelCase 对象
inspect(await tower.repo.init({}))                    // 首次初始化，记录 base（默认当前分支）
inspect(await tower.mission.plan({ missions: [{ title: "Feature A", scope: ["src/a/**"], tasks: ["implement", "commit"], kind: "build" }] }))
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
// worker 在 worktree 内实现并提交，调用 tower.mission.complete；最终报告返回本会话
// 可选：需要强制独立审查时，先设 review.mode:required
inspect(await tower.agent.spawn({ missionId: "M1", role: "reviewer" }))
// reviewer 只读审查并调用 tower.review.submit({ missionId: "M1", status: "clean", merge: "merge", ... })
inspect(await tower.mission.preflight({ missionId: "M1" })) // 默认审查可选；设为 required 时审查前预期 no-review，审查后 ok:true
const job = await tower.mission.merge({ missionId: "M1" })   // 默认异步：{ ok: true, detached: true, fields: { jobId } }
const settled = await tower.job.get({ jobId: job.fields.jobId }) // 也可结束回合，由自动通知唤醒
inspect(await tower.repo.teardown({}))

/tower off
```

小改动通常一轮 worker 即可完成；需要独立审查时再加一轮 reviewer。完整可复制示例见 [docs/examples/first-mission.md](docs/examples/first-mission.md)，逐工具参数见 [docs/reference/tools.md](docs/reference/tools.md)。

## 命令

| 输入 | 行为 |
|---|---|
| `/tower` | 开启 Tower 模式（已开启则保持） |
| `/tower on` | 开启或保持 |
| `/tower on <指令>` | 开启/保持，并把 `<指令>` 作为下一条用户消息转发 |
| `/tower off` | 退出 Tower 模式 |
| `/tower off <指令>` | 退出并转发 `<指令>` |
| `/tower ack` | 记录人类确认，供 `mode.requireHumanAckOnFirstEntry` 使用 |
| `/tasks`、`/tower tasks` | 只读实时 roster 面板（不消耗模型回合、不写状态）；宿主已占用 `/tasks` 名字时使用 `/tower tasks` |
| `/tower <指令>` | 确保开启，然后转发 `<指令>` |

图片与文件附件会随指令一起作为一条完整的 `UserMessage` 转发。

运行时前置条件（preset 行、组件行与配置的冲突）只在**进入**模式的路径上重新校验：
裸 `/tower`、`/tower on`、`/tower on <指令>`，以及模式关闭时的 `/tower <指令>`。已经开启
模式后的 `/tower <指令>`、`/tower off`、`/tower off <指令>` 与 `/tower ack` 不再重复校验，
因此会话中途关掉某一行之后，人仍然退得出去、指令也仍然转发得出去；`agent.spawn`、`mission.plan` 与
合并/预检各自保留自己的护栏。详见 [组件行与消息语言](docs/guide/quickstart.md#component-rows-runtime-preconditions-and-message-language)。

## 组件模型

本 bundle 采用 **强制 host 锚点 + 可单独启停的可选行**（#121）：`cordis.patch.yml` 插入顶层
`tower` group（挂载 Host 插件与强制的 `preset-tower-worker`），随后是可选组件 `tower-skills`、
`tower-batch`、`tower-import`、`tower-leases`、`tower-tests`、`tower-hmr`（随包关闭）与
`preset-tower-reviewer`。在插件页关闭某一行，只会移除该能力：其 `batch.*`、`lease.*`、`import.*`
或 `test.run` 方法从生成的 `tower.*` 绑定中消失，`tower_script` 与其余能力继续工作。

进入 Tower 模式与 `mission.plan` 前会校验必需的 preset。worker preset 是强制依赖；reviewer
preset 只在 `review.mode` 为 `required` 时必需，因此策略为 `off` 或 `optional` 时允许关闭
reviewer 行，策略为 `required` 时会以带解释的 `preset-missing` 锁定。`tower-tests` 关闭且
`gates.requireTests:true` 时同样拒绝。健康检查（`repo.doctor`）、锁恢复（`lock.*`）与合并门禁不是组件、也没有配置键：
任何配置都会注册它们（#122）。

原则 11（[PRINCIPLES.md](PRINCIPLES.md)）与
[ADR 0005](docs/adr/0005-component-surface.md) 要求：只有关闭后仍不破坏其余能力的 capability
才能成为组件；host、健康检查、恢复通道与合并门禁永远不是开关。审查策略是唯一的
三态配置控件（off/optional/required），不是组件行。逐键答案见生成的
[组件表面](docs/reference/component-surface.md)，由 `npm run docs:check:components` 强制。

## 配置

```yaml
- id: tower-host
  name: 'dsh-tower'
  config:
    section: '（可选，兼容别名）覆盖 Tower 模式系统提示文案'
    allowAgentControl: true   # 兼容别名；等价于 mode.allowAgentControl
    mode:
      allowAgentControl: true
      autoPauseGoal: true
      # denyTools 默认等于外部编排组件注册的全部工具（Agent Teams、goal、
      # todo、ralph、subagent、workflow）；显式列表会替换该默认值，
      # 仓库层配置只能在其上扩展
    review:
      mode: optional             # 一个三态控件：off、optional（默认）或 required
      maxRoundsPerReviewer: 5
    merge:
      timeoutMs: 900000
    worktrees:
      root: ''                 # 空 = <主检出父目录>/.dsh-tower-worktrees/<hash>
    spawn:
      workerPreset: tower-worker
      reviewerPreset: tower-reviewer
      maxDepth: 1
```

- 代码中 `mode.allowAgentControl` 默认 `true`；随包 `cordis.patch.yml` 也显式设为 `true`：模型可在用户意图/任务状态明确时自行进出，但必须给出理由；设为 `false` 时只有人类能切换。随包 patch 还默认开启 `mode.workspaceLock`（单活塔）和 `init.autoGitInit`（仅允许 Host 在非 Git 会话 cwd 经 `userQuestions` 征得人类明确同意后在那里执行 `git init` 与一次空初始提交），把 `send.interruptDefault` 固定为 `false`——普通 `agent.send` 不会抢占正在运行的收件人回合，确需打断时显式传 `preempt:true`（仅限塔）；并把 `spawn.staleMs` 设为 30s。`wake:true` 用于在用户明确要求时唤醒已停止的 subagent 并投递消息；目标无法恢复时返回 `agent-not-resumable`。
- `/tower base <branch>` 可设置会话级 init base 偏好；`/tower on` 会清除活跃 plan mode（`mode.planModePolicy:"refuse"` 则拒绝进入），保证 plan/tower 互斥；Tower 与 Ralph 循环同样按仓库互斥（`mode.ralphPolicy`，见 [ADR 0010](docs/adr/0010-tower-ralph-mutual-exclusion.md)）。
- 仓库级配置：在 `<git-common-dir>/dsh-tower/config.json`（通常是 `.git/dsh-tower/config.json`）放入同样的 JSON 结构，可覆盖 `review`/`merge`/`worktrees`/`spawn`；优先级为代码默认 < profile < 仓库配置 < 工具参数。`mode.*` 属于会话级，只在 profile 生效。模型路由方面仓库只能选择 `spawn.defaults.{worker,reviewer,survey}`（profile 定义的 `spawn.models` 别名或 `inherit`）；`spawn.models`、`followMain`、`rule` 与 `agentCanEditRule` 归 profile 所有，仓库设置它们会以 `config-invalid` 被拒绝。
- 所有键与默认值见 [docs/reference/config.md](docs/reference/config.md)；未知键（顶层与分组内）都会被拒绝，防止拼写错误静默失效。三种审查模式、插件页控件位置与单版本别名迁移见[安装、升级与迁移](docs/zh/guide/install-upgrade-migration.md)。工具错误码见 [docs/reference/errors.md](docs/reference/errors.md)。

## 工具（3 个：2 个核心 + 1 个可选）

最多 3 个工具：2 个核心 + 1 个可选。默认 profile 注册其中 2 个（`tower_script` 与 `tower_mode`）；可选 `tower-hmr` 行随包关闭，开启后追加直接工具 `tower_reload`。

3.0.0（ADR 0026）中，五种角色（tower、worker、reviewer、survey、survey-sandbox）都只拥有同一个 `tower_script` 工具；旧的 `tower_*` 模型工具与 `tower_wait` 全部移除，没有兼容别名。脚本内通过生成的 `tower.<resource>.<verb>({ ...camelCase })` 绑定调用 `repo`、`mission`、`agent`、`inbox`、`review`、`finding`、`verify`、`test`、`job`、`lock`、`rule`、`landing` 以及启用时的 `batch`、`lease`、`import`。

- **输入与预算。** `tower_script({ code, timeoutMs? })` 输入严格，没有 `repoRoot` 或任何仓库选择器。默认超时 60 秒、最大 120 秒；每个脚本最多 64 次 `tower.*` 调用；输出最多 12,000 字符 / 500 行；`code` 最多 12,000 字符 / 500 行；超限中断。脚本使用顶层 `await`，用 `return` 或 `inspect(...)` 输出；中间 payload 留在 VM 内。
- **隔离与宿主下限。** Tower 自有 VM 隔离 PTC 运行时只注入按角色生成的 `tower.*` 绑定，没有 Node API、`process`、`require`、`fetch`、文件系统或动态 import，也没有 sleep/poll/wait/subscribe。DSH `0.3.0-rc.2+` 与 `ctx.ptcRuntime` 是硬性下限；缺失时启动以 `host-unsupported` 失败、doctor 的 `ptc-runtime` 行失败并给出 remedy，绝不回退到旧工具。按 ADR 0026，这不是安全边界。
- **单一 ACL 矩阵。** 每个角色的 `tower.*` 代理与绑定只包含允许的方法；禁用或未知调用在任何处理器之前以稳定 `not-authorized` / `unknown-method` 失败。操作读取对所有角色开放；`job.list/job.get` 仅塔或 job 所有者；`lock.status`、`batch.status`、`lease.status`、`import.status` 仅塔。worker 拥有本职 mission 的 `update/requestWiden/complete`、`verify.run`、finding 写入、`agent.send`、`inbox.ack`，但 `mission.update` 内的 landing 编辑仅塔可用：worker 或 survey 角色尝试修改 landing 时在任何前置探测或写入之前得到 `not-authorized`；reviewer 拥有 `verify.run`、`review.submit`、finding 写入、`agent.send`、`inbox.ack`；survey 与 survey-sandbox 是独立角色但初始权限相同（不能编辑 landing）。`verify.record` 仅限 tower、所属 worker 与指派 reviewer 并校验所有权/指派。`agent.send preempt:true` 仅塔可用；管理/全局方法仅塔可用。
- **模型路由与规则编辑（ADR 0027，#359）。** profile 拥有命名模型池 `spawn.models`（`别名 → {provider, model, description?, reasoningEffort?, maxTokens?, fallback?}`）、按角色默认选择 `spawn.defaults.{worker,reviewer,survey}`（池别名或保留值 `inherit`）、`spawn.followMain`、`spawn.rule {enabled,text,requireApproval}` 与 `spawn.agentCanEditRule`（默认 false）。仓库配置只能选择 `spawn.defaults.{worker,reviewer,survey}`，不能定义模型、规则、followMain 或权限。`agent.spawn` 与 `agent.takeover` 接受可选的严格 `spawnModel` 别名（或 `inherit`）；其他方法以及 `mission.plan` 的任何任务项都不绑定模型。fallback 只是每个别名上的直接有序列表：去重、含主别名最多四个候选、绝不递归，并且只在 spawn 时模型解析/路由/预启动失败时触发；参数、ACL、域校验失败绝不触发，已启动的 child 永不被切换。每次 spawn 都把请求别名、来源（`default`/`override`/`fallback`）、经 Host 父选项合并后的实际生效 child provider/model/reasoningEffort/maxTokens（继承父 maxTokens、同路由继承父 effort、显式别名覆盖）、每次尝试与失败 code、结果记录到 roster 行、mission 的 `latestAssignment` 以及有界 activity；失败的 inherit 尝试持久化为合法 `inherited:true` 失败分配，原地续跑保留先前分配并在显式不同 `spawnModel` 未应用时追加 `modelWarning`，旧行读取为 `{known:false,status:"unknown"}`。Host `subagentModelSelection.allowedRoutes()` 在配置加载、仓库打开、doctor 与 spawn 时强制执行；已存在服务的启用选择无效或不可读时以 `model-selection-invalid` fail closed 并由 doctor 报告 fail，绝不变成不受限，只有有效的 disabled 设置或真正缺失的服务才不受限。Fallback 分类针对已安装 Host code 正向判定：已类型化的能力/校验/准入/续接/参数非路由失败端到端保留自身 code，绝不重试其他别名。`ctx.llm` 目录仅作提示，spawn 才是权威；绝不使用 Host `defaultModel`。当前别名、描述、reasoning effort 与启用的规则原文作为有界、易变的 `tower_script` 运行时上下文注入在稳定的方法 schema 之外，关闭插值；仅当 `spawn.followMain` 为 true 时标题才提及保留的 `inherit` 选项。`rule.set` 仍仅塔可用、只能改 `text`，受 `spawn.agentCanEditRule` 门控；`requireApproval` 为 true 时通过 `userQuestions` 收集人类批准，只通过 Host settings 持久化（`spawn.rule.text` 为 volatile），审批不可用/策略阻止/被拒绝时零写入拒绝，并追加结构化 Tower 审计活动。doctor 新增 `model-routing` 行；移除的 `spawn.workerModel`/`reviewerModel`/`surveyModel` 在加载/保存/spawn 时以显式迁移错误失败，点名 `spawn.models` + `spawn.defaults`。
- **返回契约与异步。** 读取返回结构化对象；动作返回 `{ ok, output, fields, detached? }`；业务/操作拒绝以 `ok:false` 返回而不抛出；参数、schema、ACL、未知方法与读取失败整段抛出。只有 `verify.run`、`test.run`、`mission.complete`、`mission.merge` 默认异步（持久 job 层），接受句柄为 `{ ok: true, detached: true, fields: { jobId } }`，`async:false` 为同步，通过 `job.list`/`job.get` 读取详情；接受前错误和异步路径业务拒绝不创建 job，接受后失败落在 job 与自动通知上。其余方法同步。`mission.accept`、`rule.set`、需要 #275 授权的 `repo.init` 与直接 `tower_mode` takeover 是显式同步人类门禁，缺失/拒绝审批返回 `approval-unavailable`/`approval-declined`。`inbox.list` 纯读取，`inbox.ack` 显式确认，未读仍阻塞完成。
- **生成参考与升级。** 完整 65 个方法、访问类别、角色、所有权、默认异步/人类门禁标记与严格 camelCase 输入见 [docs/reference/tower-script.generated.md](docs/reference/tower-script.generated.md)；策展指南见 [docs/reference/tools.md](docs/reference/tools.md)，旧工具到新方法的完整映射见[安装、升级与迁移](docs/zh/guide/install-upgrade-migration.md)。三个扩展槽位均已实现：M326 交付调度器与 plan-review 方法，M327 交付 Tower 自有 GitHub forge PR landing（#266，ADR 0020）——`landing.status/open/sync/land` 与 PR 模式的 `mission.merge`（仅塔可用的动作保持同步，没有专用 forge 工具）。branch landing 仍是默认，forge-by-default 关闭（`forge.provider: "none"`）；旧 `mission.land`/`mission.forgeStatus` 仍为保留的未知方法。完整说明见 [forge 参考](docs/zh/reference/forge.md)。
<!-- tower-surface-sync:start readme-zh-role-phase -->
**角色 × 阶段暴露（#164）。** 会话看到的工具是角色契约与宿主阶段的步时投影。Tower 模式关闭的塔会话只暴露 `tower_mode`（846 B）；模式开启但仓库尚无状态文件时加上 `tower_script`（1,564 B）；状态存在后暴露默认宿主准入的 2 个工具（1,564 B；即 `tower_mode` + `tower_script`，3.0 不再按角色专属旧工具做减法）。3 个工具 / 1,874 B 是全部可选行开启时的构建表面（默认关闭的 `tower-hmr` 行开启时多出直接工具 `tower_reload`），不是任何会话的基线。派生的角色 preset 不受阶段梯子影响，继续使用各自的显式 allow-list（worker 1 个塔工具，reviewer 1 个，survey/survey-sandbox 各 1 个）。允许集合每个模型步解析一次并冻结，所以被隐藏的工具与不存在的工具完全一样（`UNKNOWN_TOOL`）；门禁只做减法且失败时放开。逐 profile 的字节基线与门禁规则见[表面预算](docs/reference/surface-budget.md)，设计记录见 [ADR 0009](docs/adr/0009-role-phase-exposure.md)。
<!-- tower-surface-sync:end readme-zh-role-phase -->

## 安全与约束

- **门禁不全绿不合并。** 只读的 `tower.mission.preflight({ missionId })` 返回稳定 blocker code；存在 blocker 时 `tower.mission.merge` 拒绝合并。
- **审查绑定提交。** 策略为 `review.mode:required` 时，审查后分支 tip 变化会报 `tip-moved`，必须重新审查；`off` 会禁用 `review.submit`；`optional` 记录审查但从不阻塞合并。
- **scope 强制。** mission 只能修改其 scope glob 匹配的文件，越界会以 `out-of-scope` 阻止合并。
- **worktree 归属。** 脏工作树、运行中的 worker、已关闭 mission 的分支都会阻止合并或 teardown。
- **goal 隔离。** 进入 Tower 模式会暂停活跃 goal 并记录；退出不会自动恢复，需要你自行恢复。

表面计数（实时，由 `npm run docs:check` 校验）：3 个工具、60 个工具错误码、28 个进程内事件、83 个配置键、48 个稳定 blocker/failure code、12 个可见组件。默认塔 profile 注册其中 2 个工具（`tower_script` 与 `tower_mode`）。

五个子系统行默认关闭；`tower.repo.doctor()` 逐条显示「已关闭 + 开启方式」，同一张表在 [docs/reference/tools.md](docs/reference/tools.md)：

| 组件行 | 方法 / 工具 | 开启方式 |
|---|---|---|
| `tower-batch` | `batch.status/create/close/abandon` | 删除 `cordis.patch.yml` 中该行的 `disabled: true` 并重启 DSH |
| `tower-import` | `import.snapshot/map/status` | 同上 |
| `tower-leases` | `lease.status/acquire/release` | 同上 |
| `tower-tests` | `test.run` | 同上 |
| `tower-hmr` | 直接工具 `tower_reload` | 同上 |

稳定 blocker/failure code（含 gate 守卫、`no-check-evidence`、worker-stale、tests 门禁与 merge/rebase 操作失败码）——完整清单、触发条件与修复动作见 [docs/reference/blockers.md](docs/reference/blockers.md)。工具本身抛出的错误码见 [docs/reference/errors.md](docs/reference/errors.md)，事件见 [docs/reference/events.md](docs/reference/events.md)。

## 数据与外部服务

- **本地优先，可选 PR landing。** Tower 在 DSH 进程内本地运行：没有 Tower 运营的服务器，没有遥测，branch landing 不发起网络请求。Tower 唯一的出站网络路径是你显式配置的可选 PR landing（`forge.provider:"github"`）：它向配置的 git remote 推送，并经 Host credential seam 或 `gh` CLI 认证调用 GitHub。Tower 不自带 API key、不存储 token；模型凭据由 DSH 宿主持有。实验性原始 forge 插件仅由 doctor 报告、绝不静默禁用。
- **读写位置。** Tower 读写仓库的 `<git-common-dir>/dsh-tower/` 状态（missions、roster、reviews、findings、inbox、归档与仓库配置）、配置的 worktree 根目录（`worktrees.root`）下的 Git worktree，以及 `$DSH_HOME/tower-mode/modes.json` 中按会话保存的模式状态。
- **外部访问。** 模型调用与 Web 访问等出站请求由 DSH 宿主发起；启用可选 PR landing 时，Tower 自有 GitHub 适配器才会按配置向 git remote 推送并经 REST 或 `gh api` 调用 GitHub。安装 npm 包时由 npm 从 npm registry 下载依赖。

## 工作原理

mission 生命周期：`planned → active → completed → merged`（或 `blocked` / `paused` / `abandoned`）。状态位置：

| 路径 | 内容 |
|---|---|
| `.git/dsh-tower/state.json` | missions、roster、reviews、findings、inbox |
| `.git/dsh-tower/activity.jsonl` | 只追加的活动日志 |
| `<主检出父目录>/.dsh-tower-worktrees/<hash>/<missionId>` | 每个 mission 的 worktree |
| `$DSH_HOME/tower-mode/modes.json` | 每个 agent/session 的 Tower 模式状态 |

worker 与 reviewer 是使用内置 `tower-worker` preset 的普通 DSH 子代理；它们的工具被限制在 mission 允许面（文件系统、shell、Tower 协议工具），不包含 merge/spawn。

## 项目结构

| 路径 | 内容 |
|---|---|
| `package.json`、`cordis.patch.yml` | bundle 清单与 loader patch（强制 `tower` host group + 可选能力行） |
| `index.js`、`host/`、`adapters/`、`app/`、`domain/`、`ports/`、`tools/`、`worker.js` | Host 入口；`domain/` 纯核心；`ports/` 契约；`adapters/` 唯一 I/O；`app/` 用例；`host/` 组合根与会话胶水；`tools/` 每工具一个 handler；worker preset 策略 |
| `locale/`、`icon.svg` | 本地化与图标 |
| `tests/` | 纯函数、协议 e2e、插件级测试；可选的真实 Web 运行时脚本 |
| `client.js`、`client.*.js` | 根 `dsh-tower` 包的单一 Web Client 入口与内部 UI 分块（工具卡片、Tower·on 模式 chip、模式感知的 denied 行、dock 摘要、临时 overlay 状态条、原生会话面板 Tower 区段）；由 `ui.enabled`（默认 `true`）整体开关，无独立包/bundle 行；`ui-bundle/README.md` 保留维护者架构记录 |
| `.github/workflows/test.yml` | CI：Ubuntu 上 Node 22/24 与 Windows 上 Node 22 的离线套件、release 与覆盖率检查、Node 24 挂载 smoke 与种子失败 fixtures（固定 host 要求 Node >=24.9） |

## 开发与测试

```bash
npm test        # node --test tests/*.test.mjs
```

热重载开发：`npm run dev:hmr` 把本仓库加入当前 profile 的 HMR watch root（需重启 DSH 一次），之后编辑 `host/`、`adapters/`、`app/`、`domain/` 代码可用 `/tower reload` 或自动 watch 生效；详见 [docs/guide/hot-reload.md](docs/guide/hot-reload.md)。

离线套件不需要 DSH 进程，只在系统临时目录创建一次性 Git 仓库。隔离 Web 运行时检查、模型驱动验收和会话诊断脚本见 `tests/README.md`。

## CI 证明了什么

每次 push 与 PR 都运行同一组 job；每个 job 对应一条可检查的声明，而不是一句 README 承诺。

| Job | 声明 | 证据 |
|---|---|---|
| `test (24.9)`、`test (25)`（Ubuntu） | canonical 支持运行时 leg：每条 leg 只运行一次 `npm run check`——离线套件、文档一致性、生成文档、发布文件清单、架构、类型、支持清单、workflow 契约与 domain 纯度全部成立 | `npm run check` |
| `test (24.9, windows)`（`windows-latest`，必需检查） | 同一套 canonical `npm run check` 在真实 Windows 文件系统上成立；路径大小写、`pwsh` shell、rename/unlink 重试都不是只在 Linux 上被假设 | `npm run check` |
| `test (24.9)` 的 `Coverage (Node 24.9)` 步骤 | 覆盖率在 CI 中真实测量（只报告，不设阈值、不加徽章） | `npm run test:coverage` |
| `test (24.9)` 的 `Release check`（Node 24.9）步骤 | tag 是一种声明：tag 是 annotated tag 对象、其 commit 在 HEAD 历史中、工作树干净、版本已越过上一个版本 tag、CHANGELOG 带有该版本的发布内容、支持清单一致 | `npm run release:check` |
| `publish` 的 `prepublishOnly` 钩子（本地，`npm publish` 自动运行） | 发布前重跑同一套 release 断言，加上支持清单、生成文档与发布文件清单；只读、离线、不写工作树 | `npm run release:prepublish` |
| `mount`（Node 24.9） | 打出的 tarball 经 plugin CLI 装进一次性 profile 后，真实 loader 挂载并注册了 bundle 声称的表面 | `npm run smoke:mount` |
| `mount-fixtures`（Node 24.9，非必需检查） | mount smoke 仍会因正确的种子失败而变红（改名一个工具 id、删除 skills 段），三次运行共用一次缓存的 host 安装 | `node scripts/mount-smoke/fixtures.mjs --host-dir <缓存的 host>` |
| `live (<固定 host 版本>)`（nightly/手动，非必需检查） | 浏览器 live suite 在固定 host 版本矩阵上仍能驱动真实 Web 运行时；push/PR 只做无浏览器的环境与解析检查 | nightly 跑 `node tests/live/run.cjs --script nightly`；push 跑 `node tests/live/run.cjs --check` |

canonical 三条 leg 在 job 内用 `matrix.label` 固定各自的 context 字符串：`test (24.9)`、`test (25)` 与 `test (24.9, windows)`，名字逐字节不变；把 `os` 直接塞进 matrix 会把它们改名成 `test (24.9, ubuntu-latest)`，保护规则将永远等不到该 context，所以矩阵用显式 `include` + `label`。`main` 在 `strict` 保护下有四条必需 context：`mount`、`test (24.9)`、`test (25)`、`test (24.9, windows)`。两步切换已经完成：三条 legacy `test (22)` 风格的 context 已移除，冻结的 legacy job 已删除。Windows leg 运行完整的 `npm run check`（无浏览器、无 live suite、无 release/coverage），与 Ubuntu leg 并行，不延长关键路径。切换过程、校验命令与回滚方式见 [docs/operations/ci.md](docs/operations/ci.md)。

live suite 需要下载浏览器并真实启动 host，因此移出 push/PR，改为 nightly `schedule`（另支持 `workflow_dispatch`），在固定 host 版本矩阵上运行；它的输出第一行打印解析后的 `DSH_HOME` 与 host 版本。push 上只保留 `--check`（环境 + Playwright 解析，无浏览器）。Playwright 由 `tests/live/package-lock.json` 固定，root 的 `npm ci` 不下载浏览器。

`tests/platform.test.mjs` 用注入的 `platform`/`rename`/`unlink` 在任意 OS 上同时断言 win32 与 POSIX 两条分支；唯一需要真实 Windows 的“rename 覆盖被打开的目标文件”用例在 Linux 上以 `# SKIP` 计入 TAP（`tests 11`、`skipped 1`），而不是静默消失。macOS 不单设 runner：它与 Linux 走同一条 POSIX 分支，这是 #86 的非目标。

`mount` 断言一次性 profile 的**已加载表面**，而不是 `cordis.patch.yml` 的文本：随包默认 profile 恰好加载 2 个直接 tower 工具——唯一编排入口 `tower_script` 与直接工具 `tower_mode`；可选的直接 `tower_reload` 属于随包关闭的 `tower-hmr` 行，所有可选行开启时构建表面为 3 个工具。旧的 `tools/*.js` 模块是 facade 内部处理器，不再作为工具加载。smoke 同时断言 3 个内置 skill、四个内置 preset（`tower-worker`、`tower-reviewer`、`tower-survey`、`tower-survey-sandbox`）及其不同标签、`/tower` 命令、一个顶层 `tower` host group 以及可选的顶层能力行（`tower-hmr` 随包关闭）。它不调用模型、不打开浏览器。在维护者的 Windows 机器上实测：host 冷装（含安装）约 100 秒，host 已缓存约 85 秒；CI 中该步骤上限为 3 分钟（`timeout-minutes: 3`），`mount` job 上限 5 分钟。红叉会打印解析后的 profile 路径、host build、已加载计数与每一条未满足的声明。

host build 固定在 `scripts/mount-smoke/host.json`；`scripts/support.json` 记录公开支持基线，`npm run support:check` 保证 package engines、host pin、live 矩阵与 `COMPATIBILITY.md` 最新行一致，单元测试再保证该行与 pin 相等，发布时不再各写一遍。`npm run smoke:fixtures` 用两种种子失败（改名一个工具 id、删除 skills 段）证明 smoke 会以正确原因变红；CI 中它作为非必需的 `mount-fixtures` job 运行，control 与两个种子通过 `--host-dir` 共用一次缓存的 host 安装（本机热跑约 2 分钟）。

## 文档

- [docs/README.md](docs/README.md) — 文档索引（新用户 / 运维 / 维护者三条阅读路径）
- [中文文档](docs/zh/README.md) · [快速开始](docs/guide/quickstart.md) · [何时使用 Tower](docs/guide/scenarios-and-philosophy.md) · [安装、升级与迁移](docs/guide/install-upgrade-migration.md)
- [工具参考](docs/reference/tools.md) · [配置参考](docs/reference/config.md) · [blocker 与失败码](docs/reference/blockers.md) · [错误码](docs/reference/errors.md) · [事件](docs/reference/events.md) · [测试准入](docs/reference/testing.md) · [批次/租约/旧版](docs/reference/operations.md) · [Doctor](docs/reference/doctor.md) · [热重载](docs/guide/hot-reload.md)
- [DSH Go 原生界面（只读）](docs/reference/dsh-go.md) — 清单、可选 `dshGo` 桥接与只读状态条/概览面板（真实 DSH Go 渲染尚待验证）
- [架构与状态机](docs/architecture/overview.md) · [运维 runbook](docs/operations/runbook.md) · [安全模型](docs/operations/security.md)
- [FAQ](docs/faq.md) · [示例](docs/examples/first-mission.md)

## 常见问题

- **安装/更新后插件不出现。** Host 插件在 DSH 启动时加载，请重启 DSH；并确认安装目标指向本仓库根目录（含 `package.json` 与 `cordis.patch.yml` 的那一层），而不是子目录。
- **`tower_mode` 写操作不可用。** 配置中被设为 `allowAgentControl:false`；改回 `true` 并重启（读取模式不受影响）。
- **合并被阻止。** 运行 `tower.mission.preflight({ missionId })`（在 `tower_script` 内）查看 blocker code；`stale-base` 表示先执行 `tower.mission.rebase`。
- **基线前进后分支过期。** 在 `tower_script` 内调用 `tower.mission.rebase` 在 worktree 内完成 rebase；干净且无冲突的 rebase 可免去上一轮审查的重审。
- **合并提交已经存在，但 `tower.mission.merge` 报了失败。** 重新执行 `tower.mission.merge` 即可：它会检测已落地的合并提交（或分支已包含在 base 中）并记录为 reconciled，不会重复合并。
- **仓库的 `pre-merge-commit` 钩子很慢。** 合并超时默认 15 分钟，可按次通过 `tower.mission.merge({ missionId, timeoutMs: 900000, async:false })` 调大；钩子输出缓冲上限 64 MB。钩子失败返回 `merge-hook-failed`（超时带 `timeout: true`），并保持仓库干净以便重试。

## 贡献

欢迎 issue 与 pull request。提交 PR 前请先运行 `npm test`，细节见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全相关问题请不要在公开 issue 里贴利用细节，先开一个最小化 issue 申请私下渠道。

## 致谢

- **Kimi Code（Moonshot AI）**：Tower 模式的整体概念——明确的会话级模式开关、每个 mission 独立 Git worktree、审查门禁合并协议——灵感来自 Kimi Code 的实验性 Tower 模式（[官网](https://www.kimi.com/code)、[源码](https://github.com/MoonshotAI/kimi-code)）。本项目在 DeepSeek Harness 的服务之上重新实现这些想法，不包含 Kimi Code 源码，也与 Moonshot AI 无隶属关系。
- **DeepSeek Harness**：本插件构建所依赖的插件、工具、会话与子代理 API。

## License

MIT © Loui Finn

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
