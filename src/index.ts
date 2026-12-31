import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  type HarnessConfig,
  type IsolationMode,
  type OrchestratorPolicy,
  type ResolvedRoleModel,
  type ThinkingLevel,
  VALID_ORCHESTRATOR_POLICY,
  VALID_THINKING,
  type WorkerRuntimeMode,
  cloneBuiltinRoles,
  createDefaultOrchestratorConfig,
  detectCurrentRole,
  getOverlaysStorageDir,
  getReportsStorageDir,
  getTaskStorageDir,
  loadHarnessConfig,
  loadHarnessConfigCached,
  pruneTaskStorageDir,
  resolveRoleModel,
} from "./config.ts";
import {
  type OrchestratorDelegationState,
  evaluateOrchestratorDelegationState,
  registerOrchestratorGuards,
  resolveActiveTierId,
} from "./guards.ts";
import {
  type TerminalDetail,
  attachSplitLayout,
  buildParentScopedTerminalName,
  closeWorkerTerminal,
  focusTerminalPane,
  getKeepIdleMs,
  getTabPaneContext,
  getTerminal,
  getWindowFocusStatus,
  isChildTurnSettled,
  isForeignOwnedTerminal,
  listChildTerminals,
  readTerminalOutput,
  reapFinishedWorkersWithRemaining,
} from "./herdr-cli.ts";
import { listOverlayBundles } from "./isolation/bundle-store.ts";
import {
  type WorkerReportStatus,
  cleanupWorkerReportSlot,
  prepareWorkerReportSlot,
  readWorkerReport,
  registerSubagentReportTool,
  resolveCliToolsArg,
} from "./report.ts";
import { registerRolesCommand } from "./roles-command.ts";
import {
  type InprocSessionFactory,
  canUseNativeInprocSdk,
} from "./runtime/inproc-runner.ts";
import {
  type V2WorkerNodeInput,
  applySavedOverlayBundle,
  executeV2Dispatch,
} from "./scheduler/v2-dispatcher.ts";
import { hasPerforceWorkspaceHint } from "./vcs/detector.ts";
import type { VcsExecFn } from "./vcs/types.ts";

const TERMINAL_NAME_RE = /^[a-z0-9_-]{1,32}$/;

export const DEFAULT_DEFERRED_REAP_DELAYS_MS: readonly number[] = [
  1500, 2500, 4000, 6000, 10000, 15000, 20000, 30000, 30000,
];

