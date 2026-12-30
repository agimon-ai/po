import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_HOST_RUNTIME_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { createPresetApi } from '../../_lib/presetApi';
import presetRoot from '../../root.server';
export default defineRoute(
  Effect.gen(function* () {
    const hostRuntime = yield* PO_HOST_RUNTIME_CONTRACT;
    if (hostRuntime.homeDirectory === undefined) {
      return yield* Effect.die(new Error(`Host runtime "${hostRuntime.kind}" binds no home directory`));
    }
    return createPresetApi(yield* Path.Path, yield* presetRoot.tag, yield* PO_FS_CONTRACT, hostRuntime.homeDirectory);
  }),
);
