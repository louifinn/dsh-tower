# 快速开始

前提：DSH **`0.3.0-rc.2+` 且提供 `ctx.ptcRuntime`**（已验证 `0.3.0-rc.4`）、Node.js 24.9+、Git。安装 `dsh-tower` 后重启 DSH（见[安装与升级](install-upgrade-migration.md)）。缺少 `ctx.ptcRuntime` 时启动报 `host-unsupported`，doctor 的 `ptc-runtime` 行失败并给出升级 remedy；没有旧工具回退。

请在仓库根目录（拥有 `<git-common-dir>/dsh-tower/state.json` 的主 checkout）启动 DSH。会话 cwd 是唯一仓库身份：子目录、作为主会话的 linked worktree、外来仓库、损坏 `.git` 或任何 `repoRoot` 输入都会以 `invalid-argument`/`repo-invalid` 拒绝。派生的 worker/reviewer 可在共享父仓库 common dir 的 mission worktree 中运行。

模型可见的编排面只有一个 **`tower_script({ code, timeoutMs? })`**，外加仅塔可用的直接工具 `tower_mode` 与可选 `tower_reload`。脚本内全局 `tower` 提供按资源分组的生成异步方法，每个方法只接受一个严格 camelCase 对象。中间 payload 留在隔离 VM 内，只有 `inspect`/`return` 输出、结果与自动通知进入上下文。VM 没有 Node API、`fetch`、sleep、poll、wait、subscribe。预算：每脚本最多 64 次 `tower.*` 调用，默认 60 秒、最大 120 秒，输出最多 12,000 字符 / 500 行，`code` 最多 12,000 字符 / 500 行，超限中断。

## 1. 进入 Tower 模式

```text
/tower
```

`/tower on` 进入或保持；`/tower off` 退出；`/tower on|off <指令>` 同时转发指令；`/tower reload` 让 DSH HMR 重载插件；`/tower tasks` 与 `/tasks` 显示只读 roster 面板。直接工具 `tower_mode` 省略 `active` 为读取，`active:true/false` 进入/退出，`active:"takeover", reason, authorization` 在人类批准后请求接管所有权。

## 2. 初始化与计划

```js
// tower_script({ code: `...` })：顶层 await，可 return 或 inspect(...)
inspect(await tower.repo.init({})) // 仅初始化会话 cwd，记录 base 分支
inspect(await tower.mission.plan({
  missions: [{ title: "Feature A", scope: ["src/a/**"], tasks: ["implement the feature", "commit the change"], kind: "build" }],
}))
```

`repo.init` 没有仓库选择器。非 Git cwd 只有在 `init.autoGitInit` 开启并经 Host `userQuestions` 对话框获得真人批准后才能初始化（展示规范化 cwd、现有文件数、既有文件保持未跟踪；随后执行 `git init`、一次空提交并由 facade 的 `repo.init` 完成）。拒绝/取消/无回答返回 `approval-declined` 且零副作用；没有通道返回 `approval-unavailable`。获批回答以稳定 id 记录一次 `human.answer`；重试折叠待决授权而不再次询问。`tower.repo.adopt({})` 与 HOST 目录对账；`tower.repo.doctor({})` 是只读健康报告。

## 3. 运行 worker

```js
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
```

调用在记录激活后立即返回，不等待。worker 同样只有 `tower_script`，但只生成其角色允许的 `tower.*` 绑定（本职 mission 的 `mission.update`/`requestWiden`/`complete`、`verify.run`、`verify.record`、finding 写入、`agent.send`、`inbox.list`/`ack` 与操作读取）。它在 mission worktree 中实现并提交，用 `tower.mission.update({ missionId, taskDone, note? })` 更新任务，用纯读取 `tower.inbox.list({})` 读邮件、`tower.inbox.ack({})` 显式确认，最后在脚本内调用 `tower.mission.complete({ missionId, report, checks })`。完成默认异步 job（`async:false` 同步）。用 `tower.agent.roster({})` 或 `tower.agent.get({ agent: "<name>" })` 观察；不要循环轮询，结算与状态变化通过自动通知送达。

## 4. 可选：审查

审查策略是单个三态控件 `review.mode`：`off`、`optional`（默认）、`required`。设为 `required` 时必须有绑定分支 tip 的 clean 结论才能合并。

