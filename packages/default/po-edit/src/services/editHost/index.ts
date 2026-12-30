import type { FileSystem } from '@agimon-ai/po-core/platform';
import {
  generateDiffString,
  generateUnifiedPatch,
  withFileMutationQueue as piWithFileMutationQueue,
} from '@earendil-works/pi-coding-agent';

// The Node form of the edit tool's host seam: Pi's own diff generation and mutation queue. ./index.edge replaces this
// module in the Worker build, where Pi cannot load.
export { generateDiffString, generateUnifiedPatch };

/** Serialize mutations of one file. Pi keys the queue by the real path, so the filesystem is not needed. */
export function withFileMutationQueue<T>(_filesystem: FileSystem, filePath: string, run: () => Promise<T>): Promise<T> {
  return piWithFileMutationQueue(filePath, run);
}
