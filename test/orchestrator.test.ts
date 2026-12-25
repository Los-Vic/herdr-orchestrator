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

const { loadHarnessConfig } = await import("../src/config.ts");
const { stripShellDataPayloads } = await import("../src/guards.ts");
const { listChildTerminals, readTerminalOutput } = await import("../src/herdr-cli.ts");
const { default: herdrOrchestrator, buildDispatchPayload } = await import("../src/index.ts");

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
    fs.writeFileSync(
      path.join(agentDir, "harness.json"),
      JSON.stringify({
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
      }),
      "utf8",
    );

    herdrOrchestrator(mockPi as never);

    return {
      dispatchTool: dispatchTool!,
      events,
      ctx,
      statusCalls,
      cleanup: () => {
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
