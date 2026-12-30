import type { readPiImageSettings } from '@agimon-ai/po-config/piConfig';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { FilePaths } from '@agimon-ai/po-hashline/files';

/** The abort-aware context a filesystem call takes. */
export type ReadHostContext = Parameters<FileSystem['readTextFile']>[1];

export type ReadHostPaths = Parameters<typeof readPiImageSettings>[3] & FilePaths;
