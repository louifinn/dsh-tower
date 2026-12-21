# DSH Go 只读原生界面

[English](../../reference/dsh-go.md)

状态：2.15.0 只读适配（[ADR 0023](../../adr/0023-dsh-go-native-read-only-adaptation.md)、#360）。兼容性以已发布的协议 schema 和确定性的假桥接测试为准；尚未在真实 DSH Go 2.1.0 上验证渲染。

## 安装与运行

原生界面随普通的 `dsh-tower` 包发布，无需安装第二个包。按普通 bundle 的方式在 DSH Go 中安装并启用 `dsh-tower`，重启 DSH Go，并确认宿主提供可选的 `dshGo` 桥接。目标最低 App 版本为 DSH Go 2.1.0（`dshGo.minApp: "2.1.0"`）。

在没有 `dshGo` 桥接的宿主（包括 DSH Web）上，插件的加载行为与之前完全相同：可选的 `ctx.inject(['dshGo'], ...)` 回调不会执行，也不会注册任何原生界面。App 低于 2.1.0 时只隐藏原生贡献，普通插件仍可使用。

## 清单贡献

`package.json.dshGo`（协议 v1）为每个界面声明一个条目：

| 贡献 | Id | 行为 |
|---|---|---|
| `composer.actions` | `tower-open` | 静态 `open` 效果，打开 `panel:tower-overview`；App 本地执行，从不调用处理函数或 Tower 命令。 |
| `composer.strip` | `tower-strip` | 输入框上方的一行状态，最多 <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> 个 Unicode 码点，点按打开 `tower-overview`。 |
| `panels` | `tower-overview` | 只读的 Tower 概览面板，放在 `session.tab` 与 `chat.panel`。 |

清单文字全部为中文/英文双语；不声明 `wants`、`assets` 或额外能力。

## 渲染内容

- **状态条**：`Tower 开启 · 2 任务线` / `Tower on · 2 missions`（零任务：`Tower 开启 · 无任务线` / `Tower on · no missions`）；`Tower 关闭` / `Tower off`；`Tower 不可用` / `Tower unavailable`。计数超过 999 显示为 `999+`，整行不超过 <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> 个码点。开启时色调为 `good`，其余为 `muted`；图标为 `tool`。
- **概览面板**：本地化的标题（`Tower 已开启` / `Tower is on`、关闭或不可用）、任务线 / 进行中任务 / 执行中 / 已完成四项指标，以及最多 <!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const --> 条最近任务线的列表。每行显示 `id · 标题`、本地化的状态 / 执行 / 类型与所有者（如有），以及任务计数，并按 Unicode 码点安全截断。关闭和不可用状态下指标显示为破折号、列表为空；开启但无任务线时显示真实的零计数与空列表。

App 语言以 `zh` 开头时使用中文；其他任何语言都确定性地回退到英文。

## 原生工具卡片

当前 3.0 工具通过 `output.presentationMeta(args, value)` 返回 `{ "dsh-go/view": <view> }`，附加只读的原生工具卡片：`tower_mode` 保留会话模式卡片，`tower_script` 拥有有界的 ok/error/detached/输出预览卡片，且绝不包含脚本代码或原始错误细节；可选的直接 `tower_reload` 仍走通用行。历史 2.x 构建器（`tower_init`、`tower_inspect`、`tower_plan`、`tower_spawn`、`tower_mission`、`tower_review`、`tower_verify`、`tower_test`、`tower_complete`、`tower_merge`）仅作为渲染旧记录结果的纯测试夹具保留，这些已移除工具从不注册（ADR 0025/0026）。卡片元数据不需要清单条目，也不依赖 `ctx.dshGo`：DSH Go 从结果读取它，DSH Web 忽略它并保持既有渲染。

