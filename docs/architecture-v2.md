# herdr-orchestrator v2 架构设计与接口契约

> 状态：Draft for Review  
> 分支：`feat/v2-architecture` (`~/code/herdr-orchestrator`)  
> 核心目标：解除 `implementer` 单例瓶颈，消除进程/分屏冷启动税与主会话中转税，原生适配 **Perforce (P4)** 大型混合工程（Unity/C#、C++/UE、Lua/TS/配置表、`+l` 排他锁资产）与 **Git** 双生态。

---

## 1. 设计原则与核心权衡

1. **计算贴近内存，落盘集中原子化**：
   - 只读侦察（`scout`）、代码审查（`reviewer`）及并发实现（`implementer`）默认运行在进程内 SDK 会话（`inproc`），启动耗时从 `4~10s` 降至 `<5ms`。
   - 并发写隔离不在磁盘复制工作区，而通过 Pi SDK `Read/Write/EditOperations` 构建 **写时复制虚拟覆盖层（CoW Overlay）**，在内存中完成离线三方合并后，通过单次批量 VCS 事务（如 `p4 edit -c <cl>`）原子落盘。
2. **编译验证后置单实例运行**：
   - 并发 `impl` 在 CoW Overlay 内专注代码读写，**禁止并发触发重型构建**（避免打爆内存、争抢 Unity/MSBuild/UBT 编译锁或丢失增量缓存）。
   - 合并落盘后，由引擎在真实工作区（复用热缓存）统一跑 **1 次** `verify` 门禁；若失败，在已 checkout 的可写状态下唤醒热会话原地自修。
3. **100% 向后兼容 v0.5.0**：
   - 原有顶层 `{ role, task }` 与扁平 `{ workers: [...] }`、`harness.json` 配置格式保持完全兼容；所有新能力通过可选字段渐进启用。

---

## 2. 模块拓扑与目录结构

```text
src/
├── index.ts              # 扩展入口、工具注册、TUI 多态进度卡片渲染、/workers 扩展命令
├── config.ts             # 配置 Schema 扩展（runtime / isolation / vcs / verify）与四层合并
├── guards.ts             # 权限护栏：新增 P4_MUTATION_RE、CoW bash 写盘拦截、二进制文件保护
├── report.ts             # herdr_report（兼容 PTY 文件槽位与 inproc 内存回调桥接）
├── herdr-cli.ts          # PTY 模式 CLI 封装：修复批量等待队头阻塞、热终端 /new 重置
├── roles-command.ts      # /roles 交互管理适配新字段
├── runtime/
│   ├── inproc-runner.ts  # 基于 Pi SDK createAgentSession 的进程内极速 Worker 引擎
│   └── pty-runner.ts     # 从 index.ts 抽离的 Herdr 分屏终端 Worker 引擎
├── isolation/
│   ├── cow-overlay.ts    # Worker 写时复制状态机、自定义 Pi Tool Operations、二进制检测
│   ├── merge-engine.ts   # 离线三方合并（diff3 / git merge-file -p）与冲突块行列解析
│   └── bundle-store.ts   # 落盘前持久化补丁包（防 P4 掉线/票据过期丢失产物，支持一键重放）
├── vcs/
│   ├── types.ts          # VcsAdapter 统一接口与预检诊断结构
│   ├── detector.ts       # 自动探测 Perforce / Git / Plain 目录（带会话级缓存）
│   ├── p4-adapter.ts     # P4 批量 fstat 预检（+l 锁/已打开 CL）、独立 Pending CL 创建、批量 edit/add、Unity .meta 巡检
│   └── git-adapter.ts    # Git 状态校验与可选 worktree 后端预留
└── scheduler/
    ├── verify-loop.ts    # 落盘后增量验证命令执行与热会话自愈重试闭环
    └── dag-scheduler.ts  # nodes + dependsOn + {{id.report}} 数据流图调度与异常熔断
```

---

## 3. 配置与工具接口契约（TypeScript Contracts）

### 3.1 `harness.json` 扩展契约 (`src/config.ts`)

