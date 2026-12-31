import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isInsideWorkspace, normalizePathKey } from "../isolation/cow-overlay.ts";
import type { DetectedVcsInfo, VcsExecFn, VcsMode } from "./types.ts";

interface CachedVcsEntry {
  expiresAt: number;
  info: DetectedVcsInfo;
}

const vcsCache = new Map<string, CachedVcsEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000;

export function invalidateVcsCache(): void {
  vcsCache.clear();
}

export function createPiVcsExec(pi: ExtensionAPI): VcsExecFn {
  return async (command, args, options) => {
    if (options?.input === undefined) {
      const res = await pi.exec(command, args, {
        cwd: options?.cwd,
        timeout: options?.timeout,
        signal: options?.signal,
      });
      return {
        code: res.code ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
      };
    }

    return await new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let settled = false;

      const finish = (code: number, extraErr?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        const stdout = Buffer.concat(outChunks).toString("utf8");
        const stderr = Buffer.concat(errChunks).toString("utf8") + (extraErr ? `\n${extraErr}` : "");
        resolve({ code, stdout, stderr: stderr.trim() });
      };

      const onAbort = () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(130, "aborted");
      };

      const timer = options.timeout
        ? setTimeout(() => {
            try {
              child.kill();
            } catch {
              // ignore
            }
            finish(124, `timeout after ${options.timeout}ms`);
          }, options.timeout)
        : undefined;

      options.signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (d: Buffer) => outChunks.push(d));
      child.stderr.on("data", (d: Buffer) => errChunks.push(d));
      child.on("error", (err) => finish(1, err.message));
      child.on("close", (code) => finish(code ?? 1));

      try {
        child.stdin.end(options.input, "utf8");
      } catch {
        // ignore broken pipe
      }
    });
  };
}

function parseZtagMap(output: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const rawLine of output.split(/\r?\n/)) {
    const m = /^\.\.\.\s+([A-Za-z0-9_]+)\s*(.*)$/.exec(rawLine.trim());
    if (m) {
      map[m[1]] = m[2].trim();
    }
  }
  return map;
}

function hasAncestorFileOrDir(startDir: string, targetNames: readonly string[]): string | null {
  let cur = path.resolve(startDir);
  while (true) {
    for (const name of targetNames) {
      if (fs.existsSync(path.join(cur, name))) {
        return cur;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function hasPerforceWorkspaceHint(cwd: string): boolean {
  const p4ConfigName = process.env.P4CONFIG?.trim() || ".p4config";
  return (
    Boolean(process.env.P4CLIENT?.trim()) ||
    hasAncestorFileOrDir(path.resolve(cwd), [p4ConfigName, ".p4config", "p4config.txt"]) !== null
  );
}

async function probePerforce(
  exec: VcsExecFn,
  cwd: string,
  explicit: boolean,
): Promise<DetectedVcsInfo | null> {
  const hasHint = explicit || hasPerforceWorkspaceHint(cwd);

  const gitMarkerRoot = hasAncestorFileOrDir(cwd, [".git"]);
  // Avoid probing `p4 info` on every plain Git repo when no P4 hint exists
  if (!hasHint && gitMarkerRoot !== null) {
    return null;
  }

  try {
    const res = await exec("p4", ["-ztag", "info"], { cwd, timeout: 4000 });
    if (res.code !== 0) return null;
    const ztag = parseZtagMap(res.stdout);
    const clientName = ztag.clientName;
    const clientRoot = ztag.clientRoot;
    if (
      !clientName ||
      clientName === "*unknown*" ||
      !clientRoot ||
      clientRoot === "null" ||
      ztag.clientUnknown !== undefined
    ) {
      return null;
    }
    if (!isInsideWorkspace(clientRoot, cwd)) {
      return null;
    }
    return {
      kind: "perforce",
      rootDir: path.resolve(clientRoot),
      clientName,
      userName: ztag.userName,
    };
  } catch {
    return null;
  }
}

async function probeGit(exec: VcsExecFn, cwd: string): Promise<DetectedVcsInfo | null> {
  try {
    const res = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 3000 });
    if (res.code === 0 && res.stdout.trim()) {
      return {
        kind: "git",
        rootDir: path.resolve(res.stdout.trim()),
      };
    }
  } catch {
    // ignore
  }
  const markerRoot = hasAncestorFileOrDir(cwd, [".git"]);
  if (markerRoot) {
    return { kind: "git", rootDir: markerRoot };
  }
  return null;
}

export async function detectWorkspaceVcs(
  exec: VcsExecFn,
  cwd: string,
  mode: VcsMode = "auto",
): Promise<DetectedVcsInfo> {
  const resolvedCwd = path.resolve(cwd);
  if (mode === "none") {
    return { kind: "none", rootDir: resolvedCwd };
  }

  const cacheKey = `${mode}:${normalizePathKey(resolvedCwd)}`;
  const cached = vcsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.info;
  }

  let detected: DetectedVcsInfo | null = null;
  if (mode === "perforce") {
    detected = (await probePerforce(exec, resolvedCwd, true)) ?? {
      kind: "perforce",
      rootDir: resolvedCwd,
    };
  } else if (mode === "git") {
    detected = (await probeGit(exec, resolvedCwd)) ?? {
      kind: "git",
      rootDir: resolvedCwd,
    };
  } else {
    detected = (await probePerforce(exec, resolvedCwd, false)) ?? (await probeGit(exec, resolvedCwd));
  }

  const finalInfo: DetectedVcsInfo = detected ?? { kind: "none", rootDir: resolvedCwd };
  vcsCache.set(cacheKey, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    info: finalInfo,
  });
  return finalInfo;
}
