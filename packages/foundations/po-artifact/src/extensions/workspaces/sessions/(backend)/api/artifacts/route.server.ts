import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_WORKSPACE_CACHE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path } from 'effect';
import { Effect } from 'effect';

import { createArtifactApi } from '../../../../../../services/artifactsApi';
import root from '../../root.server';

export default defineRoute(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const runtime = yield* root.tag;
    const invocation = yield* PoInvocation;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return createArtifactApi(
      path,
      runtime.storage,
      runtime.space,
      runtime.revealFile,
      invocation,
      runtime.auditTrail,
      scope.resolve(PO_WORKSPACE_CACHE_CONTRACT),
      runtime.storage
        ? undefined
        : (scope.resolve(PO_FS_CONTRACT) ?? scope.resolve(PO_HOST_RUNTIME_CONTRACT)?.artifactFiles),
    );
  }),
);
