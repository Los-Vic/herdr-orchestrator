# herdr-orchestrator

[Pi](https://pi.dev) 扩展包：基于 [Herdr](https://github.com/herdr-dev)（`hc` / `herdr-app`）实现角色化子 Agent 分屏编排、安全防撞护栏与模型档位切换。

## 功能概览

- **`herdr_dispatch` 工具**：按 `harness.json` 中定义的角色启动或复用子 Agent 终端，自动完成模型/thinking/工具权限注入；支持单任务 `wait: true` 同步等待，以及 `workers` 数组一次并行派发并默认同步汇聚等待。
- **Master-Stack 分屏布局**：自动将子终端排布到右侧分屏栈（超出 `maxStackPanes` 时优先回收空闲只读窗格，否则回落到新 Tab），并支持任务完成后自动清理（`autoCloseOnDone`）。
- **长任务落盘**：当任务描述超过 `taskFileThreshold` 字符或 `taskFileLineThreshold` 行时，自动写入 Markdown 任务单并指示子 Agent 读取执行，避免终端输入截断。
- **轮次预算提示**：角色配置 `maxTurnsHint` 时，自动向任务文本注入聚焦收口提示（任务已含预算提示时自动去重）。
- **多层安全护栏**：
  - 只读角色拦截 `write` / `edit`
  - 子角色默认拦截 `git commit/push/merge/rebase/reset/...` 与嵌套派生子终端
  - 主会话**单写者防撞锁**：当可写子终端正在工作时，拦截主会话对工作区文件的并发修改
- **快捷斜杠命令**：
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
pi install git:github.com/Los-Vic/herdr-orchestrator@v0.3.0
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

将仓库中的 `harness.example.json` 复制到 `~/.pi/agent/harness.json`（全局配置），并按本机 `pi --list-models` 输出调整 `tiers` 中的 `provider` 和 `model`：

```bash
cp harness.example.json ~/.pi/agent/harness.json
```

### 配置分层与优先级（后者覆盖前者）

1. 全局配置：`~/.pi/agent/harness.json`（或 `$PI_CODING_AGENT_DIR/harness.json`）
2. 项目配置：`<cwd>/.pi/harness.json`（任意键设为 `null` 可删除上层定义）
3. 环境变量覆盖：`PI_HARNESS_TIER_<TIER_NAME>=<provider>/<model>[:<thinking>]`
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
| `roles.<id>` | 子 Agent 角色：`tier`、`terminal`、`placement`（`split\|tab\|bg`）、`writable`、`singleton`、`tools`、`prompt`、`thinking`、`maxTurnsHint`、`waitTimeout`、`allowGitCommit`、`allowNestedDispatch` |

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
    ├── config.ts         # harness.json 分层加载与环境变量覆盖
    ├── guards.ts         # 子角色权限护栏与主会话单写者防撞锁
    └── herdr-cli.ts      # hc / herdr-app CLI 封装与分屏布局控制
```
