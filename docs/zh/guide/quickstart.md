# 快速开始

[English](../../guide/quickstart.md) | **简体中文**

前置要求：DSH `0.3.0-rc.4`+、Node.js 24.9+、Git。安装 `dsh-tower` 并重启 DSH（见
[安装](install-upgrade-migration.md)）。

在希望 Tower 管理的仓库根目录启动 DSH（拥有 `<git-common-dir>/dsh-tower/state.json` 的主 checkout）。
会话工作目录就是 Tower 的仓库身份：子目录、把 linked worktree 当作主会话、外来仓库或损坏的 `.git`
都会以 `repo-invalid` 拒绝，并指出所需的根目录。

## 1. 进入 Tower 模式

```
/tower
```

会话会报告 `Tower mode ON`。此时你是控制塔；goal/todo/team 委派工具保留给普通模式。从非 Git
目录进入 Tower 模式是允许的，以便在此初始化，结果会附带在该目录运行 `tower_init` 的提示；在
这个确切目录完成初始化之前，仓库级工具仍会被拒绝。

## 2. 初始化与计划

```
tower_init
tower_plan missions=[{"title":"Feature A","scope":["src/a/**"],"tasks":["implement the feature","commit the change"],"kind":"build"}]
```

`tower_init` 不接受仓库参数，只初始化会话 cwd。自 3.0.0 起显式 `repoRoot` 会作为未声明键以
`invalid-argument` 与 3.0.0 迁移消息拒绝（即使值等于 cwd），请从仓库根目录运行。非 Git cwd 只有在 `init.autoGitInit` 已启用（随包 patch
已开启）且你明确批准 Host 的 `userQuestions` 对话框后才能初始化：对话框给出规范化 cwd 与现有
文件数量，警告现有文件保持未跟踪且绝不会出现在 mission worktree 中，并列出确切步骤——在该 cwd
执行 `git init`，用你配置的 Git 身份（否则回退为 `dsh-tower <dsh-tower@localhost>`）创建一次空的
初始提交，然后执行 `tower_init`。选择 **Initialize anyway** 才会执行，选择 **Cancel** 则目录保持
不变；`auto_git_init:false` 总是拒绝且不弹提示，`auto_git_init:true` 不能覆盖已禁用的策略。拒绝、
取消或未回答返回 `approval-declined` 且不创建任何内容（同一回合重复调用直接失败，后续回合可再次
询问）；没有 userQuestions 服务的 profile 会以 `approval-unavailable` 失败关闭。若获批的 `git init`
之后 `tower_init` 失败，仓库与待决 marker 会保留；在新会话重试时无需再次询问并完成初始化，将授权
记录在可选 `state.authorization` 中（状态 schema 仍为 v5）。损坏的 `.git` 绝不会被当作普通非 Git
目录，已有 Git 仓库但 HEAD 处于 unborn 或 orphan 时会以“先创建初始提交”拒绝，不弹提示也不自动
提交。后续所有仓库级工具只从会话 cwd 解析仓库；workspace 锁绑定只能确认它，绝不能选择另一个仓库；
显式 `repoRoot` 参数完全不被接受（#277）。`tower_plan` 返回 mission id（`M1`）。每个 mission 在 spawn 时获得独立分支和 worktree。
Tower 工具同时接受 `missionId` 与 `id` 两种写法（见[输入别名](../reference/tools.md#输入别名)）。

## 3. 运行 worker

```
tower_spawn missionId=M1 role=worker
```

调用立即返回子代理 id。worker 在 mission worktree 内工作、提交、把任务标记完成，并调用
`tower_complete`；它的最终报告会送回本会话。用 `tower_inspect` 的 `view: "roster"` 视图 观察活动，不要循环轮询。

## 4. 可选：审查

审查策略是插件页 `dsh-tower` 配置区里的一个三态控件：`off`、`optional`（默认）或 `required`；
也可以在 profile 或仓库配置中写 `review.mode`。它是一个控件，不是组件行，也不是三个行。需要严格
流程时设为 `required`，然后：

```
tower_spawn missionId=M1 role=reviewer
```

reviewer 使用只读的 `tower-reviewer` preset，查看 `tower_inspect` 的 `view: "diff"` 视图 并提交 `tower_review`。设为
`review.mode:required` 后，只有 `clean` + `merge` 的结论才允许合并。`optional` 会记录审查但从不
阻塞合并；`off` 是受支持的模式，不会注册 `tower_review`。

旧布尔审查开关是保留一个版本的别名（`true` → `required`，`false` → `optional`；不设置 →
`optional`）。请优先使用 `review.mode`。以 `off` 启动的 profile 需要
重启或重载后才会注册 `tower_review`，但合并门禁会立即改变。完整迁移说明见
[安装、升级与迁移](install-upgrade-migration.md)。

## 5. 门禁、合并与清理

```
tower_inspect   view=preflight missionId=M1
tower_merge     missionId=M1
tower_teardown
```

策略为 `review.mode:required` 时，审查前运行 `tower_inspect` 的 `view: "preflight"` 视图 会报告 `no-review`；干净审查之后应为
`ok:true`。默认 `optional` 时没有审查 blocker。存在其他 blocker 时 `tower_merge` 拒绝合并。
`tower_teardown` 移除已 merged/abandoned 的 worktree 与分支。

```
/tower off
```

## 如果失败

阅读 blocker code 并查阅 [blocker 参考](../reference/blockers.md)。最常见的情况：`stale-base`
（执行 `tower_rebase`；基线已包含的分支属于已落地——`details.landed:true`——改用
`tower_merge({record})` 记录）、`no-review`（仅在 `review.mode:required` 时；spawn reviewer）、
`merge-hook-failed`（重试，或调大 `timeoutMs`）、`tip-moved`（仅在策略为 `required` 时；审查后
分支已变化，需要重新审查）。

工具抛出的错误带 `[tower:<code>]` 前缀；见[错误码](../reference/errors.md)（例如
`preset-missing` 表示安装 bundle 后需要重启 DSH，`not-initialized` 表示先运行 `tower_init`）。

## 可选：仓库级配置

不修改 DSH profile，仓库也能调整 review、merge、worktree 与 spawn 策略。把 JSON 文件放到
`<git-common-dir>/dsh-tower/config.json`（普通检出通常是 `.git/dsh-tower/config.json`）：

```json
{
  "review": { "mode": "required", "maxRoundsPerReviewer": 3 },
  "merge": { "timeoutMs": 1800000 },
  "worktrees": { "root": "D:/tower-worktrees" }
}
```

仓库配置层覆盖 profile 配置；单次工具参数又覆盖两者。完整键表与优先级见
[配置参考](../reference/config.md)。

## 可选：finding

scope 之外的观察用 `tower_finding` 记录。之后可以列出或关闭它们，而不必改代码：

```
tower_finding({op: "list"})
tower_finding({op: "update", id: "F1", status: "fixed", note: "fixed in M2"})
```

状态为 `open → triaged → fixed` / `wontfix`，且 `fixed`/`wontfix` 可重新打开为 `open`。只有控制塔
或 worker 可以修改 finding；reviewer 只能列出和读取。

完整可复制示例：[examples/first-mission.md](../../examples/first-mission.md)（英文）。
