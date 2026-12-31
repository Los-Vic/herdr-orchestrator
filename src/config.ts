import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pruneOverlayBundles } from "./isolation/bundle-store.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type PlacementMode = "split" | "tab" | "bg";
export type WorkerRuntimeMode = "auto" | "inproc" | "pty";
export type IsolationMode = "none" | "overlay";
export type VcsMode = "auto" | "perforce" | "git" | "none";
export type PerforceChangelistPolicy = "isolated" | "default" | "offline";
export type OrchestratorPolicy = "off" | "intent" | "tier" | "strict";

export const VALID_THINKING: ReadonlySet<string> = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const VALID_RUNTIME: ReadonlySet<string> = new Set<WorkerRuntimeMode>([
  "auto",
  "inproc",
  "pty",
]);
export const VALID_ISOLATION: ReadonlySet<string> = new Set<IsolationMode>(["none", "overlay"]);
export const VALID_VCS_MODE: ReadonlySet<string> = new Set<VcsMode>([
  "auto",
  "perforce",
  "git",
  "none",
]);
export const VALID_P4_CL_POLICY: ReadonlySet<string> = new Set<PerforceChangelistPolicy>([
  "isolated",
  "default",
  "offline",
]);
export const VALID_ORCHESTRATOR_POLICY: ReadonlySet<string> = new Set<OrchestratorPolicy>([
  "off",
  "intent",
  "tier",
  "strict",
]);

export const DEFAULT_ORCHESTRATOR_DELEGATE_TIERS: readonly string[] = Object.freeze([
  "plan",
  "deep",
]);
export const DEFAULT_ORCHESTRATOR_INTENT_KEYWORDS: readonly string[] = Object.freeze([
  "编排",
  "派发",
  "分发",
  "并行实现",
  "orchestrate",
  "delegate",
  "dispatch",
]);

export interface OrchestratorConfig {
  policy: OrchestratorPolicy;
  delegateTiers: string[];
  intentKeywords: string[];
  allowPaths: string[];
  blockShellWrites: boolean;
}

export function createDefaultOrchestratorConfig(): OrchestratorConfig {
  return {
    policy: "tier",
    delegateTiers: [...DEFAULT_ORCHESTRATOR_DELEGATE_TIERS],
    intentKeywords: [...DEFAULT_ORCHESTRATOR_INTENT_KEYWORDS],
    allowPaths: [],
    blockShellWrites: true,
  };
}

export interface PerforceVcsConfig {
  changelistPolicy: PerforceChangelistPolicy;
  warnMissingUnityMeta: boolean;
  timeoutMs: number;
}

export interface VcsConfig {
  mode: VcsMode;
  perforce: PerforceVcsConfig;
}

export interface TierSpec {
  provider: string;
  model: string;
  thinking: ThinkingLevel;
}

export interface CommandModeSpec {
  tier: string;
  description?: string;
}

export interface RoleSpec {
  description?: string;
  tier?: string;
  thinking?: ThinkingLevel;
  terminal: string;
  placement: PlacementMode;
  writable: boolean;
  singleton: boolean;
  tools?: string[];
  prompt?: string;
  maxTurnsHint?: number;
  waitTimeout?: number;
  autoCloseOnDone?: boolean;
  keepIdleSeconds?: number;
  allowGitCommit?: boolean;
  allowNestedDispatch?: boolean;
  runtime?: WorkerRuntimeMode;
  isolation?: IsolationMode;
  verify?: string[];
  maxRepairTurns?: number;
  inprocExtensions?: string[];
}

export const BUILTIN_ROLES: Readonly<Record<string, RoleSpec>> = Object.freeze({
  implementer: {
    description: "可写实现角色（inproc 模式下支持 CoW Overlay 多实例并发，PTY 模式下保持单写者安全）",
    tier: "fast",
    terminal: "impl",
    placement: "split",
    writable: true,
    singleton: true,
    runtime: "auto",
    isolation: "overlay",
  },
  scout: {
    description: "只读侦察角色（检索文档、代码与调用链）",
    tier: "lite",
    terminal: "scout",
    placement: "split",
    writable: false,
    singleton: false,
    runtime: "auto",
    maxTurnsHint: 12,
    tools: ["read", "grep", "find", "ls", "bash"],
  },
  reviewer: {
    description: "独立只读审查角色（基于 diff 与契约进行代码审查）",
    tier: "plan",
    thinking: "medium",
    terminal: "review",
    placement: "split",
    writable: false,
    singleton: false,
    runtime: "auto",
    maxTurnsHint: 12,
    tools: ["read", "grep", "find", "ls", "bash"],
  },
});

export type ConfigScope = "global" | "project";
export type RoleSource = "builtin" | "global" | "project";
export type TierSource = "global" | "project" | "env";

