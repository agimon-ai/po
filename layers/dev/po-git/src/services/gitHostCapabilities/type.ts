import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PO_HOST_RUNTIME_CONTRACT, PoHostProcessService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

export type GitHostPath = Pick<
  Path.Path,
  'dirname' | 'isAbsolute' | 'join' | 'relative' | 'resolve' | 'sep' | 'basename' | 'extname'
>;

export type GitHostRuntime = Pick<typeof PO_HOST_RUNTIME_CONTRACT.Service, 'spawnExtendedProcess'>;

export type GitHostProcess = Pick<PoHostProcessService, 'pid' | 'fileMode' | 'setFileMode'>;

/** Injected host capabilities required for local Git, Rift, and worktree state operations. */
export interface GitHostCapabilities {
  readonly fs: FileSystem;
  readonly path: GitHostPath;
  readonly hostRuntime: GitHostRuntime;
  readonly hostProcess: GitHostProcess;
}

export interface GitHostStat {
  readonly size: number;
  readonly mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface GitHostFilesystem {
  access(target: string): Promise<void>;
  chmod(target: string, mode: number): Promise<void>;
  fileMode(target: string): Promise<number | undefined>;
  link(existingPath: string, newPath: string): Promise<void>;
  lstat(target: string): Promise<GitHostStat>;
  stat(target: string): Promise<GitHostStat>;
  mkdir(target: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  readdir(target: string): Promise<string[]>;
  readTextFile(target: string, signal?: AbortSignal): Promise<string>;
  readBinaryFile(target: string, signal?: AbortSignal): Promise<Uint8Array>;
  realpath(target: string): Promise<string>;
  rename(from: string, to: string): Promise<void>;
  rm(target: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  writeFile(target: string, content: string | Uint8Array, options?: { mode?: number }): Promise<void>;
}

export interface GitExecError extends Error {
  code?: string | number;
  killed?: boolean;
  signal?: string | null;
}
