import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { DefaultSandboxExtensionService } from '../../../../../services/extensionService';
import type { SandboxServerScope } from './sandboxScope';

/** The session `/sandbox` service; language and locale are read per message, since either may rebind. */
export const createSandboxServerRoot = Effect.gen(function* () {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const service = new DefaultSandboxExtensionService(
    scope.resolve(PO_SANDBOX_IDENTITY_CONTRACT),
    (key, fallback) =>
      scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback) ??
      formatMessage(fallback),
  );
  const root: SandboxServerScope = { service };
  return root;
});
