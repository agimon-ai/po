import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import { ARTIFACTS_SERVICE } from '../constants/artifacts';
import type { ArtifactStorage } from '../services/artifacts/type';

/** The host's artifact storage: session roots, workflow visibility policies and change notices. */
export const ARTIFACTS_CONTRACT = defineServiceContract<ArtifactStorage>()(ARTIFACTS_SERVICE, {
  scope: 'host',
  description:
    'Artifact storage for this host: resolve a session artifact folder, register workflow visibility policies and announce folder changes.',
});
