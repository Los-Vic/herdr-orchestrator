export interface DagNodeSpec<TMeta = unknown> {
  id: string;
  role: string;
  task: string;
  writable: boolean;
  usesOverlay: boolean;
  dependsOn: string[];
  verify?: string[];
  meta: TMeta;
}

export type DagNodeOutcomeStatus =
  | "completed"
  | "blocked"
  | "skipped"
  | "failed"
  | "aborted"
  | "timeout";

export interface DagNodeOutcome<TResult = unknown> {
  id: string;
  role: string;
  status: DagNodeOutcomeStatus;
  report?: string;
  skipReason?: string;
  error?: string;
  result?: TResult;
}

export interface FlushWaveOutcome {
  ok: boolean;
  changelist?: string;
  bundleId?: string;
  warnings?: string[];
  errorMessage?: string;
}

export interface RunDagOptions<TMeta, TResult> {
  nodes: readonly DagNodeSpec<TMeta>[];
  maxConcurrency?: number;
  signal?: AbortSignal;
  executeNode: (
    node: DagNodeSpec<TMeta>,
    interpolatedTask: string,
    signal?: AbortSignal,
  ) => Promise<{
    status: "completed" | "blocked" | "timeout" | "aborted";
    report: string;
    result: TResult;
  }>;
  flushOverlayWave?: (
    waveNodes: ReadonlyArray<{ node: DagNodeSpec<TMeta>; result: TResult; report: string }>,
    signal?: AbortSignal,
  ) => Promise<FlushWaveOutcome>;
  onStateChange?: (snapshot: ReadonlyArray<{ id: string; role: string; state: string }>) => void;
}

export interface RunDagResult<TResult> {
  status: "completed" | "blocked" | "failed" | "timeout" | "aborted";
  outcomes: DagNodeOutcome<TResult>[];
  wavesFlushed: number;
  changelist?: string;
  bundleId?: string;
  warnings: string[];
  flushError?: string;
}

