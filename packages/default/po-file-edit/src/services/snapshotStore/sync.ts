import {
  BACKGROUND_CONTEXT,
  FileError,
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

export { MAX_SNAPSHOT_BYTES } from '../../constants/snapshots';

/**
 * Store and read the file content this session's diffs are built from.
 *
 * Snapshots are content-addressed, so a file written twice with the same bytes
 * occupies one blob and the second capture is a hash and an exists check. The
 * whole directory goes when the session's timeline does, which is what keeps
 * this from growing without bound across a machine's lifetime.
 */

const MISSING_CODES: ReadonlySet<FileError['code']> = new Set([
  'not_found',
  'not_directory',
  'is_directory',
  'invalid',
]);

export class NodeSnapshotStoreAdapter implements SnapshotStorePort {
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
      if (MISSING_CODES.has(info.error.code)) return undefined;
      throw info.error;
    }
    if (info.value.kind !== 'file' || info.value.size > MAX_SNAPSHOT_BYTES) return undefined;
    let raw: Uint8Array;
    try {
      raw = await readBoundedFile(this.files, filePath, MAX_SNAPSHOT_BYTES, BACKGROUND_CONTEXT);
    } catch (error) {
      if (error instanceof FileTooLargeError) return undefined;
      if (error instanceof FileError && MISSING_CODES.has(error.code)) return undefined;
      throw error;
    }
    if (raw.byteLength > MAX_SNAPSHOT_BYTES) return undefined;
    if (raw.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) return undefined;
    return this.put(new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw));
  }

  async put(content: string): Promise<string> {
    const directory = this.requireDirectory();
    const hash = sha256(content);
    const blobPath = this.path.join(directory, hash);
    // An existing blob already holds exactly this content, by construction, so
    // rewriting it would only cost a write.
    if (getOrThrow(await this.files.exists(blobPath, BACKGROUND_CONTEXT))) return hash;
    getOrThrow(await this.files.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    getOrThrow(await this.files.writeFile(blobPath, content, BACKGROUND_CONTEXT));
    return hash;
  }

  async read(hash: string): Promise<string | undefined> {
    if (!/^[0-9a-f]{64}$/u.test(hash)) return undefined;
    const result = await this.files.readTextFile(this.path.join(this.requireDirectory(), hash), BACKGROUND_CONTEXT);
    if (!result.ok) {
      if (MISSING_CODES.has(result.error.code)) return undefined;
      throw result.error;
    }
    return result.value;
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
