import { BACKGROUND_CONTEXT, writeFileAtomic, type FileSystem, type PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { Effect, type Path } from 'effect';

import { planIo, planRefusal } from '../planEffects';

/**
 * Edge publication of the decisions sidecar. Edge hosts have no descriptor APIs, so the
 * injected filesystem writes the file atomically, matching planFiles/index.edge.ts.
 */
export const publishDecisions = (
  path: Path.Path,
  target: string,
  content: string,
  fileSystem: FileSystem | undefined,
  _files: PoGuardedFiles | undefined,
) =>
  fileSystem
    ? planIo(() => writeFileAtomic(fileSystem, target, content, BACKGROUND_CONTEXT, path))
    : Effect.fail(planRefusal('Plan decisions require the session filesystem.'));
