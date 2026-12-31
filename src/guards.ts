import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import {
  type HarnessConfig,
  type OrchestratorPolicy,
  createDefaultOrchestratorConfig,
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
const CMD_START = String.raw`(?:^|&&|\|\||[;&|\n({]|\$\(|\`)[ \t\r]*${ENV_PREFIX}(?:(?:command|exec|env)\s+${ENV_PREFIX})*`;
const GIT_GLOBAL_OPTS = String.raw`(?:-[cC]\s+\S+\s+|--(?:no-pager|git-dir=\S+|work-tree=\S+)\s+)*`;
const P4_GLOBAL_OPTS = String.raw`(?:-(?:[cCdHpPuvx]\s+\S+|G|s|q|z\s*\S+|--field\s+\S+)\s+)*`;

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
  `${CMD_START}(?:rm|del|erase|rmdir|mv|move|cp|copy|touch|truncate|chmod|attrib|tee|Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Copy-Item|Move-Item|Clear-Content|Rename-Item)\\b|${CMD_START}(?:sed|perl)(?:\\.exe)?\\s+(?:[^\\s;&|\\n]+\\s+)*(?:--in-place\\b|-[a-zA-Z]*i)|${CMD_START}find\\b[^;&|\\n]*\\s-delete\\b`,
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

export type OrchestratorDelegationTrigger = "intent" | "tier" | "strict" | null;

export interface OrchestratorDelegationState {
  locked: boolean;
  policy: OrchestratorPolicy;
  trigger: OrchestratorDelegationTrigger;
  activeTierId?: string | null;
  matchedKeyword?: string | null;
  triggers?: Array<"intent" | "tier" | "strict">;
}

export interface OrchestratorGuardOptions {
  hasMaybeActiveChildren?: () => boolean;
  hasActiveInprocWriter?: () => boolean;
  getDelegationState?: () => OrchestratorDelegationState | null;
}

const NESTED_POSIX_SHELL_RE =
  /(?:^|[;&|\n({`]|&&|\|\|)[ \t\r]*(?:env\s+[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sh|bash|zsh|dash|ksh)(?:\.exe)?\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+(['"])([\s\S]*?)\1/gi;
const NESTED_PWSH_SHELL_RE =
  /(?:^|[;&|\n({`]|&&|\|\|)[ \t\r]*(?:pwsh|powershell)(?:\.exe)?\s+(?:-\w+(?:\s+[^\s'";&|\n-][^\s'";&|\n]*)?\s+)*-(?:Command|c)\s+(['"])([\s\S]*?)\1/gi;
const NESTED_CMD_SHELL_RE =
  /(?:^|[;&|\n({`]|&&|\|\|)[ \t\r]*cmd(?:\.exe)?\s+(?:\/[a-zA-Z]\s+)*\/[cCkK]\s+(?:"([^"]*)"|'([^']*)'|([^\r\n;&|]+))/gi;

/**
 * Extract inline scripts passed to nested shells (sh/bash/zsh/dash/ksh -c,
 * pwsh/powershell -Command/-c, cmd /c|/k) before quote stripping, up to 2 levels deep.
 */
export function extractNestedShellPayloads(rawCommand: string, maxDepth = 2): string[] {
  if (!rawCommand || maxDepth <= 0) return [];
  const results: string[] = [];

  const scan = (input: string, depth: number): void => {
    if (depth >= maxDepth || !input) return;
    const found: string[] = [];

    for (const re of [NESTED_POSIX_SHELL_RE, NESTED_PWSH_SHELL_RE, NESTED_CMD_SHELL_RE]) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(input)) !== null) {
        const rawPayload =
          re === NESTED_CMD_SHELL_RE ? (match[1] ?? match[2] ?? match[3] ?? "") : (match[2] ?? "");
        const unescaped = rawPayload.replace(/\\"/g, '"').trim();
        if (unescaped) {
          found.push(unescaped);
          results.push(unescaped);
        }
        if (match[0].length === 0) {
          re.lastIndex++;
        }
      }
    }

    if (depth + 1 < maxDepth) {
      for (const payload of found) {
        scan(payload, depth + 1);
      }
    }
  };

  scan(rawCommand, 0);
  return results;
}

function collectScannedShellCommands(rawCommand: string): string[] {
  const outer = stripShellDataPayloads(rawCommand);
  const nested = extractNestedShellPayloads(rawCommand);
  if (nested.length === 0) return [outer];
  return [outer, ...nested.map((s) => stripShellDataPayloads(s))];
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

function isRelInside(rel: string): boolean {
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../") &&
      !path.isAbsolute(rel))
  );
}

function isInsideDir(targetAbs: string, dirAbs: string): boolean {
  const rel = path.relative(dirAbs, targetAbs);
  return isRelInside(rel);
}

function normalizeMatchPath(rawPath: string): string {
  const posix = rawPath.replace(/\\/g, "/");
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function isInsideDirNormalized(targetAbs: string, dirAbs: string): boolean {
  const rel = path.relative(normalizeMatchPath(dirAbs), normalizeMatchPath(targetAbs));
  return isRelInside(rel);
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeMatchPath(pattern)
    .replace(/^\.\//, "")
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/){2,}/g, "**/");
  let regex = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function isPathAllowedByPatterns(
  targetAbs: string,
  cwd: string,
  patterns: readonly string[],
): boolean {
  if (!patterns.length) return false;
  const resolvedCwd = path.resolve(cwd);
  const relRaw = path.relative(resolvedCwd, targetAbs);
  const isInsideCwd = isRelInside(relRaw);
  const relNorm = isInsideCwd ? normalizeMatchPath(relRaw) : null;
  const absNorm = normalizeMatchPath(targetAbs);

  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.includes("*") || pattern.includes("?")) {
      const re = globToRegExp(pattern);
      const isAbsPattern = path.isAbsolute(pattern) || /^[A-Za-z]:[\\/]/.test(pattern);
      if (isAbsPattern) {
        if (re.test(absNorm)) return true;
      } else if (relNorm !== null && re.test(relNorm)) {
        return true;
      }
      continue;
    }

    const patternAbs = path.resolve(resolvedCwd, pattern);
    if (isInsideDirNormalized(targetAbs, patternAbs)) {
      return true;
    }
  }
  return false;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const FILENAME_TOKEN_RE = /^[\w-]+\.[A-Za-z0-9]{1,8}$/;
const TOKEN_TRIM_PUNCT = new Set(
  "\"'([{<>}])（）【】《》「」『』，。！？；：、,.!?;:",
);

function sanitizePromptForIntent(prompt: string): string {
  const withoutCode = prompt
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ");
  return withoutCode.replace(/\S+/g, (token) => {
    if (token.includes("/") || token.includes("\\")) {
      return " ";
    }
    if (!token.includes(".")) {
      return token;
    }
    let start = 0;
    let end = token.length;
    while (start < end && TOKEN_TRIM_PUNCT.has(token[start]!)) {
      start += 1;
    }
    while (end > start && TOKEN_TRIM_PUNCT.has(token[end - 1]!)) {
      end -= 1;
    }
    if (start >= end) {
      return token;
    }
    const stripped = token.slice(start, end);
    if (FILENAME_TOKEN_RE.test(stripped)) {
      return " ";
    }
    return token;
  });
}

export function matchesOrchestratorIntent(
  prompt: string,
  keywords: readonly string[],
): string | null {
  if (!prompt || !Array.isArray(keywords) || keywords.length === 0) return null;
  const cleaned = sanitizePromptForIntent(prompt);
  if (!cleaned.trim()) return null;

  for (const raw of keywords) {
    const keyword = raw.trim();
    if (!keyword) continue;
    const escaped = escapeRegExp(keyword);

    if (/^[a-z0-9_-]+$/i.test(keyword)) {
      let working = cleaned;
      const enNegRe = new RegExp(
        `(?:\\b(?:don't|do\\s+not|never|no|without|avoid|not)\\s+(?:to\\s+)?)${escaped}\\b`,
        "gi",
      );
      working = working.replace(enNegRe, " ");
      if (keyword.toLowerCase() === "delegate") {
        working = working
          .replace(
            /\b(?:public|private|protected|internal|static|multicast|dynamic|event|void|readonly|override|virtual|async)\s+delegate\b/gi,
            " ",
          )
          .replace(/\bdelegate\s*\(/gi, " ");
      }
      const wordRe = new RegExp(`\\b${escaped}\\b`, "i");
      if (wordRe.test(working)) {
        return keyword;
      }
      continue;
    }

    const zhNegRe = new RegExp(
      `(?:不要|不用|无需|毋须|别|勿|禁止|切勿|不|没必要)(?:再|去|用|走|使用|进行|做|把)?[^，。！？；,\\n]{0,4}?${escaped}`,
      "gi",
    );
    const working = cleaned.replace(zhNegRe, " ");
    const keywordRe = new RegExp(escaped, "i");
    if (keywordRe.test(working)) {
      return keyword;
    }
  }
  return null;
}

export function resolveActiveTierId(
  config: HarnessConfig,
  model?: { provider?: string; id?: string } | null,
  tierOverride?: string | null,
): string | null {
  const overrideId = tierOverride?.trim().toLowerCase() || null;
  const modelProvider = model?.provider?.trim() || "";
  const modelId = model?.id?.trim() || "";
  const hasModel = Boolean(modelProvider && modelId);

  if (overrideId) {
    const overrideSpec = config.tiers[overrideId];
    if (!hasModel) return overrideId;
    if (!overrideSpec) return overrideId;
    if (overrideSpec.provider === modelProvider && overrideSpec.model === modelId) {
      return overrideId;
    }
  }

  if (!hasModel) return null;
  for (const [tierId, spec] of Object.entries(config.tiers)) {
    if (spec.provider === modelProvider && spec.model === modelId) {
      return tierId;
    }
  }
  return null;
}

export function evaluateOrchestratorDelegationState(params: {
  config: HarnessConfig;
  policyOverride?: OrchestratorPolicy | null;
  activeTierId?: string | null;
  prompt?: string | null;
}): OrchestratorDelegationState {
  const orch = params.config.orchestrator ?? createDefaultOrchestratorConfig();
  const policy: OrchestratorPolicy = params.policyOverride ?? orch.policy ?? "tier";
  const activeTierId = params.activeTierId?.trim().toLowerCase() || null;

  if (policy === "off") {
    return {
      locked: false,
      policy: "off",
      trigger: null,
      activeTierId,
      matchedKeyword: null,
    };
  }

  if (policy === "strict") {
    return {
      locked: true,
      policy: "strict",
      trigger: "strict",
      activeTierId,
      matchedKeyword: null,
      triggers: ["strict"],
    };
  }

  const matchedKeyword = params.prompt
    ? matchesOrchestratorIntent(params.prompt, orch.intentKeywords)
    : null;

  if (policy === "intent") {
    if (matchedKeyword) {
      return {
        locked: true,
        policy: "intent",
        trigger: "intent",
        activeTierId,
        matchedKeyword,
        triggers: ["intent"],
      };
    }
    return {
      locked: false,
      policy: "intent",
      trigger: null,
      activeTierId,
      matchedKeyword: null,
    };
  }

  // policy === "tier"
  const tierMatched = Boolean(
    activeTierId && orch.delegateTiers.some((t) => t.trim().toLowerCase() === activeTierId),
  );
  const triggers: Array<"intent" | "tier" | "strict"> = [];
  if (tierMatched) triggers.push("tier");
  if (matchedKeyword) triggers.push("intent");

  if (tierMatched) {
    return {
      locked: true,
      policy: "tier",
      trigger: "tier",
      activeTierId,
      matchedKeyword,
      triggers,
    };
  }
  if (matchedKeyword) {
    return {
      locked: true,
      policy: "tier",
      trigger: "intent",
      activeTierId,
      matchedKeyword,
      triggers,
    };
  }
  return {
    locked: false,
    policy: "tier",
    trigger: null,
    activeTierId,
    matchedKeyword: null,
  };
}

export interface ParentDelegationGuardParams {
  cwd: string;
  config: HarnessConfig;
  delegationState: OrchestratorDelegationState | null | undefined;
  toolName: string;
  input?: unknown;
}

function formatDelegationTriggerDesc(state: OrchestratorDelegationState): string {
  if (state.trigger === "tier" && state.matchedKeyword) {
    return `档位 "${state.activeTierId ?? "tier"}" + 关键词 "${state.matchedKeyword}"`;
  }
  if (state.trigger === "tier") {
    return `档位 "${state.activeTierId ?? "tier"}"`;
  }
  if (state.trigger === "intent") {
    return `关键词 "${state.matchedKeyword ?? "intent"}"`;
  }
  return "policy=strict";
}

export function evaluateParentDelegationGuard(
  params: ParentDelegationGuardParams,
): { block: true; reason: string } | undefined {
  const { cwd, config, delegationState, toolName, input } = params;
  if (!delegationState?.locked) return undefined;

  const orch = config.orchestrator ?? createDefaultOrchestratorConfig();
  const triggerDesc = formatDelegationTriggerDesc(delegationState);

  if (toolName === "write" || toolName === "edit") {
    const rawPath =
      input && typeof input === "object" && "path" in input
        ? (input as { path?: unknown }).path
        : undefined;
    if (typeof rawPath === "string") {
      const targetAbs = path.resolve(cwd, rawPath.replace(/^@/, ""));
      const globalTasksRoot = path.join(getAgentDir(), "herdr-tasks");
      const customTasksDir = getTaskStorageDir(cwd, config);

      if (
        isInsideDir(targetAbs, globalTasksRoot) ||
        isInsideDir(targetAbs, customTasksDir) ||
        isPathAllowedByPatterns(targetAbs, cwd, orch.allowPaths)
      ) {
        return undefined;
      }
    }
    return {
      block: true,
      reason:
        `主会话编排委派锁已激活（policy: ${delegationState.policy}，触发: ${triggerDesc}）：` +
        `禁止主会话直接调用 \`${toolName}\` 修改文件。请改用 \`herdr_dispatch\` 派发 \`implementer\`（或 DAG \`workers\` + \`verify\`）执行修改；` +
        `如需临时解除限制，请执行 \`/delegate off\`。`,
    };
  }

  if (toolName === "bash" || toolName === "powershell") {
    if (!orch.blockShellWrites) return undefined;
    const rawCmd =
      input && typeof input === "object" && "command" in input
        ? (input as { command?: unknown }).command
        : undefined;
    if (typeof rawCmd !== "string" || !rawCmd) return undefined;

    const scannedCommands = collectScannedShellCommands(rawCmd);
    if (
      scannedCommands.some(
        (cmd) =>
          HC_FILE_MUTATION_RE.test(cmd) ||
          COW_SHELL_TOOL_WRITE_RE.test(cmd) ||
          COW_SHELL_REDIRECT_RE.test(cmd),
      )
    ) {
      return {
        block: true,
        reason:
          `主会话编排委派锁已激活（policy: ${delegationState.policy}，触发: ${triggerDesc}）：` +
          `禁止主会话通过 Shell 写入/重定向或文件变更命令直接修改工作区。请改用 \`herdr_dispatch\` 派发 \`implementer\`（或 DAG \`workers\` + \`verify\`）执行修改；` +
          `如需临时解除限制，请执行 \`/delegate off\`。`,
      };
    }
  }

  return undefined;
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
  const scannedCommands = collectScannedShellCommands(rawCommand);

  if (
    !ctx.writable &&
    scannedCommands.some(
      (cmd) =>
        HC_FILE_MUTATION_RE.test(cmd) ||
        COW_SHELL_TOOL_WRITE_RE.test(cmd) ||
        COW_SHELL_REDIRECT_RE.test(cmd),
    )
  ) {
    return {
      block: true,
      reason: `当前会话角色 "${ctx.roleId}" 为只读权限（writable: false），禁止通过 Shell 重定向或文件变更命令修改工作区。`,
    };
  }

  if (ctx.isolation === "overlay") {
    if (
      scannedCommands.some(
        (cmd) =>
          HC_FILE_MUTATION_RE.test(cmd) ||
          COW_SHELL_TOOL_WRITE_RE.test(cmd) ||
          COW_SHELL_REDIRECT_RE.test(cmd),
      )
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
    if (scannedCommands.some((cmd) => GIT_MUTATION_RE.test(cmd))) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止执行提交、工作区回滚或历史变更类 Git 命令；请由主会话审查后执行。`,
      };
    }
    if (scannedCommands.some((cmd) => P4_SUBAGENT_MUTATION_RE.test(cmd))) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止直接执行 Perforce 变更命令（p4 edit/add/revert/submit/sync 等）；所有 P4 检出与变更集管理由主会话合并器统一接管。`,
      };
    }
  }

  if (!ctx.allowNestedDispatch) {
    if (
      scannedCommands.some(
        (cmd) => NESTED_HC_RUN_RE.test(cmd) || NESTED_HERDR_OPEN_RE.test(cmd),
      )
    ) {
      return {
        block: true,
        reason: `子角色会话 "${ctx.roleId}" 禁止嵌套派生或关闭分屏终端；如需额外角色支持请用 herdr_report 回报父会话。`,
      };
    }
    if (scannedCommands.some((cmd) => HC_TERMINAL_CONTROL_RE.test(cmd))) {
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
      config = loadHarnessConfigCached(ctx.cwd, 250);
    } catch (err) {
      if (
        event.toolName === "write" ||
        event.toolName === "edit" ||
        event.toolName === "bash" ||
        event.toolName === "powershell"
      ) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          block: true,
          reason: `harness.json 配置加载失败（${errMsg}）：已按 fail-closed 策略阻断写入与 Shell 工具，请先使用只读工具排查并手动修复配置文件。`,
        };
      }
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

    // 2. Parent session orchestrator delegation lock (applies even with zero active children / no HC_TERMINAL_ID)
    const delegationState = options?.getDelegationState?.() ?? null;
    if (delegationState?.locked) {
      const delegationVerdict = evaluateParentDelegationGuard({
        cwd: ctx.cwd,
        config,
        delegationState,
        toolName: event.toolName,
        input: event.input,
      });
      if (delegationVerdict) return delegationVerdict;
    }

    // 3. Parent session single-writer collision lock
    const hasActiveInprocWriter = Boolean(options?.hasActiveInprocWriter?.());
    const parentAddress = process.env.HC_TERMINAL_ID;
    if (!parentAddress && !hasActiveInprocWriter) return;

    const shouldCheckPtyChildren =
      Boolean(parentAddress) &&
      (!options?.hasMaybeActiveChildren || options.hasMaybeActiveChildren());
    if (!shouldCheckPtyChildren && !hasActiveInprocWriter) {
      return;
    }

    if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
      const targetAbs = path.resolve(ctx.cwd, event.input.path.replace(/^@/, ""));
      const globalTasksRoot = path.join(getAgentDir(), "herdr-tasks");
      const customTasksDir = getTaskStorageDir(ctx.cwd, config);

      if (isInsideDir(targetAbs, globalTasksRoot) || isInsideDir(targetAbs, customTasksDir)) {
        return;
      }

      if (hasActiveInprocWriter) {
        return {
          block: true,
          reason:
            `单写者防撞锁：进程内可写子任务正在运行，` +
            `已拦截主会话并发修改文件。请先等待其完成并合并。`,
        };
      }

      if (shouldCheckPtyChildren && parentAddress) {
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
      }
      return;
    }

    const parentCmd = extractShellCommand(event);
    if (parentCmd) {
      const scannedCommands = collectScannedShellCommands(parentCmd);
      const isMutatingParentShell = scannedCommands.some(
        (cmd) =>
          GIT_MUTATION_RE.test(cmd) ||
          P4_PARENT_COLLISION_RE.test(cmd) ||
          HC_FILE_MUTATION_RE.test(cmd) ||
          COW_SHELL_TOOL_WRITE_RE.test(cmd) ||
          COW_SHELL_REDIRECT_RE.test(cmd),
      );
      if (isMutatingParentShell) {
        if (hasActiveInprocWriter) {
          return {
            block: true,
            reason:
              `单写者防撞锁：进程内可写子任务正在修改工作区，` +
              `已拦截主会话并发执行变更类 Shell/Git/P4 命令。请先等待其完成并合并。`,
          };
        }
        if (shouldCheckPtyChildren && parentAddress) {
          const activeWriter = await findActiveWritableChild(pi, config, parentAddress);
          if (activeWriter) {
            const label = activeWriter.name ?? activeWriter.address;
            return {
              block: true,
              reason:
                `单写者防撞锁：可写子终端 "${label}" (${activeWriter.address}) 正在修改工作区，` +
                `已拦截主会话并发执行变更类 Shell/Git/P4 命令。请先等待其完成或执行 hc interrupt ${label}。`,
            };
          }
        }
      }
    }
  });
}
