# DSH Go 原生界面

[English](../../reference/dsh-go.md)

状态：只读适配（[ADR 0023](../../adr/0023-dsh-go-native-read-only-adaptation.md)、#360）随 2.15.0 发布，并存在于 3.0.0-rc.1。它已在真实 DSH Go App 上通过实机验证：App **2.3.3** build **12231739**、桥接 **0.5.0**、引擎 DSH **0.3.0-rc.2**（Node 24.22.3），已安装 `dsh-tower@3.0.0-rc.1`；只读界面已渲染。桌面版 rc.3 不改变这些 App 事实，也未在手机上验证。兼容性仍以已发布的协议 schema 和确定性的假桥接测试为准。已接受的 [ADR 0030](../../adr/0030-dsh-go-native-controls-and-settings.md) 定义了原生写入控制与专用设置面板的设计；这些功能**尚未实现**，本页不宣称任何写入已启用。2026-12-25 与 2026-12-29 的后续设备探针验证了回调作用域绑定、绑定的视图 v2 表单控件、两个输入框动作入口、处理函数返回的面板导航、通过整表数据绑定保持状态相符的实时动作列表、Tower 概览自身生产数据源的两秒刷新节奏及实时模式切换、Host 设置的读取与原子多字段写入及带类型的过期 revision 拒绝、惰性的面板实时数据订阅、`refresh` 效果，以及退到后台和屏幕旋转期间的持续投递。2026-12-29 的探针还观察到 Host 审批界面渲染、可区分的接受/拒绝答案，以及取消映射为 `ASK_CANCELLED`，但没有触发服务不可用/no-provider 路径；因此需要审批的控件仍不启用。证据及其余限制记录如下。

## 安装与运行

原生界面随普通的 `dsh-tower` 包发布，无需安装第二个包。按普通 bundle 的方式在 DSH Go 中安装并启用 `dsh-tower`，重启 DSH Go，并确认宿主提供可选的 `dshGo` 桥接。清单的目标最低 App 版本为 DSH Go 2.1.0（`dshGo.minApp: "2.1.0"`）。下文的真实设备证据记录于 App 2.3.3；桌面版 3.0.0-rc.3 尚未在手机上验证。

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

当前 3.0 工具通过 `output.presentationMeta(args, value)` 返回 `{ "dsh-go/view": <view> }`，附加只读的原生工具卡片：`tower_mode` 保留会话模式卡片，`tower_script` 拥有有界的 ok/error/detached/输出预览卡片，且绝不包含脚本代码或原始错误细节；可选的直接 `tower_reload` 仍走通用行。已退役的 2.x 工具名不再是卡片来源：其构建器与夹具已随工具移除（#391，ADR 0025/0026），未注册的工具名不产生视图也不产生元数据。卡片元数据不需要清单条目，也不依赖 `ctx.dshGo`：DSH Go 从结果读取它，DSH Web 忽略它并保持既有渲染。

每张卡片都是对已经返回的结果的纯函数、确定性摘要：`tower_mode` 汇总模式、版本、所有权/工作区状态与被拒绝工具计数；`tower_script` 汇总成功/失败状态、输出长度、detached 状态、错误类型与有界输出预览。构建器不读取文件、环境、Tower 状态或日志，不修改参数或结果，也不包含指令、提示词、脚本代码、原始错误细节、git 补丁、缺陷说明正文、报告正文、绝对文件系统路径、令牌或密钥。未知、畸形、抛错或无法表示的结果形状不产生视图，App 因此回退到通用工具行；构建器故障永远不会传播到工具调用。

工具卡片遵循已发布协议的预算：视图 JSON 不超过 8 KiB（8192 个 UTF-8 字节）、组件节点不超过 40 个、组件层数不超过 6 层，仅使用只读 v1 组件（带短标题的根 `stack`、指标 `row`，以及至多一个小的 `keyValue` 或 `list` 明细块）。卡片没有动作、按钮、选项、输入、数据绑定、HTML、CSS 或客户端代码。

