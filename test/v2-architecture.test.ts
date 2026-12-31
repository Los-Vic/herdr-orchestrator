import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "node:test";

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

const REAL_PI_NODE_MODULES =
  "C:/Users/Think/.pi/agent/install/releases/1.12.0/node_modules";

function resolveFromRealPiModules(specifier: string): string | null {
  if (
    !fs.existsSync(REAL_PI_NODE_MODULES) ||
    specifier.startsWith("node:") ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:") ||
    specifier.startsWith("data:") ||
    module.isBuiltin(specifier)
  ) {
    return null;
  }
  const parts = specifier.split("/");
  const pkgName = specifier.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  const subpath = specifier.slice(pkgName.length);
  const pkgDir = path.join(REAL_PI_NODE_MODULES, pkgName);
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) return null;

  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as {
    main?: string;
    module?: string;
    exports?: Record<string, unknown> | string;
  };
  const expKey = subpath ? `.${subpath}` : ".";
  let entryRel: string | undefined;
  if (typeof pkgJson.exports === "string" && expKey === ".") {
    entryRel = pkgJson.exports;
  } else if (pkgJson.exports && typeof pkgJson.exports === "object") {
    const target = (pkgJson.exports as Record<string, unknown>)[expKey];
    if (typeof target === "string") {
      entryRel = target;
    } else if (target && typeof target === "object") {
      const tObj = target as Record<string, unknown>;
      entryRel =
        (typeof tObj.import === "string" ? tObj.import : undefined) ??
        (typeof tObj.default === "string" ? tObj.default : undefined);
    }
  }
  if (!entryRel && !subpath) {
    entryRel = pkgJson.module ?? pkgJson.main ?? "index.js";
  }
  if (!entryRel) return null;
  const full = path.resolve(pkgDir, entryRel);
  return fs.existsSync(full) ? pathToFileURL(full).href : null;
}

if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      const realUrl = resolveFromRealPiModules(specifier);
      if (realUrl) {
        return {
          url: realUrl,
          shortCircuit: true,
        };
      }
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
  evaluateWorkerShellCommand,
  matchesOrchestratorIntent,
  registerOrchestratorGuards,
} = await import("../src/guards.ts");
const { CowOverlay, isInsideWorkspace } = await import("../src/isolation/cow-overlay.ts");
const { executeV2Dispatch } = await import("../src/scheduler/v2-dispatcher.ts");
const { mergeThreeWayText, mergeWorkerOverlays } = await import("../src/isolation/merge-engine.ts");
const {
  buildCleanP4ChangeForm,
  checkMissingUnityMetaWarnings,
  commitMergedFilesToPerforce,
  escapeP4FileSpec,
  hasP4ExclusiveLockType,
  parseP4ZtagFstat,
} = await import("../src/vcs/p4-adapter.ts");
const { invalidateVcsCache } = await import("../src/vcs/detector.ts");
const { executeDag, normalizeAndValidateDag } = await import("../src/scheduler/dag-scheduler.ts");
const { truncateVerifyOutput } = await import("../src/scheduler/verify-loop.ts");
const { default: herdrOrchestrator } = await import("../src/index.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  invalidateVcsCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    // Ensure any 0o444 simulated P4 read-only files are unlocked before rmSync on Windows
    const unlockRecursive = (p: string) => {
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) {
          for (const child of fs.readdirSync(p)) {
            unlockRecursive(path.join(p, child));
          }
        } else {
          fs.chmodSync(p, 0o666);
        }
      } catch {
        // ignore
      }
    };
    unlockRecursive(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CowOverlay & Perforce Read-Only / Binary / Formatting Guards", () => {
  it("edits 0o444 read-only files in memory without touching disk permissions, preserving UTF-8 BOM + CRLF", async () => {
    const cwd = makeTempDir("herdr-cow-ro-");
    const csPath = path.join(cwd, "Assets", "Scripts", "Player.cs");
    fs.mkdirSync(path.dirname(csPath), { recursive: true });

    const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const origBody = Buffer.from("using UnityEngine;\r\npublic class Player {\r\n  int hp = 100;\r\n}\r\n", "utf8");
    const origRaw = Buffer.concat([utf8Bom, origBody]);
    fs.writeFileSync(csPath, origRaw);
    fs.chmodSync(csPath, 0o444); // Simulate Perforce `noallwrite` read-only file!

    const overlay = new CowOverlay("impl-1", cwd);
    const ops = overlay.createToolOperations();

    // `edit.access` succeeds despite 0o444 read-only mode on disk
    await assert.doesNotReject(() => ops.edit.access(csPath));

    // Non-existent file still throws ENOENT
    await assert.rejects(
      () => ops.edit.access(path.join(cwd, "Assets", "Missing.cs")),
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );

    // LLM writes LF-only text without BOM -> CowOverlay preserves original UTF-8 BOM + CRLF
    await ops.edit.writeFile(
      csPath,
      "using UnityEngine;\npublic class Player {\n  int hp = 250;\n}\n",
    );

    // Disk file is completely untouched!
    assert.ok(fs.readFileSync(csPath).equals(origRaw));

    // Overlay read returns modified bytes with BOM + CRLF preserved
    const readBack = await ops.read.readFile(csPath);
    assert.equal(readBack[0], 0xef);
    assert.equal(readBack[1], 0xbb);
    assert.equal(readBack[2], 0xbf);
    assert.ok(readBack.toString("utf8").includes("int hp = 250;\r\n"));

    // Reverting back to original text drops no-op entry automatically
    await ops.edit.writeFile(
      csPath,
      "using UnityEngine;\npublic class Player {\n  int hp = 100;\n}\n",
    );
    assert.equal(overlay.size, 0);
  });

  it("blocks binary extensions and NUL-byte assets while allowing Unity Force-Text YAML prefabs", async () => {
    const cwd = makeTempDir("herdr-cow-bin-");
    const uasset = path.join(cwd, "Content", "Hero.uasset");
    const textPrefab = path.join(cwd, "Assets", "Prefabs", "UI.prefab");
    const binPrefab = path.join(cwd, "Assets", "Prefabs", "BinUI.prefab");
    fs.mkdirSync(path.dirname(uasset), { recursive: true });
    fs.mkdirSync(path.dirname(textPrefab), { recursive: true });

    fs.writeFileSync(uasset, Buffer.from("UE5ASSET"));
    fs.writeFileSync(textPrefab, "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1 &100\nGameObject:\n  m_Name: Panel\n", "utf8");
    fs.writeFileSync(binPrefab, Buffer.from([0x55, 0x6e, 0x69, 0x74, 0x79, 0x00, 0x01, 0x02]));

    const overlay = new CowOverlay("impl-1", cwd);

    await assert.rejects(() => overlay.writeFile(uasset, "hacked"), /二进制/);
    await assert.rejects(() => overlay.writeFile(binPrefab, "hacked"), /NUL 字节/);
    await assert.doesNotReject(() =>
      overlay.writeFile(
        textPrefab,
        "%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!1 &100\nGameObject:\n  m_Name: MainPanel\n",
      ),
    );
    assert.equal(overlay.size, 1);

    // Blocks workspace traversal
    await assert.rejects(
      () => overlay.writeFile(path.join(cwd, "..", "escape.txt"), "bad"),
      /超出当前工作区/,
    );
  });

  it("works directly with real @earendil-works/pi-coding-agent createEditToolDefinition on 0o444 read-only files", async () => {
    const realPiToolsPath =
      "C:/Users/Think/.pi/agent/install/releases/1.12.0/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/edit.js";
    if (!fs.existsSync(realPiToolsPath)) {
      return;
    }

    const { createEditToolDefinition } = await import(pathToFileURL(realPiToolsPath).href);
    const cwd = makeTempDir("herdr-real-pi-edit-");
    const targetFile = path.join(cwd, "Engine.cpp");
    fs.writeFileSync(targetFile, "void Init() {\r\n  int mode = 1;\r\n}\r\n", "utf8");
    fs.chmodSync(targetFile, 0o444);

    const overlay = new CowOverlay("impl-real", cwd);
    const editDef = createEditToolDefinition(cwd, {
      operations: overlay.createToolOperations().edit,
    });

    const res = await editDef.execute(
      "tc-1",
      {
        path: "Engine.cpp",
        edits: [{ oldText: "int mode = 1;", newText: "int mode = 2;" }],
      },
      undefined,
      undefined,
      { cwd },
    );

    assert.ok(res.details?.diff.includes("int mode = 2;"));
    assert.equal(fs.readFileSync(targetFile, "utf8"), "void Init() {\r\n  int mode = 1;\r\n}\r\n");
    assert.equal(
      (await overlay.readFile(targetFile)).toString("utf8"),
      "void Init() {\r\n  int mode = 2;\r\n}\r\n",
    );
  });
});

describe("3-Way Merge Engine (merge-engine.ts)", () => {
  it("cleanly auto-merges concurrent edits to different regions of the same file and deduplicates identical edits", async () => {
    const cwd = makeTempDir("herdr-merge-3w-");
    const headerPath = path.join(cwd, "Include", "Combat.h");
    fs.mkdirSync(path.dirname(headerPath), { recursive: true });
    const baseLines = [
      "#pragma once",
      "#include <vector>",
      "",
      "struct AttackSpec {",
      "  float damage = 10.0f;",
      "};",
      "",
      "struct DefenseSpec {",
      "  float armor = 5.0f;",
      "};",
      "",
    ];
    fs.writeFileSync(headerPath, baseLines.join("\r\n"), "utf8");

    const ov1 = new CowOverlay("impl-attack", cwd);
    const ov2 = new CowOverlay("impl-defense", cwd);

    // impl-attack edits AttackSpec (line 5)
    const lines1 = [...baseLines];
    lines1[4] = "  float damage = 25.0f;\n  float critRate = 0.2f;";
    await ov1.writeFile(headerPath, lines1.join("\n"));

    // impl-defense edits DefenseSpec (line 9)
    const lines2 = [...baseLines];
    lines2[8] = "  float armor = 12.0f;\n  float shield = 30.0f;";
    await ov2.writeFile(headerPath, lines2.join("\n"));

    const merged = await mergeWorkerOverlays([ov1, ov2]);
    assert.equal(merged.ok, true);
    assert.equal(merged.conflicts.length, 0);
    assert.equal(merged.mergedFiles.length, 1);
    assert.equal(merged.mergedFiles[0].autoMergedMultiWriter, true);

    const finalStr = merged.mergedFiles[0].mergedBuffer.toString("utf8");
    assert.ok(finalStr.includes("\r\n"), "preserves CRLF");
    assert.ok(finalStr.includes("float critRate = 0.2f;\r\n"));
    assert.ok(finalStr.includes("float shield = 30.0f;\r\n"));
  });

  it("detects true overlapping line conflicts accurately without touching disk", async () => {
    const cwd = makeTempDir("herdr-merge-conflict-");
    const cfgPath = path.join(cwd, "Config.lua");
    fs.writeFileSync(cfgPath, "return {\n  maxPlayers = 4,\n  tickRate = 30,\n}\n", "utf8");

    const ov1 = new CowOverlay("impl-1", cwd);
    const ov2 = new CowOverlay("impl-2", cwd);
    await ov1.writeFile(cfgPath, "return {\n  maxPlayers = 8,\n  tickRate = 30,\n}\n");
    await ov2.writeFile(cfgPath, "return {\n  maxPlayers = 16,\n  tickRate = 30,\n}\n");

    const merged = await mergeWorkerOverlays([ov1, ov2]);
    assert.equal(merged.ok, false);
    assert.equal(merged.conflicts.length, 1);
    assert.equal(merged.conflicts[0].relPath, "Config.lua");
    assert.equal(merged.conflicts[0].hunks[0].baseStartLine, 2);
    assert.ok(merged.conflicts[0].conflictPreview.includes("<<<<<<< impl-1"));
    assert.ok(merged.conflicts[0].conflictPreview.includes(">>>>>>> impl-2"));
  });

  it("handles large files (>4500 lines) via unique-anchor Patience decomposition", () => {
    const base = Array.from({ length: 2500 }, (_, i) => `int func_${i}() { return ${i}; }`);
    const ours = [...base];
    const theirs = [...base];
    ours[10] = "int func_10() { return 1000; }";
    theirs[2480] = "int func_2480() { return 248000; }";

    const res = mergeThreeWayText(
      base.join("\n"),
      ours.join("\n"),
      theirs.join("\n"),
      "w1",
      "w2",
    );
    assert.equal(res.ok, true);
    assert.ok(res.mergedText.includes("return 1000;"));
    assert.ok(res.mergedText.includes("return 248000;"));
  });
});

