# Tower 模式：被拒绝的能力与替代方案

[English](../../reference/deny.md) | **简体中文**

Tower 模式会关闭它并不拥有的编排面。外部编排工具会从 worker 与 reviewer preset 中移除，
另有少数兼容能力被允许挂载但会收到警告。本页是这笔取舍唯一的人类可读清单：对 Tower 拒绝
或警告的每项能力，它记录立场、替代方案、该替代的完整程度，以及用户放弃了什么。

表格与 `domain/generated/deny-surface.js`（deny surface）以及
`host/doctor-acceptance.js` 绑定。在 deny surface 中新增 owner 却不在此处补一行会导致
`npm run docs:check` 失败；改动已记录的清单构建版本却不重新生成会导致 `npm run deny:check`
失败。这两个文件都不应手工编辑：`domain/deny-owners.js` 保存 owner 列表与例外，两个检查
都由它派生。

## 立场词汇

立场取自 `domain/vocabulary.js` 的 `CAPABILITY_STANCE` 值：

- `deny` —— Tower 从 preset 中移除该能力；这些工具不会为会话注册。
- `warn+allow` —— 该能力可以被挂载，但 `tower.repo.doctor`（在 `tower_script` 内 视图）会警告，并且这一
  限制会被记录下来，而不是被静默接受。
- `compatibility` —— 仍可加载的已弃用写法。
- `deployment-config` —— 在会话之外配置。

下表只列出 `deny` 与 `warn+allow` 两类行。当替代方案在 Tower 协议中承接同样的工作时，
`coverage` 为 `full`；当能力中确有部分没有对应物时，为 `partial`；当 Tower 只能拒绝时，
为 `none`。

<!-- tower-deny-table:begin -->
| 能力 | 被拒绝的工具 | 立场 | 替代方案 | 覆盖度 | 代价 |
| --- | --- | --- | --- | --- | --- |
| `tool-agent-team` | `interrupt_agent`, `list_agents`, `send_message`, `spawn_teammate`, `team_task_create`, `team_task_get`, `team_task_list`, `team_task_update`, `wait_agent` | deny | `tower.agent.spawn` 加上 roster（`tower.agent.roster`）、`tower.agent.send`/`tower.inbox.list`/`tower.inbox.ack`、`tower.agent.interrupt` 以及 mission 依赖 | full | worker 无法自行组建私有团队；每个子代理都是 tower 派生的 mission，并被记录 |
| `tool-goal` | `create_goal`, `get_goal`, `update_goal` | deny | `tower.mission.update` 的任务、状态、paused/blocked 与 note | full | mission 之外的目标无法追踪；worker 通过它的 mission 汇报进度 |
| `tool-todo` | `todo_write` | deny | `tower.mission.update` 任务 | full | 会话 todo 列表不复存在；任务状态保存在 mission 上，tower 可见 |
| `tool-subagent` | `subagent` | deny | `tower.agent.spawn` 加上 `tower.agent.send`/`tower.inbox.list`/`tower.inbox.ack` 与 mission 结果 | full | worker 不能自行委派；只有 tower 能打开子代理 |
| `tool-subagent-fork` | `subagent_fork` | deny | 使用全新上下文的 `tower.agent.spawn` | partial | 没有当前对话的 fork；子代理从 briefing 开始，而不是父代理的上下文 |
| `tool-subagent-control` | `interrupt_agent`, `list_agents`, `send_message` | deny | `tower.agent.roster` inside `tower_script`、`tower.agent.send`/`tower.inbox.list`/`tower.inbox.ack`、`tower.agent.interrupt` | full | 寻址子代理是 tower 的动作；worker 升级问题并停下 |
| `tool-ralph` | `ralph` | deny | none —— Ralph 循环是第二个编排器；worker 必须停下并报告这一需求 | none | mission 以 blocker 或放弃任务结束，而不是自主循环 |
| `tool-workflow` | `workflow` | deny | none —— workflow 在 Tower 协议之外扇出子代理；`tower.mission.plan` 是静态计划，不是 runner | none | 静态计划可以被记录，但没有 workflow 引擎执行它 |
| `forge` | — | warn+allow | Tower 自有 forge PR landing：配置 `forge.provider` 与 `landing:"pr"`，通过 `tower.landing.status/open/sync/land` 与 `mission.merge` 落地（共享 review/acceptance 闸门、head-SHA 保护的合并、外部合并对账）；实验性 forge 原始工具不是 Tower 的路径，仍不受保护 | partial | 实验性插件原始 forge 工具仍在 Tower 记录之外走自己的 change-request 路径；Tower 在 doctor 中报告已挂载插件且绝不静默禁用——Tower PR 运行期间请保持它未挂载，或一次只走一条路径 |
| `liveshare` | — | warn+allow | none —— `tower_mode` takeover 转移所有权，而不是共享实时会话 | none | 共享会话失去查看与受限写入，Tower 也没有这次共享的记录 |
| `plugin-manager` | — | warn+allow | none —— 在 Tower 运行之外安装或启用插件；`tower.repo.doctor`（在 `tower_script` 内）会报告这一缺口 | none | profile 无法从会话内安装或启用插件，Tower 也没有这次变更的记录 |
| `auto-review` | — | warn+allow | `tower.review.submit` 加上 `review.mode` 闸门：reviewer 会阅读分支，但工具调用的自动批准并未被替代 | partial | 被委派的子代理无法使用自动批准；被拒绝的调用失败关闭，只有 review 闸门评判结果 |
<!-- tower-deny-table:end -->

