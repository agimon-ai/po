import { defineMethod, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import root from '../root.server';
import { createBrowseRelaunchMethod } from './_lib/browse-methods.server';

export default defineMethod(
  Effect.gen(function* () {
    const { identities } = yield* root.tag;
    return createBrowseRelaunchMethod(yield* PO_SERVER_HOST_CONTRACT, identities, yield* PoInvocation);
  }),
);
