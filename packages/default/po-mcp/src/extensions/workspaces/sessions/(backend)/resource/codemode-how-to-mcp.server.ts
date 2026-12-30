import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import root from '../root.server';
import { codemodeHowToMcp } from './_lib/codemode-how-to-mcp.server';

export default defineContribution(
  Effect.gen(function* () {
    const scope = yield* root.tag;
    const resources = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    return codemodeHowToMcp(scope, resources);
  }),
);
