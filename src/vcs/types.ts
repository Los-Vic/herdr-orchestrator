import type { PerforceVcsConfig, VcsMode } from "../config.ts";
import type { MergedFileItem } from "../isolation/merge-engine.ts";

export interface VcsExecOptions {
  cwd?: string;
  timeout?: number;
  signal?: AbortSignal;
  input?: string;
}

export interface VcsExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type VcsExecFn = (
  command: string,
  args: string[],
  options?: VcsExecOptions,
) => Promise<VcsExecResult>;

export type DetectedVcsKind = "perforce" | "git" | "none";

export interface DetectedVcsInfo {
  kind: DetectedVcsKind;
  rootDir: string;
  clientName?: string;
  userName?: string;
}

export type VcsApplyFailureKind =
  | "exclusive_lock"
  | "auth_or_connection"
  | "changelist_error"
  | "vcs_command_error"
  | "io_error";

export interface ExclusiveLockConflict {
  file: string;
  depotFile?: string;
  lockedBy: string[];
}

export interface VcsCommitOptions {
  cwd: string;
  title?: string;
  /** Explicit target changelist number/string, or "new" / "default" */
  changelist?: string | number;
  perforceConfig?: Partial<PerforceVcsConfig>;
  signal?: AbortSignal;
}

export interface VcsCommitResult {
  ok: boolean;
  vcs: DetectedVcsKind;
  changelist?: string;
  createdChangelist?: boolean;
  modifiedFiles: string[];
  addedFiles: string[];
  deletedFiles?: string[];
  reopenedFiles: string[];
  untrackedWrittenFiles: string[];
  warnings: string[];
  failureKind?: VcsApplyFailureKind;
  errorMessage?: string;
  exclusiveLocks?: ExclusiveLockConflict[];
}

export type { VcsMode, MergedFileItem };
