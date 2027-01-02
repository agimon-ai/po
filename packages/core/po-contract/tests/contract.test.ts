import { Effect, Fiber, Scope } from 'effect';
import { Type } from 'typebox';
import { describe, expect, it } from 'vitest';

import {
  contractFingerprint,
  createTextLink,
  definePoContract,
  ExecutionEnvFactory,
  FileSystem,
  HostRuntime,
  memoryLinkPair,
  PO_FILE_LIMITS,
  Protocol,
  PROTOCOL_LINK_BUFFER_LIMIT,
  Shell,
  Sqlite,
  webSocketLink,
  type WebSocketLike,
} from '../src/exports';
import {
  abortSignalToFiber,
  BACKGROUND_CONTEXT,
  contextFromScope,
  createContextKey,
  withCancel,
  withContextValue,
} from '../src/exports/context';
import { applyImmutable, decoder, diffRevisions, encoder, track } from '../src/exports/delta';
import { copyJson, isJsonValue } from '../src/exports/json';
import { defineServiceContract, snapshotServiceContract } from '../src/exports/serverContract';
import { validateSqliteSchemaPrefix } from '../src/exports/sqlite';

describe('@agimon-ai/po-contract', () => {
  it('snapshots runtime identity and description without carrying plugin policy', () => {
    const source = { name: 'po/read', scope: 'workspace' as const, description: 'Read notes.', policyClass: 'private' };
    const key = snapshotServiceContract(source);
    source.name = 'po/other';
    expect(key.key).toBe('po/read');
    expect(key.po).toEqual({ id: 'po/read', scope: 'workspace', description: 'Read notes.' });
    expect(snapshotServiceContract({ name: 'legacy', scope: 'session' }).description).toBeUndefined();
    expect(() => snapshotServiceContract({ name: 'legacy', scope: 'global' as never })).toThrow('renamed');
  });
  it('preserves Effect identity, Brain metadata and policy on authored services', () => {
    const declare = defineServiceContract<{ read(): string }>();
    const metadata = { scope: 'session', description: 'Read notes.', policyClass: 'notes' } as const;
    const notes = declare('po/notes', metadata);
    expect(notes.po).toEqual({ id: 'po/notes', ...metadata });
    expect(notes.description).toBe(metadata.description);
    expect(Effect.runSync(Effect.provideService(notes, notes, { read: () => 'ok' })).read()).toBe('ok');
    expect(() => declare(' ', metadata)).toThrow('nonblank id');
    expect(() => declare('po/notes', { ...metadata, description: '  ' })).toThrow('nonblank description');
    expect(() => declare('po/notes', { ...metadata, scope: 'other' as 'host' })).toThrow('scope');
  });
  it('publishes file limits in bytes', () => {
    expect(PO_FILE_LIMITS).toEqual({
      r2MaxBytes: 33_554_432,
      rangedVideoMaxBytes: 134_217_728,
      inlineCacheLimit: 131_072,
      sessionInlineBudget: 16_777_216,
      spreadsheetMaxBytes: 26_214_400,
    });
  });

  it('computes deterministic 16-hex-char contractFingerprint', () => {
    const c1 = definePoContract('test/counter', {
      version: 1,
      params: { id: Type.String() },
      state: { count: Type.Number() },
      methods: { inc: { args: Type.Object({ by: Type.Number() }), result: Type.Number() } },
    });
    const c2 = definePoContract('test/counter', {
      version: 2,
      params: { id: Type.String() },
      state: { count: Type.Number() },
      methods: { inc: { args: Type.Object({ by: Type.Number() }), result: Type.Number() } },
    });
    const fp1 = contractFingerprint(c1);
    const fp2 = contractFingerprint(c2);
    expect(fp1).toMatch(/^[0-9a-f]{16}$/);
    expect(fp1).toBe(contractFingerprint(c1));
    expect(fp2).not.toBe(fp1);
  });

  it('tracks, encodes, decodes, and applies delta ops', () => {
    const tracker = track({ count: 0, text: 'hi', items: [1, 2] });
    const change = tracker.beginChange();
    change.state.count = 1;
    change.state.text = 'hi!';
    change.state.items.push(3);
    const prepared = change.prepare();
    tracker.adopt(prepared);

    const enc = encoder();
    const dec = decoder();
    const wire = enc.encode(prepared.ops);
    const decoded = dec.decode(wire);
    const applied = applyImmutable({ count: 0, text: 'hi', items: [1, 2] }, decoded);
    expect(applied).toEqual({ count: 1, text: 'hi!', items: [1, 2, 3] });

    const diffOps = diffRevisions({ a: 1 }, { a: 2, b: 'x' });
    expect(applyImmutable({ a: 1 }, diffOps)).toEqual({ a: 2, b: 'x' });
  });

  it('supports context values, scope cancellation, and abortSignalToFiber', async () => {
    const key = createContextKey<string>('demo');
    const ctx = withContextValue(key, 'ok', BACKGROUND_CONTEXT);
    expect(ctx.value(key)).toBe('ok');

    let capturedSignal: AbortSignal | undefined;
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scopedCtx = yield* contextFromScope();
          capturedSignal = scopedCtx.abortSignal;
          expect(capturedSignal?.aborted).toBe(false);
        }),
      ),
    );
    expect(capturedSignal?.aborted).toBe(true);

    const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
    let interrupted = false;
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const fiber = yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              interrupted = true;
            }),
          ),
          Effect.forkIn(scope),
        );
        const detach = abortSignalToFiber(context.abortSignal, fiber);
        yield* Effect.yieldNow;
        cancel(new Error('stop'));
        yield* Fiber.await(fiber);
        detach();
        yield* Scope.close(scope, Effect.void as never);
      }),
    );
    expect(interrupted).toBe(true);
  });

  it('provides json, sqlite, memoryLinkPair, and host Context.Service tags', async () => {
    expect(isJsonValue({ ok: [1, 'a', true, null] })).toBe(true);
    expect(copyJson({ a: 1 })).toEqual({ a: 1 });
    expect(() => validateSqliteSchemaPrefix('valid_prefix')).not.toThrow();
    expect(() => validateSqliteSchemaPrefix('sqlite_bad')).toThrow();

    expect(Sqlite.key).toBe('po/sqlite');
    expect(FileSystem.key).toBe('po/fs');
    expect(Shell.key).toBe('po/shell');
    expect(HostRuntime.key).toBe('po/host-runtime');
    expect(ExecutionEnvFactory.key).toBe('po/execution-env');
    expect(Protocol.key).toBe('po/protocol');

    const [a, b] = memoryLinkPair();
    const received = new Promise<string>((resolve) => {
      b.onMessage((msg) => resolve(new TextDecoder().decode(msg)));
    });
    a.send(new TextEncoder().encode('hello'));
    expect(await received).toBe('hello');
    a.close();
  });

  it('closes a text link and drops its buffers when an unread peer passes the message bound', () => {
    const sent: string[] = [];
    let portClosed = 0;
    const port = createTextLink({ send: (text) => sent.push(text), close: () => portClosed++ }, { waitForPeer: true });
    let linkClosed = 0;
    port.link.onClose(() => linkClosed++);
    // Nobody listens yet: received messages queue up to the bound, then the link closes.
    for (let index = 0; index <= PROTOCOL_LINK_BUFFER_LIMIT.messages; index++) port.deliver(`[${index}]`);
    expect(linkClosed).toBe(1);
    expect(portClosed).toBe(1);
    const heard: Uint8Array[] = [];
    port.link.onMessage((message) => heard.push(message));
    expect(heard).toEqual([]);

    // A held greeting is bounded the same way.
    const greeting = createTextLink({ send: (text) => sent.push(text), close: () => undefined }, { waitForPeer: true });
    let greetingClosed = 0;
    greeting.link.onClose(() => greetingClosed++);
    const one = new TextEncoder().encode('[0]');
    for (let index = 0; index <= PROTOCOL_LINK_BUFFER_LIMIT.messages; index++) greeting.link.send(one);
    expect(greetingClosed).toBe(1);
    expect(sent.filter((text) => text === '[0]')).toEqual([]);
  });

  it('closes a connecting WebSocket link once queued sends pass the byte bound', () => {
    const listeners = new Map<string, (event?: { data: unknown }) => void>();
    let closed = 0;
    const socket: WebSocketLike = {
      readyState: 0,
      send: () => {
        throw new Error('a connecting socket must not send');
      },
      close: () => closed++,
      addEventListener: (type: string, listener: (event?: { data: unknown }) => void) => listeners.set(type, listener),
    } as WebSocketLike;
    const link = webSocketLink(socket);
    let linkClosed = 0;
    link.onClose(() => linkClosed++);
    const big = new TextEncoder().encode(`"${'x'.repeat(1024 * 1024)}"`);
    for (let index = 0; index < 9 && linkClosed === 0; index++) link.send(big);
    expect(linkClosed).toBe(1);
    expect(closed).toBe(1);
  });
});
