import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_PROMPT_ADMISSION_CONTRACT, type PoPromptAdmissionService } from '@agimon-ai/po-core/promptAdmission';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PoWorkflowExpectedIdentitySchema } from '@agimon-ai/po-core/workflow';
import { Effect } from 'effect';
import { Check } from 'typebox/value';

import {
  createProfileEnrichmentHookRegistry,
  PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT,
} from '../../../../services/profileEnrichment';
import { PROFILE_RUNTIME_CONTRACT } from '../../../../services/profileRuntime';
import { WorkspaceEngine } from '../../../../services/workspaceEngine';
import { assertProfileReady } from './_lib/profileServer';
import {
  buildProfileSessionRoot,
  PROFILE_SESSION_ROOT_ID,
  type ProfileSessionRoot,
  type ProfileSessionRootId,
} from './_lib/profileSessionRoot';

const session = Effect.suspend((): Effect.Effect<ProfileSessionRoot, never, ProfileSessionRootId> => sessionRoot.tag);

const sessionRoot = defineRoot(buildProfileSessionRoot, {
  id: PROFILE_SESSION_ROOT_ID,
  exclusive: true,
  inject: [WorkspaceEngine, PoHeadlessHost, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT],
  services: [
    defineService(PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT, Effect.sync(createProfileEnrichmentHookRegistry)),
    defineService(
      PROFILE_RUNTIME_CONTRACT,
      Effect.map(session, (root) => root.runtime),
    ),
    defineService(
      PO_PROMPT_ADMISSION_CONTRACT,
      Effect.map(session, ({ runtime, engine }): PoPromptAdmissionService => ({
        async assertReady(evidence) {
          if (!Check(PoWorkflowExpectedIdentitySchema, evidence))
            throw new Error('Prompt admission evidence is not a workflow identity this profile can check.');
          await assertProfileReady(runtime, evidence, engine.matchesExpectedIdentity);
        },
      })),
    ),
  ],
});

export default sessionRoot;
