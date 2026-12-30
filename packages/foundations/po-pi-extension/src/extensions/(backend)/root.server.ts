import { HostRuntime } from '@agimon-ai/po-contract';
import { PO_PI_EXTENSION_SUPPORT_CONTRACT } from '@agimon-ai/po-core/piExtensionSupport';
import { defineRoot, defineService, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_ASYNC_CONTEXT_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path, Scope } from 'effect';

import { createScopedPiExtensionSupport } from '../../services/piExtensionHost';
import { makeAntigravityPool } from '../../services/piExtensionHost/antigravityPool';

const extensionSupport = defineService(
  PO_PI_EXTENSION_SUPPORT_CONTRACT,
  Effect.gen(function* () {
    const host = yield* Effect.serviceOption(HostRuntime);
    const asyncContext = yield* PO_ASYNC_CONTEXT_CONTRACT;
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    const hostNetwork = yield* PO_HOST_NETWORK_CONTRACT;
    const pool = yield* makeAntigravityPool;
    const invocation = yield* PoInvocation;
    const support = createScopedPiExtensionSupport(
      {
        owner: yield* Scope.Scope,
        runExit: invocation.runExit.bind(invocation),
        runCleanup: Effect.runPromiseWith(yield* Effect.context()),
      },
      yield* Path.Path,
      asyncContext,
      pool,
      host._tag === 'Some' ? host.value.homeDirectory : undefined,
      { hostCrypto, hostNetwork },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => support.dispose()));
    return support;
  }),
);

export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-pi-extension/host',
  exclusive: false,
  inject: [PO_ASYNC_CONTEXT_CONTRACT, PO_HOST_CRYPTO_CONTRACT, PO_HOST_NETWORK_CONTRACT],
  services: [extensionSupport],
});
