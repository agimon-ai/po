import {
  PO_POSITION_BLOCKERS_CONTRACT,
  PO_LEGACY_BLOCKER_SOURCE_CONTRACT,
  type PoLegacyBlockerSourceService,
} from '@agimon-ai/po-core/hubChannel';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_CONTRACT } from '@agimon-ai/po-db';
import { PO_DB_STATUS_CONTRACT, type PoDbHandle } from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import bundles, { models } from '../../generated/migrations';
import { FEEDBACK_BLOCKERS_DISABLED_ENV, FEEDBACK_TEXT } from '../../src/constants/feedback';
const [feedback] = bundles;
import hostRoot from '../../src/extensions/(backend)/root.server';
import { FEEDBACK_ROOT_SERVICE } from '../../src/services/feedbackRoot/type';
import { createFeedbackSession } from '../../src/services/feedbackSession';

/** A host scope: po/db is bound, so usePoDb binds at once; provided contracts are recorded. */
function hostScope(db: PoDbHandle) {
  const raw = db.namespace(feedback.prefix, { ownerPackage: feedback.ownerPackage });
  const admission = raw.migrate(feedback.migrations, models).then(() => scopedNamespace(raw));
  const provided = new Map<unknown, unknown>();
  const owned: (() => unknown)[] = [];
  const bound = new Map<unknown, unknown>([
    [PO_DB_SCOPED_CONTRACT, admission],
    [PO_DB_STATUS_CONTRACT, { status: 'ready' }],
  ]);
  let withdraw!: () => void;
  let rebind!: () => void;
  const scope = {
    owner: { packageName: feedback.ownerPackage },
    level: 'host',
    resolve: (contract: unknown) => provided.get(contract) ?? bound.get(contract),
    follow: (contract: unknown, attach: (value: unknown) => (() => void) | void) => {
      const value = bound.get(contract);
      let cleanup = value === undefined ? undefined : attach(value);
      if (contract === PO_DB_SCOPED_CONTRACT) {
        withdraw = () => cleanup?.();
        rebind = () => {
          cleanup = attach(admission);
        };
      }
      return () => cleanup?.();
    },
    own: (cleanup: () => unknown) => void owned.push(cleanup),
    provide: async (contract: unknown, value: unknown) => {
      provided.set(contract, value);
      return () => void provided.delete(contract);
    },
  };
  const settle = () => Promise.all(owned.map((cleanup) => cleanup()));
  return {
    scope,
    provided,
    settle,
    withdraw: () => {
      withdraw();
      return settle();
    },
    rebind: () => {
      rebind();
      return settle();
    },
  };
}

async function mount(db: PoDbHandle, environment: Record<string, string> = {}) {
  const harness = hostScope(db);
  const onNotice = vi.fn();
  const host = { scope: 'host', context: { environment, onNotice } };
  const lifetime = Effect.runSync(Scope.make());
  const built = await Effect.runPromise(
    Layer.buildWithScope(hostRoot.layer, lifetime).pipe(
      Effect.provideContext(
        Context.make(PO_SERVER_HOST_CONTRACT, host as never).pipe(
          Context.add(PO_SERVER_SCOPE_CONTRACT, harness.scope as never),
          Context.add(PO_DB_STATUS_CONTRACT, { status: 'ready' } as never),
          Context.add(PoInvocation, { runExit: Effect.runPromiseExit }),
        ),
      ),
    ),
  );
  return {
    root: Context.get(built, hostRoot.tag),
    provided: harness.provided,
    withdraw: harness.withdraw,
    rebind: harness.rebind,
    onNotice,
    close: async () => {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      await harness.settle();
    },
  };
}

