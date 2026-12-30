import { defineRoot, defineService, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { PROFILE_ACTIVITY_CONTRACT } from '../../services/profileActivity';
import { PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT } from '../../services/profileEnrichment';
import { PO_PROFILE_LAUNCH_GRANTS_CONTRACT } from '../../services/profileLaunchGrants';
import { PROFILE_SECRETS_CONTRACT } from '../../services/profileSecrets';
import { PROFILE_SOURCES_CONTRACT } from '../../services/profileSources';
import { PROFILE_PROVIDER_CHECK_CONTRACT } from '../../services/workflowIdentity';
import { buildProfileHostRoot, type ProfileHostRoot } from './_lib/profileHostRoot';

const ROOT_ID = '@agimon-ai/po-profile/host';
const host = Effect.suspend((): Effect.Effect<ProfileHostRoot, never, PoRootIdentity<typeof ROOT_ID>> => hostRoot.tag);

const hostRoot = defineRoot(buildProfileHostRoot, {
  id: ROOT_ID,
  exclusive: true,
  inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT],
  services: [
    defineService(
      PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT,
      Effect.map(host, (root) => root.enrichmentHooks),
    ),
    defineService(
      PROFILE_ACTIVITY_CONTRACT,
      Effect.map(host, (root) => root.activity),
    ),
    defineService(
      PROFILE_SECRETS_CONTRACT,
      Effect.map(host, (root) => root.secrets),
    ),
    defineService(
      PROFILE_SOURCES_CONTRACT,
      Effect.map(host, (root) => root.sources),
    ),
    defineService(
      PO_PROFILE_LAUNCH_GRANTS_CONTRACT,
      Effect.map(host, (root) => root.launchGrants),
    ),
    defineService(
      PROFILE_PROVIDER_CHECK_CONTRACT,
      Effect.map(host, (root) => root.providerChecks),
    ),
  ],
});

export default hostRoot;
