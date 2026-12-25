# herdr-orchestrator

[Pi](https://pi.dev) 扩展包：基于 [Herdr](https://github.com/herdr-dev)（`hc` / `herdr-app`）实现角色化子 Agent 分屏编排、安全防撞护栏与模型档位切换。

## 功能概览

- **`herdr_dispatch` 工具**：内置 `implementer`、`scout`、`reviewer` 三个开箱即用预设角色（无需手动创建 `harness.json` 即可启动），未配置对应 `tiers` 或设为 `"inherit"` 时自动继承主会话模型与 thinking；支持单任务 `wait: true` 同步等待，以及 `workers` 数组一次并行派发并默认同步汇聚等待。
- **Master-Stack 分屏布局**：自动将子终端排布到右侧分屏栈（超出 `maxStackPanes` 时优先回收空闲只读窗格，否则回落到新 Tab），并支持任务完成后自动清理（`autoCloseOnDone`）。
- **长任务落盘**：当任务描述超过 `taskFileThreshold` 字符或 `taskFileLineThreshold` 行时，自动写入 Markdown 任务单并指示子 Agent 读取执行，避免终端输入截断。
- **轮次预算提示**：角色配置 `maxTurnsHint` 时，自动向任务文本注入聚焦收口提示（任务已含预算提示时自动去重）。
- **多层安全护栏**：
  - 只读角色拦截 `write` / `edit`
  - 子角色默认拦截 `git commit/push/merge/rebase/reset/...` 与嵌套派生子终端
  - 主会话**单写者防撞锁**：当可写子终端正在工作时，拦截主会话对工作区文件的并发修改
- **快捷斜杠命令**：
  - `/roles [list | show <id> | add [id] | edit [id] | remove [id] | reset [id] | tiers | init [global|project]]`：交互式查看、增删改、恢复内置角色、管理模型档位（`tiers`）与一键初始化 `harness.json`
  - 动态模型档位切换（默认 `/plan`、`/deep`、`/exec`，可在末尾追加 thinking 等级如 `/plan high`）
  - `/workers [status | clean [all] | kill <name|all>]`：查看、清理或终止子终端
  - `/focus [name]`：将 Herdr 窗口焦点切换到指定子终端
- **状态栏提示**：主会话实时展示活跃子终端状态，子会话显示 `role:<id>`。

## 前置依赖

- Pi (`@earendil-works/pi-coding-agent`)
- `hc`（`herdr-core` CLI），且会话运行在 Herdr 终端内（存在 `HC_TERMINAL_ID`）
- `herdr-app`（可选；存在时启用分屏/Tab 布局与焦点控制，缺失时自动回落为后台运行）

## 安装

### 从 GitHub 安装

```bash
# 跟随默认分支
pi install git:github.com/Los-Vic/herdr-orchestrator

# 锁定到指定版本 tag
pi install git:github.com/Los-Vic/herdr-orchestrator@v0.4.0
```

临时试用（不写入配置）：

```bash
pi -e git:github.com/Los-Vic/herdr-orchestrator
```

### 从本地仓库安装（开发模式）

```bash
pi install /path/to/herdr-orchestrator
```

本地路径安装不会复制文件，修改仓库代码后在 Pi 中执行 `/reload` 即可生效。

## 配置

**开箱即用，零配置可用**：包内已预置 3 个正交默认角色（与 `harness.example.json` 一致）：

| 角色 | 权限 | 并发 | 默认终端名 | 默认档位 | 说明 |
|---|---|---|---|---|---|
| `implementer` | 可写 | 单例 | `impl` | `fast` | 按确定性施工单修改代码与配置 |
| `scout` | 只读 | 可并行 | `scout` | `lite` | 检索文档、代码与调用链（`maxTurnsHint: 12`、只读工具集） |
| `reviewer` | 只读 | 单例 | `review` | `plan` (`thinking: medium`) | 独立代码审查（`maxTurnsHint: 12`、只读工具集） |

当未配置 `tiers`、角色省略 `tier` 或设为 `"inherit"` 时，子 Agent 会自动继承当前父会话激活的模型与 thinking 等级。若已配置部分 `tiers` 但某角色引用的档位缺失，也会自动回退到父会话模型并在结果中附带 `tierFallbackWarning`。

### 使用 `/roles` 交互式管理（推荐）

无需手写 JSON，直接在 Pi 内执行：

- `/roles` / `/roles list`：列出所有生效角色、来源（`builtin` / `global` / `project`）、解析后的模型与权限
- `/roles show [id]`：查看单个角色完整字段
- `/roles add [id]`：交互式向导创建自定义角色
- `/roles edit [id]`：循环菜单按字段增量修改并写入配置
- `/roles remove [id]`：删除自定义角色，或以 `null` 屏蔽内置/上层角色
- `/roles reset [id]`：清除覆盖/屏蔽并恢复默认
- `/roles tiers`：从当前 Pi 可用模型列表管理 `tiers` 档位
- `/roles init [global|project]`：一键交互式初始化 `harness.json`

也可将仓库中的 `harness.example.json` 复制到 `~/.pi/agent/harness.json` 手动配置：

```bash
cp harness.example.json ~/.pi/agent/harness.json
```

### 配置分层与优先级（后者覆盖前者）

1. 内置预设：`BUILTIN_ROLES`（`implementer` / `scout` / `reviewer`）
2. 全局配置：`~/.pi/agent/harness.json`（或 `$PI_CODING_AGENT_DIR/harness.json`）
3. 项目配置：`<cwd>/.pi/harness.json`（角色设为 `null` 可屏蔽内置/上层角色；可选字段如 `tools`、`thinking`、`maxTurnsHint`、`waitTimeout`、`description`、`prompt` 设为 `null` 可清空继承值，`tier` 设为 `null` / `""` / `"inherit"` 可切回继承父会话模型）
4. 环境变量覆盖：`PI_HARNESS_TIER_<TIER_NAME>=<provider>/<model>[:<thinking>]`
   - 例如：`PI_HARNESS_TIER_FAST=google/gemini-2.5-flash:low`

### 单任务同步 / 并行批量汇聚最佳实践

- **单任务派单**：传 `wait: true`（可按需指定 `waitTimeout`），一次工具调用即可等待回报、自动回收并在未走 `hc send` 时抓取尾部屏幕输出（`tailOutput`），省去父会话胶水轮次。
- **并行多任务派单**：优先使用单次 `herdr_dispatch({ workers: [{ role, task, name? }, ...], wait: true })` 一步完成并行派发与汇聚等待（`workers` 模式默认 `wait: true`；未传 `name` 的非单例角色会自动编号为 `<terminal>-1`、`<terminal>-2`）。仅在需要“先到先处理”流式响应时，才传 `wait: false` 并配合独立的 `hc wait --children any --timeout 600` bash 轮次；严禁把 `hc wait` 与其它工具混在同一批调用。
- **避免重复劳动与读屏轮询**：派单后主会话不重复做子代理正在执行的调查/审查，也不中途循环执行 `hc read`。

### 主要配置字段

| 字段 | 说明 |
|---|---|
| `commands` | 注册为 `/<name>` 的档位切换命令，指向 `tiers` 中的某个档位 |
| `layout.maxStackPanes` | 右侧分屏栈最大窗格数（默认 `3`） |
| `layout.taskFileThreshold` | 超过该字符数自动落盘为 Markdown 任务单（默认 `2500`） |
| `layout.taskFileLineThreshold` | 超过该行数自动落盘为 Markdown 任务单（默认 `40`） |
| `layout.defaultWaitTimeout` | `wait: true` 时的默认等待超时秒数（默认 `600`） |
| `layout.autoCloseOnDone` | 子终端完成任务后是否自动关闭窗格并清理（默认 `true`） |
| `layout.taskDir` | 自定义任务单目录（默认存放于 `~/.pi/agent/herdr-tasks/<workspace-hash>`） |
| `tiers.<id>` | 模型档位：`provider`、`model`、`thinking`（`off\|minimal\|low\|medium\|high\|xhigh\|max`） |
| `roles.<id>` | 子 Agent 角色：`tier`（可选或 `"inherit"` 表示继承主会话模型）、`terminal`、`placement`（`split\|tab\|bg`）、`writable`、`singleton`、`tools`、`prompt`、`thinking`、`maxTurnsHint`、`waitTimeout`、`allowGitCommit`、`allowNestedDispatch` |

## 更新与卸载

```bash
# 更新已安装的包
pi update --extensions

# 卸载
pi remove git:github.com/Los-Vic/herdr-orchestrator
```

## 目录结构

```text
herdr-orchestrator/
├── package.json          # Pi package manifest（仅暴露 ./src/index.ts）
├── harness.example.json  # 通用配置模板
├── README.md
├── CHANGELOG.md
├── LICENSE
└── src/
    ├── index.ts          # 扩展入口：工具、命令与生命周期钩子
    ├── config.ts         # BUILTIN_ROLES、四层配置加载、模型继承解析与持久化
    ├── roles-command.ts  # /roles 交互式角色与档位管理命令
    ├── guards.ts         # 子角色权限护栏与主会话单写者防撞锁
    └── herdr-cli.ts      # hc / herdr-app CLI 封装与分屏布局控制
```
