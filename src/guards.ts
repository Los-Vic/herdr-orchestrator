import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import {
  type HarnessConfig,
  getAgentDir,
  getTaskStorageDir,
  loadHarnessConfigCached,
} from "./config.ts";
import {
  type TerminalDetail,
  buildParentScopedTerminalName,
  getTerminal,
  listChildTerminals,
  stripMachinePrefix,
} from "./herdr-cli.ts";

const ENV_PREFIX = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*`;
const CMD_START = String.raw`(?:^|&&|\|\||[;&|\n]|\$\(|\`)\s*${ENV_PREFIX}(?:(?:command|exec|env)\s+${ENV_PREFIX})*`;
const GIT_GLOBAL_OPTS = String.raw`(?:-C\s+\S+\s+|-c\s+\S+\s+|--(?:no-pager|git-dir=\S+|work-tree=\S+)\s+)*`;
const P4_GLOBAL_OPTS = String.raw`(?:-(?:[cCdHpPsuvx]\s+\S+|G|s|q|z\s*\S+|--field\s+\S+)\s+)*`;

const GIT_MUTATION_RE = new RegExp(
  `${CMD_START}git(?:\\.exe)?\\s+${GIT_GLOBAL_OPTS}(?:commit|push|merge|rebase|reset|cherry-pick|revert|tag|checkout|restore|clean|stash|apply|am)\\b`,
  "i",
);
const P4_SUBAGENT_MUTATION_RE = new RegExp(
  `${CMD_START}p4(?:\\.exe)?\\s+${P4_GLOBAL_OPTS}(?:submit|push|revert|sync|update|shelve|unshelve|resolve|integrate|merge|delete|move|rename|clean|reconcile|edit|add|reopen|lock|unlock)\\b`,
  "i",
);
const P4_PARENT_COLLISION_RE = new RegExp(
  `${CMD_START}p4(?:\\.exe)?\\s+${P4_GLOBAL_OPTS}(?:submit|push|revert|sync|update|unshelve|resolve|integrate|merge|delete|move|rename|clean|reconcile)\\b`,
  "i",
);
const COW_SHELL_TOOL_WRITE_RE = new RegExp(
  `${CMD_START}(?:rm|del|erase|rmdir|mv|move|cp|copy|touch|truncate|chmod|attrib|tee)\\b|${CMD_START}(?:sed|perl)(?:\\.exe)?\\s+(?:[^;&|\\n]*\\s)?(?:--in-place\\b|-[a-zA-Z]*i)`,
  "i",
);
// Match `>` or `>>` file redirections while ignoring `2>&1`, `>&2`, `<<`, `<<<`, arithmetic, and `/dev/null` or `NUL`
const COW_SHELL_REDIRECT_RE =
  /(?:^|[^<>0-9&])(?:\d+)?>>?(?!&|<|>)\s*(?!\/dev\/null\b|nul\b|"\/dev\/null"|'\/dev\/null')\S+/i;
const NESTED_HC_RUN_RE = new RegExp(`${CMD_START}hc(?:\\.exe)?\\s+run\\b`, "i");
const HC_FILE_MUTATION_RE = new RegExp(
  `${CMD_START}hc(?:\\.exe)?\\s+file\\s+(?:write|edit)\\b`,
  "i",
);
const HC_TERMINAL_CONTROL_RE = new RegExp(
  `${CMD_START}hc(?:\\.exe)?\\s+(?:kill|rm|interrupt)\\b`,
  "i",
);
const NESTED_HERDR_OPEN_RE = new RegExp(
  `${CMD_START}herdr-app(?:\\.exe)?\\s+do\\s+(?:terminal\\.open|pane\\.split|pane\\.close|tab\\.new|tab\\.close|space\\.new)\\b`,
  "i",
);

export interface OrchestratorGuardOptions {
  hasMaybeActiveChildren?: () => boolean;
}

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

async function findActiveWritableChild(
  pi: ExtensionAPI,
  config: HarnessConfig,
  parentAddress: string,
): Promise<TerminalDetail | undefined> {
  const writableRoles = Object.values(config.roles).filter((r) => r.writable);
  if (writableRoles.length === 0) return undefined;

  const hasNonSingletonWritable = writableRoles.some((r) => !r.singleton);
  if (!hasNonSingletonWritable) {
    const selfParent = stripMachinePrefix(parentAddress.trim());
    const isOwnWorking = (d: TerminalDetail | null): d is TerminalDetail => {
      if (!d || d.state !== "live" || d.agentStatus !== "working") return false;
      const owner = d.labels["orchestrator.parent"]?.trim() || d.parent?.trim() || "";
      return Boolean(owner && stripMachinePrefix(owner) === selfParent);
    };

    const baseNames = [...new Set(writableRoles.map((r) => r.terminal))];
    const baseDetails = await Promise.all(baseNames.map((name) => getTerminal(pi, name, 1500)));
    const ownedBase = baseDetails.find(isOwnWorking);
    if (ownedBase) return ownedBase;

    const baseSet = new Set(baseNames);
    const scopedNames = [
      ...new Set(
        writableRoles
          .map((r) => buildParentScopedTerminalName(r.terminal, parentAddress))
          .filter((name) => !baseSet.has(name)),
      ),
    ];
    if (scopedNames.length > 0) {
      const scopedDetails = await Promise.all(scopedNames.map((name) => getTerminal(pi, name, 1500)));
      const ownedScoped = scopedDetails.find(isOwnWorking);
      if (ownedScoped) return ownedScoped;
    }
    return undefined;
  }

  const children = await listChildTerminals(pi, parentAddress, false);
  return children.find(
    (d) => d.state === "live" && d.agentStatus === "working" && d.labels.writable === "true",
  );
}

export interface WorkerShellGuardContext {
  roleId: string;
  writable: boolean;
  isolation?: "none" | "overlay";
  allowGitCommit?: boolean;
  allowNestedDispatch?: boolean;
}

export function evaluateWorkerShellCommand(
  rawCommand: string,
  ctx: WorkerShellGuardContext,
): { block: true; reason: string } | undefined {
  const scannedCmd = stripShellDataPayloads(rawCommand);

  if (!ctx.writable && HC_FILE_MUTATION_RE.test(scannedCmd)) {
    return {
      block: true,
      reason: `当前会话角色 "${ctx.roleId}" 为只读权限（writable: false），禁止通过 \`hc file write/edit\` 修改文件。`,
    };
  }

  if (ctx.isolation === "overlay") {
    if (
      HC_FILE_MUTATION_RE.test(scannedCmd) ||
      COW_SHELL_TOOL_WRITE_RE.test(scannedCmd) ||
      COW_SHELL_REDIRECT_RE.test(scannedCmd)
    ) {
      return {
        block: true,
        reason:
          `当前会话角色 "${ctx.roleId}" 运行在写时复制隔离层（isolation: "overlay"），` +
          `禁止通过 Shell 重定向或文件变更命令直接修改真实磁盘；请改用内置 \`edit\` 或 \`write\` 工具。`,
      };
    }
  }

  if (!ctx.allowGitCommit) {
    if (GIT_MUTATION_RE.test(scannedCmd)) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止执行提交、工作区回滚或历史变更类 Git 命令；请由主会话审查后执行。`,
      };
    }
    if (P4_SUBAGENT_MUTATION_RE.test(scannedCmd)) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止直接执行 Perforce 变更命令（p4 edit/add/revert/submit/sync 等）；所有 P4 检出与变更集管理由主会话合并器统一接管。`,
      };
    }
  }

  if (!ctx.allowNestedDispatch) {
    if (NESTED_HC_RUN_RE.test(scannedCmd) || NESTED_HERDR_OPEN_RE.test(scannedCmd)) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止嵌套派生或关闭分屏终端；如需额外角色支持请用 herdr_report 回报父会话。`,
      };
    }
    if (HC_TERMINAL_CONTROL_RE.test(scannedCmd)) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止执行 hc kill/rm/interrupt 控制其它终端。`,
      };
    }
  }

  return undefined;
}

