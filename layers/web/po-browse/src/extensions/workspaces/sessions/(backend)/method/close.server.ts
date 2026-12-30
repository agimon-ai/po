import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import root from '../root.server';
import { createBrowseCloseMethod } from './_lib/browse-methods.server';

export default defineMethod(
  Effect.gen(function* () {
    const { liveView } = yield* root.tag;
    return createBrowseCloseMethod(yield* PO_SERVER_HOST_CONTRACT, liveView);
  }),
);