describe.each(['sqlite', 'postgres'])('feedback po/db namespace %s', (dialect) => {
  const open = async () => createTestPoDb(dialect === 'sqlite' ? ':memory:' : await openPgliteConnection());
  it('starts empty and removes purged session rows', async () => {
    const db = await open();
    const opened = await mount(db);
    await db.connection.run(
      `INSERT INTO ${feedback.prefix}_records (id, session_id, tool_call_id, questions_json, state, revision, created_at, expires_at) VALUES ('x', 'gone', 't', '[]', 'answered', 1, 1, 2)`,
    );
    await db.notifySessionRemoved('gone');
    expect(await db.connection.get(`SELECT count(*) AS n FROM ${feedback.prefix}_records`)).toEqual({ n: 0 });
    await opened.withdraw();
    expect(opened.provided.has(FEEDBACK_ROOT_SERVICE)).toBe(false);
    await db.connection.run(
      `INSERT INTO ${feedback.prefix}_records (id, session_id, tool_call_id, questions_json, state, revision, created_at, expires_at) VALUES ('y', 'missed', 't', '[]', 'answered', 1, 1, 2)`,
    );
    await db.notifySessionRemoved('missed');
    expect(await db.connection.get(`SELECT count(*) AS n FROM ${feedback.prefix}_records`)).toEqual({ n: 1 });
    await opened.rebind();
    expect(opened.provided.get(FEEDBACK_ROOT_SERVICE)).toBeDefined();
    expect(opened.provided.get(FEEDBACK_ROOT_SERVICE)).not.toBe(opened.root);
    expect(await db.connection.get(`SELECT count(*) AS n FROM ${feedback.prefix}_records`)).toEqual({ n: 0 });
    await opened.close();
    await db.close();
  }, 30_000);

  it('pauses new blockers via host env while keeping existing ones readable and resolvable across restart', async () => {
    const request = {
      blocker: { action: 'Publish the page', decision: 'May I?' },
      questions: [
        {
          question: 'May I?',
          header: 'Publish',
          options: [
            { label: 'Yes', description: 'Go' },
            { label: 'No', description: 'Wait' },
          ],
        },
      ],
    };
    const answers = [{ questionIndex: 0, kind: 'option' as const, answer: 'Yes' }];
    const sessionFor = (root: NonNullable<Awaited<ReturnType<typeof mount>>['root']>) =>
      createFeedbackSession({
        root,
        sessionId: 'worker',
        session: { admitMessage: vi.fn(async () => undefined) },
        onError: vi.fn(),
      } as never);
    const db = await open();
    const first = await mount(db);
    const existing = await sessionFor(first.root!).raise('existing', request);
    expect(first.provided.has(PO_POSITION_BLOCKERS_CONTRACT)).toBe(false);
    const firstPositionBlockers = first.provided.get(PO_LEGACY_BLOCKER_SOURCE_CONTRACT) as PoLegacyBlockerSourceService;
    expect((await firstPositionBlockers.open()).records.map(({ id }) => id)).toEqual([existing.id]);
    await first.close();

    const paused = await mount(db, { [FEEDBACK_BLOCKERS_DISABLED_ENV]: '1' });
    expect(paused.onNotice).toHaveBeenCalledWith(expect.stringContaining(FEEDBACK_BLOCKERS_DISABLED_ENV));
    const pausedSession = sessionFor(paused.root!);
    await expect(pausedSession.raise('new-while-paused', request)).rejects.toThrow(FEEDBACK_TEXT.blockerPaused);
    expect((await paused.root!.cards('worker')).map(({ id }) => id)).toEqual([existing.id]);
    const pausedPositionBlockers = paused.provided.get(
      PO_LEGACY_BLOCKER_SOURCE_CONTRACT,
    ) as PoLegacyBlockerSourceService;
    expect((await pausedPositionBlockers.open()).records.map(({ id }) => id)).toEqual([existing.id]);
    expect(await paused.root!.blockers!.get(existing.id)).toMatchObject({ id: existing.id, state: 'open' });
    await pausedSession.answer(existing.id, 1, answers, true);
    expect(await pausedPositionBlockers.open()).toMatchObject({ coverage: { state: 'ready' }, records: [] });
    await expect(pausedSession.raise('after-resolve', request)).rejects.toThrow(FEEDBACK_TEXT.blockerPaused);
    await paused.close();

    const resumed = await mount(db, { [FEEDBACK_BLOCKERS_DISABLED_ENV]: '0' });
    expect(resumed.onNotice).not.toHaveBeenCalled();
    const next = await sessionFor(resumed.root!).raise('resumed', request);
    const resumedPositionBlockers = resumed.provided.get(
      PO_LEGACY_BLOCKER_SOURCE_CONTRACT,
    ) as PoLegacyBlockerSourceService;
    expect((await resumedPositionBlockers.open()).records.map(({ id }) => id)).toEqual([next.id]);
    await resumed.close();
    await db.close();
  }, 30_000);
});
