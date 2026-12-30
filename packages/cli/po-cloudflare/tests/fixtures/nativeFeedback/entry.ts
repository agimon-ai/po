import { fromSqliteDatabase, DURABLE_OBJECT_SQLITE_DB_CAPABILITIES } from '@agimon-ai/po-contract/db';
import { createPoDb, scopedNamespace } from '@agimon-ai/po-db';
import migrations from '@agimon-ai/po-user-feedback/extensions/migrations.sqlite';
import models from '@agimon-ai/po-user-feedback/extensions/models.sqlite';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';

import { createFeedbackRoot } from '../../../../../../layers/agent/po-user-feedback/src/services/feedbackRoot';
import { createFeedbackSession } from '../../../../../../layers/agent/po-user-feedback/src/services/feedbackSession';
import { createFeedbackStore } from '../../../../../../layers/agent/po-user-feedback/src/services/feedbackStore';
import { DurableObjectDatabase } from '../../../src/composition/durableObjectDatabase';

const [feedbackMigration] = migrations;
export class FeedbackProbe {
  readonly #database;
  constructor(state: DurableObjectState) {
    const db = createPoDb({
      connection: fromSqliteDatabase(new DurableObjectDatabase(state.storage), DURABLE_OBJECT_SQLITE_DB_CAPABILITIES),
    });
    this.#database = db.namespace(feedbackMigration.prefix, { ownerPackage: '@agimon-ai/po-user-feedback' });
  }
  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const id = searchParams.get('id') ?? '';
    const now = () => Number(searchParams.get('time') ?? 1000);
    await this.#database.migrate(feedbackMigration.migrations, { sqlite: models });
    const store = await createFeedbackStore({ database: scopedNamespace(this.#database), now });
    const errors: string[] = [];
    const keys: string[] = [];
    const failure = Promise.withResolvers<void>();
    const onError = (error: unknown) => {
      errors.push(String(error));
      failure.resolve();
    };
    const root = await createFeedbackRoot({ store, now, onError });
    const session = createFeedbackSession({
      root,
      sessionId: 'owner',
      onError,
      session: {
        async admitMessage(_message, _mode, key) {
          keys.push(String(key));
          if (pathname.endsWith('/offline')) throw new Error('offline');
        },
      },
    });
    try {
      switch (pathname.slice(pathname.lastIndexOf('/'))) {
        case '/ask':
          return Response.json(
            await session.ask('tool', {
              questions: [
                {
                  question: 'Proceed?',
                  header: 'Next',
                  options: [
                    { label: 'Yes', description: 'Go' },
                    { label: 'No', description: 'Stop' },
                  ],
                },
              ],
            }),
          );
        case '/cards':
          return Response.json(await session.cards());
        case '/foreign':
          return Response.json(
            await root.decline('other', id, 1).then(
              () => false,
              (error: Error) => error.message,
            ),
          );
        case '/rollback':
          return Response.json(
            await this.#database.connection
              .transaction(async (tx) => {
                await tx.run('DELETE FROM ' + feedbackMigration.prefix + '_records WHERE id = ?', id);
                throw new Error('rollback');
              })
              .catch((error: Error) => error.message),
          );
        case '/answer':
          await session.answer(id, 1, [{ questionIndex: 0, kind: 'option', answer: 'Yes' }]);
          break;
        case '/decline':
          await session.decline(id, 1);
          break;
        case '/withdraw':
          await session.withdraw(id);
          break;
        case '/retry':
          return Response.json(
            await session.decline(id, 1).then(
              () => false,
              (error: Error) => error.message,
            ),
          );
        case '/offline':
        case '/connect':
          session.start();
          // Disposal detaches the binding, so wait for the full offline retry sequence first.
          if (pathname.endsWith('/offline')) await failure.promise;
          else await new Promise((resolve) => setTimeout(resolve, 0));
          break;
        default:
          return new Response(null, { status: 404 });
      }
    } finally {
      await root.dispose();
      session.dispose();
    }
    return Response.json({ keys, errors, record: await store.get(id) });
  }
}
export const worker = {
  fetch(request: Request, env: { PROBE: DurableObjectNamespace }) {
    return env.PROBE.get(env.PROBE.idFromName(new URL(request.url).pathname.split('/')[1]!)).fetch(request.url);
  },
};
export default worker;