```ts
export type WorkerRuntimeMode = "inproc" | "pty";
export type IsolationMode = "none" | "overlay"; // 预留 "worktree"
export type VcsMode = "auto" | "perforce" | "git" | "none";

export interface VcsConfig {
  /** 默认 "auto"：优先检测 P4 (P4CONFIG / p4 info)，其次 .git，否则 none */
  mode?: VcsMode;
  perforce?: {
    /**
     * Changelist 策略（默认 "isolated"）：
     * - "isolated": 自动创建带 `[herdr] <title>` 描述的独立 Pending CL
     * - "default": 直接进入 Default Changelist
     * - "offline": 仅解除本地只读位写盘，不调 p4 Server（事后手动 p4 reconcile）
     */
    changelistPolicy?: "isolated" | "default" | "offline";
    /** 是否对 Assets/ 或 Packages/ 下新增文件缺少伴随 .meta 发出警告（默认 true） */
    warnMissingUnityMeta?: boolean;
    /** P4 CLI 超时毫秒数（默认 10000） */
    timeoutMs?: number;
  };
}

export interface RoleSpec {
  // --- 保留原有字段 ---
  description?: string;
  tier?: string;
  thinking?: ThinkingLevel;
  terminal: string;
  placement: PlacementMode;       // runtime="pty" 时生效: "split" | "tab" | "bg"
  writable: boolean;
  singleton: boolean;             // v2 默认预设中 implementer 与 reviewer 均可设为 false！
  tools?: string[];
  prompt?: string;
  maxTurnsHint?: number;
  waitTimeout?: number;
  autoCloseOnDone?: boolean;
  keepIdleSeconds?: number;
  allowGitCommit?: boolean;
  allowNestedDispatch?: boolean;

  // --- v2 新增可选字段 ---
  /** 执行引擎：默认只读角色为 "inproc"；可写角色单跑默认 "pty" 或 "inproc"，并发 overlay 时强制走 "inproc" */
  runtime?: WorkerRuntimeMode;
  /** 写隔离模式：多可写 Worker 并发时自动升级为 "overlay" */
  isolation?: IsolationMode;
  /** 默认后置验证命令列表（如 ["dotnet build --no-restore", "luac -p ..."]） */
  verify?: string[];
  /** 验证失败时自动打回热会话修复的最大轮次（默认 2） */
  maxRepairTurns?: number;
}
```

> **内置角色默认值调整建议**：
> - `scout`: `runtime: "inproc"`, `writable: false`, `singleton: false`
> - `reviewer`: `runtime: "inproc"`, `writable: false`, `singleton: false`（由 `true` 改为 `false`，支持多视角并发审查）
> - `implementer`: `runtime: "inproc"`（可通过 `harness.json` 切回 `"pty"` 观察单任务分屏），`writable: true`, `singleton: false`, `isolation: "overlay"`（当批次内存在 $\ge 2$ 个可写节点或显式指定时启用 CoW Overlay）

---

### 3.2 `herdr_dispatch` 工具参数契约

完全兼容现有 `{ role, task }` 与 `{ workers: [...] }`，新增隔离、P4 CL 绑定、验证门禁与 DAG 节点依赖支持：

```ts
export interface DispatchWorkerNode {
  /** DAG 节点唯一标识（使用 dependsOn 或模板引用时必填；省略时自动生成 w1, w2...） */
  id?: string;
  role: string;
  /** 支持引用上游节点报告占位符：`{{nodeId.report}}` */
  task: string;
  name?: string;
  title?: string;
  /** 覆盖角色默认 runtime ("inproc" | "pty") */
  runtime?: WorkerRuntimeMode;
  /** 覆盖写隔离策略 ("none" | "overlay") */
  isolation?: IsolationMode;
  /** PTY 模式下复用热终端时是否保留上一轮对话上下文（默认 false：新任务自动重置上下文；返工传 true） */
  continueSession?: boolean;
  /** 上游依赖节点 id 列表；全部完成后才启动当前节点 */
  dependsOn?: string[];
  /** 当前节点（或合并批次）专属验证命令覆盖 */
  verify?: string[];
}

export interface HerdrDispatchParams {
  // --- 单节点模式（向后兼容） ---
  role?: string;
  task?: string;
  name?: string;
  title?: string;
  reuse?: boolean;
  continueSession?: boolean;
  runtime?: WorkerRuntimeMode;
  isolation?: IsolationMode;

  // --- 批量 / DAG 模式（workers 与 nodes 互为别名，向后兼容） ---
  workers?: DispatchWorkerNode[];
  nodes?: DispatchWorkerNode[];

  // --- 批次级控制 ---
  /** P4 落盘目标 Changelist：传数字/字符串表示复用已有 Pending CL（如 "71252"），传 "new" 新建，省略按 vcs.perforce.changelistPolicy */
  changelist?: string | number;
  /** 合并落盘后在真实工作区统一执行的增量验证命令 */
  verify?: string[];
  /** 验证自愈最大重试次数（默认 2） */
  maxRepairTurns?: number;
  /** 最高并发运行中的 inproc 会话数（默认 4，防止瞬间打满模型 API 速率限制） */
  maxConcurrency?: number;

  focus?: boolean;
  wait?: boolean;
  waitTimeout?: number;
  killOnTimeout?: boolean;
}
```

