import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getTaskStorageDir, loadHarnessConfig } from "./config.ts";
import { getTerminal, listChildTerminals } from "./herdr-cli.ts";

const GIT_MUTATION_RE = /\bgit\s+(?:commit|push|merge|rebase|reset|cherry-pick|tag)\b/i;
const NESTED_HC_RUN_RE = /\bhc(?:\.exe)?\s+run\b/i;
const NESTED_HERDR_OPEN_RE =
  /\bherdr-app(?:\.exe)?\s+do\s+(?:terminal\.open|pane\.split|tab\.new|space\.new)\b/i;

function isInsideDir(targetAbs: string, dirAbs: string): boolean {
  const rel = path.relative(dirAbs, targetAbs);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function extractShellCommand(event: { toolName: string; input: unknown }): string | null {
  if (event.toolName !== "bash" && event.toolName !== "powershell") return null;
  if (event.input && typeof event.input === "object" && "command" in event.input) {
    const cmd = (event.input as { command?: unknown }).command;
    return typeof cmd === "string" ? cmd : null;
  }
  return null;
}

export function registerOrchestratorGuards(
  pi: ExtensionAPI,
  currentRole: string | null,
): void {
  pi.on("tool_call", async (event, ctx) => {
    let config;
    try {
      config = loadHarnessConfig(ctx.cwd);
    } catch {
      return;
    }

    // 1. Sub-agent role guards
    if (currentRole) {
      const roleSpec = config.roles[currentRole];

      if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
        if (!roleSpec?.writable) {
          return {
            block: true,
            reason: `当前会话角色 "${currentRole}" 为只读权限（writable: false），禁止调用 ${event.toolName} 修改文件。`,
          };
        }
      }

      const cmd = extractShellCommand(event);
      if (cmd) {
        if (!roleSpec?.allowGitCommit && GIT_MUTATION_RE.test(cmd)) {
          return {
            block: true,
            reason: `子角色会话 "${currentRole}" 禁止执行提交或历史变更类 Git 命令；请由主会话审查后提交。`,
          };
        }

        if (
          !roleSpec?.allowNestedDispatch &&
          (NESTED_HC_RUN_RE.test(cmd) || NESTED_HERDR_OPEN_RE.test(cmd))
        ) {
          return {
            block: true,
            reason: `子角色会话 "${currentRole}" 禁止嵌套派生新的子终端；如需额外角色支持请用 hc send 回报父会话。`,
          };
        }
      }
      return;
    }

    // 2. Parent session single-writer collision lock
    const parentAddress = process.env.HC_TERMINAL_ID;
    if (!parentAddress) return;

    if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
      const targetAbs = path.resolve(ctx.cwd, event.input.path.replace(/^@/, ""));
      const globalTasksRoot = path.join(getAgentDir(), "herdr-tasks");
      const customTasksDir = getTaskStorageDir(ctx.cwd, config);

      if (isInsideDir(targetAbs, globalTasksRoot) || isInsideDir(targetAbs, customTasksDir)) {
        return;
      }

      const writableRoles = Object.values(config.roles).filter((r) => r.writable);
      if (writableRoles.length === 0) return;

      const hasNonSingletonWritable = writableRoles.some((r) => !r.singleton);
      if (!hasNonSingletonWritable) {
        const uniqueNames = [...new Set(writableRoles.map((r) => r.terminal))];
        const details = await Promise.all(
          uniqueNames.map((name) => getTerminal(pi, name, 1500)),
        );
        const activeWriter = details.find(
          (d) =>
            d !== null &&
            d.state === "live" &&
            d.agentStatus === "working" &&
            (d.parent === parentAddress || d.labels["orchestrator.parent"] === parentAddress),
        );
        if (activeWriter) {
          const label = activeWriter.name ?? activeWriter.address;
          return {
            block: true,
            reason:
              `单写者防撞锁：可写子终端 "${label}" (${activeWriter.address}) 正在工作中，` +
              `已拦截主会话并发修改文件。请先执行 hc wait ${label} 或 hc interrupt ${label}。`,
          };
        }
      } else {
        const children = await listChildTerminals(pi, parentAddress, false);
        const activeWriter = children.find(
          (d) => d.state === "live" && d.agentStatus === "working" && d.labels.writable === "true",
        );
        if (activeWriter) {
          const label = activeWriter.name ?? activeWriter.address;
          return {
            block: true,
            reason:
              `单写者防撞锁：可写子终端 "${label}" (${activeWriter.address}) 正在工作中，` +
              `已拦截主会话并发修改文件。请先执行 hc wait ${label} 或 hc interrupt ${label}。`,
          };
        }
      }
    }
  });
}
