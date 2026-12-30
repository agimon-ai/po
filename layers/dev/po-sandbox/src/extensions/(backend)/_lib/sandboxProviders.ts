import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SANDBOX_IDENTITY_CONTRACT } from '@agimon-ai/po-core/sandboxIdentity';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_SANDBOXES_CONTRACT } from '@agimon-ai/po-core/workspaceSandboxes';
import { Effect, Path } from 'effect';

import { providerInvocation } from '../../../services/sandboxLifecycle';
import { registerContainerProvider } from './containerProvider';
import { registerSystemProvider } from './systemProvider';
import { registerUnkernelProvider } from './unkernelProvider';

/**
 * Builds the host's workspace sandbox providers while the host scope loads: `system` (priority 10), `unkernel` (20)
 * and `container` (30), each with its lifecycle beside it. A service registers each provider, so it leaves the registry with the
 * host install. A contained server registers nothing, so sandboxes never nest, and neither does a mount below the
 * host scope, where the provider registry has already closed.
 */
export const createSandboxProvidersRoot = Effect.gen(function* () {
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  if (host.scope !== 'host' || scope.resolve(PO_SANDBOX_IDENTITY_CONTRACT)?.contained === true) return {};
  const registry = scope.resolve(PO_WORKSPACE_SANDBOXES_CONTRACT);
  if (registry === undefined) return {};
  const register = registry.register.bind(registry);
  const path = yield* Path.Path;
  const invocation = yield* providerInvocation(yield* PoInvocation);
  for (const install of [registerSystemProvider, registerUnkernelProvider]) {
    const teardown = install(scope, host.context, register, invocation, path);
    yield* Effect.addFinalizer(() => Effect.sync(teardown));
  }
  const teardown = registerContainerProvider(scope, host.context, register, invocation, path);
  yield* Effect.addFinalizer(() => Effect.promise(teardown));
  return {};
});