export function registerOrchestratorGuards(
  pi: ExtensionAPI,
  currentRole: string | null,
  options?: OrchestratorGuardOptions,
): void {
  pi.on("tool_call", async (event, ctx) => {
    let config: HarnessConfig;
    try {
      config = loadHarnessConfigCached(ctx.cwd);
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
        const verdict = evaluateWorkerShellCommand(cmd, {
          roleId: currentRole,
          writable: Boolean(roleSpec?.writable),
          allowGitCommit: roleSpec?.allowGitCommit,
          allowNestedDispatch: roleSpec?.allowNestedDispatch,
        });
        if (verdict) return verdict;
      }
      return;
    }

    // 2. Parent session single-writer collision lock
    const parentAddress = process.env.HC_TERMINAL_ID;
    if (!parentAddress) return;

    if (options?.hasMaybeActiveChildren && !options.hasMaybeActiveChildren()) {
      return;
    }

    if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
      const targetAbs = path.resolve(ctx.cwd, event.input.path.replace(/^@/, ""));
      const globalTasksRoot = path.join(getAgentDir(), "herdr-tasks");
      const customTasksDir = getTaskStorageDir(ctx.cwd, config);

      if (isInsideDir(targetAbs, globalTasksRoot) || isInsideDir(targetAbs, customTasksDir)) {
        return;
      }

      const activeWriter = await findActiveWritableChild(pi, config, parentAddress);
      if (activeWriter) {
        const label = activeWriter.name ?? activeWriter.address;
        return {
          block: true,
          reason:
            `单写者防撞锁：可写子终端 "${label}" (${activeWriter.address}) 正在工作中，` +
            `已拦截主会话并发修改文件。请先执行 hc wait ${label} 或 hc interrupt ${label}。`,
        };
      }
      return;
    }

    const parentCmd = extractShellCommand(event);
    if (parentCmd) {
      const scannedCmd = stripShellDataPayloads(parentCmd);
      if (GIT_MUTATION_RE.test(scannedCmd) || P4_PARENT_COLLISION_RE.test(scannedCmd)) {
        const activeWriter = await findActiveWritableChild(pi, config, parentAddress);
        if (activeWriter) {
          const label = activeWriter.name ?? activeWriter.address;
          return {
            block: true,
            reason:
              `单写者防撞锁：可写子终端 "${label}" (${activeWriter.address}) 正在修改工作区，` +
              `已拦截主会话并发执行变更类 Git/P4 命令。请先等待其完成或执行 hc interrupt ${label}。`,
          };
        }
      }
    }
  });
}
