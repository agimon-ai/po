import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  createLiveValue,
  definePoContract,
  isUpdateRequired,
  poForbidden,
  type PoMutableLive,
  type ProtocolLink,
  memoryLinkPair,
  webSocketLink,
} from '@agimon-ai/po-contract';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
} from '../src/services/poTransport';

const Counter = definePoContract('po.test.counter', {
  version: 1,
  params: { id: Type.String() },
  state: { count: Type.Number(), text: Type.String() },
  methods: {
    bump: { args: Type.Number(), result: Type.Number() },
    wait: { result: Type.String() },
  },
});

const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface CapturedFrame {
  readonly dir: 'c2s' | 's2c';
  readonly raw: string;
  readonly parsed: unknown;
  readonly source: Parameters<ProtocolLink['send']>[1];
}

function tappedLinkPair(): {
  serverEnd: ProtocolLink;
  clientEnd: ProtocolLink;
  frames: CapturedFrame[];
} {
  const [serverEnd, clientEnd] = memoryLinkPair();
  const frames: CapturedFrame[] = [];
  const wrap = (end: ProtocolLink, dir: 'c2s' | 's2c'): ProtocolLink => ({
    send(message, source) {
      const raw = decoder.decode(message);
      let parsed: unknown = raw;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // keep raw
      }
      frames.push({ dir, raw, parsed, source });
      end.send(message);
    },
    onMessage: (listener) => end.onMessage(listener),
    close: () => end.close(),
    onClose: (listener) => end.onClose(listener),
  });
  return {
    serverEnd: wrap(serverEnd, 's2c'),
    clientEnd: wrap(clientEnd, 'c2s'),
    frames,
  };
}