export interface HarnessConfigWithSources {
  config: HarnessConfig;
  roleSources: Record<string, RoleSource>;
  disabledBuiltinRoles: string[];
  tierSources: Record<string, TierSource>;
  globalFile: string;
  projectFile: string;
  hasGlobalFile: boolean;
  hasProjectFile: boolean;
}

export interface ParentModelRef {
  provider: string;
  id: string;
}

export interface ResolvedRoleModel {
  provider: string;
  model: string;
  thinking: ThinkingLevel;
  tierId: string;
  inherited: boolean;
  fallbackFromTier?: string;
}

export const ROLE_ID_RE = /^[a-z0-9_-]{1,32}$/;

export function isValidRoleId(raw: string): boolean {
  return ROLE_ID_RE.test(raw.trim().toLowerCase());
}

export function sanitizeRoleId(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  if (!ROLE_ID_RE.test(cleaned)) {
    throw new Error(`非法角色 ID "${raw}"：须为 1-32 位小写字母、数字、连字符或下划线。`);
  }
  return cleaned;
}

export function cloneRoleSpec(spec: RoleSpec): RoleSpec {
  return {
    ...spec,
    tools: spec.tools ? [...spec.tools] : undefined,
    verify: spec.verify ? [...spec.verify] : undefined,
    inprocExtensions: spec.inprocExtensions ? [...spec.inprocExtensions] : undefined,
  };
}

export function cloneBuiltinRoles(): Record<string, RoleSpec> {
  const out: Record<string, RoleSpec> = {};
  for (const [id, spec] of Object.entries(BUILTIN_ROLES)) {
    out[id] = cloneRoleSpec(spec);
  }
  return out;
}

export interface LayoutConfig {
  maxStackPanes: number;
  taskFileThreshold: number;
  taskFileLineThreshold: number;
  defaultWaitTimeout: number;
  autoCloseOnDone: boolean;
  defaultRuntime?: WorkerRuntimeMode;
  maxTaskFiles?: number;
  notifyParent?: boolean;
  taskDir?: string;
}

export interface HarnessConfig {
  commands: Record<string, CommandModeSpec>;
  layout: LayoutConfig;
  tiers: Record<string, TierSpec>;
  roles: Record<string, RoleSpec>;
  vcs?: VcsConfig;
  orchestrator?: OrchestratorConfig;
  inprocExtensions?: string[];
}

export interface PartialRoleSpec {
  description?: string | null;
  tier?: string | null;
  thinking?: ThinkingLevel | "inherit" | null;
  terminal?: string;
  placement?: PlacementMode;
  writable?: boolean;
  singleton?: boolean;
  tools?: string[] | null;
  prompt?: string | null;
  maxTurnsHint?: number | null;
  waitTimeout?: number | null;
  autoCloseOnDone?: boolean | null;
  keepIdleSeconds?: number | null;
  allowGitCommit?: boolean;
  allowNestedDispatch?: boolean;
  runtime?: WorkerRuntimeMode | null;
  isolation?: IsolationMode | null;
  verify?: string[] | null;
  maxRepairTurns?: number | null;
  inprocExtensions?: string[] | null;
}

export interface RawHarnessFile {
  commands?: Record<string, string | CommandModeSpec | null>;
  layout?: Partial<LayoutConfig>;
  tiers?: Record<string, Partial<TierSpec> | null>;
  roles?: Record<string, PartialRoleSpec | null>;
  vcs?: {
    mode?: VcsMode;
    perforce?: Partial<PerforceVcsConfig>;
  };
  orchestrator?: {
    policy?: OrchestratorPolicy | null;
    delegateTiers?: string[] | null;
    intentKeywords?: string[] | null;
    allowPaths?: string[] | null;
    blockShellWrites?: boolean | null;
  } | null;
  inprocExtensions?: string[] | null;
}

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function getConfigFilePath(cwd: string, scope: ConfigScope): string {
  return scope === "global"
    ? path.join(getAgentDir(), "harness.json")
    : path.join(cwd, ".pi", "harness.json");
}

export function readRawHarnessFile(filePath: string): RawHarnessFile {
  const parsed = readJsonIfExists(filePath);
  return parsed ?? {};
}

interface ConfigCacheEntry {
  cwd: string;
  agentDir: string;
  globalSig: string;
  projectSig: string;
  envSig: string;
  checkedAt: number;
  config: HarnessConfig;
}

let cachedHarnessEntry: ConfigCacheEntry | null = null;

export function invalidateHarnessConfigCache(): void {
  cachedHarnessEntry = null;
}

function getFileStatSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function getEnvTierSig(): string {
  const prefix = "PI_HARNESS_TIER_";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith(prefix) && v?.trim()) {
      parts.push(`${k}=${v.trim()}`);
    }
  }
  parts.sort();
  return parts.join("|");
}

