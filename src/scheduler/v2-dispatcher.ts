import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  type HarnessConfig,
  type IsolationMode,
  type ResolvedRoleModel,
  type RoleSpec,
  type ThinkingLevel,
  getOverlaysStorageDir,
  resolveEffectiveInprocExtensions,
  resolveRoleModel,
} from "../config.ts";
import {
  hydrateBundleFiles,
  loadOverlayBundle,
  saveOverlayBundle,
  updateOverlayBundleStatus,
  validateBundleAgainstDisk,
} from "../isolation/bundle-store.ts";
import { CowOverlay } from "../isolation/cow-overlay.ts";
import {
  type FileMergeConflict,
  formatConflictSummary,
  mergeWorkerOverlays,
} from "../isolation/merge-engine.ts";
import type { WorkerReportStatus } from "../report.ts";
import {
  type InprocSessionFactory,
  type InprocSessionHandle,
  type InprocToolSummary,
  type InprocUsageSnapshot,
  createNativePiInprocSession,
} from "../runtime/inproc-runner.ts";
import { createPiVcsExec } from "../vcs/detector.ts";
import { commitMergedFiles } from "../vcs/p4-adapter.ts";
import type { VcsCommitResult, VcsExecFn } from "../vcs/types.ts";
import {
  type DagNodeSpec,
  executeDag,
  normalizeAndValidateDag,
} from "./dag-scheduler.ts";
import {
  type VerifyLoopResult,
  buildVerifyRepairPrompt,
  runVerifyAndRepairLoop,
} from "./verify-loop.ts";

export interface V2WorkerNodeInput {
  id?: string;
  role: string;
  task: string;
  name?: string;
  title?: string;
  isolation?: IsolationMode;
  dependsOn?: string[];
  verify?: string[];
}

export interface ExecuteV2DispatchOptions {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  config: HarnessConfig;
  parentThinking?: ThinkingLevel;
  nodes: readonly V2WorkerNodeInput[];
  isSingleMode: boolean;
  batchTitle?: string;
  changelist?: string | number;
  batchVerify?: readonly string[];
  maxRepairTurns?: number;
  maxConcurrency?: number;
  waitTimeoutSec: number;
  signal?: AbortSignal;
  onUpdate?: (partial: { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> }) => void;
  inprocSessionFactory?: InprocSessionFactory;
  vcsExec?: VcsExecFn;
  verifyShellExec?: (
    command: string,
    signal?: AbortSignal,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
}

interface PreparedV2NodeMeta {
  index: number;
  workerLabel: string;
  title?: string;
  roleSpec: RoleSpec;
  resolvedModel: ResolvedRoleModel;
  expectedModel: string;
  tierFallbackWarning?: string;
  promptAbs?: string;
  isolation: IsolationMode;
}

interface ExecutedV2NodeData {
  workerLabel: string;
  title?: string;
  role: string;
  tierId: string;
  model: string;
  runtime: "inproc";
  isolation: IsolationMode;
  turns: number;
  report: string;
  reportStatus: WorkerReportStatus;
  deliveredVia: "herdr_report" | "assistant_text";
  tierFallbackWarning?: string;
  overlay?: CowOverlay;
  modifiedFiles?: string[];
  usage?: InprocUsageSnapshot;
  toolSummary?: InprocToolSummary;
  warmSession?: InprocSessionHandle;
}

function appendInprocTaskHints(rawTask: string, maxTurnsHint?: number): string {
  const parts = [rawTask.trim()];
  if (
    typeof maxTurnsHint === "number" &&
    Number.isFinite(maxTurnsHint) &&
    Math.floor(maxTurnsHint) >= 1 &&
    !rawTask.includes("轮工具调用内收口")
  ) {
    parts.push(
      `预算约束：请聚焦核心目标，尽量在 ${Math.floor(maxTurnsHint)} 轮工具调用内收口并回报，避免无关全量扫描。`,
    );
  }
  if (!/\bherdr_report\b/.test(rawTask)) {
    parts.push(
      "完成或受阻时请调用 `herdr_report` 工具（传入精炼完整的 `summary` 与 `status`）汇报结论并自动结束当前回合。",
    );
  }
  return parts.join("\n\n");
}

function createDefaultVerifyShellExec(
  pi: ExtensionAPI,
  cwd: string,
): (command: string, signal?: AbortSignal) => Promise<{ code: number; stdout: string; stderr: string }> {
  return async (command, signal) => {
    let shellPath: string | undefined;
    try {
      const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
      if (settings && typeof settings === "object" && "shellPath" in settings) {
        const sp = (settings as { shellPath?: unknown }).shellPath;
        if (typeof sp === "string" && sp.trim()) shellPath = sp.trim();
      }
    } catch {
      // ignore
    }

    const [bin, args] = shellPath
      ? [shellPath, ["-c", command]]
      : process.platform === "win32"
        ? ["cmd.exe", ["/d", "/s", "/c", command]]
        : ["/bin/sh", ["-c", command]];

    const res = await pi.exec(bin, args, {
      cwd,
      timeout: 300_000,
      signal,
    });
    return {
      code: res.code ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  };
}

function compactDispatchTextPayload(
  details: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...details };

  if (Array.isArray(details.verify)) {
    out.verify = details.verify.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const v = entry as Record<string, unknown>;
      if (v.passed === true && Array.isArray(v.results)) {
        return {
          ...v,
          results: v.results.map((r) => {
            if (!r || typeof r !== "object") return r;
            const res = r as Record<string, unknown>;
            return {
              command: res.command,
              code: res.code,
              durationMs: res.durationMs,
            };
          }),
        };
      }
      return v;
    });
  }

  if (Array.isArray(details.conflicts)) {
    out.conflicts = details.conflicts.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const c = entry as Record<string, unknown>;
      if (!Array.isArray(c.hunks)) return c;
      return {
        ...c,
        hunks: c.hunks.map((h) => {
          if (!h || typeof h !== "object") return h;
          const {
            baseLines: _baseLines,
            oursLines: _oursLines,
            theirsLines: _theirsLines,
            ...rest
          } = h as Record<string, unknown>;
          return rest;
        }),
      };
    });
  }

  return out;
}

