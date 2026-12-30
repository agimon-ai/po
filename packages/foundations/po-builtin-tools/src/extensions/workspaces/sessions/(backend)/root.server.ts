import { PO_CODEMODE_FILES_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_CRYPTO_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Option, Path } from 'effect';

import { createServerFindTool, createServerLsTool, createServerWriteTool } from './_lib/serverFileTools';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const source = '@agimon-ai/po-builtin-tools';

export default defineRoot(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const paths = yield* Path.Path;
    const hostCrypto = yield* PO_HOST_CRYPTO_CONTRACT;
    const hostRuntime = Option.getOrUndefined(yield* Effect.serviceOption(PO_HOST_RUNTIME_CONTRACT));
    const resolveFileSystem = () => scope.resolve(PO_FS_CONTRACT);
    const tools: Record<'find' | 'ls' | 'write', PoHeadlessTool> = {
      find: createServerFindTool(invocation, paths, resolveFileSystem),
      ls: createServerLsTool(invocation, paths, resolveFileSystem),
      write: createServerWriteTool(invocation, resolveFileSystem, paths, hostCrypto, hostRuntime),
    };
    for (const tool of Object.values(tools)) {
      const stop = scope.follow(PO_CODEMODE_FILES_CONTRACT, (files) => {
        const registration = files.register(
          source,
          tool,
          tool.name === 'write' ? 'Use files.write only for new files or full replacements.' : undefined,
        );
        return () => registration.dispose();
      });
      yield* Effect.addFinalizer(() => Effect.sync(stop));
    }
    return tools;
  }),
  {
    id: '@agimon-ai/po-builtin-tools/session',
    exclusive: false,
    inject: [PO_SERVER_SCOPE_CONTRACT, PO_HOST_CRYPTO_CONTRACT],
  },
);
