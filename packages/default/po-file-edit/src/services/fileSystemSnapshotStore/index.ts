import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  getOrThrow,
  readBoundedFile,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { Path } from 'effect';

import { BINARY_SAMPLE_BYTES, MAX_SNAPSHOT_BYTES } from '../../constants/snapshots';
import type { SnapshotStorePort } from '../../types/snapshotStore';
import { followedFileInfo } from '../followedFileInfo';

export class FileSystemSnapshotStore implements SnapshotStorePort {
  private directory: string | undefined;
  constructor(
    private readonly path: Path.Path,
    private readonly files: FileSystem,
  ) {}
  initialize(directory: string): void {
    this.directory = directory;
  }

  async capture(filePath: string): Promise<string | undefined> {
    const info = await followedFileInfo(this.files, filePath);
    if (!info.ok) {
      if (info.error.code === 'not_found' || info.error.code === 'not_directory') return undefined;
      throw info.error;
    }
    if (info.value.kind !== 'file' || info.value.size > MAX_SNAPSHOT_BYTES) return undefined;
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedFile(this.files, filePath, MAX_SNAPSHOT_BYTES, BACKGROUND_CONTEXT);
    } catch (error) {
      if (error instanceof FileTooLargeError) return undefined;
      throw error;
    }
    if (bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) return undefined;
    return this.put(new TextDecoder().decode(bytes));
  }

  async put(content: string): Promise<string> {
    const directory = this.requireDirectory();
    const hash = sha256(content);
    const target = this.path.join(directory, hash);
    if (getOrThrow(await this.files.exists(target, BACKGROUND_CONTEXT))) return hash;
    getOrThrow(await this.files.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    getOrThrow(await this.files.writeFile(target, content, BACKGROUND_CONTEXT));
    return hash;
  }

  async read(hash: string): Promise<string | undefined> {
    if (!/^[0-9a-f]{64}$/u.test(hash)) return undefined;
    const result = await this.files.readTextFile(this.path.join(this.requireDirectory(), hash), BACKGROUND_CONTEXT);
    if (!result.ok && result.error.code === 'not_found') return undefined;
    return getOrThrow(result);
  }

  async clear(): Promise<void> {
    if (this.directory === undefined) return;
    getOrThrow(await this.files.remove(this.directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
  }

  private requireDirectory(): string {
    if (this.directory === undefined) throw new Error('Snapshot store is not initialized');
    return this.directory;
  }
}