```js
inspect(await tower.agent.spawn({ missionId: "M1", role: "reviewer" }))
```

reviewer 的绑定包括 `tower.mission.diff({ missionId })`、`tower.verify.run({ missionId, checks })`、`tower.review.submit({...})`、`tower.finding.*`、`tower.agent.send({...})`、`tower.inbox.*` 与操作读取。提交一次结论：

```js
inspect(await tower.review.submit({
  missionId: "M1",
  status: "clean",              // 或 "p1-Nitems" / "p2-Nitems"
  merge: "merge",               // 或 "fix-then-merge" / "hold"
  findings: [],                 // 非 clean 时为结构化 [{ severity, file?, line?, requirement, note? }]
  checks: ["tests pass", "diff reviewed"],
  decision: "为何 diff 支持该结论。",
}))
```

`review.submit` 可用可选 `request:{ scope, reason, allowMissingScope? }` 与结论原子提交扩界请求。非阻塞观察写入 `notes`（≤10 条，每条 ≤400 字符），tower 之后用 `tower.mission.foldNotes({ missionId })` 折叠。越界问题写入上报 finding 账本：`tower.finding.report({ type, title, summary, details, suggestedFix })`。

## 5. 门禁、合并与清理

```js
inspect(await tower.mission.preflight({ missionId: "M1" })) // 只读门禁摘要与有序 blocker 计划
const job = await tower.mission.merge({ missionId: "M1" })    // { ok:true, detached:true, fields:{jobId} }
const record = await tower.job.get({ jobId: job.fields.jobId }) // 也可结束回合，由自动通知唤醒
inspect(await tower.repo.teardown({}))                         // 仅清理符合条件的已合并/放弃 worktree
```

只有 `verify.run`、`test.run`、`mission.complete`、`mission.merge` 默认异步，传 `async:false` 得同步结果；其余方法同步且拒绝 `async`。`job.list({ status?, kind?, missionId?, limit?, offset? })` 分页摘要，`job.get({ jobId })` 返回有界记录。业务/门禁拒绝返回 `{ ok:false, output, fields }`；参数/schema/ACL/未知方法错误整段抛出。`tower.lock.status({})` 与 `tower.repo.doctor({})` 仅塔可用；`tower.lock.clearStale({ confirm: "CLEAR_STALE_LOCK" })` / `tower.lock.clearWorkspace({ confirm: "CLEAR_WORKSPACE_LOCK" })` 是显式恢复动作。

## 如果失败

- **合并被阻止：** 读取 `tower.mission.preflight({ missionId })` 的稳定 blocker code；`stale-base` 先运行 `tower.mission.rebase({ missionId })`。
- **异步 job 失败或被拒：** `tower.job.get({ jobId })` 显示结算错误；提交时的业务拒绝返回 `ok:false` 且不创建 job；接受后的失败绝不抛回已返回 `detached:true` 的脚本。
- **输出或超时中断：** 脚本在 64 次 `tower.*` 调用、默认 60 s / 最大 120 s、12,000 输出字符 / 500 行或过大 `code` 时停止；保持脚本精简，只打印提炼结果。
- **worker/reviewer/survey 调用塔专用方法：** 整段 `not-authorized`，禁用方法不存在于其绑定；未知或组件关闭的方法为 `unknown-method`。
- **agent 卡住：** `tower.agent.interrupt({ agentId?, to?, reason? })` 是仅塔可用的生命周期停止。`tower.agent.send({ to, subject, body, preempt:true })` 是仅塔可用的投递抢占，绝不停止 agent 或写 roster `interrupted`；`wake:true` 在需要时恢复已停止的收件人。
- **缺少宿主 PTC 运行时：** 升级 DSH 到 `0.3.0-rc.2+` 并组合 `ctx.ptcRuntime`，重启后用 `tower.repo.doctor({ compact:true })` 检查 `ptc-runtime` 行；不要删除 Tower 状态作为诊断捷径。

## 可选：仓库级配置

在 `<git-common-dir>/dsh-tower/config.json` 放入 `review`/`merge`/`worktrees`/`spawn` 的 JSON 覆盖；优先级为默认 < profile < 仓库 < 逐调用参数。`mode.*` 属 profile/会话层。所有键见 [config.generated.md](../../reference/config.generated.md) 与 [config.md](../../zh/reference/config.md)。