---

## 4. 四大核心子系统详细设计

### 4.1 进程内极速引擎 (`src/runtime/inproc-runner.ts`)

1. **会话构造**：
   - 使用 `@earendil-works/pi-coding-agent` 的 `createAgentSession`：
     - `sessionManager: SessionManager.inMemory(cwd)`（零会话文件垃圾）；
     - `settingsManager: SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true, maxRetries: 2 } })`；
     - `resourceLoader`: 自定义轻量 `ResourceLoader`——继承项目级 `AGENTS.md` / `CLAUDE.md` 与角色 `appendSystemPrompt`，但**不加载外部 UI/桥接扩展**（消除启动耗时与全局副作用），仅注册内存态 `orchestratorGuardExtension`；
     - `noTools: "builtin"` + `customTools`: 按角色 `tools` 白名单/黑名单精确装配 `createReadToolDefinition` / `createEditToolDefinition` / `createWriteToolDefinition` / `createGrepToolDefinition` / `createFindToolDefinition` / `createLsToolDefinition` / `createBashToolDefinition` + 内存直连版 `herdr_report`。
2. **实时流式可观测性**：
   - 通过 `session.subscribe()` 监听工具调用事件（如 `read Assets/Scripts/Foo.cs`、`edit src/bar.cpp`）与轮次计数，节流（150ms）推送至 `herdr_dispatch` 的 `onUpdate`，在主界面卡片内实时展示所有并发 Worker 的当前动作：`⏳ impl-1 [turn 3 · edit PlayerController.cs] | ✓ scout-1 (done 4.2s)`。
3. **PTY 引擎同步升级 (`src/runtime/pty-runner.ts`)**：
   - **消除队头阻塞**：批量等待循环改用 `fs.watch(reportsDir)` 结合短周期 `hc ls --json` 批量状态快照，任一子终端完成立即结算并按策略回收窗格，不再卡在 `pending[0]`；
   - **上下文干净复用**：当 `reuse: true` 且 `continueSession !== true` 时，复用空闲 PTY 终端前先发送 `/new` 清空历史消息，兼具**热进程零冷启**与**零历史 Token 污染**。

---

### 4.2 工具层写时复制与三方合并 (`src/isolation/`)

#### A. `CowOverlay` 文件系统虚拟化 (`cow-overlay.ts`)
每个启用 `overlay` 的可写 Worker 持有独立实例：

```ts
export interface OverlayEntry {
  absPath: string;
  relPath: string;
  /** 首次触碰前主工作区磁盘状态；null 表示磁盘原本不存在该文件（新增文件） */
  baseBuffer: Buffer | null;
  baseSha256: string | null;
  /** 当前 Worker 修改后的最新内容 */
  currentBuffer: Buffer;
}
```

- **解决 P4 只读文件 `access` 陷阱（关键细节）**：
  Pi 内置 `createEditToolDefinition` 默认调 `fs.access(p, R_OK | W_OK)`，遇到 P4 `noallwrite` 只读文件会直接因无写权限报错。
  在 `CowEditOperations.access(absPath)` 中：
  - 若 `overlayMap.has(absPath)` → 直接通过；
  - 否则仅检查底层磁盘 **`fs.constants.R_OK`（可读性）**，若文件不存在仍原样抛出 `code === "ENOENT"` 的错误（保留 Pi 内置的模糊路径拼写回退能力），**绝不要求底层磁盘此刻具备 `W_OK`**。
