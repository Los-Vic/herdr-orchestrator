import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".uasset",
  ".umap",
  ".upk",
  ".pak",
  ".utoc",
  ".ucas",
  ".unitypackage",
  ".dll",
  ".exe",
  ".so",
  ".dylib",
  ".pdb",
  ".lib",
  ".obj",
  ".o",
  ".a",
  ".pch",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tga",
  ".psd",
  ".exr",
  ".hdr",
  ".dds",
  ".astc",
  ".ktx",
  ".fbx",
  ".blend",
  ".max",
  ".mb",
  ".ma",
  ".dae",
  ".glb",
  ".ogg",
  ".wav",
  ".mp3",
  ".flac",
  ".bank",
  ".fsb",
  ".mp4",
  ".mov",
  ".avi",
  ".webm",
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".zst",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".lighting",
  ".navmesh",
  ".pyc",
  ".wasm",
]);

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

export interface FileFormattingMeta {
  hadUtf8Bom: boolean;
  dominantEol: "\r\n" | "\n";
}

export interface OverlayEntry {
  key: string;
  absPath: string;
  relPath: string;
  workerId: string;
  /** Original disk bytes before first touch; null when newly created by worker */
  baseBuffer: Buffer | null;
  baseSha256: string | null;
  formatting: FileFormattingMeta;
  /** Latest content written by this worker */
  currentBuffer: Buffer;
  currentSha256: string;
  /** True when this entry represents a deleted file tombstone */
  deleted?: boolean;
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function normalizePathKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function toPosixRelPath(cwd: string, absPath: string): string {
  return path.relative(path.resolve(cwd), path.resolve(absPath)).split(path.sep).join("/");
}

function isRelInside(rel: string): boolean {
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${path.sep}`) &&
      !rel.startsWith("../") &&
      !path.isAbsolute(rel))
  );
}

function createEnoentError(absPath: string, syscall: string): NodeJS.ErrnoException {
  const err = new Error(
    `ENOENT: no such file or directory, ${syscall} '${absPath}'`,
  ) as NodeJS.ErrnoException;
  err.code = "ENOENT";
  err.syscall = syscall;
  err.path = absPath;
  return err;
}

function resolveExistingAncestorRealpath(
  absPath: string,
  depth = 0,
  useNative = false,
): string {
  if (depth > 32) {
    const err = new Error(`Too many levels of symbolic links: ${absPath}`) as NodeJS.ErrnoException;
    err.code = "ELOOP";
    throw err;
  }
  const realpathFn =
    useNative && typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native
      : fs.realpathSync;
  const missingSegments: string[] = [];
  let cur = path.resolve(absPath);
  while (true) {
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = path.dirname(cur);
        if (parent === cur) {
          return path.resolve(absPath);
        }
        missingSegments.push(path.basename(cur));
        cur = parent;
        continue;
      }
      throw err;
    }

    let realBase: string;
    if (st.isSymbolicLink()) {
      try {
        realBase = realpathFn(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          const linkTarget = fs.readlinkSync(cur);
          const resolvedTarget = path.resolve(path.dirname(cur), linkTarget);
          realBase = resolveExistingAncestorRealpath(resolvedTarget, depth + 1, useNative);
        } else {
          throw err;
        }
      }
    } else {
      realBase = realpathFn(cur);
    }

    if (missingSegments.length === 0) {
      return realBase;
    }
    missingSegments.reverse();
    return path.join(realBase, ...missingSegments);
  }
}

export function isInsideWorkspace(cwd: string, targetAbs: string): boolean {
  const rootKey = normalizePathKey(cwd);
  const targetKey = normalizePathKey(targetAbs);
  const rel = path.relative(rootKey, targetKey);
  if (!fs.existsSync(cwd)) {
    return isRelInside(rel);
  }
  try {
    const realCwd = normalizePathKey(fs.realpathSync(path.resolve(cwd)));
    const realTarget = normalizePathKey(resolveExistingAncestorRealpath(path.resolve(targetAbs)));
    const realRel = path.relative(realCwd, realTarget);
    return isRelInside(realRel);
  } catch {
    return false;
  }
}

export function canonicalizeWorkspaceTarget(
  cwd: string,
  targetAbs: string,
): { absPath: string; relPath: string } {
  const resolvedCwd = path.resolve(cwd);
  const resolvedTarget = path.resolve(targetAbs);
  if (!isInsideWorkspace(resolvedCwd, resolvedTarget)) {
    throw new Error(
      `Overlay 写入越界拦截：路径 "${resolvedTarget}" 超出当前工作区根目录 "${resolvedCwd}"。`,
    );
  }
  if (!fs.existsSync(resolvedCwd)) {
    const relFromLex = path.relative(resolvedCwd, resolvedTarget);
    return {
      absPath: resolvedTarget,
      relPath: relFromLex.split(path.sep).join("/"),
    };
  }
  try {
    const realpathFn =
      typeof fs.realpathSync.native === "function" ? fs.realpathSync.native : fs.realpathSync;
    const realCwd = realpathFn(resolvedCwd);
    const realTarget = resolveExistingAncestorRealpath(resolvedTarget, 0, true);
    let relFromReal = path.relative(realCwd, realTarget);
    if (!isRelInside(relFromReal)) {
      relFromReal = path.relative(normalizePathKey(realCwd), normalizePathKey(realTarget));
    }
    const absPath = relFromReal === "" ? resolvedCwd : path.join(resolvedCwd, relFromReal);
    const relPath = relFromReal.split(path.sep).join("/");
    return { absPath, relPath };
  } catch {
    const relFromLex = path.relative(resolvedCwd, resolvedTarget);
    return {
      absPath: resolvedTarget,
      relPath: relFromLex.split(path.sep).join("/"),
    };
  }
}

export function detectBufferFormatting(buf: Buffer | null): FileFormattingMeta {
  if (!buf || buf.length === 0) {
    return {
      hadUtf8Bom: false,
      dominantEol: process.platform === "win32" ? "\r\n" : "\n",
    };
  }
  const hadUtf8Bom =
    buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let crlfCount = 0;
  let lfOnlyCount = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      if (i > 0 && buf[i - 1] === 0x0d) crlfCount++;
      else lfOnlyCount++;
    }
  }
  const dominantEol: "\r\n" | "\n" =
    crlfCount > 0 && crlfCount >= lfOnlyCount ? "\r\n" : "\n";
  return { hadUtf8Bom, dominantEol };
}

export function encodeWithFormatting(text: string, meta: FileFormattingMeta): Buffer {
  const stripped = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const normalizedEol =
    meta.dominantEol === "\r\n"
      ? stripped.replace(/\r?\n/g, "\r\n")
      : stripped.replace(/\r\n/g, "\n");
  const body = Buffer.from(normalizedEol, "utf8");
  return meta.hadUtf8Bom ? Buffer.concat([UTF8_BOM, body]) : body;
}

export function decodeBufferToText(buf: Buffer): string {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const slice = hasBom ? buf.subarray(3) : buf;
  return slice.toString("utf8").replace(/\r\n/g, "\n");
}

export function checkBinaryGuard(absPath: string, sampleBuffer: Buffer | null): string | null {
  const ext = path.extname(absPath).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) {
    return `禁止通过文本编辑工具修改二进制/引擎序列化资产 "${path.basename(absPath)}" (${ext})。`;
  }
  if (sampleBuffer && sampleBuffer.length > 0) {
    const probe = sampleBuffer.subarray(0, Math.min(8192, sampleBuffer.length));
    if (probe.includes(0)) {
      return `文件 "${path.basename(absPath)}" 包含二进制 NUL 字节（可能是非文本资产或二进制序列化格式），已拦截文本写入以防损坏资产。`;
    }
  }
  return null;
}

export interface OverlayToolOperationsSet {
  read: {
    readFile: (absolutePath: string) => Promise<Buffer>;
    access: (absolutePath: string) => Promise<void>;
  };
  write: {
    writeFile: (absolutePath: string, content: string) => Promise<void>;
    mkdir: (dir: string) => Promise<void>;
  };
  edit: {
    readFile: (absolutePath: string) => Promise<Buffer>;
    writeFile: (absolutePath: string, content: string) => Promise<void>;
    access: (absolutePath: string) => Promise<void>;
  };
  ls: {
    exists: (absolutePath: string) => Promise<boolean>;
    stat: (absolutePath: string) => Promise<{ isDirectory: () => boolean }>;
    readdir: (absolutePath: string) => Promise<string[]>;
  };
}

export class CowOverlay {
  readonly workerId: string;
  readonly cwd: string;
  private readonly entries = new Map<string, OverlayEntry>();
  private readonly virtualDirs = new Set<string>();

  constructor(workerId: string, cwd: string) {
    this.workerId = workerId;
    this.cwd = path.resolve(cwd);
    this.virtualDirs.add(normalizePathKey(this.cwd));
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  getEntries(): OverlayEntry[] {
    return Array.from(this.entries.values());
  }

  getEntry(absPath: string): OverlayEntry | undefined {
    return this.entries.get(normalizePathKey(absPath));
  }

  hasFile(absPath: string): boolean {
    const entry = this.entries.get(normalizePathKey(absPath));
    return entry !== undefined && !entry.deleted;
  }

  hasDeletedFile(absPath: string): boolean {
    const entry = this.entries.get(normalizePathKey(absPath));
    return entry !== undefined && entry.deleted === true;
  }

  hasVirtualDir(absPath: string): boolean {
    return this.virtualDirs.has(normalizePathKey(absPath));
  }

  private assertInsideWorkspace(absPath: string): string {
    return canonicalizeWorkspaceTarget(this.cwd, absPath).absPath;
  }

  recordDir(dirAbs: string): void {
    const resolved = this.assertInsideWorkspace(dirAbs);
    let cur = resolved;
    while (isInsideWorkspace(this.cwd, cur)) {
      const key = normalizePathKey(cur);
      if (this.virtualDirs.has(key)) break;
      this.virtualDirs.add(key);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  async readFile(absPath: string): Promise<Buffer> {
    const resolved = path.resolve(absPath);
    const hit = this.entries.get(normalizePathKey(resolved));
    if (hit) {
      if (hit.deleted) {
        throw createEnoentError(resolved, "open");
      }
      return Buffer.from(hit.currentBuffer);
    }
    return await fs.promises.readFile(resolved);
  }

  /**
   * Checks readability on disk or existence in the CoW overlay.
   * Deliberately checks `R_OK` (never `W_OK`) so Perforce `noallwrite` read-only
   * files can be edited cleanly in memory without pre-checking out on P4 Server,
   * while still throwing `ENOENT` for non-existent paths.
   */
  async accessReadable(absPath: string): Promise<void> {
    const resolved = path.resolve(absPath);
    const hit = this.entries.get(normalizePathKey(resolved));
    if (hit) {
      if (hit.deleted) {
        throw createEnoentError(resolved, "access");
      }
      return;
    }
    await fs.promises.access(resolved, fs.constants.R_OK);
  }

  async writeFile(absPath: string, content: string): Promise<void> {
    const { absPath: canonicalAbs, relPath } = canonicalizeWorkspaceTarget(this.cwd, absPath);
    const key = normalizePathKey(canonicalAbs);

    if (content.includes("\0")) {
      throw new Error(
        `禁止通过文本工具向 "${path.basename(canonicalAbs)}" 写入包含 NUL 字节的二进制内容。`,
      );
    }

    const extBlock = checkBinaryGuard(canonicalAbs, null);
    if (extBlock) {
      throw new Error(extBlock);
    }

    const existingEntry = this.entries.get(key);
    let baseBuffer: Buffer | null;
    let baseSha256: string | null;
    let formatting: FileFormattingMeta;

    if (existingEntry) {
      baseBuffer = existingEntry.baseBuffer;
      baseSha256 = existingEntry.baseSha256;
      formatting = existingEntry.formatting;
    } else {
      try {
        baseBuffer = await fs.promises.readFile(canonicalAbs);
        const binaryReason = checkBinaryGuard(canonicalAbs, baseBuffer);
        if (binaryReason) {
          throw new Error(binaryReason);
        }
        baseSha256 = sha256Hex(baseBuffer);
        formatting = detectBufferFormatting(baseBuffer);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") {
          throw err;
        }
        baseBuffer = null;
        baseSha256 = null;
        formatting = {
          hadUtf8Bom: false,
          dominantEol: "\n",
        };
      }
    }

    this.recordDir(path.dirname(canonicalAbs));

    const currentBuffer =
      baseBuffer !== null
        ? encodeWithFormatting(content, formatting)
        : Buffer.from(content, "utf8");
    const currentSha256 = sha256Hex(currentBuffer);

    // Drop no-op edits so unchanged files are never checked out in P4/Git
    if (baseSha256 !== null && currentSha256 === baseSha256) {
      this.entries.delete(key);
      return;
    }

    this.entries.set(key, {
      key,
      absPath: canonicalAbs,
      relPath,
      workerId: this.workerId,
      baseBuffer,
      baseSha256,
      formatting,
      currentBuffer,
      currentSha256,
      deleted: false,
    });
  }

  async deleteFile(absPath: string): Promise<void> {
    const { absPath: canonicalAbs, relPath } = canonicalizeWorkspaceTarget(this.cwd, absPath);
    const key = normalizePathKey(canonicalAbs);
    const existingEntry = this.entries.get(key);

    if (existingEntry && existingEntry.baseBuffer === null) {
      this.entries.delete(key);
      return;
    }

    let baseBuffer: Buffer;
    let baseSha256: string;
    let formatting: FileFormattingMeta;

    if (existingEntry && existingEntry.baseBuffer !== null) {
      baseBuffer = existingEntry.baseBuffer;
      baseSha256 = existingEntry.baseSha256 ?? sha256Hex(baseBuffer);
      formatting = existingEntry.formatting;
    } else {
      try {
        baseBuffer = await fs.promises.readFile(canonicalAbs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          throw createEnoentError(canonicalAbs, "unlink");
        }
        throw err;
      }
      const binaryReason = checkBinaryGuard(canonicalAbs, baseBuffer);
      if (binaryReason) {
        throw new Error(binaryReason);
      }
      baseSha256 = sha256Hex(baseBuffer);
      formatting = detectBufferFormatting(baseBuffer);
    }

    this.entries.set(key, {
      key,
      absPath: canonicalAbs,
      relPath,
      workerId: this.workerId,
      baseBuffer,
      baseSha256,
      formatting,
      currentBuffer: Buffer.alloc(0),
      currentSha256: "",
      deleted: true,
    });
  }

  async moveFile(fromAbs: string, toAbs: string): Promise<void> {
    const from = canonicalizeWorkspaceTarget(this.cwd, fromAbs);
    const to = canonicalizeWorkspaceTarget(this.cwd, toAbs);
    const fromKey = normalizePathKey(from.absPath);
    const toKey = normalizePathKey(to.absPath);

    if (fromKey === toKey && path.resolve(fromAbs) === path.resolve(toAbs)) {
      return;
    }

    const buf = await this.readFile(from.absPath);
    const srcBinaryReason = checkBinaryGuard(from.absPath, buf);
    if (srcBinaryReason) {
      throw new Error(srcBinaryReason);
    }
    const dstBinaryReason = checkBinaryGuard(to.absPath, buf);
    if (dstBinaryReason) {
      throw new Error(dstBinaryReason);
    }

    const existingFrom = this.entries.get(fromKey);
    const srcFormatting = existingFrom ? existingFrom.formatting : detectBufferFormatting(buf);
    const text = decodeBufferToText(buf);

    if (fromKey === toKey) {
      await this.deleteFile(from.absPath);
      await this.writeFile(toAbs, text);
      return;
    }

    await this.writeFile(to.absPath, text);
    const toEntry = this.entries.get(toKey);
    if (toEntry && toEntry.baseBuffer === null) {
      const encoded = encodeWithFormatting(text, srcFormatting);
      toEntry.formatting = srcFormatting;
      toEntry.currentBuffer = encoded;
      toEntry.currentSha256 = sha256Hex(encoded);
    }
    await this.deleteFile(from.absPath);
  }

  createToolOperations(): OverlayToolOperationsSet {
    const readFile = (p: string) => this.readFile(p);
    const access = (p: string) => this.accessReadable(p);
    const writeFile = (p: string, content: string) => this.writeFile(p, content);
    const mkdir = async (dir: string) => {
      this.recordDir(dir);
    };

    const exists = async (absPath: string): Promise<boolean> => {
      const resolved = path.resolve(absPath);
      const key = normalizePathKey(resolved);
      const hit = this.entries.get(key);
      if (hit) return !hit.deleted;
      if (this.virtualDirs.has(key)) return true;
      try {
        await fs.promises.access(resolved, fs.constants.F_OK);
        return true;
      } catch {
        return false;
      }
    };

    const stat = async (absPath: string): Promise<{ isDirectory: () => boolean }> => {
      const resolved = path.resolve(absPath);
      const key = normalizePathKey(resolved);
      const hit = this.entries.get(key);
      if (hit) {
        if (hit.deleted) {
          throw createEnoentError(resolved, "stat");
        }
        return { isDirectory: () => false };
      }
      if (this.virtualDirs.has(key)) {
        return { isDirectory: () => true };
      }
      const st = await fs.promises.stat(resolved);
      return { isDirectory: () => st.isDirectory() };
    };

    const readdir = async (absPath: string): Promise<string[]> => {
      const resolved = path.resolve(absPath);
      const dirKey = normalizePathKey(resolved);
      const deletedNames = new Set<string>();
      for (const entry of this.entries.values()) {
        if (entry.deleted && normalizePathKey(path.dirname(entry.absPath)) === dirKey) {
          const base = path.basename(entry.absPath);
          deletedNames.add(process.platform === "win32" ? base.toLowerCase() : base);
        }
      }

      const nameMap = new Map<string, string>();
      const addName = (name: string) => {
        const key = process.platform === "win32" ? name.toLowerCase() : name;
        nameMap.set(key, name);
      };

      try {
        const diskEntries = await fs.promises.readdir(resolved);
        for (const name of diskEntries) {
          const cmpKey = process.platform === "win32" ? name.toLowerCase() : name;
          if (deletedNames.has(cmpKey)) continue;
          addName(name);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" || !this.virtualDirs.has(dirKey)) {
          throw err;
        }
      }

      for (const entry of this.entries.values()) {
        if (entry.deleted) continue;
        if (normalizePathKey(path.dirname(entry.absPath)) === dirKey) {
          addName(path.basename(entry.absPath));
        }
      }
      for (const vdir of this.virtualDirs) {
        if (vdir !== dirKey && normalizePathKey(path.dirname(vdir)) === dirKey) {
          addName(path.basename(vdir));
        }
      }

      return Array.from(nameMap.values()).sort();
    };

    return {
      read: { readFile, access },
      write: { writeFile, mkdir },
      edit: { readFile, writeFile, access },
      ls: { exists, stat, readdir },
    };
  }
}
