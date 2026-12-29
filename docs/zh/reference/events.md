# Tower 事件

[English](../../reference/events.md) | **简体中文**

Tower 在工具成功调用（变更与只读）后发出进程内 Cordis 事件，其他插件因此可以观察仓库，而不必轮询。
本版本发出 28 个进程内事件：5 个稳定 mission 领域事件、2 个稳定 plan 领域事件和 21 个工具形别名。事件**不会**通过网络发送，也不包含遥测。

## 稳定领域事件

领域事件描述发生了什么变化，而不是哪个工具运行了；只在 state 写入成功后发出。`tower.mission.planned`/`tower.mission.completed`/`tower.mission.reviewed`/`tower.mission.merged`/`tower.mission.abandoned` 保持既有载荷（`missionId`、`revision`、`at`，合并另带 `commit`）。`tower.plan.revised`（`{ at, planRevision, revision, source, operations }`）由 `mission.plan`、`mission.hotEdit` 或人类 revise 提交计划修订后发出；`tower.plan.reviewed`（`{ at, planRevision, revision, round, reviewId, verdict, decision?, reviewerRoute? }`）由审查轮次提交 pass/needs-human 结论，或人类 pass/reject 决定提交结论后发出（人类决定带 `decision: "human-pass"` / `"human-reject"`，已解析审查者路由带真实 `reviewerRoute`；人类 revise 属于计划编辑，只发 `tower.plan.revised`，不发 reviewed）。计划修订本身只发进程内领域事件，不发自我通知，避免唤醒循环。

```js
ctx.on('tower.mission.merged', ({ missionId, revision, at, commit }) => {
  // 合并已持久化；commit 是落地 mission 分支的合并提交
})
ctx.on('tower.plan.revised', ({ planRevision, revision, source, operations, at }) => {
  // 计划修订已持久化在 state.plan；调度器事件驱动 tick 随 state 写入推进
})
```

## 工具形别名（已弃用）

较旧的 `tower/<tool>` 事件保留一个次版本作为工具形观察通道的**已弃用**别名；优先使用上面的领域事件，它们将在下一个次版本移除。载荷是 JSON `{tool, repoRoot, value}`；其中 `repoRoot` 是从会话 cwd 解析出的仓库根，自 3.0.0 起绝不是工具输入参数（#277）。别名在工具调用成功后发出；监听器抛错不会使工具失败。对于 `tower.mission.merge` facade 调用，桥接的工具形别名也会在 `value.ok` 为 false 的门禁失败时发出。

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
| `tower/inspect` | `tower.repo.status` / `tower.agent.roster` / `tower.repo.doctor` 渲染只读视图之后（`value.view`） |
| `tower/recover` | `tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace` 查看或清理 stale state 锁之后 |
| `tower/test` | `tower.test.run` 运行测试发现之后 |
| `tower/batch` | `tower.batch.*` 创建、查看或关闭 batch 之后 |
| `tower/resource` | `tower.lease.*` 获取/释放/查看租约之后 |
| `tower/import` | `tower.import.*` 保存旧版快照或映射旧 id 之后 |
| `tower/mode` | `tower_mode` 读取、进入、退出或接管会话模式之后（`value.mode`、`value.action`，操作者/理由在 `value` 中） |
| `tower/reload` | `tower_reload` 返回重载调度/结果之后 |

需要可持久审计的调用链时，请使用 `<git-common-dir>/dsh-tower/activity.jsonl` 与 `MISSIONS.md`；事件是进程内的，不会重放。

## 自动事件（ADR 0025，#357）

自动事件是**持久**的，不同于上面的进程内 Cordis 事件。目录有限且由系统拥有：最终为 **9 个来源、恰好 16 个具名类型**。不存在通用 any-change 流、watch 注册表或 `watches`/`watchSeq` state；普通编辑、备注、任务与 scope 变更、pause、planned→active 都不发出事件，mission 迁移仅在 `completed`、`merged`、`blocked`、`abandoned` 时发出。

| 自动事件 | 来源 | 收件人关系 | 通知发送者 |
|---|---|---|---|
| `job.settled` | job | 任务行上捕获的提交 owner | `tower-jobs` |
| `subagent.settled` | subagent | roster 行记录的父会话 | `tower-events` |
| `review.verdict` | review | 控制塔（`state.towerAgentId`） | `tower-events` |
| `mission.completed` | mission | 控制塔（`state.towerAgentId`） | `tower-events` |
| `mission.merged` | mission | 有有效 roster 行时为 mission owner，否则控制塔 | `tower-events` |
| `mission.blocked` | mission | 控制塔（`state.towerAgentId`） | `tower-events` |
| `mission.abandoned` | mission | 有有效 roster 行时为 mission owner，否则控制塔 | `tower-events` |
| `agent.inactive` | agent | roster 行记录的父会话，否则控制塔 | `tower-events` |
| `agent.died` | agent | roster 行记录的父会话，否则控制塔 | `tower-events` |
| `human.answer` | human | 随问题捕获的提问者 | `tower-events` |
| `plan.review.verdict` | planReview | 控制塔（`state.towerAgentId`） | `tower-events` |
| `scheduler.attention` | scheduler | 控制塔（`state.towerAgentId`） | `tower-events` |
| `tower.mission.pr-opened` | forge | 控制塔（`state.towerAgentId`） | `tower-events` |
| `tower.mission.pr-merged` | forge | 控制塔（`state.towerAgentId`） | `tower-events` |
| `tower.mission.pr-stale` | forge | 控制塔（`state.towerAgentId`） | `tower-events` |
| `tower.mission.pr-closed` | forge | 控制塔（`state.towerAgentId`） | `tower-events` |

