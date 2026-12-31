import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HarnessConfig, PlacementMode } from "./config.ts";

export interface TerminalDetail {
  address: string;
  name: string | null;
  parent: string | null;
  state: string;
  agentStatus: string | null;
  turn: number;
  labels: Record<string, string>;
}

interface RawHcGet {
  address?: string;
  name?: string | null;
  parent?: string | null;
  state?: string;
  status?: string | { app?: string; state?: string } | null;
  turn?: number;
  labels?: Record<string, string>;
}

interface RawHcLs {
  terminals?: Array<{
    address: string;
    state?: string;
    status?: string;
  }>;
}

interface RawHerdrAppLs {
  spaces?: Array<{
    id: string;
    active?: boolean;
    tabs?: Array<{
      id: string;
      active?: boolean;
      terminals?: Array<{
        terminal: string;
        pane: string;
        status?: string | null;
        name?: string | null;
      }>;
    }>;
  }>;
}

export interface TabPaneContext {
  spaceId: string;
  tabId: string;
  parentPane: string;
  siblingPanes: Array<{ terminal: string; pane: string }>;
  allPaneByTerminal: Map<string, string>;
}

export interface WindowFocusStatus {
  space: string | null;
  tab: string | null;
  focusedPane: string | null;
}

interface RawHerdrAppStatus {
  space?: string | null;
  tab?: string | null;
  focused_pane?: string | null;
}

export function stripMachinePrefix(id: string): string {
  const idx = id.indexOf("/");
  return idx >= 0 ? id.slice(idx + 1) : id;
}

/**
 * Returns true when an existing terminal explicitly belongs to a different parent
 * session (`orchestrator.parent` label or `parent` address differs from `parentAddress`).
 * Unowned terminals (neither `orchestrator.parent` nor `parent` set) return false for
 * backwards compatibility with legacy / manually created panes.
 */
export function isForeignOwnedTerminal(
  existing: TerminalDetail | null | undefined,
  parentAddress: string | null | undefined,
): boolean {
  if (!existing || !parentAddress) return false;
  const self = stripMachinePrefix(parentAddress.trim());
  if (!self) return false;
  const rawOwner =
    existing.labels?.["orchestrator.parent"]?.trim() || existing.parent?.trim() || "";
  if (!rawOwner) return false;
  return stripMachinePrefix(rawOwner) !== self;
}

/**
 * Builds a deterministic, <= 32-char terminal name scoped to `parentAddress`
 * (e.g. `impl` + `t40` -> `impl-t40`) matching `/^[a-z0-9][a-z0-9_-]{0,31}$/`.
 */
export function buildParentScopedTerminalName(
  baseName: string,
  parentAddress: string,
  collisionIndex?: number,
): string {
  const rawParent = stripMachinePrefix(String(parentAddress || "").trim())
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = (rawParent || "p").slice(-16).replace(/^-+|-+$/g, "") || "p";
  const extra =
    typeof collisionIndex === "number" && collisionIndex >= 2 ? `-${collisionIndex}` : "";
  const suffix = `-${slug}${extra}`;
  const cleanBase =
    String(baseName || "w")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "w";
  const maxBaseLen = Math.max(1, 32 - suffix.length);
  const clampedBase = cleanBase.slice(0, maxBaseLen).replace(/-+$/g, "") || "w";
  return `${clampedBase}${suffix}`;
}

export async function getWindowFocusStatus(
  pi: ExtensionAPI,
  timeout = 2000,
): Promise<WindowFocusStatus | null> {
  const res = await pi.exec("herdr-app", ["status"], { timeout });
  if (res.code !== 0 || !res.stdout.trim()) return null;
  try {
    const raw = JSON.parse(res.stdout) as RawHerdrAppStatus;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return {
      space: typeof raw.space === "string" ? raw.space : null,
      tab: typeof raw.tab === "string" ? raw.tab : null,
      focusedPane: typeof raw.focused_pane === "string" ? raw.focused_pane : null,
    };
  } catch {
    return null;
  }
}

function normalizeAgentStatus(raw: RawHcGet["status"]): string | null {
  if (!raw) return null;
  if (typeof raw === "string") return raw;
  if (typeof raw === "object" && typeof raw.state === "string") return raw.state;
  return null;
}

