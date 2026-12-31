import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

// Provide minimal peer-dependency stubs when running directly under `node --test`
// without local node_modules installed.
const TYPEBOX_STUB = `
export const Type = {
  Object: (props) => ({ type: "object", properties: props }),
  Array: (items, opts = {}) => ({ type: "array", items, ...opts }),
  String: (opts = {}) => ({ type: "string", ...opts }),
  Boolean: (opts = {}) => ({ type: "boolean", ...opts }),
  Number: (opts = {}) => ({ type: "number", ...opts }),
  Optional: (schema) => ({ ...schema, optional: true }),
};
`;
const PI_STUB = `
export function isToolCallEventType(name, event) {
  return event?.toolName === name;
}
`;
const PI_TUI_STUB = `
export class Text {
  constructor(text = "", paddingX = 0, paddingY = 0) {
    this.text = text;
    this.paddingX = paddingX;
    this.paddingY = paddingY;
  }
  render() {
    return String(this.text).split(/\\r?\\n/);
  }
  invalidate() {}
}
`;

if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "typebox") {
        return {
          url: `data:text/javascript,${encodeURIComponent(TYPEBOX_STUB)}`,
          shortCircuit: true,
        };
      }
      if (specifier === "@earendil-works/pi-coding-agent") {
        return {
          url: `data:text/javascript,${encodeURIComponent(PI_STUB)}`,
          shortCircuit: true,
        };
      }
      if (specifier === "@earendil-works/pi-tui") {
        return {
          url: `data:text/javascript,${encodeURIComponent(PI_TUI_STUB)}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
}

const {
  BUILTIN_ROLES,
  getConfigFilePath,
  getReportsStorageDir,
  getTaskStorageDir,
  invalidateHarnessConfigCache,
  loadHarnessConfig,
  loadHarnessConfigCached,
  loadHarnessConfigWithSources,
  pruneTaskStorageDir,
  readRawHarnessFile,
  removeRoleFromConfig,
  resolveRoleModel,
  restoreRoleInConfig,
  saveRoleToConfig,
  saveTierToConfig,
  writeRawHarnessFile,
} = await import("../src/config.ts");
const {
  evaluateOrchestratorDelegationState,
  evaluateParentDelegationGuard,
  matchesOrchestratorIntent,
  registerOrchestratorGuards,
  resolveActiveTierId,
  stripShellDataPayloads,
} = await import("../src/guards.ts");
const {
  adoptTerminalWithLabels,
  attachSplitLayout,
  buildParentScopedTerminalName,
  closeWorkerTerminal,
  isChildAutoReapable,
  isForeignOwnedTerminal,
  listChildTerminals,
  readTerminalOutput,
  reapFinishedWorkers,
  setLayoutRetryDelayForTesting,
} = await import("../src/herdr-cli.ts");
setLayoutRetryDelayForTesting(1);
const { default: herdrOrchestrator, buildDispatchPayload, sanitizeTaskTitle } = await import("../src/index.ts");
const {
  cleanupWorkerReportSlot,
  prepareWorkerReportSlot,
  resolveCliToolsArg,
  safeReportStem,
  writeWorkerReport,
} = await import("../src/report.ts");
const { getRolesArgumentCompletions } = await import("../src/roles-command.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadHarnessConfig", () => {
  it("applies updated defaults and layered overrides with validation", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-agent-");
    const cwd = makeTempDir("herdr-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const defaults = loadHarnessConfig(cwd);
      assert.equal(defaults.layout.taskFileThreshold, 2500);
      assert.equal(defaults.layout.taskFileLineThreshold, 40);
      assert.equal(defaults.layout.defaultWaitTimeout, 600);
      assert.equal(defaults.layout.maxStackPanes, 3);
      assert.equal(defaults.layout.autoCloseOnDone, true);

      fs.writeFileSync(
        path.join(agentDir, "harness.json"),
        JSON.stringify({
          layout: {
            taskFileThreshold: 1800.9,
            taskFileLineThreshold: 25.7,
            defaultWaitTimeout: 300.4,
          },
          tiers: {
            plan: { provider: "test", model: "model-p", thinking: "medium" },
          },
          roles: {
            reviewer: {
              tier: "plan",
              terminal: "review",
              placement: "split",
              writable: false,
              singleton: true,
              maxTurnsHint: 12.8,
              waitTimeout: 180.6,
            },
          },
        }),
        "utf8",
      );

      const globalCfg = loadHarnessConfig(cwd);
      assert.equal(globalCfg.layout.taskFileThreshold, 1800);
      assert.equal(globalCfg.layout.taskFileLineThreshold, 25);
      assert.equal(globalCfg.layout.defaultWaitTimeout, 300);
      assert.equal(globalCfg.roles.reviewer.maxTurnsHint, 12);
      assert.equal(globalCfg.roles.reviewer.waitTimeout, 180);

      // Project layer with invalid values should preserve valid inherited values
      const piDir = path.join(cwd, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, "harness.json"),
        JSON.stringify({
          layout: {
            taskFileThreshold: 50,
            taskFileLineThreshold: 3,
            defaultWaitTimeout: 5,
          },
          roles: {
            reviewer: {
              description: "override desc only",
              maxTurnsHint: 0,
              waitTimeout: 9,
            },
          },
        }),
        "utf8",
      );

      const merged = loadHarnessConfig(cwd);
      assert.equal(merged.layout.taskFileThreshold, 1800);
      assert.equal(merged.layout.taskFileLineThreshold, 25);
      assert.equal(merged.layout.defaultWaitTimeout, 300);
      assert.equal(merged.roles.reviewer.description, "override desc only");
      assert.equal(merged.roles.reviewer.maxTurnsHint, 12);
      assert.equal(merged.roles.reviewer.waitTimeout, 180);
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
    }
  });

  it("loads BUILTIN_ROLES out of the box, supports null clearing/masking, and tracks sources", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevEnvTier = process.env.PI_HARNESS_TIER_FAST;
    const agentDir = makeTempDir("herdr-builtin-agent-");
    const cwd = makeTempDir("herdr-builtin-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.PI_HARNESS_TIER_FAST;

    try {
      const zero = loadHarnessConfigWithSources(cwd);
      assert.deepEqual(Object.keys(zero.config.roles).sort(), ["implementer", "reviewer", "scout"]);
      assert.equal(zero.roleSources.implementer, "builtin");
      assert.equal(zero.roleSources.scout, "builtin");
      assert.equal(zero.roleSources.reviewer, "builtin");
      assert.deepEqual(zero.disabledBuiltinRoles, []);
      assert.equal(zero.hasGlobalFile, false);
      assert.equal(zero.hasProjectFile, false);
      // Verify deep clone isolation
      zero.config.roles.scout.tools?.push("write");
      assert.ok(!BUILTIN_ROLES.scout.tools?.includes("write"));

      // Global overrides reviewer partially, masks scout, clears optional fields
      fs.writeFileSync(
        path.join(agentDir, "harness.json"),
        JSON.stringify({
          tiers: {
            plan: { provider: "anthropic", model: "claude-sonnet-4-6", thinking: "medium" },
          },
          roles: {
            reviewer: {
              tier: "",
              thinking: "inherit",
              tools: [],
              maxTurnsHint: null,
              waitTimeout: null,
              description: null,
              prompt: null,
            },
            scout: null,
            custom: {
              terminal: "custom",
              placement: "tab",
              writable: false,
              singleton: false,
              tools: [" read ", "", "grep"],
            },
          },
        }),
        "utf8",
      );

      // Project overrides implementer.tier to null (-> inherit) and sets env tier
      process.env.PI_HARNESS_TIER_FAST = "google/gemini-2.5-flash:low";
      const piDir = path.join(cwd, ".pi");
      fs.mkdirSync(piDir, { recursive: true });
      fs.writeFileSync(
        path.join(piDir, "harness.json"),
        JSON.stringify({
          roles: {
            implementer: { tier: null },
          },
        }),
        "utf8",
      );

      const loaded = loadHarnessConfigWithSources(cwd);
      assert.equal(loaded.hasGlobalFile, true);
      assert.equal(loaded.hasProjectFile, true);
      assert.deepEqual(loaded.disabledBuiltinRoles, ["scout"]);
      assert.equal(loaded.config.roles.scout, undefined);
      assert.equal(loaded.roleSources.reviewer, "global");
      assert.equal(loaded.roleSources.implementer, "project");
      assert.equal(loaded.roleSources.custom, "global");
      assert.equal(loaded.tierSources.plan, "global");
      assert.equal(loaded.tierSources.fast, "env");
      assert.equal(loaded.config.roles.reviewer.tier, "inherit");
      assert.equal(loaded.config.roles.reviewer.thinking, undefined);
      assert.equal(loaded.config.roles.reviewer.tools, undefined);
      assert.equal(loaded.config.roles.reviewer.maxTurnsHint, undefined);
      assert.equal(loaded.config.roles.reviewer.waitTimeout, undefined);
      assert.equal(loaded.config.roles.reviewer.description, undefined);
      assert.equal(loaded.config.roles.reviewer.prompt, undefined);
      assert.equal(loaded.config.roles.implementer.tier, "inherit");
      assert.deepEqual(loaded.config.roles.custom.tools, ["read", "grep"]);
      assert.equal(loaded.config.roles.custom.tier, undefined);

      // Restore masked builtin role
      const restored = restoreRoleInConfig(cwd, "global", "scout");
      assert.equal(restored.restored, true);
      const afterRestore = loadHarnessConfigWithSources(cwd);
      assert.deepEqual(afterRestore.disabledBuiltinRoles, []);
      assert.equal(afterRestore.roleSources.scout, "builtin");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevEnvTier === undefined) delete process.env.PI_HARNESS_TIER_FAST;
      else process.env.PI_HARNESS_TIER_FAST = prevEnvTier;
    }
  });
});

describe("resolveRoleModel", () => {
  const baseLayout = {
    maxStackPanes: 3,
    taskFileThreshold: 2500,
    taskFileLineThreshold: 40,
    defaultWaitTimeout: 600,
    autoCloseOnDone: true,
  };

  it("resolves explicit tier, inherit, omitted tier, silent fallback, warning fallback, and errors", () => {
    const emptyCfg = { commands: {}, layout: baseLayout, tiers: {}, roles: {} };
    const partialCfg = {
      commands: {},
      layout: baseLayout,
      tiers: { plan: { provider: "anthropic", model: "sonnet", thinking: "low" as const } },
      roles: {},
    };
    const parentModel = { provider: "google", id: "gemini-2.5-pro" };

    // Explicit tier hit
    const explicitHit = resolveRoleModel(
      "reviewer",
      { ...BUILTIN_ROLES.reviewer, thinking: "high" },
      partialCfg,
      parentModel,
      "minimal",
    );
    assert.deepEqual(explicitHit, {
      provider: "anthropic",
      model: "sonnet",
      thinking: "high",
      tierId: "plan",
      inherited: false,
    });

    // Explicit tier without role thinking override uses tier thinking
    const tierDefaultThinking = resolveRoleModel(
      "reviewer",
      { ...BUILTIN_ROLES.reviewer, thinking: undefined },
      partialCfg,
      parentModel,
      "high",
    );
    assert.equal(tierDefaultThinking.thinking, "low");

    // tier: "inherit"
    const inheritExplicit = resolveRoleModel(
      "worker",
      { tier: "inherit", terminal: "w", placement: "split", writable: false, singleton: true },
      partialCfg,
      parentModel,
      "high",
    );
    assert.deepEqual(inheritExplicit, {
      provider: "google",
      model: "gemini-2.5-pro",
      thinking: "high",
      tierId: "inherit",
      inherited: true,
    });

    // Omitted tier inherits parent model and defaults thinking to medium if parentThinking absent
    const inheritOmitted = resolveRoleModel(
      "worker",
      { terminal: "w", placement: "split", writable: false, singleton: true },
      emptyCfg,
      parentModel,
    );
    assert.deepEqual(inheritOmitted, {
      provider: "google",
      model: "gemini-2.5-pro",
      thinking: "medium",
      tierId: "inherit",
      inherited: true,
    });

    // Empty tiers => silent fallback (no fallbackFromTier)
    const silentFallback = resolveRoleModel(
      "scout",
      BUILTIN_ROLES.scout,
      emptyCfg,
      parentModel,
      "low",
    );
    assert.equal(silentFallback.inherited, true);
    assert.equal(silentFallback.tierId, "inherit");
    assert.equal(silentFallback.thinking, "low");
    assert.equal(silentFallback.fallbackFromTier, undefined);

    // Non-empty tiers with missing tier => fallback with fallbackFromTier
    const warnFallback = resolveRoleModel(
      "scout",
      BUILTIN_ROLES.scout,
      partialCfg,
      parentModel,
      "xhigh",
    );
    assert.equal(warnFallback.inherited, true);
    assert.equal(warnFallback.fallbackFromTier, "lite");
    assert.equal(warnFallback.thinking, "xhigh");

    // Errors when no parent model
    assert.throws(
      () =>
        resolveRoleModel(
          "worker",
          { tier: "inherit", terminal: "w", placement: "split", writable: false, singleton: true },
          emptyCfg,
        ),
      /继承主会话模型/,
    );
    assert.throws(
      () => resolveRoleModel("scout", BUILTIN_ROLES.scout, emptyCfg),
      /绑定的档位 "lite" 未定义/,
    );
  });
});

describe("config persistence helpers", () => {
  it("supports save/remove(delete vs mask)/restore roles and saveTierToConfig", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-persist-agent-");
    const cwd = makeTempDir("herdr-persist-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      // Save custom role to global
      const savedPath = saveRoleToConfig(cwd, "global", "Researcher", {
        tier: "inherit",
        terminal: "research",
        placement: "bg",
        writable: false,
        singleton: false,
      });
      assert.equal(savedPath, getConfigFilePath(cwd, "global"));
      assert.ok(loadHarnessConfig(cwd).roles.researcher);

      // Remove custom role deletes it cleanly
      const delCustom = removeRoleFromConfig(cwd, "global", "researcher");
      assert.equal(delCustom.action, "deleted");
      assert.equal(loadHarnessConfig(cwd).roles.researcher, undefined);
      assert.equal(readRawHarnessFile(savedPath).roles, undefined);

      // Remove builtin role masks it with null
      const maskBuiltin = removeRoleFromConfig(cwd, "global", "scout");
      assert.equal(maskBuiltin.action, "masked");
      assert.equal(readRawHarnessFile(savedPath).roles?.scout, null);
      assert.deepEqual(loadHarnessConfigWithSources(cwd).disabledBuiltinRoles, ["scout"]);

      // Removing non-existent custom role is noop
      const noop = removeRoleFromConfig(cwd, "global", "does-not-exist");
      assert.equal(noop.action, "noop");

      // Restore masked role
      const restored = restoreRoleInConfig(cwd, "global", "scout");
      assert.equal(restored.restored, true);
      assert.ok(loadHarnessConfig(cwd).roles.scout);

      // Save tier in global, mask it in project, then delete from global
      saveTierToConfig(cwd, "global", "fast", {
        provider: "google",
        model: "gemini-2.5-flash",
        thinking: "medium",
      });
      assert.equal(loadHarnessConfig(cwd).tiers.fast.model, "gemini-2.5-flash");

      saveTierToConfig(cwd, "project", "fast", null);
      assert.equal(loadHarnessConfig(cwd).tiers.fast, undefined);
      assert.equal(readRawHarnessFile(getConfigFilePath(cwd, "project")).tiers?.fast, null);

      saveTierToConfig(cwd, "global", "fast", null);
      assert.equal(readRawHarnessFile(getConfigFilePath(cwd, "global")).tiers, undefined);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  });

  it("merges role edits incrementally, ignores undefined keys, keeps explicit null, and checks valid lower tiers", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-merge-agent-");
    const cwd = makeTempDir("herdr-merge-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      const globalPath = getConfigFilePath(cwd, "global");
      const projectPath = getConfigFilePath(cwd, "project");

      // Two consecutive edits to builtin role "scout" in global preserve both fields
      saveRoleToConfig(cwd, "global", "scout", { maxTurnsHint: 20 });
      saveRoleToConfig(cwd, "global", "scout", {
        terminal: "scout-custom",
        description: undefined,
      });
      const scoutRaw = readRawHarnessFile(globalPath).roles?.scout;
      assert.equal(scoutRaw?.maxTurnsHint, 20);
      assert.equal(scoutRaw?.terminal, "scout-custom");
      assert.equal(Object.prototype.hasOwnProperty.call(scoutRaw ?? {}, "description"), false);

      // Explicit null overrides previous value
      saveRoleToConfig(cwd, "global", "scout", { maxTurnsHint: null });
      assert.equal(readRawHarnessFile(globalPath).roles?.scout?.maxTurnsHint, null);
      assert.equal(readRawHarnessFile(globalPath).roles?.scout?.terminal, "scout-custom");
      assert.equal(loadHarnessConfig(cwd).roles.scout.maxTurnsHint, undefined);
      assert.equal(loadHarnessConfig(cwd).roles.scout.terminal, "scout-custom");

      // Replacing a null mask writes the new partial spec cleanly
      const rawWithMask = readRawHarnessFile(globalPath);
      rawWithMask.roles = { ...(rawWithMask.roles ?? {}), masked: null };
      fs.writeFileSync(globalPath, `${JSON.stringify(rawWithMask, null, 2)}\n`, "utf8");
      saveRoleToConfig(cwd, "global", "masked", { terminal: "unmasked", writable: true });
      assert.deepEqual(readRawHarnessFile(globalPath).roles?.masked, {
        terminal: "unmasked",
        writable: true,
      });

      // Incomplete global tier (missing model) should not cause project deletion to write a null mask
      fs.writeFileSync(
        globalPath,
        JSON.stringify({
          tiers: {
            broken: { provider: "google", thinking: "low" },
          },
        }),
        "utf8",
      );
      saveTierToConfig(cwd, "project", "broken", {
        provider: "openai",
        model: "gpt-5",
        thinking: "medium",
      });
      saveTierToConfig(cwd, "project", "broken", null);
      assert.equal(readRawHarnessFile(projectPath).tiers, undefined);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  });
});

describe("herdr_dispatch zero-config builtin inheritance", () => {
  it("dispatches built-in scout inheriting ctx.model and pi.getThinkingLevel without harness.json", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-zero-agent-");
    const cwd = makeTempDir("herdr-zero-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-zero";

    const calls: string[] = [];
    let dispatchTool: { execute: Function } | undefined;

    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      getThinkingLevel: () => "high",
      on: () => {},
      registerTool: (tool: { name: string; execute: Function }) => {
        if (tool.name === "herdr_dispatch") dispatchTool = tool;
      },
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "get" && args[1] === "scout") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          return { code: 0, stdout: JSON.stringify({ address: "c-zero" }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait") {
          return { code: 0, stdout: "ready", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          return { code: 0, stdout: "sent", stderr: "" };
        }
        if (cmd === "herdr-app") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const ctx = {
      cwd,
      hasUI: true,
      model: { provider: "google-vertex", id: "gemini-2.5-pro" },
      ui: {
        setStatus: () => {},
        notify: () => {},
        select: async () => undefined,
      },
    };

    try {
      herdrOrchestrator(mockPi as never);
      const res = await dispatchTool!.execute(
        "call-zero",
        { role: "scout", task: "scan codebase" },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.details.status, "dispatched");
      assert.equal(res.details.tier, "inherit");
      assert.equal(res.details.model, "google-vertex/gemini-2.5-pro:high");
      assert.equal(res.details.tierFallbackWarning, undefined);
      assert.ok(
        calls.some(
          (c) =>
            c.startsWith("hc run ") &&
            c.includes("--provider google-vertex --model gemini-2.5-pro --thinking high --role scout"),
        ),
      );
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
    }
  });

  it("includes tierFallbackWarning when tiers is non-empty and role tier is missing", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-warn-agent-");
    const cwd = makeTempDir("herdr-warn-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-warn";

    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
        tiers: { deep: { provider: "anthropic", model: "claude-opus-4-6", thinking: "high" } },
      }),
      "utf8",
    );

    let dispatchTool: { execute: Function } | undefined;
    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      getThinkingLevel: () => "medium",
      on: () => {},
      registerTool: (tool: { name: string; execute: Function }) => {
        if (tool.name === "herdr_dispatch") dispatchTool = tool;
      },
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "get") return { code: 1, stdout: "", stderr: "" };
        if (cmd === "hc" && args[0] === "run") {
          return { code: 0, stdout: JSON.stringify({ address: "c-warn" }), stderr: "" };
        }
        if (cmd === "herdr-app") return { code: 1, stdout: "", stderr: "" };
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const ctx = {
      cwd,
      hasUI: true,
      model: { provider: "openai", id: "gpt-5" },
      ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
    };

    try {
      herdrOrchestrator(mockPi as never);
      const res = await dispatchTool!.execute(
        "call-warn",
        { role: "implementer", task: "do work" },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.details.tier, "inherit");
      assert.equal(res.details.model, "openai/gpt-5:medium");
      assert.match(String(res.details.tierFallbackWarning), /fast/);
      assert.match(String(res.details.tierFallbackWarning), /openai\/gpt-5/);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
    }
  });
});

describe("/roles command", () => {
  function setupRolesHarness() {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-roles-agent-");
    const cwd = makeTempDir("herdr-roles-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-roles";

    const commands = new Map<string, { handler: Function; getArgumentCompletions?: Function }>();
    const mockPi = {
      registerFlag: () => {},
      registerCommand: (name: string, cmd: { handler: Function; getArgumentCompletions?: Function }) => {
        commands.set(name, cmd);
      },
      registerTool: () => {},
      on: () => {},
      getThinkingLevel: () => "medium",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    };

    herdrOrchestrator(mockPi as never);

    const notifications: Array<{ msg: string; level: string }> = [];
    const makeCtx = (overrides: {
      selectQueue?: Array<string | undefined>;
      inputQueue?: Array<string | undefined>;
      confirmQueue?: boolean[];
      hasUI?: boolean;
      scopedModels?: Array<{ model: { provider: string; id: string } }>;
      availableModels?: Array<{ provider: string; id: string }>;
    } = {}) => {
      const selectQueue = [...(overrides.selectQueue ?? [])];
      const inputQueue = [...(overrides.inputQueue ?? [])];
      const confirmQueue = [...(overrides.confirmQueue ?? [])];
      return {
        cwd,
        hasUI: overrides.hasUI ?? true,
        model: { provider: "google", id: "gemini-2.5-pro" },
        scopedModels: overrides.scopedModels ?? [],
        modelRegistry: {
          getAvailable: () => overrides.availableModels ?? [],
        },
        ui: {
          setStatus: () => {},
          notify: (msg: string, level = "info") => notifications.push({ msg, level }),
          select: async (_title: string, _opts: string[]) => selectQueue.shift(),
          input: async (_title: string, _ph?: string) => inputQueue.shift(),
          confirm: async (_title: string, _msg: string) => confirmQueue.shift() ?? false,
        },
      };
    };

    return {
      rolesCmd: commands.get("roles")!,
      agentDir,
      cwd,
      notifications,
      makeCtx,
      cleanup: () => {
        if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
        if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
        else process.env.HC_TERMINAL_ID = prevHcId;
      },
    };
  }

  it("supports list, show, add, edit, remove, reset, tiers, init and autocompletions", async () => {
    const h = setupRolesHarness();
    try {
      // list (default)
      await h.rolesCmd.handler("", h.makeCtx());
      assert.match(h.notifications.at(-1)!.msg, /implementer \[builtin\]/);
      assert.match(h.notifications.at(-1)!.msg, /scout \[builtin\]/);
      assert.match(h.notifications.at(-1)!.msg, /reviewer \[builtin\]/);
      assert.match(h.notifications.at(-1)!.msg, /inherit -> google\/gemini-2\.5-pro:medium/);

      // show
      await h.rolesCmd.handler("show scout", h.makeCtx());
      assert.match(h.notifications.at(-1)!.msg, /角色: scout \[builtin\]/);
      assert.match(h.notifications.at(-1)!.msg, /maxTurnsHint: 12/);

      // add custom role interactively
      const globalPath = getConfigFilePath(h.cwd, "global");
      await h.rolesCmd.handler(
        "add",
        h.makeCtx({
          selectQueue: [
            `全局 (${globalPath})`,
            "inherit（跟随当前主会话模型）",
            "high",
            "只读 (writable: false)",
            "可并行多开 (singleton: false)",
            "split",
            "只读工具集 (read, grep, find, ls, bash)",
          ],
          inputQueue: ["researcher", "深度调研", "research", "15"],
        }),
      );
      const afterAdd = loadHarnessConfig(h.cwd);
      assert.ok(afterAdd.roles.researcher);
      assert.equal(afterAdd.roles.researcher.tier, "inherit");
      assert.equal(afterAdd.roles.researcher.thinking, "high");
      assert.equal(afterAdd.roles.researcher.maxTurnsHint, 15);
      assert.equal(afterAdd.roles.researcher.terminal, "research");

      // edit custom role (change maxTurnsHint to empty/null and save)
      await h.rolesCmd.handler(
        "edit researcher",
        h.makeCtx({
          selectQueue: [
            `全局 (${globalPath})`,
            "轮次预算 (maxTurnsHint): 15",
            "保存并写入配置",
          ],
          inputQueue: [""],
        }),
      );
      const afterEdit = loadHarnessConfig(h.cwd).roles.researcher;
      assert.equal(afterEdit.maxTurnsHint, undefined);
      assert.equal(readRawHarnessFile(globalPath).roles?.researcher?.maxTurnsHint, null);
      assert.equal(afterEdit.tier, "inherit");
      assert.equal(afterEdit.thinking, "high");
      assert.equal(afterEdit.terminal, "research");
      assert.equal(afterEdit.placement, "split");
      assert.equal(afterEdit.writable, false);
      assert.equal(afterEdit.singleton, false);
      assert.equal(afterEdit.description, "深度调研");
      assert.deepEqual(afterEdit.tools, ["read", "grep", "find", "ls", "bash"]);

      // completions check
      const firstToken = getRolesArgumentCompletions("re", h.cwd);
      assert.deepEqual(
        firstToken?.map((i) => i.value),
        ["remove", "reset"],
      );
      const editComp = getRolesArgumentCompletions("edit res", h.cwd);
      assert.deepEqual(editComp, [{ value: "edit researcher", label: "researcher" }]);
      const resetComp = getRolesArgumentCompletions("reset res", h.cwd);
      assert.deepEqual(resetComp, [{ value: "reset researcher", label: "researcher" }]);
      const initComp = getRolesArgumentCompletions("init p", h.cwd);
      assert.deepEqual(initComp, [{ value: "init project", label: "project" }]);

      // remove custom role
      await h.rolesCmd.handler(
        "remove researcher",
        h.makeCtx({
          selectQueue: [`全局 (${globalPath})`],
          confirmQueue: [true],
        }),
      );
      assert.equal(loadHarnessConfig(h.cwd).roles.researcher, undefined);

      // remove builtin role masks it, then reset restores it
      await h.rolesCmd.handler(
        "remove scout",
        h.makeCtx({
          selectQueue: [`全局 (${globalPath})`],
          confirmQueue: [true],
        }),
      );
      assert.deepEqual(loadHarnessConfigWithSources(h.cwd).disabledBuiltinRoles, ["scout"]);
      await h.rolesCmd.handler("", h.makeCtx());
      assert.match(h.notifications.at(-1)!.msg, /已屏蔽内置角色: scout/);

      await h.rolesCmd.handler("reset scout", h.makeCtx());
      assert.ok(loadHarnessConfig(h.cwd).roles.scout);

      // tiers: add a tier via scopedModels, then delete it
      await h.rolesCmd.handler(
        "tiers",
        h.makeCtx({
          scopedModels: [{ model: { provider: "anthropic", id: "claude-sonnet-4-6" } }],
          availableModels: [
            { provider: "anthropic", id: "claude-sonnet-4-6" },
            { provider: "google", id: "gemini-2.5-flash" },
          ],
          selectQueue: [
            "新增 / 修改档位",
            "plan",
            "anthropic/claude-sonnet-4-6",
            "medium",
            `全局 (${globalPath})`,
            "删除档位",
            "plan",
            `全局 (${globalPath})`,
            "退出",
          ],
          confirmQueue: [true],
        }),
      );
      assert.equal(loadHarnessConfig(h.cwd).tiers.plan, undefined);

      // init project using show-all toggle + skip + copy builtin
      const projectPath = getConfigFilePath(h.cwd, "project");
      await h.rolesCmd.handler(
        "init project",
        h.makeCtx({
          scopedModels: [{ model: { provider: "google", id: "gemini-2.5-pro" } }],
          availableModels: [
            { provider: "google", id: "gemini-2.5-pro" },
            { provider: "google", id: "gemini-2.5-flash" },
          ],
          selectQueue: [
            "跳过（未配置时继承主会话模型）", // deep
            "google/gemini-2.5-pro", // plan
            "medium",
            "显示全部可用模型", // fast
            "google/gemini-2.5-flash",
            "low",
            "跳过（未配置时继承主会话模型）", // lite
            "将内置角色拷贝到配置以便自定义",
          ],
        }),
      );
      const projRaw = readRawHarnessFile(projectPath);
      assert.deepEqual(projRaw.tiers?.plan, {
        provider: "google",
        model: "gemini-2.5-pro",
        thinking: "medium",
      });
      assert.deepEqual(projRaw.tiers?.fast, {
        provider: "google",
        model: "gemini-2.5-flash",
        thinking: "low",
      });
      assert.equal(projRaw.tiers?.deep, undefined);
      assert.ok(projRaw.roles?.implementer);
      assert.ok(projRaw.roles?.scout);
      assert.ok(projRaw.roles?.reviewer);
    } finally {
      h.cleanup();
    }
  });

  it("preserves fields across sequential /roles edit calls, supports prompt editing, guards nonexistent remove, and blocks env tier delete", async () => {
    const h = setupRolesHarness();
    const prevEnvTier = process.env.PI_HARNESS_TIER_TURBO;
    try {
      const globalPath = getConfigFilePath(h.cwd, "global");

      // Sequential edits on builtin role scout preserve both changes
      await h.rolesCmd.handler(
        "edit scout",
        h.makeCtx({
          selectQueue: [
            `全局 (${globalPath})`,
            "轮次预算 (maxTurnsHint): 12",
            "保存并写入配置",
          ],
          inputQueue: ["24"],
        }),
      );
      await h.rolesCmd.handler(
        "edit scout",
        h.makeCtx({
          selectQueue: [
            `全局 (${globalPath})`,
            "提示词文件 (prompt): (无)",
            "保存并写入配置",
          ],
          inputQueue: ["prompts/scout.md"],
        }),
      );
      const scoutRawAfterSet = readRawHarnessFile(globalPath).roles?.scout;
      assert.equal(scoutRawAfterSet?.maxTurnsHint, 24);
      assert.equal(scoutRawAfterSet?.prompt, "prompts/scout.md");
      assert.equal(loadHarnessConfig(h.cwd).roles.scout.maxTurnsHint, 24);
      assert.equal(loadHarnessConfig(h.cwd).roles.scout.prompt, "prompts/scout.md");

      // Clearing prompt writes explicit null while retaining maxTurnsHint
      await h.rolesCmd.handler(
        "edit scout",
        h.makeCtx({
          selectQueue: [
            `全局 (${globalPath})`,
            "提示词文件 (prompt): prompts/scout.md",
            "保存并写入配置",
          ],
          inputQueue: [""],
        }),
      );
      const scoutRawAfterClear = readRawHarnessFile(globalPath).roles?.scout;
      assert.equal(scoutRawAfterClear?.maxTurnsHint, 24);
      assert.equal(scoutRawAfterClear?.prompt, null);
      assert.equal(loadHarnessConfig(h.cwd).roles.scout.prompt, undefined);

      // /roles remove nonexistent should NOT prompt pickScope or confirm
      let selectCalls = 0;
      let confirmCalls = 0;
      await h.rolesCmd.handler("remove nonexistent", {
        cwd: h.cwd,
        hasUI: true,
        model: { provider: "google", id: "gemini-2.5-pro" },
        scopedModels: [],
        modelRegistry: { getAvailable: () => [] },
        ui: {
          setStatus: () => {},
          notify: (msg: string, level = "info") => h.notifications.push({ msg, level }),
          select: async () => {
            selectCalls += 1;
            return undefined;
          },
          input: async () => undefined,
          confirm: async () => {
            confirmCalls += 1;
            return true;
          },
        },
      });
      assert.equal(selectCalls, 0);
      assert.equal(confirmCalls, 0);
      assert.match(h.notifications.at(-1)!.msg, /未找到角色 "nonexistent"/);

      // /roles tiers deleting an env-sourced tier warns clearly without prompting scope/confirm
      process.env.PI_HARNESS_TIER_TURBO = "openai/gpt-5:low";
      let envTierConfirmCalls = 0;
      const tierSelects = ["删除档位", "turbo", "退出"];
      await h.rolesCmd.handler("tiers", {
        cwd: h.cwd,
        hasUI: true,
        model: { provider: "google", id: "gemini-2.5-pro" },
        scopedModels: [],
        modelRegistry: { getAvailable: () => [] },
        ui: {
          setStatus: () => {},
          notify: (msg: string, level = "info") => h.notifications.push({ msg, level }),
          select: async () => tierSelects.shift(),
          input: async () => undefined,
          confirm: async () => {
            envTierConfirmCalls += 1;
            return true;
          },
        },
      });
      assert.equal(envTierConfirmCalls, 0);
      const envWarn = h.notifications.find((n) => n.msg.includes("PI_HARNESS_TIER_TURBO"));
      assert.ok(envWarn, "expected env var warning notification");
      assert.equal(envWarn.level, "warning");
      assert.doesNotMatch(envWarn.msg, /已移除/);
      assert.equal(readRawHarnessFile(globalPath).tiers?.turbo, undefined);
    } finally {
      if (prevEnvTier === undefined) delete process.env.PI_HARNESS_TIER_TURBO;
      else process.env.PI_HARNESS_TIER_TURBO = prevEnvTier;
      h.cleanup();
    }
  });
});

describe("buildDispatchPayload", () => {
  function makeConfig(taskDir: string, taskFileThreshold = 2500, taskFileLineThreshold = 40) {
    return {
      commands: {},
      layout: {
        maxStackPanes: 3,
        taskFileThreshold,
        taskFileLineThreshold,
        defaultWaitTimeout: 600,
        autoCloseOnDone: true,
        taskDir,
      },
      tiers: {},
      roles: {},
    };
  }

  it("inlines tasks within char and line thresholds and appends hints", () => {
    const cwd = makeTempDir("herdr-payload-");
    const cfg = makeConfig(path.join(cwd, "tasks"), 2500, 40);

    const res = buildDispatchPayload(cwd, cfg, "scout", "scout", "t1", "查找符号定义", 12);
    assert.equal(res.taskFile, null);
    assert.match(res.messageToSend, /查找符号定义/);
    assert.match(res.messageToSend, /预算约束：请聚焦核心目标，尽量在 12 轮工具调用内收口并回报，避免无关全量扫描。/);
    assert.match(res.messageToSend, /调用 `herdr_report` 工具/);
    assert.ok(!res.messageToSend.includes('hc send t1 -- "<精炼摘要>"'));
  });

  it("deduplicates budget hint and report/hc send hint when already present", () => {
    const cwd = makeTempDir("herdr-payload-dedup-");
    const cfg = makeConfig(path.join(cwd, "tasks"), 2500, 40);
    const raw = "请分析并在 8 轮工具调用内收口。\n完成后用 hc send t1 汇报。";

    const res = buildDispatchPayload(cwd, cfg, "review", "reviewer", "t1", raw, 12);
    assert.equal(res.taskFile, null);
    assert.equal(res.messageToSend, raw);

    const rawReport = "请分析并在 8 轮工具调用内收口。\n完成后调用 herdr_report 汇报。";
    const resReport = buildDispatchPayload(cwd, cfg, "review", "reviewer", "t1", rawReport, 12);
    assert.equal(resReport.taskFile, null);
    assert.equal(resReport.messageToSend, rawReport);
  });

  it("stages task to Markdown file when exceeding char threshold or line threshold", () => {
    const cwd = makeTempDir("herdr-payload-stage-");
    const cfgChar = makeConfig(path.join(cwd, "tasks-char"), 120, 40);
    const longTask = "A".repeat(130);
    const charRes = buildDispatchPayload(cwd, cfgChar, "impl", "implementer", "t1", longTask);
    assert.ok(charRes.taskFile !== null);
    assert.ok(fs.existsSync(charRes.taskFile!));
    assert.match(charRes.messageToSend, /请先用 read 工具完整读取任务单/);
    assert.match(charRes.messageToSend, /调用 `herdr_report` 工具/);

    const cfgLine = makeConfig(path.join(cwd, "tasks-line"), 2500, 40);
    const manyLines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const lineRes = buildDispatchPayload(cwd, cfgLine, "impl", "implementer", "t1", manyLines);
    // 40 lines + blank line + hc send hint => 42 lines > 40
    assert.ok(lineRes.taskFile !== null);
    assert.ok(fs.existsSync(lineRes.taskFile!));
    assert.match(fs.readFileSync(lineRes.taskFile!, "utf8"), /line 40/);

    const inlineLines = Array.from({ length: 15 }, (_, i) => `row ${i + 1}`).join("\n");
    const inlineRes = buildDispatchPayload(cwd, cfgLine, "impl", "implementer", "t1", inlineLines);
    assert.equal(inlineRes.taskFile, null);
  });
});

describe("listChildTerminals and readTerminalOutput", () => {
  it("uses --label orchestrator.parent filter and makes zero hc get calls when empty", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        throw new Error(`Unexpected call: ${cmd} ${args.join(" ")}`);
      },
    };

    const result = await listChildTerminals(mockPi as never, "parent-1", false);
    assert.deepEqual(result, []);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      cmd: "hc",
      args: ["ls", "--label", "orchestrator.parent=parent-1", "--json"],
    });
  });

  it("includes --all when requested and verifies parent/label on returned details", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: [{ address: "parent-1" }, { address: "c1" }, { address: "c2" }],
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "c1") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "c1",
              name: "review",
              state: "live",
              status: "done",
              turn: 2,
              labels: { "orchestrator.parent": "parent-1" },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "c2") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "c2",
              name: "foreign",
              state: "live",
              labels: { "orchestrator.parent": "other" },
            }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    };

    const result = await listChildTerminals(mockPi as never, "parent-1", true);
    assert.equal(result.length, 1);
    assert.equal(result[0].address, "c1");
    assert.deepEqual(calls[0].args, [
      "ls",
      "--label",
      "orchestrator.parent=parent-1",
      "--all",
      "--json",
    ]);
  });

  it("reads terminal output and returns null on empty or failure", async () => {
    const mockPi = {
      exec: async (_cmd: string, args: string[]) => {
        if (args[1] === "t-ok") return { code: 0, stdout: "  final summary  \n", stderr: "" };
        if (args[1] === "t-empty") return { code: 0, stdout: "   \n", stderr: "" };
        return { code: 1, stdout: "err", stderr: "failed" };
      },
    };

    assert.equal(await readTerminalOutput(mockPi as never, "t-ok", 80), "final summary");
    assert.equal(await readTerminalOutput(mockPi as never, "t-empty", 80), null);
    assert.equal(await readTerminalOutput(mockPi as never, "t-fail", 80), null);
  });
});

describe("herdr_dispatch wait: true path", () => {
  function setupExtensionHarness(
    cwd: string,
    execHandler: (cmd: string, args: string[], opts?: { signal?: AbortSignal }) => Promise<{ code: number; stdout: string; stderr: string }>,
    opts?: {
      deferredReapDelaysMs?: readonly number[];
      harnessOverride?: Record<string, unknown>;
    },
  ) {
    const events = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
    let dispatchTool: { execute: Function; promptGuidelines: string[] } | undefined;

    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
        const list = events.get(name) ?? [];
        list.push(fn);
        events.set(name, list);
      },
      registerTool: (tool: { name: string; execute: Function; promptGuidelines: string[] }) => {
        if (tool.name === "herdr_dispatch") dispatchTool = tool;
      },
      exec: execHandler,
    };

    const statusCalls: Array<string | undefined> = [];
    const ctx = {
      cwd,
      hasUI: true,
      ui: {
        setStatus: (_k: string, text: string | undefined) => statusCalls.push(text),
        notify: () => {},
        select: async () => undefined,
      },
    };

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-ext-agent-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-1";
    const defaultHarness = {
      layout: {
        maxStackPanes: 3,
        taskFileThreshold: 2500,
        taskFileLineThreshold: 40,
        defaultWaitTimeout: 600,
        autoCloseOnDone: true,
      },
      tiers: {
        plan: { provider: "mock", model: "mock-plan", thinking: "medium" },
      },
      roles: {
        reviewer: {
          tier: "plan",
          terminal: "review",
          placement: "bg",
          writable: false,
          singleton: true,
          maxTurnsHint: 12,
        },
        scout: {
          tier: "plan",
          terminal: "scout",
          placement: "bg",
          writable: false,
          singleton: false,
          maxTurnsHint: 12,
        },
      },
    };
    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify(opts?.harnessOverride ?? defaultHarness),
      "utf8",
    );

    herdrOrchestrator(
      mockPi as never,
      opts?.deferredReapDelaysMs !== undefined
        ? { deferredReapDelaysMs: opts.deferredReapDelaysMs }
        : undefined,
    );

    return {
      dispatchTool: dispatchTool!,
      events,
      ctx,
      statusCalls,
      cleanup: () => {
        for (const fn of events.get("session_shutdown") ?? []) {
          fn({}, ctx);
        }
        if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
        if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
        else process.env.HC_TERMINAL_ID = prevHcId;
      },
    };
  }

  it("handles reason=message with auto-reap and no hc read", async () => {
    const cwd = makeTempDir("herdr-ext-msg-");
    const calls: string[] = [];
    let childExists = false;
    let reaped = false;

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      const sig = `${cmd} ${args.join(" ")}`;
      calls.push(sig);
      if (cmd === "hc" && args[0] === "get" && args[1] === "review") {
        return { code: 1, stdout: "", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "run") {
        childExists = true;
        return { code: 0, stdout: JSON.stringify({ address: "child-1" }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
        return { code: 0, stdout: "ready", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "send") {
        return { code: 0, stdout: "sent", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
        return { code: 0, stdout: JSON.stringify({ reason: "message", from: "child-1" }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({ terminals: childExists && !reaped ? [{ address: "child-1" }] : [] }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "get" && args[1] === "child-1") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-1",
            name: "review",
            state: "live",
            status: "done",
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr-app" && args[0] === "ls") {
        return { code: 1, stdout: "", stderr: "" };
      }
      if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
        reaped = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    try {
      const result = await h.dispatchTool.execute(
        "call-1",
        { role: "reviewer", task: "review CL 123", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(result.details.status, "completed");
      assert.equal(result.details.reportDeliveredViaHcSend, true);
      assert.equal(result.details.tailOutput, undefined);
      assert.ok(calls.some((c) => c === "hc rm child-1"));
      assert.ok(!calls.some((c) => c.startsWith("hc read ")));
      assert.ok(calls.some((c) => c.startsWith("hc send child-1 -- ") && c.includes("12 轮工具调用内收口")));
    } finally {
      h.cleanup();
    }
  });

  it("captures tailOutput via hc read when reason=done without hc send", async () => {
    const cwd = makeTempDir("herdr-ext-done-");
    const calls: string[] = [];
    let reaped = false;

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "hc" && args[0] === "get" && args[1] === "review") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-2",
            name: "review",
            state: "live",
            status: "idle",
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "send") return { code: 0, stdout: "", stderr: "" };
      if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
        return { code: 0, stdout: JSON.stringify({ reason: "done" }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "read") {
        return { code: 0, stdout: "Final screen conclusion", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({ terminals: !reaped ? [{ address: "child-2" }] : [] }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "get" && args[1] === "child-2") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-2",
            name: "review",
            state: "live",
            status: "done",
            turn: 2,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr-app" && args[0] === "ls") return { code: 1, stdout: "", stderr: "" };
      if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
        reaped = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    try {
      const result = await h.dispatchTool.execute(
        "call-2",
        { role: "reviewer", task: "review CL 456", reuse: true, wait: true, waitTimeout: 120 },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(result.details.status, "completed");
      assert.equal(result.details.reused, true);
      assert.equal(result.details.reportDeliveredViaHcSend, false);
      assert.equal(result.details.tailOutput, "Final screen conclusion");
      assert.ok(calls.includes("hc read child-2 --lines 120"));
      assert.ok(calls.includes("hc wait child-2 --timeout 120 --json"));
      assert.ok(calls.includes("hc rm child-2"));
    } finally {
      h.cleanup();
    }
  });

  it("gracefully degrades on abort signal without killing the child terminal", async () => {
    const cwd = makeTempDir("herdr-ext-abort-");
    const calls: string[] = [];
    const controller = new AbortController();

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "hc" && args[0] === "get" && args[1] === "review") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-3",
            name: "review",
            state: "live",
            status: "idle",
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "send") return { code: 0, stdout: "", stderr: "" };
      if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
        controller.abort();
        throw new Error("aborted");
      }
      if (cmd === "hc" && args[0] === "ls") {
        return { code: 0, stdout: JSON.stringify({ terminals: [{ address: "child-3" }] }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "get" && args[1] === "child-3") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-3",
            name: "review",
            state: "live",
            status: "working",
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    try {
      const result = await h.dispatchTool.execute(
        "call-3",
        { role: "reviewer", task: "review CL 789", wait: true },
        controller.signal,
        undefined,
        h.ctx,
      );
      assert.equal(result.details.status, "aborted");
      assert.equal(result.details.waitResult.reason, "aborted");
      assert.match(String(result.details.waitResult.note), /may still be running/);
      assert.ok(!calls.some((c) => c.startsWith("hc kill ") || c.startsWith("hc rm ")));
    } finally {
      h.cleanup();
    }
  });

  it("skips turn_end polling when no children are known", async () => {
    const cwd = makeTempDir("herdr-ext-idle-");
    const calls: string[] = [];

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
    });

    try {
      const sessionStart = h.events.get("session_start") ?? [];
      for (const fn of sessionStart) await fn({}, h.ctx);
      assert.equal(calls.length, 1);

      calls.length = 0;
      const turnEnd = h.events.get("turn_end") ?? [];
      for (const fn of turnEnd) await fn({}, h.ctx);
      assert.equal(calls.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it("falls back to fixed terminal name with warning when custom name is passed to singleton role", async () => {
    const cwd = makeTempDir("herdr-ext-singleton-");
    const calls: string[] = [];
    let reaped = false;

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "hc" && args[0] === "get" && args[1] === "review") {
        return { code: 1, stdout: "", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "run") {
        return { code: 0, stdout: JSON.stringify({ address: "child-s" }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
        return { code: 0, stdout: "ready", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "send") {
        return { code: 0, stdout: "sent", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
        return { code: 0, stdout: JSON.stringify({ reason: "message", from: "child-s" }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "ls") {
        return { code: 0, stdout: JSON.stringify({ terminals: !reaped ? [{ address: "child-s" }] : [] }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "get" && args[1] === "child-s") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-s",
            name: "review",
            state: "live",
            status: "done",
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr-app" && args[0] === "ls") return { code: 1, stdout: "", stderr: "" };
      if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
        reaped = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    try {
      const result = await h.dispatchTool.execute(
        "call-singleton",
        { role: "reviewer", name: "custom-review", task: "review CL 999", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(result.details.status, "completed");
      assert.equal(result.details.terminal, "review");
      assert.match(String(result.details.nameIgnoredWarning), /singleton: true/);
      assert.match(String(result.details.nameIgnoredWarning), /custom-review/);
      assert.ok(calls.some((c) => c.startsWith("hc send child-s -- ")));
    } finally {
      h.cleanup();
    }
  });

  it("supports parallel workers batch with auto-numbering and out-of-order message convergence", async () => {
    const cwd = makeTempDir("herdr-ext-batch-");
    const calls: string[] = [];
    const alive = new Set<string>();
    const waitCallCount = { n: 0 };
    const statusByAddr = new Map<string, string>();

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "hc" && args[0] === "get" && (args[1] === "scout-1" || args[1] === "scout-2")) {
        return { code: 1, stdout: "", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "run") {
        const nameIdx = args.indexOf("--name");
        const name = nameIdx >= 0 ? args[nameIdx + 1] : "";
        const addr = name === "scout-1" ? "c1" : "c2";
        alive.add(addr);
        statusByAddr.set(addr, "working");
        return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
        return { code: 0, stdout: "ready", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "send") {
        return { code: 0, stdout: "sent", stderr: "" };
      }
      if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
        waitCallCount.n += 1;
        if (waitCallCount.n === 1) {
          // Waiting on c1, but c2 reports first!
          assert.equal(args[1], "c1");
          statusByAddr.set("c2", "done");
          return { code: 0, stdout: JSON.stringify({ reason: "message", from: "c2" }), stderr: "" };
        }
        // Second wait continues waiting on c1 and receives c1's report
        assert.equal(args[1], "c1");
        statusByAddr.set("c1", "done");
        return { code: 0, stdout: JSON.stringify({ reason: "message", from: "c1" }), stderr: "" };
      }
      if (cmd === "hc" && args[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({ terminals: Array.from(alive).map((address) => ({ address })) }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "get" && (args[1] === "c1" || args[1] === "c2")) {
        const addr = args[1];
        return {
          code: 0,
          stdout: JSON.stringify({
            address: addr,
            name: addr === "c1" ? "scout-1" : "scout-2",
            state: "live",
            status: statusByAddr.get(addr) ?? "done",
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr-app" && args[0] === "ls") return { code: 1, stdout: "", stderr: "" };
      if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
        alive.delete(args[1]);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    try {
      const result = await h.dispatchTool.execute(
        "call-batch",
        {
          workers: [
            { role: "scout", task: "investigate A" },
            { role: "scout", task: "investigate B" },
          ],
        },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(result.details.status, "completed");
      assert.equal(result.details.workers.length, 2);
      assert.equal(result.details.workers[0].terminal, "scout-1");
      assert.equal(result.details.workers[1].terminal, "scout-2");
      assert.equal(result.details.workers[0].reportDeliveredViaHcSend, true);
      assert.equal(result.details.workers[1].reportDeliveredViaHcSend, true);
      assert.equal(waitCallCount.n, 2);
      assert.ok(calls.some((c) => c.startsWith("hc send c1 -- ")));
      assert.ok(calls.some((c) => c.startsWith("hc send c2 -- ")));

      await assert.rejects(
        () =>
          h.dispatchTool.execute(
            "call-dup-singleton",
            {
              workers: [
                { role: "reviewer", task: "a" },
                { role: "reviewer", task: "b" },
              ],
            },
            undefined,
            undefined,
            h.ctx,
          ),
        /单例角色/,
      );
    } finally {
      h.cleanup();
    }
  });

  it("does not skip turn_end reap when live children remain after hc wait", async () => {
    const cwd = makeTempDir("herdr-ext-reap-");
    const calls: string[] = [];
    let childStatus = "working";
    let childExists = true;

    const h = setupExtensionHarness(cwd, async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "hc" && args[0] === "ls") {
        return {
          code: 0,
          stdout: JSON.stringify({ terminals: childExists ? [{ address: "child-r" }] : [] }),
          stderr: "",
        };
      }
      if (cmd === "hc" && args[0] === "get" && args[1] === "child-r") {
        return {
          code: 0,
          stdout: JSON.stringify({
            address: "child-r",
            name: "review",
            state: "live",
            status: childStatus,
            turn: 1,
            labels: { "orchestrator.parent": "parent-1" },
          }),
          stderr: "",
        };
      }
      if (cmd === "herdr-app" && args[0] === "ls") return { code: 1, stdout: "", stderr: "" };
      if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
        childExists = false;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    });

    try {
      // Simulate session_start discovering 1 active child
      for (const fn of h.events.get("session_start") ?? []) await fn({}, h.ctx);
      for (const fn of h.events.get("turn_start") ?? []) await fn({}, h.ctx);

      // hc wait finishes while child is still wrapping up (working)
      for (const fn of h.events.get("tool_result") ?? []) {
        await fn({ toolName: "bash", input: { command: "hc wait child-r" } }, h.ctx);
      }
      assert.ok(!calls.some((c) => c === "hc rm child-r"));

      // Child transitions to done before turn_end; turn_end MUST NOT skip reaping
      childStatus = "done";
      for (const fn of h.events.get("turn_end") ?? []) await fn({}, h.ctx);
      assert.ok(calls.some((c) => c === "hc rm child-r"));
    } finally {
      h.cleanup();
    }
  });

  it("reaps wrapping-up child via deferred background reaper after hc send and clears footer", async () => {
    const cwd = makeTempDir("herdr-ext-deferred-");
    const calls: string[] = [];
    let childAlive = false;
    let childStatus = "working";
    let childTurn = 0;

    const h = setupExtensionHarness(
      cwd,
      async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "get" && args[1] === "review") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          childAlive = true;
          return { code: 0, stdout: JSON.stringify({ address: "child-wrap" }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
          return { code: 0, stdout: "ready", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          return { code: 0, stdout: "sent", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
          // hc send wakes hc wait early while child is still streaming its closing sentence!
          return {
            code: 0,
            stdout: JSON.stringify({
              reason: "message",
              from: "child-wrap",
              status: "working",
              turn: 0,
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: childAlive ? [{ address: "child-wrap" }] : [],
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "child-wrap") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "child-wrap",
              name: "review",
              state: "live",
              status: childStatus,
              turn: childTurn,
              labels: { "orchestrator.parent": "parent-1" },
            }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
          childAlive = false;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      { deferredReapDelaysMs: [20, 25, 30] },
    );

    try {
      const res = await h.dispatchTool.execute(
        "call-wrap",
        { role: "reviewer", task: "review diff", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(res.details.status, "completed");
      assert.equal(res.details.reportDeliveredViaHcSend, true);
      // Child is still working at return time, so it must NOT be killed mid-turn
      assert.equal(childAlive, true);
      assert.equal(h.statusCalls[h.statusCalls.length - 1], "hc[review:working]");

      // After first timer tick (~20ms), child finishes streaming closing output -> idle (turn: 1)
      await new Promise((r) => setTimeout(r, 25));
      childStatus = "idle";
      childTurn = 1;

      // Second timer tick reaps child-wrap and clears parent footer without any further parent turn
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(childAlive, false);
      assert.ok(calls.includes("hc kill child-wrap"));
      assert.ok(calls.includes("hc rm child-wrap"));
      assert.equal(h.statusCalls[h.statusCalls.length - 1], undefined);
    } finally {
      h.cleanup();
    }
  });

  it("reaps finished prior split worker before attaching next worker and updates pre-wait footer", async () => {
    const cwd = makeTempDir("herdr-ext-seq-");
    const calls: string[] = [];
    const livePanes = new Map<string, string>([["parent-1", "p-parent"]]);
    const termState = new Map<
      string,
      { name: string; status: string; turn: number; writable: string }
    >();
    let footerDuringImplWait: string | undefined;

    const h = setupExtensionHarness(
      cwd,
      async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          for (const [addr, info] of termState.entries()) {
            if (addr === target || info.name === target) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  address: addr,
                  name: info.name,
                  state: "live",
                  status: info.status,
                  turn: info.turn,
                  labels: { "orchestrator.parent": "parent-1", writable: info.writable },
                }),
                stderr: "",
              };
            }
          }
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          const nameIdx = args.indexOf("--name");
          const name = nameIdx >= 0 ? args[nameIdx + 1] : "worker";
          const addr = name === "review" ? "t-review" : "t-impl";
          termState.set(addr, {
            name,
            status: "working",
            turn: 0,
            writable: name === "impl" ? "true" : "false",
          });
          return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "label") {
          const addr = args[1];
          livePanes.set(addr, `p-${addr}`);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terminals = Array.from(livePanes.entries()).map(([terminal, pane]) => ({
            terminal,
            pane,
          }));
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [{ id: "sp1", active: true, tabs: [{ id: "tb1", active: true, terminals }] }],
            }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp1", tab: "tb1", focused_pane: "p-parent" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
          return { code: 0, stdout: "ready", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          return { code: 0, stdout: "sent", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
          const addr = args[1];
          if (addr === "t-review") {
            // Wake early via hc send while review is still working
            return {
              code: 0,
              stdout: JSON.stringify({ reason: "message", from: "t-review" }),
              stderr: "",
            };
          }
          // Capture parent footer while waiting on t-impl!
          footerDuringImplWait = h.statusCalls[h.statusCalls.length - 1];
          termState.get("t-impl")!.status = "done";
          termState.get("t-impl")!.turn = 1;
          return {
            code: 0,
            stdout: JSON.stringify({ reason: "message", from: "t-impl" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: Array.from(termState.keys()).map((address) => ({ address })),
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "kill") {
          const addr = args[1];
          livePanes.delete(addr);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "rm") {
          const addr = args[1];
          termState.delete(addr);
          livePanes.delete(addr);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      {
        // Disable timer so we specifically verify synchronous pre-dispatch reap
        deferredReapDelaysMs: [],
        harnessOverride: {
          layout: {
            maxStackPanes: 3,
            taskFileThreshold: 2500,
            taskFileLineThreshold: 40,
            defaultWaitTimeout: 600,
            autoCloseOnDone: true,
          },
          tiers: {
            plan: { provider: "mock", model: "mock-plan", thinking: "medium" },
            fast: { provider: "mock", model: "mock-fast", thinking: "high" },
          },
          roles: {
            reviewer: {
              tier: "plan",
              terminal: "review",
              placement: "split",
              writable: false,
              singleton: true,
            },
            implementer: {
              tier: "fast",
              terminal: "impl",
              placement: "split",
              writable: true,
              singleton: true,
            },
          },
        },
      },
    );

    try {
      // Turn 1: reviewer wakes early via hc send while still working
      const revRes = await h.dispatchTool.execute(
        "call-rev",
        { role: "reviewer", task: "review", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(revRes.details.layout, "split:right");
      assert.ok(termState.has("t-review"));
      assert.equal(h.statusCalls[h.statusCalls.length - 1], "hc[review:working]");

      // While parent thinks, reviewer finishes its closing text and becomes idle (turn: 1)
      termState.get("t-review")!.status = "idle";
      termState.get("t-review")!.turn = 1;

      // Turn 2: parent dispatches implementer — must reap t-review BEFORE attaching t-impl
      const implRes = await h.dispatchTool.execute(
        "call-impl",
        { role: "implementer", task: "fix issues", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(implRes.details.layout, "split:right");
      assert.ok(!calls.some((c) => c.includes("terminal.keep")));
      assert.equal(footerDuringImplWait, "hc[impl:working]");
      assert.equal(termState.size, 0);
      assert.equal(h.statusCalls[h.statusCalls.length - 1], undefined);
    } finally {
      h.cleanup();
    }
  });

  it("reaps prior wrapping-up worker mid-wait without killing in-flight worker", async () => {
    const cwd = makeTempDir("herdr-ext-midwait-");
    const termState = new Map<string, { name: string; status: string; turn: number }>();
    let footerMidImplWait: string | undefined;

    const h = setupExtensionHarness(
      cwd,
      async (cmd, args) => {
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          for (const [addr, info] of termState.entries()) {
            if (addr === target || info.name === target) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  address: addr,
                  name: info.name,
                  state: "live",
                  status: info.status,
                  turn: info.turn,
                  labels: { "orchestrator.parent": "parent-1" },
                }),
                stderr: "",
              };
            }
          }
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          const nameIdx = args.indexOf("--name");
          const name = nameIdx >= 0 ? args[nameIdx + 1] : "worker";
          const addr = name === "review" ? "t-rev" : "t-imp";
          termState.set(addr, { name, status: "working", turn: 0 });
          return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
          return { code: 0, stdout: "ready", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          return { code: 0, stdout: "sent", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
          const addr = args[1];
          if (addr === "t-rev") {
            return {
              code: 0,
              stdout: JSON.stringify({ reason: "message", from: "t-rev" }),
              stderr: "",
            };
          }
          // While t-imp is blocked in hc wait, t-rev finishes wrapping up!
          await new Promise((r) => setTimeout(r, 15));
          termState.get("t-rev")!.status = "idle";
          termState.get("t-rev")!.turn = 1;
          await new Promise((r) => setTimeout(r, 55));
          footerMidImplWait = h.statusCalls[h.statusCalls.length - 1];
          assert.equal(termState.has("t-rev"), false);
          assert.equal(termState.has("t-imp"), true);

          termState.get("t-imp")!.status = "done";
          termState.get("t-imp")!.turn = 1;
          return {
            code: 0,
            stdout: JSON.stringify({ reason: "message", from: "t-imp" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: Array.from(termState.keys()).map((address) => ({ address })),
            }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "rm") {
          termState.delete(args[1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      {
        deferredReapDelaysMs: [20, 20, 20, 20],
        harnessOverride: {
          layout: {
            maxStackPanes: 3,
            taskFileThreshold: 2500,
            taskFileLineThreshold: 40,
            defaultWaitTimeout: 600,
            autoCloseOnDone: true,
          },
          tiers: {
            plan: { provider: "mock", model: "mock-plan", thinking: "medium" },
          },
          roles: {
            reviewer: {
              tier: "plan",
              terminal: "review",
              placement: "bg",
              writable: false,
              singleton: true,
            },
            implementer: {
              tier: "plan",
              terminal: "impl",
              placement: "bg",
              writable: true,
              singleton: true,
            },
          },
        },
      },
    );

    try {
      await h.dispatchTool.execute(
        "call-rev-mw",
        { role: "reviewer", task: "review", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      // Immediately start implementer while reviewer is STILL working
      await h.dispatchTool.execute(
        "call-imp-mw",
        { role: "implementer", task: "implement", wait: true },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(footerMidImplWait, "hc[impl:working]");
      assert.equal(termState.size, 0);
      assert.equal(h.statusCalls[h.statusCalls.length - 1], undefined);
    } finally {
      h.cleanup();
    }
  });
});

describe("stripShellDataPayloads", () => {
  it("strips data payloads while keeping command substitutions", () => {
    const sample = [
      "echo 'git commit -m fake'",
      'echo "hc run ignored $(git status)"',
      "cat <<'EOF'",
      "git push origin main",
      "EOF",
      "# hc run commented out",
      "git log -n 1",
    ].join("\n");

    const stripped = stripShellDataPayloads(sample);
    assert.ok(!stripped.includes("git commit"));
    assert.ok(!stripped.includes("git push"));
    assert.ok(!stripped.includes("commented out"));
    assert.ok(stripped.includes("$(git status"));
    assert.ok(stripped.includes("git log -n 1"));
  });
});

describe("attachSplitLayout", () => {
  function makeLayoutConfig(maxStackPanes = 3) {
    return {
      commands: {},
      layout: {
        maxStackPanes,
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

  function makeLsJson(
    spaceId: string,
    tabId: string,
    terminals: Array<{ terminal: string; pane: string }>,
  ): string {
    return JSON.stringify({
      spaces: [
        {
          id: spaceId,
          active: true,
          tabs: [
            {
              id: tabId,
              active: true,
              terminals,
            },
          ],
        },
      ],
    });
  }

  it("adopts first split worker via hc label, strips machine prefix, and avoids pane.focus", async () => {
    const calls: string[] = [];
    let adopted = false;
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [{ terminal: "parent-1", pane: "p-parent" }];
          if (adopted) terms.push({ terminal: "child-1", pane: "p-child-1" });
          return { code: 0, stdout: makeLsJson("vps/sp1", "vps/tb1", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "vps/sp1", tab: "vps/tb1", focused_pane: "p-parent" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "label") {
          adopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const layout = await attachSplitLayout(
      mockPi as never,
      makeLayoutConfig(),
      "parent-1",
      "child-1",
      "split",
      false,
    );
    assert.equal(layout, "split:right");
    assert.ok(calls.includes("hc label child-1 herdr.space=sp1 herdr.tab=tb1"));
    assert.ok(!calls.some((c) => c.includes("pane.focus")));
    assert.ok(!calls.some((c) => c.includes("terminal.keep")));
  });

  it("opens background tab via hc label with empty herdr.tab for placement=tab and stack-full fallback", async () => {
    // placement=tab
    const tabCalls: string[] = [];
    let tabAdopted = false;
    const tabMockPi = {
      exec: async (cmd: string, args: string[]) => {
        tabCalls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [{ terminal: "parent-1", pane: "p-parent" }];
          if (tabAdopted) terms.push({ terminal: "child-t", pane: "p-child-t" });
          return { code: 0, stdout: makeLsJson("vps/sp2", "tb2", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "vps/sp2", tab: "tb2", focused_pane: "p-parent" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "label") {
          tabAdopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const tabLayout = await attachSplitLayout(
      tabMockPi as never,
      makeLayoutConfig(),
      "parent-1",
      "child-t",
      "tab",
      false,
    );
    assert.equal(tabLayout, "tab");
    assert.ok(tabCalls.includes("hc label child-t herdr.space=sp2 herdr.tab="));
    assert.ok(!tabCalls.some((c) => c.includes("pane.focus")));

    // stack-full fallback (all existing sibling panes are writable + working so none can be reclaimed)
    const fullCalls: string[] = [];
    let fullAdopted = false;
    const fullMockPi = {
      exec: async (cmd: string, args: string[]) => {
        fullCalls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [
            { terminal: "parent-1", pane: "p-parent" },
            { terminal: "sib-1", pane: "p-sib-1" },
          ];
          if (fullAdopted) terms.push({ terminal: "child-full", pane: "p-child-full" });
          return { code: 0, stdout: makeLsJson("sp3", "tb3", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp3", tab: "tb3", focused_pane: "p-parent" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "sib-1") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "sib-1",
              state: "live",
              status: "working",
              labels: { "orchestrator.parent": "parent-1", writable: "true" },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "label") {
          fullAdopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const fullLayout = await attachSplitLayout(
      fullMockPi as never,
      makeLayoutConfig(1),
      "parent-1",
      "child-full",
      "split",
      false,
    );
    assert.equal(fullLayout, "tab(stack-full)");
    assert.ok(fullCalls.includes("hc label child-full herdr.space=sp3 herdr.tab="));
    assert.ok(!fullCalls.some((c) => c.includes("pane.focus")));
  });

  it("adopts second split worker without pane.focus when parent tab is inactive", async () => {
    const calls: string[] = [];
    let adopted = false;
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [
            { terminal: "parent-1", pane: "p-parent" },
            { terminal: "sib-1", pane: "p-sib-1" },
          ];
          if (adopted) terms.push({ terminal: "child-2", pane: "p-child-2" });
          return { code: 0, stdout: makeLsJson("sp1", "tb1", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp-other", tab: "tb-other", focused_pane: "p-other" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "label") {
          adopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const layout = await attachSplitLayout(
      mockPi as never,
      makeLayoutConfig(3),
      "parent-1",
      "child-2",
      "split",
      false,
    );
    assert.equal(layout, "split:adopt");
    assert.ok(calls.includes("hc label child-2 herdr.space=sp1 herdr.tab=tb1"));
    assert.ok(!calls.some((c) => c.includes("pane.focus")));
    assert.ok(!calls.some((c) => c.includes("terminal.keep")));
  });

  it("stacks down in active parent tab and restores focus only after new pane appears in herdr-app ls", async () => {
    const events: string[] = [];
    let lsCallsAfterKeep = 0;
    let keepCalled = false;

    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [
            { terminal: "parent-1", pane: "p-parent" },
            { terminal: "sib-1", pane: "p-sib-1" },
          ];
          if (keepCalled) {
            lsCallsAfterKeep += 1;
            if (lsCallsAfterKeep >= 2) {
              terms.push({ terminal: "child-2", pane: "p-child-2" });
              events.push("ls:child-visible");
            } else {
              events.push("ls:pending");
            }
          } else {
            events.push("ls:initial");
          }
          return { code: 0, stdout: makeLsJson("sp1", "tb1", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          events.push("status");
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp1", tab: "tb1", focused_pane: "p-parent" }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "do" && args[1] === "pane.focus") {
          events.push(`focus:${args[3]}`);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "do" && args[1] === "terminal.keep") {
          keepCalled = true;
          events.push(`keep:${args[5]}`);
          return { code: 0, stdout: JSON.stringify({ pending: true }), stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const layout = await attachSplitLayout(
      mockPi as never,
      makeLayoutConfig(3),
      "parent-1",
      "child-2",
      "split",
      false,
    );
    assert.equal(layout, "split:down");
    const anchorFocusIdx = events.indexOf("focus:p-sib-1");
    const keepIdx = events.indexOf("keep:down");
    const pendingIdx = events.indexOf("ls:pending");
    const visibleIdx = events.indexOf("ls:child-visible");
    const restoreFocusIdx = events.indexOf("focus:p-parent");
    assert.ok(anchorFocusIdx >= 0);
    assert.ok(keepIdx > anchorFocusIdx);
    assert.ok(pendingIdx > keepIdx);
    assert.ok(visibleIdx > pendingIdx);
    assert.ok(restoreFocusIdx > visibleIdx);
  });

  it("explicitly focuses child terminal when focusChild=true", async () => {
    const calls: string[] = [];
    let adopted = false;
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [{ terminal: "parent-1", pane: "p-parent" }];
          if (adopted) terms.push({ terminal: "child-f", pane: "p-child-f" });
          return { code: 0, stdout: makeLsJson("sp1", "tb1", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp-other", tab: "tb-other", focused_pane: "p-other" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "label") {
          adopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "child-f") {
          return {
            code: 0,
            stdout: JSON.stringify({ address: "child-f", state: "live" }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const layout = await attachSplitLayout(
      mockPi as never,
      makeLayoutConfig(),
      "parent-1",
      "child-f",
      "split",
      true,
    );
    assert.equal(layout, "split:right");
    assert.ok(calls.includes("herdr-app do pane.focus --terminal child-f"));
  });

  it("proactively reclaims finished sibling child panes below maxStackPanes while preserving excluded siblings", async () => {
    const calls: string[] = [];
    let sibAlive = true;
    let adopted = false;

    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "herdr-app" && args[0] === "ls") {
          const terms = [{ terminal: "parent-1", pane: "p-parent" }];
          if (sibAlive) terms.push({ terminal: "sib-done", pane: "p-sib-done" });
          if (adopted) terms.push({ terminal: "child-new", pane: "p-child-new" });
          return { code: 0, stdout: makeLsJson("sp1", "tb1", terms), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp1", tab: "tb1", focused_pane: "p-sib-done" }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "sib-done") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "sib-done",
              name: "review",
              state: "live",
              status: "idle",
              turn: 1,
              labels: { "orchestrator.parent": "parent-1" },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "kill" && args[1] === "sib-done") {
          sibAlive = false;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "do" && args[1] === "terminal.keep") {
          adopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "label") {
          adopted = true;
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    // When excluded (e.g., being reused concurrently), sib-done must NOT be killed
    const preservedLayout = await attachSplitLayout(
      mockPi as never,
      makeLayoutConfig(3),
      "parent-1",
      "child-new",
      "split",
      false,
      { excludeAddresses: new Set(["sib-done"]) },
    );
    assert.equal(preservedLayout, "split:down");
    assert.equal(sibAlive, true);
    assert.ok(!calls.includes("hc kill sib-done"));

    // Without exclusion and with autoCloseOnDone=true, sib-done is reclaimed and focus restores to p-parent
    adopted = false;
    calls.length = 0;
    const reclaimedLayout = await attachSplitLayout(
      mockPi as never,
      makeLayoutConfig(3),
      "parent-1",
      "child-new",
      "split",
      false,
    );
    assert.equal(reclaimedLayout, "split:right");
    assert.equal(sibAlive, false);
    assert.ok(calls.includes("hc kill sib-done"));
    assert.ok(calls.includes("hc rm sib-done"));
    assert.ok(calls.includes("herdr-app do pane.focus --pane p-parent"));
  });
});

describe("reapFinishedWorkers and closeWorkerTerminal", () => {
  it("uses hc kill + hc rm for live terminals and pane.close + hc rm for exited zombie panes", async () => {
    const liveCalls: string[] = [];
    const liveMockPi = {
      exec: async (cmd: string, args: string[]) => {
        liveCalls.push(`${cmd} ${args.join(" ")}`);
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await closeWorkerTerminal(
      liveMockPi as never,
      {
        address: "c-live",
        name: "live",
        parent: "parent-1",
        state: "live",
        agentStatus: "done",
        turn: 1,
        labels: {},
      },
      "p-live",
    );
    assert.deepEqual(liveCalls, ["hc kill c-live", "hc rm c-live"]);

    const deadCalls: string[] = [];
    const deadMockPi = {
      exec: async (cmd: string, args: string[]) => {
        deadCalls.push(`${cmd} ${args.join(" ")}`);
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    await closeWorkerTerminal(
      deadMockPi as never,
      {
        address: "c-dead",
        name: "dead",
        parent: "parent-1",
        state: "exited",
        agentStatus: "done",
        turn: 1,
        labels: {},
      },
      "p-dead",
    );
    assert.deepEqual(deadCalls, ["herdr-app do pane.close --pane p-dead", "hc rm c-dead"]);
  });

  it("does not call pane.focus when focus is in another tab/space or on parent pane", async () => {
    for (const focusedStatus of [
      { space: "sp-other", tab: "tb-other", focused_pane: "p-other" },
      { space: "sp1", tab: "tb1", focused_pane: "p-parent" },
    ]) {
      const calls: string[] = [];
      const mockPi = {
        exec: async (cmd: string, args: string[]) => {
          calls.push(`${cmd} ${args.join(" ")}`);
          if (cmd === "hc" && args[0] === "ls") {
            return {
              code: 0,
              stdout: JSON.stringify({ terminals: [{ address: "c1" }] }),
              stderr: "",
            };
          }
          if (cmd === "hc" && args[0] === "get" && args[1] === "c1") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: "c1",
                name: "review",
                state: "live",
                status: "done",
                turn: 1,
                labels: { "orchestrator.parent": "parent-1" },
              }),
              stderr: "",
            };
          }
          if (cmd === "herdr-app" && args[0] === "status") {
            return { code: 0, stdout: JSON.stringify(focusedStatus), stderr: "" };
          }
          if (cmd === "herdr-app" && args[0] === "ls") {
            return {
              code: 0,
              stdout: JSON.stringify({
                spaces: [
                  {
                    id: "sp1",
                    tabs: [
                      {
                        id: "tb1",
                        terminals: [
                          { terminal: "parent-1", pane: "p-parent" },
                          { terminal: "c1", pane: "p-c1" },
                        ],
                      },
                    ],
                  },
                ],
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };

      const reaped = await reapFinishedWorkers(mockPi as never, "parent-1", true);
      assert.deepEqual(reaped, ["review"]);
      assert.ok(calls.includes("hc kill c1"));
      assert.ok(calls.includes("hc rm c1"));
      assert.ok(!calls.some((c) => c.includes("pane.close")));
      assert.ok(!calls.some((c) => c.includes("pane.focus")));
    }
  });

  it("restores focus to parentPane only when focus was on a reaped child pane", async () => {
    const calls: string[] = [];
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({ terminals: [{ address: "c1" }] }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "c1") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "c1",
              name: "review",
              state: "live",
              status: "done",
              turn: 1,
              labels: { "orchestrator.parent": "parent-1" },
            }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return {
            code: 0,
            stdout: JSON.stringify({ space: "sp1", tab: "tb1", focused_pane: "p-c1" }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: "sp1",
                  tabs: [
                    {
                      id: "tb1",
                      terminals: [
                        { terminal: "parent-1", pane: "p-parent" },
                        { terminal: "c1", pane: "p-c1" },
                      ],
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const reaped = await reapFinishedWorkers(mockPi as never, "parent-1", true);
    assert.deepEqual(reaped, ["review"]);
    assert.ok(calls.includes("hc kill c1"));
    assert.ok(calls.includes("hc rm c1"));
    assert.ok(!calls.some((c) => c.includes("pane.close")));
    assert.ok(calls.includes("herdr-app do pane.focus --pane p-parent"));
  });

  it("respects excludeAddresses and minTurnByAddress for reused workers", async () => {
    assert.equal(
      isChildAutoReapable(
        {
          address: "c1",
          name: "impl",
          parent: "parent-1",
          state: "live",
          agentStatus: "idle",
          turn: 1,
          labels: {},
        },
        true,
        1,
      ),
      false,
    );
    assert.equal(
      isChildAutoReapable(
        {
          address: "c1",
          name: "impl",
          parent: "parent-1",
          state: "live",
          agentStatus: "idle",
          turn: 2,
          labels: {},
        },
        true,
        1,
      ),
      true,
    );

    let c1Turn = 1;
    let c1Killed = false;
    const mockPi = {
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({ terminals: [{ address: "c1" }] }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "c1") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "c1",
              name: "impl",
              state: "live",
              status: "idle",
              turn: c1Turn,
              labels: { "orchestrator.parent": "parent-1" },
            }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app") return { code: 1, stdout: "", stderr: "" };
        if (cmd === "hc" && args[0] === "kill" && args[1] === "c1") {
          c1Killed = true;
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    // Protected by minTurn=1 (reused worker hasn't finished turn 2 yet)
    const r1 = await reapFinishedWorkers(mockPi as never, "parent-1", true, {
      minTurnByAddress: new Map([["c1", 1]]),
    });
    assert.deepEqual(r1, []);
    assert.equal(c1Killed, false);

    // Once turn advances to 2, excluded address still skips it
    c1Turn = 2;
    const r2 = await reapFinishedWorkers(mockPi as never, "parent-1", true, {
      excludeAddresses: new Set(["c1"]),
      minTurnByAddress: new Map([["c1", 1]]),
    });
    assert.deepEqual(r2, []);
    assert.equal(c1Killed, false);

    // Without exclusion at turn=2, it is reaped
    const r3 = await reapFinishedWorkers(mockPi as never, "parent-1", true, {
      minTurnByAddress: new Map([["c1", 1]]),
    });
    assert.deepEqual(r3, ["impl"]);
    assert.equal(c1Killed, true);
  });
});

describe("herdr_report and inline batch convergence (v0.5.0)", () => {
  it("resolves --tools allowlists with herdr_report while preserving modifier-only lists", () => {
    assert.equal(resolveCliToolsArg(undefined), undefined);
    assert.equal(resolveCliToolsArg([]), undefined);
    assert.equal(
      resolveCliToolsArg(["read", "grep", "find", "ls", "bash"]),
      "read,grep,find,ls,bash,herdr_report",
    );
    assert.equal(
      resolveCliToolsArg(["read", "herdr_report"]),
      "read,herdr_report",
    );
    assert.equal(resolveCliToolsArg(["-ask_user"]), "-ask_user");
    assert.equal(resolveCliToolsArg(["read", "-herdr_report"]), "read");
  });

  it("registers terminating herdr_report in sub-agent sessions (inline vs async send, preserving raw backticks/$vars)", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const prevArgv = process.argv;
    const agentDir = makeTempDir("herdr-sub-agent-");
    const cwd = makeTempDir("herdr-sub-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "t3d";
    process.argv = [...prevArgv, "--role=scout"];
    invalidateHarnessConfigCache();

    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const registeredTools = new Map<string, { execute: Function }>();
    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      on: () => {},
      registerTool: (tool: { name: string; execute: Function }) => {
        registeredTools.set(tool.name, tool);
      },
      exec: async (cmd: string, args: string[]) => {
        execCalls.push({ cmd, args });
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    try {
      herdrOrchestrator(mockPi as never);
      assert.ok(registeredTools.has("herdr_report"));
      assert.ok(!registeredTools.has("herdr_dispatch"));

      const reportTool = registeredTools.get("herdr_report")!;
      const cfg = loadHarnessConfig(cwd);
      const reportsDir = getReportsStorageDir(cwd, cfg);

      // 1. Inline mode (wait: true): writes file, returns terminate: true, ZERO `hc send`
      prepareWorkerReportSlot(reportsDir, "t3d", {
        mode: "inline",
        parentAddress: "t-parent",
        dispatchedAt: Date.now(),
      });

      const rawSummary =
        "Root cause in `LevelInteractablesView.cs`: `PrimitiveSprites.Circle(32)` + `$ARTIFACTS/runs`";
      const inlineRes = await reportTool.execute(
        "rc-1",
        { summary: rawSummary, status: "done" },
        undefined,
        undefined,
        { cwd },
      );
      assert.equal(inlineRes.terminate, true);
      assert.equal(inlineRes.details.deliveredVia, "inline");
      assert.equal(inlineRes.details.summary, rawSummary);
      assert.equal(execCalls.length, 0);

      // 2. Async send mode (wait: false): sends verbatim via argv (no shell escaping loss) + terminate: true
      prepareWorkerReportSlot(reportsDir, "t3d", {
        mode: "send",
        parentAddress: "t-parent",
        dispatchedAt: Date.now(),
      });
      const asyncRes = await reportTool.execute(
        "rc-2",
        { summary: rawSummary, status: "blocked" },
        undefined,
        undefined,
        { cwd },
      );
      assert.equal(asyncRes.terminate, true);
      assert.equal(asyncRes.details.status, "blocked");
      assert.equal(asyncRes.details.deliveredVia, "hc-send");
      assert.equal(execCalls.length, 1);
      assert.deepEqual(execCalls[0], {
        cmd: "hc",
        args: ["send", "t-parent", "--", rawSummary],
      });
    } finally {
      process.argv = prevArgv;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });

  it("converges parallel batch workers with inline herdr_report files, progress updates, and custom renderers", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-inline-batch-agent-");
    const cwd = makeTempDir("herdr-inline-batch-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-b";
    invalidateHarnessConfigCache();

    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
        tiers: {
          lite: { provider: "mock", model: "mock-lite", thinking: "low" },
        },
      }),
      "utf8",
    );

    const runCommands: string[][] = [];
    const readCalls: string[] = [];
    const updates: string[] = [];
    let dispatchTool: {
      execute: Function;
      renderCall: Function;
      renderResult: Function;
    } | undefined;

    const workerStates = new Map<string, { name: string; status: string; turn: number }>();
    let seq = 0;

    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      on: () => {},
      registerTool: (t: typeof dispatchTool & { name: string }) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          for (const [addr, st] of workerStates.entries()) {
            if (addr === target || st.name === target) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  address: addr,
                  name: st.name,
                  state: "live",
                  status: st.status,
                  turn: st.turn,
                  labels: { "orchestrator.parent": "parent-b", role: "scout" },
                }),
                stderr: "",
              };
            }
          }
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          runCommands.push(args);
          seq += 1;
          const addr = `w-${seq}`;
          const nameIdx = args.indexOf("--name");
          const name = nameIdx >= 0 ? args[nameIdx + 1] : addr;
          workerStates.set(addr, { name, status: "working", turn: 0 });
          return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args[2] === "--timeout" && args[3] === "30") {
          return { code: 0, stdout: "ready", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          return { code: 0, stdout: "sent", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
          const target = args[1];
          const cfg = loadHarnessConfig(cwd);
          const reportsDir = getReportsStorageDir(cwd, cfg);
          if (target === "w-1") {
            // w-1 and w-2 finish via herdr_report (`terminate: true` -> idle, turn: 1), w-3 still working
            writeWorkerReport(reportsDir, {
              address: "w-1",
              role: "scout",
              status: "done",
              summary: "Report 1 with `SdfSprites.cs` and $ARTIFACTS",
              createdAt: Date.now(),
            });
            writeWorkerReport(reportsDir, {
              address: "w-2",
              role: "scout",
              status: "done",
              summary: "Report 2 with `EnemyAvatar.cs`",
              createdAt: Date.now(),
            });
            workerStates.get("w-1")!.status = "idle";
            workerStates.get("w-1")!.turn = 1;
            workerStates.get("w-2")!.status = "idle";
            workerStates.get("w-2")!.turn = 1;
            return { code: 0, stdout: JSON.stringify({ reason: "idle", turn: 1 }), stderr: "" };
          }
          writeWorkerReport(reportsDir, {
            address: "w-3",
            role: "scout",
            status: "blocked",
            summary: "Report 3 blocked on `MissingConfig.json`",
            createdAt: Date.now(),
          });
          workerStates.get("w-3")!.status = "idle";
          workerStates.get("w-3")!.turn = 1;
          return { code: 0, stdout: JSON.stringify({ reason: "idle", turn: 1 }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "read") {
          readCalls.push(args[1]);
          return { code: 0, stdout: "screen fallback", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: Array.from(workerStates.keys()).map((address) => ({ address })),
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "rm") {
          workerStates.delete(args[1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "herdr-app") return { code: 1, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    herdrOrchestrator(mockPi as never, { deferredReapDelaysMs: [] });

    try {
      const batchInput = {
        workers: [
          { role: "scout", task: "Inspect rendering" },
          { role: "scout", task: "Inspect enemies" },
          { role: "scout", task: "Inspect config" },
        ],
        wait: true,
      };

      const dummyTheme = {
        fg: (_c: string, s: string) => s,
        bold: (s: string) => s,
      };
      const callRendered = dispatchTool!.renderCall(batchInput, dummyTheme).render(100).join("\n");
      assert.match(callRendered, /batch\(3\)/);

      const res = await dispatchTool!.execute(
        "call-batch-inline",
        batchInput,
        undefined,
        (u: { content?: Array<{ text?: string }> }) => {
          const txt = u.content?.[0]?.text;
          if (txt) updates.push(txt);
        },
        { cwd, hasUI: false, ui: { setStatus: () => {}, notify: () => {} } },
      );

      // Verify --tools automatically included herdr_report for built-in scout allowlist
      for (const args of runCommands) {
        const toolsIdx = args.indexOf("--tools");
        assert.ok(toolsIdx >= 0);
        assert.match(args[toolsIdx + 1], /\bherdr_report\b/);
      }

      // Zero `hc read` needed since all 3 reports were collected via inline report files
      assert.equal(readCalls.length, 0);
      assert.ok(updates.some((u) => u.includes("2/3 completed")));

      assert.equal(res.details.status, "completed");
      const workers = res.details.workers as Array<Record<string, unknown>>;
      assert.equal(workers.length, 3);
      assert.equal(workers[0].report, "Report 1 with `SdfSprites.cs` and $ARTIFACTS");
      assert.equal(workers[0].reportDeliveredVia, "herdr_report");
      assert.equal(workers[0].reportDeliveredViaHcSend, false);
      assert.equal((workers[0].waitResult as Record<string, unknown>).message, workers[0].report);
      assert.equal(workers[1].report, "Report 2 with `EnemyAvatar.cs`");
      assert.equal(workers[2].report, "Report 3 blocked on `MissingConfig.json`");
      assert.equal(workers[2].reportStatus, "blocked");

      const collapsed = dispatchTool!
        .renderResult(res, { expanded: false, isPartial: false }, dummyTheme)
        .render(100)
        .join("\n");
      assert.match(collapsed, /Report 1 with `SdfSprites\.cs`/);
      assert.match(collapsed, /! blocked/);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });
});

describe("registerOrchestratorGuards and config caching (v0.5.0)", () => {
  it("caches loadHarnessConfigCached until file changes or writeRawHarnessFile invalidates", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-cache-agent-");
    const cwd = makeTempDir("herdr-cache-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    invalidateHarnessConfigCache();

    try {
      const c1 = loadHarnessConfigCached(cwd);
      const c2 = loadHarnessConfigCached(cwd);
      assert.equal(c1, c2);

      writeRawHarnessFile(getConfigFilePath(cwd, "global"), {
        layout: { maxStackPanes: 5 },
      });
      const c3 = loadHarnessConfigCached(cwd);
      assert.notEqual(c1, c3);
      assert.equal(c3.layout.maxStackPanes, 5);

      // TTL fast-path returns the exact cached reference and writeRawHarnessFile invalidates immediately
      const c4 = loadHarnessConfigCached(cwd, 250);
      const c5 = loadHarnessConfigCached(cwd, 250);
      assert.equal(c4, c3);
      assert.equal(c5, c3);

      writeRawHarnessFile(getConfigFilePath(cwd, "global"), {
        layout: { maxStackPanes: 7 },
      });
      const c6 = loadHarnessConfigCached(cwd, 250);
      assert.notEqual(c6, c5);
      assert.equal(c6.layout.maxStackPanes, 7);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      invalidateHarnessConfigCache();
    }
  });

  it("enforces sub-agent guards (hc file write, git checkout/stash/clean, hc kill) and parent zero-child short-circuit + git collision lock", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-guard-agent-");
    const cwd = makeTempDir("herdr-guard-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-g";
    invalidateHarnessConfigCache();

    try {
      // 1. Sub-agent read-only & command guards
      let subHandler: ((event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>) | undefined;
      const subPi = {
        on: (ev: string, fn: NonNullable<typeof subHandler>) => {
          if (ev === "tool_call") subHandler = fn;
        },
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
      };
      registerOrchestratorGuards(subPi as never, "scout");

      assert.equal((await subHandler!({ toolName: "edit", input: { path: "a.ts" } }, { cwd }))?.block, true);
      assert.equal((await subHandler!({ toolName: "bash", input: { command: "hc file write a.ts" } }, { cwd }))?.block, true);
      assert.equal((await subHandler!({ toolName: "bash", input: { command: "git checkout -- a.ts" } }, { cwd }))?.block, true);
      assert.equal((await subHandler!({ toolName: "bash", input: { command: "git stash push" } }, { cwd }))?.block, true);
      assert.equal((await subHandler!({ toolName: "bash", input: { command: "hc kill t1" } }, { cwd }))?.block, true);
      // Read-only git and quoted literals must pass
      assert.equal(await subHandler!({ toolName: "bash", input: { command: "git status --short && git diff" } }, { cwd }), undefined);
      assert.equal(await subHandler!({ toolName: "bash", input: { command: 'rg "git checkout" src/' } }, { cwd }), undefined);

      // 2. Parent zero-child short-circuit (0 `hc` spawns!) + active writer collision lock
      let hasActive = false;
      let hcExecCount = 0;
      let writerStatus = "working";
      let parentHandler: typeof subHandler;

      const parentPi = {
        on: (ev: string, fn: NonNullable<typeof subHandler>) => {
          if (ev === "tool_call") parentHandler = fn;
        },
        exec: async (cmd: string, args: string[]) => {
          hcExecCount += 1;
          if (cmd === "hc" && args[0] === "get" && args[1] === "impl") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: "t-impl",
                name: "impl",
                state: "live",
                status: writerStatus,
                labels: { "orchestrator.parent": "parent-g", writable: "true" },
              }),
              stderr: "",
            };
          }
          return { code: 1, stdout: "", stderr: "" };
        },
      };

      registerOrchestratorGuards(parentPi as never, null, {
        hasMaybeActiveChildren: () => hasActive,
      });

      // When no children are known/in-flight, parent edits spawn ZERO `hc` processes
      const allowNoChild = await parentHandler!(
        { toolName: "edit", input: { path: "src/app.ts" } },
        { cwd },
      );
      assert.equal(allowNoChild, undefined);
      assert.equal(hcExecCount, 0);

      // When active writer is working, both file edit and git mutation in bash are blocked
      hasActive = true;
      const blockEdit = await parentHandler!(
        { toolName: "edit", input: { path: "src/app.ts" } },
        { cwd },
      );
      assert.equal(blockEdit?.block, true);
      assert.equal(hcExecCount, 1);

      const blockGit = await parentHandler!(
        { toolName: "bash", input: { command: "git checkout -- src/app.ts" } },
        { cwd },
      );
      assert.equal(blockGit?.block, true);

      // Read-only git diff in parent bash is allowed even while writer works
      const allowDiff = await parentHandler!(
        { toolName: "bash", input: { command: "git diff --stat" } },
        { cwd },
      );
      assert.equal(allowDiff, undefined);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });
});

describe("wait diagnostics, model drift recreation, keepIdleSeconds, and task GC (v0.5.0)", () => {
  it("captures tailOutput on timeout, supports killOnTimeout, and ignores unattributed parent messages", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-timeout-agent-");
    const cwd = makeTempDir("herdr-timeout-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-t";
    invalidateHarnessConfigCache();

    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
        tiers: { fast: { provider: "mock", model: "m-fast", thinking: "medium" } },
        roles: {
          implementer: {
            tier: "fast",
            terminal: "impl",
            placement: "bg",
            writable: true,
            singleton: true,
          },
        },
      }),
      "utf8",
    );

    const calls: string[] = [];
    let waitAttempt = 0;
    let dispatchTool: { execute: Function } | undefined;

    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      on: () => {},
      registerTool: (t: { name: string; execute: Function }) => {
        if (t.name === "herdr_dispatch") dispatchTool = t;
      },
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "get" && args[1] === "impl") {
          return { code: 1, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "t-hang") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "t-hang",
              name: "impl",
              state: "live",
              status: "working",
              turn: 0,
              labels: { "orchestrator.parent": "parent-t" },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "run") {
          return { code: 0, stdout: JSON.stringify({ address: "t-hang" }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait" && args.includes("--json")) {
          waitAttempt += 1;
          if (waitAttempt === 1) {
            // Simulate user typing into parent terminal (reason: "message" without matching child `from`)
            return { code: 0, stdout: JSON.stringify({ reason: "message" }), stderr: "" };
          }
          return { code: 1, stdout: JSON.stringify({ reason: "timeout" }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "read") {
          return { code: 0, stdout: "Stuck waiting for lock at step 3...", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        if (cmd === "herdr-app") return { code: 1, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    herdrOrchestrator(mockPi as never, { deferredReapDelaysMs: [] });

    try {
      const res = await dispatchTool!.execute(
        "call-to",
        {
          role: "implementer",
          task: "run step",
          wait: true,
          waitTimeout: 15,
          killOnTimeout: true,
        },
        undefined,
        undefined,
        { cwd, hasUI: false, ui: { setStatus: () => {}, notify: () => {} } },
      );

      // Must NOT have settled prematurely on waitAttempt=1 (unattributed message)
      assert.equal(waitAttempt, 2);
      assert.equal(res.details.status, "timeout");
      assert.equal(res.details.tailOutput, "Stuck waiting for lock at step 3...");
      assert.equal(res.details.waitResult.killedOnTimeout, true);
      assert.ok(calls.includes("hc kill t-hang"));
      assert.ok(calls.includes("hc rm t-hang"));
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });

  it("recreates existing terminal on model drift, honors keepIdleSeconds + adoptTerminalWithLabels failure, and prunes old task files", async () => {
    // 1. keepIdleSeconds & role autoclose=false in isChildAutoReapable
    const idleMap = new Map<string, number>();
    const keepWorker = {
      address: "c-keep",
      name: "impl",
      parent: "parent-1",
      state: "live",
      agentStatus: "idle",
      turn: 1,
      labels: { keep_idle_sec: "60" },
    };
    assert.equal(
      isChildAutoReapable(keepWorker, true, 0, { idleSinceByAddress: idleMap, nowMs: 1000 }),
      false,
    );
    assert.equal(
      isChildAutoReapable(keepWorker, true, 0, { idleSinceByAddress: idleMap, nowMs: 30_000 }),
      false,
    );
    assert.equal(
      isChildAutoReapable(keepWorker, true, 0, { idleSinceByAddress: idleMap, nowMs: 61_000 }),
      true,
    );

    const pinnedWorker = {
      ...keepWorker,
      address: "c-pinned",
      labels: { autoclose: "false" },
    };
    assert.equal(isChildAutoReapable(pinnedWorker, true, 0), false);

    // 2. adoptTerminalWithLabels returns false when pane never materializes
    const neverPanePi = {
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "label") return { code: 0, stdout: "", stderr: "" };
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [{ id: "sp1", tabs: [{ id: "tb1", terminals: [{ terminal: "p1", pane: "pane-p1" }] }] }],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };
    const adoptedOk = await adoptTerminalWithLabels(neverPanePi as never, "p1", "c-missing", "sp1", "tb1", 2, 5);
    assert.equal(adoptedOk, false);

    // 3. Model drift auto-recreation during reuse: true
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-drift-agent-");
    const cwd = makeTempDir("herdr-drift-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "parent-d";
    invalidateHarnessConfigCache();

    let dispatchTool: { execute: Function } | undefined;
    const calls: string[] = [];

    const mockPi = {
      registerFlag: () => {},
      registerCommand: () => {},
      on: () => {},
      registerTool: (t: { name: string; execute: Function }) => {
        if (t.name === "herdr_dispatch") dispatchTool = t;
      },
      exec: async (cmd: string, args: string[]) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "get" && args[1] === "review") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "old-review",
              name: "review",
              state: "live",
              status: "idle",
              turn: 2,
              labels: {
                "orchestrator.parent": "parent-d",
                role: "reviewer",
                model: "mock/old-model:low",
              },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "run") {
          return { code: 0, stdout: JSON.stringify({ address: "new-review" }), stderr: "" };
        }
        if (cmd === "herdr-app") return { code: 1, stdout: "", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    herdrOrchestrator(mockPi as never, { deferredReapDelaysMs: [] });

    try {
      const res = await dispatchTool!.execute(
        "call-drift",
        { role: "reviewer", task: "audit changes", reuse: true, wait: false },
        undefined,
        undefined,
        {
          cwd,
          model: { provider: "mock", id: "new-model" },
          thinkingLevel: "high",
          hasUI: false,
          ui: { setStatus: () => {}, notify: () => {} },
        },
      );

      assert.equal(res.details.reused, false);
      assert.equal(res.details.address, "new-review");
      assert.match(String(res.details.recreatedReason), /model-changed/);
      assert.ok(calls.includes("hc kill old-review"));
      assert.ok(calls.includes("hc rm old-review"));

      // 4. pruneTaskStorageDir cleans old .md and reports/*.json while preserving fresh files
      const taskDir = getTaskStorageDir(cwd, loadHarnessConfig(cwd));
      fs.mkdirSync(path.join(taskDir, "reports"), { recursive: true });
      const oldTime = new Date(Date.now() - 60 * 60 * 1000);
      for (let i = 0; i < 8; i++) {
        const f = path.join(taskDir, `impl-old-${i}.md`);
        fs.writeFileSync(f, "old", "utf8");
        fs.utimesSync(f, oldTime, oldTime);
      }
      const freshFile = path.join(taskDir, "impl-fresh.md");
      fs.writeFileSync(freshFile, "fresh", "utf8");

      const removed = pruneTaskStorageDir(taskDir, 5, 10 * 60 * 1000);
      assert.equal(removed, 4);
      assert.ok(fs.existsSync(freshFile));
      assert.equal(fs.readdirSync(taskDir).filter((n) => n.endsWith(".md")).length, 5);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });
});

describe("task title labels and sequential non-singleton naming", () => {
  it("sanitizes task titles cleanly and enforces length bounds", () => {
    assert.equal(sanitizeTaskTitle(undefined), undefined);
    assert.equal(sanitizeTaskTitle("   \n\t  "), undefined);
    assert.equal(sanitizeTaskTitle("\x1b[31mCL71252\x1b[0m\n审计\t任务"), "CL71252 审计 任务");
    assert.equal(sanitizeTaskTitle("a".repeat(60))?.length, 40);
  });

  it("propagates title via hc run --label and hc label on reuse, and auto-numbers sequential unnamed scouts", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-agent-");
    const cwd = makeTempDir("herdr-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "p1";

    try {
      let dispatchTool: any = null;
      const handlers = new Map<string, Array<(...args: any[]) => any>>();
      const runCalls: string[][] = [];
      const labelCalls: string[][] = [];
      let liveIdleScout = false;
      let addrSeq = 10;

      const fakePi: any = {
        registerFlag: () => {},
        registerCommand: () => {},
        registerTool: (t: any) => {
          if (t?.name === "herdr_dispatch") dispatchTool = t;
        },
        on: (evt: string, fn: any) => {
          const list = handlers.get(evt) ?? [];
          list.push(fn);
          handlers.set(evt, list);
        },
        getThinkingLevel: () => "high",
        exec: async (cmd: string, args: string[]) => {
          if (cmd === "hc" && args[0] === "ls") {
            return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
          }
          if (cmd === "hc" && args[0] === "get") {
            const target = args[1];
            if (target === "scout" && liveIdleScout) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  address: "t-reuse",
                  name: "scout",
                  state: "live",
                  status: "done",
                  turn: 1,
                  labels: {
                    role: "scout",
                    model: "openai/gpt-5:high",
                    "orchestrator.parent": "p1",
                  },
                }),
                stderr: "",
              };
            }
            return { code: 1, stdout: "", stderr: "not found" };
          }
          if (cmd === "hc" && args[0] === "run") {
            runCalls.push(args);
            addrSeq += 1;
            return { code: 0, stdout: JSON.stringify({ address: `t${addrSeq}` }), stderr: "" };
          }
          if (cmd === "hc" && args[0] === "label") {
            labelCalls.push(args);
            return { code: 0, stdout: "", stderr: "" };
          }
          if (cmd === "hc" && (args[0] === "wait" || args[0] === "send")) {
            return { code: 0, stdout: "", stderr: "" };
          }
          if (cmd === "herdr-app" && args[0] === "ls") {
            return {
              code: 0,
              stdout: JSON.stringify({
                spaces: [{ id: "sp1", tabs: [{ id: "tb1", terminals: [{ terminal: "p1", pane: "pane-p1" }] }] }],
              }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        },
      };

      herdrOrchestrator(fakePi);
      assert.ok(dispatchTool);

      const ctx: any = {
        cwd,
        model: { provider: "openai", id: "gpt-5" },
        thinkingLevel: "high",
        hasUI: false,
        ui: { setStatus: () => {}, notify: () => {} },
      };

      // 1st unnamed scout -> "scout" with --label title=CL71252审计
      const r1 = await dispatchTool.execute(
        "call-1",
        { role: "scout", task: "audit CL 71252", title: "CL71252审计", wait: false },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(r1.details.terminal, "scout");
      assert.equal(r1.details.title, "CL71252审计");
      assert.ok(runCalls[0].includes("title=CL71252审计"));

      // 2nd unnamed scout when prior scout closed -> auto-numbered "scout-2"
      const r2 = await dispatchTool.execute(
        "call-2",
        { role: "scout", task: "verify T5 order", title: "T5顺序验证", wait: false },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(r2.details.terminal, "scout-2");
      assert.equal(r2.details.title, "T5顺序验证");
      assert.equal(runCalls[1][runCalls[1].indexOf("--name") + 1], "scout-2");
      assert.ok(runCalls[1].includes("title=T5顺序验证"));

      // 3rd unnamed scout when idle "scout" IS alive -> reuses "scout" and updates title label
      liveIdleScout = true;
      const r3 = await dispatchTool.execute(
        "call-3",
        { role: "scout", task: "follow-up check", title: "二次复核", reuse: true, wait: false },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(r3.details.reused, true);
      assert.equal(r3.details.terminal, "scout");
      assert.equal(r3.details.title, "二次复核");
      assert.ok(labelCalls.some((c) => c.includes("t-reuse") && c.includes("title=二次复核")));

      // After session_start reset, counter starts fresh at "scout"
      liveIdleScout = false;
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({}, ctx);
      }
      const r4 = await dispatchTool.execute(
        "call-4",
        { role: "scout", task: "fresh session scout", wait: false },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(r4.details.terminal, "scout");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });
});

describe("fresh launch early-exit self-heal and report slot cleanup", () => {
  function setupFreshLaunchHarness(opts: {
    exec: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  }) {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-agent-");
    const cwd = makeTempDir("herdr-cwd-");
    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
        layout: {
          maxStackPanes: 3,
          taskFileThreshold: 120,
          taskFileLineThreshold: 40,
          defaultWaitTimeout: 60,
          autoCloseOnDone: true,
        },
        tiers: {
          fast: { provider: "openai", model: "gpt-5", thinking: "high" },
        },
        roles: {
          scout: {
            tier: "fast",
            terminal: "scout",
            placement: "split",
            writable: false,
            singleton: true,
          },
        },
      }),
      "utf8",
    );
    invalidateHarnessConfigCache();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "p1";

    let dispatchTool: any = null;
    const fakePi: any = {
      registerFlag: () => {},
      registerCommand: () => {},
      registerTool: (t: any) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      on: () => {},
      getThinkingLevel: () => "high",
      exec: opts.exec,
    };
    herdrOrchestrator(fakePi);
    const reportsDir = getReportsStorageDir(cwd, loadHarnessConfig(cwd));
    const ctx: any = {
      cwd,
      model: { provider: "openai", id: "gpt-5" },
      thinkingLevel: "high",
      hasUI: false,
      ui: { setStatus: () => {}, notify: () => {} },
    };
    const cleanup = () => {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    };
    return { dispatchTool, reportsDir, ctx, cleanup };
  }

  it("cleanupWorkerReportSlot removes both .meta.json and .json safely", () => {
    const reportsDir = makeTempDir("herdr-reports-");
    prepareWorkerReportSlot(reportsDir, "t48", {
      mode: "inline",
      parentAddress: "t2x",
      dispatchedAt: Date.now(),
    });
    writeWorkerReport(reportsDir, {
      address: "t48",
      role: "scout",
      status: "done",
      summary: "ok",
      createdAt: Date.now(),
    });
    assert.ok(fs.existsSync(path.join(reportsDir, "t48.meta.json")));
    assert.ok(fs.existsSync(path.join(reportsDir, "t48.json")));

    cleanupWorkerReportSlot(reportsDir, "t48");
    assert.ok(!fs.existsSync(path.join(reportsDir, "t48.meta.json")));
    assert.ok(!fs.existsSync(path.join(reportsDir, "t48.json")));

    // Safe to call when files do not exist
    assert.doesNotThrow(() => cleanupWorkerReportSlot(reportsDir, "t48"));
  });

  it("retries once when attempt 1 exits before send (post-wait exited), cleans zombie pane and restores focus", async () => {
    const calls: string[] = [];
    const runAddrs = ["t-dead-1", "t-live-2"];
    let runIdx = 0;
    const h = setupFreshLaunchHarness({
      exec: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          const addr = runAddrs[runIdx++] ?? "t-extra";
          return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          if (target === "t-dead-1") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: "t-dead-1",
                name: "scout",
                parent: "p1",
                state: "exited",
                exit_code: 1,
                turn: 0,
                labels: { role: "scout", "orchestrator.parent": "p1" },
              }),
              stderr: "",
            };
          }
          if (target === "t-live-2") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: "t-live-2",
                name: "scout",
                parent: "p1",
                state: "live",
                status: "idle",
                turn: 0,
                labels: { role: "scout", "orchestrator.parent": "p1" },
              }),
              stderr: "",
            };
          }
          return { code: 3, stdout: JSON.stringify({ error: { kind: "not_found" } }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "read" && args[1] === "t-dead-1") {
          return { code: 0, stdout: "fatal boot crash", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "status") {
          return { code: 0, stdout: JSON.stringify({ space: "sp1", tab: "tb1", focused_pane: "pane-dead-1" }), stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: "sp1",
                  tabs: [
                    {
                      id: "tb1",
                      terminals: [
                        { terminal: "p1", pane: "pane-p1" },
                        { terminal: "t-dead-1", pane: "pane-dead-1" },
                      ],
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      const res = await h.dispatchTool.execute(
        "call-retry-wait",
        { role: "scout", task: "quick check", wait: false },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(res.details.address, "t-live-2");
      assert.equal(calls.filter((c) => c.startsWith("hc run ")).length, 2);
      assert.ok(!calls.some((c) => c.startsWith("hc send t-dead-1")));
      assert.ok(calls.some((c) => c === "herdr-app do pane.close --pane pane-dead-1"));
      assert.ok(calls.some((c) => c === "hc rm t-dead-1"));
      assert.ok(calls.some((c) => c === "herdr-app do pane.focus --pane pane-p1"));
      assert.ok(!fs.existsSync(path.join(h.reportsDir, "t-dead-1.meta.json")));
      assert.ok(fs.existsSync(path.join(h.reportsDir, "t-live-2.meta.json")));
    } finally {
      h.cleanup();
    }
  });

  it("retries once on hc send kind=finished, cleans attempt 1 slot & pane, and reuses the same taskFile", async () => {
    const calls: string[] = [];
    const sentMessages: string[] = [];
    const runAddrs = ["t-fin-1", "t-ok-2"];
    let runIdx = 0;
    let finSendAttempted = false;

    const h = setupFreshLaunchHarness({
      exec: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          const addr = runAddrs[runIdx++] ?? "t-extra";
          return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          if (target === "t-fin-1") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: "t-fin-1",
                name: "scout",
                parent: "p1",
                state: finSendAttempted ? "exited" : "live",
                status: finSendAttempted ? null : "idle",
                exit_code: finSendAttempted ? 137 : null,
                turn: 0,
                labels: { role: "scout", "orchestrator.parent": "p1" },
              }),
              stderr: "",
            };
          }
          if (target === "t-ok-2") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: "t-ok-2",
                name: "scout",
                parent: "p1",
                state: "live",
                status: "idle",
                turn: 0,
                labels: { role: "scout", "orchestrator.parent": "p1" },
              }),
              stderr: "",
            };
          }
          return { code: 3, stdout: JSON.stringify({ error: { kind: "not_found" } }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          const target = args[1];
          const msg = args[3] ?? "";
          sentMessages.push(msg);
          if (target === "t-fin-1") {
            finSendAttempted = true;
            return {
              code: 3,
              stdout: JSON.stringify({ error: { kind: "finished", message: "terminal finished" } }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: "sp1",
                  tabs: [
                    {
                      id: "tb1",
                      terminals: [
                        { terminal: "p1", pane: "pane-p1" },
                        { terminal: "t-fin-1", pane: "pane-fin-1" },
                      ],
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      const longTask = "A".repeat(200);
      const res = await h.dispatchTool.execute(
        "call-retry-send",
        { role: "scout", task: longTask, wait: false },
        undefined,
        undefined,
        h.ctx,
      );
      assert.equal(res.details.address, "t-ok-2");
      assert.ok(res.details.taskFile);
      assert.equal(calls.filter((c) => c.startsWith("hc run ")).length, 2);
      assert.equal(sentMessages.length, 2);
      assert.equal(sentMessages[0], sentMessages[1]);
      assert.ok(calls.some((c) => c === "herdr-app do pane.close --pane pane-fin-1"));
      assert.ok(calls.some((c) => c === "hc rm t-fin-1"));
      assert.ok(!fs.existsSync(path.join(h.reportsDir, "t-fin-1.meta.json")));
      assert.ok(fs.existsSync(path.join(h.reportsDir, "t-ok-2.meta.json")));
    } finally {
      h.cleanup();
    }
  });

  it("throws diagnostics covering both attempts and cleans both slots/panes on two consecutive early exits", async () => {
    const calls: string[] = [];
    const runAddrs = ["t-dead-a", "t-dead-b"];
    let runIdx = 0;

    const h = setupFreshLaunchHarness({
      exec: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          const addr = runAddrs[runIdx++] ?? "t-extra";
          return { code: 0, stdout: JSON.stringify({ address: addr }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          if (target === "t-dead-a" || target === "t-dead-b") {
            return {
              code: 0,
              stdout: JSON.stringify({
                address: target,
                name: "scout",
                parent: "p1",
                state: "exited",
                exit_code: target === "t-dead-a" ? 2 : 3,
                turn: 0,
                labels: { role: "scout", "orchestrator.parent": "p1" },
              }),
              stderr: "",
            };
          }
          return { code: 3, stdout: JSON.stringify({ error: { kind: "not_found" } }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "read") {
          return { code: 0, stdout: `crash-${args[1]}`, stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: "sp1",
                  tabs: [
                    {
                      id: "tb1",
                      terminals: [
                        { terminal: "p1", pane: "pane-p1" },
                        { terminal: "t-dead-a", pane: "pane-a" },
                        { terminal: "t-dead-b", pane: "pane-b" },
                      ],
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      await assert.rejects(
        () =>
          h.dispatchTool.execute(
            "call-double-fail",
            { role: "scout", task: "do task", wait: false },
            undefined,
            undefined,
            h.ctx,
          ),
        (err: Error) => {
          assert.match(err.message, /t-dead-a/);
          assert.match(err.message, /t-dead-b/);
          assert.match(err.message, /exit_code=2/);
          assert.match(err.message, /exit_code=3/);
          assert.match(err.message, /crash-t-dead-a/);
          assert.match(err.message, /crash-t-dead-b/);
          return true;
        },
      );
      assert.equal(calls.filter((c) => c.startsWith("hc run ")).length, 2);
      assert.ok(calls.some((c) => c === "herdr-app do pane.close --pane pane-a"));
      assert.ok(calls.some((c) => c === "herdr-app do pane.close --pane pane-b"));
      assert.ok(calls.some((c) => c === "hc rm t-dead-a"));
      assert.ok(calls.some((c) => c === "hc rm t-dead-b"));
      assert.ok(!fs.existsSync(path.join(h.reportsDir, "t-dead-a.meta.json")));
      assert.ok(!fs.existsSync(path.join(h.reportsDir, "t-dead-b.meta.json")));
    } finally {
      h.cleanup();
    }
  });

  it("does NOT retry or close a live terminal on non-finished hc send error, but cleans up .meta.json", async () => {
    const calls: string[] = [];
    const h = setupFreshLaunchHarness({
      exec: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          return { code: 0, stdout: JSON.stringify({ address: "t-live-busy" }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "t-live-busy") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "t-live-busy",
              name: "scout",
              parent: "p1",
              state: "live",
              status: "idle",
              turn: 0,
              labels: { role: "scout", "orchestrator.parent": "p1" },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "send") {
          return {
            code: 1,
            stdout: JSON.stringify({ error: { kind: "busy", message: "trust prompt open" } }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "read" && args[1] === "t-live-busy") {
          return { code: 0, stdout: "Do you trust this folder?", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [{ id: "sp1", tabs: [{ id: "tb1", terminals: [{ terminal: "p1", pane: "pane-p1" }] }] }],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      await assert.rejects(
        () =>
          h.dispatchTool.execute(
            "call-live-send-fail",
            { role: "scout", task: "inspect", wait: false },
            undefined,
            undefined,
            h.ctx,
          ),
        (err: Error) => {
          assert.match(err.message, /hc read scout/);
          assert.match(err.message, /Do you trust this folder\?/);
          return true;
        },
      );
      assert.equal(calls.filter((c) => c.startsWith("hc run ")).length, 1);
      assert.ok(!calls.some((c) => c.startsWith("hc kill ")));
      assert.ok(!calls.some((c) => c.startsWith("hc rm ")));
      assert.ok(!calls.some((c) => c.includes("pane.close")));
      assert.ok(!fs.existsSync(path.join(h.reportsDir, "t-live-busy.meta.json")));
    } finally {
      h.cleanup();
    }
  });

  it("does NOT trigger auto-rebuild retry when reuse=true terminal fails hc send", async () => {
    const calls: string[] = [];
    const h = setupFreshLaunchHarness({
      exec: async (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (cmd === "hc" && args[0] === "ls") {
          return { code: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "scout") {
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "t-reuse-1",
              name: "scout",
              parent: "p1",
              state: "live",
              status: "done",
              turn: 1,
              labels: {
                role: "scout",
                model: "openai/gpt-5:high",
                "orchestrator.parent": "p1",
              },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "send") {
          return {
            code: 3,
            stdout: JSON.stringify({ error: { kind: "finished", message: "terminal finished" } }),
            stderr: "",
          };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: "sp1",
                  tabs: [
                    {
                      id: "tb1",
                      terminals: [
                        { terminal: "p1", pane: "pane-p1" },
                        { terminal: "t-reuse-1", pane: "pane-reuse" },
                      ],
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    try {
      await assert.rejects(
        () =>
          h.dispatchTool.execute(
            "call-reuse-fail",
            { role: "scout", task: "follow-up", reuse: true, wait: false },
            undefined,
            undefined,
            h.ctx,
          ),
        /复用终端 "scout" 发送任务失败/,
      );
      assert.equal(calls.filter((c) => c.startsWith("hc run ")).length, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe("cross-session per-parent terminal ownership isolation", () => {
  it("buildParentScopedTerminalName & isForeignOwnedTerminal normalize machine prefixes and length", () => {
    assert.equal(buildParentScopedTerminalName("impl", "t40"), "impl-t40");
    assert.equal(buildParentScopedTerminalName("impl", "local/T51"), "impl-t51");
    assert.equal(buildParentScopedTerminalName("impl", "t40", 2), "impl-t40-2");
    const longName = buildParentScopedTerminalName("very-long-implementer-terminal-name", "parent-session-99");
    assert.ok(longName.length <= 32, `expected <= 32 chars, got ${longName.length}: ${longName}`);
    assert.match(longName, /^[a-z0-9][a-z0-9_-]{0,31}$/);

    const makeDetail = (ownerLabel?: string, parent?: string | null) => ({
      address: "t-x",
      name: "impl",
      parent: parent ?? null,
      state: "live",
      agentStatus: "working",
      turn: 1,
      labels: ownerLabel ? { "orchestrator.parent": ownerLabel } : {},
    });
    assert.equal(isForeignOwnedTerminal(makeDetail("t51"), "t40"), true);
    assert.equal(isForeignOwnedTerminal(makeDetail("local/t51"), "t51"), false);
    assert.equal(isForeignOwnedTerminal(makeDetail(undefined, "t51"), "t40"), true);
    assert.equal(isForeignOwnedTerminal(makeDetail(undefined, null), "t40"), false);
  });

  it("isolates singleton role into parent-scoped terminal instead of colliding with foreign working or idle terminal, and reuses own scoped terminal stickily", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-iso-agent-");
    const cwd = makeTempDir("herdr-iso-cwd-");
    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
        layout: {
          maxStackPanes: 3,
          taskFileThreshold: 5000,
          taskFileLineThreshold: 100,
          defaultWaitTimeout: 60,
          autoCloseOnDone: true,
        },
        tiers: {
          fast: { provider: "openai", model: "gpt-5", thinking: "high" },
        },
        roles: {
          implementer: {
            tier: "fast",
            terminal: "impl",
            placement: "split",
            writable: true,
            singleton: true,
          },
        },
      }),
      "utf8",
    );
    invalidateHarnessConfigCache();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "t40";

    const terminals = new Map<string, any>([
      [
        "impl",
        {
          address: "t-foreign",
          name: "impl",
          parent: "t51",
          state: "live",
          status: "working",
          turn: 2,
          labels: {
            role: "implementer",
            model: "openai/gpt-5:high",
            "orchestrator.parent": "t51",
            writable: "true",
          },
        },
      ],
    ]);
    const killedOrClosed: string[] = [];
    const sentTargets: string[] = [];
    const launchedNames: string[] = [];

    let dispatchTool: any = null;
    const fakePi: any = {
      registerFlag: () => {},
      registerCommand: () => {},
      registerTool: (t: any) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      on: () => {},
      getThinkingLevel: () => "high",
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "get") {
          const target = args[1];
          const found =
            terminals.get(target) ??
            [...terminals.values()].find((v) => v.address === target) ??
            null;
          return found
            ? { code: 0, stdout: JSON.stringify(found), stderr: "" }
            : { code: 1, stdout: "", stderr: "not found" };
        }
        if (cmd === "hc" && (args[0] === "kill" || args[0] === "rm")) {
          killedOrClosed.push(args[1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "run") {
          const nameIdx = args.indexOf("--name");
          const name = nameIdx >= 0 ? args[nameIdx + 1] : "unknown";
          launchedNames.push(name);
          const rec = {
            address: "t-own-1",
            name,
            parent: "t40",
            state: "live",
            status: "idle",
            turn: 0,
            labels: {
              role: "implementer",
              model: "openai/gpt-5:high",
              "orchestrator.parent": "t40",
              writable: "true",
            },
          };
          terminals.set(name, rec);
          return { code: 0, stdout: JSON.stringify({ address: rec.address }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait") {
          return { code: 0, stdout: JSON.stringify({ status: "idle", turn: 0 }), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "send") {
          sentTargets.push(args[1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "herdr-app" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({
              spaces: [
                {
                  id: "sp1",
                  tabs: [
                    {
                      id: "tb1",
                      terminals: [{ terminal: "t40", pane: "pane-t40" }],
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    try {
      herdrOrchestrator(fakePi);
      const ctx: any = { cwd, model: { provider: "openai", id: "gpt-5" }, thinkingLevel: "high" };

      // 1. Foreign `impl` (owned by t51, working) must NOT block t40 — t40 auto-isolates to `impl-t40`
      const r1 = await dispatchTool.execute(
        "iso-1",
        { role: "implementer", task: "do part 1", wait: false },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(r1.details.terminal, "impl-t40");
      assert.equal(r1.details.reused, false);
      assert.deepEqual(launchedNames, ["impl-t40"]);
      assert.deepEqual(killedOrClosed, []);
      assert.deepEqual(sentTargets, ["t-own-1"]);

      // 2. Even if foreign `impl` later disappears, t40 stickily reuses its own live `impl-t40`
      terminals.delete("impl");
      const r2 = await dispatchTool.execute(
        "iso-2",
        { role: "implementer", task: "do part 2", wait: false, reuse: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(r2.details.terminal, "impl-t40");
      assert.equal(r2.details.reused, true);
      assert.deepEqual(launchedNames, ["impl-t40"]);
      assert.deepEqual(killedOrClosed, []);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
    }
  });

  it("does not hijack or close a foreign idle terminal and guards still lock parent when own scoped writer is working", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-iso-guard-agent-");
    const cwd = makeTempDir("herdr-iso-guard-cwd-");
    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
        layout: {
          maxStackPanes: 3,
          taskFileThreshold: 5000,
          taskFileLineThreshold: 100,
          defaultWaitTimeout: 60,
          autoCloseOnDone: true,
        },
        tiers: {
          fast: { provider: "openai", model: "gpt-5", thinking: "high" },
        },
        roles: {
          implementer: {
            tier: "fast",
            terminal: "impl",
            placement: "split",
            writable: true,
            singleton: true,
          },
        },
      }),
      "utf8",
    );
    invalidateHarnessConfigCache();
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "t40";

    let parentHandler: ((event: any, ctx: any) => Promise<any>) | null = null;
    const parentPi: any = {
      on: (event: string, fn: any) => {
        if (event === "tool_call") parentHandler = fn;
      },
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "get" && args[1] === "impl") {
          // Foreign working impl owned by t51
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "t-foreign",
              name: "impl",
              parent: "t51",
              state: "live",
              status: "working",
              labels: { "orchestrator.parent": "t51", writable: "true" },
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get" && args[1] === "impl-t40") {
          // Own working scoped impl-t40 owned by t40
          return {
            code: 0,
            stdout: JSON.stringify({
              address: "t-own",
              name: "impl-t40",
              parent: "t40",
              state: "live",
              status: "working",
              labels: { "orchestrator.parent": "t40", writable: "true" },
            }),
            stderr: "",
          };
        }
        return { code: 1, stdout: "", stderr: "" };
      },
    };

    try {
      registerOrchestratorGuards(parentPi, null, { hasMaybeActiveChildren: () => true });
      const res = await parentHandler!({ toolName: "edit", input: { path: "src/index.ts" } }, { cwd });
      assert.equal(res?.block, true);
      assert.match(String(res?.reason), /impl-t40/);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
    }
  });
});

describe("orchestrator delegation lock (intent + tier)", () => {
  it("loads default orchestrator config and merges layered overrides", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-orch-agent-");
    const cwd = makeTempDir("herdr-orch-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    invalidateHarnessConfigCache();

    try {
      const defaults = loadHarnessConfig(cwd);
      assert.equal(defaults.orchestrator?.policy, "tier");
      assert.deepEqual(defaults.orchestrator?.delegateTiers, ["plan", "deep"]);
      assert.deepEqual(defaults.orchestrator?.intentKeywords, [
        "编排",
        "派发",
        "分发",
        "并行实现",
        "orchestrate",
        "delegate",
        "dispatch",
      ]);
      assert.deepEqual(defaults.orchestrator?.allowPaths, []);
      assert.equal(defaults.orchestrator?.blockShellWrites, true);

      writeRawHarnessFile(getConfigFilePath(cwd, "global"), {
        orchestrator: {
          policy: "intent",
          delegateTiers: ["DEEP", "arch", "deep"],
          allowPaths: ["docs/**", "notes/scratch.md"],
          blockShellWrites: false,
        },
      });
      const globalCfg = loadHarnessConfig(cwd);
      assert.equal(globalCfg.orchestrator?.policy, "intent");
      assert.deepEqual(globalCfg.orchestrator?.delegateTiers, ["deep", "arch"]);
      assert.deepEqual(globalCfg.orchestrator?.allowPaths, ["docs/**", "notes/scratch.md"]);
      assert.equal(globalCfg.orchestrator?.blockShellWrites, false);

      writeRawHarnessFile(getConfigFilePath(cwd, "project"), {
        orchestrator: {
          policy: "invalid-value" as never,
          intentKeywords: ["委托", "delegate", " "],
          blockShellWrites: true,
        },
      });
      const merged = loadHarnessConfig(cwd);
      // Invalid policy does not overwrite previous valid policy
      assert.equal(merged.orchestrator?.policy, "intent");
      assert.deepEqual(merged.orchestrator?.intentKeywords, ["委托", "delegate"]);
      assert.deepEqual(merged.orchestrator?.allowPaths, ["docs/**", "notes/scratch.md"]);
      assert.equal(merged.orchestrator?.blockShellWrites, true);

      // Null resets individual fields back to defaults
      writeRawHarnessFile(getConfigFilePath(cwd, "project"), {
        orchestrator: {
          policy: null,
          delegateTiers: null,
          intentKeywords: null,
          allowPaths: null,
          blockShellWrites: null,
        },
      });
      const resetCfg = loadHarnessConfig(cwd);
      assert.equal(resetCfg.orchestrator?.policy, "tier");
      assert.deepEqual(resetCfg.orchestrator?.delegateTiers, ["plan", "deep"]);
      assert.deepEqual(resetCfg.orchestrator?.allowPaths, []);
      assert.equal(resetCfg.orchestrator?.blockShellWrites, true);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      invalidateHarnessConfigCache();
    }
  });

  it("matchesOrchestratorIntent matches Chinese and case-insensitive ASCII keywords", () => {
    const keywords = ["编排", "派发", "orchestrate", "delegate", "dispatch", "  "];
    assert.equal(matchesOrchestratorIntent("请帮我编排这个需求", keywords), "编排");
    assert.equal(matchesOrchestratorIntent("把测试任务派发给 subagent", keywords), "派发");
    assert.equal(matchesOrchestratorIntent("Please ORCHESTRATE this refactor", keywords), "orchestrate");
    assert.equal(matchesOrchestratorIntent("Can you Delegate this task?", keywords), "delegate");
    assert.equal(matchesOrchestratorIntent("dispatch implementer now", keywords), "dispatch");
    assert.equal(matchesOrchestratorIntent("帮我解释一下这个函数", keywords), null);
    assert.equal(matchesOrchestratorIntent("", keywords), null);
    assert.equal(matchesOrchestratorIntent("dispatch", []), null);
  });

  it("resolveActiveTierId resolves by model, disambiguates shared models with override, and detects manual model switch", () => {
    const config = {
      commands: {},
      layout: {
        maxStackPanes: 3,
        taskFileThreshold: 2500,
        taskFileLineThreshold: 40,
        defaultWaitTimeout: 600,
        autoCloseOnDone: true,
      },
      tiers: {
        deep: { provider: "gv", model: "carbon", thinking: "high" as const },
        plan: { provider: "gv", model: "neon", thinking: "high" as const },
        fast: { provider: "gv", model: "helium", thinking: "high" as const },
        lite: { provider: "gv", model: "helium", thinking: "medium" as const },
      },
      roles: {},
    };

    assert.equal(resolveActiveTierId(config, { provider: "gv", id: "neon" }, null), "plan");
    assert.equal(resolveActiveTierId(config, { provider: "gv", id: "carbon" }, null), "deep");
    // Shared model disambiguated by tierOverride
    assert.equal(resolveActiveTierId(config, { provider: "gv", id: "helium" }, "lite"), "lite");
    assert.equal(resolveActiveTierId(config, { provider: "gv", id: "helium" }, "fast"), "fast");
    // Stale override ignored when model was manually changed to another tier
    assert.equal(resolveActiveTierId(config, { provider: "gv", id: "neon" }, "fast"), "plan");
    // No model provided -> falls back to override
    assert.equal(resolveActiveTierId(config, null, "deep"), "deep");
    // Unknown model with no override -> null
    assert.equal(resolveActiveTierId(config, { provider: "gv", id: "unknown" }, null), null);
  });

  it("evaluateOrchestratorDelegationState handles off, intent, tier, and strict policies", () => {
    const config = loadHarnessConfig(makeTempDir("herdr-eval-cwd-"));

    // off
    assert.deepEqual(
      evaluateOrchestratorDelegationState({
        config: { ...config, orchestrator: { ...config.orchestrator!, policy: "off" } },
        activeTierId: "plan",
        prompt: "编排派发",
      }),
      { locked: false, policy: "off", trigger: null, activeTierId: "plan", matchedKeyword: null },
    );

    // intent
    const intentCfg = { ...config, orchestrator: { ...config.orchestrator!, policy: "intent" as const } };
    const intentOff = evaluateOrchestratorDelegationState({
      config: intentCfg,
      activeTierId: "plan",
      prompt: "修复排序 bug",
    });
    assert.equal(intentOff.locked, false);
    assert.equal(intentOff.trigger, null);

    const intentOn = evaluateOrchestratorDelegationState({
      config: intentCfg,
      activeTierId: "fast",
      prompt: "请派发任务",
    });
    assert.equal(intentOn.locked, true);
    assert.equal(intentOn.trigger, "intent");
    assert.equal(intentOn.matchedKeyword, "派发");

    // tier (default): locked on delegateTiers OR intentKeywords
    const tierOnly = evaluateOrchestratorDelegationState({
      config,
      activeTierId: "plan",
      prompt: "修复排序 bug",
    });
    assert.equal(tierOnly.locked, true);
    assert.equal(tierOnly.trigger, "tier");
    assert.equal(tierOnly.activeTierId, "plan");
    assert.equal(tierOnly.matchedKeyword, null);

    const tierByIntent = evaluateOrchestratorDelegationState({
      config,
      activeTierId: "fast",
      prompt: "帮我并行实现这两个模块",
    });
    assert.equal(tierByIntent.locked, true);
    assert.equal(tierByIntent.trigger, "intent");
    assert.equal(tierByIntent.matchedKeyword, "并行实现");

    const tierBoth = evaluateOrchestratorDelegationState({
      config,
      activeTierId: "deep",
      prompt: "请 orchestrate 这个改造",
    });
    assert.equal(tierBoth.locked, true);
    assert.equal(tierBoth.trigger, "tier");
    assert.equal(tierBoth.matchedKeyword, "orchestrate");
    assert.deepEqual(tierBoth.triggers, ["tier", "intent"]);

    const tierUnlocked = evaluateOrchestratorDelegationState({
      config,
      activeTierId: "fast",
      prompt: "修复一个拼写错误",
    });
    assert.equal(tierUnlocked.locked, false);
    assert.equal(tierUnlocked.trigger, null);

    // strict + policyOverride
    const strictState = evaluateOrchestratorDelegationState({
      config,
      policyOverride: "strict",
      activeTierId: "fast",
      prompt: "hi",
    });
    assert.equal(strictState.locked, true);
    assert.equal(strictState.policy, "strict");
    assert.equal(strictState.trigger, "strict");
  });

  it("evaluateParentDelegationGuard blocks writes/shell-writes while exempting task dirs, allowPaths, git, tests, and hc", () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-delguard-agent-");
    const cwd = makeTempDir("herdr-delguard-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    invalidateHarnessConfigCache();

    try {
      writeRawHarnessFile(getConfigFilePath(cwd, "project"), {
        layout: { taskDir: ".custom-tasks" },
        orchestrator: {
          policy: "tier",
          allowPaths: ["docs/**", "scratch/notes.md"],
          blockShellWrites: true,
        },
      });
      const config = loadHarnessConfig(cwd);
      const lockedState = evaluateOrchestratorDelegationState({
        config,
        activeTierId: "plan",
        prompt: "implement feature",
      });
      assert.equal(lockedState.locked, true);

      // Blocked write/edit to source files
      const blockEdit = evaluateParentDelegationGuard({
        cwd,
        config,
        delegationState: lockedState,
        toolName: "edit",
        input: { path: "src/app.ts" },
      });
      assert.equal(blockEdit?.block, true);
      assert.match(String(blockEdit?.reason), /herdr_dispatch/);
      assert.match(String(blockEdit?.reason), /\/delegate off/);
      assert.match(String(blockEdit?.reason), /plan/);

      const blockWrite = evaluateParentDelegationGuard({
        cwd,
        config,
        delegationState: lockedState,
        toolName: "write",
        input: { path: "src/new.ts" },
      });
      assert.equal(blockWrite?.block, true);

      // Exempt global herdr-tasks, custom taskDir, and allowPaths
      assert.equal(
        evaluateParentDelegationGuard({
          cwd,
          config,
          delegationState: lockedState,
          toolName: "write",
          input: { path: path.join(agentDir, "herdr-tasks", "proj", "task.md") },
        }),
        undefined,
      );
      assert.equal(
        evaluateParentDelegationGuard({
          cwd,
          config,
          delegationState: lockedState,
          toolName: "write",
          input: { path: ".custom-tasks/spec.md" },
        }),
        undefined,
      );
      assert.equal(
        evaluateParentDelegationGuard({
          cwd,
          config,
          delegationState: lockedState,
          toolName: "edit",
          input: { path: "docs/design/arch.md" },
        }),
        undefined,
      );
      assert.equal(
        evaluateParentDelegationGuard({
          cwd,
          config,
          delegationState: lockedState,
          toolName: "edit",
          input: { path: "scratch/notes.md" },
        }),
        undefined,
      );

      // Shell write commands blocked
      for (const cmd of [
        "echo hello > src/a.ts",
        "rm -f src/a.ts",
        "sed -i 's/a/b/' src/a.ts",
        "hc file write src/a.ts",
        "cp a.ts b.ts",
      ]) {
        const res = evaluateParentDelegationGuard({
          cwd,
          config,
          delegationState: lockedState,
          toolName: "bash",
          input: { command: cmd },
        });
        assert.equal(res?.block, true, `expected shell command to be blocked: ${cmd}`);
      }

      // Read-only, tests, git, and hc commands ALWAYS allowed
      for (const cmd of [
        "ls -la && rg foo src/",
        "node --test",
        "npm test",
        "node --test test/orchestrator.test.ts 2>&1",
        "git status",
        "git diff --stat",
        'git add -A && git commit -m "feat: a -> b"',
        "git push",
        "hc wait --children any --timeout 600",
        "hc list --json",
        "echo ok > /dev/null",
      ]) {
        const res = evaluateParentDelegationGuard({
          cwd,
          config,
          delegationState: lockedState,
          toolName: "bash",
          input: { command: cmd },
        });
        assert.equal(res, undefined, `expected shell command to be allowed: ${cmd}`);
      }

      // blockShellWrites: false allows shell writes
      const allowShellCfg = {
        ...config,
        orchestrator: { ...config.orchestrator!, blockShellWrites: false },
      };
      assert.equal(
        evaluateParentDelegationGuard({
          cwd,
          config: allowShellCfg,
          delegationState: lockedState,
          toolName: "bash",
          input: { command: "touch tmp.txt" },
        }),
        undefined,
      );
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      invalidateHarnessConfigCache();
    }
  });

  it("enforces delegation lock in parent session with zero children and no HC_TERMINAL_ID, but never blocks sub-agents", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-lock-agent-");
    const cwd = makeTempDir("herdr-lock-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.HC_TERMINAL_ID;
    invalidateHarnessConfigCache();

    try {
      const lockedState = {
        locked: true,
        policy: "tier" as const,
        trigger: "tier" as const,
        activeTierId: "plan",
        matchedKeyword: null,
        triggers: ["tier" as const],
      };

      // Parent session with zero children and NO HC_TERMINAL_ID is STILL blocked
      let parentHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
      const parentPi: any = {
        on: (ev: string, fn: any) => {
          if (ev === "tool_call") parentHandler = fn;
        },
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
      };
      registerOrchestratorGuards(parentPi, null, {
        hasMaybeActiveChildren: () => false,
        getDelegationState: () => lockedState,
      });

      const parentBlock = await parentHandler!(
        { toolName: "edit", input: { path: "src/index.ts" } },
        { cwd },
      );
      assert.equal(parentBlock?.block, true);

      // Sub-agent implementer (writable: true) is NEVER blocked by delegation lock
      let subHandler: ((event: any, ctx: any) => Promise<any>) | undefined;
      const subPi: any = {
        on: (ev: string, fn: any) => {
          if (ev === "tool_call") subHandler = fn;
        },
        exec: async () => ({ code: 1, stdout: "", stderr: "" }),
      };
      registerOrchestratorGuards(subPi, "implementer", {
        getDelegationState: () => lockedState,
      });

      const subAllow = await subHandler!(
        { toolName: "edit", input: { path: "src/index.ts" } },
        { cwd },
      );
      assert.equal(subAllow, undefined);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });

  it("integrates before_agent_start, agent_end, /delegate, and footer status in herdrOrchestrator", async () => {
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevHcId = process.env.HC_TERMINAL_ID;
    const prevCwd = process.cwd();
    const agentDir = makeTempDir("herdr-e2e-del-agent-");
    const cwd = makeTempDir("herdr-e2e-del-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.HC_TERMINAL_ID;
    invalidateHarnessConfigCache();

    writeRawHarnessFile(path.join(agentDir, "harness.json"), {
      tiers: {
        plan: { provider: "mock", model: "m-plan", thinking: "high" },
        fast: { provider: "mock", model: "m-fast", thinking: "medium" },
      },
      orchestrator: {
        policy: "tier",
        delegateTiers: ["plan", "deep"],
        intentKeywords: ["编排", "dispatch"],
        allowPaths: ["notes/**"],
        blockShellWrites: true,
      },
    });

    const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any> | any>>();
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<any> | any }>();
    const notifications: string[] = [];
    const statuses: Array<string | undefined> = [];
    let activeModel = { provider: "mock", id: "m-fast" };

    const pi: any = {
      registerFlag: () => {},
      registerTool: () => {},
      registerCommand: (name: string, spec: any) => {
        commands.set(name, spec);
      },
      on: (event: string, fn: any) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      exec: async () => ({ code: 1, stdout: "", stderr: "" }),
      setModel: async (m: any) => {
        activeModel = m;
        return true;
      },
      setThinkingLevel: () => {},
    };

    const makeCtx = () => ({
      cwd,
      hasUI: true,
      model: activeModel,
      modelRegistry: {
        find: (provider: string, id: string) => ({ provider, id }),
      },
      ui: {
        notify: (msg: string) => notifications.push(msg),
        setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      },
    });

    try {
      process.chdir(cwd);
      herdrOrchestrator(pi, { deferredReapDelaysMs: [] });

      const beforeStart = handlers.get("before_agent_start")![0];
      const agentEnd = handlers.get("agent_end")![0];
      const toolCall = handlers.get("tool_call")![0];

      // 1. fast tier + normal prompt -> unlocked
      const res1 = await beforeStart(
        { type: "before_agent_start", messageType: "user", prompt: "修复拼写", systemPrompt: "BASE" },
        makeCtx(),
      );
      assert.equal(res1, undefined);
      assert.equal(await toolCall({ toolName: "edit", input: { path: "src/a.ts" } }, makeCtx()), undefined);

      // 2. fast tier + intent keyword -> locked for turn, cleared on agent_end
      const res2 = await beforeStart(
        { type: "before_agent_start", messageType: "user", prompt: "请编排实现", systemPrompt: "BASE" },
        makeCtx(),
      );
      assert.match(String(res2?.systemPrompt), /<orchestrator_delegation/);
      assert.equal(statuses.at(-1), "lock:intent");
      assert.equal((await toolCall({ toolName: "edit", input: { path: "src/a.ts" } }, makeCtx()))?.block, true);

      await agentEnd({ type: "agent_end", messages: [] }, makeCtx());
      assert.equal(statuses.at(-1), undefined);
      assert.equal(await toolCall({ toolName: "edit", input: { path: "src/a.ts" } }, makeCtx()), undefined);

      // 3. Switch via /plan -> locked by tier, persists across agent_end
      await commands.get("plan")!.handler("", makeCtx());
      assert.equal(statuses.at(-1), "lock:plan");
      assert.equal((await toolCall({ toolName: "edit", input: { path: "src/a.ts" } }, makeCtx()))?.block, true);

      const res3 = await beforeStart(
        { type: "before_agent_start", messageType: "user", prompt: "修复 bug", systemPrompt: "BASE" },
        makeCtx(),
      );
      assert.match(String(res3?.systemPrompt), /tier=plan/);

      // 4. /delegate off overrides session policy and unlocks immediately
      await commands.get("delegate")!.handler("off", makeCtx());
      assert.equal(statuses.at(-1), undefined);
      assert.equal(await toolCall({ toolName: "edit", input: { path: "src/a.ts" } }, makeCtx()), undefined);

      // 5. /delegate status reports overridden policy
      await commands.get("delegate")!.handler("status", makeCtx());
      assert.match(notifications.at(-1) ?? "", /off/);

      // 6. /delegate strict locks even on fast tier
      await commands.get("exec")!.handler("", makeCtx());
      await commands.get("delegate")!.handler("strict", makeCtx());
      assert.equal(statuses.at(-1), "lock:strict");
      assert.equal((await toolCall({ toolName: "write", input: { path: "src/b.ts" } }, makeCtx()))?.block, true);
    } finally {
      process.chdir(prevCwd);
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevHcId === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHcId;
      invalidateHarnessConfigCache();
    }
  });
});

describe("safeReportStem collision prevention", () => {
  it("preserves plain addresses and appends distinct SHA-1 suffixes for sanitized stems", () => {
    assert.equal(safeReportStem("t3d"), "t3d");
    const colon = safeReportStem("a:b");
    const slash = safeReportStem("a/b");
    const underscore = safeReportStem("a_b");
    assert.notEqual(colon, slash);
    assert.notEqual(colon, underscore);
    assert.notEqual(slash, underscore);
    assert.match(colon, /^a_b_[0-9a-f]{40}$/);
    assert.match(slash, /^a_b_[0-9a-f]{40}$/);
    assert.match(underscore, /^a_b_[0-9a-f]{40}$/);
  });
});

describe("shell guard hardening regressions", () => {
  it("blocks shell writes for read-only workers, subshells/blocks, and nested shell payloads", async () => {
    const { evaluateWorkerShellCommand } = await import("../src/guards.ts");

    const readonlyCtx = {
      roleId: "scout",
      writable: false,
      isolation: "none" as const,
      allowGitCommit: false,
    };
    const overlayCtx = {
      roleId: "implementer",
      writable: true,
      isolation: "overlay" as const,
      allowGitCommit: false,
    };

    // 1. Read-only role blocks redirections and destructive shell tools
    for (const cmd of [
      "echo x > a.ts",
      "rm -rf src",
      "sed -i 's/a/b/' a.ts",
    ]) {
      const res = evaluateWorkerShellCommand(cmd, readonlyCtx);
      assert.equal(res?.block, true, `expected read-only guard to block: ${cmd}`);
    }
    assert.equal(evaluateWorkerShellCommand("echo hi > /dev/null", readonlyCtx), undefined);
    assert.equal(evaluateWorkerShellCommand("git status", readonlyCtx), undefined);

    // 2. Subshell (...) and brace block { ...; }
    for (const cmd of [
      "(git reset --hard)",
      "{ rm -rf src; }",
      "(p4 revert //...)",
      "(hc kill t1)",
    ]) {
      const res = evaluateWorkerShellCommand(cmd, overlayCtx);
      assert.equal(res?.block, true, `expected subshell/block guard to block: ${cmd}`);
    }

    // 3. Nested shell payloads (-c / -Command / /c) under worker guard & parent delegation guard
    const dangerousNested = [
      'bash -c "rm -rf src"',
      'sh -c "git clean -fd"',
      'pwsh -Command "Remove-Item a.ts"',
      'cmd /c "del a.ts"',
    ];
    const delegationCfg = {
      policy: "strict" as const,
      delegateTiers: ["plan"],
      intentKeywords: ["dispatch"],
      allowPaths: ["notes/**"],
      blockShellWrites: true,
    };
    const guardConfig = {
      ...loadHarnessConfig(process.cwd()),
      orchestrator: delegationCfg,
    };
    const lockedState = {
      locked: true,
      policy: "strict" as const,
      trigger: "strict" as const,
    };
    for (const cmd of dangerousNested) {
      const wRes = evaluateWorkerShellCommand(cmd, overlayCtx);
      assert.equal(wRes?.block, true, `expected worker guard to block nested: ${cmd}`);
    }
    // Parent delegation guard exempts git commands by design, while blocking nested shell file writes
    for (const cmd of [
      'bash -c "rm -rf src"',
      'pwsh -Command "Remove-Item a.ts"',
      'cmd /c "del a.ts"',
    ]) {
      const pRes = evaluateParentDelegationGuard({
        cwd: process.cwd(),
        config: guardConfig,
        delegationState: lockedState,
        toolName: "bash",
        input: { command: cmd },
      });
      assert.equal(pRes?.block, true, `expected parent delegation guard to block nested: ${cmd}`);
    }

    // Safe nested shell command is allowed
    assert.equal(evaluateWorkerShellCommand('bash -c "git status && ls"', overlayCtx), undefined);
    assert.equal(
      evaluateParentDelegationGuard({
        cwd: process.cwd(),
        config: guardConfig,
        delegationState: lockedState,
        toolName: "bash",
        input: { command: 'bash -c "git status && ls"' },
      }),
      undefined,
    );
  });

  it("blocks parent bash redirection/write when hasActiveInprocWriter() is true", async () => {
    const cwd = makeTempDir("herdr-inproc-lock-cwd-");
    const prevHc = process.env.HC_TERMINAL_ID;
    delete process.env.HC_TERMINAL_ID;

    const handlers = new Map<string, Array<(event: any, ctx: any) => Promise<any> | any>>();
    const pi: any = {
      on: (event: string, fn: any) => {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    };

    try {
      let writerActive = true;
      registerOrchestratorGuards(pi, null, {
        hasActiveInprocWriter: () => writerActive,
      });

      const toolCall = handlers.get("tool_call")![0];
      const ctx = { cwd };

      const blockedRedir = await toolCall(
        { toolName: "bash", input: { command: "echo x > src/a.ts" } },
        ctx,
      );
      assert.equal(blockedRedir?.block, true);

      const blockedRm = await toolCall(
        { toolName: "bash", input: { command: "rm -rf src" } },
        ctx,
      );
      assert.equal(blockedRm?.block, true);

      const allowedRead = await toolCall(
        { toolName: "bash", input: { command: "git status" } },
        ctx,
      );
      assert.equal(allowedRead, undefined);

      writerActive = false;
      const allowedAfterDone = await toolCall(
        { toolName: "bash", input: { command: "echo x > src/a.ts" } },
        ctx,
      );
      assert.equal(allowedAfterDone, undefined);
    } finally {
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });
});

describe("matchesOrchestratorIntent precision regressions", () => {
  const keywords = ["派发", "dispatch", "delegate", "herdr_dispatch"];

  it("rejects paths, identifiers, backtick code, C# delegate syntax, and negations", () => {
    const negatives = [
      "请查看 src/scheduler/v2-dispatcher.ts 的逻辑",
      "检查 useDispatch 和 dispatchEvent 钩子",
      "解释 MulticastDelegate 类型",
      "不要直接调用 `herdr_dispatch` 工具",
      "C# 里 public delegate void Handler() 是什么",
      "不要派发子agent，直接改",
      "don't delegate this task, do it inline",
    ];
    for (const prompt of negatives) {
      assert.equal(
        matchesOrchestratorIntent(prompt, keywords),
        null,
        `expected NO match for: ${prompt}`,
      );
    }
  });

  it("still matches genuine positive delegation requests", () => {
    assert.ok(matchesOrchestratorIntent("请派发任务", keywords));
    assert.ok(matchesOrchestratorIntent("dispatch implementer to fix tests", keywords));
  });
});

describe("resolveCliToolsArg normalization & /roles edit v2 fields", () => {
  it("normalizes mixed +name / -name modifiers without leaking modifier tokens", () => {
    const removed = resolveCliToolsArg(["read", "bash", "-herdr_report"]);
    assert.equal(removed, "read,bash");
    assert.ok(!removed!.split(",").some((t) => t.startsWith("-") || t.startsWith("+")));

    const mixed = resolveCliToolsArg(["read", "+grep", "-bash"]);
    assert.equal(mixed, "read,grep,herdr_report");
    assert.ok(!mixed!.split(",").some((t) => t.startsWith("-") || t.startsWith("+")));
  });

  it("edits runtime, isolation, verify, and maxRepairTurns via /roles edit menu", async () => {
    const { registerRolesCommand } = await import("../src/roles-command.ts");
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-roles-v2-agent-");
    const cwd = makeTempDir("herdr-roles-v2-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    invalidateHarnessConfigCache();

    let rolesHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
    const pi: any = {
      registerCommand: (name: string, spec: any) => {
        if (name === "roles") rolesHandler = spec.handler;
      },
    };
    registerRolesCommand(pi);
    assert.ok(rolesHandler);

    const selectQueue: Array<(title: string, items: string[]) => string | undefined> = [
      (_t, items) => items.find((i) => i.startsWith("implementer")),
      (_t, items) => items.find((i) => /项目|project/i.test(i)) ?? items[0],
      (_t, items) => items.find((i) => i.startsWith("运行引擎 (runtime):")),
      () => "inproc",
      (_t, items) => items.find((i) => i.startsWith("写入隔离 (isolation):")),
      () => "overlay",
      (_t, items) => items.find((i) => i.startsWith("验证门禁 (verify):")),
      (_t, items) => items.find((i) => i.startsWith("修复重试轮数 (maxRepairTurns):")),
      (_t, items) => items.find((i) => i.includes("保存")),
    ];
    const inputQueue = ["npm test ;; npm run lint", "3"];
    const notifications: string[] = [];

    const ctx: any = {
      cwd,
      hasUI: true,
      ui: {
        select: async (title: string, items: string[]) => {
          const fn = selectQueue.shift();
          return fn ? fn(title, items) : undefined;
        },
        input: async () => inputQueue.shift(),
        notify: (msg: string) => notifications.push(msg),
      },
    };

    try {
      await rolesHandler!("edit", ctx);
      invalidateHarnessConfigCache();
      const cfg = loadHarnessConfig(cwd);
      assert.equal(cfg.roles.implementer.runtime, "inproc");
      assert.equal(cfg.roles.implementer.isolation, "overlay");
      assert.deepEqual(cfg.roles.implementer.verify, ["npm test", "npm run lint"]);
      assert.equal(cfg.roles.implementer.maxRepairTurns, 3);
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      invalidateHarnessConfigCache();
    }
  });
});

describe("PTY continueSession:false /new reset & reapFinishedWorkersWithRemaining", () => {
  it("reapFinishedWorkersWithRemaining calls hc ls once and returns both reaped and remaining", async () => {
    const { reapFinishedWorkersWithRemaining } = await import("../src/herdr-cli.ts");
    let lsCalls = 0;
    const killed: string[] = [];
    const details: Record<string, Record<string, unknown>> = {
      "t-done": {
        address: "t-done",
        name: "w-done",
        parent: "t-parent",
        state: "live",
        status: "idle",
        turn: 1,
        labels: {
          "orchestrator.parent": "t-parent",
          "orchestrator.role": "scout",
        },
      },
      "t-busy": {
        address: "t-busy",
        name: "w-busy",
        parent: "t-parent",
        state: "live",
        status: "working",
        turn: 2,
        labels: {
          "orchestrator.parent": "t-parent",
          "orchestrator.role": "implementer",
        },
      },
    };

    const pi: any = {
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "ls") {
          lsCalls++;
          return {
            code: 0,
            stdout: JSON.stringify({
              terminals: [
                { address: "t-done" },
                { address: "t-busy" },
              ],
            }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get") {
          const detail = details[args[1]];
          return detail
            ? { code: 0, stdout: JSON.stringify(detail), stderr: "" }
            : { code: 1, stdout: "", stderr: "not found" };
        }
        if (cmd === "hc" && args[0] === "kill") {
          killed.push(args[1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    const res = await reapFinishedWorkersWithRemaining(pi, "t-parent", true, {
      minTurnByAddress: new Map([["t-done", 0]]),
    });
    assert.equal(lsCalls, 1);
    assert.deepEqual(res.reaped, ["w-done"]);
    assert.deepEqual(killed, ["t-done"]);
    assert.deepEqual(res.remaining.map((c) => c.address), ["t-busy"]);
  });

  it("resets initialTurn to 0 after /new on reused turn:5 terminal so turn:1 idle is reaped", async () => {
    const prevHc = process.env.HC_TERMINAL_ID;
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const agentDir = makeTempDir("herdr-new-reset-agent-");
    const cwd = makeTempDir("herdr-new-reset-cwd-");
    process.env.HC_TERMINAL_ID = "t-parent";
    process.env.PI_CODING_AGENT_DIR = agentDir;
    invalidateHarnessConfigCache();

    let terminalTurn = 5;
    let terminalStatus = "idle";
    let sentNew = false;
    const killed: string[] = [];
    let dispatchTool: any;

    const getDetail = () => ({
      address: "t-reuse",
      name: "scout-t-parent",
      parent: "t-parent",
      state: "live",
      status: terminalStatus,
      turn: terminalTurn,
      labels: {
        "orchestrator.parent": "t-parent",
        "orchestrator.role": "scout",
      },
    });

    const pi: any = {
      registerFlag: () => {},
      registerCommand: () => {},
      on: () => {},
      registerTool: (t: any) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      getThinkingLevel: () => "medium",
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" && args[0] === "ls") {
          return {
            code: 0,
            stdout: JSON.stringify({ terminals: [{ address: "t-reuse" }] }),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "get") {
          return {
            code: 0,
            stdout: JSON.stringify(getDetail()),
            stderr: "",
          };
        }
        if (cmd === "hc" && args[0] === "send") {
          const dashIdx = args.indexOf("--");
          const msg = (dashIdx >= 0 ? args.slice(dashIdx + 1) : args.slice(2)).join(" ").trim();
          if (msg === "/new") {
            sentNew = true;
            terminalTurn = 0;
            terminalStatus = "idle";
          } else {
            terminalTurn = 1;
            terminalStatus = "idle";
          }
          return { code: 0, stdout: "", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "wait") {
          return { code: 0, stdout: JSON.stringify(getDetail()), stderr: "" };
        }
        if (cmd === "hc" && args[0] === "read") {
          return { code: 0, stdout: "done", stderr: "" };
        }
        if (cmd === "hc" && args[0] === "kill") {
          killed.push(args[1]);
          return { code: 0, stdout: "", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    try {
      herdrOrchestrator(pi, { deferredReapDelaysMs: [] });
      assert.ok(dispatchTool);

      const res = await dispatchTool.execute(
        "d-reset",
        { role: "scout", task: "inspect", wait: true, continueSession: false },
        undefined,
        undefined,
        {
          cwd,
          hasUI: false,
          model: { provider: "mock", id: "m-fast" },
          ui: { setStatus: () => {}, notify: () => {} },
        },
      );
      assert.equal(sentNew, true);
      assert.equal(res.details.status, "completed");
      assert.ok(killed.includes("t-reuse"));
    } finally {
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      invalidateHarnessConfigCache();
    }
  });
});