export interface HerdrOrchestratorOptions {
  deferredReapDelaysMs?: readonly number[];
  inprocSessionFactory?: InprocSessionFactory;
  vcsExec?: VcsExecFn;
  verifyShellExec?: (
    command: string,
    signal?: AbortSignal,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
}

interface FooterStatusTracker {
  seq: number;
  getDelegationState?: () => OrchestratorDelegationState | null;
}

function formatDelegationFooterTag(
  state: OrchestratorDelegationState | null | undefined,
): string | null {
  if (!state?.locked) return null;
  if (state.trigger === "tier") {
    return `lock:${state.activeTierId ?? "tier"}`;
  }
  if (state.trigger === "intent") {
    return "lock:intent";
  }
  return "lock:strict";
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

  const lockTag = formatDelegationFooterTag(tracker?.getDelegationState?.());
  const parentAddress = process.env.HC_TERMINAL_ID;
  if (!parentAddress) {
    if (tracker) tracker.seq += 1;
    safeSetFooterStatus(ctx, lockTag ?? undefined);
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
    safeSetFooterStatus(ctx, lockTag ?? undefined);
    return;
  }

  const summary = liveChildren
    .map((c) => `${c.name ?? c.address}:${c.agentStatus ?? "idle"}`)
    .join(" ");
  safeSetFooterStatus(ctx, lockTag ? `hc[${summary}] ${lockTag}` : `hc[${summary}]`);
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
  const hasReportHint = /\bherdr_report\b|\bhc\s+send\b/.test(rawTask);
  if (!hasReportHint) {
    parts.push(
      `完成或受阻时请调用 \`herdr_report\` 工具（传入精炼完整的 \`summary\` 与 \`status\`）向父终端 ${parentAddress} 回报并自动结束当前回合；请勿在 bash 中手写双引号 \`hc send\`（以免反引号或 \`$\` 被 Shell 展开吞字）。`,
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
    `完成或受阻时请直接调用 \`herdr_report\` 工具（传入 \`summary\` 与 \`status\`）向父终端 ${parentAddress} 回报并自动结束当前回合，无需在本地终端重复长篇输出。`;
  return { messageToSend: compactMessage, taskFile: normalizedPath };
}

async function switchModeCommand(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  commandName: string,
  rawArgs: string | undefined,
  onTierSwitched?: (tierId: string, model: { provider: string; id: string }) => Promise<void> | void,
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
  await onTierSwitched?.(cmdSpec.tier, { provider: model.provider, id: model.id });
  ctx.ui.notify(
    `已切换 /${commandName} [${cmdSpec.tier}] → ${tier.provider}/${tier.model} (thinking: ${thinking})`,
    "info",
  );
}

export function sanitizeTaskTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > 40 ? cleaned.slice(0, 40).trimEnd() : cleaned;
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

function parseHcErrorKind(stdout: string | undefined, stderr: string | undefined): string | null {
  for (const raw of [stdout, stderr]) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { error?: { kind?: unknown } };
      if (parsed && typeof parsed === "object" && typeof parsed.error?.kind === "string") {
        return parsed.error.kind;
      }
    } catch {
      // Ignore non-JSON output
    }
  }
  return null;
}

interface FreshTerminalInspection {
  detail: TerminalDetail | null;
  exitCode: number | null;
  errorKind: string | null;
}

async function inspectFreshTerminalState(
  pi: ExtensionAPI,
  target: string,
  timeout = 2000,
): Promise<FreshTerminalInspection> {
  const res = await pi.exec("hc", ["get", target, "--json"], { timeout });
  if (res.code === 0 && res.stdout?.trim()) {
    try {
      const raw = JSON.parse(res.stdout) as {
        address?: string;
        name?: string | null;
        parent?: string | null;
        state?: string;
        status?: string | { app?: string; state?: string } | null;
        turn?: number;
        labels?: Record<string, string>;
        exit_code?: unknown;
      };
      if (raw && typeof raw === "object" && typeof raw.address === "string" && raw.address) {
        const agentStatus =
          typeof raw.status === "string"
            ? raw.status
            : raw.status && typeof raw.status === "object" && typeof raw.status.state === "string"
              ? raw.status.state
              : null;
        return {
          detail: {
            address: raw.address,
            name: raw.name ?? null,
            parent: raw.parent ?? null,
            state: raw.state ?? "unknown",
            agentStatus,
            turn: typeof raw.turn === "number" ? raw.turn : 0,
            labels: raw.labels ?? {},
          },
          exitCode: typeof raw.exit_code === "number" ? raw.exit_code : null,
          errorKind: null,
        };
      }
    } catch {
      // Fall through to errorKind parsing
    }
  }
  return {
    detail: null,
    exitCode: null,
    errorKind: parseHcErrorKind(res.stdout, res.stderr),
  };
}

function compactDiagText(text: string | null | undefined, maxLen = 360): string | null {
  const compact = text?.replace(/\s+/g, " ").trim() ?? "";
  if (!compact) return null;
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 3)}...`;
}

function evaluateReuseCompatibility(
  reuseRequested: boolean,
  roleId: string,
  expectedModel: string,
  existing: TerminalDetail | null,
  parentAddress?: string,
): { canReuse: boolean; recreatedReason?: string } {
  if (!reuseRequested || !existing || existing.state !== "live") {
    return { canReuse: false };
  }
  if (parentAddress && isForeignOwnedTerminal(existing, parentAddress)) {
    return {
      canReuse: false,
      recreatedReason: "foreign-owner",
    };
  }
  if (existing.labels.role && existing.labels.role !== roleId) {
    return {
      canReuse: false,
      recreatedReason: `role-changed(${existing.labels.role}->${roleId})`,
    };
  }
  if (existing.labels.model && existing.labels.model !== expectedModel) {
    return {
      canReuse: false,
      recreatedReason: `model-changed(${existing.labels.model}->${expectedModel})`,
    };
  }
  return { canReuse: true };
}

function previewTaskFirstLine(task: string | undefined, maxLen = 72): string {
  if (!task) return "";
  const first =
    task
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  if (first.length <= maxLen) return first;
  return `${first.slice(0, maxLen - 1)}…`;
}

export default function herdrOrchestrator(
  pi: ExtensionAPI,
  options?: HerdrOrchestratorOptions,
): void {
  if (!process.env.PYTHONUTF8) process.env.PYTHONUTF8 = "1";
  if (!process.env.PYTHONIOENCODING) process.env.PYTHONIOENCODING = "utf-8";

  const deferredReapDelaysMs = options?.deferredReapDelaysMs ?? DEFAULT_DEFERRED_REAP_DELAYS_MS;
  let sessionPolicyOverride: OrchestratorPolicy | null = null;
  let lastSwitchedTierId: string | null = null;
  let lastKnownModel: { provider?: string; id?: string } | null = null;
  let currentTurnDelegationState: OrchestratorDelegationState | null = null;

  const footerTracker: FooterStatusTracker = {
    seq: 0,
    getDelegationState: () => currentTurnDelegationState,
  };

  pi.registerFlag("role", {
    description: "Active sub-agent role ID managed by herdr-orchestrator",
    type: "string",
  });

  const currentRole = detectCurrentRole();

  let hasKnownChildren = false;
  let activeInprocWriters = 0;
  let reapedInCurrentTurn = false;
  let sessionGeneration = 0;
  let deferredReapTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredReapAttempt = 0;
  let keepIdleTimer: ReturnType<typeof setTimeout> | null = null;
  const inFlightAddresses = new Set<string>();
  const minTurnByAddress = new Map<string, number>();
  const idleSinceByAddress = new Map<string, number>();
  const nonSingletonSeqByBase = new Map<string, number>();
  const scopedSingletonNameByRole = new Map<string, string>();
  let reapQueue: Promise<void> = Promise.resolve();

  const recomputeDelegationState = (
    cwd: string,
    model?: { provider?: string; id?: string } | null,
    prompt?: string | null,
  ): OrchestratorDelegationState | null => {
    if (currentRole) {
      currentTurnDelegationState = null;
      return null;
    }
    let cfg: HarnessConfig;
    try {
      cfg = loadHarnessConfigCached(cwd);
    } catch {
      currentTurnDelegationState = null;
      return null;
    }
    const effectiveModel = model !== undefined ? model : lastKnownModel;
    const activeTierId = resolveActiveTierId(cfg, effectiveModel, lastSwitchedTierId);
    const state = evaluateOrchestratorDelegationState({
      config: cfg,
      policyOverride: sessionPolicyOverride,
      activeTierId,
      prompt: prompt ?? null,
    });
    currentTurnDelegationState = state;
    return state;
  };

  registerOrchestratorGuards(pi, currentRole, {
    hasMaybeActiveChildren: () => hasKnownChildren || inFlightAddresses.size > 0,
    hasActiveInprocWriter: () => activeInprocWriters > 0,
    getDelegationState: () => currentTurnDelegationState,
  });

  const clearDeferredReap = (): void => {
    if (deferredReapTimer !== null) {
      clearTimeout(deferredReapTimer);
      deferredReapTimer = null;
    }
    deferredReapAttempt = 0;
  };

  const clearKeepIdleTimer = (): void => {
    if (keepIdleTimer !== null) {
      clearTimeout(keepIdleTimer);
      keepIdleTimer = null;
    }
  };

  pi.on("session_shutdown", () => {
    sessionGeneration += 1;
    clearDeferredReap();
    clearKeepIdleTimer();
    sessionPolicyOverride = null;
    lastSwitchedTierId = null;
    lastKnownModel = null;
    currentTurnDelegationState = null;
    activeInprocWriters = 0;
    inFlightAddresses.clear();
    minTurnByAddress.clear();
    idleSinceByAddress.clear();
    nonSingletonSeqByBase.clear();
    scopedSingletonNameByRole.clear();
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionGeneration += 1;
    clearDeferredReap();
    clearKeepIdleTimer();
    sessionPolicyOverride = null;
    lastSwitchedTierId = null;
    lastKnownModel = ctx.model ?? null;
    currentTurnDelegationState = null;
    activeInprocWriters = 0;
    inFlightAddresses.clear();
    minTurnByAddress.clear();
    idleSinceByAddress.clear();
    nonSingletonSeqByBase.clear();
    scopedSingletonNameByRole.clear();

    if (currentRole) {
      await refreshFooterStatus(pi, ctx, currentRole, undefined, footerTracker);
      return;
    }

    try {
      const cfg = loadHarnessConfig(ctx.cwd);
      pruneTaskStorageDir(getTaskStorageDir(ctx.cwd, cfg), cfg.layout.maxTaskFiles ?? 60);
    } catch {
      // Ignore non-fatal storage GC errors
    }

    recomputeDelegationState(ctx.cwd, ctx.model ?? null, null);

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
        maxTaskFiles: 60,
        notifyParent: false,
      },
      tiers: {},
      roles: cloneBuiltinRoles(),
      orchestrator: createDefaultOrchestratorConfig(),
    };
  }

  for (const [cmdName, cmdSpec] of Object.entries(bootConfig.commands)) {
    const tierHint = bootConfig.tiers[cmdSpec.tier];
    const modelLabel = tierHint ? `${tierHint.model}:${tierHint.thinking}` : cmdSpec.tier;
    const desc = `${cmdSpec.description ?? `切换至 ${cmdSpec.tier} 档位`}（默认 ${modelLabel}；可跟 thinking 等级）`;
    pi.registerCommand(cmdName, {
      description: desc,
      handler: async (args, ctx) => {
        await switchModeCommand(pi, ctx, cmdName, args, async (tierId, model) => {
          lastSwitchedTierId = tierId;
          lastKnownModel = model;
          if (!currentRole) {
            recomputeDelegationState(ctx.cwd, model, null);
            await refreshFooterStatus(
              pi,
              ctx,
              null,
              hasKnownChildren ? undefined : [],
              footerTracker,
            );
          }
        });
      },
    });
  }

  // Sub-agent sessions expose `herdr_report` (`terminate: true`) and hide parent orchestration tools
  if (currentRole) {
    registerSubagentReportTool(pi, currentRole);
    return;
  }

  registerRolesCommand(pi);

  pi.on("before_agent_start", async (event, ctx) => {
    lastKnownModel = ctx.model ?? null;
    const prompt = "prompt" in event && typeof event.prompt === "string" ? event.prompt : null;
    const state = recomputeDelegationState(ctx.cwd, ctx.model ?? null, prompt);
    await refreshFooterStatus(
      pi,
      ctx,
      null,
      hasKnownChildren ? undefined : [],
      footerTracker,
    );

    if (!state?.locked) return;

    const triggerParts: string[] = [];
    if (state.trigger === "tier" || state.triggers?.includes("tier")) {
      triggerParts.push(`tier=${state.activeTierId ?? "tier"}`);
    }
    if (state.trigger === "intent" || state.triggers?.includes("intent")) {
      triggerParts.push(`keyword="${state.matchedKeyword ?? "intent"}"`);
    }
    if (state.trigger === "strict") {
      triggerParts.push("strict");
    }
    const triggerInfo = triggerParts.join(", ") || state.trigger || "locked";
    const notice =
      `\n\n<orchestrator_delegation policy="${state.policy}" trigger="${triggerInfo}">\n` +
      `当前回合已启用主会话编排委派锁（${triggerInfo}）。\n` +
      `- 禁止主会话直接调用 \`edit\` / \`write\`（允许路径与 \`herdr-tasks\` 任务单目录除外）或使用 Shell 文件写入/重定向修改业务代码。\n` +
      `- 请先完成必要的只读分析/规划，然后统一通过 \`herdr_dispatch\` 派发 \`implementer\`（或 DAG \`workers\` + \`verify\`）执行实现与验证。\n` +
      `- 如用户明确要求在主会话直接修改，可提示用户执行 \`/delegate off\` 临时关闭委派锁。\n` +
      `</orchestrator_delegation>`;

    return { systemPrompt: `${event.systemPrompt}${notice}` };
  });

  pi.on("agent_end", async (_event, ctx) => {
    recomputeDelegationState(ctx.cwd, ctx.model ?? lastKnownModel, null);
    await refreshFooterStatus(
      pi,
      ctx,
      null,
      hasKnownChildren ? undefined : [],
      footerTracker,
    );
  });

  pi.registerCommand("delegate", {
    description: "查看或覆盖当前会话的编排委派锁策略：/delegate [status|off|intent|tier|strict]",
    handler: async (rawArgs, ctx) => {
      const arg = (rawArgs?.trim().toLowerCase() ?? "") || "status";
      let cfg: HarnessConfig;
      try {
        cfg = loadHarnessConfigCached(ctx.cwd);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`/delegate: 配置加载失败 — ${msg}`, "error");
        return;
      }

      const orch = cfg.orchestrator ?? createDefaultOrchestratorConfig();
      if (arg === "status") {
        lastKnownModel = ctx.model ?? lastKnownModel;
        const activeTierId = resolveActiveTierId(cfg, lastKnownModel, lastSwitchedTierId);
        const effectiveState = evaluateOrchestratorDelegationState({
          config: cfg,
          policyOverride: sessionPolicyOverride,
          activeTierId,
          prompt: currentTurnDelegationState?.matchedKeyword ?? null,
        });
        const overrideTag = sessionPolicyOverride ? "（当前会话覆盖）" : "（配置默认）";
        const lockLabel = effectiveState.locked
          ? `已锁定 (${effectiveState.trigger}${effectiveState.activeTierId ? `:${effectiveState.activeTierId}` : ""}${effectiveState.matchedKeyword ? ` keyword="${effectiveState.matchedKeyword}"` : ""})`
          : "未锁定";
        ctx.ui.notify(
          [
            `编排委派锁状态: ${lockLabel}`,
            `- 生效策略: ${effectiveState.policy} ${overrideTag}`,
            `- 当前档位: ${activeTierId ?? "(未匹配)"}`,
            `- 委派档位 (delegateTiers): ${orch.delegateTiers.join(", ") || "(无)"}`,
            `- 意图关键词 (intentKeywords): ${orch.intentKeywords.join(", ") || "(无)"}`,
            `- 允许直写路径 (allowPaths): ${orch.allowPaths.join(", ") || "(无，仅 herdr-tasks 默认豁免)"}`,
            `- 拦截 Shell 写入 (blockShellWrites): ${orch.blockShellWrites}`,
          ].join("\n"),
          "info",
        );
        return;
      }

      if (!VALID_ORCHESTRATOR_POLICY.has(arg)) {
        ctx.ui.notify(
          "用法: /delegate [status|off|intent|tier|strict]",
          "warning",
        );
        return;
      }

      sessionPolicyOverride = arg as OrchestratorPolicy;
      lastKnownModel = ctx.model ?? lastKnownModel;
      const nextState = recomputeDelegationState(ctx.cwd, lastKnownModel, null);
      await refreshFooterStatus(
        pi,
        ctx,
        null,
        hasKnownChildren ? undefined : [],
        footerTracker,
      );
      const lockText = nextState?.locked ? `已锁定 (${nextState.trigger})` : "未锁定";
      ctx.ui.notify(
        `当前会话编排委派策略已切换为 "${sessionPolicyOverride}"（当前状态: ${lockText}）。`,
        "info",
      );
    },
  });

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

  function scheduleKeepIdleReap(ctx: ExtensionContext, delayMs: number): void {
    clearKeepIdleTimer();
    const gen = sessionGeneration;
    const waitMs = Math.max(25, Math.ceil(delayMs));
    const timer = setTimeout(() => {
      keepIdleTimer = null;
      if (gen !== sessionGeneration) return;
      void (async () => {
        try {
          const remaining = await autoReapIfNeeded(ctx, undefined, true);
          if (gen !== sessionGeneration) return;
          await refreshFooterStatus(pi, ctx, null, remaining ?? undefined, footerTracker);
        } catch {
          // Ignore transient CLI errors during idle TTL reap
        }
      })();
    }, waitMs);
    timer.unref?.();
    keepIdleTimer = timer;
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
        idleSinceByAddress.clear();
        clearDeferredReap();
        clearKeepIdleTimer();
        return null;
      }
      let autoCloseOnDone = true;
      try {
        autoCloseOnDone = loadHarnessConfigCached(ctx.cwd).layout.autoCloseOnDone;
      } catch {
        autoCloseOnDone = true;
      }

      const excludeAddresses = new Set<string>(inFlightAddresses);
      if (extraExclude) {
        for (const addr of extraExclude) excludeAddresses.add(addr);
      }

      const nowMs = Date.now();
      const { remaining } = await reapFinishedWorkersWithRemaining(
        pi,
        parentAddress,
        autoCloseOnDone,
        {
          excludeAddresses,
          minTurnByAddress,
          idleSinceByAddress,
          nowMs,
        },
      );
      const liveAddresses = new Set(
        remaining.filter((c) => c.state === "live").map((c) => c.address),
      );
      for (const addr of minTurnByAddress.keys()) {
        if (!liveAddresses.has(addr)) {
          minTurnByAddress.delete(addr);
        }
      }
      for (const addr of idleSinceByAddress.keys()) {
        if (!liveAddresses.has(addr)) {
          idleSinceByAddress.delete(addr);
        }
      }
      hasKnownChildren = remaining.length > 0;

      let shouldScheduleDeferred = false;
      let nearestKeepExpiryMs: number | null = null;

      for (const c of remaining) {
        if (c.state !== "live" || excludeAddresses.has(c.address)) continue;
        const labelAuto = c.labels.autoclose;
        const effectiveAuto =
          labelAuto === "false" ? false : labelAuto === "true" ? true : autoCloseOnDone;
        const keepIdleMs = getKeepIdleMs(c);
        const minTurn = minTurnByAddress.get(c.address) ?? 0;

        if (!isChildTurnSettled(c, minTurn)) {
          if (
            c.agentStatus !== "blocked" &&
            c.agentStatus !== "error" &&
            (effectiveAuto || keepIdleMs > 0)
          ) {
            shouldScheduleDeferred = true;
          }
          continue;
        }

        if (keepIdleMs > 0) {
          const since = idleSinceByAddress.get(c.address) ?? nowMs;
          idleSinceByAddress.set(c.address, since);
          const remMs = Math.max(25, since + keepIdleMs - nowMs + 50);
          if (nearestKeepExpiryMs === null || remMs < nearestKeepExpiryMs) {
            nearestKeepExpiryMs = remMs;
          }
        }
      }

      if (shouldScheduleDeferred) {
        scheduleDeferredReap(ctx, !fromTimer);
      } else {
        clearDeferredReap();
      }

      if (nearestKeepExpiryMs !== null) {
        scheduleKeepIdleReap(ctx, nearestKeepExpiryMs);
      } else {
        clearKeepIdleTimer();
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
      "Launch or reuse a sub-agent role (built-in presets: scout, implementer, reviewer; customizable via /roles or harness.json) via the hybrid runtime engine: automatically runs in-process `inproc` + CoW Overlay 3-way merge for DAG/`nodes`, `verify`, `overlay`, `changelist`, Perforce sync write tasks, parallel singleton write tasks, `runtime: \"inproc\"`, or when `$HC_TERMINAL_ID` is absent; uses Herdr `pty` split panes for regular single-role/async dispatches inside Herdr terminals, handling placement, model tier/inheritance resolution, long-task file staging, and inline report collection automatically.",
    promptSnippet:
      "Dispatch or reuse a sub-agent role via hybrid engine (inproc + CoW Overlay for DAG/verify/overlay/changelist/P4 sync writes/parallel singletons/no-HC; Herdr pty split panes for regular single/async runs)",
    promptGuidelines: [
      "Use herdr_dispatch to delegate tasks to sub-agent roles (built-in presets: scout, implementer, reviewer; customizable via /roles or harness.json) instead of manually constructing hc run or herdr-app split commands.",
      "When the user requests orchestration/delegation/dispatch (e.g. '编排', '派发', '分发', '并行实现', 'orchestrate', 'delegate', 'dispatch') or when the orchestrator delegation lock is active (e.g. on plan/deep tier), do not edit/write project files directly — delegate implementation via herdr_dispatch (implementer or DAG workers + verify).",
      "For single-worker dispatch, prefer wait: true to wait synchronously and receive the worker's report inline in the tool result without extra glue turns.",
      "For parallel multi-worker dispatch, prefer a single `herdr_dispatch({ workers: [...], wait: true })` call to launch all workers concurrently and receive all reports inline in one result; only pass `wait: false` with a dedicated `hc wait --children any --timeout 600` bash turn when you need streaming first-finished handling.",
      "Never mix `hc wait` with other tool calls in the same batch.",
      "After dispatching, do not duplicate the investigation or review the sub-agent is performing, and do not poll with `hc read` mid-flight.",
      "Pass a concise `title` (1-40 chars, e.g. 'cl71252-audit' or '排序修复') or a semantic `name` for non-singleton roles so Herdr labels and harness traces stay immediately identifiable.",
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
          description: "Task specification for the sub-agent (single-worker mode, omit when using `workers`)",
        }),
      ),
      name: Type.Optional(
        Type.String({
          description: "Optional custom terminal name (1-32 chars of a-z0-9-_); ignored with warning when role is singleton",
        }),
      ),
      title: Type.Optional(
        Type.String({
          description:
            "Optional concise task label (1-40 chars, e.g. 'cl71252-audit' or '排序修复') stored as Herdr terminal label `title` and shown in harness traces; works for both singleton and non-singleton roles",
        }),
      ),
      reuse: Type.Optional(
        Type.Boolean({
          description: "Reuse an existing idle terminal of the same name and matching model if available (default: true)",
        }),
      ),
      continueSession: Type.Optional(
        Type.Boolean({
          description:
            "When reusing an idle PTY terminal, keep prior conversation context if true, or send `/new` first if false",
        }),
      ),
      runtime: Type.Optional(
        Type.String({
          description:
            'Execution runtime override: "auto" (default), "inproc" (fast in-process Pi SDK session), or "pty" (Herdr split pane)',
        }),
      ),
      isolation: Type.Optional(
        Type.String({
          description:
            'Workspace write isolation mode: "overlay" (Copy-on-Write memory overlay + 3-way merge & batch P4/VCS commit) or "none"',
        }),
      ),
      changelist: Type.Optional(
        Type.String({
          description:
            'Perforce target Pending Changelist: existing CL number (e.g. "71252"), "new" to create an isolated [herdr] CL, or "default"',
        }),
      ),
      verify: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Post-merge verification shell commands run once in the workspace with automatic hot-repair retry on failure",
        }),
      ),
      maxRepairTurns: Type.Optional(
        Type.Number({
          description: "Maximum automatic repair turns when `verify` fails (default: 2)",
        }),
      ),
      maxConcurrency: Type.Optional(
        Type.Number({
          description: "Maximum concurrent in-process worker sessions in batch/DAG mode (default: 4)",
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
            "Wait synchronously for sub-agent(s) to report or finish before returning (default: false in single-worker PTY mode, true in batch/DAG/inproc mode)",
        }),
      ),
      waitTimeout: Type.Optional(
        Type.Number({
          description:
            "Wait timeout in seconds when waiting (defaults to role.waitTimeout or layout.defaultWaitTimeout)",
        }),
      ),
      killOnTimeout: Type.Optional(
        Type.Boolean({
          description:
            "Terminate timed-out worker terminal(s) and close their panes when waitTimeout expires (default: false)",
        }),
      ),
      workers: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Optional(
              Type.String({
                description: "Optional unique node ID for DAG dependencies and `{{id.report}}` interpolation",
              }),
            ),
            role: Type.String({
              description:
                "Role ID (built-in presets: scout, implementer, reviewer; or custom roles via /roles / harness.json)",
            }),
            task: Type.String({
              description: "Task specification for this sub-agent (supports `{{upstreamId.report}}` templates)",
            }),
            name: Type.Optional(
              Type.String({
                description: "Optional custom terminal/worker name",
              }),
            ),
            title: Type.Optional(
              Type.String({
                description:
                  "Optional concise task label (1-40 chars) stored as Herdr terminal label `title` and shown in harness traces",
              }),
            ),
            reuse: Type.Optional(
              Type.Boolean({
                description: "Reuse an existing idle terminal of the same name and matching model if available (default: true)",
              }),
            ),
            continueSession: Type.Optional(
              Type.Boolean({
                description: "Keep prior conversation context when reusing an idle PTY terminal",
              }),
            ),
            runtime: Type.Optional(
              Type.String({
                description: 'Runtime override for this worker: "auto" | "inproc" | "pty"',
              }),
            ),
            isolation: Type.Optional(
              Type.String({
                description: 'Write isolation override for this worker: "overlay" | "none"',
              }),
            ),
            dependsOn: Type.Optional(
              Type.Array(Type.String(), {
                description: "Upstream worker `id`s that must complete before this worker starts",
              }),
            ),
            verify: Type.Optional(
              Type.Array(Type.String(), {
                description: "Verification commands associated with this worker wave",
              }),
            ),
          }),
          {
            description:
              "Batch parallel or DAG dispatch specifications; mutually exclusive with top-level `role` / `task`",
          },
        ),
      ),
      nodes: Type.Optional(
        Type.Array(
          Type.Object({
            id: Type.Optional(
              Type.String({
                description: "Unique node ID for DAG dependencies and `{{id.report}}` interpolation",
              }),
            ),
            role: Type.String({
              description: "Role ID (scout, implementer, reviewer, or custom role)",
            }),
            task: Type.String({
              description: "Task specification (supports `{{upstreamId.report}}` templates)",
            }),
            name: Type.Optional(Type.String()),
            title: Type.Optional(Type.String()),
            runtime: Type.Optional(Type.String()),
            isolation: Type.Optional(Type.String()),
            dependsOn: Type.Optional(Type.Array(Type.String())),
            verify: Type.Optional(Type.Array(Type.String())),
          }),
          {
            description: "Alias of `workers` for declarative multi-stage DAG pipelines",
          },
        ),
      ),
    }),

    renderCall(args, theme) {
      const raw = (args ?? {}) as {
        role?: string;
        task?: string;
        name?: string;
        title?: string;
        wait?: boolean;
        changelist?: string | number;
        workers?: Array<{
          id?: string;
          role?: string;
          task?: string;
          name?: string;
          title?: string;
          dependsOn?: string[];
        }>;
        nodes?: Array<{
          id?: string;
          role?: string;
          task?: string;
          name?: string;
          title?: string;
          dependsOn?: string[];
        }>;
      };
      const list = Array.isArray(raw.nodes) && raw.nodes.length > 0 ? raw.nodes : raw.workers;
      const clTag =
        raw.changelist !== undefined ? ` ${theme.fg("dim", `[CL:${raw.changelist}]`)}` : "";

      if (Array.isArray(list) && list.length > 0) {
        const isDag = list.some((w) => Array.isArray(w.dependsOn) && w.dependsOn.length > 0);
        const kindTag = isDag ? `dag(${list.length})` : `batch(${list.length})`;
        const rolesSummary = list
          .map((w) => w.title || w.id || w.name || w.role || "worker")
          .join(", ");
        const header = `${theme.fg("toolTitle", theme.bold("herdr_dispatch "))}${theme.fg("accent", kindTag)}${clTag} ${theme.fg("muted", `[${rolesSummary}]`)}`;
        const items = list.slice(0, 4).map((w, idx) => {
          const label = w.title || w.id || w.name || w.role || "worker";
          const deps =
            Array.isArray(w.dependsOn) && w.dependsOn.length > 0
              ? ` ←(${w.dependsOn.join(",")})`
              : "";
          return `  ${theme.fg("dim", `${idx + 1}.`)} ${theme.fg("text", `${label}${deps}`)}: ${theme.fg("muted", previewTaskFirstLine(w.task, 64))}`;
        });
        if (list.length > 4) {
          items.push(theme.fg("dim", `  … +${list.length - 4} more`));
        }
        return new Text([header, ...items].join("\n"), 0, 0);
      }

      const roleLabel = raw.name ? `${raw.role ?? "worker"}(${raw.name})` : (raw.role ?? "worker");
      const modeTag = raw.wait ? "sync" : "async";
      const titleTag = sanitizeTaskTitle(raw.title);
      const preview = previewTaskFirstLine(raw.task, 72);
      const tail = titleTag ? `${titleTag}${preview ? ` · ${preview}` : ""}` : preview;
      const line = `${theme.fg("toolTitle", theme.bold("herdr_dispatch "))}${theme.fg("accent", roleLabel)} ${theme.fg("dim", `[${modeTag}]`)}${clTag}${tail ? ` ${theme.fg("muted", tail)}` : ""}`;
      return new Text(line, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme) {
      if (isPartial) {
        const first = result.content?.[0];
        const partialText = first && first.type === "text" ? first.text : "Dispatching...";
        return new Text(theme.fg("muted", partialText), 0, 0);
      }

      const details = result.details as Record<string, unknown> | undefined;
      if (!details || typeof details !== "object") {
        const first = result.content?.[0];
        return new Text(first && first.type === "text" ? first.text : "", 0, 0);
      }

      const rawWorkers = Array.isArray(details.workers)
        ? (details.workers as Array<Record<string, unknown>>)
        : [details];

      const lines: string[] = [];
      const topCl = typeof details.changelist === "string" ? details.changelist : undefined;
      const topBundle = typeof details.bundleId === "string" ? details.bundleId : undefined;
      if (topCl || topBundle) {
        const headerBadges: string[] = [];
        if (topCl) headerBadges.push(theme.fg("accent", `P4 CL #${topCl}`));
        if (topBundle) headerBadges.push(theme.fg("dim", `bundle:${topBundle}`));
        lines.push(headerBadges.join(" · "));
      }

      for (const w of rawWorkers) {
        const st = typeof w.status === "string" ? w.status : "completed";
        const repSt = typeof w.reportStatus === "string" ? w.reportStatus : undefined;
        const badge =
          st === "timeout"
            ? theme.fg("warning", "⏱ timeout")
            : st === "aborted"
              ? theme.fg("warning", "⊘ aborted")
              : st === "skipped"
                ? theme.fg("dim", "↷ skipped")
                : st === "failed"
                  ? theme.fg("error", "✗ failed")
                  : st === "dispatched"
                    ? theme.fg("accent", "→ dispatched")
                    : repSt === "blocked"
                      ? theme.fg("warning", "! blocked")
                      : theme.fg("success", "✓ done");

        const term = typeof w.terminal === "string" ? w.terminal : "worker";
        const addr = typeof w.address === "string" ? w.address : "";
        const role = typeof w.role === "string" ? w.role : "";
        const model = typeof w.model === "string" ? w.model : "";
        const layout = typeof w.layout === "string" ? w.layout : "";
        const reusedTag = w.reused ? " · reused" : "";
        const meta = [role, model, layout].filter(Boolean).join(" · ") + reusedTag;

        lines.push(
          `${badge} ${theme.bold(term)}${addr ? theme.fg("dim", ` (${addr})`) : ""} ${theme.fg("muted", `[${meta}]`)}`,
        );

        const bodyText =
          typeof w.report === "string" && w.report.trim()
            ? w.report.trim()
            : typeof w.skipReason === "string" && w.skipReason.trim()
              ? w.skipReason.trim()
              : typeof w.error === "string" && w.error.trim()
                ? w.error.trim()
                : typeof w.tailOutput === "string" && w.tailOutput.trim()
                  ? w.tailOutput.trim()
                  : "";

        if (bodyText) {
          const bodyLines = bodyText.split(/\r?\n/);
          const maxPreviewLines = expanded ? bodyLines.length : 6;
          for (const bl of bodyLines.slice(0, maxPreviewLines)) {
            lines.push(`  ${theme.fg("text", bl)}`);
          }
          if (!expanded && bodyLines.length > maxPreviewLines) {
            lines.push(
              `  ${theme.fg("dim", `… (+${bodyLines.length - maxPreviewLines} lines, expand tool output to view full report)`)}`,
            );
          }
        } else if (w.reportDeliveredViaHcSend) {
          lines.push(`  ${theme.fg("dim", "(report delivered via <hc> message)")}`);
        }
      }

      if (typeof details.flushError === "string" && details.flushError.trim()) {
        lines.push(theme.fg("error", `✗ ${details.flushError.trim()}`));
      }
      if (Array.isArray(details.warnings)) {
        for (const warn of details.warnings) {
          if (typeof warn === "string" && warn.trim()) {
            lines.push(theme.fg("warning", `⚠ ${warn.trim()}`));
          }
        }
      }

      return new Text(lines.join("\n"), 0, 0);
    },

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const hasWorkers = params.workers !== undefined;
      const hasNodes = params.nodes !== undefined;
      const hasSingle = params.role !== undefined || params.task !== undefined;

      if (hasWorkers && hasNodes) {
        throw new Error("不能同时传入 `workers` 与 `nodes`，请二选一。");
      }
      if ((hasWorkers || hasNodes) && hasSingle) {
        throw new Error("不能同时传入 `workers`/`nodes` 数组与顶层 `role`/`task`，请二选一。");
      }

      type RawWorkerInput = {
        id?: string;
        role: string;
        task: string;
        name?: string;
        title?: string;
        reuse?: boolean;
        continueSession?: boolean;
        runtime?: string;
        isolation?: string;
        dependsOn?: string[];
        verify?: string[];
      };

      const batchInput = hasNodes ? params.nodes : params.workers;
      let rawItems: RawWorkerInput[];
      if (hasWorkers || hasNodes) {
        if (!Array.isArray(batchInput) || batchInput.length === 0) {
          throw new Error("`workers` / `nodes` 必须为非空数组。");
        }
        rawItems = batchInput;
      } else {
        if (!params.role || !params.task) {
          throw new Error("请提供顶层 `role` 与 `task`，或提供非空 `workers` / `nodes` 数组。");
        }
        rawItems = [
          {
            role: params.role,
            task: params.task,
            name: params.name,
            title: params.title,
            reuse: params.reuse,
            continueSession: params.continueSession,
            runtime: params.runtime,
            isolation: params.isolation,
          },
        ];
      }

      const config = loadHarnessConfigCached(ctx.cwd);
      const parentThinking =
        (typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined) ??
        ctx.thinkingLevel;

      const inprocAvailable = Boolean(
        options?.inprocSessionFactory || canUseNativeInprocSdk(ctx),
      );
      const hasStrictV2OnlyFeatures =
        hasNodes ||
        params.changelist !== undefined ||
        (Array.isArray(params.verify) && params.verify.length > 0) ||
        params.isolation === "overlay" ||
        rawItems.some(
          (item) =>
            (Array.isArray(item.dependsOn) && item.dependsOn.length > 0) ||
            (Array.isArray(item.verify) && item.verify.length > 0) ||
            item.isolation === "overlay" ||
            /\{\{\s*[A-Za-z0-9_-]+\.report\s*\}\}/.test(item.task),
        );
      const hasExplicitDagOrVerify =
        hasStrictV2OnlyFeatures || rawItems.some((item) => Boolean(item.id));

      const isBatchMode = hasWorkers || hasNodes;
      const forceSyncForV2 =
        hasExplicitDagOrVerify ||
        params.runtime === "inproc" ||
        rawItems.some((item) => item.runtime === "inproc");
      const shouldWait =
        isBatchMode || forceSyncForV2 ? (params.wait ?? true) : (params.wait ?? false);

      // Decide whether this call executes via the v2 in-process DAG/CoW engine
      const layoutDefaultRuntime = config.layout.defaultRuntime ?? "auto";
      const itemRuntimes: WorkerRuntimeMode[] = rawItems.map((item) => {
        const roleRuntime = config.roles[item.role]?.runtime;
        const r = (
          item.runtime ??
          params.runtime ??
          (roleRuntime && roleRuntime !== "auto" ? roleRuntime : undefined) ??
          (layoutDefaultRuntime !== "auto" ? layoutDefaultRuntime : undefined) ??
          "auto"
        )
          .trim()
          .toLowerCase();
        return r === "inproc" || r === "pty" ? r : "auto";
      });

      const anyExplicitInproc = itemRuntimes.includes("inproc");
      const anyExplicitPty = itemRuntimes.includes("pty");

      if (anyExplicitPty && (hasStrictV2OnlyFeatures || anyExplicitInproc)) {
        throw new Error(
          '不能将 `runtime: "pty"` 与 `inproc`、`DAG (nodes/dependsOn/{{id.report}})`、`verify`、`isolation: "overlay"` 或 `changelist` 同时混用。请移除 `runtime: "pty"` 以使用进程内 v2 引擎，或移除上述 v2 专属参数。',
        );
      }

      const writableSingletonRolesSeen = new Set<string>();
      let hasParallelWritableSingletons = false;
      if (rawItems.length > 1) {
        for (const item of rawItems) {
          const spec = config.roles[item.role];
          if (spec?.writable && spec?.singleton) {
            if (writableSingletonRolesSeen.has(item.role)) {
              hasParallelWritableSingletons = true;
              break;
            }
            writableSingletonRolesSeen.add(item.role);
          }
        }
      }
      const hasHerdrPty = Boolean(process.env.HC_TERMINAL_ID);

      if ((anyExplicitInproc || hasExplicitDagOrVerify) && !inprocAvailable) {
        throw new Error(
          "当前运行环境未启用进程内 Pi SDK（缺少 modelRegistry 或 createAgentSession），无法执行 `inproc` / `overlay` / `DAG` 模式。",
        );
      }

      const hasRoleDefaultVerifyForSync =
        params.wait !== false &&
        params.verify === undefined &&
        params.isolation !== "none" &&
        rawItems.some((item) => {
          if (item.verify !== undefined || item.isolation === "none") return false;
          const roleVerify = config.roles[item.role]?.verify;
          return Array.isArray(roleVerify) && roleVerify.length > 0;
        });

      const hasPerforceWritableSync =
        params.wait !== false &&
        params.isolation !== "none" &&
        (config.vcs?.mode === "perforce" ||
          (config.vcs?.mode !== "git" &&
            config.vcs?.mode !== "none" &&
            hasPerforceWorkspaceHint(ctx.cwd))) &&
        rawItems.some(
          (item) => Boolean(config.roles[item.role]?.writable) && item.isolation !== "none",
        );

      const useV2InprocEngine =
        inprocAvailable &&
        !anyExplicitPty &&
        (hasExplicitDagOrVerify ||
          hasRoleDefaultVerifyForSync ||
          hasPerforceWritableSync ||
          anyExplicitInproc ||
          hasParallelWritableSingletons ||
          !hasHerdrPty);

      if (useV2InprocEngine) {
        const defaultTimeout = Math.max(
          config.layout.defaultWaitTimeout,
          ...rawItems.map((it) => config.roles[it.role]?.waitTimeout ?? 0),
        );
        const rawWaitTimeout =
          typeof params.waitTimeout === "number" && Number.isFinite(params.waitTimeout)
            ? params.waitTimeout
            : defaultTimeout;
        const waitTimeoutSec = Math.max(10, Math.floor(rawWaitTimeout));

        const v2Nodes: V2WorkerNodeInput[] = rawItems.map((item) => {
          const isoRaw = (item.isolation ?? params.isolation)?.trim().toLowerCase();
          const isolation: IsolationMode | undefined =
            isoRaw === "overlay" || isoRaw === "none" ? isoRaw : undefined;
          return {
            id: item.id,
            role: item.role,
            task: item.task,
            name: item.name,
            title: sanitizeTaskTitle(item.title),
            isolation,
            dependsOn: item.dependsOn,
            verify: item.verify,
          };
        });

        const hasWritableNode = v2Nodes.some((n) => Boolean(config.roles[n.role]?.writable));
        if (hasWritableNode) activeInprocWriters += 1;
        try {
          return await executeV2Dispatch({
            pi,
            ctx,
            config,
            parentThinking,
            nodes: v2Nodes,
            isSingleMode: !isBatchMode,
            batchTitle: sanitizeTaskTitle(params.title),
            changelist: params.changelist,
            batchVerify: params.verify,
            maxRepairTurns: params.maxRepairTurns,
            maxConcurrency: params.maxConcurrency,
            waitTimeoutSec,
            signal,
            onUpdate,
            inprocSessionFactory: options?.inprocSessionFactory,
            vcsExec: options?.vcsExec,
            verifyShellExec: options?.verifyShellExec,
          });
        } finally {
          if (hasWritableNode) activeInprocWriters = Math.max(0, activeInprocWriters - 1);
        }
      }

      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        throw new Error(
          "当前会话未运行在 herdr-core (缺少 $HC_TERMINAL_ID)，无法调用 PTY 模式的 herdr_dispatch。",
        );
      }

      const killOnTimeout = params.killOnTimeout ?? false;
      const reportsDir = getReportsStorageDir(ctx.cwd, config);
      const focusChild = params.focus ?? false;

      type PreparedItem = {
        role: string;
        task: string;
        title?: string;
        reuse: boolean;
        continueSession?: boolean;
        roleSpec: HarnessConfig["roles"][string];
        resolved: ResolvedRoleModel;
        expectedModel: string;
        termName: string;
        promptAbs?: string;
        nameIgnoredWarning?: string;
        tierFallbackWarning?: string;
        existing: TerminalDetail | null;
        canReuseExisting: boolean;
        recreatedReason?: string;
        autoSeqBase?: string;
        autoSeqNum?: number;
        rememberScopedSingleton?: string;
      };

      const seenTermNames = new Set<string>();
      const seenSingletons = new Set<string>();
      const pendingSeqByBase = new Map<string, number>(nonSingletonSeqByBase);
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
        const expectedModel = `${resolved.provider}/${resolved.model}:${resolved.thinking}`;
        const tierFallbackWarning = resolved.fallbackFromTier
          ? `档位 "${resolved.fallbackFromTier}" 未定义，已自动继承主会话模型 ${resolved.provider}/${resolved.model}`
          : undefined;

        const requestedName = item.name?.trim().toLowerCase();
        const taskTitle = sanitizeTaskTitle(item.title);
        const itemReuse = item.reuse ?? true;
        let termName: string;
        let nameIgnoredWarning: string | undefined;
        let preloadedExisting: TerminalDetail | null = null;
        let autoSeqBase: string | undefined;
        let autoSeqNum: number | undefined;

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
          const stickyScoped = scopedSingletonNameByRole.get(item.role);
          if (stickyScoped) {
            const stickyExisting = await getTerminal(pi, stickyScoped, 2000);
            if (
              stickyExisting &&
              stickyExisting.state === "live" &&
              !isForeignOwnedTerminal(stickyExisting, parentAddress)
            ) {
              termName = stickyScoped;
              preloadedExisting = stickyExisting;
            } else {
              termName = roleSpec.terminal;
            }
          } else {
            termName = roleSpec.terminal;
          }
        } else if (requestedName) {
          termName = requestedName;
        } else if (rawItems.length > 1) {
          let nextSeq = (pendingSeqByBase.get(roleSpec.terminal) ?? 0) + 1;
          while (seenTermNames.has(`${roleSpec.terminal}-${nextSeq}`)) {
            nextSeq += 1;
          }
          pendingSeqByBase.set(roleSpec.terminal, nextSeq);
          autoSeqBase = roleSpec.terminal;
          autoSeqNum = nextSeq;
          termName = `${roleSpec.terminal}-${nextSeq}`;
        } else {
          const prevSeq = pendingSeqByBase.get(roleSpec.terminal) ?? 0;
          if (prevSeq === 0) {
            pendingSeqByBase.set(roleSpec.terminal, 1);
            autoSeqBase = roleSpec.terminal;
            autoSeqNum = 1;
            termName = roleSpec.terminal;
          } else {
            let canReuseBase = false;
            if (itemReuse) {
              const baseExisting = await getTerminal(pi, roleSpec.terminal, 2000);
              if (
                baseExisting &&
                baseExisting.state === "live" &&
                baseExisting.agentStatus !== "working" &&
                !isForeignOwnedTerminal(baseExisting, parentAddress)
              ) {
                const compat = evaluateReuseCompatibility(
                  true,
                  item.role,
                  expectedModel,
                  baseExisting,
                  parentAddress,
                );
                if (compat.canReuse) {
                  canReuseBase = true;
                  preloadedExisting = baseExisting;
                }
              }
            }
            if (canReuseBase) {
              termName = roleSpec.terminal;
            } else {
              const nextSeq = prevSeq + 1;
              pendingSeqByBase.set(roleSpec.terminal, nextSeq);
              autoSeqBase = roleSpec.terminal;
              autoSeqNum = nextSeq;
              termName = `${roleSpec.terminal}-${nextSeq}`;
            }
          }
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
          title: taskTitle,
          reuse: itemReuse,
          continueSession: item.continueSession,
          roleSpec,
          resolved,
          expectedModel,
          termName,
          promptAbs,
          nameIgnoredWarning,
          tierFallbackWarning,
          existing: preloadedExisting,
          canReuseExisting: false,
          autoSeqBase,
          autoSeqNum,
        });
      }

      // Pre-flight check existing terminals so any working conflict aborts before launching any worker.
      // When a terminal name is owned by another parent session (cross-space/cross-session collision),
      // never block on, reuse, interrupt, or close it — isolate into a parent-scoped name instead.
      const existingList = await Promise.all(
        prepared.map((p) => (p.existing ? Promise.resolve(p.existing) : getTerminal(pi, p.termName, 2000))),
      );
      for (let i = 0; i < prepared.length; i++) {
        let existing = existingList[i];
        if (isForeignOwnedTerminal(existing, parentAddress)) {
          const originalName = prepared[i].termName;
          let resolvedName = "";
          let resolvedExisting: TerminalDetail | null = null;
          for (let attempt = 1; attempt <= 20; attempt++) {
            const candidate = buildParentScopedTerminalName(
              originalName,
              parentAddress,
              attempt === 1 ? undefined : attempt,
            );
            if (seenTermNames.has(candidate)) continue;
            const candidateExisting = await getTerminal(pi, candidate, 2000);
            if (isForeignOwnedTerminal(candidateExisting, parentAddress)) continue;
            resolvedName = candidate;
            resolvedExisting = candidateExisting;
            break;
          }
          if (!resolvedName) {
            throw new Error(
              `终端 "${originalName}" 归属其他父会话，且未能分配可用的父会话隔离名称。`,
            );
          }
          seenTermNames.delete(originalName);
          seenTermNames.add(resolvedName);
          prepared[i].termName = resolvedName;
          existing = resolvedExisting;
          if (prepared[i].roleSpec.singleton) {
            prepared[i].rememberScopedSingleton = resolvedName;
          }
        }

        prepared[i].existing = existing;
        if (existing && existing.state === "live" && existing.agentStatus === "working") {
          throw new Error(
            `终端 "${prepared[i].termName}" (${existing.address}) 正在执行任务（working），已拒绝覆盖发送。请先执行 \`hc wait ${prepared[i].termName}\` 或 \`hc interrupt ${prepared[i].termName}\`。`,
          );
        }
        const compat = evaluateReuseCompatibility(
          prepared[i].reuse,
          prepared[i].role,
          prepared[i].expectedModel,
          existing,
          parentAddress,
        );
        prepared[i].canReuseExisting = compat.canReuse;
        prepared[i].recreatedReason = compat.recreatedReason;
      }

      // Commit auto-increment sequence numbers and sticky scoped singleton names after pre-flight succeeds
      for (const item of prepared) {
        if (item.autoSeqBase && typeof item.autoSeqNum === "number") {
          const cur = nonSingletonSeqByBase.get(item.autoSeqBase) ?? 0;
          if (item.autoSeqNum > cur) {
            nonSingletonSeqByBase.set(item.autoSeqBase, item.autoSeqNum);
          }
        }
        if (item.rememberScopedSingleton) {
          scopedSingletonNameByRole.set(item.role, item.rememberScopedSingleton);
        }
      }

      const callProtectedAddresses = new Set<string>();
      let callReleased = false;
      const registerInFlight = (address: string, initialTurn: number) => {
        if (callReleased) return;
        callProtectedAddresses.add(address);
        inFlightAddresses.add(address);
        minTurnByAddress.set(address, initialTurn);
        idleSinceByAddress.delete(address);
      };
      const unregisterInFlight = (address: string) => {
        callProtectedAddresses.delete(address);
        inFlightAddresses.delete(address);
        minTurnByAddress.delete(address);
        idleSinceByAddress.delete(address);
      };
      const releaseCallProtected = () => {
        callReleased = true;
        for (const addr of callProtectedAddresses) {
          inFlightAddresses.delete(addr);
        }
        callProtectedAddresses.clear();
      };

      for (const item of prepared) {
        if (item.canReuseExisting && item.existing && item.existing.state === "live") {
          registerInFlight(item.existing.address, item.existing.turn);
        }
      }

      type DispatchedWorker = {
        role: string;
        termName: string;
        title?: string;
        childAddress: string;
        reused: boolean;
        recreatedReason?: string;
        tierId: string;
        model: string;
        layout: string;
        taskFile: string | null;
        initialTurn: number;
        dispatchedAt: number;
        waitTimeoutDefault: number;
        nameIgnoredWarning?: string;
        tierFallbackWarning?: string;
        status?: "completed" | "timeout" | "aborted";
        report?: string;
        reportStatus?: WorkerReportStatus;
        reportDeliveredVia?: "herdr_report" | "hc_send" | "tail_output";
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
          if (item.canReuseExisting) {
            const layout = await attachSplitLayout(
              pi,
              config,
              parentAddress,
              existing.address,
              item.roleSpec.placement,
              focusChild,
              {
                excludeAddresses: inFlightAddresses,
                minTurnByAddress,
                idleSinceByAddress,
              },
            );
            const dispatchedAt = Date.now();
            prepareWorkerReportSlot(reportsDir, existing.address, {
              mode: shouldWait ? "inline" : "send",
              parentAddress,
              dispatchedAt,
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
            if (item.title) {
              try {
                await pi.exec("hc", ["label", existing.address, `title=${item.title}`], {
                  cwd: ctx.cwd,
                  timeout: 2000,
                  signal,
                });
              } catch {
                // Non-fatal label update failure on reused terminal
              }
            }
            let effectiveInitialTurn = existing.turn;
            if (item.continueSession === false) {
              await pi.exec("hc", ["send", existing.address, "--", "/new"], {
                cwd: ctx.cwd,
                timeout: 10000,
                signal,
              });
              let resetTurn = 0;
              for (let attempt = 0; attempt < 3; attempt++) {
                if (attempt > 0) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
                const detail = await getTerminal(pi, existing.address, 2000);
                if (detail && detail.turn < existing.turn) {
                  resetTurn = detail.turn;
                  break;
                }
              }
              effectiveInitialTurn = resetTurn;
              registerInFlight(existing.address, effectiveInitialTurn);
            }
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
              title: item.title,
              childAddress: existing.address,
              reused: true,
              tierId: item.resolved.tierId,
              model: item.expectedModel,
              layout,
              taskFile,
              initialTurn: effectiveInitialTurn,
              dispatchedAt,
              waitTimeoutDefault: item.roleSpec.waitTimeout ?? config.layout.defaultWaitTimeout,
              nameIgnoredWarning: item.nameIgnoredWarning,
              tierFallbackWarning: item.tierFallbackWarning,
            };
          }

          if (!isForeignOwnedTerminal(existing, parentAddress)) {
            const tabCtx = await getTabPaneContext(pi, parentAddress);
            const oldPane = tabCtx?.allPaneByTerminal.get(existing.address);
            await closeWorkerTerminal(pi, existing, oldPane);
            minTurnByAddress.delete(existing.address);
            idleSinceByAddress.delete(existing.address);
          }
        } else if (existing && !isForeignOwnedTerminal(existing, parentAddress)) {
          await pi.exec("hc", ["rm", existing.address], { timeout: 2000 });
          minTurnByAddress.delete(existing.address);
          idleSinceByAddress.delete(existing.address);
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

        const toolsArg = resolveCliToolsArg(item.roleSpec.tools);
        if (toolsArg) {
          piArgs.push("--tools", toolsArg);
        }

        if (item.promptAbs) {
          piArgs.push("--append-system-prompt", item.promptAbs);
        }

        const labelArgs: string[] = [
          "--label",
          `role=${item.role}`,
          "--label",
          `writable=${item.roleSpec.writable ? "true" : "false"}`,
          "--label",
          `model=${item.expectedModel}`,
          "--label",
          `orchestrator.parent=${parentAddress}`,
        ];
        if (item.roleSpec.autoCloseOnDone !== undefined) {
          labelArgs.push("--label", `autoclose=${item.roleSpec.autoCloseOnDone ? "true" : "false"}`);
        }
        if (item.roleSpec.keepIdleSeconds !== undefined && item.roleSpec.keepIdleSeconds > 0) {
          labelArgs.push("--label", `keep_idle_sec=${item.roleSpec.keepIdleSeconds}`);
        }
        if (item.title) {
          labelArgs.push("--label", `title=${item.title}`);
        }

        const runArgs: string[] = [
          "run",
          "--bg",
          "--json",
          ...(config.layout.notifyParent ? [] : ["--no-notify"]),
          "--name",
          item.termName,
          ...labelArgs,
          "--cwd",
          ctx.cwd,
          ...piArgs,
        ];

        const maxFreshAttempts = 2;
        let cachedPayload: { messageToSend: string; taskFile: string | null } | null = null;
        const earlyFinishDiags: string[] = [];

        const cleanupEarlyFinishedAttempt = async (
          childAddress: string,
          inspected: FreshTerminalInspection,
          waitSummary: string,
          sendSummary?: string,
          forceClosedState = false,
        ): Promise<string> => {
          const tail = await readTerminalOutput(pi, childAddress, 30);
          const diagParts = [
            `addr=${childAddress}`,
            `state=${inspected.detail?.state ?? inspected.errorKind ?? "unknown"}`,
          ];
          if (inspected.exitCode !== null) {
            diagParts.push(`exit_code=${inspected.exitCode}`);
          }
          if (waitSummary) {
            diagParts.push(`wait=${waitSummary}`);
          }
          if (sendSummary) {
            diagParts.push(`send=${sendSummary}`);
          }
          const compactTail = compactDiagText(tail);
          if (compactTail) {
            diagParts.push(`tail=${compactTail}`);
          }

          cleanupWorkerReportSlot(reportsDir, childAddress);
          unregisterInFlight(childAddress);

          const focusStatus = await getWindowFocusStatus(pi);
          const tabCtx = await getTabPaneContext(pi, parentAddress);
          const paneId = tabCtx?.allPaneByTerminal.get(childAddress);
          const baseDetail: TerminalDetail = inspected.detail ?? {
            address: childAddress,
            name: item.termName,
            parent: parentAddress,
            state: "exited",
            agentStatus: null,
            turn: 0,
            labels: { "orchestrator.parent": parentAddress },
          };
          const detailForClose: TerminalDetail =
            forceClosedState && baseDetail.state === "live"
              ? { ...baseDetail, state: "exited" }
              : baseDetail;
          await closeWorkerTerminal(pi, detailForClose, paneId);
          if (tabCtx && focusStatus?.focusedPane && paneId && focusStatus.focusedPane === paneId) {
            await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
              timeout: 2000,
            });
          }

          return diagParts.join(", ");
        };

        for (let attempt = 0; attempt < maxFreshAttempts; attempt++) {
          if (callReleased) {
            throw new Error(`派发调用已提前中止，取消子终端 "${item.termName}" 启动重试。`);
          }
          onUpdate?.({
            content: [
              {
                type: "text",
                text:
                  attempt === 0
                    ? `Starting ${item.termName} (${item.resolved.model}:${item.resolved.thinking})...`
                    : `Retrying ${item.termName} (attempt ${attempt + 1}/${maxFreshAttempts}) after early exit...`,
              },
            ],
            details: {
              phase: "launch",
              role: item.role,
              terminal: item.termName,
              ...(attempt > 0 ? { attempt: attempt + 1 } : {}),
            },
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
            {
              excludeAddresses: inFlightAddresses,
              minTurnByAddress,
              idleSinceByAddress,
            },
          );

          onUpdate?.({
            content: [{ type: "text", text: `Waiting for ${item.termName} (${childAddress}) readiness...` }],
            details: { phase: "wait-ready", address: childAddress, layout },
          });

          const waitRes = await pi.exec("hc", ["wait", childAddress, "--timeout", "30"], {
            cwd: ctx.cwd,
            timeout: 35000,
            signal,
          });
          const waitParsed = parseWaitResult(
            waitRes.stdout ?? "",
            waitRes.code,
            waitRes.stderr ?? "",
            Boolean(signal?.aborted),
          );
          const waitSummary = `${waitParsed.reason}(code=${waitRes.code})`;

          const postWait = await inspectFreshTerminalState(pi, childAddress, 2000);
          const earlyAfterWait =
            (postWait.detail !== null && postWait.detail.state !== "live") ||
            (postWait.errorKind === "not_found" && waitParsed.reason !== "timeout");
          if (earlyAfterWait) {
            const diag = await cleanupEarlyFinishedAttempt(childAddress, postWait, waitSummary);
            earlyFinishDiags.push(`attempt ${attempt + 1}: ${diag}`);
            if (attempt + 1 < maxFreshAttempts) {
              continue;
            }
            throw new Error(
              `子终端 "${item.termName}" 连续 ${maxFreshAttempts} 次在首包投递前早退，已清理槽位与僵尸窗格。诊断: ${earlyFinishDiags.join(" | ")}`,
            );
          }

          if (!cachedPayload) {
            cachedPayload = buildDispatchPayload(
              ctx.cwd,
              config,
              item.termName,
              item.role,
              parentAddress,
              item.task,
              item.roleSpec.maxTurnsHint,
            );
          }
          const { messageToSend, taskFile } = cachedPayload;

          const dispatchedAt = Date.now();
          prepareWorkerReportSlot(reportsDir, childAddress, {
            mode: shouldWait ? "inline" : "send",
            parentAddress,
            dispatchedAt,
          });

          let sendRes: { code: number; stdout: string; stderr: string };
          try {
            sendRes = await pi.exec("hc", ["send", childAddress, "--", messageToSend], {
              cwd: ctx.cwd,
              timeout: 15000,
              signal,
            });
          } catch (err) {
            cleanupWorkerReportSlot(reportsDir, childAddress);
            throw err;
          }

          if (sendRes.code !== 0) {
            const sendErrorKind = parseHcErrorKind(sendRes.stdout, sendRes.stderr);
            const postSend = await inspectFreshTerminalState(pi, childAddress, 2000);
            const earlyOnSend =
              sendErrorKind === "finished" ||
              postSend.errorKind === "not_found" ||
              (postSend.detail !== null && postSend.detail.state !== "live");
            if (earlyOnSend) {
              const sendRaw = compactDiagText(sendRes.stderr || sendRes.stdout, 200);
              const sendSummary = `code=${sendRes.code}${sendErrorKind ? `,kind=${sendErrorKind}` : ""}${sendRaw ? `,msg=${sendRaw}` : ""}`;
              const diag = await cleanupEarlyFinishedAttempt(
                childAddress,
                postSend,
                waitSummary,
                sendSummary,
                sendErrorKind === "finished",
              );
              earlyFinishDiags.push(`attempt ${attempt + 1}: ${diag}`);
              if (attempt + 1 < maxFreshAttempts) {
                continue;
              }
              throw new Error(
                `子终端 "${item.termName}" 连续 ${maxFreshAttempts} 次在首包投递前早退，已清理槽位与僵尸窗格。诊断: ${earlyFinishDiags.join(" | ")}`,
              );
            }

            // Terminal is still live and send failed for a non-finished reason (e.g. trust prompt / busy):
            // clean up the undelivered report slot, keep the live terminal open for inspection, and do NOT retry.
            cleanupWorkerReportSlot(reportsDir, childAddress);
            const liveTail = compactDiagText(await readTerminalOutput(pi, childAddress, 30));
            const tailSuffix = liveTail ? ` 终端尾部: ${liveTail}` : "";
            throw new Error(
              `子终端 "${item.termName}" (${childAddress}) 已启动但发送首条任务失败: ${sendRes.stderr || sendRes.stdout}。请先用 \`hc read ${item.termName}\` 检查是否有信任弹窗或报错。${tailSuffix}`,
            );
          }

          return {
            role: item.role,
            termName: item.termName,
            title: item.title,
            childAddress,
            reused: false,
            recreatedReason: item.recreatedReason,
            tierId: item.resolved.tierId,
            model: item.expectedModel,
            layout,
            taskFile,
            initialTurn: 0,
            dispatchedAt,
            waitTimeoutDefault: item.roleSpec.waitTimeout ?? config.layout.defaultWaitTimeout,
            nameIgnoredWarning: item.nameIgnoredWarning,
            tierFallbackWarning: item.tierFallbackWarning,
          };
        }

        throw new Error(
          `子终端 "${item.termName}" 启动失败。诊断: ${earlyFinishDiags.join(" | ")}`,
        );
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
          ...(w.title ? { title: w.title } : {}),
          ...(w.recreatedReason ? { recreatedReason: w.recreatedReason } : {}),
          ...(w.nameIgnoredWarning ? { nameIgnoredWarning: w.nameIgnoredWarning } : {}),
          ...(w.tierFallbackWarning ? { tierFallbackWarning: w.tierFallbackWarning } : {}),
        };
        if (status === "dispatched") {
          base.nextStep = `hc wait ${w.termName}`;
          return base;
        }
        if (w.report !== undefined) {
          base.report = w.report;
        }
        if (w.reportStatus !== undefined) {
          base.reportStatus = w.reportStatus;
        }
        if (w.reportDeliveredVia !== undefined) {
          base.reportDeliveredVia = w.reportDeliveredVia;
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

        const emitWaitProgress = () => {
          const doneCount = dispatched.filter((w) => w.status === "completed").length;
          const text =
            dispatched.length === 1
              ? `Waiting for ${dispatched[0].termName} (${dispatched[0].childAddress}) up to ${waitSec}s...`
              : doneCount === 0
                ? `Waiting for ${dispatched.length} workers (${dispatched.map((w) => w.termName).join(", ")}) up to ${waitSec}s...`
                : `Waiting for workers (${doneCount}/${dispatched.length} completed): ${dispatched
                    .map((w) => `${w.status === "completed" ? "✓" : "…"} ${w.termName}`)
                    .join(", ")}`;
          onUpdate?.({
            content: [{ type: "text", text }],
            details: {
              phase: "wait-done",
              completed: doneCount,
              total: dispatched.length,
              terminals: dispatched.map((w) => ({
                role: w.role,
                terminal: w.termName,
                address: w.childAddress,
                status: w.status ?? "working",
                ...(w.title ? { title: w.title } : {}),
              })),
              waitTimeout: waitSec,
            },
          });
        };

        emitWaitProgress();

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
          const reportPayload = readWorkerReport(
            reportsDir,
            worker.childAddress,
            worker.dispatchedAt,
          );
          if (reportPayload) {
            worker.report = reportPayload.summary;
            worker.reportStatus = reportPayload.status;
            worker.reportDeliveredVia = "herdr_report";
            worker.reportDeliveredViaHcSend = false;
            worker.waitResult = {
              ...waitResult,
              message: reportPayload.summary,
              reportStatus: reportPayload.status,
            };
          } else {
            worker.reportDeliveredVia = "tail_output";
            worker.reportDeliveredViaHcSend = false;
            worker.waitResult = waitResult;
            worker.tailOutput = (await readTerminalOutput(pi, worker.childAddress, 120)) ?? undefined;
          }
          pending.delete(worker.childAddress);
        };

        const markTimedOutWorkers = async (baseWaitResult: Record<string, unknown>) => {
          const timedOut = Array.from(pending.values());
          pending.clear();
          await Promise.all(
            timedOut.map(async (w) => {
              w.status = "timeout";
              w.reportDeliveredViaHcSend = false;
              const reportPayload = readWorkerReport(reportsDir, w.childAddress, w.dispatchedAt);
              if (reportPayload) {
                w.report = reportPayload.summary;
                w.reportStatus = reportPayload.status;
                w.reportDeliveredVia = "herdr_report";
              } else {
                w.tailOutput = (await readTerminalOutput(pi, w.childAddress, 120)) ?? undefined;
              }
              w.waitResult = {
                ...baseWaitResult,
                reason: "timeout",
                ...(killOnTimeout ? { killedOnTimeout: true } : {}),
              };
            }),
          );
          if (killOnTimeout && timedOut.length > 0) {
            const tabCtx = await getTabPaneContext(pi, parentAddress);
            for (const w of timedOut) {
              const detail = await getTerminal(pi, w.childAddress, 2000);
              const paneId = tabCtx?.allPaneByTerminal.get(w.childAddress);
              if (detail) {
                await closeWorkerTerminal(pi, detail, paneId);
              } else {
                await pi.exec("hc", ["kill", w.childAddress], { timeout: 2000 });
                await pi.exec("hc", ["rm", w.childAddress], { timeout: 2000 });
              }
              minTurnByAddress.delete(w.childAddress);
              idleSinceByAddress.delete(w.childAddress);
            }
          }
        };

        const checkOtherPendingFinished = async (skipAddr?: string) => {
          const candidates = Array.from(pending.values()).filter((w) => w.childAddress !== skipAddr);
          for (const w of candidates) {
            const reportFast = readWorkerReport(reportsDir, w.childAddress, w.dispatchedAt);
            if (reportFast) {
              await settleWorkerFromStatus(w, {
                reason: "herdr_report_slot",
                observedWhileWaiting: true,
              });
              continue;
            }
            const detail = await getTerminal(pi, w.childAddress, 2000);
            if (isWorkerFinished(detail, w.initialTurn)) {
              await settleWorkerFromStatus(w, {
                reason: detail?.agentStatus ?? "done",
                observedWhileWaiting: true,
              });
            }
          }
        };

        // Out-of-order inline report slot watcher: immediately settles non-head workers
        // as soon as they write their `.json` report file, eliminating head-of-line delay.
        let reportWatcher: fs.FSWatcher | null = null;
        if (pending.size > 1 && fs.existsSync(reportsDir)) {
          try {
            reportWatcher = fs.watch(reportsDir, () => {
              let settledAny = false;
              for (const w of Array.from(pending.values())) {
                const payload = readWorkerReport(reportsDir, w.childAddress, w.dispatchedAt);
                if (payload) {
                  w.status = "completed";
                  w.report = payload.summary;
                  w.reportStatus = payload.status;
                  w.reportDeliveredVia = "herdr_report";
                  w.reportDeliveredViaHcSend = false;
                  w.waitResult = {
                    reason: "herdr_report_slot",
                    message: payload.summary,
                    reportStatus: payload.status,
                  };
                  pending.delete(w.childAddress);
                  settledAny = true;
                }
              }
              if (settledAny && dispatched.length > 1) {
                emitWaitProgress();
              }
            });
            reportWatcher.unref?.();
          } catch {
            reportWatcher = null;
          }
        }

        try {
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
            await markTimedOutWorkers({ reason: "timeout" });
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
            await markTimedOutWorkers(waitResult);
            break;
          }

          if (reason === "message") {
            const from = typeof waitResult.from === "string" ? waitResult.from.trim() : "";
            const matched = from
              ? (pending.get(from) ??
                Array.from(pending.values()).find((w) => w.termName === from))
              : undefined;

            if (matched) {
              matched.status = "completed";
              const reportPayload = readWorkerReport(
                reportsDir,
                matched.childAddress,
                matched.dispatchedAt,
              );
              if (reportPayload) {
                matched.report = reportPayload.summary;
                matched.reportStatus = reportPayload.status;
                matched.reportDeliveredVia = "herdr_report";
                matched.reportDeliveredViaHcSend = true;
                matched.waitResult = {
                  ...waitResult,
                  message: reportPayload.summary,
                  reportStatus: reportPayload.status,
                };
              } else {
                matched.reportDeliveredVia = "hc_send";
                matched.reportDeliveredViaHcSend = true;
                matched.waitResult = waitResult;
              }
              pending.delete(matched.childAddress);
            } else {
              await checkOtherPendingFinished();
            }
          } else {
            await settleWorkerFromStatus(targetWorker, waitResult);
            await checkOtherPendingFinished(targetAddr);
          }

          if (pending.size < pendingBefore && dispatched.length > 1 && pending.size > 0) {
            emitWaitProgress();
          }

            if (pending.size === pendingBefore && Date.now() - iterStart < 50 && pending.size > 0) {
              const detail = await getTerminal(pi, targetAddr, 2000);
              if (isWorkerFinished(detail, targetWorker.initialTurn)) {
                await settleWorkerFromStatus(targetWorker, waitResult);
                if (dispatched.length > 1 && pending.size > 0) {
                  emitWaitProgress();
                }
              } else {
                await sleep(200);
              }
            }
          }
        } finally {
          if (reportWatcher) {
            try {
              reportWatcher.close();
            } catch {
              // ignore
            }
          }
        }

        releaseCallProtected();

        const anyCompleted = dispatched.some((w) => w.status === "completed");
        const anyKilledTimeout = killOnTimeout && dispatched.some((w) => w.status === "timeout");
        let remaining: TerminalDetail[] | null = null;
        if (anyCompleted || anyKilledTimeout) {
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

  // /workers [status | clean [all] | kill <name|all> | bundles | apply [bundleId] [changelist]]
  pi.registerCommand("workers", {
    description:
      "管理子终端与隔离恢复包：/workers [status | clean [all] | kill <name|all> | bundles | apply [bundleId] [cl]]",
    handler: async (rawArgs, ctx) => {
      const parts = (rawArgs ?? "").trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] ?? "status").toLowerCase();
      const targetArg = parts[1];

      if (action === "bundles") {
        const cfg = loadHarnessConfigCached(ctx.cwd);
        const overlaysDir = getOverlaysStorageDir(ctx.cwd, cfg);
        const bundles = listOverlayBundles(overlaysDir, { limit: 15 });
        if (bundles.length === 0) {
          ctx.ui.notify("当前工作区没有保存的 CoW Overlay 恢复包。", "info");
          return;
        }
        const lines = bundles.map((b) => {
          const clPart = b.changelist ? ` CL#${b.changelist}` : "";
          const titlePart = b.title ? ` "${b.title}"` : "";
          const errPart = b.lastError ? ` — ${b.lastError}` : "";
          return `${b.bundleId} [${b.status}${clPart}] files=${b.files.length}${titlePart}${errPart}`;
        });
        ctx.ui.notify(`Overlay 恢复包列表 (${bundles.length}):\n${lines.join("\n")}`, "info");
        return;
      }

      if (action === "apply") {
        const cfg = loadHarnessConfigCached(ctx.cwd);
        const overlaysDir = getOverlaysStorageDir(ctx.cwd, cfg);
        const applyArgs = parts.slice(1);
        const forceApply = applyArgs.some((a) => a === "--force");
        const positionalArgs = applyArgs.filter((a) => a !== "--force");
        let bundleId = positionalArgs[0]?.trim();
        if (!bundleId) {
          const latestPending = listOverlayBundles(overlaysDir, {
            limit: 1,
            status: "pending",
          })[0];
          if (!latestPending) {
            ctx.ui.notify(
              "没有待应用的 pending 恢复包（可通过 /workers bundles 查看并指定 bundleId）。",
              "info",
            );
            return;
          }
          bundleId = latestPending.bundleId;
        }
        const clOverride = positionalArgs[1]?.trim();
        const res = await applySavedOverlayBundle({
          pi,
          cwd: ctx.cwd,
          config: cfg,
          bundleId,
          changelistOverride: clOverride,
          force: forceApply || undefined,
          vcsExec: options?.vcsExec,
        });
        if (!res.ok) {
          ctx.ui.notify(
            `恢复包 ${res.bundleId} 落盘失败：${res.errorMessage ?? "未知错误"}`,
            "error",
          );
          return;
        }
        const clMsg = res.vcsResult?.changelist ? ` (P4 CL #${res.vcsResult.changelist})` : "";
        const modifiedCount = res.vcsResult?.modifiedFiles.length ?? 0;
        const addedCount = res.vcsResult?.addedFiles.length ?? 0;
        const deletedCount = res.vcsResult?.deletedFiles?.length ?? 0;
        const totalChanged = modifiedCount + addedCount + deletedCount;
        const deletedPart = deletedCount > 0 ? `（含删除 ${deletedCount} 个）` : "";
        const warnSuffix =
          res.vcsResult && res.vcsResult.warnings.length > 0
            ? `\n提示: ${res.vcsResult.warnings.join(" | ")}`
            : "";
        ctx.ui.notify(
          `已成功应用恢复包 ${res.bundleId}${clMsg}，共处理 ${totalChanged} 个文件${deletedPart}。${warnSuffix}`,
          "info",
        );
        return;
      }

      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        ctx.ui.notify(
          "/workers: 当前会话不在 herdr-core 终端内（仍可使用 /workers bundles 与 /workers apply）。",
          "warning",
        );
        return;
      }

      const lowerTargetArg = targetArg?.toLowerCase();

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
        const includeWritable = lowerTargetArg === "all";
        const candidates = children.filter((c) => {
          if (c.state !== "live") return true;
          if (c.agentStatus === "working") return false;
          if (!includeWritable && c.labels.writable === "true") return false;
          return true;
        });

        try {
          const cfg = loadHarnessConfigCached(ctx.cwd);
          pruneTaskStorageDir(getTaskStorageDir(ctx.cwd, cfg), cfg.layout.maxTaskFiles ?? 60);
        } catch {
          // Ignore non-fatal storage GC errors
        }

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
          idleSinceByAddress.delete(c.address);
        }
        if (tabCtx && focusStatus?.focusedPane && closedPaneIds.has(focusStatus.focusedPane)) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
            timeout: 2000,
          });
        }
        const remaining = await listChildTerminals(pi, parentAddress, true);
        hasKnownChildren = remaining.length > 0;
        if (!hasKnownChildren) {
          clearDeferredReap();
          clearKeepIdleTimer();
        }
        await refreshFooterStatus(pi, ctx, null, remaining, footerTracker);
        ctx.ui.notify(
          `已清理 ${candidates.length} 个子终端: ${candidates.map((c) => c.name ?? c.address).join(", ")}`,
          "info",
        );
        return;
      }

      if (action === "kill") {
        if (!lowerTargetArg) {
          ctx.ui.notify("用法: /workers kill <name|address|all>", "warning");
          return;
        }
        const targets =
          lowerTargetArg === "all"
            ? children
            : children.filter((c) => c.name === lowerTargetArg || c.address === lowerTargetArg);

        if (targets.length === 0) {
          ctx.ui.notify(`未找到匹配 "${lowerTargetArg}" 的子终端。`, "warning");
          return;
        }

        const focusStatus = await getWindowFocusStatus(pi);
        const closedPaneIds = new Set<string>();
        for (const c of targets) {
          const paneId = tabCtx?.allPaneByTerminal.get(c.address);
          if (paneId) closedPaneIds.add(paneId);
          await closeWorkerTerminal(pi, c, paneId);
          minTurnByAddress.delete(c.address);
          idleSinceByAddress.delete(c.address);
        }
        if (tabCtx && focusStatus?.focusedPane && closedPaneIds.has(focusStatus.focusedPane)) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
            timeout: 2000,
          });
        }
        const remaining = await listChildTerminals(pi, parentAddress, true);
        hasKnownChildren = remaining.length > 0;
        if (!hasKnownChildren) {
          clearDeferredReap();
          clearKeepIdleTimer();
        }
        await refreshFooterStatus(pi, ctx, null, remaining, footerTracker);
        ctx.ui.notify(
          `已终止并移除: ${targets.map((c) => c.name ?? c.address).join(", ")}`,
          "info",
        );
        return;
      }

      ctx.ui.notify(
        "未知子命令。用法: /workers [status | clean [all] | kill <name|all> | bundles | apply [bundleId] [cl]]",
        "warning",
      );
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