- **二进制与 `+l` 资产防损护栏**：
  - 在 `writeFile` / `edit` 首次读取 `baseBuffer` 时执行二进制嗅探：若扩展名命中黑名单（`.uasset`, `.umap`, `.dll`, `.so`, `.pdb`, `.png`, `.fbx`, `.bank` 等）或 `baseBuffer` 前 8KB 含 `\x00` 字节（注：开启 Force Text 的 Unity `.prefab`/`.unity`/`.asset` 为纯 YAML 文本不含 `\x00`，可正常编辑；二进制序列化资产含 `\x00` 会被精准拦截），立即报错阻止文本工具损坏二进制资产。
- **`find` / `ls` / `grep` 一致性适配**：
  - `FindOperations` / `LsOperations`：合并底层磁盘结果与当前 `overlayMap` 中新增的文件路径；
  - `GrepOperations`：对未修改文件复用高速 `rg`，同时对当前 Worker 已修改的少量 `overlayMap` 内存缓冲区做正则匹配并替换对应文件命中行，确保 Worker 搜自己刚改过的符号结果一致。
- **Overlay 模式下的 `bash` 护栏**：
  - 允许运行只读查询/静态分析命令，但由 `guards.ts` 拦截重定向写文件（`>`、`>>`、`tee`、`sed -i`、`chmod`、`rm`、`mv`、`cp` 等）并提示使用 `edit` / `write` 工具，确保所有写操作 100% 落在 `OverlayEntry` 追踪范围内。

#### B. 离线三方合并引擎 (`merge-engine.ts`)
当同一阶段 $K$ 个并发 `impl` 结束后，按文件路径归并所有 `OverlayEntry`：

1. **基线漂移校验**：再次计算主工作区磁盘当前文件的 SHA-256，确认与 `baseSha256` 一致（防止运行期间外部人工改了同一文件；若不一致则将该外部版本视为第 0 个分支一并纳入三方合并）。
2. **单写者直通**：某文件仅被 1 个 Worker 修改且基线未变 → 直接采纳 `currentBuffer`（保留原文件换行符风格 CRLF/LF，这对 Windows 下 Unity C# / C++ 尤为重要，避免整文件 diff 污染！）。
3. **多写者同文件三方合并**：
   - 将 `accBuffer`（前序合并结果）、`baseBuffer`、`workerBuffer` 写入系统临时目录（或通过纯内存 `diff3` 算法 / `git merge-file -p --diff3` 纯文件命令，**无需目标目录是 Git 仓库**）：
   - **退出码 `0`（无冲突）**：自动合入双方的非重叠修改；
   - **退出码 `>0`（存在行级重叠冲突）**：解析 `<<<<<<< / ||||||| / ======= / >>>>>>>` 块，记录精确文件路径、行号范围及双方 Worker ID，中止自动写盘并生成 `MergeConflictReport`。

#### C. 断点续传补丁包 (`bundle-store.ts`)
在调用 VCS 落盘**之前**，先把合并后的完整变更集序列化保存至 `~/.pi/agent/herdr-overlays/<timestamp>-<hash>.json`。
- 一旦遇到 P4 票据过期（`Perforce password (P4PASSWD) invalid or unset`）、VPN 断连或远端他人持有 `+l` 锁，工作区保持原状不半途脏写，返回清晰诊断与 `bundleId`；
- 用户处理完登录或锁冲突后，执行 `/workers apply <bundleId>` 即可在 1 秒内无损完成 P4 checkout 与落盘，**绝不浪费已消耗的多 Agent 推理成果**。

---

### 4.3 Perforce 生产级适配器 (`src/vcs/p4-adapter.ts`)

1. **工作区识别（带缓存）**：
   - 检查环境变量 `P4CONFIG` / `P4CLIENT` 或向上查找 `.p4config`，执行 `p4 -ztag info` 验证 `clientRoot` 是否覆盖当前 `ctx.cwd`（结果按 `cwd` 缓存 5 分钟）。
