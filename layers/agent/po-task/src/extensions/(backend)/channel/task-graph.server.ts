import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import contribution from './_lib/task-graph';

export default defineChannel(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return contribution({ path: yield* Path.Path, fileSystem: scope.resolve(PO_FS_CONTRACT) });
  }),
);
