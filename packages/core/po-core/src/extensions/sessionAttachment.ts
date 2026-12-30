import { Context, Effect, type Scope } from 'effect';

import type { PoGenerationGate } from '../server/generationGate';

declare const brand: unique symbol;
export interface SessionAttachmentHandle {
  readonly [brand]: true;
}
export interface SessionAttachment<T> {
  /** Acquire in the consuming session layer, never publish the returned capability. */
  readonly attach: (create: () => T) => Effect.Effect<SessionAttachmentHandle, never, Scope.Scope>;
  readonly get: (handle: SessionAttachmentHandle) => T;
  readonly detach: (handle: SessionAttachmentHandle) => Effect.Effect<void>;
}
interface Owner {
  readonly level: 'workspace' | 'session';
  readonly workspace: object;
  readonly incarnation: object;
  readonly generation: object;
  readonly admits: (candidate: Owner) => boolean;
  readonly open: () => boolean;
  readonly revoked: () => boolean;
}
const Generation = Context.Service<Owner>('po/internal/attachment-generation');
const minted = new WeakSet<Owner>();

/** @internal Only the private mount context carries this identity. */
export function attachmentBase(
  base: Context.Context<never>,
  level: Owner['level'] | 'host',
  workspace: object,
  incarnation: object,
  gate: PoGenerationGate,
): Context.Context<never> {
  if (level === 'host') return base;
  const owner: Owner = Object.freeze({
    level,
    workspace,
    incarnation,
    generation: Object.freeze({}),
    // Verify in the mounting runtime, even when a plugin imports another copy of the helper.
    admits: (candidate: Owner) => minted.has(candidate) && candidate.workspace === workspace,
    open: () => gate.open,
    revoked: () => gate.revocationSignal.aborted || gate.signal.aborted,
  });
  minted.add(owner);
  return Context.add(base, Generation, owner) as Context.Context<never>;
}
const current = (level: Owner['level']) =>
  Effect.gen(function* () {
    const found = yield* Effect.serviceOption(Generation);
    if (found._tag === 'None' || found.value.level !== level || !found.value.open())
      return yield* Effect.die(new Error('Expected live ' + level + ' generation'));
    return found.value;
  });

/** Allocate once in a workspace layer. Cleanup cannot require a session context. */
export function makeSessionAttachment<T>(
  dispose: (value: T) => Effect.Effect<void>,
): Effect.Effect<SessionAttachment<T>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const provider = yield* current('workspace');
    // The frozen owner is the runtime's unique (incarnation, generation) pair.
    const entries = new Map<Owner, { handle: SessionAttachmentHandle; value: T }>();
    const owners = new WeakMap<SessionAttachmentHandle, Owner>();
    let closed = false;
    const detach = (handle: SessionAttachmentHandle) =>
      Effect.uninterruptible(
        Effect.suspend(() => {
          const owner = owners.get(handle);
          if (!owner) return Effect.void;
          const entry = entries.get(owner);
          if (entry?.handle !== handle) return Effect.void;
          entries.delete(owner);
          owners.delete(handle);
          return dispose(entry.value);
        }),
      );
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        closed = true;
        // One defective disposer must not strand other attachments.
        return [...entries.values()].reduce<Effect.Effect<void>>(
          (cleanup, { handle }) => Effect.ensuring(cleanup, detach(handle)),
          Effect.void,
        );
      }),
    );
    return {
      attach: (create) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const owner = yield* current('session');
            if (closed || !provider.open() || !provider.admits(owner))
              return yield* Effect.die(new Error('Session attachment provider unavailable'));
            if (entries.has(owner)) return yield* Effect.die(new Error('Generation already attached'));
            const handle = Object.freeze({}) as SessionAttachmentHandle;
            entries.set(owner, { handle, value: create() });
            owners.set(handle, owner);
            return handle;
          }),
          detach,
        ),
      get(handle) {
        const owner = owners.get(handle);
        const entry = owner && entries.get(owner);
        if (!owner || entry?.handle !== handle || closed || provider.revoked() || owner.revoked())
          throw new Error('Stale session attachment');
        return entry.value;
      },
      detach,
    } satisfies SessionAttachment<T>;
  });
}