const TEMPLATE_REF_RE = /\{\{\s*([A-Za-z0-9_-]+)\.report\s*\}\}/g;
const MAX_INJECTED_REPORT_CHARS = 12_000;
const VALID_NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function normalizeAndValidateDag<TMeta>(
  rawNodes: ReadonlyArray<{
    id?: string;
    role: string;
    task: string;
    writable: boolean;
    usesOverlay: boolean;
    dependsOn?: readonly string[];
    verify?: readonly string[];
    meta: TMeta;
  }>,
): DagNodeSpec<TMeta>[] {
  if (rawNodes.length === 0) {
    throw new Error("DAG 节点列表不能为空。");
  }

  const assignedIds: string[] = [];
  const seenIds = new Set<string>();

  for (let idx = 0; idx < rawNodes.length; idx++) {
    const rawId = rawNodes[idx].id?.trim() || `w${idx + 1}`;
    if (!VALID_NODE_ID_RE.test(rawId)) {
      throw new Error(
        `非法节点 id "${rawId}"：须为 1-64 位字母、数字、连字符或下划线。`,
      );
    }
    if (seenIds.has(rawId)) {
      throw new Error(`DAG 存在重复的节点 id "${rawId}"。`);
    }
    seenIds.add(rawId);
    assignedIds.push(rawId);
  }

  const normalized: DagNodeSpec<TMeta>[] = rawNodes.map((n, idx) => {
    const id = assignedIds[idx];
    const depSet = new Set<string>(
      (n.dependsOn ?? []).map((d) => d.trim()).filter(Boolean),
    );

    // Auto-wire `{{nodeId.report}}` references when matching a known node ID in this graph
    for (const match of n.task.matchAll(TEMPLATE_REF_RE)) {
      const refId = match[1];
      if (seenIds.has(refId)) {
        depSet.add(refId);
      }
    }

    if (depSet.has(id)) {
      throw new Error(`节点 "${id}" 不能依赖自身（self-dependency）。`);
    }
    for (const dep of depSet) {
      if (!seenIds.has(dep)) {
        throw new Error(`节点 "${id}" 的 dependsOn 引用了不存在的节点 "${dep}"。`);
      }
    }

    return {
      id,
      role: n.role,
      task: n.task,
      writable: n.writable,
      usesOverlay: n.usesOverlay,
      dependsOn: Array.from(depSet),
      verify: n.verify && n.verify.length > 0 ? [...n.verify] : undefined,
      meta: n.meta,
    };
  });

  // Cycle detection via Kahn's algorithm
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of normalized) {
    inDegree.set(n.id, n.dependsOn.length);
    dependents.set(n.id, []);
  }
  for (const n of normalized) {
    for (const dep of n.dependsOn) {
      dependents.get(dep)!.push(n.id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited += 1;
    for (const next of dependents.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (visited < normalized.length) {
    const cyclic = normalized
      .filter((n) => (inDegree.get(n.id) ?? 0) > 0)
      .map((n) => n.id)
      .join(" -> ");
    throw new Error(`DAG 依赖存在环路，无法调度：${cyclic}`);
  }

  return normalized;
}

export function interpolateDagTask(
  rawTask: string,
  reportsById: ReadonlyMap<string, string>,
): string {
  return rawTask.replace(TEMPLATE_REF_RE, (full, refId: string) => {
    if (reportsById.has(refId)) {
      const report = reportsById.get(refId) ?? "";
      if (report.length <= MAX_INJECTED_REPORT_CHARS) {
        return report;
      }
      const head = report.slice(0, 4000);
      const tail = report.slice(-7500);
      return `${head}\n\n... [truncated ${report.length - 11500} chars] ...\n\n${tail}`;
    }
    return full;
  });
}

export async function executeDag<TMeta, TResult>(
  options: RunDagOptions<TMeta, TResult>,
): Promise<RunDagResult<TResult>> {
  const nodes = options.nodes;
  const maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? 4));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  type NodeRuntimeState =
    | "pending"
    | "running"
    | "awaiting_flush"
    | "completed"
    | "blocked"
    | "skipped"
    | "failed"
    | "timeout"
    | "aborted";

  const stateById = new Map<string, NodeRuntimeState>(
    nodes.map((n) => [n.id, "pending"]),
  );
  const outcomesById = new Map<string, DagNodeOutcome<TResult>>();
  const reportsById = new Map<string, string>();
  const uncommittedWave: Array<{ node: DagNodeSpec<TMeta>; result: TResult; report: string }> = [];
  const uncommittedIds = new Set<string>();

  let wavesFlushed = 0;
  let lastChangelist: string | undefined;
  let lastBundleId: string | undefined;
  const allWarnings: string[] = [];
  let flushError: string | undefined;
  let flushing = false;

  const emitSnapshot = () => {
    options.onStateChange?.(
      nodes.map((n) => ({
        id: n.id,
        role: n.role,
        state: stateById.get(n.id) ?? "pending",
      })),
    );
  };

  // Propagate `skipped` to any pending node whose upstream was blocked/failed/skipped/timed out
  const propagateSkips = (): boolean => {
    let changed = false;
    let passChanged = true;
    while (passChanged) {
      passChanged = false;
      for (const n of nodes) {
        if (stateById.get(n.id) !== "pending") continue;
        const badDep = n.dependsOn.find((depId) => {
          const st = stateById.get(depId);
          return (
            st === "blocked" ||
            st === "skipped" ||
            st === "failed" ||
            st === "timeout" ||
            st === "aborted"
          );
        });
        if (badDep) {
          const depState = stateById.get(badDep);
          stateById.set(n.id, "skipped");
          outcomesById.set(n.id, {
            id: n.id,
            role: n.role,
            status: "skipped",
            skipReason: `上游依赖节点 "${badDep}" 状态为 ${depState}，已短路跳过。`,
          });
          changed = true;
          passChanged = true;
        }
      }
    }
    return changed;
  };

  const runningPromises = new Map<string, Promise<void>>();

  const hasRunningOverlayWriter = (): boolean => {
    for (const id of runningPromises.keys()) {
      const n = nodeById.get(id);
      if (n?.usesOverlay) return true;
    }
    return false;
  };

  const hasPendingNodeWaitingOnlyOnFlush = (): boolean => {
    for (const n of nodes) {
      if (stateById.get(n.id) !== "pending") continue;
      const allDepsDoneOrFlushWait = n.dependsOn.every((depId) => {
        const st = stateById.get(depId);
        return st === "completed" || st === "awaiting_flush";
      });
      if (!allDepsDoneOrFlushWait) continue;

      const touchesUncommitted = n.dependsOn.some((depId) => uncommittedIds.has(depId));
      if (touchesUncommitted) {
        return true;
      }
      // Non-overlay writable nodes are blocked whenever uncommittedWave.length > 0,
      // even if they have no explicit dependency on the uncommitted overlay nodes.
      if (n.writable && !n.usesOverlay) {
        return true;
      }
    }
    return false;
  };

  const dependsTransitivelyOnUncommitted = (nodeId: string): boolean => {
    const start = nodeById.get(nodeId);
    if (!start || start.dependsOn.length === 0) return false;
    const visited = new Set<string>();
    const stack = [...start.dependsOn];
    while (stack.length > 0) {
      const depId = stack.pop()!;
      if (visited.has(depId)) continue;
      visited.add(depId);
      if (uncommittedIds.has(depId)) return true;
      const depState = stateById.get(depId);
      if (depState !== "completed") {
        const depNode = nodeById.get(depId);
        if (depNode) {
          if (uncommittedWave.length > 0 && depNode.writable && !depNode.usesOverlay) {
            return true;
          }
          for (const ancestorId of depNode.dependsOn) {
            if (!visited.has(ancestorId)) stack.push(ancestorId);
          }
        }
      }
    }
    return false;
  };

  const hasPendingIndependentOverlayWriter = (): boolean => {
    for (const n of nodes) {
      if (stateById.get(n.id) !== "pending" || !n.usesOverlay) continue;
      // If an overlay writer does NOT transitively depend on any uncommitted node, it belongs to the same concurrent wave
      if (!dependsTransitivelyOnUncommitted(n.id)) return true;
    }
    return false;
  };

  const maybeFlushWave = async (force = false): Promise<boolean> => {
    if (flushing || uncommittedWave.length === 0) return false;
    if (hasRunningOverlayWriter()) return false;

    if (!force) {
      const allOtherWorkSettled =
        runningPromises.size === 0 &&
        nodes.every((n) => {
          const st = stateById.get(n.id);
          return st !== "pending";
        });

      const shouldFlushNow =
        allOtherWorkSettled ||
        (hasPendingNodeWaitingOnlyOnFlush() && !hasPendingIndependentOverlayWriter());

      if (!shouldFlushNow) return false;
    }

    flushing = true;
    const waveToFlush = uncommittedWave.splice(0, uncommittedWave.length);
    uncommittedIds.clear();

    try {
      if (options.flushOverlayWave) {
        let flushRes: FlushWaveOutcome;
        try {
          flushRes = await options.flushOverlayWave(waveToFlush, options.signal);
        } catch (err) {
          if (options.signal?.aborted) {
            for (const item of waveToFlush) {
              stateById.set(item.node.id, "aborted");
              const existing = outcomesById.get(item.node.id);
              outcomesById.set(item.node.id, {
                id: item.node.id,
                role: item.node.role,
                status: "aborted",
                report: item.report,
                error: "Aborted during overlay flush/verify",
                result: existing?.result ?? item.result,
              });
            }
            propagateSkips();
            emitSnapshot();
            return true;
          }
          const msg = err instanceof Error ? err.message : String(err);
          flushError = msg || "Overlay 合并或落盘失败。";
          for (const item of waveToFlush) {
            stateById.set(item.node.id, "failed");
            const existing = outcomesById.get(item.node.id);
            outcomesById.set(item.node.id, {
              id: item.node.id,
              role: item.node.role,
              status: "failed",
              report: item.report,
              error: flushError,
              result: existing?.result ?? item.result,
            });
          }
          propagateSkips();
          emitSnapshot();
          return true;
        }
        wavesFlushed += 1;
        if (flushRes.changelist) lastChangelist = flushRes.changelist;
        if (flushRes.bundleId) lastBundleId = flushRes.bundleId;
        if (flushRes.warnings) allWarnings.push(...flushRes.warnings);

        if (!flushRes.ok) {
          flushError = flushRes.errorMessage ?? "Overlay 合并或落盘失败。";
          for (const item of waveToFlush) {
            stateById.set(item.node.id, "failed");
            const existing = outcomesById.get(item.node.id);
            outcomesById.set(item.node.id, {
              id: item.node.id,
              role: item.node.role,
              status: "failed",
              report: item.report,
              error: flushError,
              result: existing?.result ?? item.result,
            });
          }
          propagateSkips();
          emitSnapshot();
          return true;
        }
      }

      for (const item of waveToFlush) {
        stateById.set(item.node.id, "completed");
        outcomesById.set(item.node.id, {
          id: item.node.id,
          role: item.node.role,
          status: "completed",
          report: item.report,
          result: item.result,
        });
      }
      emitSnapshot();
      return true;
    } finally {
      flushing = false;
    }
  };

  while (true) {
    if (options.signal?.aborted) {
      for (const n of nodes) {
        const st = stateById.get(n.id);
        if (st === "pending") {
          stateById.set(n.id, "aborted");
          outcomesById.set(n.id, {
            id: n.id,
            role: n.role,
            status: "aborted",
            error: "Aborted by caller",
          });
        } else if (st === "awaiting_flush") {
          stateById.set(n.id, "aborted");
          outcomesById.set(n.id, {
            id: n.id,
            role: n.role,
            status: "aborted",
            error: "Aborted before overlay merge flush",
          });
        }
      }
      if (runningPromises.size > 0) {
        await Promise.allSettled(runningPromises.values());
      }
      for (const n of nodes) {
        const st = stateById.get(n.id);
        if (st === "pending" || st === "awaiting_flush") {
          stateById.set(n.id, "aborted");
          outcomesById.set(n.id, {
            id: n.id,
            role: n.role,
            status: "aborted",
            error: "Aborted before overlay merge flush",
          });
        }
      }
      emitSnapshot();
      break;
    }

    if (propagateSkips()) {
      emitSnapshot();
    }
    await maybeFlushWave();

    // Launch all ready nodes up to `maxConcurrency`
    for (const n of nodes) {
      if (runningPromises.size >= maxConcurrency) break;
      if (stateById.get(n.id) !== "pending") continue;

      const depsCompleted = n.dependsOn.every((depId) => stateById.get(depId) === "completed");
      if (!depsCompleted) continue;

      // Non-overlay writable node cannot run concurrently with any other writable node
      if (n.writable && !n.usesOverlay) {
        const anyWriterActive = Array.from(runningPromises.keys()).some(
          (rid) => nodeById.get(rid)?.writable,
        );
        if (anyWriterActive || uncommittedWave.length > 0) continue;
      }

      // Symmetric mutex: overlay writer must wait if a non-overlay writable node is currently writing to disk
      if (n.usesOverlay) {
        const nonOverlayWriterActive = Array.from(runningPromises.keys()).some((rid) => {
          const w = nodeById.get(rid);
          return Boolean(w?.writable && !w.usesOverlay);
        });
        if (nonOverlayWriterActive) continue;
      }

      stateById.set(n.id, "running");
      emitSnapshot();

      const interpolatedTask = interpolateDagTask(n.task, reportsById);
      let settledSync = false;
      const p = (async () => {
        try {
          await Promise.resolve();
          const execOut = await options.executeNode(n, interpolatedTask, options.signal);
          reportsById.set(n.id, execOut.report);

          if (execOut.status === "completed") {
            if (n.usesOverlay) {
              stateById.set(n.id, "awaiting_flush");
              uncommittedWave.push({
                node: n,
                result: execOut.result,
                report: execOut.report,
              });
              uncommittedIds.add(n.id);
              outcomesById.set(n.id, {
                id: n.id,
                role: n.role,
                status: "completed",
                report: execOut.report,
                result: execOut.result,
              });
            } else {
              stateById.set(n.id, "completed");
              outcomesById.set(n.id, {
                id: n.id,
                role: n.role,
                status: "completed",
                report: execOut.report,
                result: execOut.result,
              });
            }
          } else {
            stateById.set(n.id, execOut.status);
            outcomesById.set(n.id, {
              id: n.id,
              role: n.role,
              status: execOut.status,
              report: execOut.report,
              result: execOut.result,
            });
          }
        } catch (err) {
          const isAbort = Boolean(options.signal?.aborted);
          const msg = err instanceof Error ? err.message : String(err);
          const failStatus: NodeRuntimeState = isAbort ? "aborted" : "failed";
          stateById.set(n.id, failStatus);
          outcomesById.set(n.id, {
            id: n.id,
            role: n.role,
            status: failStatus,
            error: msg,
          });
        } finally {
          settledSync = true;
          runningPromises.delete(n.id);
          emitSnapshot();
        }
      })();

      if (!settledSync) {
        runningPromises.set(n.id, p);
      }
    }

    if (runningPromises.size > 0) {
      await Promise.race(runningPromises.values());
      continue;
    }

    // Check if an uncommitted wave still needs final flush now that runningPromises is empty
    if (uncommittedWave.length > 0) {
      const didFlush = await maybeFlushWave(true);
      // Flushing may have unlocked downstream pending nodes!
      if (didFlush && nodes.some((n) => stateById.get(n.id) === "pending")) {
        continue;
      }
    }

    // Deadlock guard: prevent infinite microtask spin if pending nodes remain with nothing running or uncommitted
    if (uncommittedWave.length === 0) {
      const stuckPending = nodes.filter((n) => stateById.get(n.id) === "pending");
      if (stuckPending.length > 0) {
        for (const n of stuckPending) {
          stateById.set(n.id, "failed");
          outcomesById.set(n.id, {
            id: n.id,
            role: n.role,
            status: "failed",
            error:
              "DAG scheduler deadlock guard: node remained pending with no active runners or uncommitted waves",
          });
        }
        emitSnapshot();
      }
    }

    break;
  }

  const orderedOutcomes = nodes.map(
    (n) =>
      outcomesById.get(n.id) ?? {
        id: n.id,
        role: n.role,
        status: "skipped" as const,
        skipReason: "未调度执行",
      },
  );

  const hasAborted = orderedOutcomes.some((o) => o.status === "aborted");
  const hasTimeout = orderedOutcomes.some((o) => o.status === "timeout");
  const hasFailed = orderedOutcomes.some((o) => o.status === "failed") || Boolean(flushError);
  const hasBlocked = orderedOutcomes.some((o) => o.status === "blocked");

  const overallStatus: RunDagResult<TResult>["status"] = hasAborted
    ? "aborted"
    : hasTimeout
      ? "timeout"
      : hasFailed
        ? "failed"
        : hasBlocked
          ? "blocked"
          : "completed";

  return {
    status: overallStatus,
    outcomes: orderedOutcomes,
    wavesFlushed,
    ...(lastChangelist ? { changelist: lastChangelist } : {}),
    ...(lastBundleId ? { bundleId: lastBundleId } : {}),
    warnings: allWarnings,
    ...(flushError ? { flushError } : {}),
  };
}
