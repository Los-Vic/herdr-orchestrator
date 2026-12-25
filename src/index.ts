import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type HarnessConfig,
  type ResolvedRoleModel,
  type ThinkingLevel,
  VALID_THINKING,
  cloneBuiltinRoles,
  detectCurrentRole,
  getTaskStorageDir,
  loadHarnessConfig,
  resolveRoleModel,
} from "./config.ts";
import { registerOrchestratorGuards } from "./guards.ts";
import { registerRolesCommand } from "./roles-command.ts";
import {
  attachSplitLayout,
  closeWorkerTerminal,
  focusTerminalPane,
  getTabPaneContext,
  getTerminal,
  getWindowFocusStatus,
  listChildTerminals,
  readTerminalOutput,
  reapFinishedWorkers,
  type TerminalDetail,
} from "./herdr-cli.ts";

const TERMINAL_NAME_RE = /^[a-z0-9_-]{1,32}$/;

export const DEFAULT_DEFERRED_REAP_DELAYS_MS: readonly number[] = [
  1500, 2500, 4000, 6000, 10000, 15000, 20000, 30000, 30000,
];

export interface HerdrOrchestratorOptions {
  deferredReapDelaysMs?: readonly number[];
}

interface FooterStatusTracker {
  seq: number;
}

function safeSetFooterStatus(ctx: ExtensionContext, text: string | undefined): void {
  if (!ctx.hasUI) return;
  try {
    ctx.ui.setStatus("herdr", text);
  } catch {
    // Ignore UI status updates after context teardown
  }
}

async function refreshFooterStatus(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  currentRole: string | null,
  preloadedChildren?: TerminalDetail[],
  tracker?: FooterStatusTracker,
): Promise<void> {
  if (!ctx.hasUI) return;

  if (currentRole) {
    if (tracker) tracker.seq += 1;
    safeSetFooterStatus(ctx, `role:${currentRole}`);
    return;
  }

  const parentAddress = process.env.HC_TERMINAL_ID;
  if (!parentAddress) {
    if (tracker) tracker.seq += 1;
    safeSetFooterStatus(ctx, undefined);
    return;
  }

  let children: TerminalDetail[];
  if (preloadedChildren !== undefined) {
    if (tracker) tracker.seq += 1;
    children = preloadedChildren;
  } else {
    const reqSeq = tracker ? ++tracker.seq : 0;
    children = await listChildTerminals(pi, parentAddress, false);
    if (tracker && reqSeq !== tracker.seq) {
      return;
    }
  }

  const liveChildren = children.filter((c) => c.state === "live");
  if (liveChildren.length === 0) {
    safeSetFooterStatus(ctx, undefined);
    return;
  }

  const summary = liveChildren
    .map((c) => `${c.name ?? c.address}:${c.agentStatus ?? "idle"}`)
    .join(" ");
  safeSetFooterStatus(ctx, `hc[${summary}]`);
}

export function buildDispatchPayload(
  cwd: string,
  config: HarnessConfig,
  termName: string,
  roleId: string,
  parentAddress: string,
  rawTask: string,
  maxTurnsHint?: number,
): { messageToSend: string; taskFile: string | null } {
  const parts = [rawTask.trim()];
  if (
    typeof maxTurnsHint === "number" &&
    Number.isFinite(maxTurnsHint) &&
    Math.floor(maxTurnsHint) >= 1 &&
    !rawTask.includes("轮工具调用内收口")
  ) {
    const hint = Math.floor(maxTurnsHint);
    parts.push(`预算约束：请聚焦核心目标，尽量在 ${hint} 轮工具调用内收口并回报，避免无关全量扫描。`);
  }
  const hasSendHint = /\bhc\s+send\b/.test(rawTask);
  if (!hasSendHint) {
    parts.push(
      `完成或受阻时请使用 \`hc send ${parentAddress} -- "<精炼摘要>"\` 向父终端回报，回报后直接用一句话简短结束当前回合，无需在本地终端重复长篇输出。`,
    );
  }
  const fullTask = parts.join("\n\n");

  const lineCount = fullTask.split(/\r?\n/).length;
  if (
    fullTask.length <= config.layout.taskFileThreshold &&
    lineCount <= config.layout.taskFileLineThreshold
  ) {
    return { messageToSend: fullTask, taskFile: null };
  }

  const taskDir = getTaskStorageDir(cwd, config);
  fs.mkdirSync(taskDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = path.join(taskDir, `${termName}-${stamp}.md`);
  const normalizedPath = filePath.split(path.sep).join("/");

  const fileBody = `# Task Specification (role: ${roleId}, parent: ${parentAddress})\n\n${fullTask}\n`;
  fs.writeFileSync(filePath, fileBody, "utf8");

  const compactMessage =
    `请先用 read 工具完整读取任务单 "${normalizedPath}" 并严格按要求执行。` +
    `完成或受阻时必须用 hc send ${parentAddress} -- "<精炼摘要>" 向父终端回报，回报后直接用一句话简短结束当前回合，无需在本地终端重复长篇输出。`;
  return { messageToSend: compactMessage, taskFile: normalizedPath };
}

async function switchModeCommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commandName: string,
  rawArgs: string | undefined,
): Promise<void> {
  let config: HarnessConfig;
  try {
    config = loadHarnessConfig(ctx.cwd);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.ui.notify(`/${commandName}: 配置加载失败 — ${msg}`, "error");
    return;
  }

  const cmdSpec = config.commands[commandName];
  if (!cmdSpec) {
    ctx.ui.notify(`/${commandName}: 当前 harness.json 未定义该模式命令。`, "error");
    return;
  }

  const tier = config.tiers[cmdSpec.tier];
  if (!tier) {
    ctx.ui.notify(
      `/${commandName}: 未找到档位 "${cmdSpec.tier}"，请检查 ~/.pi/agent/harness.json。`,
      "error",
    );
    return;
  }

  let thinking: ThinkingLevel = tier.thinking;
  const arg = rawArgs?.trim().toLowerCase() ?? "";
  if (arg) {
    if (!VALID_THINKING.has(arg)) {
      ctx.ui.notify(
        `/${commandName}: 无效 thinking 等级 "${arg}"，可选: off|minimal|low|medium|high|xhigh|max`,
        "error",
      );
      return;
    }
    thinking = arg as ThinkingLevel;
  }

  const model = ctx.modelRegistry.find(tier.provider, tier.model);
  if (!model) {
    ctx.ui.notify(
      `/${commandName}: 模型注册表中未找到 ${tier.provider}/${tier.model}。`,
      "error",
    );
    return;
  }

  const switched = await pi.setModel(model);
  if (!switched) {
    ctx.ui.notify(
      `/${commandName}: 无法切换至 ${tier.provider}/${tier.model}（请检查凭据）。`,
      "warning",
    );
    return;
  }

  pi.setThinkingLevel(thinking);
  ctx.ui.notify(
    `已切换 /${commandName} [${cmdSpec.tier}] → ${tier.provider}/${tier.model} (thinking: ${thinking})`,
    "info",
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWorkerFinished(detail: TerminalDetail | null, initialTurn: number): boolean {
  if (!detail) return true;
  if (detail.state !== "live") return true;
  if (
    detail.agentStatus === "done" ||
    detail.agentStatus === "error" ||
    detail.agentStatus === "blocked"
  ) {
    return true;
  }
  if (detail.agentStatus === "idle" && detail.turn > initialTurn) {
    return true;
  }
  return false;
}

function parseWaitResult(
  rawOut: string,
  code: number,
  stderr: string,
  aborted: boolean,
): { waitResult: Record<string, unknown>; reason: string } {
  let waitResult: Record<string, unknown>;
  const trimmed = rawOut.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        waitResult = parsed as Record<string, unknown>;
      } else {
        waitResult = { raw: trimmed, code };
      }
    } catch {
      waitResult = { raw: trimmed, code };
    }
  } else {
    waitResult = {
      reason: code === 0 ? "done" : "error",
      code,
      stderr: stderr.trim() || undefined,
    };
  }

  let reason: string;
  if (typeof waitResult.reason === "string" && waitResult.reason) {
    reason = waitResult.reason;
  } else if (aborted) {
    reason = "aborted";
    waitResult = {
      ...waitResult,
      reason: "aborted",
      note: "Wait cancelled by user; sub-agent may still be running. Use `hc wait` or `/workers` to manage it.",
    };
  } else if (code === 0) {
    reason = "done";
  } else {
    reason = /timeout/i.test(trimmed) ? "timeout" : "error";
  }

  return { waitResult, reason };
}

