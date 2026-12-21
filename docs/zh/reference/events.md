# Tower 事件

[English](../../reference/events.md) | **简体中文**

Tower 在工具成功调用（变更与只读）后发出进程内 Cordis 事件，其他插件因此可以观察仓库，而不必轮询。
本版本发出 28 个进程内事件：5 个稳定 mission 领域事件、2 个稳定 plan 领域事件和 21 个工具形别名。事件**不会**通过网络发送，也不包含遥测。

```js
ctx.on('tower/merge', (payload) => {
  // payload.tool, payload.repoRoot (resolved from the session cwd), payload.value (the tool's JSON result)
})
```

| 事件 | 触发时机 |
|---|---|
| `tower/init` | `tower.repo.init` 创建/重新锚定 state 或对账 roster 之后（`value.op`） |
| `tower/plan` | `tower.mission.plan` 创建 mission 之后 |
| `tower/mission` | `tower.mission.update` 修改单个 mission 之后 |
| `tower/spawn` | `tower.agent.spawn` 记录 worker/reviewer 之后 |
| `tower/complete` | `tower.mission.complete` 记录完成报告之后 |
| `tower/review` | `tower.review.submit` 记录审查结论之后 |
| `tower/merge` | `tower.mission.merge` 返回之后（包括门禁失败；检查 `value.ok`） |
| `tower/rebase` | `tower.mission.rebase` 返回之后 |
| `tower/teardown` | `tower.repo.teardown` 移除 worktree 之后 |
| `tower/finding` | `tower.finding.*` 报告、列出或更新 finding 之后 |
| `tower/send` | `tower.agent.send` 持久化消息之后 |
| `tower/inbox` | `tower.inbox.list` 确认消息之后 |
| `tower/interrupt` | `tower.agent.interrupt` 停止运行中的 agent 之后 |
| `tower/inspect` | `tower_script operational read` 渲染只读视图之后（`value.view`） |
| `tower/recover` | `tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace` 查看或清理 stale state 锁之后 |
| `tower/test` | `tower.test.run` 运行测试发现之后 |
| `tower/batch` | `tower.batch.*` 创建、查看或关闭 batch 之后 |
| `tower/resource` | `tower.lease.*` 获取/释放/查看租约之后 |
| `tower/import` | `tower.import.*` 保存旧版快照或映射旧 id 之后 |
| `tower/mode` | `tower_mode` 读取、进入、退出或接管会话模式之后（`value.mode`、`value.action`，操作者/理由在 `value` 中） |
| `tower/reload` | `tower_reload` 返回重载调度/结果之后 |

两个稳定 plan 领域事件由 #263/#267 新增：`tower.plan.revised`（`mission.plan`、`mission.hotEdit` 或人类 revise 提交计划修订后发出，载荷 `{ at, planRevision, revision, source, operations }`）与 `tower.plan.reviewed`（审查轮次提交 pass/needs-human 结论，或人类 pass/reject 决定提交结论后发出，载荷 `{ at, planRevision, revision, round, reviewId, verdict, decision?, reviewerRoute? }`；人类 pass/reject 带 `decision: "human-pass"` / `"human-reject"`，已解析审查者路由带真实 `reviewerRoute`；人类 revise 属于计划编辑，只发 `tower.plan.revised`，不发 reviewed）。计划修订本身只发进程内领域事件，不发自我通知，避免唤醒循环。

payload 是 JSON：`{tool, repoRoot, value}`；其中 `repoRoot` 是从会话 cwd 解析出的仓库根，自 3.0.0 起绝不是工具输入参数（#277）。监听器抛错不会影响工具结果。

需要可持久审计的调用链时，请使用 `<git-common-dir>/dsh-tower/activity.jsonl` 与 `MISSIONS.md`；
事件是进程内的，不会重放。

## 自动事件（ADR 0025，#357）