export async function applySavedOverlayBundle(params: {
  pi: ExtensionAPI;
  cwd: string;
  config: HarnessConfig;
  bundleId: string;
  changelistOverride?: string | number;
  force?: boolean;
  vcsExec?: VcsExecFn;
}): Promise<{
  ok: boolean;
  bundleId: string;
  vcsResult?: VcsCommitResult;
  errorMessage?: string;
}> {
  const overlaysDir = getOverlaysStorageDir(params.cwd, params.config);
  const bundle = loadOverlayBundle(overlaysDir, params.bundleId);
  if (!bundle) {
    return {
      ok: false,
      bundleId: params.bundleId,
      errorMessage: `未找到 Overlay 恢复包 "${params.bundleId}"。`,
    };
  }

  if (!params.force) {
    const valid = validateBundleAgainstDisk(bundle, params.cwd);
    if (!valid.ok) {
      return {
        ok: false,
        bundleId: bundle.bundleId,
        errorMessage: valid.errorMessage,
      };
    }
  }

  const exec = params.vcsExec ?? createPiVcsExec(params.pi);
  const hydrated = hydrateBundleFiles(bundle);
  const targetCl = params.changelistOverride ?? bundle.changelist;
  const vcsMode = params.config.vcs?.mode ?? "auto";

  const vcsRes = await commitMergedFiles(exec, hydrated, vcsMode, {
    cwd: params.cwd,
    title: bundle.title,
    changelist: targetCl,
    perforceConfig: params.config.vcs?.perforce,
  });

  if (!vcsRes.ok) {
    updateOverlayBundleStatus(overlaysDir, bundle.bundleId, {
      status: "pending",
      changelist: vcsRes.changelist ?? bundle.changelist,
      lastError: vcsRes.errorMessage ?? "VCS apply failed",
    });
    return {
      ok: false,
      bundleId: bundle.bundleId,
      vcsResult: vcsRes,
      errorMessage: vcsRes.errorMessage,
    };
  }

  updateOverlayBundleStatus(overlaysDir, bundle.bundleId, {
    status: "applied",
    appliedAt: Date.now(),
    changelist: vcsRes.changelist ?? bundle.changelist,
    lastError: null,
  });

  return {
    ok: true,
    bundleId: bundle.bundleId,
    vcsResult: vcsRes,
  };
}