export default function herdrOrchestrator(
  pi: ExtensionAPI,
  options?: HerdrOrchestratorOptions,
): void {
  if (!process.env.PYTHONUTF8) process.env.PYTHONUTF8 = "1";
  if (!process.env.PYTHONIOENCODING) process.env.PYTHONIOENCODING = "utf-8";

  const deferredReapDelaysMs = options?.deferredReapDelaysMs ?? DEFAULT_DEFERRED_REAP_DELAYS_MS;
  const footerTracker: FooterStatusTracker = { seq: 0 };

  pi.registerFlag("role", {
    description: "Active sub-agent role ID managed by herdr-orchestrator",
    type: "string",
  });

  const currentRole = detectCurrentRole();
  registerOrchestratorGuards(pi, currentRole);

  let hasKnownChildren = false;
  let reapedInCurrentTurn = false;
  let sessionGeneration = 0;
  let deferredReapTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredReapAttempt = 0;
  const inFlightAddresses = new Set<string>();
  const minTurnByAddress = new Map<string, number>();
  let reapQueue: Promise<void> = Promise.resolve();

  const clearDeferredReap = (): void => {
    if (deferredReapTimer !== null) {
      clearTimeout(deferredReapTimer);
      deferredReapTimer = null;
    }
    deferredReapAttempt = 0;
  };

  pi.on("session_shutdown", () => {
    sessionGeneration += 1;
    clearDeferredReap();
    inFlightAddresses.clear();
    minTurnByAddress.clear();
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionGeneration += 1;
    clearDeferredReap();
    inFlightAddresses.clear();
    minTurnByAddress.clear();

    if (currentRole) {
      await refreshFooterStatus(pi, ctx, currentRole, undefined, footerTracker);
      return;
    }
    const parentAddress = process.env.HC_TERMINAL_ID;
    if (!parentAddress) {
      hasKnownChildren = false;
      await refreshFooterStatus(pi, ctx, null, [], footerTracker);
      return;
    }
    const children = await listChildTerminals(pi, parentAddress, true);
    hasKnownChildren = children.length > 0;
    await refreshFooterStatus(pi, ctx, null, children, footerTracker);
  });

  // Register dynamic tier switch commands (/plan, /deep, /exec, etc.)
  let bootConfig: HarnessConfig;
  try {
    bootConfig = loadHarnessConfig(process.cwd());
  } catch {
    bootConfig = {
      commands: {
        plan: { tier: "plan", description: "切换至规划/审查档位" },
        deep: { tier: "deep", description: "切换至深度推理档位" },
        exec: { tier: "fast", description: "切换至快速执行档位" },
      },
      layout: {
        maxStackPanes: 3,
        taskFileThreshold: 2500,
        taskFileLineThreshold: 40,
        defaultWaitTimeout: 600,
        autoCloseOnDone: true,
        notifyParent: false,
      },
      tiers: {},
      roles: cloneBuiltinRoles(),
    };
  }

  for (const [cmdName, cmdSpec] of Object.entries(bootConfig.commands)) {
    const tierHint = bootConfig.tiers[cmdSpec.tier];
    const modelLabel = tierHint ? `${tierHint.model}:${tierHint.thinking}` : cmdSpec.tier;
    const desc = `${cmdSpec.description ?? `切换至 ${cmdSpec.tier} 档位`}（默认 ${modelLabel}；可跟 thinking 等级）`;
    pi.registerCommand(cmdName, {
      description: desc,
      handler: async (args, ctx) => {
        await switchModeCommand(pi, ctx, cmdName, args);
      },
    });
  }

  // Sub-agent sessions do not expose orchestration tools or worker management commands
  if (currentRole) {
    return;
  }

  registerRolesCommand(pi);

  const runSerializedReap = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = reapQueue.then(fn, fn);
    reapQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function scheduleDeferredReap(ctx: ExtensionContext, resetAttempt: boolean): void {
    if (deferredReapDelaysMs.length === 0) return;
    if (resetAttempt) {
      if (deferredReapTimer !== null) {
        clearTimeout(deferredReapTimer);
        deferredReapTimer = null;
      }
      deferredReapAttempt = 0;
    } else if (deferredReapTimer !== null) {
      return;
    }

    if (deferredReapAttempt >= deferredReapDelaysMs.length) {
      deferredReapTimer = null;
      return;
    }

    const delay = Math.max(1, Math.floor(deferredReapDelaysMs[deferredReapAttempt]));
    deferredReapAttempt += 1;
    const gen = sessionGeneration;

    const timer = setTimeout(() => {
      deferredReapTimer = null;
      if (gen !== sessionGeneration) return;
      void (async () => {
        try {
          const remaining = await autoReapIfNeeded(ctx, undefined, true);
          if (gen !== sessionGeneration) return;
          await refreshFooterStatus(pi, ctx, null, remaining ?? undefined, footerTracker);
        } catch {
          // Ignore transient CLI errors during background reap
        }
      })();
    }, delay);
    timer.unref?.();
    deferredReapTimer = timer;
  }

  const autoReapIfNeeded = (
    ctx: ExtensionContext,
    extraExclude?: ReadonlySet<string>,
    fromTimer = false,
  ): Promise<TerminalDetail[] | null> => {
    return runSerializedReap(async () => {
      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        hasKnownChildren = false;
        minTurnByAddress.clear();
        clearDeferredReap();
        return null;
      }
      let autoCloseOnDone = true;
      try {
        autoCloseOnDone = loadHarnessConfig(ctx.cwd).layout.autoCloseOnDone;
      } catch {
        autoCloseOnDone = true;
      }

      const excludeAddresses = new Set<string>(inFlightAddresses);
      if (extraExclude) {
        for (const addr of extraExclude) excludeAddresses.add(addr);
      }

      await reapFinishedWorkers(pi, parentAddress, autoCloseOnDone, {
        excludeAddresses,
        minTurnByAddress,
      });
      const remaining = await listChildTerminals(pi, parentAddress, true);
      const liveAddresses = new Set(
        remaining.filter((c) => c.state === "live").map((c) => c.address),
      );
      for (const addr of minTurnByAddress.keys()) {
        if (!liveAddresses.has(addr)) {
          minTurnByAddress.delete(addr);
        }
      }
      hasKnownChildren = remaining.length > 0;

      const shouldScheduleDeferred =
        autoCloseOnDone &&
        remaining.some(
          (c) =>
            !excludeAddresses.has(c.address) &&
            c.agentStatus !== "blocked" &&
            c.agentStatus !== "error",
        );
      if (shouldScheduleDeferred) {
        scheduleDeferredReap(ctx, !fromTimer);
      } else {
        clearDeferredReap();
      }

      return remaining;
    });
  };

  pi.on("turn_start", () => {
    reapedInCurrentTurn = false;
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const cmd = typeof event.input?.command === "string" ? event.input.command : "";
    if (!/\bhc\s+wait\b/.test(cmd)) return;
    const remaining = await autoReapIfNeeded(ctx);
    await refreshFooterStatus(pi, ctx, null, remaining ?? undefined, footerTracker);
    reapedInCurrentTurn = remaining !== null && remaining.length === 0;
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (reapedInCurrentTurn) {
      reapedInCurrentTurn = false;
      return;
    }
    if (!hasKnownChildren) return;
    const remaining = await autoReapIfNeeded(ctx);
    await refreshFooterStatus(pi, ctx, null, remaining ?? undefined, footerTracker);
  });

  pi.registerTool({
    name: "herdr_dispatch",
    label: "Herdr Dispatch",
    description:
      "Launch or reuse a sub-agent role (built-in presets: scout, implementer, reviewer; customizable via /roles or harness.json) in a Herdr split pane, handling layout placement, model tier/inheritance resolution, and long-task file staging automatically.",
    promptSnippet:
      "Dispatch or reuse a sub-agent role (built-in: scout, implementer, reviewer) in a Herdr split pane",
    promptGuidelines: [
      "Use herdr_dispatch to delegate tasks to sub-agent roles (built-in presets: scout, implementer, reviewer; customizable via /roles or harness.json) instead of manually constructing hc run or herdr-app split commands.",
      "For single-worker dispatch, prefer wait: true to wait synchronously and eliminate extra parent glue turns.",
      "For parallel multi-worker dispatch, prefer a single `herdr_dispatch({ workers: [...], wait: true })` call to launch all workers concurrently and wait until all finish; only pass `wait: false` with a dedicated `hc wait --children any --timeout 600` bash turn when you need streaming first-finished handling.",
      "Never mix `hc wait` with other tool calls in the same batch.",
      "After dispatching, do not duplicate the investigation or review the sub-agent is performing, and do not poll with `hc read` mid-flight.",
    ],
    parameters: Type.Object({
      role: Type.Optional(
        Type.String({
          description:
            "Role ID (built-in presets: scout, implementer, reviewer; or custom roles via /roles / harness.json; single-worker mode, omit when using `workers`)",
        }),
      ),
      task: Type.Optional(
        Type.String({
          description: "Task specification for the sub-agent (single-worker mode; omit when using `workers`)",
        }),
      ),
      name: Type.Optional(
        Type.String({
          description: "Optional custom terminal name (1-32 chars of a-z0-9-_); ignored with warning when role is singleton",
        }),
      ),
      reuse: Type.Optional(
        Type.Boolean({
          description: "Reuse an existing idle terminal of the same name if available (default: true)",
        }),
      ),
      focus: Type.Optional(
        Type.Boolean({
          description: "Move keyboard focus to the sub-agent pane after dispatch (default: false)",
        }),
      ),
      wait: Type.Optional(
        Type.Boolean({
          description:
            "Wait synchronously for sub-agent(s) to report or finish before returning (default: false in single-worker mode, true in `workers` batch mode)",
        }),
      ),
      waitTimeout: Type.Optional(
        Type.Number({
          description:
            "Wait timeout in seconds when waiting (defaults to role.waitTimeout or layout.defaultWaitTimeout)",
        }),
      ),
      workers: Type.Optional(
        Type.Array(
          Type.Object({
            role: Type.String({
              description:
                "Role ID (built-in presets: scout, implementer, reviewer; or custom roles via /roles / harness.json)",
            }),
            task: Type.String({
              description: "Task specification for this sub-agent",
            }),
            name: Type.Optional(
              Type.String({
                description: "Optional custom terminal name (auto-numbered when omitted in multi-worker batches for non-singleton roles)",
              }),
            ),
            reuse: Type.Optional(
              Type.Boolean({
                description: "Reuse an existing idle terminal of the same name if available (default: true)",
              }),
            ),
          }),
          {
            description:
              "Batch parallel dispatch specifications; mutually exclusive with top-level `role` / `task`",
          },
        ),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        throw new Error(
          "当前会话未运行在 herdr-core (缺少 $HC_TERMINAL_ID)，无法调用 herdr_dispatch。",
        );
      }

      const hasWorkers = params.workers !== undefined;
      const hasSingle = params.role !== undefined || params.task !== undefined;
      if (hasWorkers && hasSingle) {
        throw new Error("不能同时传入 `workers` 数组与顶层 `role`/`task`，请二选一。");
      }

      type RawWorkerInput = {
        role: string;
        task: string;
        name?: string;
        reuse?: boolean;
      };

      let rawItems: RawWorkerInput[];
      if (hasWorkers) {
        if (!Array.isArray(params.workers) || params.workers.length === 0) {
          throw new Error("`workers` 必须为非空数组。");
        }
        rawItems = params.workers;
      } else {
        if (!params.role || !params.task) {
          throw new Error("请提供顶层 `role` 与 `task`，或提供非空 `workers` 数组。");
        }
        rawItems = [
          {
            role: params.role,
            task: params.task,
            name: params.name,
            reuse: params.reuse,
          },
        ];
      }

      const isBatchMode = hasWorkers;
      const config = loadHarnessConfig(ctx.cwd);
      const focusChild = params.focus ?? false;

      const parentThinking =
        (typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined) ??
        ctx.thinkingLevel;

      type PreparedItem = {
        role: string;
        task: string;
        reuse: boolean;
        roleSpec: HarnessConfig["roles"][string];
        resolved: ResolvedRoleModel;
        termName: string;
        promptAbs?: string;
        nameIgnoredWarning?: string;
        tierFallbackWarning?: string;
        existing: TerminalDetail | null;
      };

      const seenTermNames = new Set<string>();
      const seenSingletons = new Set<string>();
      const prepared: PreparedItem[] = [];

      for (let idx = 0; idx < rawItems.length; idx++) {
        const item = rawItems[idx];
        const roleSpec = config.roles[item.role];
        if (!roleSpec) {
          const available = Object.keys(config.roles).join(", ") || "(none)";
          throw new Error(
            `未找到角色 "${item.role}"。当前可用角色: ${available}（检查 /roles、~/.pi/agent/harness.json 或 .pi/harness.json）。`,
          );
        }

        const resolved = resolveRoleModel(
          item.role,
          roleSpec,
          config,
          ctx.model,
          parentThinking,
        );
        const tierFallbackWarning = resolved.fallbackFromTier
          ? `档位 "${resolved.fallbackFromTier}" 未定义，已自动继承主会话模型 ${resolved.provider}/${resolved.model}`
          : undefined;

        const requestedName = item.name?.trim().toLowerCase();
        let termName: string;
        let nameIgnoredWarning: string | undefined;

        if (roleSpec.singleton) {
          if (seenSingletons.has(item.role)) {
            throw new Error(
              `批量派单冲突：单例角色 "${item.role}"（singleton: true）在同一批次中最多只能出现 1 次。`,
            );
          }
          seenSingletons.add(item.role);
          if (requestedName && requestedName !== roleSpec.terminal) {
            nameIgnoredWarning = `角色 "${item.role}" 为单例模式（singleton: true），已忽略自定义 name "${requestedName}" 并使用固定终端名 "${roleSpec.terminal}"。`;
          }
          termName = roleSpec.terminal;
        } else if (requestedName) {
          termName = requestedName;
        } else if (rawItems.length > 1) {
          termName = `${roleSpec.terminal}-${idx + 1}`;
        } else {
          termName = roleSpec.terminal;
        }

        if (!TERMINAL_NAME_RE.test(termName)) {
          throw new Error(
            `非法终端名 "${termName}"：须为 1-32 位小写字母、数字、连字符或下划线。`,
          );
        }

        if (seenTermNames.has(termName)) {
          throw new Error(`批量派单冲突：存在重复的终端名 "${termName}"，请显式指定不同的 name。`);
        }
        seenTermNames.add(termName);

        let promptAbs: string | undefined;
        if (roleSpec.prompt) {
          promptAbs = path.resolve(ctx.cwd, roleSpec.prompt);
          if (!fs.existsSync(promptAbs)) {
            throw new Error(`角色 "${item.role}" 提示词文件不存在: ${promptAbs}`);
          }
        }

        prepared.push({
          role: item.role,
          task: item.task,
          reuse: item.reuse ?? true,
          roleSpec,
          resolved,
          termName,
          promptAbs,
          nameIgnoredWarning,
          tierFallbackWarning,
          existing: null,
        });
      }

      // Pre-flight check existing terminals so any working conflict aborts before launching any worker
      const existingList = await Promise.all(
        prepared.map((p) => getTerminal(pi, p.termName, 2000)),
      );
      for (let i = 0; i < prepared.length; i++) {
        const existing = existingList[i];
        prepared[i].existing = existing;
        if (existing && existing.state === "live" && existing.agentStatus === "working") {
          throw new Error(
            `终端 "${prepared[i].termName}" (${existing.address}) 正在执行任务（working），已拒绝覆盖发送。请先执行 \`hc wait ${prepared[i].termName}\` 或 \`hc interrupt ${prepared[i].termName}\`。`,
          );
        }
      }

      const callProtectedAddresses = new Set<string>();
      const registerInFlight = (address: string, initialTurn: number) => {
        callProtectedAddresses.add(address);
        inFlightAddresses.add(address);
        minTurnByAddress.set(address, initialTurn);
      };
      const releaseCallProtected = () => {
        for (const addr of callProtectedAddresses) {
          inFlightAddresses.delete(addr);
        }
        callProtectedAddresses.clear();
      };

      for (const item of prepared) {
        if (item.reuse && item.existing && item.existing.state === "live") {
          registerInFlight(item.existing.address, item.existing.turn);
        }
      }

      type DispatchedWorker = {
        role: string;
        termName: string;
        childAddress: string;
        reused: boolean;
        tierId: string;
        model: string;
        layout: string;
        taskFile: string | null;
        initialTurn: number;
        waitTimeoutDefault: number;
        nameIgnoredWarning?: string;
        tierFallbackWarning?: string;
        status?: "completed" | "timeout" | "aborted";
        reportDeliveredViaHcSend?: boolean;
        waitResult?: Record<string, unknown>;
        tailOutput?: string;
      };

      const launchOne = async (item: PreparedItem): Promise<DispatchedWorker> => {
        onUpdate?.({
          content: [{ type: "text", text: `Preparing ${item.role} (${item.termName})...` }],
          details: { phase: "prepare", role: item.role, terminal: item.termName },
        });

        const existing = item.existing;
        if (existing && existing.state === "live") {
          if (item.reuse) {
            const layout = await attachSplitLayout(
              pi,
              config,
              parentAddress,
              existing.address,
              item.roleSpec.placement,
              focusChild,
              { excludeAddresses: inFlightAddresses, minTurnByAddress },
            );
            const { messageToSend, taskFile } = buildDispatchPayload(
              ctx.cwd,
              config,
              item.termName,
              item.role,
              parentAddress,
              item.task,
              item.roleSpec.maxTurnsHint,
            );
            const sendRes = await pi.exec("hc", ["send", existing.address, "--", messageToSend], {
              cwd: ctx.cwd,
              timeout: 15000,
              signal,
            });
            if (sendRes.code !== 0) {
              throw new Error(
                `复用终端 "${item.termName}" 发送任务失败 (code ${sendRes.code}): ${sendRes.stderr || sendRes.stdout}。请先用 \`hc read ${item.termName}\` 检查终端画面。`,
              );
            }
            return {
              role: item.role,
              termName: item.termName,
              childAddress: existing.address,
              reused: true,
              tierId: item.resolved.tierId,
              model: `${item.resolved.provider}/${item.resolved.model}:${item.resolved.thinking}`,
              layout,
              taskFile,
              initialTurn: existing.turn,
              waitTimeoutDefault: item.roleSpec.waitTimeout ?? config.layout.defaultWaitTimeout,
              nameIgnoredWarning: item.nameIgnoredWarning,
              tierFallbackWarning: item.tierFallbackWarning,
            };
          }

          const tabCtx = await getTabPaneContext(pi, parentAddress);
          const oldPane = tabCtx?.allPaneByTerminal.get(existing.address);
          await closeWorkerTerminal(pi, existing, oldPane);
          minTurnByAddress.delete(existing.address);
        } else if (existing) {
          await pi.exec("hc", ["rm", existing.address], { timeout: 2000 });
          minTurnByAddress.delete(existing.address);
        }

        const piArgs: string[] = [
          "pi",
          "--provider",
          item.resolved.provider,
          "--model",
          item.resolved.model,
          "--thinking",
          item.resolved.thinking,
          "--role",
          item.role,
        ];

        if (item.roleSpec.tools && item.roleSpec.tools.length > 0) {
          piArgs.push("--tools", item.roleSpec.tools.join(","));
        }

        if (item.promptAbs) {
          piArgs.push("--append-system-prompt", item.promptAbs);
        }

        const runArgs: string[] = [
          "run",
          "--bg",
          "--json",
          ...(config.layout.notifyParent ? [] : ["--no-notify"]),
          "--name",
          item.termName,
          "--label",
          `role=${item.role}`,
          "--label",
          `writable=${item.roleSpec.writable ? "true" : "false"}`,
          "--label",
          `orchestrator.parent=${parentAddress}`,
          "--cwd",
          ctx.cwd,
          ...piArgs,
        ];

        onUpdate?.({
          content: [
            {
              type: "text",
              text: `Starting ${item.termName} (${item.resolved.model}:${item.resolved.thinking})...`,
            },
          ],
          details: { phase: "launch", role: item.role, terminal: item.termName },
        });

        const runRes = await pi.exec("hc", runArgs, {
          cwd: ctx.cwd,
          timeout: 15000,
          signal,
        });
        if (runRes.code !== 0) {
          throw new Error(
            `启动子终端 "${item.termName}" 失败 (code ${runRes.code}): ${runRes.stderr || runRes.stdout}`,
          );
        }

        let childAddress = item.termName;
        try {
          const parsed = JSON.parse(runRes.stdout) as { address?: string; terminal?: string };
          childAddress = parsed.address ?? parsed.terminal ?? item.termName;
        } catch {
          const created = await getTerminal(pi, item.termName, 2000);
          if (created) childAddress = created.address;
        }
        registerInFlight(childAddress, 0);

        const layout = await attachSplitLayout(
          pi,
          config,
          parentAddress,
          childAddress,
          item.roleSpec.placement,
          focusChild,
          { excludeAddresses: inFlightAddresses, minTurnByAddress },
        );

        onUpdate?.({
          content: [{ type: "text", text: `Waiting for ${item.termName} (${childAddress}) readiness...` }],
          details: { phase: "wait-ready", address: childAddress, layout },
        });

        await pi.exec("hc", ["wait", childAddress, "--timeout", "30"], {
          cwd: ctx.cwd,
          timeout: 35000,
          signal,
        });

        const { messageToSend, taskFile } = buildDispatchPayload(
          ctx.cwd,
          config,
          item.termName,
          item.role,
          parentAddress,
          item.task,
          item.roleSpec.maxTurnsHint,
        );

        const sendRes = await pi.exec("hc", ["send", childAddress, "--", messageToSend], {
          cwd: ctx.cwd,
          timeout: 15000,
          signal,
        });
        if (sendRes.code !== 0) {
          throw new Error(
            `子终端 "${item.termName}" (${childAddress}) 已启动但发送首条任务失败: ${sendRes.stderr || sendRes.stdout}。请先用 \`hc read ${item.termName}\` 检查是否有信任弹窗或报错。`,
          );
        }

        return {
          role: item.role,
          termName: item.termName,
          childAddress,
          reused: false,
          tierId: item.resolved.tierId,
          model: `${item.resolved.provider}/${item.resolved.model}:${item.resolved.thinking}`,
          layout,
          taskFile,
          initialTurn: 0,
          waitTimeoutDefault: item.roleSpec.waitTimeout ?? config.layout.defaultWaitTimeout,
          nameIgnoredWarning: item.nameIgnoredWarning,
          tierFallbackWarning: item.tierFallbackWarning,
        };
      };

      const formatWorkerDetails = (
        w: DispatchedWorker,
        status: "dispatched" | "completed" | "timeout" | "aborted",
      ): Record<string, unknown> => {
        const base: Record<string, unknown> = {
          status,
          reused: w.reused,
          role: w.role,
          terminal: w.termName,
          address: w.childAddress,
          tier: w.tierId,
          model: w.model,
          layout: w.layout,
          taskFile: w.taskFile,
          ...(w.nameIgnoredWarning ? { nameIgnoredWarning: w.nameIgnoredWarning } : {}),
          ...(w.tierFallbackWarning ? { tierFallbackWarning: w.tierFallbackWarning } : {}),
        };
        if (status === "dispatched") {
          base.nextStep = `hc wait ${w.termName}`;
          return base;
        }
        base.waitResult = w.waitResult;
        base.reportDeliveredViaHcSend = Boolean(w.reportDeliveredViaHcSend);
        if (w.tailOutput !== undefined) {
          base.tailOutput = w.tailOutput;
        }
        return base;
      };

      try {
        if (hasKnownChildren) {
          const remainingBefore = await autoReapIfNeeded(ctx, callProtectedAddresses);
          await refreshFooterStatus(pi, ctx, null, remainingBefore ?? undefined, footerTracker);
        }

        const dispatched = isBatchMode
          ? await Promise.all(prepared.map((item) => launchOne(item)))
          : [await launchOne(prepared[0])];

        hasKnownChildren = true;
        reapedInCurrentTurn = false;

        const shouldWait = isBatchMode ? (params.wait ?? true) : (params.wait ?? false);
        if (!shouldWait) {
          releaseCallProtected();
          await refreshFooterStatus(pi, ctx, null, undefined, footerTracker);
          if (!isBatchMode) {
            const details = formatWorkerDetails(dispatched[0], "dispatched");
            return {
              content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
              details,
            };
          }
          const details: Record<string, unknown> = {
            status: "dispatched",
            workers: dispatched.map((w) => formatWorkerDetails(w, "dispatched")),
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
            details,
          };
        }

        await refreshFooterStatus(pi, ctx, null, undefined, footerTracker);

        const rawWaitTimeout =
          typeof params.waitTimeout === "number" && Number.isFinite(params.waitTimeout)
            ? params.waitTimeout
            : Math.max(...dispatched.map((w) => w.waitTimeoutDefault));
        const waitSec = Math.max(10, Math.floor(rawWaitTimeout));
        const deadline = Date.now() + waitSec * 1000;

        onUpdate?.({
          content: [
            {
              type: "text",
              text:
                dispatched.length === 1
                  ? `Waiting for ${dispatched[0].termName} (${dispatched[0].childAddress}) up to ${waitSec}s...`
                  : `Waiting for ${dispatched.length} workers (${dispatched.map((w) => w.termName).join(", ")}) up to ${waitSec}s...`,
            },
          ],
          details: {
            phase: "wait-done",
            terminals: dispatched.map((w) => ({
              role: w.role,
              terminal: w.termName,
              address: w.childAddress,
            })),
            waitTimeout: waitSec,
          },
        });

        const pending = new Map<string, DispatchedWorker>(
          dispatched.map((w) => [w.childAddress, w]),
        );
        const abortNote =
          "Wait cancelled by user; sub-agent may still be running. Use `hc wait` or `/workers` to manage it.";

        const settleWorkerFromStatus = async (
          worker: DispatchedWorker,
          waitResult: Record<string, unknown>,
        ) => {
          worker.status = "completed";
          worker.reportDeliveredViaHcSend = false;
          worker.waitResult = waitResult;
          worker.tailOutput = (await readTerminalOutput(pi, worker.childAddress, 120)) ?? undefined;
          pending.delete(worker.childAddress);
        };

        const checkOtherPendingFinished = async (skipAddr?: string) => {
          const candidates = Array.from(pending.values()).filter((w) => w.childAddress !== skipAddr);
          for (const w of candidates) {
            const detail = await getTerminal(pi, w.childAddress, 2000);
            if (isWorkerFinished(detail, w.initialTurn)) {
              await settleWorkerFromStatus(w, {
                reason: detail?.agentStatus ?? "done",
                observedWhileWaiting: true,
              });
            }
          }
        };

        while (pending.size > 0) {
          if (signal?.aborted) {
            for (const w of pending.values()) {
              w.status = "aborted";
              w.reportDeliveredViaHcSend = false;
              w.waitResult = { reason: "aborted", note: abortNote };
            }
            pending.clear();
            break;
          }

          const remMs = deadline - Date.now();
          if (remMs <= 0) {
            for (const w of pending.values()) {
              w.status = "timeout";
              w.reportDeliveredViaHcSend = false;
              w.waitResult = { reason: "timeout" };
            }
            pending.clear();
            break;
          }

          const targetAddr = pending.keys().next().value as string;
          const targetWorker = pending.get(targetAddr)!;
          const remSec = Math.max(1, Math.ceil(remMs / 1000));
          const iterStart = Date.now();
          const pendingBefore = pending.size;

          let waitResult: Record<string, unknown>;
          let reason: string;
          try {
            const waitRes = await pi.exec(
              "hc",
              ["wait", targetAddr, "--timeout", String(remSec), "--json"],
              {
                cwd: ctx.cwd,
                timeout: (remSec + 15) * 1000,
                signal,
              },
            );
            const parsed = parseWaitResult(
              waitRes.stdout ?? "",
              waitRes.code,
              waitRes.stderr ?? "",
              Boolean(signal?.aborted),
            );
            waitResult = parsed.waitResult;
            reason = parsed.reason;
          } catch {
            for (const w of pending.values()) {
              w.status = "aborted";
              w.reportDeliveredViaHcSend = false;
              w.waitResult = { reason: "aborted", note: abortNote };
            }
            pending.clear();
            break;
          }

          if (reason === "aborted") {
            for (const w of pending.values()) {
              w.status = "aborted";
              w.reportDeliveredViaHcSend = false;
              w.waitResult = { ...waitResult, reason: "aborted", note: abortNote };
            }
            pending.clear();
            break;
          }

          if (reason === "timeout") {
            for (const w of pending.values()) {
              w.status = "timeout";
              w.reportDeliveredViaHcSend = false;
              w.waitResult = waitResult;
            }
            pending.clear();
            break;
          }

          if (reason === "message") {
            const from = typeof waitResult.from === "string" ? waitResult.from : undefined;
            let matched: DispatchedWorker | undefined;
            if (from) {
              matched =
                pending.get(from) ??
                Array.from(pending.values()).find((w) => w.termName === from);
            }

            if (matched) {
              matched.status = "completed";
              matched.reportDeliveredViaHcSend = true;
              matched.waitResult = waitResult;
              pending.delete(matched.childAddress);
            } else if (!from && dispatched.length === 1 && pending.has(targetAddr)) {
              targetWorker.status = "completed";
              targetWorker.reportDeliveredViaHcSend = true;
              targetWorker.waitResult = waitResult;
              pending.delete(targetAddr);
            } else {
              await checkOtherPendingFinished();
            }
          } else {
            await settleWorkerFromStatus(targetWorker, waitResult);
            await checkOtherPendingFinished(targetAddr);
          }

          if (pending.size === pendingBefore && Date.now() - iterStart < 50 && pending.size > 0) {
            const detail = await getTerminal(pi, targetAddr, 2000);
            if (isWorkerFinished(detail, targetWorker.initialTurn)) {
              await settleWorkerFromStatus(targetWorker, waitResult);
            } else {
              await sleep(200);
            }
          }
        }

        releaseCallProtected();

        const anyCompleted = dispatched.some((w) => w.status === "completed");
        let remaining: TerminalDetail[] | null = null;
        if (anyCompleted) {
          remaining = await autoReapIfNeeded(ctx);
          reapedInCurrentTurn = remaining !== null && remaining.length === 0;
        }

        await refreshFooterStatus(pi, ctx, null, remaining ?? undefined, footerTracker);

        const overallStatus: "completed" | "timeout" | "aborted" = dispatched.some(
          (w) => w.status === "aborted",
        )
          ? "aborted"
          : dispatched.some((w) => w.status === "timeout")
            ? "timeout"
            : "completed";

        if (!isBatchMode) {
          const w = dispatched[0];
          const details = formatWorkerDetails(w, w.status ?? overallStatus);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
            details,
          };
        }

        const details: Record<string, unknown> = {
          status: overallStatus,
          workers: dispatched.map((w) => formatWorkerDetails(w, w.status ?? overallStatus)),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
          details,
        };
      } finally {
        releaseCallProtected();
      }
    },
  });

  // /workers [status | clean [all] | kill <name|all>]
  pi.registerCommand("workers", {
    description: "管理 Herdr 子分屏终端：/workers [status | clean [all] | kill <name|all>]",
    handler: async (rawArgs, ctx) => {
      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        ctx.ui.notify("/workers: 当前会话不在 herdr-core 终端内。", "warning");
        return;
      }

      const parts = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] ?? "status").toLowerCase();
      const targetArg = parts[1]?.toLowerCase();

      const children = await listChildTerminals(pi, parentAddress, true);
      const tabCtx = await getTabPaneContext(pi, parentAddress);

      if (action === "status" || action === "ls") {
        await refreshFooterStatus(pi, ctx, null, children, footerTracker);
        if (children.length === 0) {
          ctx.ui.notify("当前无活跃或残留的子终端。", "info");
          return;
        }
        const lines = children.map((c) => {
          const paneTag = tabCtx?.allPaneByTerminal.has(c.address) ? "pane" : "bg";
          const roleTag = c.labels.role ?? "-";
          return `${c.name ?? c.address} (${c.address}) [${roleTag}|${paneTag}] state=${c.state} status=${c.agentStatus ?? "-"}`;
        });
        ctx.ui.notify(`子终端列表 (${children.length}):\n${lines.join("\n")}`, "info");
        return;
      }

      if (action === "clean") {
        const includeWritable = targetArg === "all";
        const candidates = children.filter((c) => {
          if (c.state !== "live") return true;
          if (c.agentStatus === "working") return false;
          if (!includeWritable && c.labels.writable === "true") return false;
          return true;
        });

        if (candidates.length === 0) {
          ctx.ui.notify(
            includeWritable
              ? "没有可清理的空闲子终端。"
              : "没有可清理的空闲只读子终端（如需连可写终端一并清理请用 /workers clean all）。",
            "info",
          );
          return;
        }

        const focusStatus = await getWindowFocusStatus(pi);
        const closedPaneIds = new Set<string>();
        for (const c of candidates) {
          const paneId = tabCtx?.allPaneByTerminal.get(c.address);
          if (paneId) closedPaneIds.add(paneId);
          await closeWorkerTerminal(pi, c, paneId);
          minTurnByAddress.delete(c.address);
        }
        if (tabCtx && focusStatus?.focusedPane && closedPaneIds.has(focusStatus.focusedPane)) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
            timeout: 2000,
          });
        }
        const remaining = await listChildTerminals(pi, parentAddress, true);
        hasKnownChildren = remaining.length > 0;
        if (!hasKnownChildren) clearDeferredReap();
        await refreshFooterStatus(pi, ctx, null, remaining, footerTracker);
        ctx.ui.notify(
          `已清理 ${candidates.length} 个子终端: ${candidates.map((c) => c.name ?? c.address).join(", ")}`,
          "info",
        );
        return;
      }

      if (action === "kill") {
        if (!targetArg) {
          ctx.ui.notify("用法: /workers kill <name|address|all>", "warning");
          return;
        }
        const targets =
          targetArg === "all"
            ? children
            : children.filter((c) => c.name === targetArg || c.address === targetArg);

        if (targets.length === 0) {
          ctx.ui.notify(`未找到匹配 "${targetArg}" 的子终端。`, "warning");
          return;
        }

        const focusStatus = await getWindowFocusStatus(pi);
        const closedPaneIds = new Set<string>();
        for (const c of targets) {
          const paneId = tabCtx?.allPaneByTerminal.get(c.address);
          if (paneId) closedPaneIds.add(paneId);
          await closeWorkerTerminal(pi, c, paneId);
          minTurnByAddress.delete(c.address);
        }
        if (tabCtx && focusStatus?.focusedPane && closedPaneIds.has(focusStatus.focusedPane)) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
            timeout: 2000,
          });
        }
        const remaining = await listChildTerminals(pi, parentAddress, true);
        hasKnownChildren = remaining.length > 0;
        if (!hasKnownChildren) clearDeferredReap();
        await refreshFooterStatus(pi, ctx, null, remaining, footerTracker);
        ctx.ui.notify(
          `已终止并移除: ${targets.map((c) => c.name ?? c.address).join(", ")}`,
          "info",
        );
        return;
      }

      ctx.ui.notify("未知子命令。用法: /workers [status | clean [all] | kill <name|all>]", "warning");
    },
  });

  // /focus [terminalName]
  pi.registerCommand("focus", {
    description: "将 Herdr 窗口焦点切换至指定子分屏终端：/focus [name]",
    handler: async (rawArgs, ctx) => {
      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        ctx.ui.notify("/focus: 当前会话不在 herdr-core 终端内。", "warning");
        return;
      }

      let target = rawArgs?.trim();
      if (!target) {
        const live = (await listChildTerminals(pi, parentAddress, false)).filter(
          (c) => c.state === "live",
        );
        if (live.length === 0) {
          ctx.ui.notify("当前没有运行中的子终端可聚焦。", "info");
          return;
        }
        if (live.length === 1) {
          target = live[0].address;
        } else {
          const options = live.map(
            (c) => `${c.name ?? c.address} (${c.address}) [${c.labels.role ?? "worker"}: ${c.agentStatus ?? "idle"}]`,
          );
          const picked = await ctx.ui.select("选择要聚焦的子分屏终端:", options);
          if (!picked) return;
          const idx = options.indexOf(picked);
          target = idx >= 0 ? live[idx].address : undefined;
        }
      }

      if (!target) return;
      const ok = await focusTerminalPane(pi, target);
      if (!ok) {
        ctx.ui.notify(`无法聚焦终端 "${target}"（请确认该终端仍在窗口内）。`, "warning");
      }
    },
  });
}
