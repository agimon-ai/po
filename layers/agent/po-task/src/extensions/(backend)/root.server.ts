import {
  PO_MEASUREMENT_SOURCE_CONTRACT,
  PO_TASK_PROGRESS_CONTRACT,
  PO_TASK_RECOVERY_CONTRACT,
  PO_TASK_WAIT_CONTRACT,
} from '@agimon-ai/po-core/hubChannel';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_PRIVATE_DOCUMENTS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { usePoDb } from '@agimon-ai/po-db';
import { sql } from 'drizzle-orm';
import { Effect, Path } from 'effect';

import { TaskCredits, taskCredits } from '../../services/taskCredits';
import { TaskProgressReaders, taskProgressReaders } from '../../services/taskCredits/progress';
import { queries } from '../../services/taskCredits/queries';
import { taskRecovery } from '../../services/taskRecovery';
import { taskWait } from '../../services/taskRecovery/wait';

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (host.scope === 'host') {
      if (!['1', 'true'].includes(host.context.environment?.PO_TASK_CREDITS_DISABLED?.trim().toLowerCase() ?? '')) {
        const stop = usePoDb(scope, {
          async onSessionRemoved(sessionId, tx) {
            await queries(tx)
              .deleteFacts()
              .where(sql`session_id=${sessionId}`);
            await queries(tx)
              .deleteCursor()
              .where(sql`session_id=${sessionId}`);
          },
          async onBind(namespace) {
            let notify: (() => void) | undefined;
            const credits = taskCredits(
              namespace,
              () => notify?.(),
              () => host.context.onNotice('Verified routine credits unavailable.'),
            );
            const release = await scope.provide(TaskCredits, credits);
            const unfollow = scope.follow(PO_MEASUREMENT_SOURCE_CONTRACT, (registry) => {
              const registration = registry.register(credits.source);
              notify = () => registration.changed();
              return () => {
                notify = undefined;
                registration.dispose();
              };
            });
            return async () => {
              unfollow();
              await release();
            };
          },
          onUnavailable: (message) => host.context.onNotice('Verified routine credits unavailable: ' + message),
        });
        yield* Effect.addFinalizer(() => Effect.sync(stop));
      }
      const progress = taskProgressReaders();
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(TaskProgressReaders, { attach: (reader) => progress.attach(reader) })),
        (release) => Effect.promise(release),
      );
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_TASK_PROGRESS_CONTRACT, { read: (inputs) => progress.read(inputs) })),
        (release) => Effect.promise(release),
      );
      const input = {
        path: yield* Path.Path,
        fileSystem: scope.resolve(PO_FS_CONTRACT),
        sessions: host.context.sessionService,
        homeDirectory: host.context.homeDirectory,
      };
      const recovery = taskRecovery(input);
      const wait = taskWait(input, scope.resolve(PO_PRIVATE_DOCUMENTS_CONTRACT));
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_TASK_WAIT_CONTRACT, wait)),
        (release) => Effect.promise(release),
      );
      yield* Effect.acquireRelease(
        Effect.promise(() => scope.provide(PO_TASK_RECOVERY_CONTRACT, recovery)),
        (release) => Effect.promise(release),
      );
    }
  }),
  {
    id: '@agimon-ai/po-task/host',
    exclusive: true,
    inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT],
    publishes: [
      PO_TASK_RECOVERY_CONTRACT,
      PO_TASK_WAIT_CONTRACT,
      TaskCredits,
      TaskProgressReaders,
      PO_TASK_PROGRESS_CONTRACT,
    ],
  },
);
