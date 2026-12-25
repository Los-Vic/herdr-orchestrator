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
      return nextResolve(specifier, context);
    },
  });
}

const {
  BUILTIN_ROLES,
  getConfigFilePath,
  loadHarnessConfig,
  loadHarnessConfigWithSources,
  readRawHarnessFile,
  removeRoleFromConfig,
  resolveRoleModel,
  restoreRoleInConfig,
  saveRoleToConfig,
  saveTierToConfig,
} = await import("../src/config.ts");
const { stripShellDataPayloads } = await import("../src/guards.ts");
const {
  attachSplitLayout,
  closeWorkerTerminal,
  isChildAutoReapable,
  listChildTerminals,
  readTerminalOutput,
  reapFinishedWorkers,
} = await import("../src/herdr-cli.ts");
const { default: herdrOrchestrator, buildDispatchPayload } = await import("../src/index.ts");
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
    assert.match(res.messageToSend, /hc send t1 -- "<精炼摘要>"/);
  });

  it("deduplicates budget hint and hc send hint when already present", () => {
    const cwd = makeTempDir("herdr-payload-dedup-");
    const cfg = makeConfig(path.join(cwd, "tasks"), 2500, 40);
    const raw = "请分析并在 8 轮工具调用内收口。\n完成后用 hc send t1 汇报。";

    const res = buildDispatchPayload(cwd, cfg, "review", "reviewer", "t1", raw, 12);
    assert.equal(res.taskFile, null);
    assert.equal(res.messageToSend, raw);
  });

  it("stages task to Markdown file when exceeding char threshold or line threshold", () => {
    const cwd = makeTempDir("herdr-payload-stage-");
    const cfgChar = makeConfig(path.join(cwd, "tasks-char"), 120, 40);
    const longTask = "A".repeat(130);
    const charRes = buildDispatchPayload(cwd, cfgChar, "impl", "implementer", "t1", longTask);
    assert.ok(charRes.taskFile !== null);
    assert.ok(fs.existsSync(charRes.taskFile!));
    assert.match(charRes.messageToSend, /请先用 read 工具完整读取任务单/);
    assert.match(charRes.messageToSend, /hc send t1 -- "<精炼摘要>"/);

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
