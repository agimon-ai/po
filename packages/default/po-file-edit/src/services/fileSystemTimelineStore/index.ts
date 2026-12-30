import { BACKGROUND_CONTEXT, fileMutationRunner, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';

import type { FileEditEntry, FileEditVersion, TimelineEvent } from '../../types/domain';
import type { ITimelineStore } from '../../types/timelineStore';
import { confirmedChanges, foldEntries, foldVersions, parseTimeline } from '../fileChanges';
import { fileIo } from '../fileEditIo';

/** The owning isolate serializes appends; cross-process Node writers retain TimelineStore's file lock. */
export class FileSystemTimelineStore implements ITimelineStore {
  private filePath: string | undefined;
  private readonly warn: (message: string) => void;
  constructor(
    private readonly files: FileSystem,
    warn?: (message: string) => void,
  ) {
    this.warn = warn ?? (() => undefined);
  }

  initialize(filePath: string): void {
    this.filePath = filePath;
  }

  appendEffect(event: TimelineEvent) {
    return fileIo(() => this.append(event));
  }

  async append(event: TimelineEvent): Promise<void> {
    const filePath = this.requirePath();
    await fileMutationRunner.forKey(filePath)(async () => {
      getOrThrow(await this.files.appendFile(filePath, `${JSON.stringify(event)}\n`, BACKGROUND_CONTEXT));
    });
  }

  async list(): Promise<FileEditEntry[]> {
    return foldEntries(confirmedChanges(await this.events()));
  }
  async versions(filePath: string): Promise<FileEditVersion[]> {
    return foldVersions(confirmedChanges(await this.events()), filePath);
  }

  async clear(): Promise<void> {
    getOrThrow(await this.files.remove(this.requirePath(), { force: true }, BACKGROUND_CONTEXT));
  }

  private async events() {
    const result = await this.files.readTextFile(this.requirePath(), BACKGROUND_CONTEXT);
    if (!result.ok && result.error.code === 'not_found') return [];
    return parseTimeline(getOrThrow(result), (line) =>
      this.warn(`Ignoring malformed file edit timeline line: ${line.slice(0, 200)}`),
    );
  }

  private requirePath(): string {
    if (!this.filePath) throw new Error('Timeline store is not initialized');
    return this.filePath;
  }
}
