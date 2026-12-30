import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Exit, Scope } from 'effect';
import { expect, it } from 'vitest';

import { defineRoot } from '../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../src/extensions/effectServerPlugin';
import {
  attachmentBase,
  makeSessionAttachment,
  type SessionAttachment,
  type SessionAttachmentHandle,
} from '../../src/extensions/sessionAttachment';
import { makeGenerationGate } from '../../src/server/generationGate';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoServerHost } from '../../src/services/serverHost';

function mount(level: 'session' | 'workspace', workspace: object, incarnation = {}) {
  const gate = makeGenerationGate({ generationId: 1 });
  const context = attachmentBase(Context.empty(), level, workspace, incarnation, gate);
  const scope = Effect.runSync(Scope.make());
  return {
    gate,
    run: <T>(effect: Effect.Effect<T, never, Scope.Scope>) =>
      Effect.runPromise(Scope.provide(Effect.provide(effect, context), scope)),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
}

it('isolates overlapping generations, rejects forged and revoked handles and refuses admission during drain', async () => {
  const workspace = {},
    session = {};
  const provider = mount('workspace', workspace);
  const disposed: string[] = [];
  const registry = await provider.run(
    makeSessionAttachment<string>((value) =>
      Effect.sync(() => {
        disposed.push(value);
      }),
    ),
  );
  const old = mount('session', workspace, session),
    next = mount('session', workspace, session),
    foreign = mount('session', {});
  const first = await old.run(registry.attach(() => 'old'));
  const second = await next.run(registry.attach(() => 'next'));
  expect(() => registry.get({ ...second })).toThrow('Stale');
  await expect(foreign.run(registry.attach(() => 'foreign'))).rejects.toThrow();
  await old.gate.drain(0);
  expect(() => registry.get(first)).toThrow('Stale');
  await old.close();
  expect(registry.get(second)).toBe('next');
  const lease = provider.gate.admitRequest()!;
  const draining = provider.gate.drain(1000);
  await expect(next.run(registry.attach(() => 'late'))).rejects.toThrow();
  lease.release();
  await draining;
  await provider.close();
  expect(() => registry.get(second)).toThrow('Stale');
  await Promise.all([next.close(), foreign.close(), Effect.runPromise(registry.detach(second))]);
  expect(disposed).toEqual(['old', 'next']);
});

it('rolls back a failed layer and reconstructs attachments on wake with the same session ID', async () => {
  const workspace = await PoServerScope.open('workspace');
  const platform = createNodePlatform();
  const context = { cwd: '/repo', onNotice: () => {} };
  const host = createPoServerHost({ scope: 'workspace', context: { ...context, scope: 'workspace' } });
  const disposed: number[] = [];
  const handles: SessionAttachmentHandle[] = [];
  let registry!: SessionAttachment<number>;
  try {
    await workspace.serve({ host, platform });
    await workspace.install([
      defineEffectServerPlugin({
        name: 'provider',
        workspace: {
          roots: [
            defineRoot(
              Effect.gen(function* () {
                registry = yield* makeSessionAttachment<number>((value) =>
                  Effect.sync(() => {
                    disposed.push(value);
                  }),
                );
              }),
            ),
          ],
          contributions: {},
        },
      }),
    ]);
    expect(registry).toBeDefined();
    for (const n of [0, 1, 2]) {
      const scope = await PoServerScope.open('session', workspace);
      const sessionHost = createPoServerHost({
        scope: 'session',
        context: { ...context, scope: 'session', sessionId: 'reopened' },
      });
      try {
        await scope.serve({ host: sessionHost, platform });
        const plugin = defineEffectServerPlugin({
          name: 'consumer',
          session: {
            roots: [
              defineRoot(
                Effect.gen(function* () {
                  handles.push(yield* registry.attach(() => n));
                  if (!n) return yield* Effect.die(new Error('rollback'));
                }),
              ),
            ],
            contributions: {},
          },
        });
        const install = scope.install([plugin]);
        if (n) {
          await install;
          expect(registry.get(handles[n]!)).toBe(n);
        } else {
          await install.catch(() => undefined);
          expect(disposed).toEqual([0]);
        }
      } finally {
        await scope.dispose();
        sessionHost.dispose();
      }
      expect(() => registry.get(handles[n]!)).toThrow('Stale');
    }
    expect(disposed).toEqual([0, 1, 2]);
  } finally {
    await workspace.dispose();
    host.dispose();
  }
});

it('cannot remove a reattachment on delayed release and disposes once under concurrent cancellation', async () => {
  const workspace = {};
  const provider = mount('workspace', workspace);
  const consumer = mount('session', workspace);
  const disposed: number[] = [];
  const registry = await provider.run(
    makeSessionAttachment<number>((value) =>
      Effect.sync(() => {
        disposed.push(value);
      }),
    ),
  );
  const first = await consumer.run(registry.attach(() => 1));
  await Effect.runPromise(registry.detach(first));
  const second = await consumer.run(registry.attach(() => 2));
  await Effect.runPromise(registry.detach(first));
  expect(registry.get(second)).toBe(2);
  await Promise.all([consumer.close(), provider.close(), Effect.runPromise(registry.detach(second))]);
  expect(disposed).toEqual([1, 2]);
});