export async function executeV2Dispatch(
  opts: ExecuteV2DispatchOptions,
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
}> {
  const { pi, ctx, config } = opts;
  const sessionFactory = opts.inprocSessionFactory ?? createNativePiInprocSession;
  const vcsExec = opts.vcsExec ?? createPiVcsExec(pi);
  const verifyExec = opts.verifyShellExec ?? createDefaultVerifyShellExec(pi, ctx.cwd);
  const overlaysDir = getOverlaysStorageDir(ctx.cwd, config);
  const runtimeWarnings: string[] = [];

  // Assign clean worker labels & validate roles/models upfront
  const roleSeqCount = new Map<string, number>();
  const rawDagInputs = opts.nodes.map((item, idx) => {
    const roleSpec = config.roles[item.role];
    if (!roleSpec) {
      const available = Object.keys(config.roles).join(", ") || "(none)";
      throw new Error(
        `未找到角色 "${item.role}"。当前可用角色: ${available}（检查 /roles、~/.pi/agent/harness.json 或 .pi/harness.json）。`,
      );
    }

    const resolvedModel = resolveRoleModel(
      item.role,
      roleSpec,
      config,
      ctx.model,
      opts.parentThinking,
    );
    const expectedModel = `${resolvedModel.provider}/${resolvedModel.model}:${resolvedModel.thinking}`;
    const tierFallbackWarning = resolvedModel.fallbackFromTier
      ? `档位 "${resolvedModel.fallbackFromTier}" 未定义，已自动继承主会话模型 ${resolvedModel.provider}/${resolvedModel.model}`
      : undefined;

    let promptAbs: string | undefined;
    if (roleSpec.prompt) {
      promptAbs = path.resolve(ctx.cwd, roleSpec.prompt);
      if (!fs.existsSync(promptAbs)) {
        throw new Error(`角色 "${item.role}" 提示词文件不存在: ${promptAbs}`);
      }
    }

    const baseTerm = roleSpec.terminal || item.role;
    const nextSeq = (roleSeqCount.get(baseTerm) ?? 0) + 1;
    roleSeqCount.set(baseTerm, nextSeq);
    const workerLabel =
      item.name?.trim().toLowerCase() ||
      item.id?.trim() ||
      (opts.nodes.length === 1 ? baseTerm : `${baseTerm}-${nextSeq}`);

    const isolation: IsolationMode = !roleSpec.writable
      ? "none"
      : (item.isolation ?? roleSpec.isolation ?? "overlay");

    const meta: PreparedV2NodeMeta = {
      index: idx,
      workerLabel,
      title: item.title,
      roleSpec,
      resolvedModel,
      expectedModel,
      tierFallbackWarning,
      promptAbs,
      isolation,
    };

    return {
      id: item.id?.trim() || workerLabel,
      role: item.role,
      task: item.task,
      writable: roleSpec.writable,
      usesOverlay: roleSpec.writable && isolation === "overlay",
      dependsOn: item.dependsOn,
      verify: item.verify ?? roleSpec.verify,
      meta,
    };
  });

  const dagNodes = normalizeAndValidateDag(rawDagInputs);

  // Combined timeout + caller AbortSignal
  const timeoutController = new AbortController();
  let timedOut = false;
  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, Math.max(1, opts.waitTimeoutSec) * 1000);
  timeoutHandle.unref?.();

  const onCallerAbort = () => timeoutController.abort();
  if (opts.signal?.aborted) {
    clearTimeout(timeoutHandle);
    timeoutController.abort();
  } else {
    opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  const liveActivityById = new Map<string, string>();
  const nodeLiveTel = new Map<
    string,
    {
      turn: number;
      activity: string;
      startedAt: number | null;
      finishedAt: number | null;
      usage?: InprocUsageSnapshot;
      modifiedFilesCount?: number;
    }
  >();
  let latestSnapshot: ReadonlyArray<{ id: string; role: string; state: string }> = dagNodes.map(
    (n) => ({ id: n.id, role: n.role, state: "pending" }),
  );
  let lastExtraPhaseText: string | undefined;

  const emitProgressUpdate = (extraPhaseText?: string) => {
    if (extraPhaseText !== undefined) {
      lastExtraPhaseText = extraPhaseText;
    }
    if (!opts.onUpdate) return;
    const completedCount = latestSnapshot.filter((s) => s.state === "completed").length;
    const parts = latestSnapshot.map((s) => {
      const icon =
        s.state === "completed"
          ? "✓"
          : s.state === "running"
            ? "⏳"
            : s.state === "awaiting_flush"
              ? "⇄"
              : s.state === "blocked" || s.state === "failed"
                ? "!"
                : "·";
      const act = s.state === "running" ? liveActivityById.get(s.id) : undefined;
      return act ? `${icon} ${s.id}(${act})` : `${icon} ${s.id}`;
    });

    const phaseNote = extraPhaseText ?? lastExtraPhaseText;
    const text = phaseNote
      ? `${phaseNote} [${parts.join(" | ")}]`
      : `In-proc DAG (${completedCount}/${dagNodes.length}): ${parts.join(" | ")}`;

    opts.onUpdate({
      content: [{ type: "text", text }],
      details: {
        phase: "inproc-dag",
        completed: completedCount,
        total: dagNodes.length,
        ...(phaseNote ? { verifyStatus: phaseNote } : {}),
        terminals: dagNodes.map((n) => {
          const state = latestSnapshot.find((s) => s.id === n.id)?.state ?? "pending";
          const live = nodeLiveTel.get(n.id);
          return {
            id: n.id,
            role: n.role,
            terminal: n.meta.workerLabel,
            address: `inproc:${n.id}`,
            runtime: "inproc",
            isolation: n.meta.isolation,
            status: state,
            ...(n.dependsOn && n.dependsOn.length > 0 ? { dependsOn: [...n.dependsOn] } : {}),
            ...(n.meta.title ? { title: n.meta.title } : {}),
            ...(live && live.turn > 0 ? { turn: live.turn } : {}),
            ...(state === "running" && live?.activity ? { activity: live.activity } : {}),
            ...(live?.startedAt ? { startedAt: live.startedAt } : {}),
            ...(live?.finishedAt ? { finishedAt: live.finishedAt } : {}),
            ...(live?.usage ? { usage: live.usage } : {}),
            ...(typeof live?.modifiedFilesCount === "number" && live.modifiedFilesCount > 0
              ? { modifiedFilesCount: live.modifiedFilesCount }
              : {}),
          };
        }),
      },
    });
  };

  let stickyChangelist: string | number | undefined = opts.changelist;
  let batchVerifyExecuted = false;
  const committedModifiedFiles = new Set<string>();
  const committedAddedFiles = new Set<string>();
  const committedDeletedFiles = new Set<string>();
  const mergeConflicts: FileMergeConflict[] = [];
  const verifySummaries: VerifyLoopResult[] = [];
  const openSessions = new Set<InprocSessionHandle>();

  try {
    const dagResult = await executeDag<PreparedV2NodeMeta, ExecutedV2NodeData>({
      nodes: dagNodes,
      maxConcurrency: opts.maxConcurrency ?? 4,
      signal: timeoutController.signal,
      onStateChange: (snap) => {
        latestSnapshot = snap;
        emitProgressUpdate();
      },
      executeNode: async (node, interpolatedTask, sig) => {
        const { meta } = node;
        nodeLiveTel.set(node.id, {
          turn: 0,
          activity: "starting",
          startedAt: Date.now(),
          finishedAt: null,
        });
        emitProgressUpdate();
        const overlay = node.usesOverlay ? new CowOverlay(node.id, ctx.cwd) : undefined;
        const inprocExtensions = resolveEffectiveInprocExtensions(config, meta.roleSpec, ctx.cwd);
        const handle = await sessionFactory({
          workerId: node.id,
          roleId: node.role,
          roleSpec: meta.roleSpec,
          resolvedModel: meta.resolvedModel,
          cwd: ctx.cwd,
          isolation: meta.isolation,
          overlay,
          promptAbs: meta.promptAbs,
          ...(inprocExtensions.length > 0 ? { inprocExtensions } : {}),
          ctx,
          onWarning: (w) => runtimeWarnings.push(w),
          onProgress: (prog) => {
            const cur = nodeLiveTel.get(node.id);
            if (cur) {
              cur.turn = prog.turn;
              cur.activity = prog.activity;
              if (prog.usage) cur.usage = prog.usage;
              if (typeof prog.modifiedFilesCount === "number") {
                cur.modifiedFilesCount = prog.modifiedFilesCount;
              }
            }
            liveActivityById.set(node.id, `t${prog.turn}:${prog.activity}`);
            emitProgressUpdate();
          },
        });
        openSessions.add(handle);

        const hasVerifyAfter =
          node.usesOverlay &&
          ((opts.batchVerify && opts.batchVerify.length > 0) ||
            (node.verify && node.verify.length > 0));

        try {
          const fullPrompt = appendInprocTaskHints(interpolatedTask, meta.roleSpec.maxTurnsHint);
          const turnRes = await handle.runTurn(fullPrompt, sig);
          const modifiedInOverlay = overlay?.getEntries().map((e) => e.relPath) ?? [];

          const nodeStatus =
            turnRes.reportStatus === "blocked" ? ("blocked" as const) : ("completed" as const);

          // Keep session warm ONLY if this writable overlay node has a post-commit verify gate
          const keepWarm = nodeStatus === "completed" && Boolean(hasVerifyAfter);
          if (!keepWarm) {
            openSessions.delete(handle);
            handle.dispose();
          }

          const curDone = nodeLiveTel.get(node.id);
          if (curDone) {
            if (!curDone.finishedAt) curDone.finishedAt = Date.now();
            if (turnRes.usage) curDone.usage = turnRes.usage;
            if (modifiedInOverlay.length > 0) curDone.modifiedFilesCount = modifiedInOverlay.length;
          }

          return {
            status: nodeStatus,
            report: turnRes.report,
            result: {
              workerLabel: meta.workerLabel,
              title: meta.title,
              role: node.role,
              tierId: meta.resolvedModel.tierId,
              model: meta.expectedModel,
              runtime: "inproc",
              isolation: meta.isolation,
              turns: turnRes.turns,
              report: turnRes.report,
              reportStatus: turnRes.reportStatus,
              deliveredVia: turnRes.deliveredVia,
              tierFallbackWarning: meta.tierFallbackWarning,
              overlay,
              modifiedFiles: modifiedInOverlay,
              ...(turnRes.usage ? { usage: turnRes.usage } : {}),
              ...(turnRes.toolSummary ? { toolSummary: turnRes.toolSummary } : {}),
              ...(keepWarm ? { warmSession: handle } : {}),
            },
          };
        } catch (err) {
          const curErr = nodeLiveTel.get(node.id);
          if (curErr && !curErr.finishedAt) curErr.finishedAt = Date.now();
          openSessions.delete(handle);
          handle.dispose();
          if (timedOut) {
            return {
              status: "timeout",
              report: `执行超时（>${opts.waitTimeoutSec}s）`,
              result: {
                workerLabel: meta.workerLabel,
                title: meta.title,
                role: node.role,
                tierId: meta.resolvedModel.tierId,
                model: meta.expectedModel,
                runtime: "inproc",
                isolation: meta.isolation,
                turns: 0,
                report: "",
                reportStatus: "blocked",
                deliveredVia: "assistant_text",
                tierFallbackWarning: meta.tierFallbackWarning,
              },
            };
          }
          if (opts.signal?.aborted) {
            return {
              status: "aborted",
              report: "Aborted by user",
              result: {
                workerLabel: meta.workerLabel,
                title: meta.title,
                role: node.role,
                tierId: meta.resolvedModel.tierId,
                model: meta.expectedModel,
                runtime: "inproc",
                isolation: meta.isolation,
                turns: 0,
                report: "",
                reportStatus: "blocked",
                deliveredVia: "assistant_text",
                tierFallbackWarning: meta.tierFallbackWarning,
              },
            };
          }
          throw err;
        }
      },

      flushOverlayWave: async (waveItems, sig) => {
        const disposeWaveWarmSessions = () => {
          for (const w of waveItems) {
            if (w.result.warmSession) {
              openSessions.delete(w.result.warmSession);
              w.result.warmSession.dispose();
              w.result.warmSession = undefined;
            }
          }
        };

        try {
          const overlays = waveItems
            .map((w) => w.result.overlay)
            .filter((ov): ov is CowOverlay => Boolean(ov && ov.size > 0));

          const waveWarnings: string[] = [];
          let waveBundleId: string | undefined;
          let waveTitle =
            opts.batchTitle ||
            waveItems
              .map((w) => w.result.title || w.node.id)
              .filter(Boolean)
              .join(", ")
              .slice(0, 60);

          if (overlays.length > 0) {
            emitProgressUpdate("Reconciling CoW overlays (3-way merge)...");
            const mergeRes = await mergeWorkerOverlays(overlays);
            if (!mergeRes.ok) {
              mergeConflicts.push(...mergeRes.conflicts);
              return {
                ok: false,
                errorMessage: formatConflictSummary(mergeRes.conflicts),
              };
            }

            if (mergeRes.mergedFiles.length > 0) {
              const bundle = saveOverlayBundle(overlaysDir, {
                cwd: ctx.cwd,
                title: waveTitle,
                changelist: stickyChangelist !== undefined ? String(stickyChangelist) : undefined,
                status: "pending",
                mergedFiles: mergeRes.mergedFiles,
              });
              waveBundleId = bundle.bundleId;

              emitProgressUpdate("Committing merged files to workspace/VCS...");
              const vcsMode = config.vcs?.mode ?? "auto";
              const commitRes = await commitMergedFiles(
                vcsExec,
                mergeRes.mergedFiles,
                vcsMode,
                {
                  cwd: ctx.cwd,
                  title: waveTitle,
                  changelist: stickyChangelist,
                  perforceConfig: config.vcs?.perforce,
                  signal: sig,
                },
              );

              if (!commitRes.ok) {
                updateOverlayBundleStatus(overlaysDir, bundle.bundleId, {
                  status: "pending",
                  changelist: commitRes.changelist,
                  lastError: commitRes.errorMessage,
                });
                return {
                  ok: false,
                  bundleId: bundle.bundleId,
                  changelist: commitRes.changelist,
                  warnings: commitRes.warnings,
                  errorMessage:
                    `${commitRes.errorMessage ?? "VCS 落盘失败"}` +
                    `（已保存无损恢复包 ${bundle.bundleId}，排障后可执行 \`/workers apply ${bundle.bundleId}\` 重放落盘）`,
                };
              }

              if (commitRes.changelist) {
                stickyChangelist = commitRes.changelist;
              }
              for (const f of commitRes.modifiedFiles) committedModifiedFiles.add(f);
              for (const f of commitRes.addedFiles) committedAddedFiles.add(f);
              for (const f of commitRes.deletedFiles ?? []) committedDeletedFiles.add(f);
              waveWarnings.push(...commitRes.warnings);

              updateOverlayBundleStatus(overlaysDir, bundle.bundleId, {
                status: "applied",
                appliedAt: Date.now(),
                changelist: commitRes.changelist,
                lastError: null,
              });
            }
          }

          // Collect deduplicated verify commands for this wave
          const verifyCmdSet = new Set<string>();
          for (const w of waveItems) {
            for (const c of w.node.verify ?? []) {
              if (c.trim()) verifyCmdSet.add(c.trim());
            }
          }
          // Only run global batchVerify on the final writable wave (no remaining pending/running/awaiting_flush writable nodes, overlay or non-overlay)
          const waveIdSet = new Set(waveItems.map((w) => w.node.id));
          const hasRemainingWritableNodes = dagNodes.some((n) => {
            if (!n.writable || waveIdSet.has(n.id)) return false;
            const st = latestSnapshot.find((s) => s.id === n.id)?.state ?? "pending";
            return st === "pending" || st === "running" || st === "awaiting_flush";
          });
          if (!hasRemainingWritableNodes && opts.batchVerify && opts.batchVerify.length > 0) {
            for (const c of opts.batchVerify) {
              if (c.trim()) verifyCmdSet.add(c.trim());
            }
            batchVerifyExecuted = true;
          }
          const verifyCommands = Array.from(verifyCmdSet);

          if (verifyCommands.length > 0) {
            const firstWaveNode = waveItems[0].node;
            const maxRepairTurns =
              opts.maxRepairTurns ?? firstWaveNode.meta.roleSpec.maxRepairTurns ?? 2;

            const singleWarmItem =
              waveItems.length === 1 &&
              waveItems[0].result.warmSession &&
              waveItems[0].result.overlay
                ? waveItems[0]
                : undefined;

            if (!singleWarmItem) {
              disposeWaveWarmSessions();
            }

            let sharedRepairOverlay: CowOverlay | undefined;
            let sharedRepairSession: InprocSessionHandle | undefined;
            let currentRepairAttempt = 1;
            let verifyOutcome: VerifyLoopResult;

            try {
              verifyOutcome = await runVerifyAndRepairLoop({
                commands: verifyCommands,
                maxRepairTurns,
                signal: sig,
                onStatusUpdate: (msg) => emitProgressUpdate(msg),
                execCommand: verifyExec,
                runRepairAttempt: async (attempt, failure) => {
                  currentRepairAttempt = attempt;
                  const touchedFiles = [
                    ...committedModifiedFiles,
                    ...committedAddedFiles,
                  ];
                  const repairPrompt = buildVerifyRepairPrompt(
                    attempt,
                    maxRepairTurns,
                    failure,
                    touchedFiles,
                  );

                  let repairOverlay: CowOverlay;
                  let repairSession: InprocSessionHandle;

                  if (singleWarmItem?.result.warmSession && singleWarmItem.result.overlay) {
                    repairOverlay = singleWarmItem.result.overlay;
                    repairOverlay.clear();
                    repairSession = singleWarmItem.result.warmSession;
                  } else if (sharedRepairSession && sharedRepairOverlay) {
                    sharedRepairOverlay.clear();
                    repairOverlay = sharedRepairOverlay;
                    repairSession = sharedRepairSession;
                  } else {
                    sharedRepairOverlay = new CowOverlay("repair-wave", ctx.cwd);
                    const repairInprocExtensions = resolveEffectiveInprocExtensions(
                      config,
                      firstWaveNode.meta.roleSpec,
                      ctx.cwd,
                    );
                    sharedRepairSession = await sessionFactory({
                      workerId: `repair-${attempt}`,
                      roleId: firstWaveNode.role,
                      roleSpec: firstWaveNode.meta.roleSpec,
                      resolvedModel: firstWaveNode.meta.resolvedModel,
                      cwd: ctx.cwd,
                      isolation: "overlay",
                      overlay: sharedRepairOverlay,
                      promptAbs: firstWaveNode.meta.promptAbs,
                      ...(repairInprocExtensions.length > 0
                        ? { inprocExtensions: repairInprocExtensions }
                        : {}),
                      ctx,
                      onWarning: (w) => runtimeWarnings.push(w),
                      onProgress: (prog) => {
                        emitProgressUpdate(
                          `Auto-repair #${currentRepairAttempt}/${maxRepairTurns} (${prog.activity})`,
                        );
                      },
                    });
                    openSessions.add(sharedRepairSession);
                    repairOverlay = sharedRepairOverlay;
                    repairSession = sharedRepairSession;
                  }

                  const turnOut = await repairSession.runTurn(repairPrompt, sig);
                  if (turnOut.reportStatus === "blocked" || repairOverlay.size === 0) {
                    return { repaired: false, summary: turnOut.report };
                  }

                  const repairMerge = await mergeWorkerOverlays([repairOverlay]);
                  if (!repairMerge.ok || repairMerge.mergedFiles.length === 0) {
                    return { repaired: false, summary: turnOut.report };
                  }

                  const repairBundle = saveOverlayBundle(overlaysDir, {
                    cwd: ctx.cwd,
                    title: `${waveTitle || "verify"}-repair-${attempt}`,
                    changelist:
                      stickyChangelist !== undefined ? String(stickyChangelist) : undefined,
                    status: "pending",
                    mergedFiles: repairMerge.mergedFiles,
                  });

                  const repairCommit = await commitMergedFiles(
                    vcsExec,
                    repairMerge.mergedFiles,
                    config.vcs?.mode ?? "auto",
                    {
                      cwd: ctx.cwd,
                      title: `${waveTitle || "verify"}-repair-${attempt}`,
                      changelist: stickyChangelist,
                      perforceConfig: config.vcs?.perforce,
                      signal: sig,
                    },
                  );
                  if (!repairCommit.ok) {
                    updateOverlayBundleStatus(overlaysDir, repairBundle.bundleId, {
                      status: "pending",
                      changelist: repairCommit.changelist,
                      lastError: repairCommit.errorMessage,
                    });
                    return {
                      repaired: false,
                      summary:
                        `${turnOut.report} (落盘失败: ${repairCommit.errorMessage}` +
                        `（已保存修复恢复包 ${repairBundle.bundleId}，可执行 /workers apply ${repairBundle.bundleId} 重放）)`,
                    };
                  }
                  if (repairCommit.changelist) {
                    stickyChangelist = repairCommit.changelist;
                  }
                  for (const f of repairCommit.modifiedFiles) committedModifiedFiles.add(f);
                  for (const f of repairCommit.addedFiles) committedAddedFiles.add(f);
                  for (const f of repairCommit.deletedFiles ?? []) committedDeletedFiles.add(f);
                  waveWarnings.push(...repairCommit.warnings);
                  updateOverlayBundleStatus(overlaysDir, repairBundle.bundleId, {
                    status: "applied",
                    appliedAt: Date.now(),
                    changelist: repairCommit.changelist,
                    lastError: null,
                  });
                  waveBundleId = repairBundle.bundleId;
                  return { repaired: true, summary: turnOut.report };
                },
              });
            } finally {
              if (sharedRepairSession) {
                openSessions.delete(sharedRepairSession);
                sharedRepairSession.dispose();
                sharedRepairSession = undefined;
              }
              sharedRepairOverlay = undefined;
            }

            verifySummaries.push(verifyOutcome);
            if (!verifyOutcome.passed) {
              return {
                ok: false,
                changelist: stickyChangelist !== undefined ? String(stickyChangelist) : undefined,
                bundleId: waveBundleId,
                warnings: waveWarnings,
                errorMessage:
                  `验证门禁未通过（已自动修复重试 ${verifyOutcome.repairTurnsUsed} 轮）：` +
                  `命令 \`${verifyOutcome.failedCommand}\` 失败 —\n${verifyOutcome.failureOutput ?? ""}`,
              };
            }
          }

          return {
            ok: true,
            changelist: stickyChangelist !== undefined ? String(stickyChangelist) : undefined,
            bundleId: waveBundleId,
            warnings: waveWarnings,
          };
        } finally {
          disposeWaveWarmSessions();
        }
      },
    });

    const formattedWorkers = dagResult.outcomes.map((outcome, idx) => {
      const node = dagNodes[idx];
      const data = outcome.result;
      const mappedStatus =
        outcome.status === "blocked"
          ? "completed"
          : outcome.status;
      const reportStatus: WorkerReportStatus | undefined =
        outcome.status === "blocked"
          ? "blocked"
          : data?.reportStatus;

      const live = nodeLiveTel.get(node.id);
      const nodeDurationMs =
        live?.startedAt && live?.finishedAt ? Math.max(0, live.finishedAt - live.startedAt) : undefined;

      const finalUsage = data?.usage ?? live?.usage;
      return {
        id: node.id,
        status: mappedStatus,
        reused: false,
        runtime: "inproc",
        isolation: node.meta.isolation,
        role: node.role,
        terminal: node.meta.workerLabel,
        address: `inproc:${node.id}`,
        tier: node.meta.resolvedModel.tierId,
        model: node.meta.expectedModel,
        layout: node.usesOverlay ? "inproc:overlay" : "inproc",
        taskFile: null,
        ...(node.dependsOn && node.dependsOn.length > 0 ? { dependsOn: [...node.dependsOn] } : {}),
        ...(node.meta.title ? { title: node.meta.title } : {}),
        ...(node.meta.tierFallbackWarning
          ? { tierFallbackWarning: node.meta.tierFallbackWarning }
          : {}),
        ...(live?.startedAt ? { startedAt: live.startedAt } : {}),
        ...(live?.finishedAt ? { finishedAt: live.finishedAt } : {}),
        ...(nodeDurationMs !== undefined ? { durationMs: nodeDurationMs } : {}),
        ...(data?.turns !== undefined ? { turns: data.turns } : {}),
        ...(data?.modifiedFiles && data.modifiedFiles.length > 0
          ? { modifiedFiles: data.modifiedFiles }
          : {}),
        ...(finalUsage ? { usage: finalUsage } : {}),
        ...(data?.toolSummary ? { toolSummary: data.toolSummary } : {}),
        ...(outcome.report !== undefined ? { report: outcome.report } : {}),
        ...(reportStatus !== undefined ? { reportStatus } : {}),
        ...(outcome.skipReason ? { skipReason: outcome.skipReason } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        reportDeliveredVia: data?.deliveredVia ?? "herdr_report",
        reportDeliveredViaHcSend: false,
      };
    });

    let postBatchVerifyError: string | undefined;
    let finalBundleId: string | undefined = dagResult.bundleId;
    const hasCompletedNonOverlayWriter = dagResult.outcomes.some((o, idx) => {
      const node = dagNodes[idx];
      return node.writable && !node.usesOverlay && o.status === "completed";
    });
    const finalVerifyCmdSet = new Set<string>();
    for (let idx = 0; idx < dagResult.outcomes.length; idx++) {
      const outcome = dagResult.outcomes[idx];
      const node = dagNodes[idx];
      if (!node.usesOverlay && node.writable && outcome.status === "completed") {
        for (const c of node.verify ?? []) {
          if (c.trim()) finalVerifyCmdSet.add(c.trim());
        }
      }
    }
    if (!batchVerifyExecuted && opts.batchVerify && opts.batchVerify.length > 0) {
      for (const c of opts.batchVerify) {
        if (c.trim()) finalVerifyCmdSet.add(c.trim());
      }
    }
    const finalVerifyCmds = Array.from(finalVerifyCmdSet);
    if (
      !timeoutController.signal.aborted &&
      dagResult.status !== "aborted" &&
      dagResult.status !== "timeout" &&
      !dagResult.flushError &&
      finalVerifyCmds.length > 0 &&
      (committedModifiedFiles.size > 0 ||
        committedAddedFiles.size > 0 ||
        committedDeletedFiles.size > 0 ||
        hasCompletedNonOverlayWriter)
    ) {
      if (!batchVerifyExecuted && opts.batchVerify && opts.batchVerify.length > 0) {
        batchVerifyExecuted = true;
      }
      const repairAnchorNode =
        dagNodes.find((n) => n.writable) ?? dagNodes[dagNodes.length - 1];
      const maxRepairTurns =
        opts.maxRepairTurns ?? repairAnchorNode.meta.roleSpec.maxRepairTurns ?? 2;
      const finalVerifyOutcome = await runVerifyAndRepairLoop({
        commands: finalVerifyCmds,
        maxRepairTurns,
        signal: timeoutController.signal,
        onStatusUpdate: (msg) => emitProgressUpdate(msg),
        execCommand: verifyExec,
        runRepairAttempt: async (attempt, failure) => {
          const repairOverlay = new CowOverlay(`repair-final-${attempt}`, ctx.cwd);
          const repairInprocExtensions = resolveEffectiveInprocExtensions(
            config,
            repairAnchorNode.meta.roleSpec,
            ctx.cwd,
          );
          const repairSession = await sessionFactory({
            workerId: `repair-final-${attempt}`,
            roleId: repairAnchorNode.role,
            roleSpec: repairAnchorNode.meta.roleSpec,
            resolvedModel: repairAnchorNode.meta.resolvedModel,
            cwd: ctx.cwd,
            isolation: "overlay",
            overlay: repairOverlay,
            promptAbs: repairAnchorNode.meta.promptAbs,
            ...(repairInprocExtensions.length > 0
              ? { inprocExtensions: repairInprocExtensions }
              : {}),
            ctx,
            onWarning: (w) => runtimeWarnings.push(w),
            onProgress: (prog) => {
              emitProgressUpdate(
                `Auto-repair #${attempt}/${maxRepairTurns} (${prog.activity})`,
              );
            },
          });
          openSessions.add(repairSession);
          try {
            const touchedFiles = [
              ...committedModifiedFiles,
              ...committedAddedFiles,
            ];
            const repairPrompt = buildVerifyRepairPrompt(
              attempt,
              maxRepairTurns,
              failure,
              touchedFiles,
            );
            const turnOut = await repairSession.runTurn(
              repairPrompt,
              timeoutController.signal,
            );
            if (turnOut.reportStatus === "blocked" || repairOverlay.size === 0) {
              return { repaired: false, summary: turnOut.report };
            }
            const repairMerge = await mergeWorkerOverlays([repairOverlay]);
            if (!repairMerge.ok || repairMerge.mergedFiles.length === 0) {
              return { repaired: false, summary: turnOut.report };
            }
            const repairBundle = saveOverlayBundle(overlaysDir, {
              cwd: ctx.cwd,
              title: `${opts.batchTitle || "verify"}-final-repair-${attempt}`,
              changelist:
                stickyChangelist !== undefined ? String(stickyChangelist) : undefined,
              status: "pending",
              mergedFiles: repairMerge.mergedFiles,
            });
            const repairCommit = await commitMergedFiles(
              vcsExec,
              repairMerge.mergedFiles,
              config.vcs?.mode ?? "auto",
              {
                cwd: ctx.cwd,
                title: `${opts.batchTitle || "verify"}-final-repair-${attempt}`,
                changelist: stickyChangelist,
                perforceConfig: config.vcs?.perforce,
                signal: timeoutController.signal,
              },
            );
            if (!repairCommit.ok) {
              updateOverlayBundleStatus(overlaysDir, repairBundle.bundleId, {
                status: "pending",
                changelist: repairCommit.changelist,
                lastError: repairCommit.errorMessage,
              });
              return {
                repaired: false,
                summary:
                  `${turnOut.report} (落盘失败: ${repairCommit.errorMessage}` +
                  `（已保存修复恢复包 ${repairBundle.bundleId}，可执行 /workers apply ${repairBundle.bundleId} 重放）)`,
              };
            }
            if (repairCommit.changelist) {
              stickyChangelist = repairCommit.changelist;
            }
            for (const f of repairCommit.modifiedFiles) committedModifiedFiles.add(f);
            for (const f of repairCommit.addedFiles) committedAddedFiles.add(f);
            for (const f of repairCommit.deletedFiles ?? []) committedDeletedFiles.add(f);
            runtimeWarnings.push(...repairCommit.warnings);
            updateOverlayBundleStatus(overlaysDir, repairBundle.bundleId, {
              status: "applied",
              appliedAt: Date.now(),
              changelist: repairCommit.changelist,
              lastError: null,
            });
            finalBundleId = repairBundle.bundleId;
            return { repaired: true, summary: turnOut.report };
          } finally {
            openSessions.delete(repairSession);
            repairSession.dispose();
          }
        },
      });
      verifySummaries.push(finalVerifyOutcome);
      if (!finalVerifyOutcome.passed) {
        postBatchVerifyError =
          `验证门禁未通过（已自动修复重试 ${finalVerifyOutcome.repairTurnsUsed} 轮）：` +
          `命令 \`${finalVerifyOutcome.failedCommand}\` 失败 —\n${finalVerifyOutcome.failureOutput ?? ""}`;
      }
    }

    const effectiveOverallStatus = postBatchVerifyError
      ? "failed"
      : timedOut && dagResult.status === "aborted"
        ? "timeout"
        : dagResult.status;
    const effectiveFlushError = dagResult.flushError ?? postBatchVerifyError;
    const allWarnings = [...runtimeWarnings, ...dagResult.warnings];
    const extraMeta: Record<string, unknown> = {
      ...(dagResult.changelist ? { changelist: dagResult.changelist } : {}),
      ...(finalBundleId ? { bundleId: finalBundleId } : {}),
      ...(committedModifiedFiles.size > 0
        ? { modifiedFiles: Array.from(committedModifiedFiles) }
        : {}),
      ...(committedAddedFiles.size > 0 ? { addedFiles: Array.from(committedAddedFiles) } : {}),
      ...(committedDeletedFiles.size > 0
        ? { deletedFiles: Array.from(committedDeletedFiles) }
        : {}),
      ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
      ...(effectiveFlushError ? { flushError: effectiveFlushError } : {}),
      ...(mergeConflicts.length > 0 ? { conflicts: mergeConflicts } : {}),
      ...(verifySummaries.length > 0 ? { verify: verifySummaries } : {}),
    };

    if (opts.isSingleMode && formattedWorkers.length === 1) {
      const single = {
        ...formattedWorkers[0],
        ...(effectiveOverallStatus === "failed" ? { status: "failed" } : {}),
        ...extraMeta,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(compactDispatchTextPayload(single), null, 2),
          },
        ],
        details: single,
      };
    }

    const details: Record<string, unknown> = {
      status: effectiveOverallStatus === "blocked" ? "completed" : effectiveOverallStatus,
      ...(effectiveOverallStatus === "blocked" ? { hasBlockedNode: true } : {}),
      workers: formattedWorkers,
      ...extraMeta,
    };

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(compactDispatchTextPayload(details), null, 2),
        },
      ],
      details,
    };
  } finally {
    clearTimeout(timeoutHandle);
    opts.signal?.removeEventListener("abort", onCallerAbort);
    for (const s of openSessions) {
      s.dispose();
    }
    openSessions.clear();
  }
}
