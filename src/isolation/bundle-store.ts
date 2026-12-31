import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { type FileFormattingMeta, isInsideWorkspace, sha256Hex } from "./cow-overlay.ts";
import type { MergedFileItem } from "./merge-engine.ts";

export type BundleStatus = "pending" | "applied" | "conflict";

export interface SerializedBundleFile {
  absPath: string;
  relPath: string;
  isNewFile: boolean;
  isDeleted?: boolean;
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

function serializeMergedFiles(
  mergedFiles: readonly MergedFileItem[],
): SerializedBundleFile[] {
  return mergedFiles.map((f) => ({
    absPath: f.absPath,
    relPath: f.relPath,
    isNewFile: f.isNewFile,
    isDeleted: Boolean(f.isDeleted),
    baseSha256: f.baseSha256,
    mergedBase64: f.mergedBuffer.toString("base64"),
    mergedSha256: f.mergedSha256,
    formatting: f.formatting,
    workers: [...f.workers],
  }));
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
    files: serializeMergedFiles(params.mergedFiles),
  };

  const filePath = path.join(overlaysDir, `${bundleId}.json`);
  writeJsonAtomic(filePath, bundle);
  return bundle;
}

export function updateOverlayBundleStatus(
  overlaysDir: string,
  bundleId: string,
  patch: {
    status: BundleStatus;
    appliedAt?: number;
    changelist?: string;
    lastError?: string | null;
    mergedFiles?: readonly MergedFileItem[];
  },
): OverlayBundle | null {
  const existing = loadOverlayBundle(overlaysDir, bundleId);
  if (!existing) return null;
  const updated: OverlayBundle = {
    ...existing,
    status: patch.status,
    ...(patch.appliedAt !== undefined ? { appliedAt: patch.appliedAt } : {}),
    ...(patch.changelist !== undefined ? { changelist: patch.changelist } : {}),
    ...(patch.mergedFiles !== undefined ? { files: serializeMergedFiles(patch.mergedFiles) } : {}),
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

export function validateBundleAgainstDisk(
  bundle: OverlayBundle,
  targetCwd: string,
): { ok: boolean; errorMessage?: string } {
  if (!isInsideWorkspace(targetCwd, bundle.cwd) || !isInsideWorkspace(bundle.cwd, targetCwd)) {
    return {
      ok: false,
      errorMessage: `恢复包工作区 "${bundle.cwd}" 与当前工作区 "${targetCwd}" 不匹配，已拒绝应用（可使用 --force 强制应用）。`,
    };
  }

  for (const f of bundle.files) {
    if (!isInsideWorkspace(targetCwd, f.absPath)) {
      return {
        ok: false,
        errorMessage: `恢复包文件路径 "${f.absPath}" 超出当前工作区 "${targetCwd}"，已拦截应用。`,
      };
    }

    let diskBuf: Buffer | null = null;
    try {
      diskBuf = fs.readFileSync(f.absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return {
          ok: false,
          errorMessage: `读取磁盘文件 "${f.relPath}" 失败：${(err as Error).message}`,
        };
      }
      diskBuf = null;
    }
    const diskSha = diskBuf ? sha256Hex(diskBuf) : null;

    if (f.isNewFile) {
      if (diskBuf !== null && diskSha !== f.mergedSha256) {
        return {
          ok: false,
          errorMessage: `文件 "${f.relPath}" 自恢复包创建后已被外部创建且内容不同，为防覆盖已中断应用（可使用 --force 强制应用）。`,
        };
      }
      continue;
    }

    if (f.isDeleted) {
      if (diskBuf !== null && f.baseSha256 && diskSha !== f.baseSha256) {
        return {
          ok: false,
          errorMessage: `待删除文件 "${f.relPath}" 自恢复包创建后已被外部修改，为防误删已中断应用（可使用 --force 强制应用）。`,
        };
      }
      continue;
    }

    if (
      diskBuf === null ||
      (f.baseSha256 && diskSha !== f.baseSha256 && diskSha !== f.mergedSha256)
    ) {
      return {
        ok: false,
        errorMessage: `文件 "${f.relPath}" 自恢复包创建后已被外部${diskBuf === null ? "删除" : "修改"}，为防覆盖已中断应用（可使用 --force 强制应用）。`,
      };
    }
  }

  return { ok: true };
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

export function listOverlayBundles(
  overlaysDir: string,
  options?: { limit?: number; status?: BundleStatus },
): OverlayBundle[] {
  if (!fs.existsSync(overlaysDir)) return [];
  const out: OverlayBundle[] = [];
  const limit = options?.limit;
  const filterStatus = options?.status;
  try {
    const names = fs
      .readdirSync(overlaysDir, { withFileTypes: true })
      .filter((dirent) => dirent.isFile() && dirent.name.endsWith(".json"))
      .map((dirent) => dirent.name)
      .sort((a, b) => (b > a ? 1 : b < a ? -1 : 0));

    for (const name of names) {
      const loaded = loadOverlayBundle(overlaysDir, name);
      if (!loaded) continue;
      if (filterStatus && loaded.status !== filterStatus) continue;
      out.push(loaded);
      if (limit !== undefined && out.length >= limit) break;
    }
  } catch {
    return [];
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

export function pruneOverlayBundles(
  overlaysDir: string,
  maxKeep = 30,
  minAgeMs = 10 * 60 * 1000,
): number {
  if (!fs.existsSync(overlaysDir)) return 0;
  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  let removed = 0;

  let entries: Array<{ name: string; filePath: string; mtimeMs: number }> = [];
  try {
    for (const dirent of fs.readdirSync(overlaysDir, { withFileTypes: true })) {
      if (!dirent.isFile() || !dirent.name.endsWith(".json")) continue;
      const filePath = path.join(overlaysDir, dirent.name);
      try {
        const st = fs.statSync(filePath);
        entries.push({ name: dirent.name, filePath, mtimeMs: st.mtimeMs });
      } catch {
        // Ignore racing deletions
      }
    }
  } catch {
    return 0;
  }

  entries.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name > a.name ? 1 : b.name < a.name ? -1 : 0;
  });

  let appliedCount = 0;
  let unresolvedCount = 0;

  for (const item of entries) {
    const loaded = loadOverlayBundle(overlaysDir, item.name);
    if (!loaded) continue;
    const ageMs = now - item.mtimeMs;

    if (loaded.status === "applied") {
      appliedCount++;
      if (appliedCount > maxKeep && ageMs > minAgeMs) {
        try {
          fs.rmSync(item.filePath, { force: true });
          removed++;
        } catch {
          // Ignore delete errors
        }
      }
    } else {
      unresolvedCount++;
      if (unresolvedCount > maxKeep * 3 && ageMs > sevenDaysMs) {
        try {
          fs.rmSync(item.filePath, { force: true });
          removed++;
        } catch {
          // Ignore delete errors
        }
      }
    }
  }

  return removed;
}

export function hydrateBundleFiles(bundle: OverlayBundle): MergedFileItem[] {
  return bundle.files.map((f) => ({
    absPath: f.absPath,
    relPath: f.relPath,
    isNewFile: f.isNewFile,
    isDeleted: Boolean(f.isDeleted),
    baseBuffer: null,
    baseSha256: f.baseSha256,
    mergedBuffer: Buffer.from(f.mergedBase64, "base64"),
    mergedSha256: f.mergedSha256,
    formatting: f.formatting,
    workers: [...f.workers],
    autoMergedMultiWriter: f.workers.length > 1,
  }));
}