/** Minimal Chord v4 refusal responder (~25 LOC) that forces a Chord 1.8 client into update_required. */
function attachChordV4RefusalResponder(link: ProtocolLink, incarnation = '00000000-0000-7000-8000-000000000002'): void {
  const send = (frame: unknown) => link.send(encoder.encode(JSON.stringify(frame)));
  let greeted = false;
  link.onMessage((bytes) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(bytes));
    } catch {
      link.close();
      return;
    }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') {
      link.close();
      return;
    }
    const [tag, arg] = parsed;
    if (tag === 'h' && !greeted) {
      greeted = true;
      send(['h', 4, incarnation, 10000]);
      return;
    }
    if (tag === 'H' && typeof arg === 'number') {
      send([
        'f',
        arg,
        'b',
        {
          kind: 'chord',
          error: {
            code: 'contract_mismatch',
            message: 'The Po server requires a newer client.',
          },
        },
      ]);
    } else if (tag === 'p') {
      send(['P']);
    }
  });
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('Po wire v2 conformance against the Chord 1.8 baselines', () => {
  it('speaks every v2 frame: hello, hold, bind, delta, call, result, abort, error, failure, release, ack', async () => {
    const lives = new Map<string, { count: PoMutableLive<number>; text: PoMutableLive<string> }>();
    const server = createProtocolServer<{ user: string }>({ name: 'capture' });
    server.serve(Counter, (params) => {
      if (params.id === 'refused') throw poForbidden('No counter refused');
      const count = createLiveValue(0);
      const text = createLiveValue('');
      lives.set(params.id, { count, text });
      return {
        count,
        text,
        async bump(by) {
          count.replace(count.value + by);
          return count.value;
        },
        wait(call) {
          return new Promise((_, reject) => {
            call.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          });
        },
      };
    });
    cleanups.push(() => server.close());

    const { serverEnd, clientEnd, frames } = tappedLinkPair();
    server.accept(serverEnd, { user: 'ada' });
    const client = createProtocolClient({ openLink: async () => clientEnd });
    cleanups.push(() => client.dispose());

    await client.connect();
    const ref = await client.get(Counter, { id: 'a' });
    await ref.bump(2);
    expect(frames.flatMap(({ source }) => (source ? [source] : []))).toEqual([
      { frame: 'b', contract: Counter.name, rootReplacement: false },
      { frame: 's', contract: Counter.name, rootReplacement: false },
      { frame: 'r', contract: Counter.name, method: 'bump', rootReplacement: false },
    ]);
    lives.get('a')!.text.replace('hello world');
    await expect.poll(() => ref.text.value).toBe('hello world');

    const controller = new AbortController();
    const pending = ref.wait({ signal: controller.signal });
    await new Promise((r) => setTimeout(r, 15));
    controller.abort();
    await expect(pending).rejects.toBeDefined();

    // Trigger a refused hold ('f' frame)
    await expect(client.get(Counter, { id: 'refused' })).rejects.toBeDefined();

    ref.release();
    await new Promise((r) => setTimeout(r, 15));

    const tags = new Set(frames.map((f) => (Array.isArray(f.parsed) ? String(f.parsed[0]) : '')));
    for (const required of ['h', 'H', 'b', 's', 'c', 'r', 'x', 'e', 'f', 'R', 'a']) {
      expect(tags.has(required), `expected Po wire frame tag "${required}" in ${[...tags].join(',')}`).toBe(true);
    }
  });

  it('reports update_required against a Chord 1.8 server and stops reconnecting', async () => {
    let openCount = 0;
    const client = createProtocolClient({
      openLink: async () => {
        openCount += 1;
        const [serverEnd, clientEnd] = memoryLinkPair();
        attachChordV4RefusalResponder(serverEnd);
        return clientEnd;
      },
    });
    cleanups.push(() => client.dispose());

    const states: string[] = [];
    client.onConnectionStateChange(({ state }) => states.push(state));

    await client.connect();
    const ref = client.hold(Counter, { id: 'any' });
    await expect(ref.ready).rejects.toSatisfy(isUpdateRequired);
    expect(ref.status).toBe('gone');

    client.reportError(ref.error);
    expect(client.updateRequired).toBe(true);
    expect(states).toContain('update_required');
    await expect(client.connect()).rejects.toSatisfy(isUpdateRequired);
    expect(openCount).toBe(1);
  });

  it('streams a 10 KB growing string in fewer bytes than Chord 1.8', async () => {
    const lives = new Map<string, { count: PoMutableLive<number>; text: PoMutableLive<string> }>();
    const server = createProtocolServer<{ user: string }>({ name: 'bench' });
    server.serve(Counter, (params) => {
      const count = createLiveValue(0);
      const text = createLiveValue('');
      lives.set(params.id, { count, text });
      return {
        count,
        text,
        async bump(by) {
          count.replace(count.value + by);
          return count.value;
        },
        async wait() {
          return '';
        },
      };
    });
    cleanups.push(() => server.close());

    const { serverEnd, clientEnd, frames } = tappedLinkPair();
    server.accept(serverEnd, { user: 'ada' });
    const client = createProtocolClient({ openLink: async () => clientEnd });
    cleanups.push(() => client.dispose());

    await client.connect();
    const ref = await client.get(Counter, { id: 'stream' });
    const beforeIndex = frames.length;

    // 200 chunks x 51 bytes = 10,200 bytes (~10 KB) incremental assistant stream
    const chunk = 'The quick brown fox jumps over the lazy dog 01234.\n';
    let acc = '';
    for (let i = 0; i < 200; i += 1) {
      acc += chunk;
      lives.get('stream')!.text.replace(acc);
      if (i % 10 === 9) {
        await expect.poll(() => ref.text.value.length).toBe(acc.length);
      }
    }
    await expect.poll(() => ref.text.value.length).toBe(acc.length);

    const streamFrames = frames.slice(beforeIndex);
    const s2cBytes = streamFrames
      .filter((f) => f.dir === 's2c')
      .reduce((sum, f) => sum + encoder.encode(f.raw).byteLength, 0);
    const totalBytes = streamFrames.reduce((sum, f) => sum + encoder.encode(f.raw).byteLength, 0);

    const chordBaseline = JSON.parse(
      readFileSync(resolve(import.meta.dirname, 'fixtures/chord18StreamBaseline.json'), 'utf8'),
    ) as { s2cBytes: number };
    expect(s2cBytes).toBeGreaterThan(0);
    expect(s2cBytes).toBeLessThan(chordBaseline.s2cBytes);
    expect(totalBytes).toBeGreaterThan(s2cBytes);
  });
});