export function writeRawHarnessFile(filePath: string, data: RawHarnessFile): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      fs.writeFileSync(filePath, payload, "utf8");
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  invalidateHarnessConfigCache();
}

export function getTaskStorageDir(cwd: string, config: HarnessConfig): string {
  if (config.layout.taskDir) {
    return path.resolve(cwd, config.layout.taskDir);
  }
  const baseName = path.basename(cwd).replace(/[^a-zA-Z0-9_-]/g, "_") || "workspace";
  const shortHash = crypto.createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 8);
  return path.join(getAgentDir(), "herdr-tasks", `${baseName}-${shortHash}`);
}

export function getReportsStorageDir(cwd: string, config: HarnessConfig): string {
  return path.join(getTaskStorageDir(cwd, config), "reports");
}

export function getOverlaysStorageDir(cwd: string, config: HarnessConfig): string {
  return path.join(getTaskStorageDir(cwd, config), "overlays");
}

export function shouldAutoCloseRole(
  roleSpec: RoleSpec | undefined,
  config: HarnessConfig,
): boolean {
  return roleSpec?.autoCloseOnDone ?? config.layout.autoCloseOnDone;
}

function pruneDirectoryFiles(
  dirPath: string,
  extFilter: (name: string) => boolean,
  maxKeep: number,
  minAgeMs: number,
): number {
  if (!fs.existsSync(dirPath)) return 0;
  const now = Date.now();
  let entries: Array<{ fullPath: string; mtimeMs: number }> = [];
  try {
    for (const dirent of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!dirent.isFile() || !extFilter(dirent.name)) continue;
      const fullPath = path.join(dirPath, dirent.name);
      try {
        const st = fs.statSync(fullPath);
        entries.push({ fullPath, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore transient concurrent removals
      }
    }
  } catch {
    return 0;
  }

  if (entries.length <= maxKeep) return 0;
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  for (let i = maxKeep; i < entries.length; i++) {
    const item = entries[i];
    if (now - item.mtimeMs < minAgeMs) continue;
    try {
      fs.unlinkSync(item.fullPath);
      removed += 1;
    } catch {
      // Ignore concurrent cleanup errors
    }
  }
  return removed;
}

export function pruneTaskStorageDir(
  taskDir: string,
  maxTaskFiles = 60,
  minAgeMs = 10 * 60 * 1000,
): number {
  const cap = Math.max(5, Math.floor(maxTaskFiles));
  let removed = 0;
  removed += pruneDirectoryFiles(taskDir, (name) => name.endsWith(".md"), cap, minAgeMs);
  removed += pruneDirectoryFiles(
    path.join(taskDir, "reports"),
    (name) => name.endsWith(".json"),
    cap * 2,
    minAgeMs,
  );
  removed += pruneOverlayBundles(path.join(taskDir, "overlays"), cap, minAgeMs);
  return removed;
}

export function detectCurrentRole(argv: readonly string[] = process.argv): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--role" && i + 1 < argv.length) {
      const val = argv[i + 1]?.trim();
      if (val && !val.startsWith("-")) return val;
    }
    if (arg.startsWith("--role=")) {
      const val = arg.slice("--role=".length).trim();
      if (val) return val;
    }
  }
  return null;
}

