import fs from "node:fs";
import path from "node:path";
import { normalizePathKey } from "../isolation/cow-overlay.ts";
import { detectWorkspaceVcs } from "./detector.ts";
import type {
  ExclusiveLockConflict,
  MergedFileItem,
  VcsCommitOptions,
  VcsCommitResult,
  VcsExecFn,
  VcsMode,
} from "./types.ts";

const P4_BATCH_CHUNK_SIZE = 40;

const P4_AUTH_OR_NET_RE =
  /Perforce password \(P4PASSWD\) invalid or unset|session has expired|please login again|not logged in|Connect to server failed|TCP connect to|SSL connect to|Partner exited unexpectedly|socket:\s*connection/i;

export function escapeP4FileSpec(filePath: string): string {
  return filePath
    .replace(/%/g, "%25")
    .replace(/@/g, "%40")
    .replace(/#/g, "%23")
    .replace(/\*/g, "%2A");
}

export function hasP4ExclusiveLockType(headType: string | undefined): boolean {
  if (!headType) return false;
  const plusIdx = headType.indexOf("+");
  if (plusIdx < 0) return false;
  return headType.slice(plusIdx + 1).toLowerCase().includes("l");
}

interface P4FstatRecord {
  depotFile?: string;
  clientFile?: string;
  headType?: string;
  action?: string;
  change?: string;
  otherOpen: string[];
  otherLock: string[];
}

export function parseP4ZtagFstat(stdout: string): P4FstatRecord[] {
  const records: P4FstatRecord[] = [];
  let current: P4FstatRecord | null = null;

  const flush = () => {
    if (current && (current.clientFile || current.depotFile)) {
      records.push(current);
    }
    current = null;
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    const m = /^\.\.\.\s+(?:\.\.\.\s+)?([A-Za-z0-9_]+)\s*(.*)$/.exec(trimmed);
    if (!m) continue;
    const [, field, val] = m;
    if (
      field === "depotFile" &&
      current &&
      (current.depotFile !== undefined || current.clientFile !== undefined)
    ) {
      flush();
    }
    if (!current) {
      current = { otherOpen: [], otherLock: [] };
    }
    if (field === "depotFile") current.depotFile = val;
    else if (field === "clientFile") current.clientFile = val;
    else if (field === "headType") current.headType = val;
    else if (field === "action") current.action = val;
    else if (field === "change") current.change = val;
    else if (/^otherOpen\d+$/.test(field) && val) current.otherOpen.push(val);
    else if (/^otherLock\d+$/.test(field) && val) current.otherLock.push(val);
  }
  flush();
  return records;
}

/**
 * Strips any `Files:` section from `p4 change -o` output and injects a clean single/multi-line
 * `[herdr]` description so existing Default CL files are NEVER swept into the new Pending CL.
 */
export function buildCleanP4ChangeForm(rawTemplate: string, description: string): string {
  const cleanDesc = description
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  const safeLine = cleanDesc || "[herdr] parallel changes";

  if (!rawTemplate.trim()) {
    return `Change:\tnew\n\nDescription:\n\t${safeLine}\n`;
  }

  const lines = rawTemplate.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let skippingSection: "description" | "files" | null = null;
  let wroteDescription = false;

  for (const line of lines) {
    if (/^[A-Za-z]+:/.test(line)) {
      if (line.startsWith("Description:")) {
        out.push("Description:");
        out.push(`\t${safeLine}`);
        wroteDescription = true;
        skippingSection = "description";
        continue;
      }
      if (line.startsWith("Files:")) {
        skippingSection = "files";
        continue;
      }
      skippingSection = null;
      out.push(line);
      continue;
    }

    if (skippingSection !== null) {
      if (line.startsWith("\t") || line.startsWith(" ") || line.trim() === "") {
        if (line.trim() === "" && skippingSection === "description") {
          out.push("");
          skippingSection = null;
        }
        continue;
      }
      skippingSection = null;
    }

    out.push(line);
  }

  if (!wroteDescription) {
    out.push("", "Description:", `\t${safeLine}`);
  }
  return `${out.join("\n").trimEnd()}\n`;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export function checkMissingUnityMetaWarnings(
  mergedFiles: readonly MergedFileItem[],
  changelistLabel?: string,
): string[] {
  const addedKeys = new Set(
    mergedFiles.filter((f) => f.isNewFile).map((f) => normalizePathKey(f.absPath)),
  );
  const warnings: string[] = [];

  for (const f of mergedFiles) {
    if (!f.isNewFile) continue;
    const posixRel = f.relPath.replace(/\\/g, "/");
    if (posixRel.endsWith(".meta")) continue;

    // Match Unity Assets/ or Packages/ trees (at repo root or nested subproject)
    if (!/(?:^|\/)(?:Assets|Packages)\//i.test(posixRel)) continue;

    // Ignore Unity hidden/unimported paths (segments starting with `.` or ending with `~`)
    const segments = posixRel.split("/");
    if (segments.some((seg) => seg.startsWith(".") || seg.endsWith("~"))) continue;

    const metaAbs = `${f.absPath}.meta`;
    if (addedKeys.has(normalizePathKey(metaAbs)) || fs.existsSync(metaAbs)) {
      continue;
    }

    const clHint = changelistLabel ? ` 至 CL #${changelistLabel}` : "";
    warnings.push(
      `新增 Unity 资产 "${posixRel}" 尚未包含伴随 .meta 文件；Unity 刷新生成后请执行 p4 add "${posixRel}.meta"${clHint}。`,
    );
  }

  return warnings;
}

async function writeMergedFilesToDisk(
  files: readonly MergedFileItem[],
  forceUnlockReadOnly = false,
): Promise<void> {
  for (const f of files) {
    await fs.promises.mkdir(path.dirname(f.absPath), { recursive: true });
    if (forceUnlockReadOnly && fs.existsSync(f.absPath)) {
      try {
        await fs.promises.chmod(f.absPath, 0o666);
      } catch {
        // ignore chmod errors on filesystems without mode support
      }
    }
    await fs.promises.writeFile(f.absPath, f.mergedBuffer);
  }
}

export async function commitMergedFilesToPerforce(
  exec: VcsExecFn,
  mergedFiles: readonly MergedFileItem[],
  options: VcsCommitOptions,
): Promise<VcsCommitResult> {
  if (mergedFiles.length === 0) {
    return {
      ok: true,
      vcs: "perforce",
      modifiedFiles: [],
      addedFiles: [],
      reopenedFiles: [],
      untrackedWrittenFiles: [],
      warnings: [],
    };
  }

  const p4Cfg = options.perforceConfig ?? {};
  const timeout = p4Cfg.timeoutMs ?? 10000;
  const warnUnityMeta = p4Cfg.warnMissingUnityMeta ?? true;
  const rawClArg =
    options.changelist !== undefined ? String(options.changelist).trim() : undefined;
  const policy = p4Cfg.changelistPolicy ?? "isolated";

  // Offline escape hatch: unlock local read-only bit and write directly without calling P4 Server
  if (policy === "offline" && !rawClArg) {
    try {
      await writeMergedFilesToDisk(mergedFiles, true);
    } catch (err) {
      return {
        ok: false,
        vcs: "perforce",
        modifiedFiles: [],
        addedFiles: [],
        reopenedFiles: [],
        untrackedWrittenFiles: [],
        warnings: [],
        failureKind: "io_error",
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
    const modifiedFiles = mergedFiles.filter((f) => !f.isNewFile).map((f) => f.relPath);
    const addedFiles = mergedFiles.filter((f) => f.isNewFile).map((f) => f.relPath);
    const warnings = [
      "已按 offline 策略本地解除只读位写入磁盘，连上 P4 后请执行 `p4 reconcile` 同步变更列表。",
      ...(warnUnityMeta ? checkMissingUnityMetaWarnings(mergedFiles) : []),
    ];
    return {
      ok: true,
      vcs: "perforce",
      modifiedFiles,
      addedFiles,
      reopenedFiles: [],
      untrackedWrittenFiles: [],
      warnings,
    };
  }

  const existingItems = mergedFiles.filter((f) => !f.isNewFile && fs.existsSync(f.absPath));
  const newItems = mergedFiles.filter((f) => f.isNewFile || !fs.existsSync(f.absPath));

  // Step 1: Batch `p4 -ztag fstat` pre-flight on existing files
  const fstatByKey = new Map<string, P4FstatRecord>();
  for (const chunk of chunkArray(existingItems, P4_BATCH_CHUNK_SIZE)) {
    const escapedArgs = chunk.map((f) => escapeP4FileSpec(f.absPath));
    const res = await exec("p4", ["-ztag", "fstat", ...escapedArgs], {
      cwd: options.cwd,
      timeout,
      signal: options.signal,
    });

    const combinedOut = `${res.stdout}\n${res.stderr}`;
    if (P4_AUTH_OR_NET_RE.test(combinedOut)) {
      return {
        ok: false,
        vcs: "perforce",
        modifiedFiles: [],
        addedFiles: [],
        reopenedFiles: [],
        untrackedWrittenFiles: [],
        warnings: [],
        failureKind: "auth_or_connection",
        errorMessage: `Perforce 认证或连接失败（请检查 p4 login / VPN）：${(res.stderr || res.stdout).trim()}`,
      };
    }

    for (const rec of parseP4ZtagFstat(res.stdout)) {
      if (rec.clientFile) {
        fstatByKey.set(normalizePathKey(rec.clientFile), rec);
      }
    }
  }

  // Check exclusive `+l` locks held by other workspaces BEFORE creating CL or touching disk
  const exclusiveLocks: ExclusiveLockConflict[] = [];
  const needsEditItems: MergedFileItem[] = [];
  const alreadyOpenedItems: Array<{ item: MergedFileItem; currentChange: string }> = [];
  const untrackedExistingItems: MergedFileItem[] = [];

  for (const item of existingItems) {
    const rec = fstatByKey.get(normalizePathKey(item.absPath));
    if (!rec || !rec.depotFile) {
      untrackedExistingItems.push(item);
      continue;
    }

    const isExclusive = hasP4ExclusiveLockType(rec.headType);
    const lockHolders = [...new Set([...(isExclusive ? rec.otherOpen : []), ...rec.otherLock])];
    if (lockHolders.length > 0) {
      exclusiveLocks.push({
        file: item.relPath,
        depotFile: rec.depotFile,
        lockedBy: lockHolders,
      });
      continue;
    }

    if (rec.action) {
      alreadyOpenedItems.push({ item, currentChange: rec.change ?? "default" });
    } else {
      needsEditItems.push(item);
    }
  }

  if (exclusiveLocks.length > 0) {
    const lockLines = exclusiveLocks
      .map((l) => `${l.file} (locked by ${l.lockedBy.join(", ")})`)
      .join("; ");
    return {
      ok: false,
      vcs: "perforce",
      modifiedFiles: [],
      addedFiles: [],
      reopenedFiles: [],
      untrackedWrittenFiles: [],
      warnings: [],
      failureKind: "exclusive_lock",
      errorMessage: `Perforce 排他锁（+l）冲突，已中止落盘：${lockLines}`,
      exclusiveLocks,
    };
  }

  // Step 2: Resolve or create target Pending Changelist
  let targetCl: string | undefined;
  let createdChangelist = false;
  const needsP4Cl =
    needsEditItems.length > 0 ||
    newItems.length > 0 ||
    (rawClArg !== undefined && rawClArg !== "" && alreadyOpenedItems.length > 0);

  if (needsP4Cl) {
    if (rawClArg && rawClArg.toLowerCase() === "default") {
      targetCl = undefined; // Default changelist
    } else if (rawClArg && rawClArg.toLowerCase() !== "new") {
      if (!/^\d+$/.test(rawClArg)) {
        return {
          ok: false,
          vcs: "perforce",
          modifiedFiles: [],
          addedFiles: [],
          reopenedFiles: [],
          untrackedWrittenFiles: [],
          warnings: [],
          failureKind: "changelist_error",
          errorMessage: `非法 Perforce Changelist 编号 "${rawClArg}"（应为纯数字、"new" 或 "default"）。`,
        };
      }
      const checkCl = await exec("p4", ["change", "-o", rawClArg], {
        cwd: options.cwd,
        timeout,
        signal: options.signal,
      });
      const checkCombined = `${checkCl.stdout}\n${checkCl.stderr}`;
      if (P4_AUTH_OR_NET_RE.test(checkCombined)) {
        return {
          ok: false,
          vcs: "perforce",
          modifiedFiles: [],
          addedFiles: [],
          reopenedFiles: [],
          untrackedWrittenFiles: [],
          warnings: [],
          failureKind: "auth_or_connection",
          errorMessage: `Perforce 认证或连接失败：${(checkCl.stderr || checkCl.stdout).trim()}`,
        };
      }
      if (checkCl.code !== 0 || /Change \d+ unknown/i.test(checkCombined)) {
        return {
          ok: false,
          vcs: "perforce",
          modifiedFiles: [],
          addedFiles: [],
          reopenedFiles: [],
          untrackedWrittenFiles: [],
          warnings: [],
          failureKind: "changelist_error",
          errorMessage: `无法使用指定 Changelist #${rawClArg}：${(checkCl.stderr || checkCl.stdout).trim()}`,
        };
      }
      targetCl = rawClArg;
    } else if (rawClArg?.toLowerCase() === "new" || policy === "isolated") {
      const tplRes = await exec("p4", ["change", "-o"], {
        cwd: options.cwd,
        timeout,
        signal: options.signal,
      });
      const tplCombined = `${tplRes.stdout}\n${tplRes.stderr}`;
      if (P4_AUTH_OR_NET_RE.test(tplCombined)) {
        return {
          ok: false,
          vcs: "perforce",
          modifiedFiles: [],
          addedFiles: [],
          reopenedFiles: [],
          untrackedWrittenFiles: [],
          warnings: [],
          failureKind: "auth_or_connection",
          errorMessage: `Perforce 认证或连接失败：${(tplRes.stderr || tplRes.stdout).trim()}`,
        };
      }
      if (tplRes.code !== 0) {
        return {
          ok: false,
          vcs: "perforce",
          modifiedFiles: [],
          addedFiles: [],
          reopenedFiles: [],
          untrackedWrittenFiles: [],
          warnings: [],
          failureKind: "changelist_error",
          errorMessage: `读取 Perforce Changelist 模板失败：${(tplRes.stderr || tplRes.stdout).trim()}`,
        };
      }

      const descLabel = options.title ? `[herdr] ${options.title}` : "[herdr] parallel changes";
      const formSpec = buildCleanP4ChangeForm(tplRes.stdout, descLabel);
      const createRes = await exec("p4", ["change", "-i"], {
        cwd: options.cwd,
        timeout,
        signal: options.signal,
        input: formSpec,
      });
      const m = /Change\s+(\d+)\s+created/i.exec(`${createRes.stdout}\n${createRes.stderr}`);
      if (createRes.code !== 0 || !m) {
        return {
          ok: false,
          vcs: "perforce",
          modifiedFiles: [],
          addedFiles: [],
          reopenedFiles: [],
          untrackedWrittenFiles: [],
          warnings: [],
          failureKind: "changelist_error",
          errorMessage: `创建隔离 Pending Changelist 失败：${(createRes.stderr || createRes.stdout).trim()}`,
        };
      }
      targetCl = m[1];
      createdChangelist = true;
    }
  }

  const clArgs = targetCl ? ["-c", targetCl] : [];

  // Step 3: Batch `p4 edit` unopened depot files (unlocks OS read-only bit cleanly)
  for (const chunk of chunkArray(needsEditItems, P4_BATCH_CHUNK_SIZE)) {
    const editArgs = ["edit", ...clArgs, ...chunk.map((f) => escapeP4FileSpec(f.absPath))];
    const editRes = await exec("p4", editArgs, {
      cwd: options.cwd,
      timeout,
      signal: options.signal,
    });
    if (editRes.code !== 0 || /can't edit exclusive file/i.test(`${editRes.stdout}\n${editRes.stderr}`)) {
      return {
        ok: false,
        vcs: "perforce",
        changelist: targetCl,
        createdChangelist,
        modifiedFiles: [],
        addedFiles: [],
        reopenedFiles: [],
        untrackedWrittenFiles: [],
        warnings: [],
        failureKind: "vcs_command_error",
        errorMessage: `执行 p4 edit 失败：${(editRes.stderr || editRes.stdout).trim()}`,
      };
    }
  }

  // Reopen already-opened files ONLY when caller explicitly requested a specific target changelist
  const reopenedFiles: string[] = [];
  if (rawClArg && targetCl) {
    const toReopen = alreadyOpenedItems
      .filter((entry) => entry.currentChange !== targetCl)
      .map((entry) => entry.item);
    for (const chunk of chunkArray(toReopen, P4_BATCH_CHUNK_SIZE)) {
      const reopenRes = await exec(
        "p4",
        ["reopen", "-c", targetCl, ...chunk.map((f) => escapeP4FileSpec(f.absPath))],
        { cwd: options.cwd, timeout, signal: options.signal },
      );
      if (reopenRes.code === 0) {
        reopenedFiles.push(...chunk.map((f) => f.relPath));
      }
    }
  }

  // Step 4: Write all merged contents to disk
  try {
    await writeMergedFilesToDisk(untrackedExistingItems, true);
    await writeMergedFilesToDisk(
      [...needsEditItems, ...alreadyOpenedItems.map((a) => a.item), ...newItems],
      false,
    );
  } catch (err) {
    return {
      ok: false,
      vcs: "perforce",
      changelist: targetCl,
      createdChangelist,
      modifiedFiles: [],
      addedFiles: [],
      reopenedFiles,
      untrackedWrittenFiles: [],
      warnings: [],
      failureKind: "io_error",
      errorMessage: `写入工作区文件失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Step 5: Batch `p4 add -f` newly created files (after writing to disk)
  const warnings: string[] = [];
  for (const chunk of chunkArray(newItems, P4_BATCH_CHUNK_SIZE)) {
    const addArgs = ["add", "-f", ...clArgs, ...chunk.map((f) => f.absPath)];
    const addRes = await exec("p4", addArgs, {
      cwd: options.cwd,
      timeout,
      signal: options.signal,
    });
    if (addRes.code !== 0) {
      warnings.push(
        `部分新增文件执行 p4 add 返回非零状态（文件已写入磁盘）：${(addRes.stderr || addRes.stdout).trim()}`,
      );
    }
  }

  if (warnUnityMeta) {
    warnings.push(...checkMissingUnityMetaWarnings(mergedFiles, targetCl));
  }

  return {
    ok: true,
    vcs: "perforce",
    ...(targetCl ? { changelist: targetCl } : {}),
    ...(createdChangelist ? { createdChangelist: true } : {}),
    modifiedFiles: [
      ...needsEditItems.map((f) => f.relPath),
      ...alreadyOpenedItems.map((a) => a.item.relPath),
    ],
    addedFiles: newItems.map((f) => f.relPath),
    reopenedFiles,
    untrackedWrittenFiles: untrackedExistingItems.map((f) => f.relPath),
    warnings,
  };
}

export async function commitMergedFiles(
  exec: VcsExecFn,
  mergedFiles: readonly MergedFileItem[],
  vcsMode: VcsMode,
  options: VcsCommitOptions,
): Promise<VcsCommitResult> {
  const detected = await detectWorkspaceVcs(exec, options.cwd, vcsMode);
  if (detected.kind === "perforce") {
    return await commitMergedFilesToPerforce(exec, mergedFiles, options);
  }

  if (mergedFiles.length === 0) {
    return {
      ok: true,
      vcs: detected.kind,
      modifiedFiles: [],
      addedFiles: [],
      reopenedFiles: [],
      untrackedWrittenFiles: [],
      warnings: [],
    };
  }

  try {
    await writeMergedFilesToDisk(mergedFiles, false);
  } catch (err) {
    return {
      ok: false,
      vcs: detected.kind,
      modifiedFiles: [],
      addedFiles: [],
      reopenedFiles: [],
      untrackedWrittenFiles: [],
      warnings: [],
      failureKind: "io_error",
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  return {
    ok: true,
    vcs: detected.kind,
    modifiedFiles: mergedFiles.filter((f) => !f.isNewFile).map((f) => f.relPath),
    addedFiles: mergedFiles.filter((f) => f.isNewFile).map((f) => f.relPath),
    reopenedFiles: [],
    untrackedWrittenFiles: [],
    warnings: [],
  };
}