export async function getTerminal(
  pi: ExtensionAPI,
  target: string,
  timeout = 2000,
): Promise<TerminalDetail | null> {
  const res = await pi.exec("hc", ["get", target, "--json"], { timeout });
  if (res.code !== 0 || !res.stdout.trim()) return null;
  try {
    const raw = JSON.parse(res.stdout) as RawHcGet;
    if (!raw.address) return null;
    return {
      address: raw.address,
      name: raw.name ?? null,
      parent: raw.parent ?? null,
      state: raw.state ?? "unknown",
      agentStatus: normalizeAgentStatus(raw.status),
      turn: typeof raw.turn === "number" ? raw.turn : 0,
      labels: raw.labels ?? {},
    };
  } catch {
    return null;
  }
}

export async function readTerminalOutput(
  pi: ExtensionAPI,
  target: string,
  lines = 120,
  timeout = 3000,
): Promise<string | null> {
  const res = await pi.exec("hc", ["read", target, "--lines", String(lines)], { timeout });
  if (res.code !== 0) return null;
  const trimmed = res.stdout.trim();
  return trimmed ? trimmed : null;
}

export async function listChildTerminals(
  pi: ExtensionAPI,
  parentAddress: string,
  includeFinished = false,
): Promise<TerminalDetail[]> {
  const args = [
    "ls",
    "--label",
    `orchestrator.parent=${parentAddress}`,
    ...(includeFinished ? ["--all"] : []),
    "--json",
  ];
  const res = await pi.exec("hc", args, { timeout: 3000 });
  if (res.code !== 0 || !res.stdout.trim()) return [];

  let lsData: RawHcLs;
  try {
    lsData = JSON.parse(res.stdout) as RawHcLs;
  } catch {
    return [];
  }

  const items = (lsData.terminals ?? []).filter((t) => t.address !== parentAddress);
  if (items.length === 0) return [];

  const details = await Promise.all(items.map((t) => getTerminal(pi, t.address, 2000)));

  return details.filter(
    (d): d is TerminalDetail =>
      d !== null &&
      (d.parent === parentAddress || d.labels["orchestrator.parent"] === parentAddress),
  );
}

export async function getTabPaneContext(
  pi: ExtensionAPI,
  parentAddress: string,
): Promise<TabPaneContext | null> {
  const res = await pi.exec("herdr-app", ["ls"], { timeout: 2500 });
  if (res.code !== 0 || !res.stdout.trim()) return null;

  let data: RawHerdrAppLs;
  try {
    data = JSON.parse(res.stdout) as RawHerdrAppLs;
  } catch {
    return null;
  }

  const allPaneByTerminal = new Map<string, string>();
  let spaceId: string | null = null;
  let tabId: string | null = null;
  let parentPane: string | null = null;
  let siblingPanes: Array<{ terminal: string; pane: string }> = [];

  for (const space of data.spaces ?? []) {
    for (const tab of space.tabs ?? []) {
      const terms = tab.terminals ?? [];
      for (const entry of terms) {
        if (entry.terminal && entry.pane) {
          allPaneByTerminal.set(entry.terminal, entry.pane);
        }
      }
      const parentEntry = terms.find((e) => e.terminal === parentAddress);
      if (parentEntry) {
        spaceId = space.id;
        tabId = tab.id;
        parentPane = parentEntry.pane;
        siblingPanes = terms
          .filter((e) => e.terminal !== parentAddress && Boolean(e.pane))
          .map((e) => ({ terminal: e.terminal, pane: e.pane }));
      }
    }
  }

  if (!parentPane || !spaceId || !tabId) return null;
  return { spaceId, tabId, parentPane, siblingPanes, allPaneByTerminal };
}

export async function closeWorkerTerminal(
  pi: ExtensionAPI,
  detail: TerminalDetail,
  paneId?: string,
): Promise<void> {
  if (detail.state === "live") {
    await pi.exec("hc", ["kill", detail.address], { timeout: 3000 });
  } else if (paneId) {
    await pi.exec("herdr-app", ["do", "pane.close", "--pane", paneId], { timeout: 3000 });
  }
  await pi.exec("hc", ["rm", detail.address], { timeout: 2000 });
}

export async function focusTerminalPane(
  pi: ExtensionAPI,
  targetAddressOrName: string,
): Promise<boolean> {
  const detail = await getTerminal(pi, targetAddressOrName, 2000);
  const address = detail?.address ?? targetAddressOrName;
  const res = await pi.exec("herdr-app", ["do", "pane.focus", "--terminal", address], {
    timeout: 2500,
  });
  if (res.code === 0) return true;

  const fallback = await pi.exec("herdr-app", ["do", "agent.focus", "--terminal", address], {
    timeout: 2500,
  });
  return fallback.code === 0;
}

