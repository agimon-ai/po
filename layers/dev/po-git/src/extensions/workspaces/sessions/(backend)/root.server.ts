import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { gitSession } from './_lib/gitSession';

/** One session's worktree runtime: the run_worktree tool, checkout hooks and the code-mode namespace. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const signal = yield* Effect.abortSignal;
    const invocation = yield* PoInvocation;
    const agent = yield* PoHeadlessHost;
    const packageResource = yield* PO_PACKAGE_RESOURCE_CONTRACT;
    const path = yield* Path.Path;
    return yield* gitSession({ host, scope, agent, invocation, signal, packageResource, path });
  }),
  {
    exclusive: false,
    id: '@agimon-ai/po-git/session',
    inject: [
      PoHeadlessHost,
      PO_PACKAGE_RESOURCE_CONTRACT,
      PO_FS_CONTRACT,
      PO_HOST_PROCESS_CONTRACT,
      PO_HOST_RUNTIME_CONTRACT,
    ],
  },
);
