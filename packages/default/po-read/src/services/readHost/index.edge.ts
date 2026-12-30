import { parsePiImageSettings, readPiImageSettings, type PiImageSettings } from '@agimon-ai/po-config/piConfig';
import { formatDimensionNote, resizeImage } from '@agimon-ai/po-core/images';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from '@agimon-ai/po-hashline/truncate';

import type { ReadImageResizeOperations } from '../readImage';
import type { ReadHostContext, ReadHostPaths } from './type';

// The edge form of ./index: the Worker cannot load Pi, so limits come from po-hashline, images are resized with
// po-agent's Photon build (as po-core's provider image fitter does), and settings are read through the session's
// filesystem.
export const CODEMODE_MAX_BYTES = 1 * 1024 * 1024;
export { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine };

export const resizeOperations: ReadImageResizeOperations = {
  resize: resizeImage,
  formatDimensionNote,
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