自动事件是**持久**的，不同于上面的进程内 Cordis 事件。目录有限且由系统拥有：八个来源、恰好 12 个具名类型。不存在通用 any-change 流、watch 注册表或 `watches`/`watchSeq` state；普通编辑、备注、任务与 scope 变更、pause、planned→active 都不发出事件，mission 迁移仅在 `completed`、`merged`、`blocked`、`abandoned` 时发出。

| 自动事件 | 来源 | 收件人关系 | 通知发送者 |
|---|---|---|---|
| `job.settled` | job | 任务行上捕获的提交 owner | `tower-jobs` |
| `subagent.settled` | subagent | roster 行记录的父会话 | `tower-events` |
| `review.verdict` | review | 控制塔（`state.towerAgentId`） | `tower-events` |
| `mission.completed` | mission | 控制塔 | `tower-events` |
| `mission.merged` | mission | 有有效 roster 行时为 mission owner，否则控制塔 | `tower-events` |
| `mission.blocked` | mission | 控制塔 | `tower-events` |
| `mission.abandoned` | mission | 有有效 roster 行时为 mission owner，否则控制塔 | `tower-events` |
| `agent.inactive` | agent | roster 行记录的父会话，否则控制塔 | `tower-events` |
| `agent.died` | agent | roster 行记录的父会话，否则控制塔 | `tower-events` |
| `human.answer` | human | 随问题捕获的提问者 | `tower-events` |
| `plan.review.verdict` | planReview | 控制塔（`state.towerAgentId`） | `tower-events` |
| `scheduler.attention` | scheduler | 控制塔（`state.towerAgentId`） | `tower-events` |

每个事件是可选增量根账本 `state.events` 中的一行（`evt-<n>`、单调 `eventSeq`、保留最新 200 行），并在同一次 state 写入中配对恰好一条持久 inbox 消息（`noticeId`）。事件行记录类型、来源身份去重键 `key`、`at`、推导的 `recipient`/`recipientAgentId`、有界事实摘要（至多 300 字符）与 `wake`（在真正尝试交接前为 `null`）。通知带 `eventId`/`eventType`；两侧必须一致，否则 state 为 `state-corrupt`。相同去重键的重复或迟到发送是 no-op，绝不会追加第二条通知。写入与业务变更（任务结算或对账、尝试结束、审查结论、mission 关键迁移、agent inactive/died、显式人类回答）在同一事务提交；schema 仍为 v5。

写入提交并释放锁后，每个事件通过可选存活 `ctx.get('agents')?.get(ownerId)` 接缝做**至多一次尽力唤醒**：空闲属主收到 `followup`（下一回合）；其他存活状态收到 `steer`（不开启第二个并发回合）；缺席、冷会话、未知属主或服务缺失仅保留通知，绝不自动恢复。没有定时器、重试或唤醒循环。实际尝试的结果如实记录在 `event.wake = { attempted, delivery: 'followup'|'steer'|'skipped', at, reason? }`，并在真正尝试时写入配对任务的 `notifiedAt`；失败的唤醒绝不回滚已提交的事件或通知。任务通知沿用 `tower-jobs`，其余自动通知使用 `tower-events`。所有终态任务结算（`completed`、`failed`、`cancelled`、`unknown`）各发出一个 `job.settled`、一条通知与至多一次尽力唤醒尝试：空闲存活属主 `followup`，忙碌存活属主 `steer`，缺席或冷会话仅通知。

模型面向的读取契约为有界游标页 `event.list({ after?, limit?, type?, missionId? })`（默认 20，最大 100 行；控制塔看到全部保留行，其他角色只看到发给自己的行），以及 `job.list({ status?, kind?, missionId?, limit?, offset? })`（默认 20，最大 100；摘要、`total` 与 `nextOffset`）和 `job.get({ jobId })`（包含 `result`、`error`、`attempts` 的完整有界记录），任务读取仅限控制塔或任务 owner。这些读取由 M323 的 `tower_script` 暴露；本层已实现纯服务与 `domain/facade-contract.js` 中的 ACL 描述符。
