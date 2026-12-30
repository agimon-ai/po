import { defineChannel, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { resolveGitHostFromScope } from '../../../services/gitHostCapabilities';
import { borrowGitTelemetry } from '../../../services/gitTelemetry';
import { createGitTranslator } from '../../../services/gitTranslate';
import contribution from './_lib/git-changes.server';

export default defineChannel(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const translate = createGitTranslator(scope);
    const invocation = yield* PoInvocation;
    const path = yield* Path.Path;
    const gitHost = resolveGitHostFromScope(scope, path);
    return contribution({
      invocation,
      ...(gitHost ? { host: gitHost } : {}),
      homeDir: host.context.homeDirectory,
      environment: host.context.environment,
      scopedCommands: true,
      telemetry: borrowGitTelemetry(invocation),
      t: (session, key, fallback, vars) => translate(session.environment, key, fallback, vars),
    });
  }),
);
