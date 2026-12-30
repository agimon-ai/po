// Host filesystem, path, and home directory capability interface for the Antigravity bridge.

export interface BridgeFileStat {
  isFile(): boolean;
  isDirectory(): boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface BridgeFileSystem {
  existsSync(path: string): boolean;
  lstatSync(path: string): BridgeFileStat | undefined;
  readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  readFileSync(path: string): Uint8Array;
  writeFileSync(path: string, data: string | Uint8Array, options?: { flag?: string; mode?: number }): void;
  mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  chmodSync(path: string, mode: number): void;
  renameSync(oldPath: string, newPath: string): void;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  join(...paths: string[]): string;
  homedir(): string;
}

export interface ConfigFileSystem {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8' | 'utf-8'): string;
  join(...paths: string[]): string;
  homedir(): string;
}