2. **单次批量预检 (`p4 -ztag fstat`)**：
   对所有待修改文件（`existingFiles`）一次性执行 `p4 -ztag fstat <files...>`，单次网络往返同时检查三件事：
   - **远端 `+l` 排他锁冲突**：若 `headType` 含 `+l` 且存在 `otherOpen`（被其他同事打开锁定），**在动任何本地文件前立即中止**，明确报告锁持有者（如 `Locked by user@client`）；
   - **本机已打开状态识别**：若某文件在当前 Client 已经被打开在某个已有 Pending CL（`change !== "default"` 且未显式要求强制迁移），记录该状态——已有写权限的文件无需重复 `p4 edit` 报错，若用户显式指定了目标 `changelist` 则用 `p4 reopen -c <targetCl>` 归拢；
   - **未纳入版本控制的本地文件**：`fstat` 报 `no such file(s)` 的本地私有文件直接走普通写盘，不调 `p4 edit`。
3. **隔离 Pending Changelist 自动创建**：
   - 当策略为 `"isolated"` 且未传复用 `changelist` 号时，通过 `p4 --field "Description=[herdr] <title>" --field "Files=" change -o | p4 change -i` 创建空 Pending CL，解析出新 CL 号（如 `71288`）并在 `herdr_dispatch` 返回详情与卡片标题中显著展示 `P4 CL #71288`。
4. **原子批量解锁与写盘**：
   - 批量执行 `p4 edit -c <cl> <unopenedTrackedFiles...>`；
   - 原子写入所有合并后的文件内容（保持原文件 BOM 与 CRLF/LF 换行符一致！Unity C# 脚本与 VS C++ 头文件对 UTF-8 BOM / CRLF 极其敏感）；
   - 若存在新增文件，批量执行 `p4 add -c <cl> <newFiles...>`；
   - **Unity `.meta` 巡检**：若新增文件路径位于 `/Assets/` 或 `/Packages/` 下，且同批次与磁盘中均不存在对应的 `<path>.meta`，在返回结果附加 `warnings: ["新增 Unity 资产 Assets/.../Foo.cs 尚未生成 .meta 文件，请在编辑器刷新后记得将 .meta 一并 p4 add 至 CL #71288"]`。
5. **`guards.ts` 新增 P4 安全护栏**：
   ```ts
   const P4_MUTATION_RE = new RegExp(
     `${CMD_START}p4(?:\\.exe)?\\s+(?:-[^\\s]+\\s+)*(?:submit|push|revert|sync|update|shelve|unshelve|resolve|integrate|merge|delete|move|rename|clean|reconcile|edit|add|reopen|lock|unlock)\\b`,
     "i",
   );
   ```
   禁止子角色私自修改 P4 仓库状态（所有 `p4 edit/add` 统一收归父会话 `P4VcsAdapter` 在合并阶段执行）。

---

### 4.4 落盘后增量验证与热自愈门禁 (`src/scheduler/verify-loop.ts`)

当 `verify` 非空且合并落盘成功后：
1. 在真实 `ctx.cwd` 按序执行 `verify` 命令（例如 TS 类型检查、`luac -p`、`python -m py_compile`、JSON/YAML 表结构校验，或指定的增量编译脚本）；
2. **全部返回 `0`** → 直接返回最终成功报告（附带 `verifyPassed: true` 与 `changelist` 号）；
3. **任一命令非 `0`** 且 `attempt <= maxRepairTurns`：
   - 无需再走 CoW Overlay（因为相关文件已在 Pending CL 中 checkout 可写，且只有单写者修复会话）；
   - 自动唤醒一个直写模式的 `inproc` `implementer` 修复轮次（若刚才是单 `impl` 则直接复用同一个 `AgentSession` 热上下文 `session.prompt(repairPrompt)`！若是多 `impl` 合并产物则注入合并变更摘要 + 编译报错栈），若修复中需要触碰额外未 checkout 的 P4 文件，由内置写入钩子自动追加 `p4 edit -c <cl>`；
   - 修复完成后自动重跑 `verify`，直至全绿或达到上限后连同诊断上报主会话。

---

### 4.5 数据流 DAG 调度器 (`src/scheduler/dag-scheduler.ts`)

