import fs from "node:fs";
import {
  type CowOverlay,
  type FileFormattingMeta,
  type OverlayEntry,
  decodeBufferToText,
  detectBufferFormatting,
  encodeWithFormatting,
  sha256Hex,
} from "./cow-overlay.ts";

export interface EditHunk {
  baseStart: number;
  baseEnd: number;
  newLines: string[];
}

export interface ConflictHunk {
  /** 1-indexed start line in the base file */
  baseStartLine: number;
  /** 1-indexed inclusive end line in the base file */
  baseEndLine: number;
  oursWorker: string;
  theirsWorker: string;
  baseLines: string[];
  oursLines: string[];
  theirsLines: string[];
}

export interface FileMergeConflict {
  absPath: string;
  relPath: string;
  kind: "content" | "add_add" | "modify_delete";
  workers: string[];
  hunks: ConflictHunk[];
  conflictPreview: string;
}

export interface MergedFileItem {
  absPath: string;
  relPath: string;
  isNewFile: boolean;
  isDeleted?: boolean;
  baseBuffer: Buffer | null;
  baseSha256: string | null;
  mergedBuffer: Buffer;
  mergedSha256: string;
  formatting: FileFormattingMeta;
  workers: string[];
  autoMergedMultiWriter: boolean;
}

export interface MergeOverlaysResult {
  ok: boolean;
  mergedFiles: MergedFileItem[];
  conflicts: FileMergeConflict[];
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Myers O((N+M)D) shortest edit script on a bounded slice, returning edit hunks
 * relative to `aOffset`. Falls back to a single replacement hunk if `(lenA + lenB)`
 * exceeds `maxGraphSize` so adversarial huge rewrites stay O(1) bounded.
 */
function myersWindowHunks(
  a: readonly string[],
  aStart: number,
  aEnd: number,
  b: readonly string[],
  bStart: number,
  bEnd: number,
): EditHunk[] {
  // Trim common prefix & suffix inside window
  while (aStart < aEnd && bStart < bEnd && a[aStart] === b[bStart]) {
    aStart++;
    bStart++;
  }
  while (aEnd > aStart && bEnd > bStart && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const n = aEnd - aStart;
  const m = bEnd - bStart;
  if (n === 0 && m === 0) return [];
  if (n === 0) {
    return [{ baseStart: aStart, baseEnd: aStart, newLines: b.slice(bStart, bEnd) }];
  }
  if (m === 0) {
    return [{ baseStart: aStart, baseEnd: aEnd, newLines: [] }];
  }

  const maxD = n + m;
  if (maxD > 4000) {
    return splitByUniqueAnchorsOrReplace(a, aStart, aEnd, b, bStart, bEnd);
  }

  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const kIdx = offset + k;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
        x = v[kIdx + 1];
      } else {
        x = v[kIdx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[aStart + x] === b[bStart + y]) {
        x++;
        y++;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    return [{ baseStart: aStart, baseEnd: aEnd, newLines: b.slice(bStart, bEnd) }];
  }

  // Backtrack matched diagonal points
  const matches: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d];
    const k = x - y;
    const kIdx = offset + k;
    let prevK: number;
    if (k === -d || (k !== d && prevV[kIdx - 1] < prevV[kIdx + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      matches.push([aStart + x, bStart + y]);
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    matches.push([aStart + x, bStart + y]);
  }
  matches.reverse();

  const hunks: EditHunk[] = [];
  let curA = aStart;
  let curB = bStart;
  for (const [mx, my] of matches) {
    if (curA < mx || curB < my) {
      hunks.push({
        baseStart: curA,
        baseEnd: mx,
        newLines: b.slice(curB, my),
      });
    }
    curA = mx + 1;
    curB = my + 1;
  }
  if (curA < aEnd || curB < bEnd) {
    hunks.push({
      baseStart: curA,
      baseEnd: aEnd,
      newLines: b.slice(curB, bEnd),
    });
  }
  return hunks;
}

/**
 * Patience-style unique-line anchor decomposition for very large files (>4000 changed lines).
 */
function splitByUniqueAnchorsOrReplace(
  a: readonly string[],
  aStart: number,
  aEnd: number,
  b: readonly string[],
  bStart: number,
  bEnd: number,
): EditHunk[] {
  const aPos = new Map<string, number>();
  for (let i = aStart; i < aEnd; i++) {
    const line = a[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    aPos.set(line, aPos.has(line) ? -1 : i);
  }
  const bPos = new Map<string, number>();
  for (let j = bStart; j < bEnd; j++) {
    const line = b[j];
    if (!aPos.has(line) || aPos.get(line) === -1) continue;
    bPos.set(line, bPos.has(line) ? -1 : j);
  }

  const pairs: Array<[number, number]> = [];
  for (const [line, j] of bPos.entries()) {
    if (j === -1) continue;
    const i = aPos.get(line);
    if (i !== undefined && i >= 0) {
      pairs.push([i, j]);
    }
  }
  pairs.sort((p1, p2) => p1[0] - p2[0]);

  if (pairs.length === 0) {
    return [{ baseStart: aStart, baseEnd: aEnd, newLines: b.slice(bStart, bEnd) }];
  }

  // LIS on b-index
  const tails: number[] = [];
  const prevIdx = new Int32Array(pairs.length).fill(-1);
  for (let k = 0; k < pairs.length; k++) {
    const bj = pairs[k][1];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]][1] < bj) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prevIdx[k] = tails[lo - 1];
    tails[lo] = k;
  }

  const anchors: Array<[number, number]> = [];
  let cur = tails[tails.length - 1];
  while (cur >= 0) {
    anchors.push(pairs[cur]);
    cur = prevIdx[cur];
  }
  anchors.reverse();

  const out: EditHunk[] = [];
  let ca = aStart;
  let cb = bStart;
  for (const [ai, bj] of anchors) {
    if (ca < ai || cb < bj) {
      if ((ai - ca) + (bj - cb) <= 4000) {
        out.push(...myersWindowHunks(a, ca, ai, b, cb, bj));
      } else {
        out.push({ baseStart: ca, baseEnd: ai, newLines: b.slice(cb, bj) });
      }
    }
    ca = ai + 1;
    cb = bj + 1;
  }
  if (ca < aEnd || cb < bEnd) {
    if ((aEnd - ca) + (bEnd - cb) <= 4000) {
      out.push(...myersWindowHunks(a, ca, aEnd, b, cb, bEnd));
    } else {
      out.push({ baseStart: ca, baseEnd: aEnd, newLines: b.slice(cb, bEnd) });
    }
  }
  return out;
}

export function computeEditHunks(baseLines: readonly string[], targetLines: readonly string[]): EditHunk[] {
  return myersWindowHunks(baseLines, 0, baseLines.length, targetLines, 0, targetLines.length);
}

function hunksOverlap(a: EditHunk, b: EditHunk): boolean {
  const aIns = a.baseStart === a.baseEnd;
  const bIns = b.baseStart === b.baseEnd;
  if (aIns && bIns) {
    return a.baseStart === b.baseStart;
  }
  if (aIns) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (bIns) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return Math.max(a.baseStart, b.baseStart) < Math.min(a.baseEnd, b.baseEnd);
}

function hunkTouchesRegion(h: EditHunk, regionStart: number, regionEnd: number): boolean {
  const hIns = h.baseStart === h.baseEnd;
  if (regionStart === regionEnd) {
    return hIns ? h.baseStart === regionStart : h.baseStart <= regionStart && h.baseEnd >= regionStart;
  }
  if (hIns) {
    return h.baseStart >= regionStart && h.baseStart <= regionEnd;
  }
  return Math.max(h.baseStart, regionStart) < Math.min(h.baseEnd, regionEnd);
}

function applyHunksToRegion(
  baseLines: readonly string[],
  regionStart: number,
  regionEnd: number,
  hunks: readonly EditHunk[],
): string[] {
  const out: string[] = [];
  let cursor = regionStart;
  for (const h of hunks) {
    for (let k = cursor; k < h.baseStart; k++) {
      out.push(baseLines[k]);
    }
    out.push(...h.newLines);
    cursor = h.baseEnd;
  }
  for (let k = cursor; k < regionEnd; k++) {
    out.push(baseLines[k]);
  }
  return out;
}

export interface ThreeWayTextResult {
  ok: boolean;
  mergedText: string;
  conflicts: ConflictHunk[];
}

export function mergeThreeWayText(
  baseText: string,
  oursText: string,
  theirsText: string,
  oursLabel: string,
  theirsLabel: string,
): ThreeWayTextResult {
  if (oursText === theirsText) {
    return { ok: true, mergedText: oursText, conflicts: [] };
  }
  if (oursText === baseText) {
    return { ok: true, mergedText: theirsText, conflicts: [] };
  }
  if (theirsText === baseText) {
    return { ok: true, mergedText: oursText, conflicts: [] };
  }

  const baseLines = baseText.split("\n");
  const oursLines = oursText.split("\n");
  const theirsLines = theirsText.split("\n");

  const hunksA = computeEditHunks(baseLines, oursLines);
  const hunksB = computeEditHunks(baseLines, theirsLines);

  const mergedLines: string[] = [];
  const conflicts: ConflictHunk[] = [];
  let cursor = 0;
  let i = 0;
  let j = 0;

  while (i < hunksA.length || j < hunksB.length) {
    if (j >= hunksB.length) {
      const ha = hunksA[i++];
      for (let k = cursor; k < ha.baseStart; k++) mergedLines.push(baseLines[k]);
      mergedLines.push(...ha.newLines);
      cursor = ha.baseEnd;
      continue;
    }
    if (i >= hunksA.length) {
      const hb = hunksB[j++];
      for (let k = cursor; k < hb.baseStart; k++) mergedLines.push(baseLines[k]);
      mergedLines.push(...hb.newLines);
      cursor = hb.baseEnd;
      continue;
    }

    const ha = hunksA[i];
    const hb = hunksB[j];

    if (!hunksOverlap(ha, hb)) {
      const pickA =
        ha.baseStart < hb.baseStart ||
        (ha.baseStart === hb.baseStart && ha.baseEnd <= hb.baseStart);
      const chosen = pickA ? hunksA[i++] : hunksB[j++];
      for (let k = cursor; k < chosen.baseStart; k++) mergedLines.push(baseLines[k]);
      mergedLines.push(...chosen.newLines);
      cursor = chosen.baseEnd;
      continue;
    }

    // Connected component of overlapping hunks
    let regionStart = Math.min(ha.baseStart, hb.baseStart);
    let regionEnd = Math.max(ha.baseEnd, hb.baseEnd);
    let iEnd = i + 1;
    let jEnd = j + 1;

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (iEnd < hunksA.length && hunkTouchesRegion(hunksA[iEnd], regionStart, regionEnd)) {
        regionStart = Math.min(regionStart, hunksA[iEnd].baseStart);
        regionEnd = Math.max(regionEnd, hunksA[iEnd].baseEnd);
        iEnd++;
        expanded = true;
      }
      while (jEnd < hunksB.length && hunkTouchesRegion(hunksB[jEnd], regionStart, regionEnd)) {
        regionStart = Math.min(regionStart, hunksB[jEnd].baseStart);
        regionEnd = Math.max(regionEnd, hunksB[jEnd].baseEnd);
        jEnd++;
        expanded = true;
      }
    }

    for (let k = cursor; k < regionStart; k++) {
      mergedLines.push(baseLines[k]);
    }

    const oursSlice = applyHunksToRegion(baseLines, regionStart, regionEnd, hunksA.slice(i, iEnd));
    const theirsSlice = applyHunksToRegion(
      baseLines,
      regionStart,
      regionEnd,
      hunksB.slice(j, jEnd),
    );

    if (arraysEqual(oursSlice, theirsSlice)) {
      mergedLines.push(...oursSlice);
    } else {
      const baseSlice = baseLines.slice(regionStart, regionEnd);
      conflicts.push({
        baseStartLine: regionStart + 1,
        baseEndLine: Math.max(regionStart + 1, regionEnd),
        oursWorker: oursLabel,
        theirsWorker: theirsLabel,
        baseLines: baseSlice,
        oursLines: oursSlice,
        theirsLines: theirsSlice,
      });
      mergedLines.push(`<<<<<<< ${oursLabel}`);
      mergedLines.push(...oursSlice);
      mergedLines.push("||||||| base");
      mergedLines.push(...baseSlice);
      mergedLines.push("=======");
      mergedLines.push(...theirsSlice);
      mergedLines.push(`>>>>>>> ${theirsLabel}`);
    }

    cursor = regionEnd;
    i = iEnd;
    j = jEnd;
  }