describe('Po protocol client cleanup', () => {
  it('stops processing queued frames before the socket acknowledges revocation', () => {
    const server = createProtocolServer<{ user: string }>({ name: 'queued' });
    const { serverEnd } = tappedLinkPair();
    const send = vi.fn();
    const close = vi.fn();
    let deliver!: (message: Uint8Array) => void;
    const principal = { user: 'ada' };
    server.accept(
      {
        ...serverEnd,
        send,
        close,
        onMessage(listener) {
          deliver = listener;
          return () => {};
        },
      },
      principal,
    );
    deliver(encoder.encode('["h",1]'));
    expect(send).toHaveBeenCalledOnce();
    server.revoke(principal, 4403, 'capabilities_changed');
    deliver(encoder.encode('["p"]'));
    expect(send).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(4403, 'capabilities_changed');
  });

  it('propagates terminal revocation without a generic bye racing the WebSocket close', async () => {
    const server = createProtocolServer<{ user: string }>({ name: 'revocation' });
    server.serve(Counter, () => ({
      count: createLiveValue(0),
      text: createLiveValue(''),
      bump: async (by) => by,
      wait: async () => '',
    }));
    cleanups.push(() => server.close());
    const principal = { user: 'ada' };
    const { serverEnd, clientEnd, frames } = tappedLinkPair();
    server.accept(serverEnd, principal);
    const client = createProtocolClient({ openLink: async () => clientEnd });
    cleanups.push(() => client.dispose());
    await client.connect();
    await client.get(Counter, { id: 'a' });
    const closes: unknown[][] = [];
    const sent: string[] = [];
    server.accept(
      webSocketLink({
        readyState: 1,
        send(text) {
          sent.push(text);
        },
        addEventListener() {},
        close(...args: unknown[]) {
          closes.push(args);
        },
      }),
      principal,
    );
    let disconnected: number | undefined;
    clientEnd.onClose(() => {
      disconnected = performance.now();
    });
    const start = performance.now();
    server.revoke(principal);
    const returned = performance.now();
    await Promise.resolve();
    expect(closes).toEqual([[4403, 'access_revoked']]);
    expect(sent).not.toContain('{"t":"bye"}');
    expect(frames.at(-1)?.parsed).toEqual(['f', expect.anything(), 'forbidden', 'Access was revoked.']);
    expect(client.connected).toBe(false);
    if (disconnected === undefined) throw new Error('Missing peer close');
    console.info('Node revoke (ms)', { synchronous: returned - start, peer: disconnected - start });
  });

  it('leaves no abort listener, waiter or heartbeat behind after get, abort and disconnect', async () => {
    const server = createProtocolServer<{ user: string }>({ name: 'cleanup' });
    server.serve(Counter, () => ({
      count: createLiveValue(0),
      text: createLiveValue(''),
      bump: async (by) => by,
      wait: (call) =>
        new Promise((_, reject) => call.signal?.addEventListener('abort', () => reject(new Error('aborted')))),
    }));
    cleanups.push(() => server.close());
    const [serverEnd, clientEnd] = memoryLinkPair();
    server.accept(serverEnd, { user: 'ada' });
    const client = createProtocolClient({ openLink: async () => clientEnd });
    cleanups.push(() => client.dispose());
    await client.connect();

    // A signal that outlives a successful get keeps none of get's listeners.
    const controller = new AbortController();
    let listening = 0;
    const add = controller.signal.addEventListener.bind(controller.signal);
    const remove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...args: Parameters<typeof add>) => {
      listening++;
      add(...args);
    }) as typeof add;
    controller.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      listening--;
      remove(...args);
    }) as typeof remove;
    const ref = await client.get(Counter, { id: 'a' }, { signal: controller.signal });
    expect(await ref.bump(2, { signal: controller.signal })).toBe(2);
    expect(listening).toBe(0);

    // A call pending at disconnect fails with the transport error and lets go of its listener.
    const pending = ref.wait({ signal: controller.signal });
    await new Promise((r) => setTimeout(r, 5));
    expect(listening).toBe(1);
    client.disconnect();
    await expect(pending).rejects.toMatchObject({ code: 'disconnected' });
    expect(listening).toBe(0);
    expect(client.connected).toBe(false);
  });

  it('closes a late self.open resource exactly once and skips handlers for calls cancelled while opening', async () => {
    let resolveOpen!: (value: { closed: number }) => void;
    const resource = { closed: 0 };
    const handlerEntered = vi.fn();
    const server = createProtocolServer<{ user: string }>({ name: 'late-open' });
    server.serve(Counter, (_params, _principal, self) => {
      self.open(
        () =>
          new Promise<{ closed: number }>((resolve) => {
            resolveOpen = resolve;
          }),
        (opened) => {
          opened.closed += 1;
        },
      );
      return {
        count: createLiveValue(0),
        text: createLiveValue(''),
        bump: async (by) => {
          handlerEntered(by);
          return by;
        },
        wait: async () => '',
      };
    });
    cleanups.push(() => server.close());
    const [serverEnd, clientEnd] = memoryLinkPair();
    server.accept(serverEnd, { user: 'ada' });
    const client = createProtocolClient({ openLink: async () => clientEnd });
    cleanups.push(() => client.dispose());
    await client.connect();

    const ref = client.hold(Counter, { id: 'late' });
    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf('function'));

    // Release hold before open completes, then resolve open late: resource must close once.
    ref.release();
    await new Promise((r) => setTimeout(r, 10));
    resolveOpen(resource);
    await vi.waitFor(() => expect(resource.closed).toBe(1));
    expect(handlerEntered).not.toHaveBeenCalled();
  });
});