`presentationMeta(args, value)` 没有语言参数，因此卡片标题和指标标签使用语言无关的字段键、ID、布尔值、数字和短技术字面量（例如 `mode`、`pluginVersion`、`ok`、`chars`、`detached`、`error`、`output`）。文字本地化仍由上述清单、输入框状态条和概览面板承担；卡片不会在工具结果中自行生成翻译句子。卡片元数据不改变工具输出 schema 和 Web 渲染器。

## 数据来源、作用域与刷新

数据只来自现有的只读 `towerUi` Host 服务（`domain/tower-ui-projection.js`，ADR 0022）。桥接在每次读取时惰性解析 `ctx.get('towerUi')`，以 limit <!-- tower-const:DSH_GO_SNAPSHOT_LIMIT -->20<!-- /tower-const --> 调用 `snapshot({ sessionId, limit }, signal)`，并且只使用当前订阅自身的 `scope.sessionId`；缺少会话时绝不读取其他会话或仓库。不会打开 Tower 状态文件、活动日志、锁或模式存储，也不会调用任何写入或动作 API。

面板或状态条的数据回调一旦订阅就立即开始第一次读取，并在其完成后发出模型。订阅期间以固定的 <!-- tower-const:DSH_GO_REFRESH_INTERVAL_MS -->2000<!-- /tower-const --> 毫秒（两秒）间隔重读，且不会与前一次在途读取重叠；只有完整序列化载荷发生变化时才发出数据。取消订阅或卸载插件会清除定时器、通过 `AbortSignal` 中止在途读取并丢弃迟到结果。不引入任何新的配置键、状态 schema 字段、事件或组件。

预算：面板数据模型不超过 32 KiB；静态 v1 视图不超过 32 KiB、<!-- tower-const:DSH_GO_OVERVIEW_MAX_NODES -->120<!-- /tower-const --> 个组件、深度 <!-- tower-const:DSH_GO_OVERVIEW_MAX_DEPTH -->8<!-- /tower-const -->；状态条文字不超过 <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> 个码点。任何可见故障——缺少 `towerUi` 服务、快照被拒绝或快照结构异常——都降级为明确的不可用模型，不会向桥接抛出异常。

## 当前版本的只读范围与有意省略项

当前版本仍为只读：不会切换 Tower 模式或所有权、回应审查、派生 worker、合并或修改设置。这些操作仍以 Host 工具与配置、以及 DSH Web 界面为权威。`towerUi` 保持只读，这一点不变。

当前清单与桥接切片有意不包含：模式切换或任何写操作、原生设置或设置面板、被拒绝工具行、临时悬浮层或 toast、回合脚注、消息/会话动作以及输入框工具。两张现役原生工具卡片（`tower_mode`、`tower_script`）通过 `output.presentationMeta` 单独提供（见上文），不占用清单槽位，也不经过桥接注册。

已接受的 [ADR 0030](../../adr/0030-dsh-go-native-controls-and-settings.md) 定义了首个实现切片：在概览面板上按目标状态进入/离开模式，以及通过 Host 设置服务编辑七个允许字段的专用 `tower-settings` 面板。该记录只定下设计，**尚未实现**：目前不存在任何写入控制、设置处理函数、新清单条目或设置表单，本页也不宣称其中任何一项已启用。2026-12-25 与 2026-12-29 的后续探针确认了回调作用域、绑定的视图 v2 控件、两个各自打开面板的输入框动作、处理函数返回的面板 `open`、通过绑定到 `actions.items` 的完整 `data.actions` 列表保持状态相符的实时模式动作、Tower 概览自身生产数据源的两秒读取与跨模式变化更新、Host 设置的读取与原子多字段写入及带类型的过期 revision 冲突、惰性的实时面板数据订阅、`refresh` 效果，以及退到后台和旋转期间的持续投递。首个切片所需的实机机制因此已有证据，可以按 ADR 中的设计决定和确定性测试义务进入实现；本记录不启用任何原生写入。G5 证据仍不完整：已观察到审批渲染、接受/拒绝和取消，但未触发服务不可用/no-provider；需要审批的后续控件仍不启用，也不在首个切片内。

## 真实设备证据（App 2.3.3）

