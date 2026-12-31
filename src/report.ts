import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getReportsStorageDir, loadHarnessConfigCached } from "./config.ts";
import { getTerminal } from "./herdr-cli.ts";

export const SUBAGENT_REPORT_TOOL_NAME = "herdr_report";

export type WorkerReportStatus = "done" | "blocked";
export type WorkerReportDeliveryMode = "inline" | "send";

export interface WorkerReportPayload {
  address: string;
  role: string | null;
  status: WorkerReportStatus;
  summary: string;
  createdAt: number;
}

export interface WorkerReportRouteMeta {
  mode: WorkerReportDeliveryMode;
  parentAddress: string;
  dispatchedAt: number;
}

export function safeReportStem(address: string): string {
  const trimmed = address.trim();
  if (!trimmed) return "worker";
  if (/^[a-zA-Z0-9.-]+$/.test(trimmed)) return trimmed;
  const base = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "worker";
  const hash = crypto.createHash("sha1").update(trimmed).digest("hex");
  return `${base}_${hash}`;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.rmSync(tmpPath, { force: true });
  }
}

export function prepareWorkerReportSlot(
  reportsDir: string,
  childAddress: string,
  meta: WorkerReportRouteMeta,
): void {
  const stem = safeReportStem(childAddress);
  const reportPath = path.join(reportsDir, `${stem}.json`);
  const metaPath = path.join(reportsDir, `${stem}.meta.json`);
  fs.mkdirSync(reportsDir, { recursive: true });
  fs.rmSync(reportPath, { force: true });
  writeJsonAtomic(metaPath, meta);
}