| 来源 | 允许的事件类型 |
|---|---|
| job | `job.settled` |
| subagent | `subagent.settled` |
| review | `review.verdict` |
| mission | `mission.completed`、`mission.merged`、`mission.blocked`、`mission.abandoned` |
| agent | `agent.inactive`、`agent.died` |
| human | `human.answer` |
| planReview | `plan.review.verdict` |
| scheduler | `scheduler.attention` |
| forge | `tower.mission.pr-opened`、`tower.mission.pr-merged`、`tower.mission.pr-stale`、`tower.mission.pr-closed` |

每个事件是可选增量根账本 `state.events` 中的一行（`evt-<n>`、单调 `eventSeq`、保留最新 200 行），并在同一次 state 写入中配对恰好一条持久 inbox 消息（`noticeId`）。事件行记录类型、来源身份去重键 `key`、`at`、推导的 `recipient`/`recipientAgentId`、有界事实摘要（至多 300 字符）与 `wake`（在真正尝试交接前为 `null`）。通知带 `eventId`/`eventType`；两侧必须一致，否则 state 为 `state-corrupt`。相同去重键的重复或迟到发送是 no-op，绝不会追加第二条通知。写入与业务变更（任务结算或对账、尝试结束、审查结论、mission 关键迁移、agent inactive/died、显式人类回答）在同一事务提交；schema 仍为 v5。

写入提交并释放锁后，每个事件通过可选存活 `ctx.get('agents')?.get(ownerId)` 接缝做**至多一次尽力唤醒**：空闲属主收到 `followup`（下一回合）；其他存活状态收到 `steer`（不开启第二个并发回合）；缺席、冷会话、未知属主或服务缺失仅保留通知，绝不自动恢复。没有定时器、重试或唤醒循环。实际尝试的结果如实记录在 `event.wake = { attempted, delivery: 'followup'|'steer'|'skipped', at, reason? }`，并在真正尝试时写入配对任务的 `notifiedAt`；失败的唤醒绝不回滚已提交的事件或通知。任务通知沿用 `tower-jobs`，其余自动通知使用 `tower-events`。所有终态任务结算（`completed`、`failed`、`cancelled`、`unknown`）各发出一个 `job.settled`、一条通知与至多一次尽力唤醒尝试：空闲存活属主 `followup`，忙碌存活属主 `steer`，缺席或冷会话仅通知。

**已 fence 的 plan 身份绝不再被唤醒（#449/R487 F368-1）。** 在任何 Host 查找或 `followup`/`steer` 之前，唯一的自动唤醒/刷新接缝（`flushAutomaticEventWakes`，覆盖任务结算、待处理事件刷新以及直接 `human.answer` 或其他目录事件）通过 `tower.load({ persist: false })` 读取最新持久状态，并依据 `plan.attemptLog[]` 权威记录判断。若收件人 `recipientAgentId` 绑定到任何 `fenced` 的 plan attempt（通过其持久 `runtimeRefs.agentId` / `runtimeRefs.sessionId`，或通过盖有该 fenced attempt id 的 roster 行），则对所有事件类型和所有任务终态一律拒绝唤醒。该规则同时覆盖未确认的 fence 以及已确认停止并已被新 replacement 取代的历史 attempt；Host 目录的 `inactive` 仅表示空闲/可恢复状态，不能绕过该限制。刷新返回 `{ eventId, attempted: false, delivery: 'skipped', reason: 'plan-attempt-fenced', attemptId, missionId, role, stopStatus: 'terminating-unconfirmed' | 'confirmed-stopped', confirmedStop }`，绝不调用该身份的 `agents.get`、`followup` 或 `steer`。由于没有发生唤醒尝试，该跳过**不写入** `event.wake` 标记，也不写入任务 `notifiedAt`（与属主缺席或 agents 服务缺失的既有规则一致）；事件与持久 inbox 通知继续保留。若完全无法读取持久权威状态，则按失败关闭返回同形结果与原因 `plan-authority-unavailable`（不调用 Host、不写标记）。未 fence 的存活属主（包括新的 replacement attempt）仍按空闲→`followup`、忙碌→`steer` 的普通规则唤醒。

自动事件层还提供内部的纯游标读取服务 `event.list({ after?, limit?, type?, missionId? })`（默认 20，最大 100 行；控制塔看到全部保留行，其他角色只看到发给自己的行；服务层描述符在 `domain/facade-contract.js`）。它**不是** 当前构建的 65 个模型可见 `tower_script` 方法之一（#406 新增只读 `repo.cleanup`）（以 `domain/facade/acl.js` 的 facade ACL 为准）：自动事件通过携带 `eventId`/`eventType` 的持久 inbox 通知到达模型，用 `inbox.list({ ... })`（纯读取）读取、`inbox.ack({ ... })` 显式确认。任务读取为 `tower_script` 的 `job.list({ status?, kind?, missionId?, limit?, offset? })`（默认 20，最大 100；摘要、`total` 与 `nextOffset`）和 `job.get({ jobId })`（包含 `result`、`error`、`attempts` 的完整有界记录），仅限控制塔或任务 owner。这四个 `tower_script` 方法对所有角色开放但受上述所有权规则约束。
