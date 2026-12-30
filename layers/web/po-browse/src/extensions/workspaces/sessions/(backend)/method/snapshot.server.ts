import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import root from '../root.server';
import { createBrowseSnapshotMethod } from './_lib/browse-methods.server';

export default defineMethod(
  Effect.gen(function* () {
    const { liveView, screenshotsDir } = yield* root.tag;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return createBrowseSnapshotMethod(
      () => scope.resolve(PO_FS_CONTRACT),
      yield* Path.Path,
      yield* PO_SERVER_HOST_CONTRACT,
      liveView,
      screenshotsDir,
    );
  }),
);