let layoutLock: Promise<void> = Promise.resolve();

function runWithLayoutLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = layoutLock.then(fn, fn);
  layoutLock = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

let layoutRetryDelayOverrideMs: number | null = null;

export function setLayoutRetryDelayForTesting(ms: number | null): void {
  layoutRetryDelayOverrideMs = ms;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function keepTerminalWithRetry(
  pi: ExtensionAPI,
  childAddress: string,
  place: "tab" | "right" | "down",
  maxAttempts = 8,
  delayMs = 200,
): Promise<boolean> {
  const effectiveDelay = layoutRetryDelayOverrideMs ?? delayMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await pi.exec(
      "herdr-app",
      ["do", "terminal.keep", "--terminal", childAddress, "--place", place],
      { timeout: 3000 },
    );
    if (res.code === 0) return true;
    if (attempt < maxAttempts) {
      await sleep(effectiveDelay);
    }
  }
  return false;
}

export async function waitForTerminalPane(
  pi: ExtensionAPI,
  parentAddress: string,
  childAddress: string,
  maxAttempts = 8,
  delayMs = 100,
): Promise<boolean> {
  const effectiveDelay = layoutRetryDelayOverrideMs ?? delayMs;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const ctx = await getTabPaneContext(pi, parentAddress);
    if (ctx?.allPaneByTerminal.has(childAddress)) return true;
    if (attempt < maxAttempts) {
      await sleep(effectiveDelay);
    }
  }
  return false;
}

export async function adoptTerminalWithLabels(
  pi: ExtensionAPI,
  parentAddress: string,
  childAddress: string,
  spaceId: string,
  tabId?: string,
  maxAttempts = 12,
  delayMs = 100,
): Promise<boolean> {
  const spaceLabel = `herdr.space=${stripMachinePrefix(spaceId)}`;
  const tabLabel = tabId ? `herdr.tab=${stripMachinePrefix(tabId)}` : "herdr.tab=";
  const res = await pi.exec("hc", ["label", childAddress, spaceLabel, tabLabel], {
    timeout: 3000,
  });
  if (res.code !== 0) return false;
  return await waitForTerminalPane(pi, parentAddress, childAddress, maxAttempts, delayMs);
}

export interface ReapWorkersOptions {
  excludeAddresses?: ReadonlySet<string>;
  minTurnByAddress?: ReadonlyMap<string, number>;
  idleSinceByAddress?: Map<string, number>;
  nowMs?: number;
}

export function getKeepIdleMs(detail: TerminalDetail): number {
  const raw = detail.labels.keep_idle_sec;
  if (!raw) return 0;
  const sec = Number(raw);
  return Number.isFinite(sec) && sec >= 1 ? Math.floor(sec) * 1000 : 0;
}

export function isChildTurnSettled(detail: TerminalDetail, minTurn = 0): boolean {
  if (minTurn > 0) {
    return (
      (detail.agentStatus === "done" || detail.agentStatus === "idle") &&
      detail.turn > minTurn
    );
  }
  if (detail.agentStatus === "done") return true;
  if (detail.agentStatus === "idle" && detail.turn > 0) return true;
  return false;
}

export function isChildAutoReapable(
  detail: TerminalDetail,
  autoCloseOnDone: boolean,
  minTurn = 0,
  idleTracking?: { idleSinceByAddress?: Map<string, number>; nowMs?: number },
): boolean {
  if (detail.state !== "live") {
    idleTracking?.idleSinceByAddress?.delete(detail.address);
    return true;
  }

  const labelAutoClose = detail.labels.autoclose;
  const effectiveAutoClose =
    labelAutoClose === "false"
      ? false
      : labelAutoClose === "true"
        ? true
        : autoCloseOnDone;
  const keepIdleMs = getKeepIdleMs(detail);

  if (!effectiveAutoClose && keepIdleMs === 0) {
    idleTracking?.idleSinceByAddress?.delete(detail.address);
    return false;
  }

  if (!isChildTurnSettled(detail, minTurn)) {
    idleTracking?.idleSinceByAddress?.delete(detail.address);
    return false;
  }

  if (keepIdleMs > 0 && idleTracking?.idleSinceByAddress) {
    const now = idleTracking.nowMs ?? Date.now();
    let since = idleTracking.idleSinceByAddress.get(detail.address);
    if (since === undefined) {
      since = now;
      idleTracking.idleSinceByAddress.set(detail.address, now);
    }
    return now - since >= keepIdleMs;
  }

  return effectiveAutoClose;
}

