import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { IFileEditPaths } from '../../types/fileEditPaths';
import { pathHash, sessionKeyFor, snapshotsPathOf, stateDirectoryFor } from '../editPathNames';

export class FileEditPaths implements IFileEditPaths {
  constructor(
    private readonly path: Path.Path,
    private readonly files: FileSystem,
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
  ) {}

  sessionKey(sessionId: string, env: Readonly<Record<string, string | undefined>> = this.environment): string {
    return sessionKeyFor(sessionId, env);
  }

  /**
   * Where every session's state lives: the Pi agent directory, the same root
   * every other Po package writes to, and never inside the working tree.
   *
   * An earlier layout put this in the repository's git common directory. That
   * is git's own storage: nothing in git's lifecycle prunes a directory we add
   * to it, a linked worktree writes into the main checkout rather than its own,
   * a submodule writes inside `.git/modules`, and `PI_CODING_AGENT_DIR` was
   * ignored outright. The snapshots are verbatim copies of files the session
   * touched, so where they land is a question about handling content, not a
   * question about convenience.
   */
  stateDirectory(): string {
    return stateDirectoryFor(this.path, this.environment);
  }

  /**
   * One session's timeline, named from its working directory and its session so
   * the hub and the session API can find it from another process knowing only
   * those two things.
   */
  async timelinePath(cwd: string, sessionKey: string): Promise<string> {
    const directory = this.stateDirectory();
    getOrThrow(await this.files.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    const real = getOrThrow(await this.files.canonicalPath(cwd, BACKGROUND_CONTEXT));
    return this.path.join(directory, `${pathHash(real)}-${pathHash(sessionKey)}.jsonl`);
  }

  /**
   * Where this session's content snapshots live: beside its timeline and named
   * after it, so the two are found together and cleared together.
   */
  async snapshotsPath(cwd: string, sessionKey: string): Promise<string> {
    return snapshotsPathOf(await this.timelinePath(cwd, sessionKey));
  }
}