**模型池与逐次选择（ADR 0027）。** profile 拥有 `spawn.models`：别名 → `{ provider, model, description?, reasoningEffort?, maxTokens?, fallback?: [别名...] }`，以及 `spawn.defaults.{worker,reviewer,survey}`（已定义别名或保留的 `inherit`）、`spawn.followMain`（默认 false）、`spawn.rule`/`spawn.agentCanEditRule`。worker/survey 省略默认值时继承父会话；reviewer 省略时继承塔/当前模型。仓库配置只能选择 `spawn.defaults.{worker,reviewer,survey}`，不能定义模型、规则、followMain 或权限。仅在 `tower.agent.spawn({ missionId, spawnModel })` 或 `tower.agent.takeover({ ... })` 上传入可选驼峰 `spawnModel`（别名或 `inherit`）；其他方法或计划中的 mission 都不接受它。fallback 是每个别名的直接有序列表，去重且含主别名最多四个候选，绝不递归，只在 child 启动前的模型/路由/预启动失败时推进；已启动 child 永不被切换。最终错误列出每次尝试（多次尝试为 `model-fallback-exhausted`）。roster/mission 的 `modelAssignment`/`latestAssignment` 与 activity 记录请求别名、来源、经 Host 父选项合并后的实际生效 child 路由/reasoningEffort/maxTokens、尝试与结果；失败的 inherit 尝试持久化为合法的 inherited 失败分配，旧行读取为 unknown。Host 启用子代理模型选择且允许列表非空时，每个池路由都必须位于 `allowedRoutes()` 内；启用但无效的设置（rc.4 对空/格式错误/重复 `allowedModels` 抛 `INVALID_MODEL_SELECTION_SETTINGS`）在加载/打开/spawn 与 doctor 以 `model-selection-invalid` fail closed。`ctx.llm` 目录仅作提示，绝不使用 Host `defaultModel`。`UNSUPPORTED_CAPABILITY` 等已类型化的 Host 能力/校验/准入失败保留自身 code，绝不推进 fallback，也绝不被改写为模型路由失败。原地续跑永不切换模型；显式不同的 `spawnModel` 返回 `modelWarning` 回执并保留先前分配。doctor 的 `model-routing` 行把无效池、已移除的 2.x 键（`spawn.workerModel`/`spawn.reviewerModel`/`spawn.surveyModel`，现在加载/保存/spawn 时以点名 `spawn.models` + `spawn.defaults` 的显式迁移错误失败）、允许路由违规以及无效 Host 选择报告为 fail。

**操作规则。** `spawn.rule { enabled, text, requireApproval }` 与 `spawn.agentCanEditRule`（默认 false）归 profile 所有：启用时其文本原文注入 `tower_script` 运行时上下文（有界、关闭插值、下一次请求看到易变更新）。只有塔在 `agentCanEditRule:true` 时可调用 `tower.rule.set({ text })`，只能改 `text`，默认通过 `userQuestions` 需要人类批准，审批不可用/被阻止时零写入拒绝，仅通过 Host settings 持久化，并由 Tower 记录审计活动。

## 可选：finding

`tower.finding.report({ type, title, summary, details, suggestedFix, missionId?, severity?, location? })` 上报；`tower.finding.list({ id?, status?, type?, severity?, missionId?, resolvedBy?, open?, limit?, compact?, full? })` 列表/读取；`tower.finding.update({ id, status?, note?, fixCommit?, resolvedBy? })` 在 `open → triaged → fixed`/`wontfix` 间流转。mission 审查轮次里的 review finding 用 `tower.mission.findings({ missionId })` 读取。

## 组件行、运行前提与消息语言

可选行是唯一能力开关：`tower-batch` 拥有 `batch.status/create/close/abandon`；`tower-leases` 拥有 `lease.status/acquire/release`；`tower-import` 拥有 `import.snapshot/map/status`；`tower-tests` 拥有 `test.run`；`tower-hmr` 拥有直接工具 `tower_reload`。关闭一行会从所有角色的生成绑定中移除这些方法（调用为 `unknown-method`），`tower_script` 与其余能力继续工作。强制 Host 插件、`tower_mode`、健康检查（`repo.doctor`）、锁恢复与合并门禁永不关闭。

