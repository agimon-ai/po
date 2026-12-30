import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { CONTEXT_FILL_RESOURCE_NAME } from '../../../../constants/autocompact';
import { admittedModes } from '../../../../services/admittedModes';
import { createAutocompactNamespace } from '../../../../services/autocompactNamespace';
import { borrowAutocompactTelemetry } from '../../../../services/autocompactTelemetry';
import { createHistoryNamespace } from '../../../../services/historyNamespace';
import { createNativeAutocompact } from '../../../../services/nativeAutocompact';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export default defineRoot(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const host = yield* PoHeadlessHost;
    const modes = admittedModes(scope);
    yield* Effect.addFinalizer(() => Effect.sync(modes.stop));
    const runtime = yield* createNativeAutocompact(
      {
        telemetry: borrowAutocompactTelemetry(invocation),
        modes: modes.read,
        planSelected: () => host.context.selection.state?.['mode']?.includes('plan') ?? false,
        fs: yield* PO_FS_CONTRACT,
      },
      scope,
    );
    const detach = runtime.attach(scope);
    const contextFill = host.registerResource({
      kind: 'context',
      name: CONTEXT_FILL_RESOURCE_NAME,
      requestTail: true,
      read: (execution) => runtime.contextFillReminder(execution),
    });
    const unbind = host.context.session.bindSwitchCompaction?.();
    const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const lifetime = new AbortController();
      const available = () => {
        if (lifetime.signal.aborted) return false;
        host.assertActive('@agimon-ai/po-autocompact');
        return true;
      };
      const namespace = createAutocompactNamespace(runtime, host.context.sessionId, available);
      const registration = codemode.register('@agimon-ai/po-autocompact', namespace);
      const release = () => {
        lifetime.abort();
        registration.dispose();
      };
      try {
        const history = codemode.register(
          '@agimon-ai/po-autocompact',
          createHistoryNamespace({
            sessionId: host.context.sessionId,
            session: () => host.context.session,
            available,
          }),
        );
        return () => {
          try {
            release();
          } finally {
            history.dispose();
          }
        };
      } catch (error) {
        release();
        throw error;
      }
    });
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        stopCodemode();
        unbind?.();
        contextFill.dispose();
        detach();
        await runtime.stop();
      }),
    );
    // A replacement package does not receive the initial session_ready hook again.
    if (host.context.session.started) {
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          if (invocation.background) yield* invocation.background.ready;
          yield* Effect.promise((signal) =>
            invocation.runExit(
              Effect.promise(() => runtime.start(host.context)),
              { signal },
            ),
          );
        }),
      );
    }
    return runtime;
  }),
  {
    id: '@agimon-ai/po-autocompact/session',
    exclusive: false,
    inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT, PO_FS_CONTRACT],
  },
);