function readJsonIfExists(filePath: string): RawHarnessFile | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8");
  try {
    return JSON.parse(raw) as RawHarnessFile;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${filePath}: ${msg}`);
  }
}

function sanitizeTerminalName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return cleaned || "worker";
}

function applyRawLayer(target: HarnessConfig, layer: RawHarnessFile): void {
  if (layer.layout) {
    if (typeof layer.layout.maxStackPanes === "number" && layer.layout.maxStackPanes >= 1) {
      target.layout.maxStackPanes = Math.floor(layer.layout.maxStackPanes);
    }
    if (typeof layer.layout.taskFileThreshold === "number" && Number.isFinite(layer.layout.taskFileThreshold) && layer.layout.taskFileThreshold >= 100) {
      target.layout.taskFileThreshold = Math.floor(layer.layout.taskFileThreshold);
    }
    if (typeof layer.layout.taskFileLineThreshold === "number" && Number.isFinite(layer.layout.taskFileLineThreshold) && layer.layout.taskFileLineThreshold >= 5) {
      target.layout.taskFileLineThreshold = Math.floor(layer.layout.taskFileLineThreshold);
    }
    if (typeof layer.layout.defaultWaitTimeout === "number" && Number.isFinite(layer.layout.defaultWaitTimeout) && layer.layout.defaultWaitTimeout >= 10) {
      target.layout.defaultWaitTimeout = Math.floor(layer.layout.defaultWaitTimeout);
    }
    if (typeof layer.layout.autoCloseOnDone === "boolean") {
      target.layout.autoCloseOnDone = layer.layout.autoCloseOnDone;
    }
    if (
      typeof layer.layout.defaultRuntime === "string" &&
      VALID_RUNTIME.has(layer.layout.defaultRuntime)
    ) {
      target.layout.defaultRuntime = layer.layout.defaultRuntime;
    }
    if (
      typeof layer.layout.maxTaskFiles === "number" &&
      Number.isFinite(layer.layout.maxTaskFiles) &&
      layer.layout.maxTaskFiles >= 5
    ) {
      target.layout.maxTaskFiles = Math.floor(layer.layout.maxTaskFiles);
    }
    if (typeof layer.layout.notifyParent === "boolean") {
      target.layout.notifyParent = layer.layout.notifyParent;
    }
    if (typeof layer.layout.taskDir === "string") {
      target.layout.taskDir = layer.layout.taskDir.trim() || undefined;
    }
  }

  if (layer.vcs) {
    if (!target.vcs) {
      target.vcs = {
        mode: "auto",
        perforce: { changelistPolicy: "isolated", warnMissingUnityMeta: true, timeoutMs: 10000 },
      };
    }
    if (layer.vcs.mode && VALID_VCS_MODE.has(layer.vcs.mode)) {
      target.vcs.mode = layer.vcs.mode;
    }
    if (layer.vcs.perforce) {
      const p4 = layer.vcs.perforce;
      if (p4.changelistPolicy && VALID_P4_CL_POLICY.has(p4.changelistPolicy)) {
        target.vcs.perforce.changelistPolicy = p4.changelistPolicy;
      }
      if (typeof p4.warnMissingUnityMeta === "boolean") {
        target.vcs.perforce.warnMissingUnityMeta = p4.warnMissingUnityMeta;
      }
      if (typeof p4.timeoutMs === "number" && Number.isFinite(p4.timeoutMs) && p4.timeoutMs >= 1000) {
        target.vcs.perforce.timeoutMs = Math.floor(p4.timeoutMs);
      }
    }
  }

  if (layer.orchestrator === null) {
    target.orchestrator = createDefaultOrchestratorConfig();
  } else if (layer.orchestrator && typeof layer.orchestrator === "object") {
    if (!target.orchestrator) {
      target.orchestrator = createDefaultOrchestratorConfig();
    }
    const orch = layer.orchestrator;
    if (orch.policy === null) {
      target.orchestrator.policy = "tier";
    } else if (typeof orch.policy === "string") {
      const normalizedPolicy = orch.policy.trim().toLowerCase();
      if (VALID_ORCHESTRATOR_POLICY.has(normalizedPolicy)) {
        target.orchestrator.policy = normalizedPolicy as OrchestratorPolicy;
      }
    }
    if (orch.delegateTiers === null) {
      target.orchestrator.delegateTiers = [...DEFAULT_ORCHESTRATOR_DELEGATE_TIERS];
    } else if (Array.isArray(orch.delegateTiers)) {
      target.orchestrator.delegateTiers = Array.from(
        new Set(
          orch.delegateTiers
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      );
    }
    if (orch.intentKeywords === null) {
      target.orchestrator.intentKeywords = [...DEFAULT_ORCHESTRATOR_INTENT_KEYWORDS];
    } else if (Array.isArray(orch.intentKeywords)) {
      target.orchestrator.intentKeywords = Array.from(
        new Set(
          orch.intentKeywords
            .filter((k): k is string => typeof k === "string")
            .map((k) => k.trim())
            .filter(Boolean),
        ),
      );
    }
    if (orch.allowPaths === null) {
      target.orchestrator.allowPaths = [];
    } else if (Array.isArray(orch.allowPaths)) {
      target.orchestrator.allowPaths = Array.from(
        new Set(
          orch.allowPaths
            .filter((p): p is string => typeof p === "string")
            .map((p) => p.trim())
            .filter(Boolean),
        ),
      );
    }
    if (orch.blockShellWrites === null) {
      target.orchestrator.blockShellWrites = true;
    } else if (typeof orch.blockShellWrites === "boolean") {
      target.orchestrator.blockShellWrites = orch.blockShellWrites;
    }
  }

  if (layer.commands) {
    for (const [cmd, spec] of Object.entries(layer.commands)) {
      if (spec === null) {
        delete target.commands[cmd];
      } else if (typeof spec === "string") {
        target.commands[cmd] = { tier: spec };
      } else if (spec && typeof spec.tier === "string") {
        target.commands[cmd] = {
          tier: spec.tier,
          description: spec.description ?? target.commands[cmd]?.description,
        };
      }
    }
  }

  if (layer.tiers) {
    for (const [tierName, spec] of Object.entries(layer.tiers)) {
      if (spec === null) {
        delete target.tiers[tierName];
        continue;
      }
      const prev = target.tiers[tierName];
      const provider = spec.provider ?? prev?.provider;
      const model = spec.model ?? prev?.model;
      const thinking =
        spec.thinking && VALID_THINKING.has(spec.thinking)
          ? spec.thinking
          : (prev?.thinking ?? "medium");
      if (provider && model) {
        target.tiers[tierName] = { provider, model, thinking };
      }
    }
  }

  if (layer.inprocExtensions === null) {
    delete target.inprocExtensions;
  } else if (Array.isArray(layer.inprocExtensions)) {
    const cleaned = Array.from(
      new Set(
        layer.inprocExtensions
          .filter((p): p is string => typeof p === "string")
          .map((p) => p.trim())
          .filter(Boolean),
      ),
    );
    target.inprocExtensions = cleaned.length > 0 ? cleaned : undefined;
  }

  if (layer.roles) {
    for (const [roleId, spec] of Object.entries(layer.roles)) {
      if (spec === null) {
        delete target.roles[roleId];
        continue;
      }
      const prev = target.roles[roleId];
      let tier: string | undefined;
      if (spec.tier === null) {
        tier = "inherit";
      } else if (typeof spec.tier === "string") {
        const trimmed = spec.tier.trim();
        tier = !trimmed || trimmed === "inherit" ? "inherit" : trimmed;
      } else {
        tier = prev?.tier;
      }

      const terminal = sanitizeTerminalName(spec.terminal ?? prev?.terminal ?? roleId);
      const placement: PlacementMode =
        spec.placement === "split" || spec.placement === "tab" || spec.placement === "bg"
          ? spec.placement
          : (prev?.placement ?? "split");

      let thinking: ThinkingLevel | undefined;
      if (spec.thinking === null || spec.thinking === "inherit") {
        thinking = undefined;
      } else if (spec.thinking && VALID_THINKING.has(spec.thinking)) {
        thinking = spec.thinking;
      } else {
        thinking = prev?.thinking;
      }

      let tools: string[] | undefined;
      if (spec.tools === null) {
        tools = undefined;
      } else if (Array.isArray(spec.tools)) {
        const cleaned = spec.tools
          .filter((t): t is string => typeof t === "string")
          .map((t) => t.trim())
          .filter(Boolean);
        tools = cleaned.length > 0 ? cleaned : undefined;
      } else {
        tools = prev?.tools ? [...prev.tools] : undefined;
      }

      let maxTurnsHint: number | undefined;
      if (spec.maxTurnsHint === null) {
        maxTurnsHint = undefined;
      } else if (
        typeof spec.maxTurnsHint === "number" &&
        Number.isFinite(spec.maxTurnsHint) &&
        spec.maxTurnsHint >= 1
      ) {
        maxTurnsHint = Math.floor(spec.maxTurnsHint);
      } else {
        maxTurnsHint = prev?.maxTurnsHint;
      }

      let waitTimeout: number | undefined;
      if (spec.waitTimeout === null) {
        waitTimeout = undefined;
      } else if (
        typeof spec.waitTimeout === "number" &&
        Number.isFinite(spec.waitTimeout) &&
        spec.waitTimeout >= 10
      ) {
        waitTimeout = Math.floor(spec.waitTimeout);
      } else {
        waitTimeout = prev?.waitTimeout;
      }

      let autoCloseOnDone: boolean | undefined;
      if (spec.autoCloseOnDone === null) {
        autoCloseOnDone = undefined;
      } else if (typeof spec.autoCloseOnDone === "boolean") {
        autoCloseOnDone = spec.autoCloseOnDone;
      } else {
        autoCloseOnDone = prev?.autoCloseOnDone;
      }

      let keepIdleSeconds: number | undefined;
      if (spec.keepIdleSeconds === null || spec.keepIdleSeconds === 0) {
        keepIdleSeconds = undefined;
      } else if (
        typeof spec.keepIdleSeconds === "number" &&
        Number.isFinite(spec.keepIdleSeconds) &&
        spec.keepIdleSeconds >= 1
      ) {
        keepIdleSeconds = Math.floor(spec.keepIdleSeconds);
      } else {
        keepIdleSeconds = prev?.keepIdleSeconds;
      }

      const description =
        spec.description === null ? undefined : (spec.description ?? prev?.description);
      const prompt = spec.prompt === null ? undefined : (spec.prompt ?? prev?.prompt);

      let runtime: WorkerRuntimeMode | undefined;
      if (spec.runtime === null) {
        runtime = undefined;
      } else if (spec.runtime && VALID_RUNTIME.has(spec.runtime)) {
        runtime = spec.runtime;
      } else {
        runtime = prev?.runtime;
      }

      let isolation: IsolationMode | undefined;
      if (spec.isolation === null) {
        isolation = undefined;
      } else if (spec.isolation && VALID_ISOLATION.has(spec.isolation)) {
        isolation = spec.isolation;
      } else {
        isolation = prev?.isolation;
      }

      let verify: string[] | undefined;
      if (spec.verify === null) {
        verify = undefined;
      } else if (Array.isArray(spec.verify)) {
        const cleaned = spec.verify
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.trim())
          .filter(Boolean);
        verify = cleaned.length > 0 ? cleaned : undefined;
      } else {
        verify = prev?.verify ? [...prev.verify] : undefined;
      }

      let maxRepairTurns: number | undefined;
      if (spec.maxRepairTurns === null) {
        maxRepairTurns = undefined;
      } else if (
        typeof spec.maxRepairTurns === "number" &&
        Number.isFinite(spec.maxRepairTurns) &&
        spec.maxRepairTurns >= 0
      ) {
        maxRepairTurns = Math.floor(spec.maxRepairTurns);
      } else {
        maxRepairTurns = prev?.maxRepairTurns;
      }

      let inprocExtensions: string[] | undefined;
      if (spec.inprocExtensions === null) {
        inprocExtensions = undefined;
      } else if (Array.isArray(spec.inprocExtensions)) {
        const cleaned = Array.from(
          new Set(
            spec.inprocExtensions
              .filter((p): p is string => typeof p === "string")
              .map((p) => p.trim())
              .filter(Boolean),
          ),
        );
        inprocExtensions = cleaned.length > 0 ? cleaned : undefined;
      } else {
        inprocExtensions = prev?.inprocExtensions ? [...prev.inprocExtensions] : undefined;
      }

      target.roles[roleId] = {
        description,
        tier,
        thinking,
        terminal,
        placement,
        writable: spec.writable ?? prev?.writable ?? false,
        singleton: spec.singleton ?? prev?.singleton ?? true,
        tools,
        prompt,
        maxTurnsHint,
        waitTimeout,
        autoCloseOnDone,
        keepIdleSeconds,
        allowGitCommit: spec.allowGitCommit ?? prev?.allowGitCommit ?? false,
        allowNestedDispatch: spec.allowNestedDispatch ?? prev?.allowNestedDispatch ?? false,
        ...(runtime !== undefined ? { runtime } : {}),
        ...(isolation !== undefined ? { isolation } : {}),
        ...(verify !== undefined ? { verify } : {}),
        ...(maxRepairTurns !== undefined ? { maxRepairTurns } : {}),
        ...(inprocExtensions !== undefined ? { inprocExtensions } : {}),
      };
    }
  }
}

function applyEnvTierOverrides(target: HarnessConfig): string[] {
  const prefix = "PI_HARNESS_TIER_";
  const applied: string[] = [];
  for (const [envKey, envVal] of Object.entries(process.env)) {
    if (!envKey.startsWith(prefix) || !envVal?.trim()) continue;
    const tierName = envKey.slice(prefix.length).toLowerCase();
    const raw = envVal.trim();
    const slashIdx = raw.indexOf("/");
    if (slashIdx <= 0) continue;

    const provider = raw.slice(0, slashIdx);
    const rest = raw.slice(slashIdx + 1);
    const colonIdx = rest.lastIndexOf(":");
    let model = rest;
    let thinking: ThinkingLevel = target.tiers[tierName]?.thinking ?? "medium";

    if (colonIdx > 0) {
      const maybeThinking = rest.slice(colonIdx + 1).toLowerCase();
      if (VALID_THINKING.has(maybeThinking)) {
        model = rest.slice(0, colonIdx);
        thinking = maybeThinking as ThinkingLevel;
      }
    }
    if (provider && model) {
      target.tiers[tierName] = { provider, model, thinking };
      applied.push(tierName);
    }
  }
  return applied;
}

function createBaseConfig(): HarnessConfig {
  return {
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
      defaultRuntime: "auto",
      maxTaskFiles: 60,
      notifyParent: false,
    },
    tiers: {},
    roles: cloneBuiltinRoles(),
    vcs: {
      mode: "auto",
      perforce: {
        changelistPolicy: "isolated",
        warnMissingUnityMeta: true,
        timeoutMs: 10000,
      },
    },
    orchestrator: createDefaultOrchestratorConfig(),
  };
}

function recordLayerSources(
  layer: RawHarnessFile,
  scope: "global" | "project",
  config: HarnessConfig,
  roleSources: Record<string, RoleSource>,
  tierSources: Record<string, TierSource>,
): void {
  if (layer.tiers) {
    for (const [tierName, spec] of Object.entries(layer.tiers)) {
      if (spec === null) {
        delete tierSources[tierName];
      } else if (config.tiers[tierName]) {
        tierSources[tierName] = scope;
      }
    }
  }
  if (layer.roles) {
    for (const [roleId, spec] of Object.entries(layer.roles)) {
      if (spec === null) {
        delete roleSources[roleId];
      } else if (config.roles[roleId]) {
        roleSources[roleId] = scope;
      }
    }
  }
}

export function loadHarnessConfigWithSources(cwd: string): HarnessConfigWithSources {
  const config = createBaseConfig();
  const roleSources: Record<string, RoleSource> = {};
  for (const roleId of Object.keys(BUILTIN_ROLES)) {
    roleSources[roleId] = "builtin";
  }
  const tierSources: Record<string, TierSource> = {};

  const globalFile = getConfigFilePath(cwd, "global");
  const projectFile = getConfigFilePath(cwd, "project");
  const globalRaw = readJsonIfExists(globalFile);
  const projectRaw = readJsonIfExists(projectFile);

  if (globalRaw) {
    applyRawLayer(config, globalRaw);
    recordLayerSources(globalRaw, "global", config, roleSources, tierSources);
  }

  if (projectRaw) {
    applyRawLayer(config, projectRaw);
    recordLayerSources(projectRaw, "project", config, roleSources, tierSources);
  }

  for (const tierName of applyEnvTierOverrides(config)) {
    tierSources[tierName] = "env";
  }

  const disabledBuiltinRoles = Object.keys(BUILTIN_ROLES).filter((id) => !(id in config.roles));

  return {
    config,
    roleSources,
    disabledBuiltinRoles,
    tierSources,
    globalFile,
    projectFile,
    hasGlobalFile: globalRaw !== null,
    hasProjectFile: projectRaw !== null,
  };
}

export function loadHarnessConfig(cwd: string): HarnessConfig {
  return loadHarnessConfigWithSources(cwd).config;
}

export function loadHarnessConfigCached(cwd: string, maxAgeMs = 0): HarnessConfig {
  const resolvedCwd = path.resolve(cwd);
  const agentDir = getAgentDir();
  const now = Date.now();

  if (
    maxAgeMs > 0 &&
    cachedHarnessEntry &&
    cachedHarnessEntry.cwd === resolvedCwd &&
    cachedHarnessEntry.agentDir === agentDir &&
    now - cachedHarnessEntry.checkedAt <= maxAgeMs
  ) {
    return cachedHarnessEntry.config;
  }

  const globalFile = getConfigFilePath(resolvedCwd, "global");
  const projectFile = getConfigFilePath(resolvedCwd, "project");
  const globalSig = getFileStatSig(globalFile);
  const projectSig = getFileStatSig(projectFile);
  const envSig = getEnvTierSig();

  if (
    cachedHarnessEntry &&
    cachedHarnessEntry.cwd === resolvedCwd &&
    cachedHarnessEntry.agentDir === agentDir &&
    cachedHarnessEntry.globalSig === globalSig &&
    cachedHarnessEntry.projectSig === projectSig &&
    cachedHarnessEntry.envSig === envSig
  ) {
    cachedHarnessEntry.checkedAt = now;
    return cachedHarnessEntry.config;
  }

  const config = loadHarnessConfigWithSources(resolvedCwd).config;
  cachedHarnessEntry = {
    cwd: resolvedCwd,
    agentDir,
    globalSig,
    projectSig,
    envSig,
    checkedAt: now,
    config,
  };
  return config;
}

export function resolveRoleModel(
  roleId: string,
  roleSpec: RoleSpec,
  config: HarnessConfig,
  parentModel?: ParentModelRef,
  parentThinking?: ThinkingLevel,
): ResolvedRoleModel {
  const resolveFallbackThinking = (): ThinkingLevel =>
    roleSpec.thinking ??
    (parentThinking && VALID_THINKING.has(parentThinking) ? parentThinking : "medium");

  if (!roleSpec.tier || roleSpec.tier === "inherit") {
    if (parentModel?.provider && parentModel?.id) {
      return {
        provider: parentModel.provider,
        model: parentModel.id,
        thinking: resolveFallbackThinking(),
        tierId: "inherit",
        inherited: true,
      };
    }
    throw new Error(
      `角色 "${roleId}" 配置为继承主会话模型，但当前会话未激活任何模型；请先选择模型或使用 /roles tiers 配置档位。`,
    );
  }

  const tier = config.tiers[roleSpec.tier];
  if (tier) {
    return {
      provider: tier.provider,
      model: tier.model,
      thinking: roleSpec.thinking ?? tier.thinking,
      tierId: roleSpec.tier,
      inherited: false,
    };
  }

  if (parentModel?.provider && parentModel?.id) {
    const resolved: ResolvedRoleModel = {
      provider: parentModel.provider,
      model: parentModel.id,
      thinking: resolveFallbackThinking(),
      tierId: "inherit",
      inherited: true,
    };
    if (Object.keys(config.tiers).length > 0) {
      resolved.fallbackFromTier = roleSpec.tier;
    }
    return resolved;
  }

  throw new Error(
    `角色 "${roleId}" 绑定的档位 "${roleSpec.tier}" 未定义，且当前会话无可用模型可继承；请使用 /roles init 或编辑 ~/.pi/agent/harness.json 配置档位。`,
  );
}

export function saveRoleToConfig(
  cwd: string,
  scope: ConfigScope,
  roleId: string,
  spec: PartialRoleSpec,
): string {
  const id = sanitizeRoleId(roleId);
  const filePath = getConfigFilePath(cwd, scope);
  const raw = readRawHarnessFile(filePath);
  const cleanedSpec: PartialRoleSpec = {};
  for (const [key, value] of Object.entries(spec)) {
    if (value !== undefined) {
      (cleanedSpec as Record<string, unknown>)[key] = value;
    }
  }
  const prev =
    raw.roles && Object.prototype.hasOwnProperty.call(raw.roles, id) ? raw.roles[id] : undefined;
  const next: PartialRoleSpec =
    prev && typeof prev === "object" && !Array.isArray(prev)
      ? { ...prev, ...cleanedSpec }
      : cleanedSpec;
  raw.roles = { ...(raw.roles ?? {}), [id]: next };
  writeRawHarnessFile(filePath, raw);
  return filePath;
}

export function removeRoleFromConfig(
  cwd: string,
  scope: ConfigScope,
  roleId: string,
): { filePath: string; action: "deleted" | "masked" | "noop" } {
  const id = roleId.trim();
  const filePath = getConfigFilePath(cwd, scope);
  const raw = readRawHarnessFile(filePath);

  const baseConfig = createBaseConfig();
  if (scope === "project") {
    const globalRaw = readJsonIfExists(getConfigFilePath(cwd, "global"));
    if (globalRaw) applyRawLayer(baseConfig, globalRaw);
  }
  const hasLower = Object.prototype.hasOwnProperty.call(baseConfig.roles, id);

  if (hasLower) {
    raw.roles = { ...(raw.roles ?? {}), [id]: null };
    writeRawHarnessFile(filePath, raw);
    return { filePath, action: "masked" };
  }

  if (raw.roles && Object.prototype.hasOwnProperty.call(raw.roles, id)) {
    delete raw.roles[id];
    if (Object.keys(raw.roles).length === 0) {
      delete raw.roles;
    }
    writeRawHarnessFile(filePath, raw);
    return { filePath, action: "deleted" };
  }

  return { filePath, action: "noop" };
}

export function restoreRoleInConfig(
  cwd: string,
  scope: ConfigScope,
  roleId: string,
): { filePath: string; restored: boolean } {
  const id = roleId.trim();
  const filePath = getConfigFilePath(cwd, scope);
  const raw = readRawHarnessFile(filePath);

  if (raw.roles && Object.prototype.hasOwnProperty.call(raw.roles, id)) {
    delete raw.roles[id];
    if (Object.keys(raw.roles).length === 0) {
      delete raw.roles;
    }
    writeRawHarnessFile(filePath, raw);
    return { filePath, restored: true };
  }

  return { filePath, restored: false };
}

export function saveTierToConfig(
  cwd: string,
  scope: ConfigScope,
  tierName: string,
  spec: TierSpec | null,
): string {
  const name = tierName.trim().toLowerCase();
  if (!name) {
    throw new Error("档位名称不能为空。");
  }
  const filePath = getConfigFilePath(cwd, scope);
  const raw = readRawHarnessFile(filePath);

  if (spec === null) {
    let hasLower = false;
    if (scope === "project") {
      const baseConfig = createBaseConfig();
      const globalRaw = readJsonIfExists(getConfigFilePath(cwd, "global"));
      if (globalRaw) applyRawLayer(baseConfig, globalRaw);
      hasLower = Object.prototype.hasOwnProperty.call(baseConfig.tiers, name);
    }
    if (hasLower) {
      raw.tiers = { ...(raw.tiers ?? {}), [name]: null };
      writeRawHarnessFile(filePath, raw);
    } else if (raw.tiers && Object.prototype.hasOwnProperty.call(raw.tiers, name)) {
      delete raw.tiers[name];
      if (Object.keys(raw.tiers).length === 0) {
        delete raw.tiers;
      }
      writeRawHarnessFile(filePath, raw);
    }
    return filePath;
  }

  raw.tiers = { ...(raw.tiers ?? {}), [name]: spec };
  writeRawHarnessFile(filePath, raw);
  return filePath;
}

export function resolveEffectiveInprocExtensions(
  config: HarnessConfig,
  roleSpec: RoleSpec,
  cwd: string,
): string[] {
  const combined = [
    ...(config.inprocExtensions ?? []),
    ...(roleSpec.inprocExtensions ?? []),
  ];
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of combined) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const expanded =
      trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;
    const abs = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(cwd, expanded);
    const dedupKey = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    resolved.push(abs);
  }
  return resolved;
}