  for (let k = cursor; k < baseLines.length; k++) {
    mergedLines.push(baseLines[k]);
  }

  return {
    ok: conflicts.length === 0,
    mergedText: mergedLines.join("\n"),
    conflicts,
  };
}

/**
 * Compresses oversized conflict previews by extracting only `<<<<<<< ... >>>>>>>`
 * conflict blocks with surrounding context lines, bounded by `maxChars`.
 */
export function extractConflictExcerpt(
  mergedText: string,
  contextLines = 5,
  maxChars = 4000,
): string {
  if (mergedText.length <= 2000 && mergedText.length <= maxChars) {
    return mergedText;
  }

  const lines = mergedText.split("\n");
  const blocks: Array<[number, number]> = [];
  let inBlock = false;
  let blockStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inBlock && line.startsWith("<<<<<<< ")) {
      inBlock = true;
      blockStart = i;
    } else if (inBlock && line.startsWith(">>>>>>> ")) {
      const start = Math.max(0, blockStart - contextLines);
      const end = Math.min(lines.length - 1, i + contextLines);
      if (blocks.length > 0 && start <= blocks[blocks.length - 1][1] + 1) {
        blocks[blocks.length - 1][1] = Math.max(blocks[blocks.length - 1][1], end);
      } else {
        blocks.push([start, end]);
      }
      inBlock = false;
      blockStart = -1;
    }
  }

  if (inBlock && blockStart >= 0) {
    const start = Math.max(0, blockStart - contextLines);
    const end = lines.length - 1;
    if (blocks.length > 0 && start <= blocks[blocks.length - 1][1] + 1) {
      blocks[blocks.length - 1][1] = Math.max(blocks[blocks.length - 1][1], end);
    } else {
      blocks.push([start, end]);
    }
  }

  if (blocks.length === 0) {
    return mergedText.length <= maxChars
      ? mergedText
      : `${mergedText.slice(0, Math.max(0, maxChars - 16))}\n... (truncated)`;
  }

  const excerpts = blocks.map(([s, e]) => lines.slice(s, e + 1).join("\n"));
  const joined = excerpts.join("\n...\n");
  if (joined.length <= maxChars) {
    return joined;
  }

  // If a single excerpt exceeds maxChars, preserve opening & closing conflict markers when possible
  const suffix = "\n... (truncated)";
  const lastMarkerIdx = joined.lastIndexOf(">>>>>>> ");
  if (lastMarkerIdx >= 0) {
    const lineEnd = joined.indexOf("\n", lastMarkerIdx);
    const closingLine = joined.slice(lastMarkerIdx, lineEnd >= 0 ? lineEnd : joined.length);
    const tail = `\n...\n${closingLine}`;
    const headBudget = maxChars - tail.length;
    if (headBudget > 32) {
      return `${joined.slice(0, headBudget)}${tail}`;
    }
  }
  return `${joined.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

/**
 * Reconciles CoW overlays from 1..N workers (plus any concurrent external workspace drift)
 * without touching disk.
 */
export async function mergeWorkerOverlays(
  overlays: readonly CowOverlay[],
): Promise<MergeOverlaysResult> {
  const grouped = new Map<string, OverlayEntry[]>();
  for (const ov of overlays) {
    for (const entry of ov.getEntries()) {
      const list = grouped.get(entry.key) ?? [];
      list.push(entry);
      grouped.set(entry.key, list);
    }
  }

  const mergedFiles: MergedFileItem[] = [];
  const conflicts: FileMergeConflict[] = [];

  for (const entries of grouped.values()) {
    const first = entries[0];
    const absPath = first.absPath;
    const relPath = first.relPath;
    const workers = entries.map((e) => e.workerId);

    // Check current disk state to detect external edits made while workers were running
    let diskBuffer: Buffer | null = null;
    try {
      diskBuffer = await fs.promises.readFile(absPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
      diskBuffer = null;
    }
    const diskSha256 = diskBuffer ? sha256Hex(diskBuffer) : null;

    const allDeleted = entries.every((e) => e.deleted === true);
    const someDeleted = entries.some((e) => e.deleted === true);

    // Case 0a: All workers deleted this file
    if (allDeleted) {
      if (diskBuffer === null) {
        continue;
      }
      if (diskSha256 !== first.baseSha256) {
        const baseText = first.baseBuffer ? decodeBufferToText(first.baseBuffer) : "";
        const diskText = decodeBufferToText(diskBuffer);
        const baseLines = baseText.split("\n");
        const diskLines = diskText.split("\n");
        const rawPreview =
          `<<<<<<< workspace(modified)\n${diskText}\n=======\n>>>>>>> ${workers.join("+")}`;
        conflicts.push({
          absPath,
          relPath,
          kind: "modify_delete",
          workers,
          hunks: [
            {
              baseStartLine: 1,
              baseEndLine: Math.max(1, baseLines.length),
              oursWorker: "workspace(modified)",
              theirsWorker: workers.join("+"),
              baseLines,
              oursLines: diskLines,
              theirsLines: [],
            },
          ],
          conflictPreview:
            rawPreview.length > 2000 ? extractConflictExcerpt(rawPreview) : rawPreview,
        });
        continue;
      }
      mergedFiles.push({
        absPath,
        relPath,
        isNewFile: false,
        isDeleted: true,
        baseBuffer: diskBuffer,
        baseSha256: diskSha256,
        mergedBuffer: Buffer.alloc(0),
        mergedSha256: "",
        formatting: first.formatting,
        workers,
        autoMergedMultiWriter: entries.length > 1,
      });
      continue;
    }

    // Case 0b: Mixed delete and modify across multiple workers
    if (someDeleted) {
      const deleters = entries.filter((e) => e.deleted === true);
      const modifiers = entries.filter((e) => !e.deleted);
      const delLabel = `${deleters.map((e) => e.workerId).join("+")}(deleted)`;
      const modLabel = modifiers.map((e) => e.workerId).join("+");
      const baseEntry = entries.find((e) => e.baseBuffer !== null) ?? first;
      const baseText = baseEntry.baseBuffer ? decodeBufferToText(baseEntry.baseBuffer) : "";
      const modText = decodeBufferToText(modifiers[0].currentBuffer);
      const baseLines = baseText.split("\n");
      const rawPreview = `<<<<<<< ${delLabel}\n=======\n${modText}\n>>>>>>> ${modLabel}`;
      conflicts.push({
        absPath,
        relPath,
        kind: "modify_delete",
        workers,
        hunks: [
          {
            baseStartLine: 1,
            baseEndLine: Math.max(1, baseLines.length),
            oursWorker: delLabel,
            theirsWorker: modLabel,
            baseLines,
            oursLines: [],
            theirsLines: modText.split("\n"),
          },
        ],
        conflictPreview:
          rawPreview.length > 2000 ? extractConflictExcerpt(rawPreview) : rawPreview,
      });
      continue;
    }

    // Case 1: New file created by worker(s) (`baseBuffer === null`)
    if (first.baseBuffer === null) {
      let accBuf = first.currentBuffer;
      let accLabel = first.workerId;
      const allHunks: ConflictHunk[] = [];
      let conflictPreview = "";

      if (diskBuffer !== null && diskSha256 !== first.currentSha256) {
        const diskText = decodeBufferToText(diskBuffer);
        const firstText = decodeBufferToText(first.currentBuffer);
        allHunks.push({
          baseStartLine: 1,
          baseEndLine: 1,
          oursWorker: "workspace(external)",
          theirsWorker: first.workerId,
          baseLines: [],
          oursLines: diskText.split("\n"),
          theirsLines: firstText.split("\n"),
        });
        conflictPreview =
          `<<<<<<< workspace(external)\n${diskText}\n=======\n${firstText}\n>>>>>>> ${first.workerId}`;
      }

      for (let idx = 1; idx < entries.length; idx++) {
        const next = entries[idx];
        if (!accBuf.equals(next.currentBuffer)) {
          const oursText = decodeBufferToText(accBuf);
          const theirsText = decodeBufferToText(next.currentBuffer);
          allHunks.push({
            baseStartLine: 1,
            baseEndLine: 1,
            oursWorker: accLabel,
            theirsWorker: next.workerId,
            baseLines: [],
            oursLines: oursText.split("\n"),
            theirsLines: theirsText.split("\n"),
          });
          const previewBlock =
            `<<<<<<< ${accLabel}\n${oursText}\n=======\n${theirsText}\n>>>>>>> ${next.workerId}`;
          conflictPreview = conflictPreview
            ? `${conflictPreview}\n\n${previewBlock}`
            : previewBlock;
        }
        accLabel = `${accLabel}+${next.workerId}`;
      }

      if (allHunks.length > 0) {
        conflicts.push({
          absPath,
          relPath,
          kind: "add_add",
          workers,
          hunks: allHunks,
          conflictPreview:
            conflictPreview.length > 2000
              ? extractConflictExcerpt(conflictPreview)
              : conflictPreview,
        });
        continue;
      }

      mergedFiles.push({
        absPath,
        relPath,
        isNewFile: diskBuffer === null,
        baseBuffer: diskBuffer,
        baseSha256: diskSha256,
        mergedBuffer: accBuf,
        mergedSha256: sha256Hex(accBuf),
        formatting: first.formatting,
        workers,
        autoMergedMultiWriter: entries.length > 1,
      });
      continue;
    }

    // Case 2: Existing file modified by 1..N workers
    const baseText = decodeBufferToText(first.baseBuffer);
    if (diskBuffer === null) {
      const theirsText = decodeBufferToText(first.currentBuffer);
      const baseLines = baseText.split("\n");
      const theirsLines = theirsText.split("\n");
      const rawPreview =
        `<<<<<<< workspace(deleted)\n=======\n${theirsText}\n>>>>>>> ${workers.join("+")}`;
      conflicts.push({
        absPath,
        relPath,
        kind: "modify_delete",
        workers,
        hunks: [
          {
            baseStartLine: 1,
            baseEndLine: Math.max(1, baseLines.length),
            oursWorker: "workspace(deleted)",
            theirsWorker: workers.join("+"),
            baseLines,
            oursLines: [],
            theirsLines,
          },
        ],
        conflictPreview:
          rawPreview.length > 2000 ? extractConflictExcerpt(rawPreview) : rawPreview,
      });
      continue;
    }
    const formatting = detectBufferFormatting(diskBuffer);

    // Single worker with zero external disk drift -> exact buffer fast path
    if (entries.length === 1 && diskSha256 === first.baseSha256) {
      mergedFiles.push({
        absPath,
        relPath,
        isNewFile: false,
        baseBuffer: diskBuffer,
        baseSha256: diskSha256,
        mergedBuffer: first.currentBuffer,
        mergedSha256: first.currentSha256,
        formatting,
        workers,
        autoMergedMultiWriter: false,
      });
      continue;
    }

    let accText: string;
    let accLabel: string;
    let startIdx: number;

    if (diskBuffer !== null && diskSha256 !== first.baseSha256) {
      accText = decodeBufferToText(diskBuffer);
      accLabel = "workspace(external)";
      startIdx = 0;
    } else {
      accText = decodeBufferToText(first.currentBuffer);
      accLabel = first.workerId;
      startIdx = 1;
    }

    const fileConflicts: ConflictHunk[] = [];
    for (let idx = startIdx; idx < entries.length; idx++) {
      const next = entries[idx];
      const nextBase = next.baseBuffer ? decodeBufferToText(next.baseBuffer) : baseText;
      const nextText = decodeBufferToText(next.currentBuffer);
      const res = mergeThreeWayText(nextBase, accText, nextText, accLabel, next.workerId);
      accText = res.mergedText;
      accLabel = `${accLabel}+${next.workerId}`;
      if (!res.ok) {
        fileConflicts.push(...res.conflicts);
        break;
      }
    }

    if (fileConflicts.length > 0) {
      conflicts.push({
        absPath,
        relPath,
        kind: "content",
        workers,
        hunks: fileConflicts,
        conflictPreview: accText.length > 2000 ? extractConflictExcerpt(accText) : accText,
      });
      continue;
    }

    const mergedBuffer = encodeWithFormatting(accText, formatting);
    const mergedSha256 = sha256Hex(mergedBuffer);
    if (diskSha256 && mergedSha256 === diskSha256) {
      continue;
    }

    mergedFiles.push({
      absPath,
      relPath,
      isNewFile: diskBuffer === null,
      baseBuffer: diskBuffer,
      baseSha256: diskSha256,
      mergedBuffer,
      mergedSha256,
      formatting,
      workers,
      autoMergedMultiWriter: true,
    });
  }

  return {
    ok: conflicts.length === 0,
    mergedFiles,
    conflicts,
  };
}

export function formatConflictSummary(conflicts: readonly FileMergeConflict[]): string {
  const lines: string[] = [`检测到 ${conflicts.length} 个文件存在并发三方合并冲突（未修改磁盘文件）：`];
  for (const c of conflicts) {
    const hunkDesc = c.hunks
      .map(
        (h) =>
          `L${h.baseStartLine}-${h.baseEndLine} (${h.oursWorker} vs ${h.theirsWorker})`,
      )
      .join(", ");
    lines.push(`- ${c.relPath} [${c.kind}]: ${hunkDesc}`);
  }
  return lines.join("\n");
}
