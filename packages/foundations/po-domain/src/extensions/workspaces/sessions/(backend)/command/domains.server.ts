import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { WorkspaceEngine } from '../../../../../services/workspaceEngine';
import { createDomainServerCommand } from '../_lib/domainServerCommand';

export default defineServerCommand(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const fs = yield* PO_FS_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    // Language and locale are optional and may rebind while the session runs, so read them per lookup.
    return createDomainServerCommand(
      yield* WorkspaceEngine,
      agent,
      fs,
      yield* Path.Path,
      (key, fallback, vars) =>
        scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
        formatMessage(fallback, vars),
    );
  }),
);
