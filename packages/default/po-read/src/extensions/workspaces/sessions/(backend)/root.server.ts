import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Path } from 'effect';
import { Cause, Effect, Exit, Result } from 'effect';

import { PACKAGE_SOURCE } from '../../../../constants/package';
import { createHeadlessReadTool, readOutputOptions, readProgram } from '../../../../services/readTool';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export default defineRoot(
  Effect.gen(function* () {
    const paths = yield* Path.Path;
    const filesystem = yield* PO_FS_CONTRACT;
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const hostRuntime = scope.resolve(PO_HOST_RUNTIME_CONTRACT);
    const invocation = yield* PoInvocation;
    const tool = createHeadlessReadTool(filesystem, paths, hostCrypto, hostRuntime);
    const direct: typeof tool = {
      ...tool,
      async execute(_toolCallId, params, signal, _update, context) {
        const program = Effect.result(
          readProgram(params, context.cwd, filesystem, paths, hostCrypto, readOutputOptions(context), hostRuntime),
        );
        let outcome!: Effect.Success<typeof program>;
        const exit = await invocation.runExit(
          program.pipe(
            Effect.map((result) => {
              outcome = result;
            }),
            Effect.withSpan('po_read.read'),
          ),
          { signal },
        );
        if (Exit.isSuccess(exit)) {
          if (Result.isSuccess(outcome)) return outcome.success;
          if (outcome.failure.cause instanceof Error) throw outcome.failure.cause;
          throw new Error('Read failed.', { cause: Cause.fail(outcome.failure) });
        }
        if (Cause.hasInterruptsOnly(exit.cause)) throw new DOMException('Operation aborted', 'AbortError');
        throw new Error('Read failed.', { cause: exit.cause });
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
    id: '@agimon-ai/po-read/session',
    exclusive: false,
    inject: [PO_FS_CONTRACT, PO_HOST_CRYPTO_CONTRACT],
  },
);