it('queues state and calls behind one lease check and discards late approval on revoke', async () => {
  const server = createProtocolServer<{ user: string }>({ name: 'lease' });
  const count = createLiveValue(0);
  server.serve(Counter, () => ({
    count,
    text: createLiveValue(''),
    async bump(by) {
      count.replace(count.value + by);
      return count.value;
    },
    async wait() {
      return '';
    },
  }));
  cleanups.push(() => server.close());
  const { serverEnd, clientEnd, frames } = tappedLinkPair();
  let renewal: Promise<boolean> | undefined;
  const checks: string[] = [];
  const link = {
    ...serverEnd,
    authorizeConnection(direction: string) {
      checks.push(direction);
      return renewal ?? true;
    },
  };
  server.accept(link, { user: 'a' });
  const client = createProtocolClient({ openLink: async () => clientEnd });
  cleanups.push(() => client.dispose());
  await client.connect();
  const ref = await client.get(Counter, { id: 'a' });
  let resolveFirst!: (ok: boolean) => void;
  const first = new Promise<boolean>((resolve) => {
    resolveFirst = resolve;
  });
  checks.length = 0;
  renewal = first;
  count.replace(1);
  count.replace(2);
  const result = ref.bump(3);
  await expect.poll(() => frames.some((f) => Array.isArray(f.parsed) && f.parsed[0] === 'c')).toBe(true);
  expect(checks).toEqual(['outbound']);
  expect(ref.count.value).toBe(0);
  expect(count.value).toBe(2);
  renewal = undefined;
  resolveFirst(true);
  await expect(result).resolves.toBe(5);
  expect(ref.count.value).toBe(5);
  let resolveLate!: (ok: boolean) => void;
  const late = new Promise<boolean>((resolve) => {
    resolveLate = resolve;
  });
  renewal = late;
  const sent = frames.filter((f) => f.dir === 's2c').length;
  count.replace(6);
  server.revoke({ user: 'a' }, 4401);
  resolveLate(true);
  await late;
  expect(frames.filter((f) => f.dir === 's2c')).toHaveLength(sent);
});

it.each(['false', 'throw', 'reject'])(
  'fails closed on %s authorization even before a delayed close event',
  async (mode) => {
    const server = createProtocolServer({ name: 'fail-closed' });
    const closes: unknown[] = [];
    let deliver!: (message: Uint8Array) => void;
    let sends = 0;
    let approved = false;
    const link = {
      send() {
        sends++;
      },
      onClose() {},
      close(code?: number, reason?: string) {
        closes.push([code, reason]);
      },
      onMessage(listener: typeof deliver) {
        deliver = listener;
      },
      authorizeConnection(direction: string) {
        if (approved || direction === 'inbound') return true;
        if (mode === 'throw') throw new Error('denied');
        if (mode === 'reject') return Promise.reject(new Error('denied'));
        return false;
      },
    };
    server.accept(link, {});
    deliver(encoder.encode('["h",2]'));
    await Promise.resolve();
    approved = true;
    deliver(encoder.encode('["p"]'));
    expect(closes).toEqual([[4401, 'access_revoked']]);
    expect(sends).toBe(0);
    await server.close();
  },
);

it('drains a renewed greeting before queued pings and handles live bursts synchronously', async () => {
  const server = createProtocolServer({ name: 'lease-burst' });
  cleanups.push(() => server.close());
  const events: string[] = [];
  let deliver!: (message: Uint8Array) => void;
  let renewed = false;
  let approve!: (ok: boolean) => void;
  const renewal = new Promise<boolean>((resolve) => {
    approve = resolve;
  });
  const link = {
    onMessage(listener: typeof deliver) {
      deliver = listener;
    },
    onClose() {},
    close() {
      events.push('closed');
    },
    send(message: Uint8Array) {
      events.push(decoder.decode(message));
    },
    authorizeConnection(direction: string) {
      events.push(direction);
      return !renewed && direction === 'outbound' ? renewal : true;
    },
  };
  server.accept(link, {});
  const ping = encoder.encode('["p"]');
  deliver(encoder.encode('["h",2]'));
  deliver(ping);
  deliver(ping);
  expect(events).toEqual(['inbound', 'outbound']);
  renewed = true;
  approve(true);
  await renewal;
  expect(events).toEqual([
    'inbound',
    'outbound',
    '["h",2]',
    'inbound',
    'inbound',
    'outbound',
    '["P"]',
    'outbound',
    '["P"]',
  ]);
  for (let i = 0; i < 2048; i++) {
    events.length = 0;
    deliver(ping);
    expect(events).toEqual(['inbound', 'outbound', '["P"]']);
  }
});
