import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type PlacementMode = "split" | "tab" | "bg";

export const VALID_THINKING: ReadonlySet<string> = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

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
  tier: string;
  thinking?: ThinkingLevel;
  terminal: string;
  placement: PlacementMode;
  writable: boolean;
  singleton: boolean;
  tools?: string[];
  prompt?: string;
  maxTurnsHint?: number;
  waitTimeout?: number;
  allowGitCommit?: boolean;
  allowNestedDispatch?: boolean;
}

export interface LayoutConfig {
  maxStackPanes: number;
  taskFileThreshold: number;
  taskFileLineThreshold: number;
  defaultWaitTimeout: number;
  autoCloseOnDone: boolean;
  notifyParent?: boolean;
  taskDir?: string;
}

export interface HarnessConfig {
  commands: Record<string, CommandModeSpec>;
  layout: LayoutConfig;
  tiers: Record<string, TierSpec>;
  roles: Record<string, RoleSpec>;
}

type PartialRoleSpec = Partial<RoleSpec>;

interface RawHarnessFile {
  commands?: Record<string, string | CommandModeSpec | null>;
  layout?: Partial<LayoutConfig>;
  tiers?: Record<string, Partial<TierSpec> | null>;
  roles?: Record<string, PartialRoleSpec | null>;
}

export function getAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function getTaskStorageDir(cwd: string, config: HarnessConfig): string {
  if (config.layout.taskDir) {
    return path.resolve(cwd, config.layout.taskDir);
  }
  const baseName = path.basename(cwd).replace(/[^a-zA-Z0-9_-]/g, "_") || "workspace";
  const shortHash = crypto.createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 8);
  return path.join(getAgentDir(), "herdr-tasks", `${baseName}-${shortHash}`);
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
    if (typeof layer.layout.notifyParent === "boolean") {
      target.layout.notifyParent = layer.layout.notifyParent;
    }
    if (typeof layer.layout.taskDir === "string") {
      target.layout.taskDir = layer.layout.taskDir.trim() || undefined;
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

  if (layer.roles) {
    for (const [roleId, spec] of Object.entries(layer.roles)) {
      if (spec === null) {
        delete target.roles[roleId];
        continue;
      }
      const prev = target.roles[roleId];
      const tier = spec.tier ?? prev?.tier ?? "fast";
      const terminal = sanitizeTerminalName(spec.terminal ?? prev?.terminal ?? roleId);
      const placement: PlacementMode =
        spec.placement === "split" || spec.placement === "tab" || spec.placement === "bg"
          ? spec.placement
          : (prev?.placement ?? "split");
      const thinking =
        spec.thinking && VALID_THINKING.has(spec.thinking) ? spec.thinking : prev?.thinking;

      const maxTurnsHint =
        typeof spec.maxTurnsHint === "number" && Number.isFinite(spec.maxTurnsHint) && spec.maxTurnsHint >= 1
          ? Math.floor(spec.maxTurnsHint)
          : prev?.maxTurnsHint;
      const waitTimeout =
        typeof spec.waitTimeout === "number" && Number.isFinite(spec.waitTimeout) && spec.waitTimeout >= 10
          ? Math.floor(spec.waitTimeout)
          : prev?.waitTimeout;

      target.roles[roleId] = {
        description: spec.description ?? prev?.description,
        tier,
        thinking,
        terminal,
        placement,
        writable: spec.writable ?? prev?.writable ?? false,
        singleton: spec.singleton ?? prev?.singleton ?? true,
        tools: spec.tools ?? prev?.tools,
        prompt: spec.prompt ?? prev?.prompt,
        maxTurnsHint,
        waitTimeout,
        allowGitCommit: spec.allowGitCommit ?? prev?.allowGitCommit ?? false,
        allowNestedDispatch: spec.allowNestedDispatch ?? prev?.allowNestedDispatch ?? false,
      };
    }
  }
}

function applyEnvTierOverrides(target: HarnessConfig): void {
  const prefix = "PI_HARNESS_TIER_";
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
    }
  }
}

export function loadHarnessConfig(cwd: string): HarnessConfig {
  const config: HarnessConfig = {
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

  const globalFile = path.join(getAgentDir(), "harness.json");
  const projectFile = path.join(cwd, ".pi", "harness.json");

  const globalRaw = readJsonIfExists(globalFile);
  if (globalRaw) applyRawLayer(config, globalRaw);

  const projectRaw = readJsonIfExists(projectFile);
  if (projectRaw) applyRawLayer(config, projectRaw);

  applyEnvTierOverrides(config);
  return config;
}
