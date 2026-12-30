import { PO_CONFIG_CONTRACT, resolvePlanningPlansDirectory } from '@agimon-ai/po-config';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { FileEditStorage } from '../../types/fileEditStorage';

/** Recheck the session's admitted plans directory on every preview, including after provider withdrawal. */
export function readableRootsFor(
  path: Path.Path,
  scope?: Pick<PoServerScopeService, 'resolve'>,
): FileEditStorage['readableRoots'] {
  return ({ cwd, environment, homeDirectory }) =>
    () => {
      const home = homeDirectory ?? environment.HOME;
      if (!home) return [];
      try {
        const config = scope?.resolve(PO_CONFIG_CONTRACT)?.getSnapshot().settings;
        return config ? [resolvePlanningPlansDirectory(config.modes?.planning?.plansDirectory, cwd, home, path)] : [];
      } catch {
        return [];
      }
    };
}
