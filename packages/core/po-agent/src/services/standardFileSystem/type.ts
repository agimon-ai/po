import type { Context } from '@agimon-ai/po-contract/context';
import type { FileSystem } from '@agimon-ai/po-contract/env';

export type StandardPathLike = string | URL | Uint8Array;

export type StandardBufferEncoding =
  | 'utf8'
  | 'utf-8'
  | 'latin1'
  | 'binary'
  | 'ascii'
  | 'base64'
  | 'base64url'
  | 'hex'
  | 'utf16le'
  | 'ucs2'
  | 'ucs-2';

export interface StandardStats {
  readonly size: number;
  readonly atimeMs?: number;
  readonly atime?: Date;
  readonly mtimeMs: number;
  readonly mtime: Date;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isBlockDevice(): boolean;
  isCharacterDevice(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
}

export interface StandardDirent {
  readonly name: string;
  readonly parentPath: string;
  readonly path: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isBlockDevice(): boolean;
  isCharacterDevice(): boolean;
  isFIFO(): boolean;
  isSocket(): boolean;
}

export interface StandardReadFileOptions {
  readonly encoding?: StandardBufferEncoding | null;
  readonly flag?: string;
  readonly signal?: AbortSignal;
}

export interface StandardWriteFileOptions {
  readonly flush?: boolean;
  readonly encoding?: StandardBufferEncoding | null;
  readonly flag?: string;
  readonly mode?: number;
  readonly signal?: AbortSignal;
}

export interface StandardReaddirOptions {
  readonly encoding?: StandardBufferEncoding | 'buffer' | null;
  readonly withFileTypes?: boolean;
  readonly recursive?: boolean;
}

export interface StandardMkdirOptions {
  readonly recursive?: boolean;
  readonly mode?: number;
}

export interface StandardRmOptions {
  readonly maxRetries?: number;
  readonly retryDelay?: number;
  readonly recursive?: boolean;
  readonly force?: boolean;
}

export interface StandardFsConstants {
  readonly F_OK: 0;
  readonly R_OK: 4;
  readonly W_OK: 2;
  readonly X_OK: 1;
  readonly COPYFILE_EXCL: 1;
  readonly COPYFILE_FICLONE: 2;
  readonly COPYFILE_FICLONE_FORCE: 4;
}

export interface StandardFileSystemOptions {
  readonly cwd?: string;
  readonly resolvePath?: (cwd: string, target: string) => string;
}

export interface StandardFileSystem {
  readonly constants: StandardFsConstants;
  readFile(
    path: StandardPathLike,
    options?: StandardBufferEncoding | StandardReadFileOptions | null,
  ): Promise<string | Uint8Array>;
  writeFile(
    path: StandardPathLike,
    data: string | ArrayBufferView,
    options?: StandardBufferEncoding | StandardWriteFileOptions | null,
  ): Promise<void>;
  appendFile(
    path: StandardPathLike,
    data: string | ArrayBufferView,
    options?: StandardBufferEncoding | StandardWriteFileOptions | null,
  ): Promise<void>;
  readdir(
    path: StandardPathLike,
    options?: StandardBufferEncoding | 'buffer' | StandardReaddirOptions | null,
  ): Promise<string[] | StandardDirent[]>;
  stat(path: StandardPathLike): Promise<StandardStats>;
  lstat(path: StandardPathLike): Promise<StandardStats>;
  mkdir(path: StandardPathLike, options?: StandardMkdirOptions | number | null): Promise<string | undefined>;
  rm(path: StandardPathLike, options?: StandardRmOptions): Promise<void>;
  utimes(path: StandardPathLike, atime: Date | number | string, mtime: Date | number | string): Promise<void>;
  unlink(path: StandardPathLike): Promise<void>;
  rename(from: StandardPathLike, to: StandardPathLike): Promise<void>;
  copyFile(from: StandardPathLike, to: StandardPathLike, mode?: number): Promise<void>;
  realpath(path: StandardPathLike): Promise<string>;
  access(path: StandardPathLike, mode?: number): Promise<void>;
}

export type CreateStandardFileSystem = (
  fs: FileSystem,
  context: Context,
  options?: StandardFileSystemOptions,
) => StandardFileSystem;
