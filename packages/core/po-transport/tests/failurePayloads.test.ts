import {
  contractFingerprint,
  createLiveValue,
  definePoContract,
  memoryLinkPair,
  PoProtocolError,
  poForbidden,
  UPDATE_REQUIRED,
} from '@agimon-ai/po-contract';
import { Cause, Effect, Exit } from 'effect';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPoProtocolServer } from '../src/services/poTransport';
import { WIRE_VERSION } from '../src/services/poTransport/wire';

// Clone the Effect namespace so the synthetic exit tests can replace just the dispatch runner.
vi.mock('effect', async (importOriginal) => {
  const effect = await importOriginal<typeof import('effect')>();
  return { ...effect, Effect: { ...effect.Effect } };
});

// Headless WS v2 failure frames. Typed failures are frozen exactly; an unknown exception (decision D1) reaches the
// holder as `failed` with fixed text, and its cause goes only to the server's private `onError`.
const FAILED_TEXT = 'The Po server could not complete the request.';
const SENTINEL = 'sk-sentinel-/Users/secret/path';

const Probe = definePoContract('po.test.failures', {
  version: 1,
  params: { id: Type.String() },
  state: { count: Type.Number() },
  methods: {
    typed: { result: Type.Number() },
    unknown: { result: Type.Number() },
    strict: { args: Type.Number(), result: Type.Number() },
    hang: { result: Type.Number() },
  },
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function wire() {
  const reported: unknown[] = [];
  const requests: (string | undefined)[] = [];
  const server = createPoProtocolServer<{ user: string }>({
    name: 'failures',
    onError: (error, request) => {
      reported.push(error);
      requests.push(request);
    },
  });
  server.serve(Probe, (params) => {
    if (params.id === 'forbidden') throw poForbidden('No probe here');
    if (params.id === 'crash') throw new Error(`factory ${SENTINEL}`);
    return {
      count: createLiveValue(0),
      async typed() {
        throw new PoProtocolError({ code: 'invalid', message: 'Typed refusal.', reason: 'typed-reason' });
      },
      async unknown() {
        throw new Error(`handler ${SENTINEL}`);
      },
      async strict(by: number) {
        return by;
      },
      hang(call: { signal?: AbortSignal }) {
        // The abort can land before the handler starts, so a well-behaved handler checks the signal first.
        return new Promise((_, reject) => {
          if (call.signal?.aborted) reject(call.signal.reason);
          call.signal?.addEventListener('abort', () => reject(call.signal?.reason));
        });
      },
    };
  });
  cleanups.push(() => server.close());
  const [serverEnd, clientEnd] = memoryLinkPair();
  server.accept(serverEnd, { user: 'ada' });
  const frames: unknown[][] = [];
  clientEnd.onMessage((bytes) => frames.push(JSON.parse(decoder.decode(bytes)) as unknown[]));
  const send = (frame: unknown[]) => clientEnd.send(encoder.encode(JSON.stringify(frame)));
  send(['h', WIRE_VERSION]);
  const frame = async (tag: string, id: number) => {
    await expect.poll(() => frames.find((f) => f[0] === tag && f[1] === id)).toBeDefined();
    return frames.find((f) => f[0] === tag && f[1] === id)!;
  };
  const hold = async (id: number, params: Record<string, unknown>, fingerprint = contractFingerprint(Probe)) => {
    send(['H', id, Probe.name, fingerprint, params]);
  };
  return { send, frame, hold, reported, requests };
}

describe('WS v2 failure payload baseline', () => {
  it('refuses an unserved contract with not_found', async () => {
    const { send, frame } = wire();
    send(['H', 1, 'po.test.missing', 'x', {}]);
    expect(await frame('f', 1)).toEqual(['f', 1, 'not_found', 'po.test.missing is not served.']);
  });

  it('refuses another fingerprint with update_required', async () => {
    const { frame, hold } = wire();
    await hold(1, { id: 'a' }, 'stale');
    expect(await frame('f', 1)).toEqual([
      'f',
      1,
      UPDATE_REQUIRED,
      `The Po server runs other protocol code for ${Probe.name}.`,
    ]);
  });

  it('forwards a typed factory refusal with its code and message', async () => {
    const { frame, hold } = wire();
    await hold(1, { id: 'forbidden' });
    const expected = poForbidden('No probe here');
    expect(await frame('f', 1)).toEqual(['f', 1, expected.code, expected.message]);
  });

  it('sends an unknown factory exception as failed with fixed text and reports the cause privately', async () => {
    const { frame, hold, reported, requests } = wire();
    await hold(1, { id: 'crash' });
    const sent = await frame('f', 1);
    expect(sent).toEqual(['f', 1, 'failed', FAILED_TEXT]);
    expect(JSON.stringify(sent)).not.toContain(SENTINEL);
    expect(reported).toEqual([expect.objectContaining({ message: `factory ${SENTINEL}` })]);
    expect(requests).toEqual(['po.test.failures']);
  });

  it('forwards a typed call failure and rejects invalid arguments', async () => {
    const { send, frame, hold } = wire();
    await hold(1, { id: 'a' });
    await frame('b', 1);
    send(['c', 10, 1, 'typed', null]);
    send(['c', 11, 1, 'strict', 'nope']);
    send(['c', 12, 1, 'missing', null]);
    expect(await frame('e', 10)).toEqual(['e', 10, 'invalid', 'Typed refusal.', 'typed-reason']);
    expect(await frame('e', 11)).toEqual([
      'e',
      11,
      'invalid',
      `${Probe.name}.strict: invalid arguments (/ must be number)`,
    ]);
    expect(await frame('e', 12)).toEqual(['e', 12, 'not_found', 'No missing on hold 1.']);
  });

  it('sends an unknown call exception as failed with fixed text and reports the cause privately', async () => {
    const { send, frame, hold, reported, requests } = wire();
    await hold(1, { id: 'a' });
    await frame('b', 1);
    send(['c', 10, 1, 'unknown', null]);
    const sent = await frame('e', 10);
    expect(sent).toEqual(['e', 10, 'failed', FAILED_TEXT]);
    expect(JSON.stringify(sent)).not.toContain(SENTINEL);
    expect(reported).toEqual([expect.objectContaining({ message: `handler ${SENTINEL}` })]);
    expect(requests).toEqual(['po.test.failures.unknown']);
  });

  it.each(['mixed', 'defect'] as const)('masks a synthetic %s dispatch cause', async (kind) => {
    const { send, frame, hold, reported } = wire();
    await hold(1, { id: 'a' });
    await frame('b', 1);
    const defect = Cause.die(new PoProtocolError({ code: 'invalid', message: SENTINEL }));
    const runPromiseExit = Effect.runPromiseExit;
    const spy = vi.spyOn(Effect, 'runPromiseExit').mockImplementationOnce(async (effect, options) => {
      const exit = await runPromiseExit(effect, options);
      if (Exit.isSuccess(exit)) throw new Error('Expected a typed dispatch failure');
      return Exit.failCause(kind === 'mixed' ? Cause.combine(exit.cause, defect) : defect);
    });
    try {
      send(['c', 10, 1, 'typed', null]);
      expect(await frame('e', 10)).toEqual(['e', 10, 'failed', FAILED_TEXT]);
      expect(reported).toHaveLength(1);
      expect(Cause.isCause(reported[0])).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('answers a caller abort with aborted', async () => {
    const { send, frame, hold } = wire();
    await hold(1, { id: 'a' });
    await frame('b', 1);
    send(['c', 10, 1, 'hang', null]);
    send(['x', 10]);
    expect(await frame('e', 10)).toEqual(['e', 10, 'aborted', 'The caller aborted.']);
  });
});