describe("Perforce VCS Adapter & P4/CoW Security Guards", () => {
  it("strips Default CL Files from p4 change -o, batch-checks out into isolated Pending CL, and warns on missing Unity .meta", async () => {
    const cwd = makeTempDir("herdr-p4-commit-");
    const existingCs = path.join(cwd, "Assets", "Scripts", "GameLoop.cs");
    const newCs = path.join(cwd, "Assets", "Scripts", "SkillSystem.cs");
    fs.mkdirSync(path.dirname(existingCs), { recursive: true });
    fs.writeFileSync(existingCs, "class GameLoop {}", "utf8");
    fs.chmodSync(existingCs, 0o444);

    const ov1 = new CowOverlay("impl-1", cwd);
    const ov2 = new CowOverlay("impl-2", cwd);
    await ov1.writeFile(existingCs, "class GameLoop { void Tick() {} }");
    await ov2.writeFile(newCs, "class SkillSystem {}");

    const merged = await mergeWorkerOverlays([ov1, ov2]);
    assert.equal(merged.ok, true);

    const p4Calls: Array<{ args: string[]; input?: string }> = [];
    const mockP4Exec = async (cmd: string, args: string[], opts?: { input?: string }) => {
      assert.equal(cmd, "p4");
      p4Calls.push({ args, input: opts?.input });

      if (args[0] === "-ztag" && args[1] === "fstat") {
        return {
          code: 0,
          stdout: [
            "... depotFile //depot/Game/Assets/Scripts/GameLoop.cs",
            `... clientFile ${existingCs}`,
            "... headType text",
            "",
          ].join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "change" && args[1] === "-o") {
        return {
          code: 0,
          stdout: [
            "Change:\tnew",
            "",
            "Client:\tthink-ws",
            "",
            "User:\tthink",
            "",
            "Status:\tnew",
            "",
            "Description:",
            "\t<enter description here>",
            "",
            "Files:",
            "\t//depot/Game/UnrelatedDirtyFile.cpp\t# edit",
            "",
          ].join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "change" && args[1] === "-i") {
        // Verify UnrelatedDirtyFile.cpp was stripped!
        assert.ok(!opts?.input?.includes("UnrelatedDirtyFile.cpp"));
        assert.ok(opts?.input?.includes("[herdr] 技能与主循环改造"));
        return { code: 0, stdout: "Change 71288 created.\n", stderr: "" };
      }
      if (args[0] === "edit") {
        // Simulate P4 unlocking OS read-only bit
        fs.chmodSync(existingCs, 0o666);
        return { code: 0, stdout: `${existingCs}#1 - opened for edit\n`, stderr: "" };
      }
      if (args[0] === "add") {
        return { code: 0, stdout: `${newCs}#1 - opened for add\n`, stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const commitRes = await commitMergedFilesToPerforce(mockP4Exec, merged.mergedFiles, {
      cwd,
      title: "技能与主循环改造",
      perforceConfig: { changelistPolicy: "isolated", warnMissingUnityMeta: true, timeoutMs: 5000 },
    });

    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.changelist, "71288");
    assert.equal(commitRes.createdChangelist, true);
    assert.deepEqual(commitRes.modifiedFiles, ["Assets/Scripts/GameLoop.cs"]);
    assert.deepEqual(commitRes.addedFiles, ["Assets/Scripts/SkillSystem.cs"]);
    assert.equal(fs.readFileSync(existingCs, "utf8"), "class GameLoop { void Tick() {} }");
    assert.equal(fs.readFileSync(newCs, "utf8"), "class SkillSystem {}");
    assert.ok(commitRes.warnings.some((w) => w.includes("SkillSystem.cs") && w.includes(".meta")));
    assert.ok(p4Calls.some((c) => c.args[0] === "edit" && c.args[1] === "-c" && c.args[2] === "71288"));
    assert.ok(p4Calls.some((c) => c.args[0] === "add" && c.args[2] === "-c" && c.args[3] === "71288"));
  });

  it("aborts cleanly before touching disk when another user holds a Perforce +l exclusive lock", async () => {
    const cwd = makeTempDir("herdr-p4-lock-");
    const prefab = path.join(cwd, "Assets", "Prefabs", "Boss.prefab");
    fs.mkdirSync(path.dirname(prefab), { recursive: true });
    fs.writeFileSync(prefab, "name: Boss\n", "utf8");
    fs.chmodSync(prefab, 0o444);

    const ov = new CowOverlay("impl-1", cwd);
    await ov.writeFile(prefab, "name: MegaBoss\n");
    const merged = await mergeWorkerOverlays([ov]);

    const mockP4Exec = async (_cmd: string, args: string[]) => {
      if (args[0] === "-ztag" && args[1] === "fstat") {
        return {
          code: 0,
          stdout: [
            "... depotFile //depot/Game/Assets/Prefabs/Boss.prefab",
            `... clientFile ${prefab}`,
            "... headType text+l",
            "... otherOpen0 artist_zhang@art-pc",
            "",
          ].join("\n"),
          stderr: "",
        };
      }
      assert.fail(`Unexpected p4 call after +l lock conflict: ${args.join(" ")}`);
    };

    const res = await commitMergedFilesToPerforce(mockP4Exec, merged.mergedFiles, { cwd });
    assert.equal(res.ok, false);
    assert.equal(res.failureKind, "exclusive_lock");
    assert.match(String(res.errorMessage), /artist_zhang@art-pc/);
    assert.equal(fs.readFileSync(prefab, "utf8"), "name: Boss\n");
  });

  it("enforces P4 sub-agent mutation guards, CoW shell redirection guards, and parent P4 collision locks", async () => {
    // Sub-agent P4 command blocking
    const p4EditVerdict = evaluateWorkerShellCommand("p4 -c 71252 edit Assets/Foo.cs", {
      roleId: "implementer",
      writable: true,
      isolation: "none",
    });
    assert.equal(p4EditVerdict?.block, true);
    assert.match(p4EditVerdict!.reason, /Perforce/);

    // Read-only `p4 info` / `p4 fstat` is allowed
    assert.equal(
      evaluateWorkerShellCommand("p4 fstat Assets/Foo.cs", {
        roleId: "scout",
        writable: false,
      }),
      undefined,
    );

    // CoW Overlay shell write blocking vs `2>/dev/null` / `2>&1` allowance
    assert.equal(
      evaluateWorkerShellCommand("rg Player Assets/ 2>/dev/null | head -n 20 2>&1", {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
      }),
      undefined,
    );
    assert.equal(
      evaluateWorkerShellCommand("echo hacked > Assets/Foo.cs", {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
      })?.block,
      true,
    );
    assert.equal(
      evaluateWorkerShellCommand("sed -i 's/a/b/g' Assets/Foo.cs", {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
      })?.block,
      true,
    );

    // Escape helpers
    assert.equal(escapeP4FileSpec("Assets/UI@2x#1.png"), "Assets/UI%402x%231.png");
    assert.equal(hasP4ExclusiveLockType("binary+l"), true);
    assert.equal(hasP4ExclusiveLockType("text+ko"), false);
    assert.equal(hasP4ExclusiveLockType("ctext"), false);
    assert.equal(parseP4ZtagFstat("... depotFile //a/b\n... headType text+kl\n")[0].headType, "text+kl");
    assert.ok(!buildCleanP4ChangeForm("", "test").includes("Files:"));
    assert.equal(checkMissingUnityMetaWarnings([]).length, 0);

    // Parent P4 revert collision lock when active child writer is working
    const prevHc = process.env.HC_TERMINAL_ID;
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const cwd = makeTempDir("herdr-p4-guard-");
    const agentDir = makeTempDir("herdr-p4-agent-");
    process.env.HC_TERMINAL_ID = "p-main";
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      let handler: Function | undefined;
      registerOrchestratorGuards(
        {
          on: (ev: string, fn: Function) => {
            if (ev === "tool_call") handler = fn;
          },
          exec: async (_cmd: string, args: string[]) => {
            if (args[0] === "get" && args[1] === "impl") {
              return {
                code: 0,
                stdout: JSON.stringify({
                  address: "t-impl",
                  name: "impl",
                  state: "live",
                  status: "working",
                  labels: { "orchestrator.parent": "p-main", writable: "true" },
                }),
                stderr: "",
              };
            }
            return { code: 1, stdout: "", stderr: "" };
          },
        } as never,
        null,
        { hasMaybeActiveChildren: () => true },
      );

      const blockedP4Revert = await handler!(
        { toolName: "bash", input: { command: "p4 revert //depot/..." } },
        { cwd },
      );
      assert.equal(blockedP4Revert?.block, true);
    } finally {
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
    }
  });
});

describe("End-to-End v2 Dispatcher: Parallel Inproc + P4 Recovery Bundle + Verify Auto-Repair + DAG", () => {
  it("runs parallel implementers + DAG dataflow + verify auto-repair into a single P4 Pending CL, and supports /workers apply on P4 auth failure", async () => {
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    const agentDir = makeTempDir("herdr-v2-e2e-agent-");
    const cwd = makeTempDir("herdr-v2-e2e-cwd-");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.HC_TERMINAL_ID; // Works even without Herdr PTY!

    // Setup simulated P4 workspace with .p4config and a 0o444 read-only shared source file
    fs.writeFileSync(path.join(cwd, ".p4config"), "P4CLIENT=game-ws\n", "utf8");
    const sharedFile = path.join(cwd, "src", "Registry.ts");
    fs.mkdirSync(path.dirname(sharedFile), { recursive: true });
    const initialRegistry = [
      "// Module Registry",
      "export const AUTH_ENABLED = false;",
      "// --- middle ---",
      "export const BILLING_ENABLED = false;",
      "",
    ].join("\r\n");
    fs.writeFileSync(sharedFile, initialRegistry, "utf8");
    fs.chmodSync(sharedFile, 0o444);

    let p4LoggedOut = true;
    const createdCls: string[] = [];
    const p4EditedFiles: string[] = [];

    const mockVcsExec = async (cmd: string, args: string[], opts?: { input?: string }) => {
      if (cmd === "p4" && args[0] === "-ztag" && args[1] === "info") {
        return {
          code: 0,
          stdout: `... clientName game-ws\n... clientRoot ${cwd}\n... userName dev\n`,
          stderr: "",
        };
      }
      if (cmd === "p4" && p4LoggedOut) {
        return {
          code: 1,
          stdout: "",
          stderr: "Perforce password (P4PASSWD) invalid or unset.",
        };
      }
      if (cmd === "p4" && args[0] === "-ztag" && args[1] === "fstat") {
        return {
          code: 0,
          stdout: `... depotFile //depot/src/Registry.ts\n... clientFile ${sharedFile}\n... headType text\n\n`,
          stderr: "",
        };
      }
      if (cmd === "p4" && args[0] === "change" && args[1] === "-o") {
        return {
          code: 0,
          stdout: "Change:\tnew\nDescription:\n\t<enter>\nFiles:\n\t//depot/other.ts\t# edit\n",
          stderr: "",
        };
      }
      if (cmd === "p4" && args[0] === "change" && args[1] === "-i") {
        assert.ok(!opts?.input?.includes("other.ts"));
        const cl = String(71300 + createdCls.length);
        createdCls.push(cl);
        return { code: 0, stdout: `Change ${cl} created.\n`, stderr: "" };
      }
      if (cmd === "p4" && args[0] === "edit") {
        fs.chmodSync(sharedFile, 0o666);
        p4EditedFiles.push(...args);
        return { code: 0, stdout: "opened for edit\n", stderr: "" };
      }
      if (cmd === "p4" && args[0] === "add") {
        return { code: 0, stdout: "opened for add\n", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const executionTimeline: string[] = [];
    let verifyCheckCount = 0;

    let dispatchTool: { execute: Function } | undefined;
    let workersCmd: { handler: Function } | undefined;
    const notifications: string[] = [];

    const mockPi = {
      registerFlag: () => {},
      registerCommand: (name: string, spec: { handler: Function }) => {
        if (name === "workers") workersCmd = spec;
      },
      getThinkingLevel: () => "medium",
      on: () => {},
      registerTool: (tool: { name: string; execute: Function }) => {
        if (tool.name === "herdr_dispatch") dispatchTool = tool;
      },
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    };

    herdrOrchestrator(mockPi as never, {
      vcsExec: mockVcsExec,
      verifyShellExec: async (cmd) => {
        verifyCheckCount += 1;
        const content = fs.readFileSync(sharedFile, "utf8");
        if (cmd === "check-syntax" && content.includes("SYNTAX_BUG")) {
          return { code: 1, stdout: "", stderr: "Registry.ts:4: error TS1005: SYNTAX_BUG found" };
        }
        return { code: 0, stdout: "All checks green", stderr: "" };
      },
      inprocSessionFactory: async (params) => ({
        runTurn: async (promptText) => {
          executionTimeline.push(`start:${params.workerId}`);
          if (params.workerId === "s_fast") {
            await new Promise((r) => setTimeout(r, 10));
            executionTimeline.push("end:s_fast");
            return {
              report: "AUTH_TOKEN_READY",
              reportStatus: "done",
              deliveredVia: "herdr_report",
              turns: 1,
            };
          }
          if (params.workerId === "s_slow") {
            await new Promise((r) => setTimeout(r, 90));
            executionTimeline.push("end:s_slow");
            return {
              report: "BILLING_HOOK_READY",
              reportStatus: "done",
              deliveredVia: "herdr_report",
              turns: 1,
            };
          }
          if (params.workerId === "i_auth") {
            // Must receive interpolated {{s_fast.report}} AND start BEFORE s_slow finishes!
            assert.ok(promptText.includes("AUTH_TOKEN_READY"));
            const cur = (await params.overlay!.readFile(sharedFile)).toString("utf8");
            await params.overlay!.writeFile(
              sharedFile,
              cur.replace("AUTH_ENABLED = false;", "AUTH_ENABLED = true;"),
            );
            executionTimeline.push("end:i_auth");
            return {
              report: "Enabled auth flag",
              reportStatus: "done",
              deliveredVia: "herdr_report",
              turns: 2,
            };
          }
          if (params.workerId === "i_bill") {
            assert.ok(promptText.includes("BILLING_HOOK_READY"));
            const cur = (await params.overlay!.readFile(sharedFile)).toString("utf8");
            // Intentionally introduce a syntax error that `verify` will catch and auto-repair!
            await params.overlay!.writeFile(
              sharedFile,
              cur.replace("BILLING_ENABLED = false;", "BILLING_ENABLED = true; // SYNTAX_BUG"),
            );
            executionTimeline.push("end:i_bill");
            return {
              report: "Enabled billing flag",
              reportStatus: "done",
              deliveredVia: "herdr_report",
              turns: 2,
            };
          }
          if (params.workerId.startsWith("repair-")) {
            assert.ok(promptText.includes("TS1005: SYNTAX_BUG"));
            const cur = (await params.overlay!.readFile(sharedFile)).toString("utf8");
            await params.overlay!.writeFile(sharedFile, cur.replace(" // SYNTAX_BUG", ""));
            executionTimeline.push(`end:${params.workerId}`);
            return {
              report: "Removed SYNTAX_BUG",
              reportStatus: "done",
              deliveredVia: "herdr_report",
              turns: 1,
            };
          }
          if (params.workerId === "final_review") {
            // Runs AFTER wave flush + verify auto-repair! Sees clean merged disk file!
            const diskNow = fs.readFileSync(sharedFile, "utf8");
            assert.ok(diskNow.includes("AUTH_ENABLED = true;"));
            assert.ok(diskNow.includes("BILLING_ENABLED = true;"));
            assert.ok(!diskNow.includes("SYNTAX_BUG"));
            executionTimeline.push("end:final_review");
            return {
              report: "LGTM: both flags enabled and syntax clean",
              reportStatus: "done",
              deliveredVia: "herdr_report",
              turns: 1,
            };
          }
          return { report: "ok", reportStatus: "done", deliveredVia: "herdr_report", turns: 1 };
        },
        dispose: () => {},
      }),
    });

    const ctx = {
      cwd,
      hasUI: true,
      model: { provider: "google-vertex", id: "gemini-4-carbon" },
      ui: {
        setStatus: () => {},
        notify: (msg: string) => notifications.push(msg),
        select: async () => undefined,
      },
    };

    try {
      // 1. First test P4 logged-out failure -> preserves bundle without touching disk!
      const failedP4Run = await dispatchTool!.execute(
        "call-offline-test",
        {
          title: "断网保护测试",
          workers: [{ id: "i_auth", role: "implementer", task: "AUTH_TOKEN_READY" }],
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(failedP4Run.details.status, "failed");
      assert.ok(failedP4Run.details.bundleId);
      assert.equal(fs.readFileSync(sharedFile, "utf8"), initialRegistry);

      // Simulate `p4 login` succeeding, then `/workers bundles` & `/workers apply`!
      p4LoggedOut = false;
      await workersCmd!.handler("bundles", ctx);
      assert.ok(notifications.some((n) => n.includes(String(failedP4Run.details.bundleId))));

      await workersCmd!.handler(`apply ${failedP4Run.details.bundleId}`, ctx);
      assert.ok(notifications.some((n) => n.includes("P4 CL #71300")));
      assert.ok(fs.readFileSync(sharedFile, "utf8").includes("AUTH_ENABLED = true;"));

      // Reset file to initial read-only state for the full 5-node DAG + Verify Self-Heal test!
      fs.chmodSync(sharedFile, 0o666);
      fs.writeFileSync(sharedFile, initialRegistry, "utf8");
      fs.chmodSync(sharedFile, 0o444);
      executionTimeline.length = 0;

      // 2. Full 5-node DAG: s_fast -> i_auth (starts BEFORE s_slow ends!) + s_slow -> i_bill -> 3-way merge -> verify fails -> auto-repair into SAME CL #71301 -> verify passes -> final_review!
      const dagRes = await dispatchTool!.execute(
        "call-full-dag",
        {
          title: "鉴权与计费并发升级",
          verify: ["check-syntax"],
          maxRepairTurns: 2,
          nodes: [
            { id: "s_fast", role: "scout", task: "quick auth recon" },
            { id: "s_slow", role: "scout", task: "deep billing recon" },
            {
              id: "i_auth",
              role: "implementer",
              dependsOn: ["s_fast"],
              task: "Apply auth: {{s_fast.report}}",
            },
            {
              id: "i_bill",
              role: "implementer",
              dependsOn: ["s_slow"],
              task: "Apply billing: {{s_slow.report}}",
            },
            {
              id: "final_review",
              role: "reviewer",
              dependsOn: ["i_auth", "i_bill"],
              task: "Review merged changes",
            },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      assert.equal(dagRes.details.status, "completed");
      assert.equal(dagRes.details.changelist, "71301");
      // Verify ONLY ONE new CL (#71301) was created for BOTH initial merge AND repair commit!
      assert.deepEqual(createdCls, ["71300", "71301"]);
      assert.equal(verifyCheckCount, 2); // Failed round 1, auto-repaired, passed round 2!

      // Prove opportunistic dataflow: i_auth started BEFORE s_slow finished!
      const idxStartIAuth = executionTimeline.indexOf("start:i_auth");
      const idxEndSSlow = executionTimeline.indexOf("end:s_slow");
      assert.ok(
        idxStartIAuth >= 0 && idxStartIAuth < idxEndSSlow,
        `Expected i_auth to start before s_slow ended, got timeline: ${executionTimeline.join(" -> ")}`,
      );

      // 3. Prove `blocked` upstream short-circuits downstream nodes cleanly
      const dagSpecs = normalizeAndValidateDag([
        { id: "a", role: "scout", task: "check", writable: false, usesOverlay: false, meta: {} },
        {
          id: "b",
          role: "implementer",
          task: "use {{a.report}}", // auto-wires dependency on `a`!
          writable: true,
          usesOverlay: true,
          meta: {},
        },
      ]);
      assert.deepEqual(dagSpecs[1].dependsOn, ["a"]);

      const blockedRun = await executeDag({
        nodes: dagSpecs,
        executeNode: async (n) => {
          if (n.id === "a") return { status: "blocked", report: "API spec missing", result: {} };
          assert.fail("Downstream node `b` must be skipped when `a` is blocked!");
        },
      });
      assert.equal(blockedRun.status, "blocked");
      assert.equal(blockedRun.outcomes[0].status, "blocked");
      assert.equal(blockedRun.outcomes[1].status, "skipped");

      // Cycle detection rejects cyclic graphs
      assert.throws(
        () =>
          normalizeAndValidateDag([
            { id: "x", role: "scout", task: "1", writable: false, usesOverlay: false, dependsOn: ["y"], meta: {} },
            { id: "y", role: "scout", task: "2", writable: false, usesOverlay: false, dependsOn: ["x"], meta: {} },
          ]),
        /环路/,
      );
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });
});

describe("Hybrid smart routing (Strategy A) & inproc structured live telemetry", () => {
  it("routes plain wait:true tasks to PTY when HC_TERMINAL_ID is set, and to inproc only when triggered", async () => {
    const cwd = makeTempDir("herdr-routing-");
    const agentDir = makeTempDir("herdr-routing-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "term-parent-1";

    let inprocCalls = 0;
    let ptyExecCalls = 0;
    let dispatchTool:
      | {
          name: string;
          execute: (
            id: string,
            params: Record<string, unknown>,
            signal: AbortSignal | undefined,
            onUpdate: ((u: { details?: Record<string, unknown> }) => void) | undefined,
            ctx: Record<string, unknown>,
          ) => Promise<{ details: Record<string, unknown> }>;
        }
      | undefined;

    const fakePi = {
      on: () => {},
      registerTool: (t: typeof dispatchTool) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      registerCommand: () => {},
      registerFlag: () => {},
      getThinkingLevel: () => "medium",
      exec: async () => {
        ptyExecCalls += 1;
        return { code: 1, stdout: "", stderr: "PTY_SENTINEL" };
      },
    };

    herdrOrchestrator(fakePi as never, {
      inprocSessionFactory: async () => {
        inprocCalls += 1;
        return {
          runTurn: async () => ({
            report: "inproc ok",
            reportStatus: "done" as const,
            deliveredVia: "herdr_report" as const,
            turns: 1,
          }),
          dispose: () => {},
        };
      },
    });

    const ctx = {
      cwd,
      hasUI: true,
      model: { provider: "google-vertex", id: "gemini-4-carbon" },
      ui: {
        setStatus: () => {},
        notify: () => {},
        select: async () => undefined,
      },
    };

    try {
      assert.ok(dispatchTool);

      // 1) Plain wait:true scout with runtime: "auto" inside Herdr -> must NOT enter inproc!
      await assert.rejects(
        () =>
          dispatchTool!.execute(
            "route-plain",
            { role: "scout", task: "find files", wait: true },
            undefined,
            undefined,
            ctx,
          ),
      );
      assert.equal(inprocCalls, 0);
      assert.ok(ptyExecCalls > 0);

      // 2) Explicit runtime: "inproc" -> MUST enter inproc!
      inprocCalls = 0;
      const explicitRes = await dispatchTool!.execute(
        "route-explicit-inproc",
        { role: "scout", task: "find files", runtime: "inproc", wait: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(explicitRes.details.status, "completed");
      assert.equal(inprocCalls, 1);

      // 3) Explicit nodes / verify / overlay -> MUST enter inproc!
      inprocCalls = 0;
      const dagRes = await dispatchTool!.execute(
        "route-dag",
        {
          nodes: [{ id: "s1", role: "scout", task: "scan" }],
        },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(dagRes.details.status, "completed");
      assert.equal(inprocCalls, 1);

      inprocCalls = 0;
      const verifyRes = await dispatchTool!.execute(
        "route-verify",
        { role: "scout", task: "scan", verify: ["echo ok"] },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(verifyRes.details.status, "completed");
      assert.equal(inprocCalls, 1);

      inprocCalls = 0;
      const overlayRes = await dispatchTool!.execute(
        "route-overlay",
        { role: "implementer", task: "edit", isolation: "overlay" },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(overlayRes.details.status, "completed");
      assert.equal(inprocCalls, 1);

      // 4) layout.defaultRuntime: "inproc" in .pi/harness.json -> plain wait:true enters inproc!
      const cfgDir = path.join(cwd, ".pi");
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(cfgDir, "harness.json"),
        JSON.stringify({ layout: { defaultRuntime: "inproc" } }),
        "utf8",
      );
      inprocCalls = 0;
      const defaultInprocRes = await dispatchTool!.execute(
        "route-layout-default-inproc",
        { role: "scout", task: "find files", wait: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(defaultInprocRes.details.status, "completed");
      assert.equal(inprocCalls, 1);
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });

  it("emits structured turn, activity, startedAt, runtime in onUpdate and durationMs on final workers", async () => {
    const cwd = makeTempDir("herdr-tel-");
    const agentDir = makeTempDir("herdr-tel-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "term-parent-tel";

    let dispatchTool:
      | {
          name: string;
          execute: (
            id: string,
            params: Record<string, unknown>,
            signal: AbortSignal | undefined,
            onUpdate: ((u: { details?: Record<string, unknown> }) => void) | undefined,
            ctx: Record<string, unknown>,
          ) => Promise<{ details: Record<string, unknown> }>;
        }
      | undefined;

    const fakePi = {
      on: () => {},
      registerTool: (t: typeof dispatchTool) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      registerCommand: () => {},
      registerFlag: () => {},
      getThinkingLevel: () => "medium",
      exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    };

    herdrOrchestrator(fakePi as never, {
      inprocSessionFactory: async (params) => ({
        runTurn: async () => {
          params.onProgress?.({ turn: 2, activity: "grep:foo" });
          await new Promise((r) => setTimeout(r, 15));
          return {
            report: "done",
            reportStatus: "done" as const,
            deliveredVia: "herdr_report" as const,
            turns: 2,
          };
        },
        dispose: () => {},
      }),
    });

    const ctx = {
      cwd,
      hasUI: true,
      model: { provider: "google-vertex", id: "gemini-4-carbon" },
      ui: {
        setStatus: () => {},
        notify: () => {},
        select: async () => undefined,
      },
    };

    const updates: Array<Record<string, unknown>> = [];
    try {
      const res = await dispatchTool!.execute(
        "tel-1",
        {
          nodes: [{ id: "n1", role: "scout", task: "scan" }],
        },
        undefined,
        (u) => {
          if (u.details) updates.push(u.details);
        },
        ctx,
      );
      assert.equal(res.details.status, "completed");

      const runningWithProgress = updates.find((u) => {
        const terms = u.terminals as Array<Record<string, unknown>> | undefined;
        return terms?.some(
          (t) =>
            t.id === "n1" &&
            t.runtime === "inproc" &&
            t.turn === 2 &&
            t.activity === "grep:foo" &&
            typeof t.startedAt === "number",
        );
      });
      assert.ok(
        runningWithProgress,
        `Expected an onUpdate with structured turn/activity/startedAt/runtime, got: ${JSON.stringify(updates)}`,
      );

      const workers = res.details.workers as Array<Record<string, unknown>>;
      assert.equal(workers.length, 1);
      assert.equal(typeof workers[0].startedAt, "number");
      assert.equal(typeof workers[0].finishedAt, "number");
      assert.equal(typeof workers[0].durationMs, "number");
      assert.ok((workers[0].durationMs as number) >= 0);
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });

  it("supports inprocExtensions config loading, createInprocExtension context injection, toolSummary friction & full usage passthrough", async () => {
    const cwd = makeTempDir("herdr-v2-ext-");
    const agentDir = makeTempDir("herdr-v2-ext-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "t88";

    try {
      const extA = path.join(cwd, "ext-a.mjs");
      const extB = path.join(cwd, "ext-b.mjs");
      fs.writeFileSync(
        extA,
        `export function createInprocExtension(workerCtx) {
           return function extAFactory(pi) {
             pi.__capturedCtx = workerCtx;
           };
         }\n`,
        "utf8",
      );
      fs.writeFileSync(
        extB,
        `export default function extBFactory(pi) {
           pi.__defaultLoaded = true;
         }\n`,
        "utf8",
      );

      fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
      fs.writeFileSync(
        path.join(cwd, ".pi", "harness.json"),
        JSON.stringify({
          inprocExtensions: ["./ext-a.mjs"],
          roles: {
            scout: {
              inprocExtensions: ["./ext-b.mjs", "./ext-a.mjs"],
            },
          },
        }),
        "utf8",
      );

      const { loadHarnessConfig, resolveEffectiveInprocExtensions } = await import(
        "../src/config.ts"
      );
      const { loadInprocExtensionFactories, normalizeInprocErrorKey } = await import(
        "../src/runtime/inproc-runner.ts"
      );

      const cfg = loadHarnessConfig(cwd);
      assert.deepEqual(cfg.inprocExtensions, ["./ext-a.mjs"]);
      const effective = resolveEffectiveInprocExtensions(cfg, cfg.roles.scout, cwd);
      assert.equal(effective.length, 2);
      assert.equal(path.normalize(effective[0]), path.normalize(extA));
      assert.equal(path.normalize(effective[1]), path.normalize(extB));

      const missingPath = path.join(cwd, "does-not-exist.mjs");
      const loaded = await loadInprocExtensionFactories([...effective, missingPath], {
        workerId: "w1",
        role: "implementer",
        writable: true,
        isolation: "overlay",
        cwd,
      });
      assert.equal(loaded.factories.length, 2);
      assert.equal(loaded.warnings.length, 1);
      assert.match(loaded.warnings[0], /does-not-exist\.mjs/);

      const fakePi: Record<string, unknown> = {};
      loaded.factories[0](fakePi as any);
      loaded.factories[1](fakePi as any);
      assert.deepEqual(fakePi.__capturedCtx, {
        workerId: "w1",
        role: "implementer",
        writable: true,
        isolation: "overlay",
        cwd,
      });
      assert.equal(fakePi.__defaultLoaded, true);

      assert.equal(
        normalizeInprocErrorKey("read", "ENOENT: no such file E:\\Repo\\Foo.cs:123"),
        "read:ENOENT: no such file <path>",
      );

      // Verify v2-dispatcher forwards inprocExtensions, usage.totalTokens/cacheHitPct & toolSummary
      let receivedExtensions: readonly string[] | undefined;
      let dispatchTool: any;
      const { default: registerOrchestrator } = await import("../src/index.ts");
      registerOrchestrator(
        {
          on: () => {},
          registerTool: (tool: any) => {
            if (tool.name === "herdr_dispatch") dispatchTool = tool;
          },
          registerCommand: () => {},
          registerFlag: () => {},
          getFlag: () => undefined,
          getThinkingLevel: () => "medium",
          exec: async () => ({ code: 0, stdout: "", stderr: "" }),
        } as any,
        {
          inprocSessionFactory: async (params: any) => {
            receivedExtensions = params.inprocExtensions;
            params.onWarning?.("test warning");
            return {
              runTurn: async () => ({
                report: "done",
                reportStatus: "done",
                deliveredVia: "herdr_report",
                turns: 3,
                usage: {
                  cost: 0.25,
                  contextPercent: 12,
                  contextTokens: 12000,
                  contextWindow: 100000,
                  outputTokens: 800,
                  totalTokens: 15000,
                  cacheHitPct: 82,
                  tokPerSec: 120,
                },
                toolSummary: {
                  calls: 7,
                  errors: 3,
                  friction: [
                    { key: "bash:KeyError: 'foo'", tool: "bash", count: 3, sample: "KeyError: 'foo'" },
                  ],
                },
              }),
              dispose: () => {},
            };
          },
        },
      );

      const res = await dispatchTool.execute(
        "ext-1",
        { role: "scout", task: "audit", runtime: "inproc", wait: true },
        undefined,
        undefined,
        {
          cwd,
          hasUI: true,
          model: { provider: "google-vertex", id: "gemini-4-carbon" },
          ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
        },
      );
      assert.deepEqual(receivedExtensions, effective);
      assert.equal(res.details.usage.totalTokens, 15000);
      assert.equal(res.details.usage.cacheHitPct, 82);
      assert.equal(res.details.toolSummary.calls, 7);
      assert.equal(res.details.toolSummary.errors, 3);
      assert.equal(res.details.toolSummary.friction.length, 1);
      assert.equal(res.details.toolSummary.friction[0].count, 3);
      assert.deepEqual(res.details.warnings, ["test warning"]);
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });
});

describe("DAG deadlock regressions, verify truncation, merge conflicts & guards", () => {
  it("does not deadlock when mixing overlay and isolation:none writable nodes in the same DAG", async () => {
    const events: string[] = [];
    const nodes = normalizeAndValidateDag([
      { id: "node1", role: "implementer", task: "overlay task", writable: true, usesOverlay: true, meta: {} },
      { id: "node2", role: "implementer", task: "non-overlay task 2", writable: true, usesOverlay: false, meta: {} },
      { id: "node3", role: "implementer", task: "non-overlay task 3", writable: true, usesOverlay: false, meta: {} },
      {
        id: "node4",
        role: "implementer",
        task: "join task",
        writable: false,
        usesOverlay: false,
        dependsOn: ["node2", "node3"],
        meta: {},
      },
    ]);

    const runPromise = executeDag({
      nodes,
      maxConcurrency: 4,
      executeNode: async (node) => {
        events.push(`start:${node.id}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`end:${node.id}`);
        return { status: "completed", report: `${node.id} ok`, result: { id: node.id } };
      },
      flushOverlayWave: async (waveNodes) => {
        events.push(`flush:${waveNodes.map((w) => w.node.id).join(",")}`);
        return { ok: true };
      },
    });

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("DAG timed out (deadlock regression A)")), 2000),
    );
    const result = await Promise.race([runPromise, timeout]);

    assert.equal(result.status, "completed");
    assert.equal(result.wavesFlushed, 1);
    assert.ok(result.outcomes.every((o) => o.status === "completed"));

    const flushIdx = events.indexOf("flush:node1");
    assert.ok(flushIdx > events.indexOf("end:node1"), "node1 must finish before flush");
    assert.ok(flushIdx < events.indexOf("start:node2"), "flush must happen before node2 starts");
    assert.ok(flushIdx < events.indexOf("start:node3"), "flush must happen before node3 starts");
    assert.ok(events.indexOf("end:node2") < events.indexOf("start:node4"));
    assert.ok(events.indexOf("end:node3") < events.indexOf("start:node4"));
  });

  it("does not deadlock on transitive chain A(overlay) -> B(non-overlay) -> C(overlay)", async () => {
    const events: string[] = [];
    const nodes = normalizeAndValidateDag([
      { id: "A", role: "implementer", task: "wave 1", writable: true, usesOverlay: true, meta: {} },
      { id: "B", role: "implementer", task: "middle", writable: true, usesOverlay: false, dependsOn: ["A"], meta: {} },
      { id: "C", role: "implementer", task: "wave 2", writable: true, usesOverlay: true, dependsOn: ["B"], meta: {} },
    ]);

    const runPromise = executeDag({
      nodes,
      maxConcurrency: 3,
      executeNode: async (node) => {
        events.push(`start:${node.id}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`end:${node.id}`);
        return { status: "completed", report: `${node.id} ok`, result: { id: node.id } };
      },
      flushOverlayWave: async (waveNodes) => {
        events.push(`flush:${waveNodes.map((w) => w.node.id).join(",")}`);
        return { ok: true };
      },
    });

    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("DAG timed out (deadlock regression B)")), 2000),
    );
    const result = await Promise.race([runPromise, timeout]);

    assert.equal(result.status, "completed");
    assert.equal(result.wavesFlushed, 2);
    assert.deepEqual(events, [
      "start:A",
      "end:A",
      "flush:A",
      "start:B",
      "end:B",
      "start:C",
      "end:C",
      "flush:C",
    ]);
  });

  it("marks awaiting_flush nodes as aborted when signal aborts before wave flush", async () => {
    const ac = new AbortController();
    const nodes = normalizeAndValidateDag([
      { id: "w1", role: "implementer", task: "fast overlay", writable: true, usesOverlay: true, meta: {} },
      { id: "w2", role: "implementer", task: "slow overlay", writable: true, usesOverlay: true, meta: {} },
    ]);

    const result = await executeDag({
      nodes,
      maxConcurrency: 2,
      signal: ac.signal,
      executeNode: async (node) => {
        if (node.id === "w1") {
          return { status: "completed", report: "w1 ready", result: {} };
        }
        await new Promise((r) => setTimeout(r, 20));
        ac.abort();
        return { status: "aborted", report: "w2 aborted", result: {} };
      },
      flushOverlayWave: async () => {
        throw new Error("flushOverlayWave must not run after abort");
      },
    });

    assert.equal(result.status, "aborted");
    const w1 = result.outcomes.find((o) => o.id === "w1");
    const w2 = result.outcomes.find((o) => o.id === "w2");
    assert.equal(w1?.status, "aborted");
    assert.match(w1?.error ?? "", /Aborted before overlay merge flush/);
    assert.equal(w2?.status, "aborted");
  });

  it("runs global batchVerify only on the final overlay wave while node.verify runs per wave", async () => {
    const cwd = makeTempDir("herdr-v2-batchverify-");
    const agentDir = makeTempDir("herdr-v2-batchverify-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "t91";

    fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "a.txt"), "base-a\n", "utf8");
    fs.writeFileSync(path.join(cwd, "c.txt"), "base-c\n", "utf8");

    const executedCmds: string[] = [];
    let dispatchTool: {
      name: string;
      execute: (
        id: string,
        params: Record<string, unknown>,
        signal?: AbortSignal,
        onUpdate?: (u: { details?: Record<string, unknown> }) => void,
        ctx?: Record<string, unknown>,
      ) => Promise<{ details: Record<string, unknown> }>;
    } | undefined;

    const fakePi = {
      on: () => {},
      registerTool: (t: typeof dispatchTool) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      registerCommand: () => {},
      registerFlag: () => {},
      getThinkingLevel: () => "medium",
      exec: async (cmd: string, args: string[]) => {
        const joined = [cmd, ...args].join(" ");
        executedCmds.push(joined);
        return { code: 0, stdout: "", stderr: "" };
      },
    };

    herdrOrchestrator(fakePi as never, {
      inprocSessionFactory: async (params) => ({
        runTurn: async () => {
          if (params.workerId === "A") {
            const ops = params.overlay!.createToolOperations();
            await ops.write.writeFile(path.join(cwd, "a.txt"), "updated-a\n");
          } else if (params.workerId === "C") {
            const ops = params.overlay!.createToolOperations();
            await ops.write.writeFile(path.join(cwd, "c.txt"), "updated-c\n");
          }
          return {
            report: `${params.workerId} done`,
            reportStatus: "done" as const,
            deliveredVia: "herdr_report" as const,
            turns: 1,
          };
        },
        dispose: () => {},
      }),
    });

    try {
      const res = await dispatchTool!.execute(
        "bv-1",
        {
          nodes: [
            { id: "A", role: "implementer", task: "edit a", isolation: "overlay", verify: ["echo verify-A"] },
            { id: "B", role: "implementer", task: "middle", isolation: "none", dependsOn: ["A"] },
            { id: "C", role: "implementer", task: "edit c", isolation: "overlay", dependsOn: ["B"], verify: ["echo verify-C"] },
          ],
          verify: ["echo verify-BATCH"],
        },
        undefined,
        undefined,
        {
          cwd,
          hasUI: true,
          model: { provider: "google-vertex", id: "gemini-4-carbon" },
          ui: { setStatus: () => {}, notify: () => {}, select: async () => undefined },
        },
      );

      assert.equal(res.details.status, "completed");
      const verifyACount = executedCmds.filter((c) => c.includes("verify-A")).length;
      const verifyCCount = executedCmds.filter((c) => c.includes("verify-C")).length;
      const batchCount = executedCmds.filter((c) => c.includes("verify-BATCH")).length;
      assert.equal(verifyACount, 1, `expected verify-A once, cmds: ${JSON.stringify(executedCmds)}`);
      assert.equal(verifyCCount, 1, `expected verify-C once, cmds: ${JSON.stringify(executedCmds)}`);
      assert.equal(batchCount, 1, `expected verify-BATCH once (final wave only), cmds: ${JSON.stringify(executedCmds)}`);

      const firstCIdx = executedCmds.findIndex((c) => c.includes("verify-C"));
      const batchIdx = executedCmds.findIndex((c) => c.includes("verify-BATCH"));
      assert.ok(batchIdx > firstCIdx, "batchVerify should execute in the final wave alongside/after C");
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });

  it("truncates oversized {{id.report}} injections (>12000 chars) and ignores bare {{id}}", async () => {
    const headMarker = "HEAD_REPORT_MARKER_";
    const tailMarker = "_TAIL_REPORT_MARKER";
    const longReport = `${headMarker}${"X".repeat(15_000)}${tailMarker}`;
    let capturedTask = "";

    const nodes = normalizeAndValidateDag([
      { id: "producer", role: "scout", task: "produce", writable: false, usesOverlay: false, meta: {} },
      {
        id: "consumer",
        role: "implementer",
        task: "raw={{producer}} injected={{producer.report}}",
        writable: false,
        usesOverlay: false,
        dependsOn: ["producer"],
        meta: {},
      },
    ]);

    const result = await executeDag({
      nodes,
      executeNode: async (node, interpolatedTask) => {
        if (node.id === "consumer") capturedTask = interpolatedTask;
        return {
          status: "completed",
          report: node.id === "producer" ? longReport : "ok",
          result: {},
        };
      },
    });

    assert.equal(result.status, "completed");
    assert.ok(capturedTask.includes("raw={{producer}}"), "bare {{producer}} must not be replaced");
    assert.ok(capturedTask.includes(headMarker), "head of report must be preserved");
    assert.ok(capturedTask.includes(tailMarker), "tail of report must be preserved");
    assert.match(capturedTask, /\.\.\. \[truncated \d+ chars\] \.\.\./);
    assert.ok(capturedTask.length < longReport.length);
  });

  it("truncateVerifyOutput prioritizes stderr content when combined output is oversized", () => {
    const bigStdout = `${"OUT_NOISE ".repeat(900)}STDOUT_TAIL_MARKER`;
    const errText = `STDERR_HEAD_MARKER ${"E".repeat(500)} STDERR_TAIL_MARKER`;

    const truncated = truncateVerifyOutput(bigStdout, errText);
    assert.ok(truncated.includes("STDERR_HEAD_MARKER"));
    assert.ok(truncated.includes("STDERR_TAIL_MARKER"));
    assert.ok(truncated.includes("[stderr]"));
    assert.ok(truncated.includes("stdout truncated"));
    assert.ok(truncated.length <= 6100);

    const hugeErr = `ERR_START_${"Z".repeat(6000)}_ERR_END`;
    const truncatedHugeErr = truncateVerifyOutput("small stdout", hugeErr);
    assert.ok(truncatedHugeErr.includes("ERR_START_"));
    assert.ok(truncatedHugeErr.includes("_ERR_END"));
    assert.match(truncatedHugeErr, /\[stderr truncated \d+ chars\]/);
  });

  it("mergeWorkerOverlays reports modify_delete conflict and collects all hunks for 3-worker add_add", async () => {
    const cwd = makeTempDir("herdr-merge-md-");
    const existingPath = path.join(cwd, "existing.cs");
    fs.writeFileSync(existingPath, "class Existing { int v = 1; }\n", "utf8");

    const ovMd = new CowOverlay("w-md", cwd);
    const opsMd = ovMd.createToolOperations();
    await opsMd.write.writeFile(existingPath, "class Existing { int v = 2; }\n");
    // External deletion on disk while worker modified the file in overlay
    fs.unlinkSync(existingPath);

    const mdResult = await mergeWorkerOverlays([ovMd]);
    assert.equal(mdResult.ok, false);
    assert.equal(mdResult.mergedFiles.length, 0);
    assert.equal(mdResult.conflicts.length, 1);
    assert.equal(mdResult.conflicts[0].kind, "modify_delete");
    assert.equal(fs.existsSync(existingPath), false, "deleted file must not be resurrected");

    // 3-worker add_add conflict must collect all conflict hunks
    const newPath = path.join(cwd, "shared-new.cs");
    const ov1 = new CowOverlay("w1", cwd);
    const ov2 = new CowOverlay("w2", cwd);
    const ov3 = new CowOverlay("w3", cwd);
    await ov1.createToolOperations().write.writeFile(newPath, "class A {}\n");
    await ov2.createToolOperations().write.writeFile(newPath, "class B {}\n");
    await ov3.createToolOperations().write.writeFile(newPath, "class C {}\n");

    const addAddRes = await mergeWorkerOverlays([ov1, ov2, ov3]);
    assert.equal(addAddRes.ok, false);
    assert.equal(addAddRes.conflicts.length, 1);
    assert.equal(addAddRes.conflicts[0].kind, "add_add");
    assert.equal(addAddRes.conflicts[0].hunks.length, 2);
    assert.match(addAddRes.conflicts[0].conflictPreview, /w1/);
    assert.match(addAddRes.conflicts[0].conflictPreview, /w2/);
    assert.match(addAddRes.conflicts[0].conflictPreview, /w3/);
  });

  it("guards fail-closed when harness.json is corrupted and block PowerShell writes in overlay mode", async () => {
    const cwd = makeTempDir("herdr-guard-corrupt-");
    const agentDir = makeTempDir("herdr-guard-corrupt-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;

    try {
      fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
      fs.writeFileSync(path.join(cwd, ".pi", "harness.json"), "{ invalid json", "utf8");

      let handler: ((event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<{ block?: boolean; reason?: string } | undefined>) | undefined;
      registerOrchestratorGuards(
        {
          on: (ev: string, fn: typeof handler) => {
            if (ev === "tool_call") handler = fn;
          },
          exec: async () => ({ code: 1, stdout: "", stderr: "" }),
        } as never,
        null,
      );

      for (const toolName of ["write", "edit", "bash"]) {
        const res = await handler!({ toolName, input: { path: "a.txt", command: "echo hi" } }, { cwd });
        assert.equal(res?.block, true, `${toolName} should be blocked fail-closed`);
      }
      const readRes = await handler!({ toolName: "read", input: { path: ".pi/harness.json" } }, { cwd });
      assert.equal(readRes, undefined, "read tool should remain allowed on corrupted config");

      // PowerShell write cmdlets blocked in CoW overlay mode
      const setContentVerdict = evaluateWorkerShellCommand("Set-Content -Path a.txt -Value 'hello'", {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
      });
      assert.equal(setContentVerdict?.block, true);

      const outFileVerdict = evaluateWorkerShellCommand("Get-Date | Out-File log.txt", {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
      });
      assert.equal(outFileVerdict?.block, true);
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
    }
  });

  it("abort drain marks in-flight overlay nodes that finish during drain as aborted (no stale completed)", async () => {
    const controller = new AbortController();
    let flushCalled = false;
    const states: string[] = [];

    const nodes = normalizeAndValidateDag([
      {
        id: "ov-inflight",
        role: "implementer",
        task: "slow edit",
        writable: true,
        usesOverlay: true,
        meta: {},
      },
    ]);

    const res = await executeDag({
      nodes,
      signal: controller.signal,
      onStateChange: (snap) => {
        const st = snap.find((s) => s.id === "ov-inflight")?.state;
        if (st) states.push(st);
      },
      executeNode: async () => {
        // Trigger abort while node is still running, then resolve as completed during drain
        controller.abort();
        await new Promise((r) => setTimeout(r, 15));
        return {
          status: "completed",
          report: "finished late",
          result: { ok: true },
        };
      },
      flushOverlayWave: async () => {
        flushCalled = true;
        return { ok: true };
      },
    });

    assert.equal(flushCalled, false);
    assert.equal(res.status, "aborted");
    assert.equal(res.outcomes.length, 1);
    assert.equal(res.outcomes[0].status, "aborted");
    assert.match(res.outcomes[0].error ?? "", /Aborted before overlay merge flush/);
    assert.equal(states[states.length - 1], "aborted");
  });

  it("enforces symmetric mutex for [nonOverlayWriter, overlayWriter] without deadlock", async () => {
    const timeline: string[] = [];
    let activeWriters = 0;
    let maxConcurrentWriters = 0;

    const nodes = normalizeAndValidateDag([
      {
        id: "direct-writer",
        role: "implementer",
        task: "direct write",
        writable: true,
        usesOverlay: false,
        meta: {},
      },
      {
        id: "overlay-writer",
        role: "implementer",
        task: "overlay write",
        writable: true,
        usesOverlay: true,
        meta: {},
      },
    ]);

    const res = await executeDag({
      nodes,
      maxConcurrency: 4,
      executeNode: async (node) => {
        activeWriters += 1;
        if (activeWriters > maxConcurrentWriters) maxConcurrentWriters = activeWriters;
        timeline.push(`start:${node.id}`);
        await new Promise((r) => setTimeout(r, 20));
        timeline.push(`end:${node.id}`);
        activeWriters -= 1;
        return {
          status: "completed",
          report: `${node.id} done`,
          result: {},
        };
      },
      flushOverlayWave: async () => {
        timeline.push("flush");
        return { ok: true };
      },
    });

    assert.equal(res.status, "completed");
    assert.equal(maxConcurrentWriters, 1, "non-overlay and overlay writers must not overlap");
    assert.deepEqual(timeline, [
      "start:direct-writer",
      "end:direct-writer",
      "start:overlay-writer",
      "end:overlay-writer",
      "flush",
    ]);
  });

  it("runs global batchVerify after trailing non-overlay writable node in A(overlay) -> B(none, writable)", async () => {
    const cwd = makeTempDir("herdr-batch-verify-tail-");
    const targetA = path.join(cwd, "a.txt");
    fs.writeFileSync(targetA, "base\n", "utf8");

    const events: string[] = [];
    const config = {
      version: 2,
      tiers: {
        fast: { provider: "mock", model: "m", thinking: "low" as const },
      },
      roles: {
        implementer: {
          tier: "fast",
          terminal: "impl",
          writable: true,
          isolation: "overlay" as const,
          maxRepairTurns: 1,
        },
      },
      layout: {
        taskDir: path.join(cwd, ".tasks"),
      },
      vcs: { mode: "none" as const },
    };

    const res = await executeV2Dispatch({
      pi: {
        exec: async () => ({ code: 0, stdout: "", stderr: "" }),
      } as never,
      ctx: {
        cwd,
        model: { provider: "mock", id: "m" },
      } as never,
      config: config as never,
      nodes: [
        { id: "A", role: "implementer", task: "edit A", isolation: "overlay" },
        { id: "B", role: "implementer", task: "direct B", isolation: "none", dependsOn: ["A"] },
      ],
      isSingleMode: false,
      batchVerify: ["check-all"],
      waitTimeoutSec: 30,
      vcsExec: async () => ({ code: 0, stdout: "", stderr: "" }),
      verifyShellExec: async (cmd) => {
        events.push(`verify:${cmd}`);
        return { code: 0, stdout: "ok", stderr: "" };
      },
      inprocSessionFactory: async (params) => ({
        runTurn: async () => {
          events.push(`run:${params.workerId}`);
          if (params.workerId === "A" && params.overlay) {
            await params.overlay.writeFile(targetA, "updated-by-A\n");
          }
          return {
            report: `${params.workerId} done`,
            reportStatus: "done",
            deliveredVia: "herdr_report",
            turns: 1,
          };
        },
        dispose: () => {},
      }),
    });

    assert.equal(res.details.status, "completed");
    assert.deepEqual(events, ["run:A", "run:B", "verify:check-all"]);
    assert.equal(Array.isArray(res.details.verify), true);
    assert.equal((res.details.verify as Array<{ passed: boolean }>)[0].passed, true);
  });

  it("isInsideWorkspace allows ..env.local and blocks dangling symlinks pointing outside workspace", () => {
    const cwd = makeTempDir("herdr-ws-boundary-");
    const outsideDir = makeTempDir("herdr-ws-outside-");

    // Legitimate filename starting with `..` inside workspace
    const dotDotFile = path.join(cwd, "..env.local");
    assert.equal(isInsideWorkspace(cwd, dotDotFile), true);

    // Classic traversal outside workspace must still be blocked
    assert.equal(isInsideWorkspace(cwd, path.join(cwd, "..", "escape.txt")), false);

    // Dangling symlink pointing to non-existent path outside workspace
    const linkPath = path.join(cwd, "dangling-out");
    const missingOutsideTarget = path.join(outsideDir, "nonexistent-dir");
    let created = false;
    try {
      fs.symlinkSync(missingOutsideTarget, linkPath, process.platform === "win32" ? "junction" : "dir");
      created = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EACCES") {
        throw err;
      }
    }

    if (created) {
      assert.equal(isInsideWorkspace(cwd, path.join(linkPath, "secret.txt")), false);
    }
  });
});

describe("ReDoS guard performance and roleSpec.verify smart routing regressions", () => {
  it("evaluates long git -c chains and long sed commands in linear time without backtracking", () => {
    const longGitCmd = `git ${"-c foo=bar ".repeat(80)}status`;
    const t0 = performance.now();
    const gitRes = evaluateWorkerShellCommand(longGitCmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const gitElapsed = performance.now() - t0;
    assert.equal(gitRes, undefined);
    assert.ok(gitElapsed < 20, `expected long git command check < 20ms, got ${gitElapsed.toFixed(2)}ms`);

    const blockedGit = evaluateWorkerShellCommand("git -C repo -c a=b commit -m x", {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    assert.equal(blockedGit?.block, true);

    const longSedCmd = `sed ${"-e s/a/b/ ".repeat(80)}file.txt`;
    const t1 = performance.now();
    const sedRes = evaluateWorkerShellCommand(longSedCmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const sedElapsed = performance.now() - t1;
    assert.equal(sedRes, undefined);
    assert.ok(sedElapsed < 20, `expected long sed command check < 20ms, got ${sedElapsed.toFixed(2)}ms`);

    const blockedSed = evaluateWorkerShellCommand("sed -n -i s/a/b/ file.txt", {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    assert.equal(blockedSed?.block, true);

    const longPwshCmd = `pwsh ${Array.from({ length: 80 }, (_, i) => `-opt${i}`).join(" ")} -NoMatch`;
    const t2 = performance.now();
    const pwshRes = evaluateWorkerShellCommand(longPwshCmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const pwshElapsed = performance.now() - t2;
    assert.equal(pwshRes, undefined);
    assert.ok(
      pwshElapsed < 20,
      `expected long pwsh command check < 20ms, got ${pwshElapsed.toFixed(2)}ms`,
    );

    const longBashCmd = `bash ${Array.from({ length: 80 }, (_, i) => `-${String.fromCharCode(97 + (i % 26))}`).join(" ")} -NoMatch`;
    const t3 = performance.now();
    const bashRes = evaluateWorkerShellCommand(longBashCmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const bashElapsed = performance.now() - t3;
    assert.equal(bashRes, undefined);
    assert.ok(
      bashElapsed < 20,
      `expected long bash command check < 20ms, got ${bashElapsed.toFixed(2)}ms`,
    );

    const blockedPwsh = evaluateWorkerShellCommand(
      'pwsh -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Remove-Item a.ts"',
      {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
        allowGitCommit: false,
      },
    );
    assert.equal(blockedPwsh?.block, true);

    const blockedPwshWithDigitsAndPaths = evaluateWorkerShellCommand(
      'pwsh -WindowStyle 0 -WorkingDirectory /tmp -Version 7.4 -ConfigurationName ./cfg -Command "Remove-Item a.ts"',
      {
        roleId: "implementer",
        writable: true,
        isolation: "overlay",
        allowGitCommit: false,
      },
    );
    assert.equal(blockedPwshWithDigitsAndPaths?.block, true);

    const longEnvCmd = `${"env a=a=a ".repeat(40)}nope`;
    const t4 = performance.now();
    const envRes = evaluateWorkerShellCommand(longEnvCmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const envElapsed = performance.now() - t4;
    assert.equal(envRes, undefined);
    assert.ok(envElapsed < 20, `expected long env command check < 20ms, got ${envElapsed.toFixed(2)}ms`);

    const longP4Cmd = `p4 ${"-s ".repeat(60)}info`;
    const t5 = performance.now();
    const p4Res = evaluateWorkerShellCommand(longP4Cmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const p4Elapsed = performance.now() - t5;
    assert.equal(p4Res, undefined);
    assert.ok(p4Elapsed < 20, `expected long p4 command check < 20ms, got ${p4Elapsed.toFixed(2)}ms`);

    const longNewlineCmd = `${"\n".repeat(20000)}nope`;
    const t6 = performance.now();
    const nlRes = evaluateWorkerShellCommand(longNewlineCmd, {
      roleId: "implementer",
      writable: true,
      isolation: "overlay",
      allowGitCommit: false,
    });
    const nlElapsed = performance.now() - t6;
    assert.equal(nlRes, undefined);
    assert.ok(nlElapsed < 20, `expected long newline command check < 20ms, got ${nlElapsed.toFixed(2)}ms`);

    const t7 = performance.now();
    const intentARes = matchesOrchestratorIntent(`${"a".repeat(20000)} `, ["dispatch"]);
    const intentAElapsed = performance.now() - t7;
    assert.equal(intentARes, null);
    assert.ok(
      intentAElapsed < 20,
      `expected long 'a' intent check < 20ms, got ${intentAElapsed.toFixed(2)}ms`,
    );

    const t8 = performance.now();
    const intentSlashRes = matchesOrchestratorIntent(`${"/".repeat(20000)} `, ["dispatch"]);
    const intentSlashElapsed = performance.now() - t8;
    assert.equal(intentSlashRes, null);
    assert.ok(
      intentSlashElapsed < 20,
      `expected long '/' intent check < 20ms, got ${intentSlashElapsed.toFixed(2)}ms`,
    );

    const t9 = performance.now();
    const intentPunctRes = matchesOrchestratorIntent(`${")".repeat(20000)}a.ts`, ["dispatch"]);
    const intentPunctElapsed = performance.now() - t9;
    assert.equal(intentPunctRes, null);
    assert.ok(
      intentPunctElapsed < 20,
      `expected long ')' filename intent check < 20ms, got ${intentPunctElapsed.toFixed(2)}ms`,
    );

    assert.equal(
      matchesOrchestratorIntent("check (src/scheduler/v2-dispatcher.ts) and (config.ts), please", [
        "v2-dispatcher",
        "config",
      ]),
      null,
    );
  });

  it("auto-routes roleSpec.verify on wait:true to inproc, keeps wait:false on PTY, and ignores bare {{foo}}", async () => {
    const cwd = makeTempDir("herdr-role-verify-route-");
    const agentDir = makeTempDir("herdr-role-verify-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "term-parent-rv";

    const cfgDir = path.join(cwd, ".pi");
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, "harness.json"),
      JSON.stringify({
        roles: {
          implementer: {
            verify: ["echo ok"],
          },
        },
      }),
      "utf8",
    );

    let inprocCalls = 0;
    let ptyExecCalls = 0;
    let dispatchTool:
      | {
          name: string;
          execute: (
            id: string,
            params: Record<string, unknown>,
            signal: AbortSignal | undefined,
            onUpdate: ((u: { details?: Record<string, unknown> }) => void) | undefined,
            ctx: Record<string, unknown>,
          ) => Promise<{ details: Record<string, unknown> }>;
        }
      | undefined;

    const fakePi = {
      on: () => {},
      registerTool: (t: typeof dispatchTool) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      registerCommand: () => {},
      registerFlag: () => {},
      getThinkingLevel: () => "medium",
      exec: async (cmd: string, args: string[]) => {
        if (cmd === "hc" || cmd === "herdr-app") {
          ptyExecCalls += 1;
          return { code: 1, stdout: "", stderr: "PTY_SENTINEL" };
        }
        return { code: 0, stdout: args.join(" "), stderr: "" };
      },
    };

    herdrOrchestrator(fakePi as never, {
      inprocSessionFactory: async () => {
        inprocCalls += 1;
        return {
          runTurn: async () => ({
            report: "inproc ok",
            reportStatus: "done" as const,
            deliveredVia: "herdr_report" as const,
            turns: 1,
          }),
          dispose: () => {},
        };
      },
    });

    const ctx = {
      cwd,
      hasUI: true,
      model: { provider: "google-vertex", id: "gemini-4-carbon" },
      ui: {
        setStatus: () => {},
        notify: () => {},
        select: async () => undefined,
      },
    };

    try {
      assert.ok(dispatchTool);

      // 1) implementer with roleSpec.verify and wait:true -> auto-routes to inproc
      inprocCalls = 0;
      ptyExecCalls = 0;
      const syncRes = await dispatchTool!.execute(
        "rv-sync",
        { role: "implementer", task: "edit", wait: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(syncRes.details.status, "completed");
      assert.equal(inprocCalls, 1);
      assert.equal(ptyExecCalls, 0);

      // 2) implementer with wait:false -> still routes to PTY
      inprocCalls = 0;
      ptyExecCalls = 0;
      await assert.rejects(() =>
        dispatchTool!.execute(
          "rv-async",
          { role: "implementer", task: "edit", wait: false },
          undefined,
          undefined,
          ctx,
        ),
      );
      assert.equal(inprocCalls, 0);
      assert.ok(ptyExecCalls > 0);

      // 3) scout with bare {{foo}} (no .report) and wait:true -> must NOT trigger inproc
      inprocCalls = 0;
      ptyExecCalls = 0;
      await assert.rejects(() =>
        dispatchTool!.execute(
          "rv-bare-template",
          { role: "scout", task: "search code containing {{foo}}", wait: true },
          undefined,
          undefined,
          ctx,
        ),
      );
      assert.equal(inprocCalls, 0);
      assert.ok(ptyExecCalls > 0);
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });
});

describe("CowOverlay delete/move tombstones, merge modify_delete, and P4 delete", () => {
  it("supports deleteFile, moveFile, ls tombstones, modify_delete conflict, extractConflictExcerpt, and P4 delete", async () => {
    const { extractConflictExcerpt } = await import("../src/isolation/merge-engine.ts");
    const cwd = makeTempDir("herdr-tombstone-");
    const oldFile = path.join(cwd, "src", "old.ts");
    const moveSrc = path.join(cwd, "src", "move-src.ts");
    const moveDst = path.join(cwd, "src", "new-mod", "move-dst.ts");
    const conflictFile = path.join(cwd, "src", "conflict.ts");

    fs.mkdirSync(path.dirname(oldFile), { recursive: true });
    fs.writeFileSync(oldFile, "export const oldVal = 1;\n", "utf8");
    fs.writeFileSync(moveSrc, "export const moved = true;\n", "utf8");
    fs.writeFileSync(conflictFile, "export const c = 1;\n", "utf8");

    const ov1 = new CowOverlay("w-del-move", cwd);
    await ov1.deleteFile(oldFile);
    await ov1.moveFile(moveSrc, moveDst);

    assert.equal(ov1.hasDeletedFile(oldFile), true);
    assert.equal(ov1.hasFile(oldFile), false);
    assert.equal(ov1.hasDeletedFile(moveSrc), true);
    assert.equal(ov1.hasFile(moveDst), true);
    assert.equal(ov1.hasVirtualDir(path.dirname(moveDst)), true);
    assert.equal(fs.existsSync(oldFile), true, "disk file must remain untouched until commit");
    assert.equal(fs.existsSync(moveSrc), true, "disk source must remain untouched until commit");

    await assert.rejects(
      () => ov1.readFile(oldFile),
      (err: NodeJS.ErrnoException) => err.code === "ENOENT",
    );
    const ops = ov1.createToolOperations();
    const srcEntries = await ops.ls.readdir(path.join(cwd, "src"));
    assert.ok(!srcEntries.includes("old.ts"));
    assert.ok(!srcEntries.includes("move-src.ts"));
    assert.ok(srcEntries.includes("new-mod"));
    assert.equal(await ops.ls.exists(oldFile), false);

    // Single-writer merge produces isDeleted: true and isNewFile: true items
    const mergedOk = await mergeWorkerOverlays([ov1]);
    assert.equal(mergedOk.ok, true);
    const delItem = mergedOk.mergedFiles.find((f) => f.relPath === "src/old.ts");
    const moveSrcItem = mergedOk.mergedFiles.find((f) => f.relPath === "src/move-src.ts");
    const moveDstItem = mergedOk.mergedFiles.find((f) => f.relPath === "src/new-mod/move-dst.ts");
    assert.equal(delItem?.isDeleted, true);
    assert.equal(moveSrcItem?.isDeleted, true);
    assert.equal(moveDstItem?.isNewFile, true);

    // Concurrent delete vs modify triggers modify_delete conflict
    const ovDel = new CowOverlay("w-del", cwd);
    const ovMod = new CowOverlay("w-mod", cwd);
    await ovDel.deleteFile(conflictFile);
    await ovMod.writeFile(conflictFile, "export const c = 2;\n");

    const mergedConflict = await mergeWorkerOverlays([ovDel, ovMod]);
    assert.equal(mergedConflict.ok, false);
    assert.equal(mergedConflict.conflicts.length, 1);
    assert.equal(mergedConflict.conflicts[0].kind, "modify_delete");

    // extractConflictExcerpt compresses oversized conflict preview around markers
    const filler = Array.from({ length: 120 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const bigConflict = `${filler}\n<<<<<<< ours\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> theirs\n${filler}`;
    const excerpt = extractConflictExcerpt(bigConflict, 3, 1200);
    assert.ok(excerpt.includes("<<<<<<< ours"));
    assert.ok(excerpt.includes(">>>>>>> theirs"));
    assert.ok(excerpt.length < bigConflict.length);

    // commitMergedFilesToPerforce issues p4 delete for tracked deleted file and removes it locally
    const p4Calls: string[] = [];
    const trackedDelItem = mergedOk.mergedFiles.filter((f) => f.relPath === "src/old.ts");
    const p4Res = await commitMergedFilesToPerforce(
      async (cmd, args) => {
        p4Calls.push(`${cmd} ${args.join(" ")}`);
        if (args.includes("fstat")) {
          return {
            code: 0,
            stdout: `... depotFile //depot/src/old.ts\n... clientFile ${oldFile}\n... haveRev 3\n`,
            stderr: "",
          };
        }
        if (args.includes("change") && args.includes("-o")) {
          return {
            code: 0,
            stdout: "Change: new\nDescription:\n\t<enter description here>\n",
            stderr: "",
          };
        }
        if (args.includes("change") && args.includes("-i")) {
          return { code: 0, stdout: "Change 101 created.\n", stderr: "" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      trackedDelItem,
      { cwd, title: "delete old", changelist: "new" },
    );
    assert.equal(p4Res.ok, true);
    assert.ok(p4Calls.some((c) => c.includes(" delete ")));
    assert.ok(p4Res.deletedFiles?.includes("src/old.ts"));
    assert.equal(fs.existsSync(oldFile), false);
  });
});

describe("Junction/symlink workspace & canonicalizeWorkspaceTarget casing", () => {
  it("recognizes real workspace file under symlink/junction workspace and preserves disk casing", async () => {
    const { canonicalizeWorkspaceTarget } = await import("../src/isolation/cow-overlay.ts");
    const realWs = makeTempDir("herdr-real-ws-");
    const linkParent = makeTempDir("herdr-link-parent-");
    const realFile = path.join(realWs, "src", "RealCase.ts");
    fs.mkdirSync(path.dirname(realFile), { recursive: true });
    fs.writeFileSync(realFile, "export {};\n", "utf8");

    if (process.platform === "win32") {
      const lowerQuery = path.join(realWs, "src", "realcase.ts");
      const canonical = canonicalizeWorkspaceTarget(realWs, lowerQuery);
      assert.equal(path.basename(canonical.absPath), "RealCase.ts");
    }

    const linkWs = path.join(linkParent, "ws-link");
    let created = false;
    try {
      fs.symlinkSync(realWs, linkWs, process.platform === "win32" ? "junction" : "dir");
      created = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EACCES") throw err;
    }

    if (created) {
      assert.equal(isInsideWorkspace(linkWs, realFile), true);
    }
  });
});

describe("Hybrid routing safety, Perforce auto-routing, and non-overlay verify", () => {
  it("rejects runtime:pty mixed with v2-only features and auto-routes P4 workspace to inproc", async () => {
    const { hasPerforceWorkspaceHint } = await import("../src/vcs/detector.ts");
    const cwd = makeTempDir("herdr-p4-route-");
    const agentDir = makeTempDir("herdr-p4-route-agent-");
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    const prevHc = process.env.HC_TERMINAL_ID;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.HC_TERMINAL_ID = "term-parent-p4";

    fs.writeFileSync(path.join(cwd, ".p4config"), "P4CLIENT=mock-ws\n", "utf8");
    assert.equal(hasPerforceWorkspaceHint(cwd), true);

    let inprocCalls = 0;
    let dispatchTool: any;
    const fakePi = {
      on: () => {},
      registerTool: (t: any) => {
        if (t?.name === "herdr_dispatch") dispatchTool = t;
      },
      registerCommand: () => {},
      registerFlag: () => {},
      getThinkingLevel: () => "medium",
      exec: async () => ({ code: 1, stdout: "", stderr: "PTY_SENTINEL" }),
    };

    herdrOrchestrator(fakePi as never, {
      inprocSessionFactory: async () => {
        inprocCalls++;
        return {
          runTurn: async () => ({
            report: "ok",
            reportStatus: "done" as const,
            deliveredVia: "herdr_report" as const,
            turns: 1,
          }),
          dispose: () => {},
        };
      },
    });

    const ctx = {
      cwd,
      hasUI: false,
      model: { provider: "mock", id: "m-fast" },
      ui: { setStatus: () => {}, notify: () => {} },
    };

    try {
      // runtime: "pty" mixed with verify / dependsOn / isolation: "overlay" / changelist must throw
      for (const badParams of [
        { role: "implementer", task: "x", runtime: "pty", verify: ["echo ok"] },
        { role: "implementer", task: "x", runtime: "pty", tasks: [{ id: "a", role: "scout", task: "1" }, { id: "b", role: "scout", task: "2", dependsOn: ["a"] }] },
        { role: "implementer", task: "x", runtime: "pty", isolation: "overlay" },
        { role: "implementer", task: "x", runtime: "pty", changelist: "new" },
      ]) {
        await assert.rejects(() =>
          dispatchTool.execute("bad-mix", badParams, undefined, undefined, ctx),
        );
      }

      // Single implementer with wait:true inside .p4config workspace auto-routes to inproc
      const res = await dispatchTool.execute(
        "p4-auto",
        { role: "implementer", task: "edit file", wait: true },
        undefined,
        undefined,
        ctx,
      );
      assert.equal(res.details.status, "completed");
      assert.equal(inprocCalls, 1);
    } finally {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgent;
      if (prevHc === undefined) delete process.env.HC_TERMINAL_ID;
      else process.env.HC_TERMINAL_ID = prevHc;
    }
  });

  it("executes node.verify for isolation:none writable node in post-DAG phase", async () => {
    const cwd = makeTempDir("herdr-none-verify-");
    let verifyRan = false;
    const { loadHarnessConfig } = await import("../src/config.ts");
    const config = loadHarnessConfig(cwd);

    const res = await executeV2Dispatch({
      pi: {
        exec: async () => ({ code: 0, stdout: "ok", stderr: "" }),
      } as never,
      ctx: {
        cwd,
        hasUI: false,
        model: { provider: "mock", id: "m-fast" },
        ui: { setStatus: () => {}, notify: () => {} },
      } as never,
      config,
      isSingleMode: true,
      waitTimeoutSec: 30,
      nodes: [
        {
          id: "w-none",
          role: "implementer",
          task: "direct edit",
          isolation: "none",
          verify: ["echo verify-none-marker"],
        },
      ],
      verifyShellExec: async (cmd: string) => {
        if (cmd.includes("verify-none-marker")) verifyRan = true;
        return { code: 0, stdout: "ok", stderr: "" };
      },
      inprocSessionFactory: async () => ({
        runTurn: async () => ({
          report: "done",
          reportStatus: "done" as const,
          deliveredVia: "herdr_report" as const,
          turns: 1,
        }),
        dispose: () => {},
      }),
    });

    assert.equal(res.details.status, "completed");
    assert.equal(verifyRan, true);
  });
});

describe("DAG scheduler eliminates false stall with mixed overlay + non-overlay writers", () => {
  it("runs D(non-overlay writer) and C(overlay dependsOn D) before slow S(scout) finishes", async () => {
    const t0 = performance.now();
    const doneAt = new Map<string, number>();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const nodes = normalizeAndValidateDag([
      { id: "A", role: "implementer", task: "a", writable: true, usesOverlay: true, meta: {} },
      { id: "S", role: "scout", task: "s", writable: false, usesOverlay: false, meta: {} },
      { id: "D", role: "implementer", task: "d", writable: true, usesOverlay: false, meta: {} },
      { id: "C", role: "implementer", task: "c", writable: true, usesOverlay: true, dependsOn: ["D"], meta: {} },
    ]);

    const res = await executeDag({
      nodes,
      maxConcurrency: 4,
      executeNode: async (node) => {
        if (node.id === "S") await sleep(250);
        else await sleep(15);
        doneAt.set(node.id, performance.now() - t0);
        return { status: "completed" as const, report: node.id, result: {} };
      },
      flushOverlayWave: async () => ({ ok: true }),
    });

    assert.equal(res.status, "completed");
    assert.ok(doneAt.get("D")! < doneAt.get("S")!, `expected D before S: D=${doneAt.get("D")} S=${doneAt.get("S")}`);
    assert.ok(doneAt.get("C")! < doneAt.get("S")!, `expected C before S: C=${doneAt.get("C")} S=${doneAt.get("S")}`);
    assert.ok(doneAt.get("C")! < 200, `expected C to finish well before S, got ${doneAt.get("C")?.toFixed(1)}ms`);

    const syncThrowNodes = normalizeAndValidateDag([
      { id: "X", role: "implementer", task: "x", writable: true, usesOverlay: false, meta: {} },
    ]);
    const syncThrowRes = await executeDag({
      nodes: syncThrowNodes,
      maxConcurrency: 2,
      executeNode: () => {
        throw new Error("sync boom");
      },
    });
    assert.equal(syncThrowRes.status, "failed");
  });
});

describe("Bundle update, drift guard with --force, and pruneTaskStorageDir", () => {
  it("updates bundle files, rejects drifted apply without force, allows --force, and prunes only old applied bundles", async () => {
    const {
      hydrateBundleFiles,
      listOverlayBundles,
      saveOverlayBundle,
      updateOverlayBundleStatus,
    } = await import("../src/isolation/bundle-store.ts");
    const { applySavedOverlayBundle } = await import("../src/scheduler/v2-dispatcher.ts");
    const { getTaskStorageDir, loadHarnessConfig, pruneTaskStorageDir } = await import("../src/config.ts");

    const cwd = makeTempDir("herdr-bundle-drift-");
    const config = loadHarnessConfig(cwd);
    const taskDir = getTaskStorageDir(cwd, config);
    const overlaysDir = path.join(taskDir, "overlays");
    const targetFile = path.join(cwd, "src", "app.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    const baseBuf = Buffer.from("export const v = 1;\n", "utf8");
    fs.writeFileSync(targetFile, baseBuf);

    const ov = new CowOverlay("w-b1", cwd);
    await ov.writeFile(targetFile, "export const v = 2;\n");
    const merged1 = (await mergeWorkerOverlays([ov])).mergedFiles;

    const saved = saveOverlayBundle(overlaysDir, {
      cwd,
      title: "initial",
      status: "pending",
      mergedFiles: merged1,
    });

    // Update bundle files (simulating auto-repair)
    const ov2 = new CowOverlay("w-b2", cwd);
    await ov2.writeFile(targetFile, "export const v = 3;\n");
    const merged2 = (await mergeWorkerOverlays([ov2])).mergedFiles;
    const updated = updateOverlayBundleStatus(overlaysDir, saved.bundleId, {
      status: "pending",
      mergedFiles: merged2,
    });
    assert.ok(updated);
    assert.equal(hydrateBundleFiles(updated!)[0].mergedBuffer.toString("utf8"), "export const v = 3;\n");

    // External drift on disk -> apply without force fails
    fs.writeFileSync(targetFile, "export const v = 999;\n", "utf8");
    const fakePi = { exec: async () => ({ code: 0, stdout: "", stderr: "" }) } as never;
    const drifted = await applySavedOverlayBundle({
      pi: fakePi,
      cwd,
      config,
      bundleId: saved.bundleId,
      force: false,
      vcsExec: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    assert.equal(drifted.ok, false);

    // Apply with force: true succeeds and writes repaired content
    const forced = await applySavedOverlayBundle({
      pi: fakePi,
      cwd,
      config,
      bundleId: saved.bundleId,
      force: true,
      vcsExec: async () => ({ code: 0, stdout: "", stderr: "" }),
    });
    assert.equal(forced.ok, true);
    assert.equal(fs.readFileSync(targetFile, "utf8"), "export const v = 3;\n");

    // Prune applied bundles > maxKeep while preserving pending bundle
    const pendingBundle = saveOverlayBundle(overlaysDir, {
      cwd,
      title: "keep-pending",
      status: "pending",
      mergedFiles: merged1,
    });
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    for (let i = 0; i < 35; i++) {
      const b = saveOverlayBundle(overlaysDir, {
        cwd,
        title: `applied-${i}`,
        status: "applied",
        mergedFiles: merged1,
      });
      const fp = path.join(overlaysDir, `${b.bundleId}.json`);
      fs.utimesSync(fp, oldTime, oldTime);
    }
    fs.utimesSync(path.join(overlaysDir, `${pendingBundle.bundleId}.json`), oldTime, oldTime);

    const removed = pruneTaskStorageDir(taskDir, 30, 10 * 60 * 1000);
    assert.ok(removed >= 5);
    const remainingPending = listOverlayBundles(overlaysDir, { status: "pending" });
    assert.ok(remainingPending.some((b) => b.bundleId === pendingBundle.bundleId));
  });
});

describe("Overlay find/grep tool wrappers", () => {
  it("supports virtual directories created in overlay and deduplicates/filters grep results", async () => {
    const { wrapFindToolForOverlay, wrapGrepToolForOverlay } = await import(
      "../src/runtime/inproc-runner.ts"
    );

    const cwd = makeTempDir("herdr-overlay-tools-");
    const srcDir = path.join(cwd, "src");
    fs.mkdirSync(srcDir, { recursive: true });
    const fileA = path.join(srcDir, "a.ts");
    const fileDel = path.join(srcDir, "del.ts");
    fs.writeFileSync(fileA, "export const val = 'old_code';\n", "utf8");
    fs.writeFileSync(fileDel, "export const gone = 'old_code';\n", "utf8");

    const ov = new CowOverlay("w-tools", cwd);
    const virtualDir = path.join(srcDir, "new-mod");
    const virtualFile = path.join(virtualDir, "index.ts");
    await ov.writeFile(virtualFile, "export const created = 'needle_hit';\n");
    await ov.writeFile(fileA, "export const val = 'new_code needle_hit';\n");
    await ov.deleteFile(fileDel);

    const baseFind = {
      name: "find",
      label: "find",
      description: "find",
      parameters: {},
      execute: async (_id: string, params: { path?: string }) => {
        if (params.path === "src/new-mod") {
          throw new Error(`Path not found: ${virtualDir}`);
        }
        return {
          content: [{ type: "text" as const, text: "a.ts\ndel.ts" }],
        };
      },
    } as never;

    const baseGrep = {
      name: "grep",
      label: "grep",
      description: "grep",
      parameters: {},
      execute: async (_id: string, params: { path?: string }) => {
        if (params.path === "src/new-mod") {
          throw new Error(`Path not found: ${virtualDir}`);
        }
        if (params.path === "src/a.ts") {
          return {
            content: [{ type: "text" as const, text: "a.ts:1: export const val = 'old_code';" }],
          };
        }
        return {
          content: [
            {
              type: "text" as const,
              text: "a.ts:1: export const val = 'old_code';\ndel.ts:1: export const gone = 'old_code';",
            },
          ],
        };
      },
    } as never;

    const wrappedFind = wrapFindToolForOverlay(baseFind, cwd, ov);
    const wrappedGrep = wrapGrepToolForOverlay(baseGrep, cwd, ov);

    const findVirtual = await wrappedFind.execute("c1", { path: "src/new-mod", pattern: "*.ts" }, undefined, undefined, {} as never);
    assert.equal(findVirtual.content[0].type, "text");
    assert.equal((findVirtual.content[0] as { text: string }).text, "index.ts");

    const grepVirtual = await wrappedGrep.execute("c2", { path: "src/new-mod", pattern: "needle_hit" }, undefined, undefined, {} as never);
    assert.equal((grepVirtual.content[0] as { text: string }).text, "index.ts:1: export const created = 'needle_hit';");

    const grepSubdir = await wrappedGrep.execute("c3", { path: "src", pattern: "needle_hit" }, undefined, undefined, {} as never);
    const subLines = (grepSubdir.content[0] as { text: string }).text.split("\n");
    assert.ok(subLines.includes("new-mod/index.ts:1: export const created = 'needle_hit';"));
    assert.ok(subLines.includes("a.ts:1: export const val = 'new_code needle_hit';"));
    assert.ok(!subLines.some((l) => l.includes("old_code")), `unexpected stale line: ${subLines.join("\n")}`);
    assert.ok(!subLines.some((l) => l.includes("del.ts")), `unexpected deleted line: ${subLines.join("\n")}`);
    assert.equal(new Set(subLines).size, subLines.length, "grep results should not contain duplicates");

    const grepSingleFile = await wrappedGrep.execute("c4", { path: "src/a.ts", pattern: "needle_hit" }, undefined, undefined, {} as never);
    const singleLines = (grepSingleFile.content[0] as { text: string }).text.split("\n");
    assert.deepEqual(singleLines, ["a.ts:1: export const val = 'new_code needle_hit';"]);
  });
});