以下证据记录于 #371：DSH Go App **2.3.3** build **12231739**、桥接 **0.5.0**、引擎 DSH **0.3.0-rc.2** / Node **24.22.3**、语言 zh-CN、已安装 `dsh-tower@3.0.0-rc.1`。桌面版 3.0.0-rc.3 未在手机上验证；这些是 App 2.3.3 的事实。之后的包版本或桌面版本未因此获得手机实机验证。

**已验证的只读行为**

- 输入框状态条渲染了动态文本 `Tower 开启 · 2 任务线`，色调为 `good`；不同色调在实机上显示为可区分的颜色。该状态条在一轮对话生成期间隐藏，并与多个插件的状态条共享一个轮换槽位（三个探针状态条加 Tower 参与轮换，第四个始终未进入轮换，因此观察到的上限很可能是四个，并非承诺）。声明了 `panel` 的状态条被点按后会打开对应面板；Tower 状态条声明的是 `tower-overview`。
- `Tower 状态` 输入框胶囊在 zh-CN 空闲状态下可见，生成期间与状态条一起隐藏；点按通过静态 `open` 效果打开 Tower 概览面板。
- `tower-overview` 以整页面板打开，并渲染任务线计数指标与任务线行。在所有者协助的验证中，`chat.panel` 也能从会话「插件」胶囊内联渲染该面板。这一轮尚未实测状态变化期间的有界 2 秒刷新、旋转以及退到后台/离开面板后的行为；后续通用面板探针确认了实时订阅数据源可跨越这些转换持续投递，2026-12-29 的探针则验证了 Tower 概览自身的生产数据源在订阅期间每两秒重读、无需重开便在下次读取时把打开的面板从关闭更新为开启，并在退到后台、旋转与关闭/重开期间持续工作。
- 原生 `tower_mode` 与 `tower_script` 卡片渲染了只读、语言无关的字段摘要，包括 mode/version/denied/workspace 字段以及有界的脚本输出预览；非卡片工具保持通用原生行，卡片正文未出现脚本代码、密钥或绝对路径。

**已观察到的交互限制与未验证项**