function isOwnedChildTerminal(detail: TerminalDetail | null, parentAddress: string): detail is TerminalDetail {
  return (
    detail !== null &&
    (detail.parent === parentAddress || detail.labels["orchestrator.parent"] === parentAddress)
  );
}

export async function reapFinishedWorkersWithRemaining(
  pi: ExtensionAPI,
  parentAddress: string,
  autoCloseOnDone: boolean,
  options?: ReapWorkersOptions,
): Promise<{ reaped: string[]; remaining: TerminalDetail[] }> {
  return runWithLayoutLock(async () => {
    const children = await listChildTerminals(pi, parentAddress, true);
    if (children.length === 0) return { reaped: [], remaining: [] };

    const targets = children.filter((c) => {
      if (options?.excludeAddresses?.has(c.address)) return false;
      const minTurn = options?.minTurnByAddress?.get(c.address) ?? 0;
      return isChildAutoReapable(c, autoCloseOnDone, minTurn, {
        idleSinceByAddress: options?.idleSinceByAddress,
        nowMs: options?.nowMs,
      });
    });
    if (targets.length === 0) return { reaped: [], remaining: children };

    const focusStatus = await getWindowFocusStatus(pi);
    const tabCtx = await getTabPaneContext(pi, parentAddress);
    const closedPaneIds = new Set<string>();
    const closedAddresses = new Set<string>();
    const reaped: string[] = [];

    for (const c of targets) {
      const paneId = tabCtx?.allPaneByTerminal.get(c.address);
      if (paneId) closedPaneIds.add(paneId);
      await closeWorkerTerminal(pi, c, paneId);
      options?.idleSinceByAddress?.delete(c.address);
      closedAddresses.add(c.address);
      reaped.push(c.name ?? c.address);
    }

    if (tabCtx && focusStatus?.focusedPane && closedPaneIds.has(focusStatus.focusedPane)) {
      await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
        timeout: 2000,
      });
    }
    return {
      reaped,
      remaining: children.filter((c) => !closedAddresses.has(c.address)),
    };
  });
}

export async function reapFinishedWorkers(
  pi: ExtensionAPI,
  parentAddress: string,
  autoCloseOnDone: boolean,
  options?: ReapWorkersOptions,
): Promise<string[]> {
  const { reaped } = await reapFinishedWorkersWithRemaining(
    pi,
    parentAddress,
    autoCloseOnDone,
    options,
  );
  return reaped;
}

