import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createSandboxSkillResource } from '../_lib/sandboxResources';
import sandboxSessionRoot from '../root.server';

export default defineContribution(
  Effect.gen(function* () {
    const root = yield* sandboxSessionRoot.tag;
    const resources = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    return createSandboxSkillResource(root, resources);
  }),
);
