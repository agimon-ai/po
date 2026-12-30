import type { FileSystem } from '@agimon-ai/po-core/platform';

type FileInfo = Extract<Awaited<ReturnType<FileSystem['fileInfo']>>, { ok: true }>['value'];

/** Background file operations bound to one admitted filesystem. */
export interface IosFiles {
  readonly exists: (path: string) => Promise<boolean>;
  readonly readText: (path: string) => Promise<string>;
  readonly readBinary: (path: string) => Promise<Uint8Array>;
  readonly writeText: (path: string, text: string) => Promise<void>;
  readonly createDir: (path: string) => Promise<void>;
  readonly listDir: (path: string) => Promise<FileInfo[]>;
  readonly fileInfo: (path: string) => Promise<FileInfo>;
  readonly remove: (path: string) => Promise<void>;
}
