# dsh-tower 中文文档

[English docs](../README.md) | **简体中文**

英文文档是权威来源；本页是中文翻译入口。英文文档位于 [docs/](../README.md)，仓库主页见
[README.md](../../README.md)。

## 能力概览

> 当前版本的能力入口是 3.0 的 `tower_script` facade；以下能力都通过 `tower_script` 内严格 camelCase 的生成 `tower.<resource>.<verb>({ ... })` 方法调用，只有 `tower_mode` 与可选的 `tower_reload` 是直接工具。

- **自动清理（下一个支持候选 `3.0.0-rc.4` 默认开启）**：见[自动清理](guide/automatic-cleanup.md)。真实状态提交或首次成功授权的变更操作武装 250 ms 去抖、单飞且有界重跑的每仓库清理，回收有证据的已合并主工作树/缺失记录（A/B）、已结束 survey sandbox（C）、非活跃 review checkout（D）与空/已登记链接遗留壳（F）；默认保留 abandoned A/B/D，E 只作 advisory，G/H/I 不自动删除。五键 `worktrees.autoCleanup.*`、只读 `tower.repo.cleanup({})`、失败恢复与升级保留步骤详见该指南与[配置参考](reference/config.md)。

- **自主 DAG 调度与计划审查（默认启用调度器 / 默认关闭计划自动审查）**：[调度器与计划自动审查](reference/scheduler.md)（`tower_script` 内的 `tower.mission.planDag`、`tower.mission.hotEdit`、`tower.mission.schedulerStatus`、`tower.mission.pauseScheduler`/`resumeScheduler`、`tower.mission.requestPlanReview` 与人类门禁 `tower.mission.revisePlan`；无专用工具、无等待/轮询表面）。
- **只读健康检查**：[Doctor](reference/doctor.md)（在 `tower_script` 内调用 `tower.repo.doctor({})`）检查 git、state、配置、preset、
  workspace 锁、roster、worktree 归属、测试策略与租约，不写任何状态。
- **测试发现与完成证据**：[测试、发现与证据](reference/testing.md)。仓库可在
  `package.json.tower.testDiscovery` 声明发现命令；回执可由 `tower.mission.complete` 的自动发现记录或由
  `tower.test.run({ missionId })` 按需运行并写入完成证据（受测试门禁约束），
  `gates.requireTests` 可要求针对当前 mission 分支 tip 的通过回执（与审查门禁独立）。
- **证据批次、咨询式租约、旧版导入**：[批次、租约与旧版导入](reference/operations.md)
  （在 `tower_script` 内分别调用 `tower.batch.*`、`tower.lease.*`、`tower.import.*` facade 方法，例如
  `tower.batch.create({...})`、`tower.lease.acquire({...})`、`tower.import.snapshot({ sourcePath })`；可选的直接
  `tower_reload` 仍只随 `tower-hmr` 行注册）。
- **workspace 锁与计划模式**：`mode.workspaceLock` 限制每个仓库同时只有一个 Tower 会话，
  `mode.workspaceLockScope:"mutations"` 对只读工具跳过锁；`mode.planModePolicy` 控制进入 Tower
  时如何处理活跃的 plan mode。
- **可观察性**：成功的工具调用发出进程内 [Tower 事件](reference/events.md)；稳定
  [工具错误码](reference/errors.md) 与 [blocker code](reference/blockers.md) 可被程序匹配。
- **工具面**：3.0.0 最多 3 个工具（唯一模型入口 `tower_script`，直接工具 `tower_mode` 与可选的 `tower_reload`），旧工具全部移除；详见
  [工具参考](reference/tools.md)。

## 选择阅读路径

| 你是 | 从这里开始 |
|---|---|
| 新用户 | [什么时候用 Tower](guide/scenarios-and-philosophy.md) → [快速开始](guide/quickstart.md) → [工具参考](reference/tools.md) → [第一个 mission 示例（英文）](../examples/first-mission.md) |
| 正在选择工作流 | [Tower 与 Agent Teams、Ralph、Workflow、普通并行子代理的区别](guide/scenarios-and-philosophy.md) |
| 运维 | [运维 runbook（英文）](../operations/runbook.md) → [blocker 与失败码](reference/blockers.md) → [错误码](reference/errors.md) → [事件](reference/events.md) → [Doctor](reference/doctor.md) → [测试](reference/testing.md) → [批次/租约/旧版](reference/operations.md) → [安全模型](operations/security.md) |
| 维护者 | [架构与状态机（英文）](../architecture/overview.md) → [配置参考](reference/config.md) → [热重载](guide/hot-reload.md) → [发布检查清单（英文）](../guide/release.md) → [看板查询（英文）](../board.md) → [贡献指南](../../CONTRIBUTING.md) |

参考页是当前发行版的权威说明；CI 中的 `npm run docs:check` 会校验文档与实现一致（包括中文页）。

## 全部中文页面

- [快速开始](guide/quickstart.md)
- [什么时候用 Tower，与 Agent Teams / Ralph / Workflow / 并行子代理的区别](guide/scenarios-and-philosophy.md)
- [安装、升级与迁移](guide/install-upgrade-migration.md)
- [自动清理：默认开启、五类边界、配置与升级保留步骤](guide/automatic-cleanup.md)
- [热重载（开发）](guide/hot-reload.md)
- [工具参考](reference/tools.md)
- [配置参考](reference/config.md)
- [自主 mission-DAG 调度器与计划自动审查](reference/scheduler.md)
- [blocker 与失败码](reference/blockers.md)
- [工具错误码](reference/errors.md)
- [Tower 事件](reference/events.md)
- [测试、发现与证据](reference/testing.md)
- [批次、租约与旧版导入](reference/operations.md)
- [Doctor](reference/doctor.md)
- [FAQ](faq.md)
- [DSH Go 原生只读界面](reference/dsh-go.md)
- [安全模型](operations/security.md)

以下页面目前只有英文版：[架构与状态机](../architecture/overview.md)、
[运维 runbook](../operations/runbook.md)、[示例：第一个 mission](../examples/first-mission.md)、
[发布检查清单](../guide/release.md)、[看板查询](../board.md)。

## 语言 / Language

- [English docs](../README.md)
- **中文文档**（本页）
- [仓库主页 README（中文）](../../README.md) · [English README](../../README.en.md)
