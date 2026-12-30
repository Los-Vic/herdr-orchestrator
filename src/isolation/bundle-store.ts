import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileFormattingMeta } from "./cow-overlay.ts";
import type { MergedFileItem } from "./merge-engine.ts";

export type BundleStatus = "pending" | "applied" | "conflict";

export interface SerializedBundleFile {
  absPath: string;
  relPath: string;
  isNewFile: boolean;
  baseSha256: string | null;
  mergedBase64: string;
  mergedSha256: string;
  formatting: FileFormattingMeta;
  workers: string[];
}

export interface OverlayBundle {
  bundleId: string;
  cwd: string;
  title?: string;
  changelist?: string;
  status: BundleStatus;
  createdAt: number;
  appliedAt?: number;
  lastError?: string;
  files: SerializedBundleFile[];
}

function generateBundleId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `b-${stamp}-${rand}`;
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.rmSync(tmp, { force: true });
  }
}

export function saveOverlayBundle(
  overlaysDir: string,
  params: {
    cwd: string;
    title?: string;
    changelist?: string;
    status: BundleStatus;
    lastError?: string;
    mergedFiles: readonly MergedFileItem[];
  },
): OverlayBundle {
  const bundleId = generateBundleId();
  const bundle: OverlayBundle = {
    bundleId,
    cwd: path.resolve(params.cwd),
    ...(params.title ? { title: params.title } : {}),
    ...(params.changelist ? { changelist: params.changelist } : {}),
    status: params.status,
    createdAt: Date.now(),
    ...(params.lastError ? { lastError: params.lastError } : {}),
    files: params.mergedFiles.map((f) => ({
      absPath: f.absPath,
      relPath: f.relPath,
      isNewFile: f.isNewFile,
      baseSha256: f.baseSha256,
      mergedBase64: f.mergedBuffer.toString("base64"),
      mergedSha256: f.mergedSha256,
      formatting: f.formatting,
      workers: [...f.workers],
    })),
  };

  const filePath = path.join(overlaysDir, `${bundleId}.json`);
  writeJsonAtomic(filePath, bundle);
  return bundle;
}

export function updateOverlayBundleStatus(
  overlaysDir: string,
  bundleId: string,
  patch: { status: BundleStatus; appliedAt?: number; changelist?: string; lastError?: string | null },
): OverlayBundle | null {
  const existing = loadOverlayBundle(overlaysDir, bundleId);
  if (!existing) return null;
  const updated: OverlayBundle = {
    ...existing,
    status: patch.status,
    ...(patch.appliedAt !== undefined ? { appliedAt: patch.appliedAt } : {}),
    ...(patch.changelist !== undefined ? { changelist: patch.changelist } : {}),
  };
  if (patch.lastError === null) {
    delete updated.lastError;
  } else if (patch.lastError !== undefined) {
    updated.lastError = patch.lastError;
  }
  const filePath = path.join(overlaysDir, `${existing.bundleId}.json`);
  writeJsonAtomic(filePath, updated);
  return updated;
}

export function loadOverlayBundle(overlaysDir: string, bundleId: string): OverlayBundle | null {
  const cleanId = bundleId.trim().replace(/\.json$/i, "");
  if (!/^[a-zA-Z0-9_-]+$/.test(cleanId)) return null;
  const filePath = path.join(overlaysDir, `${cleanId}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as OverlayBundle;
    if (!raw || typeof raw.bundleId !== "string" || !Array.isArray(raw.files)) return null;
    return raw;
  } catch {
    return null;
  }
}

export function listOverlayBundles(overlaysDir: string): OverlayBundle[] {
  if (!fs.existsSync(overlaysDir)) return [];
  const out: OverlayBundle[] = [];
  try {
    for (const dirent of fs.readdirSync(overlaysDir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith(".json")) continue;
      const loaded = loadOverlayBundle(overlaysDir, dirent.name);
      if (loaded) out.push(loaded);
    }
  } catch {
    return [];
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

export function hydrateBundleFiles(bundle: OverlayBundle): MergedFileItem[] {
  return bundle.files.map((f) => ({
    absPath: f.absPath,
    relPath: f.relPath,
    isNewFile: f.isNewFile,
    baseBuffer: null,
    baseSha256: f.baseSha256,
    mergedBuffer: Buffer.from(f.mergedBase64, "base64"),
    mergedSha256: f.mergedSha256,
    formatting: f.formatting,
    workers: [...f.workers],
    autoMergedMultiWriter: f.workers.length > 1,
  }));
}
