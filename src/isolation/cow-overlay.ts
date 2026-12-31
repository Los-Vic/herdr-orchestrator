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

function resolveExistingAncestorRealpath(absPath: string, depth = 0): string {
  if (depth > 32) {
    const err = new Error(`Too many levels of symbolic links: ${absPath}`) as NodeJS.ErrnoException;
    err.code = "ELOOP";
    throw err;
  }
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
        realBase = fs.realpathSync(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") {
          const linkTarget = fs.readlinkSync(cur);
          const resolvedTarget = path.resolve(path.dirname(cur), linkTarget);
          realBase = resolveExistingAncestorRealpath(resolvedTarget, depth + 1);
        } else {
          throw err;
        }
      }
    } else {
      realBase = fs.realpathSync(cur);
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
  if (!isRelInside(rel)) {
    return false;
  }
  if (!fs.existsSync(cwd)) {
    return true;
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
    return this.entries.has(normalizePathKey(absPath));
  }

  hasVirtualDir(absPath: string): boolean {
    return this.virtualDirs.has(normalizePathKey(absPath));
  }

  private assertInsideWorkspace(absPath: string): string {
    const resolved = path.resolve(absPath);
    if (!isInsideWorkspace(this.cwd, resolved)) {
      throw new Error(
        `Overlay 写入越界拦截：路径 "${resolved}" 超出当前工作区根目录 "${this.cwd}"。`,
      );
    }
    return resolved;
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
    if (this.entries.has(normalizePathKey(resolved))) {
      return;
    }
    await fs.promises.access(resolved, fs.constants.R_OK);
  }

  async writeFile(absPath: string, content: string): Promise<void> {
    const resolved = this.assertInsideWorkspace(absPath);
    const key = normalizePathKey(resolved);

    if (content.includes("\0")) {
      throw new Error(
        `禁止通过文本工具向 "${path.basename(resolved)}" 写入包含 NUL 字节的二进制内容。`,
      );
    }

    const extBlock = checkBinaryGuard(resolved, null);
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
        baseBuffer = await fs.promises.readFile(resolved);
        const binaryReason = checkBinaryGuard(resolved, baseBuffer);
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

    this.recordDir(path.dirname(resolved));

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
      absPath: resolved,
      relPath: toPosixRelPath(this.cwd, resolved),
      workerId: this.workerId,
      baseBuffer,
      baseSha256,
      formatting,
      currentBuffer,
      currentSha256,
    });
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
      if (this.entries.has(key) || this.virtualDirs.has(key)) return true;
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
      if (this.entries.has(key)) {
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
      const names = new Set<string>();

      try {
        const diskEntries = await fs.promises.readdir(resolved);
        for (const name of diskEntries) names.add(name);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT" || !this.virtualDirs.has(dirKey)) {
          throw err;
        }
      }

      for (const entry of this.entries.values()) {
        if (normalizePathKey(path.dirname(entry.absPath)) === dirKey) {
          names.add(path.basename(entry.absPath));
        }
      }
      for (const vdir of this.virtualDirs) {
        if (vdir !== dirKey && normalizePathKey(path.dirname(vdir)) === dirKey) {
          names.add(path.basename(vdir));
        }
      }

      return Array.from(names).sort();
    };

    return {
      read: { readFile, access },
      write: { writeFile, mkdir },
      edit: { readFile, writeFile, access },
      ls: { exists, stat, readdir },
    };
  }
}
