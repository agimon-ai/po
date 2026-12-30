import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import type { Path } from 'effect';

import { publishPrivate } from '../planFiles/sync';

/**
 * Publishes the decisions sidecar privately. Node hosts use descriptor-checked publication;
 * the edge variant in publish.edge.ts writes through the injected filesystem instead.
 */
export const publishDecisions = (
  path: Path.Path,
  target: string,
  content: string,
  fileSystem: FileSystem | undefined,
  files: PoGuardedFiles | undefined,
) => publishPrivate(path, target, content, true, fileSystem, files ?? nodeGuardedFiles);