进入模式与 `mission.plan` 会预先校验 preset：worker preset 强制；reviewer preset 仅在 `review.mode:required` 时强制；`tower-tests` 关闭且 `gates.requireTests:true` 时同样以可操作错误拒绝。`tower.repo.doctor({ compact:true })` 逐条列出已关闭组件行与开启步骤。

工具结果与错误使用稳定 `[tower:<code>]` 前缀；脚本绑定 reject 的 Error 带 `.code`（如 `not-authorized`、`unknown-method`、`invalid-argument`）。消息按用户 profile 语言本地化；code 与 JSON 字段名保持稳定英文。

## 可选：通过 pull request 落地（ADR 0020）

branch landing 仍是默认；PR landing 在配置前关闭，绝不自动选择。

1. 添加 GitHub remote（`git remote add origin https://github.com/<owner>/<repo>.git` 或 SSH URL），在 profile 或仓库 `dsh-tower/config.json` 配置 `forge.provider:"github"`、`forge.remote:"origin"`、`landing.mergeMethod`（`merge`/`squash`/`rebase`），可选 `landing.default:"pr"`。**绝不要把 token 写进 Tower 配置。** 每次调用适配器先通过可选 Host `credentials` 服务（`ctx.get('credentials')`）尝试 `resolve('GITHUB_TOKEN')`；若该服务的 `resolve` 抛出，则以 `unauthenticated` 立即失败关闭，绝不回退。若未返回非空 token 值（或服务缺席/不可读），读取 Host 进程的 `process.env.GITHUB_TOKEN`；仍为空时使用 `gh` CLI 自己的已认证会话（`gh auth status`/`gh api`）。
2. 规划时指定 `landing:"pr"`（或依赖仓库 `landing.default:"pr"`）。纯 forge 的规划拒绝在 provider、remote、凭据/认证、适配器或 Tower review gate 缺失时抛出 `forge-unavailable`——不创建 mission，也不替换为 branch 模式；若计划还包含非 forge 问题，聚合错误保持 `invalid-argument`，但 forge 问题行及其 class 仍保留在 `details.problems` 中。`landing` 仅塔可修改（worker/survey 在任何前置探测前得到 `not-authorized`），且只能在 mission 为 `planned`、`paused`、`blocked` 且尚无 PR/intent 时修改。构建 mission 的 PR 模式即使 `review.mode:optional` 也始终要求 Tower review gate；artifact 使用绑定 head 的 acceptance。
3. 在 `tower_script` 中：

```js
const open = await tower.landing.open({ missionId: "M1" })     // push 分支，幂等查找/创建唯一 PR
inspect(open.fields.pr)                                        // {provider,repo,number,url,headSha,baseRef}
inspect(await tower.landing.status({ missionId: "M1" }))       // 纯读取：head/checks/stale/origin/intent
const land = await tower.landing.land({ missionId: "M1" })     // 共享门禁 + head-SHA 保护的 provider 合并（同步）
// 或：const handle = await tower.mission.merge({ missionId: "M1" })  // PR 模式复用持久 merge job（默认异步）
inspect(await tower.landing.sync({ missionId: "M1" }))         // 刷新 checks/head；对账外部合并/关闭/stale
```

`landing.open`、`landing.sync`、`landing.land` 是仅塔可用的同步动作；`landing.status` 所有角色可读。blocker 使用五个显式分类并带 remedy：`unauthenticated`、`unreachable`、`stale-head`（同时列出 accepted 与 landed SHA）、`protected`（分支保护/必需检查）、`method-not-allowed`；`pr-closed` 如实记录未合并即关闭，绝不伪造 merged。外部或人工合并的 PR 对账为 `merged`，记录 `landingOrigin:"pr-external"` 与 provider commit，绝不双重合并。squash/rebase 不在本地重排：Tower 把 provider 返回的 landed commit 记录为 `mergedCommit`。状态字段、事件（`tower.mission.pr-opened`/`pr-merged`/`pr-stale`/`pr-closed`）、doctor 与边界详见 [forge.md](../reference/forge.md)。
