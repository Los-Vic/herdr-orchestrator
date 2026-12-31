import fs from "node:fs";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as piSdk from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type IsolationMode,
  type ResolvedRoleModel,
  type RoleSpec,
  getAgentDir,
} from "../config.ts";
import { evaluateWorkerShellCommand } from "../guards.ts";
import {
  type CowOverlay,
  decodeBufferToText,
  isInsideWorkspace,
  toPosixRelPath,
} from "../isolation/cow-overlay.ts";
import { SUBAGENT_REPORT_TOOL_NAME, type WorkerReportStatus } from "../report.ts";

const ALL_BUILTIN_TOOL_NAMES = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
type BuiltinToolName = (typeof ALL_BUILTIN_TOOL_NAMES)[number];

export interface InprocUsageSnapshot {
  cost: number;
  contextPercent: number | null;
  contextTokens: number | null;
  contextWindow: number | null;
  outputTokens?: number;
  totalTokens?: number | null;
  cacheHitPct?: number | null;
  tokPerSec?: number | null;
}

export interface InprocToolFrictionItem {
  key: string;
  tool: string;
  count: number;
  sample: string;
}

export interface InprocToolSummary {
  calls: number;
  errors: number;
  friction: InprocToolFrictionItem[];
}

export interface InprocExtensionWorkerContext {
  workerId: string;
  role: string;
  writable: boolean;
  isolation: IsolationMode;
  cwd: string;
}

export interface InprocWorkerProgress {
  workerId: string;
  role: string;
  turn: number;
  activity: string;
  usage?: InprocUsageSnapshot;
  modifiedFilesCount?: number;
}

export interface InprocTurnResult {
  report: string;
  reportStatus: WorkerReportStatus;
  deliveredVia: "herdr_report" | "assistant_text";
  turns: number;
  usage?: InprocUsageSnapshot;
  toolSummary?: InprocToolSummary;
}

export interface InprocSessionHandle {
  runTurn: (promptText: string, signal?: AbortSignal) => Promise<InprocTurnResult>;
  dispose: () => void;
}

export interface CreateInprocSessionParams {
  workerId: string;
  roleId: string;
  roleSpec: RoleSpec;
  resolvedModel: ResolvedRoleModel;
  cwd: string;
  isolation: IsolationMode;
  overlay?: CowOverlay;
  promptAbs?: string;
  inprocExtensions?: readonly string[];
  ctx: piSdk.ExtensionContext;
  onProgress?: (progress: InprocWorkerProgress) => void;
  onWarning?: (warning: string) => void;
}

export type InprocSessionFactory = (
  params: CreateInprocSessionParams,
) => Promise<InprocSessionHandle>;

export function canUseNativeInprocSdk(ctx?: Partial<piSdk.ExtensionContext>): boolean {
  return (
    typeof (piSdk as Record<string, unknown>).createAgentSession === "function" &&
    Boolean(ctx && (ctx.modelRegistry || ctx.model))
  );
}

export function resolveEffectiveBuiltinTools(roleSpec: RoleSpec): BuiltinToolName[] {
  const defaultSet: BuiltinToolName[] = roleSpec.writable
    ? ["read", "bash", "edit", "write", "grep", "find", "ls"]
    : ["read", "bash", "grep", "find", "ls"];

  const rawTools = roleSpec.tools?.map((t) => t.trim()).filter(Boolean);
  if (!rawTools || rawTools.length === 0) {
    return defaultSet;
  }

  const isModifierOnly = rawTools.every((t) => t.startsWith("+") || t.startsWith("-"));
  let selected: Set<string>;

  if (isModifierOnly) {
    selected = new Set<string>(defaultSet);
    for (const entry of rawTools) {
      const name = entry.slice(1).trim();
      if (entry.startsWith("+")) selected.add(name);
      else if (entry.startsWith("-")) selected.delete(name);
    }
  } else {
    selected = new Set<string>(rawTools);
  }

  if (!roleSpec.writable) {
    selected.delete("edit");
    selected.delete("write");
  }

  return ALL_BUILTIN_TOOL_NAMES.filter((name) => selected.has(name));
}

