import type { DesignOperationFiles } from '../designOperations/type';
import type { StoryPreviewService } from '../storyPreview';
import type { StyleSystemPath } from '../stylePath';

export interface DesignCliHost {
  cwd(): string;
  resolvePath(...segments: string[]): string;
  realpath(filePath: string): Promise<string>;
  writeStdout(chunk: string): void;
  writeStderr(chunk: string): void;
  readonly files: DesignOperationFiles;
  readonly path: StyleSystemPath;
  createPreviews(workspace: string): Pick<StoryPreviewService, 'metadata' | 'build' | 'dispose'>;
  delegateDiscovery(values: readonly string[], workspace: string): Promise<number>;
}
