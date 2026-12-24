import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getTaskStorageDir, loadHarnessConfig } from "./config.ts";
import { getTerminal, listChildTerminals } from "./herdr-cli.ts";

const ENV_PREFIX = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const CMD_START = String.raw`(?:^|&&|\|\||[;&|\n]|\$\(|\`)\s*${ENV_PREFIX}(?:(?:command|exec|env)\s+${ENV_PREFIX})*`;

const GIT_MUTATION_RE = new RegExp(
  `${CMD_START}git(?:\\.exe)?\\s+(?:-C\\s+\\S+\\s+)*(?:commit|push|merge|rebase|reset|cherry-pick|tag)\\b`,
  "i",
);
const NESTED_HC_RUN_RE = new RegExp(`${CMD_START}hc(?:\\.exe)?\\s+run\\b`, "i");
const NESTED_HERDR_OPEN_RE = new RegExp(
  `${CMD_START}herdr-app(?:\\.exe)?\\s+do\\s+(?:terminal\\.open|pane\\.split|tab\\.new|space\\.new)\\b`,
  "i",
);

const HEREDOC_OP_RE = /^<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\([^\s;&|<>()'"]+)|([^\s;&|<>()'"]+))/;

type ScanFrame =
  | { kind: "single" }
  | { kind: "double" }
  | { kind: "subst"; parenDepth: number }
  | { kind: "backtick" };

/**
 * Strip shell data payloads (heredoc bodies, single-quoted strings, literal
 * segments inside double-quoted strings, and line comments) while preserving
 * executable code regions such as `$(...)` and backtick command substitutions.
 */
export function stripShellDataPayloads(command: string): string {
  const out: string[] = [];
  const stack: ScanFrame[] = [];
  const pendingHeredocs: Array<{ delim: string; stripTabs: boolean }> = [];
  let inHeredocBody = false;
  let heredocBodyStart = -1;

  const topFrame = (): ScanFrame | undefined => stack[stack.length - 1];
  const isCodeMode = (): boolean => {
    const f = topFrame();
    return f === undefined || f.kind === "subst" || f.kind === "backtick";
  };

  let i = 0;
  const len = command.length;

  while (i < len) {
    if (inHeredocBody) {
      const nlIdx = command.indexOf("\n", i);
      const rawLine = nlIdx === -1 ? command.slice(i) : command.slice(i, nlIdx);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const current = pendingHeredocs[0];
      const checkLine = current.stripTabs ? line.replace(/^\t+/, "") : line;
      if (checkLine === current.delim) {
        pendingHeredocs.shift();
        if (pendingHeredocs.length === 0) {
          inHeredocBody = false;
          heredocBodyStart = -1;
        } else {
          heredocBodyStart = nlIdx === -1 ? len : nlIdx + 1;
        }
        out.push("\n");
        i = nlIdx === -1 ? len : nlIdx + 1;
        continue;
      }
      if (nlIdx === -1) {
        // Unclosed heredoc (e.g. arithmetic `<<` bit-shift) — restore text so commands aren't swallowed.
        out.push(command.slice(heredocBodyStart));
        inHeredocBody = false;
        heredocBodyStart = -1;
        pendingHeredocs.length = 0;
        i = len;
        continue;
      }
      i = nlIdx + 1;
      continue;
    }

    const ch = command[i];
    const frame = topFrame();

    if (frame?.kind === "single") {
      if (ch === "'") {
        stack.pop();
        out.push("'");
      }
      i++;
      continue;
    }

    if (frame?.kind === "double") {
      if (ch === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '"') {
        stack.pop();
        out.push('"');
        i++;
        continue;
      }
      if (ch === "$" && command[i + 1] === "(") {
        stack.push({ kind: "subst", parenDepth: 1 });
        out.push("$(");
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.push({ kind: "backtick" });
        out.push("`");
        i++;
        continue;
      }
      i++;
      continue;
    }

    // Code mode: top-level, $(...), or `...`
    if (ch === "\\" && i + 1 < len) {
      out.push(ch, command[i + 1]);
      i += 2;
      continue;
    }

    if (ch === "\n") {
      out.push("\n");
      if (pendingHeredocs.length > 0) {
        inHeredocBody = true;
        heredocBodyStart = i + 1;
      }
      i++;
      continue;
    }

    if (ch === "#" && (i === 0 || /[\s;&|(`\n]/.test(command[i - 1]))) {
      const nlIdx = command.indexOf("\n", i);
      i = nlIdx === -1 ? len : nlIdx;
      continue;
    }

    if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      const match = HEREDOC_OP_RE.exec(command.slice(i));
      if (match) {
        const stripTabs = match[1] === "-";
        const delim = match[2] ?? match[3] ?? match[4] ?? match[5];
        if (delim) {
          pendingHeredocs.push({ delim, stripTabs });
          out.push(match[0]);
          i += match[0].length;
          continue;
        }
      }
    }

    if (ch === "'") {
      stack.push({ kind: "single" });
      out.push("'");
      i++;
      continue;
    }

    if (ch === '"') {
      stack.push({ kind: "double" });
      out.push('"');
      i++;
      continue;
    }

    if (ch === "$" && command[i + 1] === "(") {
      stack.push({ kind: "subst", parenDepth: 1 });
      out.push("$(");
      i += 2;
      continue;
    }

    if (ch === "`") {
      if (frame?.kind === "backtick") {
        stack.pop();
      } else {
        stack.push({ kind: "backtick" });
      }
      out.push("`");
      i++;
      continue;
    }

    if (frame?.kind === "subst") {
      if (ch === "(") {
        frame.parenDepth++;
      } else if (ch === ")") {
        frame.parenDepth--;
        if (frame.parenDepth === 0) {
          stack.pop();
        }
      }
    }

    if (isCodeMode()) {
      out.push(ch);
    }
    i++;
  }

  return out.join("");
}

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
        const scannedCmd = stripShellDataPayloads(cmd);
        if (!roleSpec?.allowGitCommit && GIT_MUTATION_RE.test(scannedCmd)) {
          return {
            block: true,
            reason: `子角色会话 "${currentRole}" 禁止执行提交或历史变更类 Git 命令；请由主会话审查后提交。`,
          };
        }

        if (
          !roleSpec?.allowNestedDispatch &&
          (NESTED_HC_RUN_RE.test(scannedCmd) || NESTED_HERDR_OPEN_RE.test(scannedCmd))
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