- 面板的 `actions` 按钮、`options` 选择与 `confirm` 载荷都会调用处理函数；`toast`、`insert` 和静态清单 `open` 有效。从面板回调返回 `command` 没有任何效果。第一轮未实测 `copy`、`link`、`patch`、`refresh` 效果与延迟 `pending`，且已观察到的回调载荷中没有 `userGesture` 字段。后续探针确认了 `confirm` 的两个结果（`confirmed:true` 与 `confirmed:false`）、处理函数返回 `open: 'panel:<id>'` 的面板跳转有效，以及 `refresh:true` 会让 App 重新请求视图。
- App 在协商能力中声明了 `settings.items`，但它在 2.3.3 上并不是可编辑的设置界面：插件详情的设置页明确提示此处不支持设置；一个声明了三个设置项的一次性探针未渲染任何控件，真实会话中也从未收到 settings-data 请求。对 Tower 而言，通用插件设置路径目前走不通。
- 2026-12-25 手机侧代理验证了 `(scope, event)` 回调：`scope` 只有 `sessionId`（且等于打开面板的会话），`event.locale` 存在，`event` 中没有 `userGesture`；`<form>` 内的 `toggle`、`select`、`number` 可以编辑并提交带类型的 `data.*` 值，包括 `false` 与数字。输入必须通过数据绑定（`value: {}` 加 `bind` 路径）并使用 Host 通过面板 `data` 推送的新鲜设置：使用字面量 `value` 时，重新打开的表单仍显示写入前的旧值。Host 的 `ctx.get('settings')` 暴露 `describe()`/`mutate()`；`tower-host` 出现在 revision 0，由面板回调发起的 Host 设置写入持久化到 `cordis.patch.yml`。在请求上下文之外写入会失败，且只有 `volatile()` 字段可写。
- 使用两个 volatile 字段的后续面板探针确认了 Host 设置的原子性与冲突处理：同一个 `mutate` 携带两条 `set` 操作、基于 revision 0 提交时，两个字段一起提交成功并前进到 revision 1；携带过时 revision 的写入被拒绝，抛出 `SettingsConflictError`，`code: "SETTINGS_CONFLICT"`，带有 `expected`/`actual`；基于 revision 1 的两条 `set` 操作恢复两个值并前进到 revision 2。一个每秒向面板推送数据的回调数据源证实了惰性订阅（打开前无回调，打开时恰好建立一个 `panel-data` 订阅）、通过数据绑定文本/`keyValue` 字段实时刷新、退到后台约五秒和屏幕旋转期间持续投递且没有反复重订阅，以及保存处理函数返回 `refresh:true` 后约 10 ms 重新请求视图。该实时探针显示的是绑定文本字段，而不是重建后的 `actions` 列表。
- 2026-12-29，一个概览风格探针把一个 `actions` 区块的完整 `items` 列表绑定到 `data.actions` 数组，该数组在状态 `off` 配进入动作与状态 `on` 配退出动作之间交替。所有者确认按钮标签跟随状态；重复点按送达当前绑定的 `enter`/`exit` id，且没有数据推送要求重新请求视图（共 72 次数据推送、12 次 `panel-view` 请求）。已验证机制是把整个 `actions.items` 绑定到完整 `data.actions`；逐项绑定被本地检查器拒绝且未在 App 上测试。对实时 `towerUi.snapshot` 服务进行内存中的透传追踪还验证了 Tower 概览生产数据源：订阅期间每两秒重读一次，符合 `DSH_GO_REFRESH_INTERVAL_MS = 2000`；无需重开便在下次读取时把打开的面板从 Tower 关闭更新为开启，并在退到后台、旋转及关闭/重开期间持续工作。该轮仍未实测：面板打开期间切换到另一会话、面板打开期间禁用 Tower 插件，以及概览的不可用状态。
- 2026-12-29，一个一次性 model-facing 工具调用了 Tower 审批门禁使用的同一 `userQuestions.ask({ agent, signal, questions })` 通道。App 渲染了标题、问题、`detail` 与两个选项；允许与拒绝返回可区分的已选标签，所有者拒绝后续问题时产生 `UserQuestionError`，`code: "ASK_CANCELLED"`，工具结果为错误。该设备未触发服务不可用/no-provider，已观察取消之外的 abort/unanswered 路径也未新近确立。因此 G5 仍是部分证据：审批渲染、接受/拒绝与取消已验证，而需要审批的控件仍不启用，直到缺失的零副作用证据得到确立与接受。其他未实测项包括 EN 语言渲染、`session.tab` 作为独立放置位置，以及候选槽位（`composer.tools`、`session.actions`、`message.actions`、`turn.note`、聊天页浮层、assets、被拒绝工具行）；这些都不是首个切片的必需项。
- 市场路径未经验证：报告期间 App 市场列出的是 `dsh-tower 2.12.0`，没有 adapted 标记，而设备实际运行的是 `3.0.0-rc.1`。市场发布仍由 #371 跟踪。

当前版本不存在任何原生写入控制或设置面板。ADR 0030（状态：Accepted）定义了首个切片，但尚未实现。首个切片必需的实机机制 G1-G4 现在已有证据，因此可按 ADR 进入实现；本记录不启用任何原生写入。G5 仍是部分证据，需要审批的后续控件在所需门禁得到确立与接受之前，原生端仍不可用。

## 验证边界

对只读适配而言，已发布协议 schema 与确定性的构建器/假桥接测试仍是权威，现有 DSH Web 插件测试套件必须保持绿色。上述真实设备证据只记录在 App 2.3.3 与 `dsh-tower@3.0.0-rc.1` 上实际观察到的内容；它不构成对之后版本的手机实机验证。动作列表更新与 Tower 概览生产数据源此后已在产品界面上得到验证。设备上仍未实测的是面板打开期间的会话切换或插件禁用、概览的不可用状态、EN 语言渲染、`session.tab` 作为独立放置位置、其余候选槽位，以及服务不可用/no-provider 与其他未演练的审批失败关闭路径。缺失的这些观察都不阻塞首个切片的机制；需要审批的后续控件仍不启用。已接受 ADR 0030 的任何实现都必须补充自己的纯构建器、Host 动作、设置、假桥接与实现证据，本页才会把某项写入或设置控制描述为已启用。