每张卡片都是对已经返回的结果的纯函数、确定性摘要（模式/版本、创建或重锚状态、视图名与计数、任务线状态或裁决、缩写提交号、回执计数、有界缺陷 ID、等待状态与耗时等）。构建器不读取文件、环境、Tower 状态或日志，不修改参数或结果，也不包含指令、提示词、原始输出、git 补丁、缺陷说明正文、报告正文、绝对文件系统路径、令牌或密钥。未知、畸形、抛错或无法表示的结果形状不产生视图，App 因此回退到通用工具行；构建器故障永远不会传播到工具调用。

工具卡片遵循已发布协议的预算：视图 JSON 不超过 8 KiB（8192 个 UTF-8 字节）、组件节点不超过 40 个、组件层数不超过 6 层，仅使用只读 v1 组件（带短标题的根 `stack`、指标 `row`，以及至多一个小的 `keyValue` 或 `list` 明细块）。卡片没有动作、按钮、选项、输入、数据绑定、HTML、CSS 或客户端代码。

`presentationMeta(args, value)` 没有语言参数，因此卡片标题和指标标签使用语言无关的字段键、ID、布尔值、数字和短技术字面量（例如 `mode`、`status`、`ok`、`mergedCommit`、`role`、`checks`）。文字本地化仍由上述清单、输入框状态条和概览面板承担；卡片不会在工具结果中自行生成翻译句子。卡片元数据不改变工具输出 schema 和 Web 渲染器。

## 数据来源、作用域与刷新

数据只来自现有的只读 `towerUi` Host 服务（`domain/tower-ui-projection.js`，ADR 0022）。桥接在每次读取时惰性解析 `ctx.get('towerUi')`，以 limit <!-- tower-const:DSH_GO_SNAPSHOT_LIMIT -->20<!-- /tower-const --> 调用 `snapshot({ sessionId, limit }, signal)`，并且只使用当前订阅自身的 `scope.sessionId`；缺少会话时绝不读取其他会话或仓库。不会打开 Tower 状态文件、活动日志、锁或模式存储，也不会调用任何写入或动作 API。

面板或状态条的数据回调一旦订阅就立即开始第一次读取，并在其完成后发出模型。订阅期间以固定的 <!-- tower-const:DSH_GO_REFRESH_INTERVAL_MS -->2000<!-- /tower-const --> 毫秒（两秒）间隔重读，且不会与前一次在途读取重叠；只有完整序列化载荷发生变化时才发出数据。取消订阅或卸载插件会清除定时器、通过 `AbortSignal` 中止在途读取并丢弃迟到结果。不引入任何新的配置键、状态 schema 字段、事件或组件。

预算：面板数据模型不超过 32 KiB；静态 v1 视图不超过 32 KiB、<!-- tower-const:DSH_GO_OVERVIEW_MAX_NODES -->120<!-- /tower-const --> 个组件、深度 <!-- tower-const:DSH_GO_OVERVIEW_MAX_DEPTH -->8<!-- /tower-const -->；状态条文字不超过 <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> 个码点。任何可见故障——缺少 `towerUi` 服务、快照被拒绝或快照结构异常——都降级为明确的不可用模型，不会向桥接抛出异常。

## 2.15.0 只读范围与有意省略项

本次适配为只读：不会切换 Tower 模式或所有权、回应审查、派生 worker、合并或修改设置。这些操作仍以 Host 工具/配置和 DSH Web 界面为权威。

本清单与桥接切片有意不包含：模式切换或任何写操作、原生设置、被拒绝工具行、临时悬浮层或 toast、回合脚注、消息/会话动作以及输入框工具。选定 Tower 工具的原生工具卡片通过 `output.presentationMeta` 单独提供（见上文），不占用清单槽位，也不经过桥接注册。

## 验证边界

本次改动没有可用的本地 DSH Go 2.1.0 运行时。清单与视图已按已发布协议 schema 验证；数据/视图构建器与可选桥接生命周期由确定性的构建器测试和假桥接测试覆盖；现有 DSH Web 插件测试套件须保持绿色。DSH Go 2.1.0 上的真实渲染与交互仍待在有真实宿主时观察，本页不宣称已完成。