## 适用范围：Tower 模式与外部 workspace 锁（#238）

上表是完整的 deny surface，`mode.denyTools` 仍然配置这一完整清单。清单按会话分两种范围应用：

- 自身处于 Tower 模式的会话（`/tower on`）得到完整清单：编排归 Tower 所有，因此任何编排工具
  在该会话中都不可用。
- 仅因其他会话持有 workspace 锁而被阻塞的会话，保留不会破坏 Tower 状态的会话本地工具——
  `todo_write`、`create_goal`、`get_goal` 与 `update_goal`——同时上表中每一行编排能力继续被拒绝。
  拒绝信息会指出持有会话、其 root 与持锁开始时间：记录带 `since` 时报出开始时间，缺少该字段的旧记录
  则把最后心跳显示为 `last active`，绝不会显示成开始时间。只有在持有者的模式条目仍在本进程内时，拒绝
  信息才会指出其 branch；跨进程的持有者不打印 branch，这一缺口是 F147。出路只有按字面可执行的这两条：
  在持有会话中执行 `/tower off`，或——仅在记录的 PID 被证明已死亡、或撕裂记录已超过宽限期时——用
  `tower.lock.clearWorkspace({ force: true, confirm: "CLEAR_WORKSPACE_LOCK" })`（在 `tower_script` 内）把记录移开后
  重试。活着的其他会话持有者绝不会被原地接管；心跳安静只是诊断信息，不是接管的许可。

这一拆分让拒绝保持失败关闭：锁记录无法读取时，编排清单继续被拒绝，持有者显示为未知的
`another Tower session`；会话本地范围绝不是绕过无法读取的锁的通道。较窄的清单由 owner 清单派生，
不是配置键。

因此拒绝信息区分了三类过去被一个清单合并的东西：会话本地工具（任何会话都可用——只有 Tower 模式
会话会拒绝它们，并用 mission 任务替代）、仓库编排工具（Tower 模式会话与外部锁下都被拒绝，但外部锁
保留会话本地这一类），以及仅限控制塔的工具——`host/authorization.js` 在任何模式下都按角色拒绝它们。

## 安全兼容与直接拒绝

只有当 Tower 拥有协议替代方案且能记录工作时，能力才会被拒绝；否则它会被警告并保持可挂载，
或被直接拒绝且拒绝写入 mission 结果或收件箱。这一顺序避免两种失败模式：静默降级工作
（移除了没有对应物的工具），以及为缺失后改变结果的能力声称兼容。

每个 owner 的构建例外遵循同一条规则。清单从 `DENY_OWNER_PACKAGE_BUILD`（`0.2.2-rc.1`）
记录的 owner 集合枚举，而 `scripts/support.json` 中受支持的宿主 pin 更新（`0.3.0-rc.4`）。
agent-team 包在 `0.2.2-rc.1` 之后未再发布，因此所有 owner 都保持在完整的 rc.1 集合上，
原因按包记录在 `domain/deny-owners.js` 的 `DENY_OWNER_BUILD_EXCEPTIONS` 中。当该包重新
发布时，删除这些例外，所有 owner pin 与清单构建版本一起移动，并由 `npm run deny:generate`
重写 surface。

## 决策点

- 新增外部 owner：加入 `FOREIGN_ORCHESTRATION_OWNERS`，重新生成，并在此处补一行——
  在这一行存在之前 `docs:check` 会失败。
- 已有 owner 新增工具：重新生成；该 owner 行的工具单元格必须列出它，因此过期的行会以同样的
  检查失败。
- Tower 开始支持某项能力：修改立场行，检查会跟随导出的词汇表，而不是手写字符串。
- 某项能力不应再被挂载：把该行从 `warn+allow` 移到 `deny` 并补上真正的替代方案，或把
  coverage 标为 `none` 并记录这次拒绝。

## 无法提问的限制

被委派的子代理不能询问用户。没有审批提示，也没有运行中的提问通道；需要审批的工具调用会
失败关闭。升级通过 mission 结果、记录下来的 blocker 或 tower 收件箱进行，由 tower 决定。
正因如此，被拒绝的工具绝不是“换个办法试试”的暗示：worker 要么在 briefing 中找到 Tower 的
替代方案，要么停下并报告。
