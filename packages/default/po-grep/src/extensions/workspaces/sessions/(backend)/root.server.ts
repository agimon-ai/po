import { PO_HOST_RUNTIME_SERVICE, type PoHostRuntimeService } from '@agimon-ai/po-contract';
import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  defineServiceContract,
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path } from 'effect';
import { Cause, Effect, Exit, Result } from 'effect';

import { PACKAGE_SOURCE } from '../../../../constants/package';
import { createHeadlessGrepTool, grepEffect, grepOutputOperations } from '../../../../services/grepTool';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.
const PO_HOST_RUNTIME_CONTRACT = defineServiceContract<PoHostRuntimeService>()(PO_HOST_RUNTIME_SERVICE, {
  scope: 'host',
  description: 'Expose the runtime and its admitted host resources.',
});

export default defineRoot(
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const filesystem = yield* PO_FS_CONTRACT;
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    const hostRuntime = yield* PO_HOST_RUNTIME_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const tool = createHeadlessGrepTool(() => filesystem, paths, hostCrypto, hostRuntime);
    const direct: typeof tool = {
      ...tool,
      async execute(_toolCallId, params, signal, _update, context) {
        let outcome!: Result.Result<Awaited<ReturnType<typeof tool.execute>>, Error>;
        const exit = await invocation.runExit(
          grepEffect(
            params,
            context.cwd,
            filesystem,
            paths,
            hostCrypto,
            grepOutputOperations(context),
            hostRuntime,
          ).pipe(
            Effect.result,
            Effect.map((result) => {
              outcome = result;
            }),
            Effect.withSpan('po_grep.grep'),
          ),
          { signal },
        );
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) throw new Error('Operation aborted');
          throw new Error('Operation failed.', { cause: exit.cause });
        }
        if (Result.isFailure(outcome)) throw outcome.failure;
        return outcome.success;
      },
    };
    const stop = scope.follow(PO_CODEMODE_FILES_CONTRACT, (files) => {
      const registration = files.register(PACKAGE_SOURCE, direct);
      return () => registration.dispose();
    });
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return direct;
  }),
  {
    id: '@agimon-ai/po-grep/session',
    exclusive: false,
    inject: [PO_FS_CONTRACT, PO_HOST_CRYPTO_CONTRACT, PO_HOST_RUNTIME_CONTRACT],
  },
);