1. **拓扑校验**：派单前执行环检测（Kahn 算法）与节点 ID 唯一性检查、验证模板占位符 `{{nodeId.report}}` 引用的均是其直接或间接祖先节点。
2. **就绪即发（Opportunistic Execution）**：
   - 入度为 `0` 的节点立即进入运行池（受 `maxConcurrency` 信号量控制，默认 `4`）；
   - 任意只读节点完成时，立即刷新下游节点的入度，归零者当场替换 `{{id.report}}` 模板并启动，**不等同层慢节点**；
   - 相邻并发可写 `overlay` 节点组在组内全部完成后自动触发一次 `Merge + VCS Commit + Verify` 屏障，随后解锁下游依赖它们的 `reviewer` 或下一阶段节点。
3. **`blocked` 短路熔断**：若某节点主动调用 `herdr_report({ status: "blocked" })`，所有传递依赖它的未启动下游节点自动标为 `skipped(upstream_blocked)`，避免在错误前提下浪费 Token。

---

## 5. 异常流处理矩阵

| 异常场景 | 系统行为 | 工作区状态 | 恢复方式 |
| :--- | :--- | :--- | :--- |
| **多 `impl` 改同一文件不同行** | `merge-engine` 自动三方合并成功，保留原 BOM/CRLF | 干净写入目标 CL | 无需人工干预 |
| **多 `impl` 改同一文件同一行** | 落盘中止，保存 `OverlayBundle`，返回精确冲突行列与双方代码片段 | **未修改任何磁盘文件** | 主会话审查后单轮消解或 `/workers apply` |
| **同事持有 P4 `+l` 排他锁** | `p4 fstat` 预检拦截，保存 `OverlayBundle`，指明锁持有者 | **未修改任何磁盘文件** | 等同事释放锁后 `/workers apply <id>` |
| **P4 未登录 / VPN 断连** | `p4` 预检失败，保存 `OverlayBundle`，提示执行 `p4 login` | **未修改任何磁盘文件** | `p4 login` 后 `/workers apply <id>` 秒级重放 |
| **`verify` 编译/静态检查失败** | 自动在当前 CL 内启动最多 `maxRepairTurns` 轮热修复并重验 | 已打开在隔离 Pending CL | 超限仍失败时上报主会话，不污染 Default CL |
| **用户按 `Ctrl+C` 中断派单** | `AbortSignal` 级联中止所有运行中 `inproc` 会话与 `pty` 等待 | Overlay 内存态直接丢弃，零残留 | 即刻干净返回 |

---

## 6. 分阶段编码实施计划

为保证每一步都可独立单测验证且风险可控，建议分 **3 个迭代 PR/阶段** 编码落地：

- **Stage 1：`inproc` 极速引擎 + PTY 等待优化 + P4 基础护栏**
  - 实现 `src/runtime/inproc-runner.ts` 与 `src/runtime/pty-runner.ts`；
  - `scout` 与 `reviewer` 默认切换为 `inproc`（`reviewer` 解锁 `singleton: false`）；
  - 修复 PTY 批量等待队头阻塞，支持热终端 `/new` 重置；
  - `guards.ts` 补齐 `P4_MUTATION_RE`；补齐单元测试。
- **Stage 2：`CoW Overlay` + 三方合并 + `P4VcsAdapter`（解锁多 `impl` 并发）**
  - 实现 `cow-overlay.ts`（含 P4 只读 `access` 适配、BOM/CRLF 保持、二进制嗅探）、`merge-engine.ts`、`bundle-store.ts`；
  - 实现 `p4-adapter.ts`（`fstat` `+l` 预检、独立 `[herdr]` Pending CL、批量 `p4 edit/add`、Unity `.meta` 巡检）与 `/workers apply <bundleId>` 命令；
  - 解锁 `implementer` 的 `singleton: false` 并发模式。
- **Stage 3：`Verify` 自愈门禁 + `DAG` 数据流调度器**
  - 实现 `verify-loop.ts` 落盘后自动增量校验与热自修闭环；
  - 实现 `dag-scheduler.ts` 支持 `nodes` + `dependsOn` + `{{id.report}}` 流式触发。
