# Tower 无人值守交付工作流 — 决策包与 ADR 草案（Wayfinder #424）

- 状态：**已由 owner 确认（2027-01-02）**。本文件是决策汇编与交接包；ADR 已落地为 [docs/adr/0034–0040](../adr/README.md)（owner 确认 2027-01-02），§5 保留草案摘要。
- 日期：2027-01-02
- 来源：地图 [#424](https://github.com/louifinn/dsh-tower/issues/424) 及其已关闭子票 #425–#433、#465–#467、#471、#474 的决议。
- 事实基线：Tower 3.0.0-rc.6（`1af65045`，2026-12-31）；Host 研究 #425（DSH 0.3.0-rc.4 源码静态核对，rc.6 实测宿主 0.4.0-rc.1）。
- 范围：只汇编已关闭的决定，不重新裁决；不改产品代码。实现属后续波次。

## 0. 目的地

把 **Tower 无人值守交付工作流**做成系统默认、被机制强制保障的工作方式：任务受理后，DAG 与后台调度独自推进整个交付过程——启动 worker、评审、有界返工、恢复、验证、合并、推送、清理，并完成下一版本的发布前准备。根代理只承担目标授权、编排决策与例外裁决，**不参与具体实现、不充当前台轮询器**；根回合在受理后立即返回，只在真正需要决定或 owner 才能执行的动作上恢复。

终点是这份 owner 确认的机制设计、ADR 草案与分阶段实现/验收交接包。

## 1. 一页机制总览

### 1.1 主体与权限（#465、#426/#437、#467）

| 主体 | 职责 | 不能做 |
|---|---|---|
| **owner**（人） | 初始授权（目标、验收、scope、风险边界、预算、无人值守 delivery grant、release intent）；owner 闸门（发布/2FA、分支保护、外部凭据、最终验收、豁免、`ownerEmergencyGrant`）；安全/法律/不可逆/数据丢失例外；纯偏好 | — |
| **root**（前台代理） | 澄清意图、获 owner 授权、定义/调整 plan DAG、验收标准、优先级、预算；路由；政策内普通例外；向 owner 汇报；写 GitHub 决策记录；有界只读事实核查 | 实现/提交/修 CI/补测试；spawn/wake/takeover/merge/hotEdit 内容/完成/批准/清锁/强制 teardown 等执行类动作；扩 scope、改验收；自批、自记 owner 授权；把后台通知当 owner 指令 |
| **scheduler**（确定性后台） | 按 policy 启动 worker/reviewer；有界返工/恢复；自动合并（clean + 全绿 + 授权）；清理；发布准备 | 语义归因、自授、绕过 gate |
| **integrator**（事件范围、可回放、有预算/到期） | 归因失败、决定修复 scope、拆分/派发 repair 或替换 worker；可派只读调查 worker | 编辑实现文件、扩验收/需求、改版本、自授权、豁免 gate、回答人工闸门、自审 |
| **worker**（真实 attempt 作者） | 实现、验证、提交、完成报告与回执 | 改验收/scope、自审、替别人完成、只记账 |
| **reviewer**（独立只读） | 只读评审、提交 verdict 与 findings | 编辑作者文件、自审、审批自己的改动 |

- 授权区分 `owner`、`root`、`scheduler`、`integrator`、`worker`、`reviewer` 六个主体；安全/审计记录绑定主体类型、session/agent 身份、mission/attempt、适用的 grant 或决定引用。
- owner 闸门必须由 owner-origin 记录满足；root 不能代记或自批。`ownerEmergencyGrant` 仅 owner 可授，绑定事件、scope、到期，可撤销；root 的工作带标记、不算无人值守成功、仍须独立评审/测试/gate。
- 每个进入版本控制交付分支的改动都归真实执行 attempt 的作者；post-merge 修复走新 repair mission；禁止只记账 worker 代为完成。
- 每份新 HEAD 都要对确切 tip 独立评审，无小改豁免。

### 1.2 主流程

1. **受理与授权**：owner 给出目标/验收/scope/风险/预算与 delivery grant（+ 可选 release intent）→ 持久 plan/wave；`/implement-spec` 类入口只做校验并入队，立即返回（#467）。
2. **启动**：scheduler 按 DAG、写 scope、`spawn.maxLiveWorkers` 领取节点；创建 attempt 前冻结输入 manifest（planRevision、inputDigest、角色契约、配置快照、必读清单摘要、manual instructions、被引用历史摘要；#429）；用 profile 级模型池选定模型（#471）。
3. **执行**：worker 在独立 worktree/分支工作，产出完成报告与验证回执；完成只由真实执行 attempt 的作者提交。
4. **评审**：reviewer 只读评审冻结输入 + 实际 diff + 证据；绑定 `(planRevision, inputDigest, reviewedCommit)`；非洁净且 `fix-then-merge` → 有界自动返工（新 attempt，最多 2 次自动返工/每 mission 每波；#427）；语义归因/拆分由事件范围 integrator 处理（#465）。
5. **落地**：逐 mission gate（不做批量合并）；PR 模式、受保护分支、merge commit；自动合并前在确切 HEAD 上等待必需 CI 全绿（后台有界等待）；stale-base → rebase → 新评审；合并后对账 mergedCommit/ancestry；post-merge 基础分支验证失败 → 暂停后续 landing + 新 repair mission（#466、#431）。
6. **清理**：安全删除已合并 feature 分支（`-d` 或等价 forge 操作）、已发布 release 分支；tag 不自动删；不碰 live/unknown worktree。
7. **发布准备**：owner 显式 release intent → 自动完成版本号、CHANGELOG、COMPATIBILITY（仅实测证据）、升级迁移说明、生成参考、support manifest、pack、全部门禁、property、分片测试、真实 mount smoke、release evidence、累积 release notes，开 release PR 并合并；停在已合并可发布；`npm publish`/2FA 永远 owner；发布成功后按预授权打 annotated tag、跑 tag CI、创建 GitHub Release（#466）。
8. **例外与注意力**：每条例外一条持久记录（id/类型/scope/紧急度/选项/状态），inbox 通知 + 至多一次 best-effort wake；非紧急进摘要不唤醒；owner 在 Web/Go 面板或 state-dir digest 查看并回答；owner-origin 写回权威 state；只有受影响节点续跑（#432、#474）。
9. **度量**：主指标 FNDOT（root 活跃 turn 中非决策/非汇报的时长）；按波次汇总，附 mission/turn 分解；辅指标与基线 B1（#428）。
10. **强制与节奏**：主体/状态机硬拒绝 + Host 能力移除 + 仓库/CI 门禁 + 检测纵深；无“可选自治模式”；Phase 0/1/2（#467）。

### 1.3 不变量（由机制保证）

- 没有未审 HEAD 可交付；没有直接 push/force/admin 绕过（owner 人工动作除外）。
- 每个 attempt 冻结输入；任何 HEAD 变化使旧评审失效；评审绑定 `(planRevision, inputDigest, reviewedCommit)`。
- 每个 attempt 有 owner/source 与归属历史；scheduler 默认拥有；手动需显式 takeover；未知存活保留所有权、不重试、不重复 spawn。
- root 不实现；无 owner-origin 不满足 owner 闸门；root 不能自批/自记 owner 授权。
- 自动返工只限 #427 类别；每 mission 每波最多 2 次自动返工；不设 token/请求/墙钟预算（#471）。
- 例外记录是唯一真相；owner 回答才关闭；不自动批准。
- FNDOT 可复算；验收要求 2 个连续真实波次 + 故障注入下 FNDOT=0。

## 2. 逐项决定（含理由与被否替代方案）

### 2.1 根代理边界与主体授权（#465）

**决定**：root 正常路径只做澄清、授权、计划/验收/优先级/预算、路由、政策内例外、汇报、GitHub 决策记录、有界只读事实核查；多文件调查/测试/诊断/长任务必须派 worker；进入交付分支的改动归真实 mission attempt 作者；禁止记账 worker；owner 可授事件/scope/到期绑定的 `ownerEmergencyGrant`（带标记、不算无人值守成功、不豁免评审/gate/自批）；确定性 scheduler 做机械推进，事件范围 integrator 做语义归因与派发；六主体授权模型；owner-only 闸门必须 owner-origin；历史不重写，PR #458 的未审增量需独立评审或 owner 限定豁免（#462）。

**理由**：根代理是前台协调者，不是执行者；实现由可审计的 attempt 作者完成，评审与 gate 不变；把语义判断限制在有界、可回放、可审计的 integrator 内。

**被否替代方案**：root 直接小改（无小改豁免）；用只记账 worker 伪造完成记录；root 自批/自授；重写已合并历史；把 integrator 做成第二个根代理或让它实现/扩 scope。

**状态**：政策已定，rc.6 未实现（无 owner/root/integrator ACL 主体、无 `ownerEmergencyGrant`、无 integrator）。

### 2.2 执行所有权与接管（#426、#437；rc.6 已实现 #444–#455）

**决定**：节点级持久所有权；scheduler 默认拥有；每个 attempt 记录 owner/source 与交接历史；显式 takeover 只转移受影响节点，独立节点继续；Host liveness 只作确认；未知存活保留所有权、不重复 spawn；手工/接管先登记 manual-owned attempt 与新冻结快照；fence 先于取消；首个终态写入胜出；手动失败需显式 returnForRetry / releaseWithoutRetry；完成后自动归还；break-glass 显式、有记录。

**理由**：所有权不依赖易失的 roster/活动观测；不产生无主 turn；独立节点不被阻塞。

**被否替代方案**：把 unknown 当死亡并 respawn；静默重试；无登记的手工 spawn/wake；暂停 scheduler 时把在途 attempt 交给前台。

### 2.3 持久输入契约（#429）与热更新（#430）

**决定**：
- 输入分层，冲突时高层胜：平台/角色不变量/gate > 冻结的 owner 授权 plan revision > 仓库约定/领域文档 > 配置机械项 > notes/可选参考 > 未记录聊天。
- 绑定契约直注入并带版本头（planRevision、attemptId、inputDigest）；大文档必读清单按冻结摘要 + 阅读回执强制；可选参考不强制；清单由系统构造，缺失/不可读则 fail closed。
- 每个 attempt 在创建/claim 时、Host 启动前冻结不可变 **input manifest**：plan 快照、角色契约版本、配置快照、必读摘要、briefing 摘要与可重建快照、manual instructions、被引用历史摘要；reviewer 另含 reviewedCommit、diff 指纹、被审 worker attempt 标识；记录实际交付证据（不可证明则标未验证）。
- briefing 从冻结快照确定性渲染；in-flight 不变；新修订 → 新 attempt；评审绑定三元组。
- 设计约束/必读清单/验收验证要求成为 plan revision 一等结构化字段；`.git/brief-*` 无权威；manual instructions 只属该 attempt，要持久须写 plan revision。
- **否决绑定契约的运行中热更新**（append-only 契约通道/混合模式都否决）；`agent.send`/inbox/steer 只作非绑定沟通；运行中消息记为补充输入（id/发送者角色/时间/摘要，tower+reviewer 可见），冲突以契约为准并上报；未读直发阻塞完成。
- 只有 owner/授权 plan 修订能改契约；scope/acceptance 需 owner 授权；integrator 只能调度新 attempt，不能改契约。
- 必读摘要冻结；内容漂移/撤回 → 停下升级或新 attempt，不静默换内容。
- 不新增 Host 契约请求；H1–H5 留档；未来 addendum 方向需重开 #429 快照模型并另开票。

**理由**：冻结输入、证据、评审必须可复算且一致；Host 只能追 user 消息，不能安全改 system/tools；旧指令留在 transcript 无法真正 supersede；缓存收益未验证。

**被否替代方案**：live 更新（append-only Steer、混合、整段重建）；把契约放自由文本/notes/`.git/brief-*`；靠 agent 记得打开必读文件；让 reviewer 看 worker transcript/思维链；用消息改 scope/验收。

### 2.4 有界自动返工与自动合并（#427）

**决定**：
- 自动返工仅限非洁净 `fix-then-merge` 且所有 open findings 在本 scope 内可修（p1/p2/p3 均可）；`hold`、安全/权限/密钥/Legal、owner 批准/豁免/验收、需求或验收变化、扩 scope、无法归属的失败 → 升级；clean 但 `fix-then-merge`/`hold` 无结构化 finding → 升级；归因不清先 integrator 有界调查。
- 返工载体：同一 mission 新 attempt/新 worker，保留分支/worktree；旧 worker 不续聊；旧上下文只作历史。
- scheduler 把结构化 findings 机械投影为新任务（原任务 + 被审 tip + 全部 open findings）；语义归因/拆分才由 integrator 处理。
- 每 mission 每波最多 2 次自动返工尝试（worker 死亡替换计入）；同一 finding 重开或同位置同失败重复 → 立即升级；评审员死亡最多换 1 个全新独立评审员；墙钟按 plan 既有 mission 期限；无 token/墙钟预算（#471 覆盖）。
- 自动合并仅在：当前确切 HEAD clean+`merge`、所有既有必需 gate/检查全绿、无待决 owner 决策、有记录在案的无人值守交付授权；`autoMerge` 复用同一 merge 命令与 gate；任何 HEAD 变化使旧评审作废。
- 合并后核对 mergedCommit/ancestry；合并被拒记 hold，可机械修复计一次返工尝试；合并后 CI 失败 → 新 repair mission（#465）；不盲重试 merge、不绕过 gate。
- 升级包内容（mission/attempt 历史、tip/分支、open findings、尝试结果、失败 gate、触发规则、可选动作、恢复后由 scheduler 从权威状态续跑）。

**理由**：结构化 findings 已是权威输入；机械投影不需要模型改写；保持评审独立性与 gate；任何 HEAD 变化必须重新评审。

**被否替代方案**：无限自动重试；唤醒旧 worker 续聊；模型自由改写返工任务；无授权自动合并；把旧 clean 评审套到新 HEAD；clean 但 hold 也自动处理。

### 2.5 安全并行与 landing（#431）

**决定**：
- 可并行：deps 满足且写 scope 不重叠的独立 DAG 节点（同 repo 多 worktree）；不同 mission 的 worker/reviewer；survey/只读任务；不同 repo 开发与清理；只读计划评审可与 worker 并行。
- 必须串行（每 repo）：landing/merge（单 merge intent、git mutex）、rebase/reconciliation、共享 git 变更、state 提交、teardown/cleanup 移除、scheduler drain/watchdog/cleanup 等自动写入；每 mission 同时一个 attempt，返工不并行。
- 逐 mission gate，不做批量合并；每次落地后检查其余完成节点 base 新鲜度；stale-base/冲突按 #427 处理（hold → rebase → 新评审）；PR 模式同样逐 mission PR。
- 只按声明的写 scope 判重叠；只读共享文档/类型不串行；scope 求窄；共享写目标归专门节点/真实依赖；不新增类型/目录/风险车道。
- 失败/取消隔离到节点及下游，独立节点继续；只有 owner 显式 pause 才停自动推进；post-merge 基础分支失败只暂停后续 landing 并建 repair mission，不自动回滚；并行 mission 各自返工预算（#471 改为各自 attempt 上限）。
- 收益判定用 #428 度量 + landing 争用诊断；不设静态墙钟/百分比阈值。

**理由**：scope 是保守写栅栏；逐 mission gate 保持评审证据绑定；并行单位是 mission。

**被否替代方案**：批量合并/一次评审多 mission diff；per-file lock 或 docs/types 豁免；为“稳妥”把独立节点串起来；自动回滚；静态墙钟阈值。

### 2.6 无人值守交付关闭与发布准备（#466）

**决定**：
- owner 在批准波次/spec 时记录 owner-origin **delivery grant**：mission 范围、允许动作（分支/PR、clean 评审 + 全绿后自动合并 main、推送、清理、是否含发布前准备）、预算/到期、可选版本/发布意图；无 grant 则 `merge-awaiting-human`；root/integrator/scheduler 不得自授。
- 自动落地前提：确切 HEAD clean+merge、必需 CI 全绿、无 owner 保留闸门、无 dirty/冲突/stale/未审/保护不满足/unknown；pending CI 由后台有界等待，不占前台；超时 hold 升级。
- 代码失败 → #427 修复 attempt；基础设施/负载 flake 同 PR 同 HEAD 最多自动重跑 1 次；未知 → 有界调查/升级；合并后基础分支失败暂停 landing + 新 repair mission（新 worker/评审/HEAD，root 不修）。
- 需要推送/主线的波次用 PR 模式；自动合并在受保护分支、必需 checks 全绿时经 provider merge；绝不 force/绕过保护（含 admin）；自动合并用 merge commit（`--no-ff`）；不用 squash/rebase 改写已审 HEAD；最终树=被审 tip 树。
- PR/合并证据：四行 PR 体 + issue/spec 链接 + 被审 tip SHA、verdict、必需检查回执、测试/mount 证据；worker/integrator 生成。
- 清理：合并记录且无 live owner 后删已合并 feature 分支（安全 `-d` 或等价 forge 操作）；release 分支在发布成功且 tag 存在后可删；tag 永不自动删；不碰 live/unknown worktree；reanchor 可自动记录，但 rebase 现有分支必须新 attempt+新评审。
- **发布由 owner 显式 release intent 触发**；时机：intent 覆盖的 scope 已落地、无未决 P0/P1/阻塞 revision；无 intent 不准备。
- 版本：owner 决定版本类别与发布模式（遵循 ADR 0024，无 tag-only）；owner 可预授“下一 patch/minor/RC”，自动计算精确版本并准备；**major/breaking、3.0 stable 首次晋升、RC→stable、渠道切换（next↔latest）须每次 owner 明确同意**。
- 自动准备：版本号、CHANGELOG、COMPATIBILITY（仅实测证据）、升级迁移说明、生成参考、support manifest、pack、全部门禁与 docs generated、property、分片测试、真实 mount smoke、release evidence、累积 release notes，开 release PR → 评审 clean + 全绿后按授权合并；worker 完成，root 不写；失败 hold + 例外包。
- 停在**已合并、可直接发布**；`npm publish` 与 2FA 永远 owner；顺序：发布成功 → 核对 dist-tag → annotated tag → tag CI → GitHub Release（prerelease/next 或 stable/latest 按 ADR 0024）；发布失败不打 tag；tag/GitHub Release 的机械收尾可在预授权 intent 内后台完成；交接走 #432/#474 非阻塞摘要；不自动回滚。

**理由**：授权与门禁分离；review 绑定 tip；发布顺序由 ADR 0024 与发布指南规定；owner 保留不可让渡动作。

**被否替代方案**：无 grant 自动合并；自动 squash/rebase 改写已审 HEAD；绕过受保护分支；自动 `npm publish`/2FA；带病发布；自动回滚；tag-only 发布（与 ADR 0024 冲突）。

### 2.7 前台例外与注意力（#432）与呈现（#474）

**决定**：
- owner-only：初始授权（目标/验收/scope/风险/预算/无人值守交付授权）及其边界修改、owner 闸门与例外（发布/2FA、分支保护、凭据、最终验收、豁免、`ownerEmergencyGrant`）、安全/法律/不可逆/数据丢失、纯偏好。
- root 可裁决 owner 已批 policy 内的普通例外（在批准过的选项/预算/scope 内选修复/排程、优先级、暂停/恢复节点、何时升级），记录 principal=root 与依据；不得实现、扩 scope、改验收、自批 owner-only、自记 owner 授权。
- 自动后台：有界自动返工、clean+merge 且已授权、清理/对账、普通状态通知。
- 紧急度：立即（安全/凭据/不可逆/破坏性、卡住所有安全推进的 owner 闸门、owner 要求）尝试唤醒 live root；普通只阻塞受影响 mission/链；低/FYI 进摘要/收件箱不唤醒；阻塞范围最小必要；非紧急同类合并 digest（每个决定单独记录/授权），不轮询。
- 每条例外一条持久记录（id/类型/scope/紧急度/选项/升级包/请求者/状态），按 key 去重、不自动过期/批准；送达 = 持久记录 + inbox 通知 + 至多一次 best-effort wake；未确认标未送达/未验证，不重试/不冷唤醒。
- 响应绑定 id 与主体；owner-origin 通道作答才满足 owner-only；root 不得代记/自批；回答写权威 state，只有受影响 node/subtree 由 scheduler/integrator 续跑；改验收/scope → 新 revision/新 attempt；加 attempt 上限 → #471。
- owner 决定类问题必须异步不阻塞（detached），不占前台区段；等待期间自动写入与独立工作继续。
- 前台会话：只有 owner-origin 是授权；后台通知/系统提示不是授权；不打断 owner 回合（排队到回合结束）；后台触发的 root 回合计入 FNDOT。
- 前台空闲 = 已注册且 live 的 root 无活跃 turn（也无进行中的 owner 等待）；owner 可离开，后台继续；root 冷/缺席无 wake、无 tick 的 Host 限制不承诺；验收用 live idle root。
- 呈现：持久例外记录唯一真相；默认入口 Web Tower 区段与 DSH Go Tower 面板的待办/例外视图；离线用 state-dir `exceptions.md`/digest；inbox/root 汇总保留但非默认。
- 每条含 id/类型/scope/紧急度/状态/时间/等待时长/阻塞范围/选项/升级包/影响面/来源/最近更新；按紧急度→波次→mission 分组、同紧急度按开立时间、已解决/取消默认折叠；紧急项即时提醒、其余按需拉取，自然边界（波次完成/发布交接）发一次非阻塞摘要；open 项永不淘汰，已解决/取消随波次归档。
- 不依赖 OS 推送/邮件；先用应用内非唤醒面（Web 区段、Go 面板/`drawer.sessionBadge`/overview 计数），不占模型回合、不需 live root；真正推送与面板回答需要新的 owner-attention/owner-origin 写路径 Host/App 契约（与 #425 H2/H4 分开，不作 P1 前置）。
- 只有“立即”类提醒，按 id 去重、状态变化提醒一次、不周期重提醒；静默/已读/ack/取消仅 owner 可改；跨设备只在 Tower state 存一处。
- 不改 #432 协议；不自动批准；不计 FNDOT；不靠模型轮询。

**理由**：前台只做真正属于人的选择；记录与回答必须绑定主体；非紧急不唤醒模型回合；呈现只是投影。

**被否替代方案**：同步 `userQuestions` 占住前台区段等 owner；假设存在非唤醒通知 UI；让 root 代答/代记；自动过期/自动批准；定时循环摘要；在设备上各自保存 ack 状态。

### 2.8 度量（#428）

**决定**：
- 主指标 **FNDOT** = root 会话活跃 turn 中非决策/非汇报的总时长；只统计 `turn/start`→`turn/end`；owner 等待、空闲、后台共享进程不计；任何 root turn 出现实现/写入副作用都计入并另记根代理越权（ownerEmergencyGrant 例外）；分类用 Host `user/message.source.kind` + Tower 记录自动归类，不做主观内容打分；混合 turn 无法切片时整笔计入（owner 等待区间可扣）。
- 不计入：owner 发起且只产出决策/规划/批准、无写入副作用的 turn；必要的例外裁决 turn；最终汇报 turn；turn 内等待 owner 回答的区间（单列 owner 决策延迟）。
- 按**交付波次**汇总（owner 授权/计划接受 → 合并 + 发布前准备完成且最终汇报发出，或明确终止），附 mission/turn 分解；owner 决策延迟与人为暂停单列；完整墙钟与分段单独报告。
- 辅指标：墙钟分段、后台活跃覆盖、平均并发、调度器发起 attempt 比例（rc.6 `plan.attemptLog`）、人工执行干预次数按种类（与 owner 决策分开）、返工轮次、成本（按 role/model 汇总 Host usage；缺失=未测，不算 0）。
- 数据源：Host 会话日志管 root turn/触发源/usage；Tower state 管波次/attempt/评审/调度/人工变更；按 root sessionId + 波次窗口关联。
- 新增最小观测（实现要求）：root session 与波次关联、决策/例外/汇报记录、owner-wait 区间、turn 自动归类、人工干预类型、持久波次指标记录、只读 metrics 报告命令；Host 只读 per-session turn + usage 导出列为缺口。
- 未关闭/未知 turn（#423、#461）标未知/下界，不补算；验收前先修 #423/#461。
- 基线：rc.4 数字只作历史摘要、不可复算，不作正式基线；先落测量，采 1 个完整可复算波次作 B1；能取回原始数据再重算 B0；对比必须同脚本、同口径、同形态波次。
- 验收：≥2 个连续真实波次 + 故障注入（非洁净评审、worker 死亡、评审员死亡、CI flake、重启）下 FNDOT=0、干净路径零人工执行干预、无 ownerEmergencyGrant 之外 root 写入、每次状态转移由 scheduler/integrator 发起并留痕、无未审 HEAD/gate 绕过、root 空闲或重启后后台继续、指标可复算；辅指标不设墙钟阈值；任一失败即试验失败 → 回退人工门控、开缺陷，不允许“先手工救一下”。

**理由**：只认 root 正在干活的时间；owner 决策与等待不应被算成占用；必须可复算。

**被否替代方案**：按进程存活/空闲计时；按对话内容主观打分；把 rc.4 无法复算的小时数当基线；设静态墙钟百分比阈值。

### 2.9 成本预算与模型池（#471）

**决定**：
- 唯一强制预算：**每个 mission 每波的 attempt 最大次数**（默认 1 初始 + 2 次自动返工；owner 可在 delivery grant 调高/调低或 opt-out）；**不设 token、请求数、墙钟或波次总上限**；usage 按 #428 口径仅作诊断报告。
- 上限由 owner 在 delivery grant/plan 授权时定；integrator 只能在已批上限内调度、不能调高；root 不能改；scheduler 只执行；人工 takeover/新授权不计自动次数但留记录。
- 模型池保持 **profile 级**（`spawn.models`、`spawn.defaults.{worker,reviewer,survey}`，将来 integrator 同属 profile 角色默认）；模型只在 spawn 时从 profile 池选定并记录；不新增 per-mission/wave/attempt 模型配置；不做成本驱动降配；已启动 agent 不换模型；不设 per-model/per-role 并发上限；reviewer 独立性不因模型选择放宽。
- 升级只由 attempt 触顶与 #427 语义失败规则触发；例外包含 attempt 已用/上限、触发规则、按 role/model 的 usage（可测时，作诊断）、未测标记、可选动作（加 attempt 上限、人工接管、缩 scope、放弃）；失败/取消/中断 attempt 也计入。
- 并行 mission 各自上限、不共享波次预算；#431 收益判定只把成本作诊断、不设阈值；发布准备无单独预算，若作为 mission 运行则受该 mission attempt 上限约束；publish/2FA 仍归 owner。

**理由**：owner 明确不要 token/墙钟限制；次数上限足够作为有界返工的硬边界；模型选择保持在 profile 层。

**被否替代方案**：token/请求数/墙钟/波次总预算；per-mission/wave/attempt 模型配置；成本驱动降配/换便宜模型；per-model/per-role 并发上限；usage 未测时 fail closed。

### 2.10 防绕过、默认、验收与节奏（#467）

**决定**：
- 强制四层：① Tower 状态/Actor 硬拒绝（六主体、owner-origin、root 执行类动作拒绝、scheduler 唯一常规推进、integrator 有界、reviewer 不自审、完成作者绑定、禁止记账 worker）；② 能力移除（root 会话 Host `tools.restrict/guard` 去 shell/写/edit；owner 设 `mode.allowAgentControl:false`；root 不持 merge/push/publish 凭据；per-agent 凭据隔离是 Host 缺口）；③ 仓库/CI 硬门禁（main 必需 Tower review 状态绑定 PR head、无未审 HEAD、无直接 push/force/admin 绕过）；④ 检测纵深（违规记录、FNDOT、doctor/CI 对账；git 作者/共享 token 不可靠）。
- 默认：强制始终启用、无“可选自治模式”；`scheduler.enabled` true；有 owner delivery grant 的波次内自动返工/恢复/合并/安全清理默认开；发布准备仅显式 release intent；owner 可显式收紧/关闭（per-repo kill switch）；root 不能改。
- 入口：`/implement-spec` 在本仓库改为“入队并返回”（校验 owner 授权 + delivery grant [+ release intent] → 创建持久 plan/wave → 立即返回）；根代理不在入口实现/开 worker/做 merger；实际工作由 scheduler/integrator 负责。
- 根回合结束 ≠ 任务取消；live-idle 期间 scheduler 继续；冷/缺席 root 不 tick、不恢复、进程内 job 重启后 unknown；H2/H3/H4 作 P1 前置；此前只承诺 live-idle 与重开会话后从持久状态续跑。
- 验收：真实 dogfood/集成试验（根受理后立即空闲；注入非洁净 finding、worker 死亡、评审员死亡、CI flake、进程重启；断言根零文件写入/零轮询 FNDOT=0、零未审 HEAD、零记账 worker、零自审/自批、返工/替换/新评审/修复都新 attempt、独立节点继续、owner 闸门停得正确、合并/推送/发布准备到停点）；测试对旧代码先红；独立评审员 + CI + owner 验收，root 不自证。
- 最小检查：ACL/主体负例、root 工具面测试、未审 HEAD 拒绝与必需 Tower review check、完成作者绑定、delivery grant/owner-origin 校验、dogfood 场景；doctor 增加 root 违规/未审 HEAD/grant 缺失/ownership 差异；CI 运行不变量；#428 度量脚本提供 FNDOT 与违规计数。
- 违规：拒绝（root 执行动作、无 owner-origin 的 owner 闸门、无 grant 合并、未审 HEAD、自审/自批）；gate/CI 失败（未审 HEAD 不可交付；已落地未审/root 提交 → 标记违规、暂停受影响波次 landing、隔离、owner 决定）；记录+升级（轮询/忙等计 FNDOT 并升级；只记账 worker 完成被拒；绕过 scheduler 的手工推进记录/拒绝；严重违规自动暂停该 repo 自动化，owner 修复后重回）。
- `ownerEmergencyGrant` 边界同 #465；root 滥用 owner 凭据按安全事件处理（隔离、轮换、审计）。
- 发布/回滚：强制执行不由“自主模式”开关控制，任何模式不能关；自动化由波次 delivery grant 驱动；灰度只按 repo（owner kill switch）；pilot 仅显式 grant 波次，验收后本 repo 默认 grant-driven、owner 仍可 opt-out；回退触发（严重不变量违规、dogfood 失败、度量不可复算、owner 要求）→ 自动暂停该 repo 自动化（回人工门控，强制执行保留），owner 修复并重过试验后才可重开；不自动恢复。
- 节奏：Phase 0（下一波前）修 #459–#464 影响试验项、#469（Go 路径含 #473）+ 实现 P1 强制机制、测试先红后绿；Phase 1 带 grant 的真实 dogfood/试点波次 + 故障注入，只观察；Phase 2 连续 2 个真实波次 + dogfood 全过 → 本 repo 默认 grant-driven；P1 清单见 §4；P2：#474 摘要呈现、完整发布准备自动化、Host 冷重启（#471 已缩为 attempt 上限，属于 P1 自动返工的一部分）。

**理由**：硬约束由状态机 + 能力 + CI 门禁承担；文案/自觉不算证据；强制不能是可选层；先用 pilot 证明不变量再默认。

**被否替代方案**：可选自治模式/靠 agent 记得调技能；只靠提示词或 git 作者检测；共享凭据下的“检测”当主防线；用全局开关关闭强制执行；以手工救火替代机制。

## 3. Host 契约缺口（只记录，不在本图实现）

### 3.1 已有（#425 研究，H1–H5）

- **H1**：文档化/认可现有 live-agent 投递、驻留与自动处置语义（active resident / idle resident / cold / cold root）。
- **H2**：通过 owning controller 支持 owner-relative 冷 ordinary-session wake，含幂等恢复/投递/所有权规则。
- **H3**：跨 Host/plugin 重启或 HMR 的持久后台执行。
- **H4**：若一次 best-effort 尝试不足，提供持久完成/唤醒保证。
- **H5**：文档化 prefix-cache 不变量 + per-request provider 上报遥测或可选有界 probe（目前只有 provider 上报的 cacheRead/cacheWrite，Tower 未读；KV 复用未验证）。

### 3.2 决策新增的缺口

- **G1 根会话工具白名单 + 角色凭据隔离 + root turn/tool 归因**（#467）：Host 已有 `ctx.tools.restrict/guard` 与 mode guard；per-agent 凭据隔离无文档支持；共享 gh token/OS 身份下 root 若仍有 shell 即可绕过。最小契约：root 会话工具白名单、角色凭据隔离、可读取的 root 工具调用/turn 归因。**P1 前置**（否则不宣称 shell 误用可被阻断）。
- **G2 per-session turn + usage 只读导出**（#428）：Tower 目前不读 Host 会话日志/usage；需要只读导出（turn 边界、source kind、usage 字段；缺失标未测）。**P1 前置**（FNDOT 与成本诊断）。
- **G3 owner-attention 非唤醒通道**（#474）：与模型回合无关、只投递持久记录 id、支持 read/ack、与 root live 解耦；与 H2/H4 是两件事。**P2**（当前先用应用内非唤醒面）。
- **G4 owner-origin 写路径（面板回答不经模型回合）**（#474/#432）：当前只有 detached 计划评审卡可无模型回合回答；同步闸门占前台区段。**P2**，与 #473 Go 写控制对齐。
- **G5 GitHub 必需 Tower review 状态检查（绑定 PR head）**（#467）：分支保护当前只有 4 个 CI 检查、无必需评审、无 Tower review check；需要在 CI/仓库侧提供并设为 required。**P1 前置**（仓库/CI 侧，不是 Host）。
- **G6 DSH Go 写控制/审批对话框**（#473、ADR 0030）：rc.6 未实现；Go 路径的 P1 依赖。
- **G7 DSH Go 非唤醒徽标/通知**（#474）：插件槽位有 `drawer.sessionBadge`/overview 卡，无通知 API；App 级通知不是 Tower 插件 API。

> Host 侧改动优先复用现有能力；Host 缺口只留证据与最小契约，不在本图实现或长期维护 fork。

## 4. 分阶段实现与验收映射

### 4.1 阶段

- **Phase 0（下一波前）**：修 #459–#464 中影响试验的项、#469（Go 路径含 #473）；实现 P1 强制机制；每个 P1 项先写会失败的测试再变绿；不做“先手工救一下”的新波次。
- **Phase 1（试点）**：带 grant 的真实 dogfood/试点波次 + 故障注入（非洁净评审、worker 死亡、评审员死亡、CI flake、重启），只观察；强制限制已生效，但本 repo 其他波次仍按原门控，不默认自动合并。
- **Phase 2（默认）**：连续 2 个真实波次 + dogfood 全过（FNDOT=0、无违规、无未审 HEAD、重启按 Host 契约通过）→ 本 repo 默认 grant-driven；之后仍由 kill switch 与 #428 度量治理。

### 4.2 候选工作包（建议的 mission 切分；实现时再定 scope）

| WP | 内容 | 主要决定 | 依赖 |
|---|---|---|---|
| WP1 | 六主体/owner-origin/delivery grant；root 执行类动作拒绝；reviewer 不自审；完成作者绑定 | #465、#467 | WP2（root 工具面）可并行 |
| WP2 | root 工具白名单（Host restrict/guard）、mode 不可自关、凭据隔离契约 | #467、G1 | G1（Host） |
| WP3 | 冻结 input manifest/必读清单/回执；plan 结构化字段；reviewer manifest；briefing 从快照渲染 | #429、#430 | — |
| WP4 | 自动返工/替换/新 attempt；attempt 上限；repair mission；integrator 边界 | #427、#471、#465 | WP1、WP3 |
| WP5 | 交付关闭：CI 等待、autoMerge、PR 模式、merge commit、清理、release intent、发布准备自动化、tag/GitHub Release 收尾 | #466 | WP4、G5 |
| WP6 | 并行/landing 协议核对与补强（逐 mission gate、scope、stale-base、失败隔离） | #431 | WP4 |
| WP7 | 例外记录/回答协议；Web/Go 待办视图；state-dir digest；非唤醒面；紧急提醒设置 | #432、#474 | G3/G4/G7（P2 部分） |
| WP8 | FNDOT/辅指标/持久波次记录/只读 metrics 命令/基线 B1 | #428 | G2 |
| WP9 | 强制检测：ACL 负例、root 工具面、未审 HEAD、doctor、CI 不变量、dogfood harness、kill switch | #467 | WP1–WP8 |
| WP10 | attempt 上限执行与记录（无 token/墙钟）；profile 模型池不变 | #471 | WP4 |

### 4.3 不变量 → 检查映射

| 不变量 | 检查/证据 | 类型 |
|---|---|---|
| root 不实现/不执行 | ACL 主体负例；root 工具面测试（无 shell/写/合并凭据）；dogfood 根零写入；CI 无 root 提交 | 单测 + 集成 + CI |
| 每 attempt 冻结输入 | snapshot 测试；inputDigest 校验；review 绑定 `(planRevision, inputDigest, reviewedCommit)` | 单测 + property |
| 所有权/接管/未知存活 | ownership/fence/confirmedStop 测试；unknown 保留所有权、不重试 | 单测 + property |
| 未审 HEAD 不可交付 | merge gate `tip-moved`/`review-*`；PR 必需 Tower review check；dogfood | 门禁 + CI |
| 自动返工有界 | attempt 上限测试；同 finding/重复失败升级；无 token/墙钟限制 | 单测 + 集成 |
| 自动合并条件 | clean+merge、全绿、grant、无 owner 保留；CI 等待/flake 重跑 1 次；repair mission | 集成 + dogfood |
| 例外记录/owner-origin | 记录 id/状态/去重；owner-origin 校验；root 代记拒绝 | 单测 + 集成 |
| FNDOT=0 | metrics 脚本从 Host 会话 + Tower state 复算；dogfood 2 波 | 度量 + 试验 |
| 默认/强制/回退 | kill switch；默认值测试；dogfood 失败回退人工门控 | 配置 + 集成 |
| 可复算 | 同脚本/同口径/同形态波次；B1 | 度量 |

### 4.4 依赖/前置与已知开放问题

- P1 前置：#459–#464（影响试验的修复）、#469、G1/G2/G5；Go 路径含 #473。
- 已开放且未修复：#423（未关闭 wake turn）、#461（评审员 turn 被记 died）、#459、#460、#462、#463、#464、#469、#473；#462 是 root 提交绕过评审的实证。
- Host 缺口：H1–H5、G1–G7（§3）；不作为本图实现承诺。
- 重开已接受 ADR（0013/0019/0027 等）不在本图；本图只在其上推进。

## 5. ADR 草案（owner 已确认 2027-01-02；已落地为 docs/adr/0034–0040）

> 落地文件：ADR 0034–0040 见 [docs/adr/README.md](../adr/README.md)；以下保留草案摘要。

> 编号接在 0033 之后；最终编号/合并方式由实现波次决定。每份按仓库 ADR 模板（Context / Decision / Consequences / Rejected alternatives）。

### ADR 0034: 无人值守交付的主体、所有权与根代理边界

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #465、#426、#437、#467

**Context**：rc.6 只有 tower/worker/reviewer 角色，root 即 `towerAgentId`，可调用全部 tower 方法；没有 owner/root/integrator 主体、owner-origin 闸门或 `ownerEmergencyGrant`；#462 显示 root 可直接提交并绕过评审。

**Decision**：采用六主体（owner/root/scheduler/integrator/worker/reviewer）与 owner-origin 授权；root 只做计划/授权/路由/例外/汇报/只读核查，执行类动作被拒绝；scheduler 唯一常规推进者；integrator 事件范围内做语义归因与派发，不实现/不扩 scope/不自批；进入交付分支的改动归真实 attempt 作者；reviewer 不自审；owner 可授事件/scope/到期绑定的 `ownerEmergencyGrant`（带标记、不算无人值守成功、不豁免评审/gate）。

**Consequences**：root 能力收窄、需要迁移 ACL/状态/工具面；需要 Host 工具白名单与凭据隔离（G1）才能阻断 shell 误用；历史不重写（PR #458 的未审增量需独立评审或 owner 限定豁免）。

**Rejected alternatives**：root 直接小改（无小改豁免）；只记账 worker；root 自批/自授；重写历史；integrator 当第二个 root。

### ADR 0035: 冻结 attempt 输入与静态输入契约

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #429、#430

**Context**：rc.6 的 `inputSnapshot` 只覆盖 plan 节点字段；briefing 从实时 mission/context 拼出、不校验与快照一致；无必读清单/阅读回执/结构化验收字段；manual instructions 不入库；没有 attempt 级输入 manifest。

**Decision**：每个 attempt 在创建/claim 时冻结不可变 input manifest（planRevision/plan 快照、角色契约版本、配置快照、必读摘要、briefing 摘要与可重建快照、manual instructions、被引用历史摘要；reviewer 另含 reviewedCommit/diff 指纹/被审 worker attempt 标识），记录实际交付证据；briefing 从冻结快照确定性渲染；in-flight 不变，新修订 → 新 attempt，评审绑定三元组；设计约束/必读清单/验收验证要求成为 plan revision 一等字段；`.git/brief-*` 无权威；manual instructions 只属该 attempt；**否决绑定契约的 live 更新**，消息通道仅非绑定沟通；必读摘要冻结，漂移/撤回停下升级。

**Consequences**：输入可复算、可审计、可重建；active 节点内容编辑维持拒绝；briefing/配置/协议等进入 manifest 会增加状态体积（有界、不含 secret）；live 更新被否决，改需求要新 attempt。

**Rejected alternatives**：append-only Steer / 混合 live 更新；整段重建；自由文本承载契约；靠 agent 记得读必读文件；reviewer 看 transcript。

### ADR 0036: 有界自动返工、自动合并与发布前准备

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #427、#466、#471

**Context**：rc.6 的 scheduler 不自动返工/重试；`autoMerge` 默认 false；无 CI 等待、无 repair mission、无 release intent/发布准备自动化；#443 波次暴露 root 手工救火/记账 worker。

**Decision**：自动返工仅限非洁净 `fix-then-merge` 且 findings 在 scope 内可修；同一 mission 新 attempt，最多 2 次自动返工/每 mission 每波（唯一预算；不设 token/墙钟/波次总上限）；scheduler 机械投影 findings；integrator 处理语义归因；自动合并仅在当前确切 HEAD clean+merge、既有 gate/必需 CI 全绿、无待决 owner 决策、有 owner-origin delivery grant；merge commit（`--no-ff`），不改写已审 HEAD；CI 后台有界等待，flake 同 PR 同 HEAD 最多重跑 1 次；合并后核对 mergedCommit/ancestry；post-merge 基础分支失败暂停 landing + 新 repair mission；发布由 owner 显式 release intent 触发，自动准备到已合并可发布，`npm publish`/2FA 永远 owner，发布成功后 tag/GitHub Release 按 ADR 0024 与预授权收尾；不自动回滚。

**Consequences**：owner 只需给 grant/intent；不自动 publish；无 token/墙钟限制依赖 attempt 次数与 #427 语义升级；CI 等待需要后台任务而非 root 轮询；需要 PR 模式、受保护分支与必需检查；需要 CI/仓库的 Tower review check（G5）。

**Rejected alternatives**：无限自动重试；唤醒旧 worker；无 grant 自动合并；squash/rebase 改写已审 HEAD；自动 publish/2FA；带病发布；自动回滚；token/墙钟/波次总预算。

### ADR 0037: 安全并行与 landing 协议

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #431

**Context**：rc.6 已有 per-repo `maxLiveWorkers`、scope overlap 保守检查、单 merge intent/git mutex、逐 mission gate；没有车道/风险配置；rc.4 波次把 10 个 mission 串成一条链。

**Decision**：并行单位是 mission：deps 满足且写 scope 不重叠的独立节点可在各自 worktree 并行；不同 mission worker/reviewer、只读任务、不同 repo 可并行；每 repo landing/merge、rebase/reconciliation、共享 git 变更、state 提交、teardown/cleanup、自动写入串行；逐 mission gate，不批量合并；每次 land 后重查 base，stale-base/冲突按 #427 处理；只按声明写 scope 判重叠，只读共享文档/类型不串行；scope 求窄，共享写目标归专门节点/真实依赖；失败/取消隔离到节点及下游；post-merge 基础分支失败暂停 landing + repair mission；收益用 #428 度量 + landing 争用诊断，无静态阈值。

**Consequences**：并行收益依赖 DAG/scope 质量；不做 per-file lock；跨 repo 自动写入单飞是运行时限制，不是正确性要求。

**Rejected alternatives**：批量合并；per-file lock/docs 豁免；为稳妥自选串行依赖；自动回滚；静态墙钟阈值。

### ADR 0038: 前台例外、注意力与 owner 呈现

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #432、#474

**Context**：rc.6 的 `needsHuman`/holds/events 只对模型可读；inbox 只能由 root 读取；无例外记录、摘要、徽标或非唤醒通知；同步 `userQuestions` 会占住前台区段；DSH Go 只有只读面板。

**Decision**：owner-only 决定集与 root 可裁决的普通例外分层；每条例外一条持久记录（id/类型/scope/紧急度/选项/状态），送达 = 记录 + inbox 通知 + 至多一次 best-effort wake；立即/普通/低三级，阻塞范围最小必要，非紧急同类合并 digest（每个决定单独记录/授权）；owner-origin 通道作答，root 不得代记/自批；owner 决定类问题异步不阻塞；只有 owner-origin 是授权；前台空闲 = live root 无活跃 turn；呈现以持久记录为唯一真相，默认入口 Web Tower 区段与 DSH Go Tower 面板的待办/例外视图，离线 state-dir digest；不依赖 OS 推送/邮件，先用应用内非唤醒面；open 项永不淘汰；紧急项按 id 去重；设置仅 owner 可改；跨设备只在 Tower state 存一处；不改协议、不自动批准、不计 FNDOT。

**Consequences**：需要 Web/Go 读投影与 owner-origin 写路径（G4/G7，P2）；真正的推送需要 owner-attention 通道（G3）；Host 冷/缺席 root 无 tick 的限制不承诺。

**Rejected alternatives**：同步 userQuestions 等 owner；假设非唤醒 UI；root 代答；自动过期/自动批准；定时循环摘要；设备各自保存 ack。

### ADR 0039: 前台非决策占用与自治度度量

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #428

**Context**：Tower 不记录 root turn/usage，无 metrics 命令；rc.4 数字不可复算；#423/#461 数据缺口。

**Decision**：FNDOT = root 会话活跃 turn 中非决策/非汇报的时长；按 Host `turn/start`→`turn/end`；owner 等待/空闲/后台共享不计；任何 root 实现/写入副作用计入并另记越权；自动归类用 Host source kind + Tower 记录，不主观打分；按交付波次汇总，附 mission/turn 分解；owner 决策延迟与暂停单列；辅指标（墙钟、后台活跃覆盖、平均并发、调度器发起 attempt 比例、人工干预次数、返工轮次、usage/缓存命中率，缺失=未测）；数据源 Host 会话日志 + Tower state；新增 root-turn/决策/汇报/owner-wait 记录、持久波次指标、只读 metrics 命令；Host 只读 turn+usage 导出为缺口（G2）；rc.4 数字仅历史摘要，先采 B1；验收 2 个连续真实波次 + 故障注入下 FNDOT=0、零人工干预、无越权 root 写入、无未审 HEAD、后台续跑、可复算；辅指标不设墙钟阈值；失败回退人工门控。

**Consequences**：需要 Host 会话日志读取与持久波次记录；未关闭 turn 标未知；FNDOT=0 是硬验收。

**Rejected alternatives**：按进程存活/空闲计时；主观内容打分；rc.4 摘要当基线；静态墙钟阈值。

### ADR 0040: 强制执行、默认值与采用门槛

- Date: 2027-01-02
- Status: Accepted（owner 确认 2027-01-02；待实现波次落地）
- Deciders: Tower owner（2027-01-02 确认）
- Refs: #467

**Context**：rc.6 的 root 可调用全部 tower 方法、可关 mode；`autoMerge` 默认 false；无 dogfood/不变量 CI；无 kill switch；`/implement-spec` 止于 PR；Host 冷 root 不恢复。

**Decision**：四层强制（状态/Actor 硬拒绝、能力移除、仓库/CI 门禁、检测纵深）；强制始终启用、无“可选自治模式”；有 owner delivery grant 的波次内自动返工/恢复/合并/安全清理默认开，发布准备仅显式 release intent；`/implement-spec` 改为入队并返回；根回合结束≠取消；H2/H3/H4 作 P1 前置，此前只承诺 live-idle 与重开会话续跑；dogfood 验收（先红后绿、独立评审员+CI+owner）；违规响应（拒绝/门禁失败/记录升级/严重违规暂停 repo 自动化）；`ownerEmergencyGrant` 边界；发布/回滚（强制执行不可关，自动化由 grant 驱动，灰度只按 repo，回退触发后回人工门控、不自动恢复）；Phase 0/1/2。

**Consequences**：需要实现 P1 机制与 Host 契约（G1/G2/G5）；pilot 前不默认自动合并；强制与自动化分离，kill switch 只关自动化。

**Rejected alternatives**：可选自治模式；只靠文案/自觉；git 作者/共享 token 当主证明；全局开关关强制执行；手工救火替代机制。

## 6. 决策追溯表

| 票 | 决定 | 工作包 | 验收 |
|---|---|---|---|
| #425 | Host 事实与 H1–H5 | §3 | 研究记录 |
| #426/#437 | 所有权/接管/未知存活（rc.6 已实现） | WP4/WP6 | ownership/fence 测试 |
| #427 | 有界自动返工与自动合并边界 | WP4/WP5 | 返工/合并集成测试 |
| #428 | FNDOT 与度量口径、B1 | WP8 | metrics 脚本 + 2 波 dogfood |
| #429 | 持久输入契约与 manifest | WP3 | snapshot/digest 测试 |
| #430 | 否决 live 更新；消息非绑定 | WP3 | 输入契约测试 |
| #431 | 安全并行与 landing | WP6 | 并行/landing 集成 |
| #432 | 例外与注意力合同 | WP7 | 例外记录/owner-origin 测试 |
| #465 | 根代理边界、integrator、ownerEmergencyGrant | WP1/WP2 | ACL 负例 + root 工具面 |
| #466 | 交付关闭与发布准备 | WP5 | 交付/发布准备集成 |
| #467 | 防绕过、默认、验收、节奏 | WP1/WP2/WP9 | dogfood + CI 不变量 |
| #471 | attempt 次数上限；profile 模型池 | WP4/WP10 | attempt 上限测试 |
| #474 | owner 呈现与非唤醒通知 | WP7 | 视图/摘要/提醒测试 |

## 7. 边界与未决

- 不在本图：产品代码、配置/schema、工具实现、最终 ADR 接受投票（后续实现波次）；重开 ADR 0013/0019/0027 等基本决定；绕过 gate 提速；实现 DSH Host 改动或长期维护 fork；与前台自治/并行无关的愿望清单。
- 已知开放问题：#423、#459–#464、#469、#473；#462 的未审增量需独立评审或 owner 限定豁免。
- Host 缺口见 §3；Host 侧能力（G1/G2/G5）是 P1 前置，G3/G4/G7 是 P2。
- 本文件是决策汇编；决策包与 ADR 草案 0034–0040 已由 owner 于 2027-01-02 确认。最终 ADR 文本、编号、docs/adr 落地与接受记录由后续实现波次完成（按 #465 由 worker mission 写入仓库）。
