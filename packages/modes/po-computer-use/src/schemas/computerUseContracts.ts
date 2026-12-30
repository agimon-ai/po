import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { COMPUTER_USE_ARTIFACTS_SERVICE } from '../constants/computerUse';
import type { ComputerInputProfile } from '../services/computerUseApi';
import type { ComputerUseArtifactStorage } from '../services/computerUseArtifacts/type';

/**
 * The slice of po-artifact's `po/artifacts` storage this package reads. Keyed by the same id, so the
 * host resolves the artifact package's binding without this package depending on it at runtime.
 */
export const COMPUTER_USE_ARTIFACTS_CONTRACT = defineServiceContract<ComputerUseArtifactStorage>()(
  COMPUTER_USE_ARTIFACTS_SERVICE,
  {
    scope: 'host',
    description: 'Resolve the session artifact folder computer-use screenshots and recordings are saved to.',
  },
);

/** The slice of po-profile's `po/profile-runtime` this package reads for `{{ env }}` and `{{ secrets }}` input. */
export const COMPUTER_USE_PROFILE_RUNTIME_CONTRACT = defineServiceContract<ComputerInputProfile>()(
  'po/profile-runtime',
  {
    scope: 'session',
    description: 'Read the active profile environment and resolve input secrets for computer-use set_value.',
  },
);
