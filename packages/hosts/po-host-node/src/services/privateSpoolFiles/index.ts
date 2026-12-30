import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { PoPrivateSpoolFiles } from '@agimon-ai/po-contract';

const OWNER_ONLY_DIR = 0o700;
const OWNER_ONLY_FILE = 0o600;

/** Owner-only synchronous spool storage for durable local voice turns and whisper adapter preflight/output reads. */
export const nodePrivateSpoolFiles: PoPrivateSpoolFiles = {
  join(...segments: readonly string[]): string {
    return path.join(...segments);
  },

  parseName(filePath: string): string {
    return path.parse(filePath).name;
  },

  exists(filePath: string): boolean {
    return fs.existsSync(filePath);
  },

  ensurePrivateDirectory(directory: string): void {
    fs.mkdirSync(directory, { recursive: true, mode: OWNER_ONLY_DIR });
    fs.chmodSync(directory, OWNER_ONLY_DIR);
  },

  createPrivateTempDirectory(prefix: string, rootDirectory?: string): string {
    const base = rootDirectory ?? os.tmpdir();
    const created = fs.mkdtempSync(path.join(base, prefix));
    fs.chmodSync(created, OWNER_ONLY_DIR);
    return created;
  },

  listSubdirectories(rootDirectory: string): readonly string[] {
    if (!fs.existsSync(rootDirectory)) return [];
    const directories: string[] = [];
    for (const entry of fs.readdirSync(rootDirectory, { withFileTypes: true })) {
      if (entry.isDirectory()) directories.push(entry.name);
    }
    return directories;
  },

  readUtf8(filePath: string): string {
    return fs.readFileSync(filePath, 'utf8');
  },

  readBytes(filePath: string): Uint8Array {
    return fs.readFileSync(filePath);
  },

  statFile(filePath: string): { readonly size: number; readonly isFile: boolean } {
    const stats = fs.statSync(filePath);
    return { size: stats.size, isFile: stats.isFile() };
  },

  truncate(filePath: string, length: number): void {
    fs.truncateSync(filePath, length);
  },

  chmodPrivateDirectory(directory: string): void {
    fs.chmodSync(directory, OWNER_ONLY_DIR);
  },

  chmodPrivateFile(filePath: string): void {
    fs.chmodSync(filePath, OWNER_ONLY_FILE);
  },

  writePrivateFile(filePath: string, contents: string | Uint8Array): void {
    fs.writeFileSync(filePath, contents, { mode: OWNER_ONLY_FILE });
    fs.chmodSync(filePath, OWNER_ONLY_FILE);
  },

  writePrivateAtomic(filePath: string, contents: string | Uint8Array): void {
    const temporaryPath = `${filePath}.tmp`;
    fs.writeFileSync(temporaryPath, contents, { mode: OWNER_ONLY_FILE });
    fs.chmodSync(temporaryPath, OWNER_ONLY_FILE);
    fs.renameSync(temporaryPath, filePath);
    fs.chmodSync(filePath, OWNER_ONLY_FILE);
  },

  appendPrivateDurable(filePath: string, data: Uint8Array): void {
    const descriptor = fs.openSync(filePath, 'a', OWNER_ONLY_FILE);
    try {
      fs.writeSync(descriptor, data);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
  },

  removeDirectory(directory: string): void {
    fs.rmSync(directory, { recursive: true, force: true });
  },

  pathDelimiter: path.delimiter,

  assertExecutable(filePath: string): void {
    fs.accessSync(filePath, fs.constants.X_OK);
  },

  fileURLToPath(url: string | URL): string {
    return fileURLToPath(url);
  },

  pathToFileURL(filePath: string): URL {
    return pathToFileURL(filePath);
  },
};
