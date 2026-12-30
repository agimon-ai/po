import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createAskUserHeadlessTool } from '../_tools/askUserHeadless';
import sessionRoot from '../root.server';

export default defineServerTool(
  Effect.gen(function* () {
    const root = yield* sessionRoot.tag;
    return createAskUserHeadlessTool(root.coordinator, root.translate, root.current);
  }),
);
