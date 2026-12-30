import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_SANDBOXES_CONTRACT } from '@agimon-ai/po-core/workspaceSandboxes';
import { Effect } from 'effect';

import { PO_CLOUD_SANDBOX_CONTRACT } from '../../../schemas/cloudSandbox';

export const createSandboxProvidersRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  if (host.scope !== 'host' || scope.resolve(PO_SANDBOX_IDENTITY_CONTRACT)?.contained === true) return {};
  const provider = scope.resolve(PO_CLOUD_SANDBOX_CONTRACT);
  if (provider?.id !== 'cloud' || !provider.availability?.()?.available || !provider.start || !provider.stop) return {};
  const registry = scope.resolve(PO_WORKSPACE_SANDBOXES_CONTRACT);
  if (!registry) return {};
  const unregister = registry.register(provider);
  yield* Effect.addFinalizer(() => Effect.sync(unregister));
  return {};
});
