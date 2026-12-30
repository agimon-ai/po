import { parsePiImageSettings, readPiImageSettings, type PiImageSettings } from '@agimon-ai/po-config/piConfig';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from '@agimon-ai/po-hashline/truncate';
import { formatDimensionNote, resizeImage } from '@earendil-works/pi-coding-agent';

import type { ReadImageResizeOperations } from '../readImage';
import type { ReadHostContext, ReadHostPaths } from './type';

// The Node form of the read tool's host seam: Pi's own limits and resizer, and the image settings Pi keeps under the
// user's home. ./index.edge replaces this module in the Worker build, where Pi cannot load.
export const CODEMODE_MAX_BYTES = 2 * 1024 * 1024;
export { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine };

export const resizeOperations: ReadImageResizeOperations = {
  resize: resizeImage,
  formatDimensionNote: (result) => formatDimensionNote(result),
};

export async function readImageLimits(
  filesystem: FileSystem,
  context: ReadHostContext,
  paths: ReadHostPaths,
  homeDirectory?: string,
): Promise<PiImageSettings> {
  if (homeDirectory === undefined) return parsePiImageSettings({});
  return readPiImageSettings(filesystem, context, homeDirectory, paths);
}