export function cleanupWorkerReportSlot(reportsDir: string, terminalAddress: string): void {
  const stem = safeReportStem(terminalAddress);
  const reportPath = path.join(reportsDir, `${stem}.json`);
  const metaPath = path.join(reportsDir, `${stem}.meta.json`);
  try {
    fs.rmSync(metaPath, { force: true });
  } catch {
    // Ignore cleanup errors
  }
  try {
    fs.rmSync(reportPath, { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export function writeWorkerReport(reportsDir: string, payload: WorkerReportPayload): string {
  const stem = safeReportStem(payload.address);
  const reportPath = path.join(reportsDir, `${stem}.json`);
  writeJsonAtomic(reportPath, payload);
  return reportPath;
}

export function readWorkerReportMeta(
  reportsDir: string,
  childAddress: string,
): WorkerReportRouteMeta | null {
  const metaPath = path.join(reportsDir, `${safeReportStem(childAddress)}.meta.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Partial<WorkerReportRouteMeta>;
    if (
      (raw.mode === "inline" || raw.mode === "send") &&
      typeof raw.parentAddress === "string" &&
      typeof raw.dispatchedAt === "number"
    ) {
      return {
        mode: raw.mode,
        parentAddress: raw.parentAddress,
        dispatchedAt: raw.dispatchedAt,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function readWorkerReport(
  reportsDir: string,
  childAddress: string,
  minDispatchedAt = 0,
): WorkerReportPayload | null {
  const reportPath = path.join(reportsDir, `${safeReportStem(childAddress)}.json`);
  if (!fs.existsSync(reportPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(reportPath, "utf8")) as Partial<WorkerReportPayload>;
    if (typeof raw.summary !== "string" || !raw.summary.trim()) return null;
    const createdAt = typeof raw.createdAt === "number" ? raw.createdAt : 0;
    if (minDispatchedAt > 0 && createdAt < minDispatchedAt - 2000) {
      return null;
    }
    const status: WorkerReportStatus = raw.status === "blocked" ? "blocked" : "done";
    return {
      address: typeof raw.address === "string" ? raw.address : childAddress,
      role: typeof raw.role === "string" ? raw.role : null,
      status,
      summary: raw.summary.trim(),
      createdAt,
    };
  } catch {
    return null;
  }
}

export function resolveCliToolsArg(tools: readonly string[] | undefined): string | undefined {
  if (!tools || tools.length === 0) return undefined;
  const cleaned = tools.map((t) => t.trim()).filter(Boolean);
  if (cleaned.length === 0) return undefined;

  const hasExplicitAllowlist = cleaned.some((t) => !t.startsWith("+") && !t.startsWith("-"));
  if (!hasExplicitAllowlist) {
    return cleaned.join(",");
  }

  const excluded = new Set<string>();
  const added: string[] = [];
  const base: string[] = [];

  for (const entry of cleaned) {
    if (entry.startsWith("-")) {
      const name = entry.slice(1).trim();
      if (name) excluded.add(name);
    } else if (entry.startsWith("+")) {
      const name = entry.slice(1).trim();
      if (name) added.push(name);
    } else {
      base.push(entry);
    }
  }

  const result: string[] = [];
  const seen = new Set<string>();
  for (const name of [...base, ...added]) {
    if (!excluded.has(name) && !seen.has(name)) {
      seen.add(name);
      result.push(name);
    }
  }

  if (!excluded.has(SUBAGENT_REPORT_TOOL_NAME) && !seen.has(SUBAGENT_REPORT_TOOL_NAME)) {
    result.push(SUBAGENT_REPORT_TOOL_NAME);
  }

  return result.length > 0 ? result.join(",") : undefined;
}

export function registerSubagentReportTool(pi: ExtensionAPI, currentRole: string): void {
  pi.registerTool({
    name: SUBAGENT_REPORT_TOOL_NAME,
    label: "Herdr Report",
    description:
      "Submit your final or blocked report to the parent orchestrator and immediately end the current turn without extra LLM round-trips or bash escaping issues.",
    promptSnippet:
      "Submit final or blocked report to parent orchestrator and end turn immediately",
    promptGuidelines: [
      "When your assigned task is complete or blocked, call `herdr_report` with `summary` and `status` instead of running `hc send` in bash (even if role prompts mention `hc send`), avoiding shell backtick/quote escaping issues and extra closing turns.",
      "Because `herdr_report` terminates your current turn automatically (`terminate: true`), finish all required edits/checks first and never combine `herdr_report` with other tool calls in the same batch.",
    ],
    parameters: Type.Object({
      summary: Type.String({
        description:
          "Concise, structured report for the parent session (paths, line ranges, findings, changes, verification results, or blocker details). Raw markdown/backticks/$vars are preserved verbatim.",
      }),
      status: Type.Optional(
        Type.String({
          description: 'Completion status: "done" (default) or "blocked"',
        }),
      ),
    }),

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const summary = params.summary?.trim() ?? "";
      if (!summary) {
        throw new Error("`summary` 不能为空，请提供精炼的任务结果或受阻说明。");
      }

      const normalizedStatus: WorkerReportStatus =
        params.status?.trim().toLowerCase() === "blocked" ? "blocked" : "done";
      const selfAddress = process.env.HC_TERMINAL_ID?.trim() || "";

      const config = loadHarnessConfigCached(ctx.cwd);
      const reportsDir = getReportsStorageDir(ctx.cwd, config);

      let reportFile: string | null = null;
      if (selfAddress) {
        reportFile = writeWorkerReport(reportsDir, {
          address: selfAddress,
          role: currentRole,
          status: normalizedStatus,
          summary,
          createdAt: Date.now(),
        });
      }

      const meta = selfAddress ? readWorkerReportMeta(reportsDir, selfAddress) : null;
      let deliveredVia: "inline" | "hc-send" | "local-only" = "inline";
      let sendWarning: string | undefined;

      if (!selfAddress || meta?.mode !== "inline") {
        let parentAddress =
          meta?.parentAddress?.trim() || process.env.HC_PARENT_TERMINAL_ID?.trim() || "";
        if (!parentAddress && selfAddress) {
          const detail = await getTerminal(pi, selfAddress, 2000);
          parentAddress =
            detail?.parent?.trim() || detail?.labels?.["orchestrator.parent"]?.trim() || "";
        }

        if (parentAddress) {
          const sendRes = await pi.exec("hc", ["send", parentAddress, "--", summary], {
            cwd: ctx.cwd,
            timeout: 15000,
            signal,
          });
          if (sendRes.code === 0) {
            deliveredVia = "hc-send";
          } else {
            deliveredVia = reportFile ? "inline" : "local-only";
            sendWarning = `hc send ${parentAddress} 返回 code ${sendRes.code}: ${sendRes.stderr || sendRes.stdout}`;
          }
        } else {
          deliveredVia = reportFile ? "inline" : "local-only";
        }
      }

      const textLines = [`Report submitted (${normalizedStatus}, via ${deliveredVia}).`];
      if (sendWarning) textLines.push(`Warning: ${sendWarning}`);

      return {
        content: [{ type: "text" as const, text: textLines.join("\n") }],
        details: {
          role: currentRole,
          status: normalizedStatus,
          summary,
          deliveredVia,
          reportFile,
          ...(sendWarning ? { sendWarning } : {}),
        },
        terminate: true,
      };
    },
  });
}
