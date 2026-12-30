import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { IFileEditPaths } from '../../types/fileEditPaths';
import { pathHash, sessionKeyFor, snapshotsPathOf, stateDirectoryFor } from '../editPathNames';

export class FileSystemEditPaths implements IFileEditPaths {
  constructor(
    private readonly path: Path.Path,
    private readonly files: FileSystem,
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
  ) {}

  sessionKey(sessionId: string, environment = this.environment): string {
    return sessionKeyFor(sessionId, environment);
  }

  stateDirectory(): string {
    return stateDirectoryFor(this.path, this.environment);
  }

  async timelinePath(cwd: string, sessionKey: string): Promise<string> {
    const directory = this.stateDirectory();
    getOrThrow(await this.files.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    const real = getOrThrow(await this.files.canonicalPath(cwd, BACKGROUND_CONTEXT));
    return this.path.join(directory, `${pathHash(real)}-${pathHash(sessionKey)}.jsonl`);
  }

  async snapshotsPath(cwd: string, sessionKey: string): Promise<string> {
    return snapshotsPathOf(await this.timelinePath(cwd, sessionKey));
  }
}
