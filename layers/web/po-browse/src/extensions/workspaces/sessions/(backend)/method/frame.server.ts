import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import root from '../root.server';
import { createBrowseFrameMethod } from './_lib/browse-methods.server';

export default defineMethod(
  Effect.gen(function* () {
    const { liveView } = yield* root.tag;
    return createBrowseFrameMethod(yield* PO_SERVER_HOST_CONTRACT, liveView);
  }),
);
