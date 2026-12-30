import { PO_SPACE_SESSIONS_CONTRACT } from '@agimon-ai/po-core/platform';
import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_AUDIT_STORE_CONTRACT, PO_HUMAN_IDENTITY_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { scaffoldLibraryFor } from '@agimon-ai/po-scaffold';
import { Path, Effect } from 'effect';

import { createSpaceAuditSink } from '../../../../services/auditResource';
import { createSpaceHttpApi } from '../../../../services/spaceApi';
import root from '../../root.server';

export default defineRoute(
  Effect.gen(function* () {
    const { space, host, scope } = yield* root.tag;
    const path = yield* Path.Path;
    const invocation = yield* PoInvocation;
    const fs = scope.resolve(PO_FS_CONTRACT);
    const sink = createSpaceAuditSink(
      path,
      space,
      () => scope.resolve(PO_AUDIT_STORE_CONTRACT),
      () => scope.resolve(PO_HUMAN_IDENTITY_CONTRACT),
      invocation,
    );
    return createSpaceHttpApi(space, fs, {
      path,
      auditTrail: () => sink,
      sessions: () => scope.resolve(PO_SPACE_SESSIONS_CONTRACT),
      ...(fs ? { templatesFor: (person) => scaffoldLibraryFor({ path, host, scope }, fs, { person }).library } : {}),
    });
  }),
);
