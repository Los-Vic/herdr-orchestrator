import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type HarnessConfig,
  type ThinkingLevel,
  VALID_THINKING,
  detectCurrentRole,
  getTaskStorageDir,
  loadHarnessConfig,
} from "./config.ts";
import { registerOrchestratorGuards } from "./guards.ts";
import {
  attachSplitLayout,
  closeWorkerTerminal,
  focusTerminalPane,
  getTabPaneContext,
  getTerminal,
  listChildTerminals,
  readTerminalOutput,
  reapFinishedWorkers,
  type TerminalDetail,
} from "./herdr-cli.ts";

const TERMINAL_NAME_RE = /^[a-z0-9_-]{1,32}$/;

async function refreshFooterStatus(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  currentRole: string | null,
  preloadedChildren?: TerminalDetail[],
): Promise<void> {
  if (!ctx.hasUI) return;

  if (currentRole) {
    ctx.ui.setStatus("herdr", `role:${currentRole}`);
    return;
  }

  const parentAddress = process.env.HC_TERMINAL_ID;
  if (!parentAddress) {
    ctx.ui.setStatus("herdr", undefined);
    return;
  }

  const children = preloadedChildren ?? (await listChildTerminals(pi, parentAddress, false));
  const liveChildren = children.filter((c) => c.state === "live");
  if (liveChildren.length === 0) {
    ctx.ui.setStatus("herdr", undefined);
    return;
  }

  const summary = liveChildren
    .map((c) => `${c.name ?? c.address}:${c.agentStatus ?? "idle"}`)
    .join(" ");
  ctx.ui.setStatus("herdr", `hc[${summary}]`);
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
    parts.push(`完成或受阻时请使用 \`hc send ${parentAddress} "<精炼摘要>"\` 向父终端回报。`);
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
    `完成或受阻时必须用 hc send ${parentAddress} "<精炼摘要>" 向父终端回报。`;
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

export default function herdrOrchestrator(pi: ExtensionAPI): void {
  pi.registerFlag("role", {
    description: "Active sub-agent role ID managed by herdr-orchestrator",
    type: "string",
  });

  const currentRole = detectCurrentRole();
  registerOrchestratorGuards(pi, currentRole);

  let hasKnownChildren = false;
  let reapedInCurrentTurn = false;

  pi.on("session_start", async (_event, ctx) => {
    if (currentRole) {
      await refreshFooterStatus(pi, ctx, currentRole);
      return;
    }
    const parentAddress = process.env.HC_TERMINAL_ID;
    if (!parentAddress) {
      hasKnownChildren = false;
      await refreshFooterStatus(pi, ctx, null, []);
      return;
    }
    const children = await listChildTerminals(pi, parentAddress, true);
    hasKnownChildren = children.length > 0;
    await refreshFooterStatus(pi, ctx, null, children);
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
      roles: {},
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

  const autoReapIfNeeded = async (ctx: ExtensionContext): Promise<TerminalDetail[] | null> => {
    const parentAddress = process.env.HC_TERMINAL_ID;
    if (!parentAddress) {
      hasKnownChildren = false;
      return null;
    }
    let autoCloseOnDone = true;
    try {
      autoCloseOnDone = loadHarnessConfig(ctx.cwd).layout.autoCloseOnDone;
    } catch {
      autoCloseOnDone = true;
    }
    await reapFinishedWorkers(pi, parentAddress, autoCloseOnDone);
    const remaining = await listChildTerminals(pi, parentAddress, true);
    hasKnownChildren = remaining.length > 0;
    return remaining;
  };

  pi.on("turn_start", () => {
    reapedInCurrentTurn = false;
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const cmd = typeof event.input?.command === "string" ? event.input.command : "";
    if (!/\bhc\s+wait\b/.test(cmd)) return;
    const remaining = await autoReapIfNeeded(ctx);
    await refreshFooterStatus(pi, ctx, null, remaining ?? undefined);
    reapedInCurrentTurn = true;
  });

  pi.on("turn_end", async (_event, ctx) => {
    if (reapedInCurrentTurn) {
      reapedInCurrentTurn = false;
      return;
    }
    if (!hasKnownChildren) return;
    const remaining = await autoReapIfNeeded(ctx);
    await refreshFooterStatus(pi, ctx, null, remaining ?? undefined);
  });

  pi.registerTool({
    name: "herdr_dispatch",
    label: "Herdr Dispatch",
    description:
      "Launch or reuse a configured sub-agent role (from ~/.pi/agent/harness.json and .pi/harness.json) in a Herdr split pane, handling layout placement and long-task file staging automatically.",
    promptSnippet: "Dispatch or reuse a configured sub-agent role in a Herdr split pane",
    promptGuidelines: [
      "Use herdr_dispatch to delegate tasks to configured sub-agent roles instead of manually constructing hc run or herdr-app split commands.",
      "For single-worker dispatch, prefer wait: true to wait synchronously and eliminate extra parent glue turns.",
      "For parallel multi-worker dispatch, pass wait: false on each call, then wait in a dedicated bash turn with `hc wait --children all --timeout 600` (or `--children any`); never mix `hc wait` with other tool calls in the same batch.",
      "After dispatching, do not duplicate the investigation or review the sub-agent is performing, and do not poll with `hc read` mid-flight.",
    ],
    parameters: Type.Object({
      role: Type.String({
        description: "Role ID configured in harness.json (e.g. implementer, scout, reviewer, or project-defined roles)",
      }),
      task: Type.String({
        description: "Task specification for the sub-agent",
      }),
      name: Type.Optional(
        Type.String({
          description: "Optional custom terminal name (1-32 chars of a-z0-9-_); disallowed when role is singleton",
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
            "Wait synchronously for the sub-agent to report or finish before returning (default: false; use true for single-worker dispatch, false for parallel multi-worker dispatch)",
        }),
      ),
      waitTimeout: Type.Optional(
        Type.Number({
          description:
            "Wait timeout in seconds when wait=true (defaults to role.waitTimeout or layout.defaultWaitTimeout)",
        }),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const parentAddress = process.env.HC_TERMINAL_ID;
      if (!parentAddress) {
        throw new Error(
          "当前会话未运行在 herdr-core (缺少 $HC_TERMINAL_ID)，无法调用 herdr_dispatch。",
        );
      }

      const config = loadHarnessConfig(ctx.cwd);
      const roleSpec = config.roles[params.role];
      if (!roleSpec) {
        const available = Object.keys(config.roles).join(", ") || "(none)";
        throw new Error(
          `未找到角色 "${params.role}"。当前可用角色: ${available}（检查 ~/.pi/agent/harness.json 或 .pi/harness.json）。`,
        );
      }

      const tier = config.tiers[roleSpec.tier];
      if (!tier) {
        throw new Error(
          `角色 "${params.role}" 绑定的档位 "${roleSpec.tier}" 未定义，请检查 ~/.pi/agent/harness.json。`,
        );
      }

      const thinking: ThinkingLevel = roleSpec.thinking ?? tier.thinking;
      const requestedName = params.name?.trim().toLowerCase();
      if (requestedName && requestedName !== roleSpec.terminal && roleSpec.singleton) {
        throw new Error(
          `角色 "${params.role}" 为单例模式（singleton: true），固定终端名为 "${roleSpec.terminal}"，不支持自定义 name "${requestedName}"。`,
        );
      }

      const termName = requestedName || roleSpec.terminal;
      if (!TERMINAL_NAME_RE.test(termName)) {
        throw new Error(
          `非法终端名 "${termName}"：须为 1-32 位小写字母、数字、连字符或下划线。`,
        );
      }

      const reuse = params.reuse ?? true;
      const focusChild = params.focus ?? false;

      onUpdate?.({
        content: [{ type: "text", text: `Preparing ${params.role} (${termName})...` }],
        details: { phase: "prepare", role: params.role, terminal: termName },
      });

      const finalizeDispatch = async (
        childAddress: string,
        reused: boolean,
        layout: string,
        taskFile: string | null,
      ) => {
        hasKnownChildren = true;

        if (params.wait !== true) {
          await refreshFooterStatus(pi, ctx, null);
          const details = {
            status: "dispatched",
            reused,
            role: params.role,
            terminal: termName,
            address: childAddress,
            tier: roleSpec.tier,
            model: `${tier.provider}/${tier.model}:${thinking}`,
            layout,
            taskFile,
            nextStep: `hc wait ${termName}`,
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
            details,
          };
        }

        const rawWaitTimeout =
          typeof params.waitTimeout === "number" && Number.isFinite(params.waitTimeout)
            ? params.waitTimeout
            : (roleSpec.waitTimeout ?? config.layout.defaultWaitTimeout);
        const waitSec = Math.max(10, Math.floor(rawWaitTimeout));
        onUpdate?.({
          content: [{ type: "text", text: `Waiting for ${termName} (${childAddress}) up to ${waitSec}s...` }],
          details: {
            phase: "wait-done",
            role: params.role,
            terminal: termName,
            address: childAddress,
            waitTimeout: waitSec,
          },
        });

        let waitResult: Record<string, unknown>;
        let reason: string;
        if (signal?.aborted) {
          reason = "aborted";
          waitResult = {
            reason: "aborted",
            note: "Wait cancelled by user; sub-agent may still be running. Use `hc wait` or `/workers` to manage it.",
          };
        } else {
          try {
            const waitRes = await pi.exec(
              "hc",
              ["wait", childAddress, "--timeout", String(waitSec), "--json"],
              {
                cwd: ctx.cwd,
                timeout: (waitSec + 15) * 1000,
                signal,
              },
            );
            const rawOut = (waitRes.stdout ?? "").trim();
            if (rawOut) {
              try {
                const parsed = JSON.parse(rawOut);
                if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                  waitResult = parsed as Record<string, unknown>;
                } else {
                  waitResult = { raw: rawOut, code: waitRes.code };
                }
              } catch {
                waitResult = { raw: rawOut, code: waitRes.code };
              }
            } else {
              waitResult = {
                reason: waitRes.code === 0 ? "done" : "error",
                code: waitRes.code,
                stderr: (waitRes.stderr ?? "").trim() || undefined,
              };
            }

            if (typeof waitResult.reason === "string" && waitResult.reason) {
              reason = waitResult.reason;
            } else if (signal?.aborted) {
              reason = "aborted";
              waitResult = {
                ...waitResult,
                reason: "aborted",
                note: "Wait cancelled by user; sub-agent may still be running. Use `hc wait` or `/workers` to manage it.",
              };
            } else if (waitRes.code === 0) {
              reason = "done";
            } else {
              reason = /timeout/i.test(rawOut) ? "timeout" : "error";
            }
          } catch {
            reason = "aborted";
            waitResult = {
              reason: "aborted",
              note: "Wait cancelled by user; sub-agent may still be running. Use `hc wait` or `/workers` to manage it.",
            };
          }
        }

        let tailOutput: string | undefined;
        if (reason !== "message" && reason !== "timeout" && reason !== "aborted") {
          tailOutput = (await readTerminalOutput(pi, childAddress, 120)) ?? undefined;
        }

        let remaining: TerminalDetail[] | null = null;
        if (reason !== "timeout" && reason !== "aborted") {
          remaining = await autoReapIfNeeded(ctx);
          reapedInCurrentTurn = true;
        }

        await refreshFooterStatus(pi, ctx, null, remaining ?? undefined);
        const status: "completed" | "timeout" | "aborted" =
          reason === "timeout" ? "timeout" : reason === "aborted" ? "aborted" : "completed";
        const details: Record<string, unknown> = {
          status,
          reused,
          role: params.role,
          terminal: termName,
          address: childAddress,
          tier: roleSpec.tier,
          model: `${tier.provider}/${tier.model}:${thinking}`,
          layout,
          taskFile,
          waitResult,
          reportDeliveredViaHcSend: reason === "message",
          ...(tailOutput !== undefined ? { tailOutput } : {}),
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(details, null, 2) }],
          details,
        };
      };

      const existing = await getTerminal(pi, termName, 2000);
      if (existing && existing.state === "live") {
        if (existing.agentStatus === "working") {
          throw new Error(
            `终端 "${termName}" (${existing.address}) 正在执行任务（working），已拒绝覆盖发送。请先执行 \`hc wait ${termName}\` 或 \`hc interrupt ${termName}\`。`,
          );
        }

        if (reuse) {
          const layout = await attachSplitLayout(
            pi,
            config,
            parentAddress,
            existing.address,
            roleSpec.placement,
            focusChild,
          );
          const { messageToSend, taskFile } = buildDispatchPayload(
            ctx.cwd,
            config,
            termName,
            params.role,
            parentAddress,
            params.task,
            roleSpec.maxTurnsHint,
          );
          const sendRes = await pi.exec("hc", ["send", existing.address, messageToSend], {
            cwd: ctx.cwd,
            timeout: 15000,
            signal,
          });
          if (sendRes.code !== 0) {
            throw new Error(
              `复用终端 "${termName}" 发送任务失败 (code ${sendRes.code}): ${sendRes.stderr || sendRes.stdout}。请先用 \`hc read ${termName}\` 检查终端画面。`,
            );
          }

          return await finalizeDispatch(existing.address, true, layout, taskFile);
        }

        const tabCtx = await getTabPaneContext(pi, parentAddress);
        const oldPane = tabCtx?.allPaneByTerminal.get(existing.address);
        await closeWorkerTerminal(pi, existing, oldPane);
      } else if (existing) {
        await pi.exec("hc", ["rm", existing.address], { timeout: 2000 });
      }

      const piArgs: string[] = [
        "pi",
        "--provider",
        tier.provider,
        "--model",
        tier.model,
        "--thinking",
        thinking,
        "--role",
        params.role,
      ];

      if (roleSpec.tools && roleSpec.tools.length > 0) {
        piArgs.push("--tools", roleSpec.tools.join(","));
      }

      if (roleSpec.prompt) {
        const promptAbs = path.resolve(ctx.cwd, roleSpec.prompt);
        if (!fs.existsSync(promptAbs)) {
          throw new Error(
            `角色 "${params.role}" 提示词文件不存在: ${promptAbs}`,
          );
        }
        piArgs.push("--append-system-prompt", promptAbs);
      }

      const runArgs: string[] = [
        "run",
        "--bg",
        "--json",
        ...(config.layout.notifyParent ? [] : ["--no-notify"]),
        "--name",
        termName,
        "--label",
        `role=${params.role}`,
        "--label",
        `writable=${roleSpec.writable ? "true" : "false"}`,
        "--label",
        `orchestrator.parent=${parentAddress}`,
        "--cwd",
        ctx.cwd,
        ...piArgs,
      ];

      onUpdate?.({
        content: [{ type: "text", text: `Starting ${termName} (${tier.model}:${thinking})...` }],
        details: { phase: "launch", role: params.role, terminal: termName },
      });

      const runRes = await pi.exec("hc", runArgs, {
        cwd: ctx.cwd,
        timeout: 15000,
        signal,
      });
      if (runRes.code !== 0) {
        throw new Error(
          `启动子终端 "${termName}" 失败 (code ${runRes.code}): ${runRes.stderr || runRes.stdout}`,
        );
      }

      let childAddress = termName;
      try {
        const parsed = JSON.parse(runRes.stdout) as { address?: string; terminal?: string };
        childAddress = parsed.address ?? parsed.terminal ?? termName;
      } catch {
        const created = await getTerminal(pi, termName, 2000);
        if (created) childAddress = created.address;
      }

      const layout = await attachSplitLayout(
        pi,
        config,
        parentAddress,
        childAddress,
        roleSpec.placement,
        focusChild,
      );

      onUpdate?.({
        content: [{ type: "text", text: `Waiting for ${termName} (${childAddress}) readiness...` }],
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
        termName,
        params.role,
        parentAddress,
        params.task,
        roleSpec.maxTurnsHint,
      );

      const sendRes = await pi.exec("hc", ["send", childAddress, messageToSend], {
        cwd: ctx.cwd,
        timeout: 15000,
        signal,
      });
      if (sendRes.code !== 0) {
        throw new Error(
          `子终端 "${termName}" (${childAddress}) 已启动但发送首条任务失败: ${sendRes.stderr || sendRes.stdout}。请先用 \`hc read ${termName}\` 检查是否有信任弹窗或报错。`,
        );
      }

      return await finalizeDispatch(childAddress, false, layout, taskFile);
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
        await refreshFooterStatus(pi, ctx, null);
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

        for (const c of candidates) {
          await closeWorkerTerminal(pi, c, tabCtx?.allPaneByTerminal.get(c.address));
        }
        if (tabCtx) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
            timeout: 2000,
          });
        }
        await refreshFooterStatus(pi, ctx, null);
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

        for (const c of targets) {
          await closeWorkerTerminal(pi, c, tabCtx?.allPaneByTerminal.get(c.address));
        }
        if (tabCtx) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
            timeout: 2000,
          });
        }
        await refreshFooterStatus(pi, ctx, null);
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
