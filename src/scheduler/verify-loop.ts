export interface VerifyCommandResult {
  command: string;
  code: number;
  output: string;
  durationMs: number;
}

export interface VerifyCommandFailure {
  command: string;
  code: number;
  truncatedOutput: string;
}

export interface VerifyLoopOptions {
  commands: readonly string[];
  maxRepairTurns?: number;
  signal?: AbortSignal;
  onStatusUpdate?: (message: string) => void;
  execCommand: (
    command: string,
    signal?: AbortSignal,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  runRepairAttempt?: (
    attempt: number,
    failure: VerifyCommandFailure,
  ) => Promise<{ repaired: boolean; summary?: string }>;
}

export interface VerifyLoopResult {
  passed: boolean;
  attempts: number;
  repairTurnsUsed: number;
  results: VerifyCommandResult[];
  repairSummaries: string[];
  failedCommand?: string;
  failureOutput?: string;
}

const MAX_FAILURE_OUTPUT_CHARS = 6000;

export function truncateVerifyOutput(stdout: string, stderr: string): string {
  const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
  if (!combined) return "(no output)";
  if (combined.length <= MAX_FAILURE_OUTPUT_CHARS) return combined;
  const head = combined.slice(0, 1500);
  const tail = combined.slice(-4200);
  return `${head}\n\n... [truncated ${combined.length - 5700} chars] ...\n\n${tail}`;
}

export function buildVerifyRepairPrompt(
  attempt: number,
  maxRepairTurns: number,
  failure: VerifyCommandFailure,
  modifiedFilesHint?: readonly string[],
): string {
  const filesLine =
    modifiedFilesHint && modifiedFilesHint.length > 0
      ? `本批次已修改文件：${modifiedFilesHint.join(", ")}\n\n`
      : "";
  return (
    `验证门禁失败（自动修复第 ${attempt}/${maxRepairTurns} 轮）：\n` +
    `失败命令：\`${failure.command}\` (exit code ${failure.code})\n\n` +
    filesLine +
    `错误输出：\n\`\`\`text\n${failure.truncatedOutput}\n\`\`\`\n\n` +
    `请使用 \`read\` / \`edit\` / \`write\` 精准修复上述编译或检查错误，完成后调用 \`herdr_report\` 汇报修复内容；` +
    `若属于外部环境缺失或需求阻塞无法自动修复，请以 \`status: "blocked"\` 调用 \`herdr_report\`。`
  );
}

export async function runVerifyAndRepairLoop(
  options: VerifyLoopOptions,
): Promise<VerifyLoopResult> {
  const commands = options.commands.map((c) => c.trim()).filter(Boolean);
  if (commands.length === 0) {
    return {
      passed: true,
      attempts: 0,
      repairTurnsUsed: 0,
      results: [],
      repairSummaries: [],
    };
  }

  const maxRepairTurns = Math.max(0, Math.floor(options.maxRepairTurns ?? 2));
  const repairSummaries: string[] = [];
  let repairTurnsUsed = 0;

  for (let round = 0; round <= maxRepairTurns; round++) {
    if (options.signal?.aborted) {
      throw new Error("aborted");
    }

    const roundResults: VerifyCommandResult[] = [];
    let roundFailure: VerifyCommandFailure | null = null;

    for (const cmd of commands) {
      options.onStatusUpdate?.(
        round === 0
          ? `Running verify: ${cmd}`
          : `Re-verifying (after repair #${round}): ${cmd}`,
      );
      const t0 = Date.now();
      const res = await options.execCommand(cmd, options.signal);
      const durationMs = Date.now() - t0;
      const truncated = truncateVerifyOutput(res.stdout, res.stderr);

      roundResults.push({
        command: cmd,
        code: res.code,
        output: truncated,
        durationMs,
      });

      if (res.code !== 0) {
        roundFailure = {
          command: cmd,
          code: res.code,
          truncatedOutput: truncated,
        };
        break;
      }
    }

    if (!roundFailure) {
      return {
        passed: true,
        attempts: round + 1,
        repairTurnsUsed,
        results: roundResults,
        repairSummaries,
      };
    }

    if (round >= maxRepairTurns || !options.runRepairAttempt) {
      return {
        passed: false,
        attempts: round + 1,
        repairTurnsUsed,
        results: roundResults,
        repairSummaries,
        failedCommand: roundFailure.command,
        failureOutput: roundFailure.truncatedOutput,
      };
    }

    const nextAttempt = round + 1;
    options.onStatusUpdate?.(
      `Verify failed (${roundFailure.command}); running auto-repair #${nextAttempt}/${maxRepairTurns}...`,
    );

    const repairRes = await options.runRepairAttempt(nextAttempt, roundFailure);
    repairTurnsUsed += 1;
    if (repairRes.summary) {
      repairSummaries.push(repairRes.summary);
    }
    if (!repairRes.repaired) {
      return {
        passed: false,
        attempts: round + 1,
        repairTurnsUsed,
        results: roundResults,
        repairSummaries,
        failedCommand: roundFailure.command,
        failureOutput: roundFailure.truncatedOutput,
      };
    }
  }

  return {
    passed: false,
    attempts: maxRepairTurns + 1,
    repairTurnsUsed,
    results: [],
    repairSummaries,
  };
}
