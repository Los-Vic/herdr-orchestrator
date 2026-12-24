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
  parentPane: string;
  siblingPanes: Array<{ terminal: string; pane: string }>;
  allPaneByTerminal: Map<string, string>;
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
        parentPane = parentEntry.pane;
        siblingPanes = terms
          .filter((e) => e.terminal !== parentAddress && Boolean(e.pane))
          .map((e) => ({ terminal: e.terminal, pane: e.pane }));
      }
    }
  }

  if (!parentPane) return null;
  return { parentPane, siblingPanes, allPaneByTerminal };
}

export async function closeWorkerTerminal(
  pi: ExtensionAPI,
  detail: TerminalDetail,
  paneId?: string,
): Promise<void> {
  if (paneId) {
    await pi.exec("herdr-app", ["do", "pane.close", "--pane", paneId], { timeout: 3000 });
  } else if (detail.state === "live") {
    await pi.exec("hc", ["kill", detail.address], { timeout: 3000 });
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
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await pi.exec(
      "herdr-app",
      ["do", "terminal.keep", "--terminal", childAddress, "--place", place],
      { timeout: 3000 },
    );
    if (res.code === 0) return true;
    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }
  return false;
}

export async function reapFinishedWorkers(
  pi: ExtensionAPI,
  parentAddress: string,
  autoCloseOnDone: boolean,
): Promise<string[]> {
  return runWithLayoutLock(async () => {
    const children = await listChildTerminals(pi, parentAddress, true);
    if (children.length === 0) return [];

    const targets = children.filter((c) => {
      if (c.state !== "live") return true;
      if (!autoCloseOnDone) return false;
      if (c.agentStatus === "done") return true;
      if (c.agentStatus === "idle" && c.turn > 0) return true;
      return false;
    });
    if (targets.length === 0) return [];

    const tabCtx = await getTabPaneContext(pi, parentAddress);
    let closedAnyPane = false;
    const reaped: string[] = [];

    for (const c of targets) {
      const paneId = tabCtx?.allPaneByTerminal.get(c.address);
      if (paneId) closedAnyPane = true;
      await closeWorkerTerminal(pi, c, paneId);
      reaped.push(c.name ?? c.address);
    }

    if (closedAnyPane && tabCtx) {
      await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
        timeout: 2000,
      });
    }
    return reaped;
  });
}

export async function attachSplitLayout(
  pi: ExtensionAPI,
  config: HarnessConfig,
  parentAddress: string,
  childAddress: string,
  placement: PlacementMode,
  focusChild: boolean,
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

    if (placement === "tab") {
      const ok = await keepTerminalWithRetry(pi, childAddress, "tab");
      if (!focusChild) {
        await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
          timeout: 2000,
        });
      }
      return ok ? "tab" : "bg(fallback)";
    }

    // Master-Stack split layout: reclaim an idle/finished pane when right stack hits maxStackPanes
    if (tabCtx.siblingPanes.length >= config.layout.maxStackPanes) {
      for (const sib of tabCtx.siblingPanes) {
        const sibDetail = await getTerminal(pi, sib.terminal, 1500);
        if (
          sibDetail &&
          (sibDetail.parent === parentAddress ||
            sibDetail.labels["orchestrator.parent"] === parentAddress) &&
          (sibDetail.state !== "live" ||
            (sibDetail.labels.writable !== "true" && sibDetail.agentStatus !== "working"))
        ) {
          await closeWorkerTerminal(pi, sibDetail, sib.pane);
          break;
        }
      }
      const refreshed = await getTabPaneContext(pi, parentAddress);
      if (refreshed) tabCtx = refreshed;
    }

    if (tabCtx.siblingPanes.length >= config.layout.maxStackPanes) {
      const ok = await keepTerminalWithRetry(pi, childAddress, "tab");
      if (!focusChild) {
        await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
          timeout: 2000,
        });
      }
      return ok ? "tab(stack-full)" : "bg(fallback)";
    }

    let layoutResult = "split:right";
    if (tabCtx.siblingPanes.length === 0) {
      await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
        timeout: 2000,
      });
      const ok = await keepTerminalWithRetry(pi, childAddress, "right");
      if (!ok) return "bg(fallback)";
    } else {
      const anchor = tabCtx.siblingPanes[tabCtx.siblingPanes.length - 1];
      await pi.exec("herdr-app", ["do", "pane.focus", "--pane", anchor.pane], {
        timeout: 2000,
      });
      const ok = await keepTerminalWithRetry(pi, childAddress, "down");
      if (!ok) return "bg(fallback)";
      layoutResult = "split:down";
    }

    if (!focusChild) {
      await pi.exec("herdr-app", ["do", "pane.focus", "--pane", tabCtx.parentPane], {
        timeout: 2000,
      });
    }
    return layoutResult;
  });
}