export async function attachSplitLayout(
  pi: ExtensionAPI,
  config: HarnessConfig,
  parentAddress: string,
  childAddress: string,
  placement: PlacementMode,
  focusChild: boolean,
  options?: ReapWorkersOptions,
): Promise<string> {
  if (placement === "bg") return "bg";

  return runWithLayoutLock(async () => {
    let tabCtx = await getTabPaneContext(pi, parentAddress);
    if (!tabCtx) return "bg(no-window)";

    if (tabCtx.allPaneByTerminal.has(childAddress)) {
      if (focusChild) {
        await focusTerminalPane(pi, childAddress);
      }
      return "split:existing";
    }

    const focusStatus = await getWindowFocusStatus(pi);
    const isParentTabActive =
      focusStatus !== null &&
      focusStatus.space === tabCtx.spaceId &&
      focusStatus.tab === tabCtx.tabId;
    let restorePane = focusStatus?.focusedPane ?? tabCtx.parentPane;
    let reclaimedFocusedPane = false;

    if (placement === "tab") {
      const ok = await adoptTerminalWithLabels(pi, parentAddress, childAddress, tabCtx.spaceId);
      if (ok && focusChild) {
        await focusTerminalPane(pi, childAddress);
      }
      return ok ? "tab" : "bg(fallback)";
    }

    const detailCache = new Map<string, TerminalDetail | null>();
    const loadSiblingDetail = async (terminal: string): Promise<TerminalDetail | null> => {
      if (detailCache.has(terminal)) {
        return detailCache.get(terminal) ?? null;
      }
      const detail = await getTerminal(pi, terminal, 1500);
      detailCache.set(terminal, detail);
      return detail;
    };

    // Proactively reclaim exited zombie panes and (when autoCloseOnDone) already-finished child panes
    // so new split workers never stack below stale completed panes.
    if (tabCtx.siblingPanes.length > 0) {
      const candidateSiblings = tabCtx.siblingPanes.filter(
        (sib) => sib.terminal !== childAddress && !options?.excludeAddresses?.has(sib.terminal),
      );
      if (candidateSiblings.length > 0) {
        await Promise.all(candidateSiblings.map((sib) => loadSiblingDetail(sib.terminal)));
      }
      let reclaimedFinished = false;
      for (const sib of tabCtx.siblingPanes) {
        if (sib.terminal === childAddress || options?.excludeAddresses?.has(sib.terminal)) {
          continue;
        }
        const sibDetail = await loadSiblingDetail(sib.terminal);
        const minTurn = options?.minTurnByAddress?.get(sib.terminal) ?? 0;
        if (
          isOwnedChildTerminal(sibDetail, parentAddress) &&
          isChildAutoReapable(sibDetail, config.layout.autoCloseOnDone, minTurn, {
            idleSinceByAddress: options?.idleSinceByAddress,
            nowMs: options?.nowMs,
          })
        ) {
          await closeWorkerTerminal(pi, sibDetail, sib.pane);
          options?.idleSinceByAddress?.delete(sib.terminal);
          if (restorePane === sib.pane) {
            restorePane = tabCtx.parentPane;
            reclaimedFocusedPane = true;
          }
          reclaimedFinished = true;
        }
      }
      if (reclaimedFinished) {
        const refreshed = await getTabPaneContext(pi, parentAddress);
        if (refreshed) tabCtx = refreshed;
      }
    }

    // Master-Stack split layout: reclaim an idle/finished pane when right stack hits maxStackPanes
    if (tabCtx.siblingPanes.length >= config.layout.maxStackPanes) {
      let reclaimedOverflow = false;
      for (const sib of tabCtx.siblingPanes) {
        if (sib.terminal === childAddress || options?.excludeAddresses?.has(sib.terminal)) {
          continue;
        }
        const sibDetail = await loadSiblingDetail(sib.terminal);
        if (
          isOwnedChildTerminal(sibDetail, parentAddress) &&
          (sibDetail.state !== "live" ||
            (sibDetail.labels.writable !== "true" && sibDetail.agentStatus !== "working"))
        ) {
          await closeWorkerTerminal(pi, sibDetail, sib.pane);
          if (restorePane === sib.pane) {
            restorePane = tabCtx.parentPane;
            reclaimedFocusedPane = true;
          }
          reclaimedOverflow = true;
          break;
        }
      }
      if (reclaimedOverflow) {
        const refreshed = await getTabPaneContext(pi, parentAddress);
        if (refreshed) tabCtx = refreshed;
      }
    }

    if (tabCtx.siblingPanes.length >= config.layout.maxStackPanes) {
      const ok = await adoptTerminalWithLabels(pi, parentAddress, childAddress, tabCtx.spaceId);
      if (ok && focusChild) {
        await focusTerminalPane(pi, childAddress);
      } else if (reclaimedFocusedPane) {
        await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
          timeout: 2000,
        });
      }
      return ok ? "tab(stack-full)" : "bg(fallback)";
    }

    if (tabCtx.siblingPanes.length === 0) {
      const ok = await adoptTerminalWithLabels(
        pi,
        parentAddress,
        childAddress,
        tabCtx.spaceId,
        tabCtx.tabId,
      );
      if (!ok) return "bg(fallback)";
      if (focusChild) {
        await focusTerminalPane(pi, childAddress);
      } else if (reclaimedFocusedPane) {
        await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
          timeout: 2000,
        });
      }
      return "split:right";
    }

    if (isParentTabActive) {
      const anchor = tabCtx.siblingPanes[tabCtx.siblingPanes.length - 1];
      await pi.exec("herdr-app", ["do", "pane.focus", "--pane", anchor.pane], {
        timeout: 2000,
      });
      const ok = await keepTerminalWithRetry(pi, childAddress, "down");
      if (!ok) {
        if (!focusChild && restorePane !== anchor.pane) {
          await pi.exec("herdr-app", ["do", "pane.focus", "--pane", restorePane], {
            timeout: 2000,
          });
        }
        return "bg(fallback)";
      }
      await waitForTerminalPane(pi, parentAddress, childAddress);
      if (!focusChild) {
        await pi.exec("herdr-app", ["do", "pane.focus", "--pane", restorePane], {
          timeout: 2000,
        });
      }
      return "split:down";
    }

    const ok = await adoptTerminalWithLabels(
      pi,
      parentAddress,
      childAddress,
      tabCtx.spaceId,
      tabCtx.tabId,
    );
    if (!ok) return "bg(fallback)";
    if (focusChild) {
      await focusTerminalPane(pi, childAddress);
    }
    return "split:adopt";
  });
}
