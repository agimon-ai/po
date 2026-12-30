export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  cwd: string;
  signal?: AbortSignal;
  /** Stream output to the terminal instead of capturing it (pnpm install). */
  inherit?: boolean;
}

export interface ICommandRunner {
  run(command: string, args: readonly string[], options: CommandOptions): Promise<CommandResult>;
}

export interface WorktreeEntry {
  path: string;
  head?: string;
  /** Short branch name, absent for detached worktrees. */
  branch?: string;
}

export interface SparoPlan {
  profile: string;
  full: boolean;
  /** Cone folders passed to `git sparse-checkout set --cone`; empty for the full profile. */
  coneFolders: string[];
}

export interface CreateWorktreeInput {
  repoRoot: string;
  path: string;
  branch: string;
  /** Commit the new branch starts from and the profile is read from. */
  base: string;
  profile: string;
  /** Repository-relative folders added to the profile's cone and kept by `reapply`. Ignored by the full profile. */
  extraFolders?: readonly string[];
  install: boolean;
}

export interface WorktreeStatus {
  path: string;
  branch?: string;
  profile: string;
  full: boolean;
  coneFolders: string[];
  changedFiles: number;
}

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PruneStats {
  importers: string;
  packages: string;
  snapshots: string;
  /** In-cone importers that link to workspace packages outside the cone. */
  outOfConeLinks: string[];
}