function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const obj = result as { content?: unknown; message?: unknown; error?: unknown };
  if (Array.isArray(obj.content)) {
    const parts: string[] = [];
    for (const block of obj.content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
        const text = (block as { text?: unknown }).text;
        if (typeof text === "string" && text.trim()) parts.push(text);
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  if (typeof obj.message === "string") return obj.message;
  if (typeof obj.error === "string") return obj.error;
  return "";
}

export function normalizeInprocErrorKey(toolName: string, resultText: string): string {
  const firstLine =
    resultText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "unknown_error";
  const normalized = firstLine
    .replace(/[A-Za-z]:[\\/][^\s"'`]+/g, "<path>")
    .replace(/(?:\/[\w.-]+){2,}/g, "<path>")
    .replace(/:\d+(?::\d+)?/g, ":<line>")
    .replace(/\b0x[0-9a-fA-F]+\b/g, "<hex>")
    .replace(/\b\d{2,}\b/g, "<num>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${toolName}:${normalized || "unknown_error"}`;
}

let piResolverHookRegistered = false;
let resolvingFallback = false;
const INPROC_EXTENSION_CACHE_MAX = 128;
const inprocExtensionModuleCache = new Map<
  string,
  { mtimeMs: number; mod: Record<string, unknown> }
>();

function ensurePiResolverHook(): void {
  if (piResolverHookRegistered) return;
  const moduleNs = nodeModule as unknown as {
    registerHooks?: (hooks: {
      resolve?: (
        specifier: string,
        context: { parentURL?: string } | undefined,
        nextResolve: (specifier: string, context: unknown) => unknown,
      ) => unknown;
    }) => unknown;
  };
  if (typeof moduleNs.registerHooks === "function") {
    piResolverHookRegistered = true;
    moduleNs.registerHooks({
      resolve(specifier, context, nextResolve) {
        try {
          return nextResolve(specifier, context);
        } catch (err) {
          if (resolvingFallback || context?.parentURL === import.meta.url) {
            throw err;
          }
          if (
            specifier === "@earendil-works/pi-coding-agent" ||
            specifier === "typebox"
          ) {
            resolvingFallback = true;
            try {
              return { url: import.meta.resolve(specifier), shortCircuit: true };
            } finally {
              resolvingFallback = false;
            }
          }
          throw err;
        }
      },
    });
  }
}

export async function loadInprocExtensionFactories(
  extensionPaths: readonly string[] | undefined,
  workerCtx: InprocExtensionWorkerContext,
): Promise<{ factories: piSdk.ExtensionFactory[]; warnings: string[] }> {
  const factories: piSdk.ExtensionFactory[] = [];
  const warnings: string[] = [];
  if (!extensionPaths || extensionPaths.length === 0) {
    return { factories, warnings };
  }

  for (const rawPath of extensionPaths) {
    const trimmed = rawPath.trim();
    if (!trimmed) continue;
    const expanded =
      trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;
    const absPath = path.isAbsolute(expanded)
      ? path.normalize(expanded)
      : path.resolve(workerCtx.cwd, expanded);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(absPath);
    } catch {
      warnings.push(`inprocExtension 文件不存在，已跳过: ${absPath}`);
      continue;
    }

    ensurePiResolverHook();
    try {
      const cacheKey = process.platform === "win32" ? absPath.toLowerCase() : absPath;
      const cached = inprocExtensionModuleCache.get(cacheKey);
      let mod: Record<string, unknown>;
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        mod = cached.mod;
      } else {
        const importUrl = `${pathToFileURL(absPath).href}?mtime=${Math.trunc(stat.mtimeMs)}`;
        mod = (await import(importUrl)) as Record<string, unknown>;
        if (inprocExtensionModuleCache.size >= INPROC_EXTENSION_CACHE_MAX) {
          const oldestKey = inprocExtensionModuleCache.keys().next().value;
          if (oldestKey !== undefined) {
            inprocExtensionModuleCache.delete(oldestKey);
          }
        }
        inprocExtensionModuleCache.set(cacheKey, { mtimeMs: stat.mtimeMs, mod });
      }
      if (typeof mod.createInprocExtension === "function") {
        const factory = (
          mod.createInprocExtension as (ctx: InprocExtensionWorkerContext) => unknown
        )(workerCtx);
        if (typeof factory === "function") {
          factories.push(factory as piSdk.ExtensionFactory);
          continue;
        }
        warnings.push(`inprocExtension createInprocExtension 未返回函数，已跳过: ${absPath}`);
        continue;
      }
      if (typeof mod.default === "function") {
        factories.push(mod.default as piSdk.ExtensionFactory);
        continue;
      }
      warnings.push(`inprocExtension 未导出 createInprocExtension 或 default 函数，已跳过: ${absPath}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`inprocExtension 加载失败 (${absPath}): ${msg}`);
    }
  }

  return { factories, warnings };
}

const PROMPT_FILE_CACHE_MAX = 64;
const promptFileCache = new Map<string, { mtimeMs: number; content: string }>();

function readPromptFileCached(promptAbs: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(promptAbs);
  } catch {
    return null;
  }
  const cacheKey = process.platform === "win32" ? promptAbs.toLowerCase() : promptAbs;
  const cached = promptFileCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    return cached.content;
  }
  const content = fs.readFileSync(promptAbs, "utf8");
  if (promptFileCache.size >= PROMPT_FILE_CACHE_MAX) {
    const oldestKey = promptFileCache.keys().next().value;
    if (oldestKey !== undefined) {
      promptFileCache.delete(oldestKey);
    }
  }
  promptFileCache.set(cacheKey, { mtimeMs: stat.mtimeMs, content });
  return content;
}

function summarizeToolActivity(toolName: string, args: unknown): string {
  const obj = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if ((toolName === "read" || toolName === "edit" || toolName === "write") && typeof obj.path === "string") {
    return `${toolName} ${path.basename(obj.path)}`;
  }
  if (toolName === "fs_ops" && typeof obj.action === "string" && typeof obj.path === "string") {
    const action = obj.action.trim().toLowerCase();
    const srcBase = path.basename(obj.path.trim().replace(/^@/, ""));
    if (action === "move" && typeof obj.destinationPath === "string") {
      const dstBase = path.basename(obj.destinationPath.trim().replace(/^@/, ""));
      return `move ${srcBase}->${dstBase}`;
    }
    return `${action} ${srcBase}`;
  }
  if (toolName === "grep" && typeof obj.pattern === "string") {
    const pat = obj.pattern.length > 24 ? `${obj.pattern.slice(0, 24)}…` : obj.pattern;
    return `grep /${pat}/`;
  }
  if (toolName === "find" && typeof obj.pattern === "string") {
    return `find ${obj.pattern}`;
  }
  if (toolName === "bash" && typeof obj.command === "string") {
    const firstLine = obj.command.trim().split(/\r?\n/)[0] ?? "";
    const shortCmd = firstLine.length > 32 ? `${firstLine.slice(0, 32)}…` : firstLine;
    return `$ ${shortCmd}`;
  }
  return toolName;
}

function globToRegExp(glob: string): RegExp {
  const normalized = glob
    .replace(/\\/g, "/")
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\*\*\/){2,}/g, "**/");
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("+()^$.{}|[]\\".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

export function wrapFindToolForOverlay(
  baseFindDef: piSdk.ToolDefinition<any, any>,
  cwd: string,
  overlay: CowOverlay,
): piSdk.ToolDefinition<any, any> {
  return {
    ...baseFindDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const cleanPathArg =
        typeof params?.path === "string" ? params.path.trim().replace(/^@/, "") : "";
      const searchRoot = cleanPathArg ? path.resolve(cwd, cleanPathArg) : cwd;

      if (overlay.hasDeletedFile(searchRoot)) {
        throw new Error(`Path not found: ${searchRoot}`);
      }

      const existsInOverlay =
        overlay.hasFile(searchRoot) ||
        overlay.hasVirtualDir(searchRoot) ||
        overlay.getEntries().some((e) => !e.deleted && isInsideWorkspace(searchRoot, e.absPath));

      let baseRes: { content: Array<{ type: "text"; text: string }>; [key: string]: any };
      try {
        baseRes = await baseFindDef.execute(toolCallId, params, signal, onUpdate, ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/path not found|ENOENT/i.test(msg) && existsInOverlay) {
          baseRes = {
            content: [{ type: "text" as const, text: "No files found matching pattern" }],
          };
        } else {
          throw err;
        }
      }

      const entries = overlay.getEntries();
      const deletedEntries = entries.filter((e) => e.deleted === true);
      const addedEntries = entries.filter((e) => !e.deleted && e.baseBuffer === null);
      if (deletedEntries.length === 0 && addedEntries.length === 0) return baseRes;

      const deletedRelSet = new Set<string>();
      for (const entry of deletedEntries) {
        if (!isInsideWorkspace(searchRoot, entry.absPath)) continue;
        const rel = toPosixRelPath(searchRoot, entry.absPath);
        if (rel) {
          deletedRelSet.add(rel);
          deletedRelSet.add(rel.replace(/\//g, "\\"));
        }
      }

      const rawPattern = String(params?.pattern ?? "*");
      const hasGlobMeta = /[*?]/.test(rawPattern);
      const matcher = hasGlobMeta ? globToRegExp(rawPattern) : null;

      const extraRelPaths: string[] = [];
      for (const entry of addedEntries) {
        if (!isInsideWorkspace(searchRoot, entry.absPath)) continue;
        const rel = toPosixRelPath(searchRoot, entry.absPath);
        const baseName = path.basename(entry.absPath);
        const matched = matcher
          ? matcher.test(rel) || matcher.test(baseName)
          : rel.toLowerCase().includes(rawPattern.toLowerCase());
        if (matched) {
          extraRelPaths.push(rel);
        }
      }

      if (deletedRelSet.size === 0 && extraRelPaths.length === 0) return baseRes;

      const firstBlock = baseRes.content?.[0];
      const origText = firstBlock && firstBlock.type === "text" ? firstBlock.text : "";
      const keptOrigLines =
        origText === "No files found matching pattern"
          ? []
          : origText
              .split(/\r?\n/)
              .map((l: string) => l.trim())
              .filter((l: string) => Boolean(l) && !deletedRelSet.has(l) && !deletedRelSet.has(l.replace(/\//g, "\\")));

      const existingLines = new Set(keptOrigLines);
      const mergedAdd = extraRelPaths.filter((p) => !existingLines.has(p));
      const combined = [...keptOrigLines, ...mergedAdd];
      const nextText = combined.length > 0 ? combined.join("\n") : "No files found matching pattern";
      return {
        ...baseRes,
        content: [{ type: "text" as const, text: nextText }],
      };
    },
  };
}

export function wrapGrepToolForOverlay(
  baseGrepDef: piSdk.ToolDefinition<any, any>,
  cwd: string,
  overlay: CowOverlay,
): piSdk.ToolDefinition<any, any> {
  return {
    ...baseGrepDef,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const cleanPathArg =
        typeof params?.path === "string" ? params.path.trim().replace(/^@/, "") : "";
      const searchRoot = cleanPathArg ? path.resolve(cwd, cleanPathArg) : cwd;

      if (overlay.hasDeletedFile(searchRoot)) {
        throw new Error(`Path not found: ${searchRoot}`);
      }

      const existsInOverlay =
        overlay.hasFile(searchRoot) ||
        overlay.hasVirtualDir(searchRoot) ||
        overlay.getEntries().some((e) => !e.deleted && isInsideWorkspace(searchRoot, e.absPath));

      let baseRes: { content: Array<{ type: "text"; text: string }>; [key: string]: any };
      try {
        baseRes = await baseGrepDef.execute(toolCallId, params, signal, onUpdate, ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/path not found|ENOENT/i.test(msg) && existsInOverlay) {
          baseRes = {
            content: [{ type: "text" as const, text: "No matches found" }],
          };
        } else {
          throw err;
        }
      }

      if (overlay.size === 0) return baseRes;

      const patternStr = String(params?.pattern ?? "");
      if (!patternStr) return baseRes;

      const flags = params?.ignoreCase ? "i" : "";
      let regex: RegExp;
      try {
        const src = params?.literal
          ? patternStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : patternStr;
        regex = new RegExp(src, flags);
      } catch {
        return baseRes;
      }

      const isSingleFileTarget =
        overlay.hasFile(searchRoot) ||
        (() => {
          try {
            return fs.statSync(searchRoot).isFile();
          } catch {
            return false;
          }
        })();

      const globMatcher =
        typeof params?.glob === "string" && params.glob.trim()
          ? globToRegExp(params.glob.trim())
          : null;

      const overlayRelSet = new Set<string>();
      const overlayMatches: string[] = [];

      for (const entry of overlay.getEntries()) {
        if (!isInsideWorkspace(searchRoot, entry.absPath)) continue;
        const baseName = path.basename(entry.absPath);
        const displayPath = isSingleFileTarget
          ? baseName
          : toPosixRelPath(searchRoot, entry.absPath) || baseName;

        if (globMatcher && !globMatcher.test(displayPath) && !globMatcher.test(baseName)) {
          continue;
        }
        overlayRelSet.add(displayPath);
        overlayRelSet.add(displayPath.replace(/\//g, "\\"));
        overlayRelSet.add(entry.relPath);
        overlayRelSet.add(entry.relPath.replace(/\//g, "\\"));

        if (!entry.deleted) {
          const lines = decodeBufferToText(entry.currentBuffer).split("\n");
          for (let idx = 0; idx < lines.length; idx++) {
            if (regex.test(lines[idx])) {
              overlayMatches.push(`${displayPath}:${idx + 1}: ${lines[idx]}`);
            }
          }
        }
      }

      if (overlayRelSet.size === 0) return baseRes;

      const firstBlock = baseRes.content?.[0];
      const origText = firstBlock && firstBlock.type === "text" ? firstBlock.text : "";
      const keptOrigLines = origText
        .split(/\r?\n/)
        .filter((line: string) => {
          if (!line.trim() || line === "No matches found") return false;
          for (const rel of overlayRelSet) {
            if (line.startsWith(`${rel}:`) || line.startsWith(`${rel}-`)) {
              return false;
            }
          }
          return true;
        });

      const combined = [...overlayMatches, ...keptOrigLines];
      const finalText = combined.length > 0 ? combined.join("\n") : "No matches found";
      return {
        ...baseRes,
        content: [{ type: "text" as const, text: finalText }],
      };
    },
  };
}

export const createNativePiInprocSession: InprocSessionFactory = async (
  params: CreateInprocSessionParams,
): Promise<InprocSessionHandle> => {
  const {
    workerId,
    roleId,
    roleSpec,
    resolvedModel,
    cwd,
    isolation,
    overlay,
    promptAbs,
    inprocExtensions,
    ctx,
    onProgress,
    onWarning,
  } = params;

  const modelFromRegistry = ctx.modelRegistry?.find(
    resolvedModel.provider,
    resolvedModel.model,
  );
  const effectiveModel =
    modelFromRegistry ??
    (ctx.model &&
    ctx.model.provider === resolvedModel.provider &&
    ctx.model.id === resolvedModel.model
      ? ctx.model
      : undefined);

  if (!effectiveModel) {
    throw new Error(
      `进程内子角色 "${roleId}" 无法启动：模型注册表中未找到 ${resolvedModel.provider}/${resolvedModel.model}。`,
    );
  }

  let capturedReport: { summary: string; status: WorkerReportStatus } | null = null;
  let totalTurns = 0;

  const allowedBuiltins = new Set(resolveEffectiveBuiltinTools(roleSpec));
  const ops = overlay?.createToolOperations();
  const customTools: piSdk.ToolDefinition<any, any>[] = [];

  if (allowedBuiltins.has("read")) {
    customTools.push(
      piSdk.createReadToolDefinition(cwd, ops ? { operations: ops.read } : undefined),
    );
  }
  if (allowedBuiltins.has("bash")) {
    customTools.push(piSdk.createBashToolDefinition(cwd));
  }
  if (allowedBuiltins.has("edit") && roleSpec.writable) {
    customTools.push(
      piSdk.createEditToolDefinition(cwd, ops ? { operations: ops.edit } : undefined),
    );
  }
  if (allowedBuiltins.has("write") && roleSpec.writable) {
    customTools.push(
      piSdk.createWriteToolDefinition(cwd, ops ? { operations: ops.write } : undefined),
    );
  }
  if (overlay && roleSpec.writable && allowedBuiltins.has("write")) {
    customTools.push({
      name: "fs_ops",
      label: "FS Ops",
      description:
        "Delete or move/rename files safely inside the CoW Overlay sandbox without touching disk directly.",
      promptSnippet: "Delete or move/rename a workspace file inside CoW Overlay",
      parameters: Type.Object({
        action: Type.String({
          description: '"delete" to remove a file, or "move" to rename/move a file within workspace',
        }),
        path: Type.String({
          description: "Target file path (or source path when moving)",
        }),
        destinationPath: Type.Optional(
          Type.String({
            description: "Destination file path when action is move",
          }),
        ),
      }),
      async execute(
        _toolCallId,
        fsParams: { action: string; path: string; destinationPath?: string },
      ) {
        const action = fsParams.action?.trim().toLowerCase() ?? "";
        const cleanSrc = typeof fsParams.path === "string" ? fsParams.path.trim().replace(/^@/, "") : "";
        if (!cleanSrc) {
          throw new Error("`path` 不能为空。");
        }
        const srcAbs = path.resolve(cwd, cleanSrc);
        if (action === "delete") {
          await overlay.deleteFile(srcAbs);
          return {
            content: [{ type: "text" as const, text: `Deleted (overlay): ${cleanSrc}` }],
          };
        }
        if (action === "move") {
          const cleanDst =
            typeof fsParams.destinationPath === "string"
              ? fsParams.destinationPath.trim().replace(/^@/, "")
              : "";
          if (!cleanDst) {
            throw new Error("`action` 为 \"move\" 时必须提供非空的 `destinationPath`。");
          }
          const dstAbs = path.resolve(cwd, cleanDst);
          await overlay.moveFile(srcAbs, dstAbs);
          return {
            content: [
              { type: "text" as const, text: `Moved (overlay): ${cleanSrc} -> ${cleanDst}` },
            ],
          };
        }
        throw new Error(`不支持的 fs_ops action: "${fsParams.action}"（仅支持 "delete" 或 "move"）。`);
      },
    });
  }
  if (allowedBuiltins.has("grep")) {
    const baseGrep = piSdk.createGrepToolDefinition(cwd);
    customTools.push(overlay ? wrapGrepToolForOverlay(baseGrep, cwd, overlay) : baseGrep);
  }
  if (allowedBuiltins.has("find")) {
    const baseFind = piSdk.createFindToolDefinition(cwd);
    customTools.push(overlay ? wrapFindToolForOverlay(baseFind, cwd, overlay) : baseFind);
  }
  if (allowedBuiltins.has("ls")) {
    customTools.push(
      piSdk.createLsToolDefinition(cwd, ops ? { operations: ops.ls } : undefined),
    );
  }

  customTools.push({
    name: SUBAGENT_REPORT_TOOL_NAME,
    label: "Herdr Report",
    description:
      "Submit your final or blocked report to the parent orchestrator and immediately end the current turn.",
    promptSnippet: "Submit final or blocked report to parent orchestrator and end turn immediately",
    promptGuidelines: [
      "When your assigned task is complete or blocked, call `herdr_report` with `summary` and `status`.",
      "Finish all required edits/checks first and never combine `herdr_report` with other tool calls in the same batch.",
    ],
    parameters: Type.Object({
      summary: Type.String({
        description:
          "Concise, structured report for the parent session (paths, line ranges, findings, changes, or blocker details).",
      }),
      status: Type.Optional(
        Type.String({
          description: 'Completion status: "done" (default) or "blocked"',
        }),
      ),
    }),
    async execute(_toolCallId, reportParams: { summary: string; status?: string }) {
      const summary = reportParams.summary?.trim() ?? "";
      if (!summary) {
        throw new Error("`summary` 不能为空，请提供精炼的任务结果或受阻说明。");
      }
      const status: WorkerReportStatus =
        reportParams.status?.trim().toLowerCase() === "blocked" ? "blocked" : "done";
      capturedReport = { summary, status };
      return {
        content: [{ type: "text" as const, text: `Report captured (${status}).` }],
        details: { role: roleId, status, summary, deliveredVia: "inproc-memory" },
        terminate: true,
      };
    },
  });

  const appendPrompts: string[] = [];
  if (promptAbs) {
    const promptContent = readPromptFileCached(promptAbs);
    if (promptContent !== null) {
      appendPrompts.push(promptContent);
    }
  }
  if (isolation === "overlay") {
    appendPrompts.push(
      "你当前运行在进程内写时复制隔离沙箱（CoW Overlay）中：请仅使用 `read`、`edit`、`write`、`grep`、`find`、`ls` 操作文件；" +
        "如需安全删除或重命名/移动文件，请使用 `fs_ops` 工具（`action: \"delete\" | \"move\"`）；" +
        "不要调用 `p4` / `git` 变更命令，也不要在 `bash` 中运行重型全量编译，合并与版本控制检出将由父编排器统一原子完成。",
    );
  }

  const agentDir = getAgentDir();
  const settingsManager = piSdk.SettingsManager.inMemory({
    packages: [],
    extensions: [],
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
  });

  const guardExtension: piSdk.ExtensionFactory = (subPi) => {
    subPi.on("tool_call", async (event) => {
      if ((event.toolName === "write" || event.toolName === "edit") && !roleSpec.writable) {
        return {
          block: true,
          reason: `当前会话角色 "${roleId}" 为只读权限（writable: false），禁止调用 ${event.toolName} 修改文件。`,
        };
      }
      if (event.toolName === "bash" || event.toolName === "powershell") {
        const cmd =
          event.input && typeof event.input === "object" && "command" in event.input
            ? String((event.input as { command?: unknown }).command ?? "")
            : "";
        if (cmd) {
          const verdict = evaluateWorkerShellCommand(cmd, {
            roleId,
            writable: roleSpec.writable,
            isolation,
            allowGitCommit: roleSpec.allowGitCommit,
            allowNestedDispatch: roleSpec.allowNestedDispatch,
          });
          if (verdict) return verdict;
        }
      }
      return undefined;
    });
  };

  const { factories: extraFactories, warnings: extWarnings } = await loadInprocExtensionFactories(
    inprocExtensions,
    {
      workerId,
      role: roleId,
      writable: roleSpec.writable,
      isolation,
      cwd,
    },
  );
  for (const w of extWarnings) {
    onWarning?.(w);
  }

  const resourceLoader = new piSdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: appendPrompts.length > 0 ? appendPrompts : undefined,
    extensionFactories: [guardExtension, ...extraFactories],
  });
  await resourceLoader.reload();

  const { session } = await piSdk.createAgentSession({
    cwd,
    agentDir,
    model: effectiveModel,
    thinkingLevel: resolvedModel.thinking,
    noTools: "builtin",
    customTools,
    resourceLoader,
    sessionManager: piSdk.SessionManager.inMemory(cwd),
    settingsManager,
  });

  let lastProgressAt = 0;
  let lastTurnStartAt = 0;
  let prevOutputTokens = 0;
  let lastTokPerSec: number | null = null;
  let latestActivity = "thinking";

  let toolCallsCount = 0;
  let toolErrorsCount = 0;
  const errorBuckets = new Map<string, InprocToolFrictionItem>();

  const snapshotToolSummary = (): InprocToolSummary | undefined => {
    if (toolCallsCount === 0 && toolErrorsCount === 0) return undefined;
    const friction = Array.from(errorBuckets.values())
      .filter((item) => item.count >= 3)
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)
      .map((item) => ({ ...item }));
    return {
      calls: toolCallsCount,
      errors: toolErrorsCount,
      friction,
    };
  };

  const snapshotUsage = (): InprocUsageSnapshot | undefined => {
    try {
      const stats = typeof session.getSessionStats === "function" ? session.getSessionStats() : null;
      const ctxUsage = typeof session.getContextUsage === "function" ? session.getContextUsage() : null;
      if (!stats && !ctxUsage) return undefined;
      const inputTok = typeof stats?.tokens?.input === "number" ? stats.tokens.input : 0;
      const outTok = typeof stats?.tokens?.output === "number" ? stats.tokens.output : 0;
      const cacheReadTok = typeof stats?.tokens?.cacheRead === "number" ? stats.tokens.cacheRead : 0;
      const cacheWriteTok = typeof stats?.tokens?.cacheWrite === "number" ? stats.tokens.cacheWrite : 0;
      const totalTokens =
        typeof stats?.tokens?.total === "number" && Number.isFinite(stats.tokens.total)
          ? stats.tokens.total
          : inputTok + outTok + cacheReadTok + cacheWriteTok > 0
            ? inputTok + outTok + cacheReadTok + cacheWriteTok
            : null;
      const cacheDenom = inputTok + cacheReadTok;
      const cacheHitPct = cacheDenom > 0 ? Math.round((cacheReadTok / cacheDenom) * 100) : null;
      const cost = typeof stats?.cost === "number" && Number.isFinite(stats.cost) ? stats.cost : 0;
      const contextPercent =
        typeof ctxUsage?.percent === "number" && Number.isFinite(ctxUsage.percent)
          ? ctxUsage.percent
          : null;
      const contextTokens =
        typeof ctxUsage?.tokens === "number" && Number.isFinite(ctxUsage.tokens)
          ? ctxUsage.tokens
          : null;
      const contextWindow =
        typeof ctxUsage?.contextWindow === "number" && Number.isFinite(ctxUsage.contextWindow)
          ? ctxUsage.contextWindow
          : null;
      return {
        cost,
        contextPercent,
        contextTokens,
        contextWindow,
        outputTokens: outTok,
        totalTokens,
        cacheHitPct,
        tokPerSec: lastTokPerSec,
      };
    } catch {
      return undefined;
    }
  };

  const emitProgress = (activity: string, force = false) => {
    latestActivity = activity;
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < 120) return;
    lastProgressAt = now;
    onProgress({
      workerId,
      role: roleId,
      turn: Math.max(1, totalTurns),
      activity,
      usage: snapshotUsage(),
      ...(overlay ? { modifiedFilesCount: overlay.size } : {}),
    });
  };

  const unsubscribe = session.subscribe((event: any) => {
    if (event.type === "turn_start") {
      totalTurns += 1;
      lastTurnStartAt = Date.now();
      emitProgress("thinking", true);
    } else if (event.type === "tool_execution_start") {
      if (event.toolName !== SUBAGENT_REPORT_TOOL_NAME) {
        toolCallsCount += 1;
      }
      emitProgress(
        summarizeToolActivity(event.toolName, event.args),
        event.toolName === SUBAGENT_REPORT_TOOL_NAME,
      );
    } else if (event.type === "tool_execution_end") {
      if (event.isError && event.toolName !== SUBAGENT_REPORT_TOOL_NAME) {
        toolErrorsCount += 1;
        const text = extractResultText(event.result);
        const key = normalizeInprocErrorKey(String(event.toolName ?? "tool"), text);
        const existing = errorBuckets.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          const sample =
            text
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find(Boolean)
              ?.slice(0, 160) ?? "unknown error";
          errorBuckets.set(key, {
            key,
            tool: String(event.toolName ?? "tool"),
            count: 1,
            sample,
          });
        }
      }
    } else if (event.type === "message_end" || event.type === "turn_end") {
      const stats = typeof session.getSessionStats === "function" ? session.getSessionStats() : null;
      const outTok = typeof stats?.tokens?.output === "number" ? stats.tokens.output : prevOutputTokens;
      const deltaOut = Math.max(0, outTok - prevOutputTokens);
      const elapsedSec = lastTurnStartAt > 0 ? (Date.now() - lastTurnStartAt) / 1000 : 0;
      if (deltaOut >= 8 && elapsedSec >= 0.25) {
        lastTokPerSec = Math.round((deltaOut / elapsedSec) * 10) / 10;
      }
      prevOutputTokens = outTok;
      emitProgress(event.type === "turn_end" ? "thinking" : latestActivity, event.type === "turn_end");
    }
  });

  let disposed = false;

  return {
    async runTurn(promptText: string, signal?: AbortSignal): Promise<InprocTurnResult> {
      if (disposed) {
        throw new Error(`进程内会话 "${workerId}" 已销毁，无法继续执行。`);
      }
      capturedReport = null;

      let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
      let rejectAbortGrace: ((err: Error) => void) | undefined;
      const abortGracePromise = new Promise<never>((_, reject) => {
        rejectAbortGrace = reject;
      });
      abortGracePromise.catch(() => {});

      const onAbort = () => {
        void Promise.resolve(session.abort()).catch(() => {});
        if (!abortGraceTimer) {
          abortGraceTimer = setTimeout(() => {
            rejectAbortGrace?.(new Error("aborted"));
          }, 500);
          abortGraceTimer.unref?.();
        }
      };
      if (signal?.aborted) {
        throw new Error("aborted");
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      const promptPromise = session.prompt(promptText);
      promptPromise.catch(() => {});

      try {
        await Promise.race([promptPromise, abortGracePromise]);
      } finally {
        if (abortGraceTimer) {
          clearTimeout(abortGraceTimer);
          abortGraceTimer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
      }

      if (signal?.aborted) {
        throw new Error("aborted");
      }

      const finalUsage = snapshotUsage();
      const finalToolSummary = snapshotToolSummary();
      const reportSnapshot = capturedReport as {
        summary: string;
        status: WorkerReportStatus;
      } | null;
      if (reportSnapshot) {
        return {
          report: reportSnapshot.summary,
          reportStatus: reportSnapshot.status,
          deliveredVia: "herdr_report",
          turns: Math.max(1, totalTurns),
          ...(finalUsage ? { usage: finalUsage } : {}),
          ...(finalToolSummary ? { toolSummary: finalToolSummary } : {}),
        };
      }

      const fallbackText = session.getLastAssistantText()?.trim() || "(no output)";
      return {
        report: fallbackText,
        reportStatus: "done",
        deliveredVia: "assistant_text",
        turns: Math.max(1, totalTurns),
        ...(finalUsage ? { usage: finalUsage } : {}),
        ...(finalToolSummary ? { toolSummary: finalToolSummary } : {}),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribe();
      } catch {
        // ignore
      }
      try {
        session.dispose();
      } catch {
        // ignore
      }
    },
  };
};
