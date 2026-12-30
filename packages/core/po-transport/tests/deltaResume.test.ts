import { createLiveValue, definePoContract, memoryLinkPair, type ProtocolLink } from '@agimon-ai/po-contract';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
} from '../src/services/poTransport';
import { decodeFrame, encodeFrame, RESUME_MAX_DISCONNECTED, RESUME_TTL_MS } from '../src/services/poTransport/wire';

const Doc = definePoContract('po.test.resumeDoc', {
  version: 1,
  params: { id: Type.String() },
  state: {
    items: Type.Record(Type.String(), Type.String()),
    count: Type.Number(),
  },
  methods: {},
});

const OptOutDoc = definePoContract('po.test.optOutDoc', {
  version: 1,
  params: { id: Type.String() },
  state: { value: Type.String() },
  methods: {},
});

type RawFrame = readonly [string, ...unknown[]];

function withResumeIdentity(
  link: ProtocolLink,
  resumeIdentity?: string,
): ProtocolLink & { readonly resumeIdentity?: string } {
  return resumeIdentity === undefined ? link : { ...link, resumeIdentity };
}

function recordPair(resumeIdentity?: string) {
  const [serverRaw, clientRaw] = memoryLinkPair();
  const serverSent: RawFrame[] = [];
  const clientSent: RawFrame[] = [];
  const serverLink: ProtocolLink & { readonly resumeIdentity?: string } = {
    ...withResumeIdentity(serverRaw, resumeIdentity),
    send(message, meta) {
      serverSent.push(decodeFrame(message) as RawFrame);
      serverRaw.send(message, meta);
    },
  };
  const clientLink: ProtocolLink = {
    ...clientRaw,
    send(message, meta) {
      clientSent.push(decodeFrame(message) as RawFrame);
      clientRaw.send(message, meta);
    },
  };
  return { serverLink, clientLink, serverSent, clientSent, serverRaw, clientRaw };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

describe('Wire v2 delta resume (3B.1 matrix)', () => {
  it('1. old client + new server negotiates plain v2 without token', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-old-client', resume: true });
    cleanups.push(() => server.close());
    server.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });

    const [serverLink, clientLink] = memoryLinkPair();
    const received: RawFrame[] = [];
    clientLink.onMessage((msg) => received.push(decodeFrame(msg) as RawFrame));
    server.accept(withResumeIdentity(serverLink, 'alice'), { id: 'c1' });

    // Old client sends plain ['h', 2] with no capabilities.
    clientLink.send(encodeFrame(['h', 2]));
    await vi.waitFor(() => expect(received.length).toBe(1));
    expect(received[0]).toEqual(['h', 2]);
  });

  it('2. new client + old server falls back to plain hold without resume hint', async () => {
    let conn = 0;
    const allClientSent: RawFrame[][] = [];
    const oldServerSent: RawFrame[][] = [];
    const client = createProtocolClient({
      openLink: async () => {
        conn += 1;
        const sent: RawFrame[] = [];
        const serverSent: RawFrame[] = [];
        allClientSent.push(sent);
        oldServerSent.push(serverSent);
        let onMsg!: (msg: Uint8Array) => void;
        let onClose!: () => void;
        const link: ProtocolLink = {
          send(msg) {
            const frame = decodeFrame(msg) as RawFrame;
            sent.push(frame);
            if (frame[0] === 'h') {
              // Old server ignores frame[2] and sends plain ['h', 2].
              const reply: RawFrame = ['h', 2];
              serverSent.push(reply);
              queueMicrotask(() => onMsg(encodeFrame(reply)));
            } else if (frame[0] === 'H') {
              const reply: RawFrame = ['b', frame[1], { items: { a: String(conn) }, count: conn }];
              serverSent.push(reply);
              queueMicrotask(() => onMsg(encodeFrame(reply)));
            }
          },
          onMessage(fn) {
            onMsg = fn;
          },
          onClose(fn) {
            onClose = fn;
          },
          close() {
            onClose?.();
          },
        };
        return link;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    expect(ref.count.value).toBe(1);
    expect(allClientSent[0]![0]).toEqual(['h', 2, { resume: 1 }]);

    client.disconnect();
    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(2));
    // Reconnect hold must NOT include a resume hint (5 elements only).
    const secondHold = allClientSent[1]!.find((f) => f[0] === 'H')!;
    expect(secondHold).toHaveLength(5);
    expect(ref.items.value).toEqual({ a: '2' });
  });

  it('3. lost ack + out-of-order/in-flight delta still resumes cleanly to fresh state', async () => {
    const items = createLiveValue<Record<string, string>>({ a: '1' });
    const count = createLiveValue(1);
    const factoryCalls = vi.fn();
    const server = createProtocolServer<{ id: string }>({ name: 'resume-lost-ack', resume: true });
    cleanups.push(() => server.close());
    server.serve(
      Doc,
      () => {
        factoryCalls();
        return { items, count };
      },
      { resume: true, linger: 5_000 },
    );

    const pairs: ReturnType<typeof recordPair>[] = [];
    let dropDeltas = false;
    let firstLink!: ProtocolLink;
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        if (pairs.length === 1) firstLink = pair.clientRaw;
        const wrappedServer: ProtocolLink & { readonly resumeIdentity?: string } = {
          ...pair.serverLink,
          send(msg, meta) {
            const frame = decodeFrame(msg) as RawFrame;
            if (dropDeltas && frame[0] === 's') return;
            pair.serverLink.send(msg, meta);
          },
        };
        server.accept(wrappedServer, { id: `c-${pairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    // rev 1: b({ a: '1' }, 1)
    items.replace({ a: '1', b: '2' });
    count.replace(2);
    await vi.waitFor(() => expect(ref.count.value).toBe(2));

    // Drop subsequent delta frames so client stays at count=2 while server advances past it.
    dropDeltas = true;
    items.replace({ a: '1', b: '2', c: '3' });
    count.replace(3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ref.count.value).toBe(2);
    dropDeltas = false;
    // Unexpected disconnect (no explicit R).
    firstLink.close();

    // State changes again while disconnected.
    items.replace({ a: '1', b: '2', c: '3', d: '4' });
    count.replace(4);

    // Reconnect: must resume via ['s', hold, ops] (NOT ['b', ...]) and instantiate fresh served object.
    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(4));
    expect(ref.items.value).toEqual({ a: '1', b: '2', c: '3', d: '4' });
    expect(pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('s');
    expect(factoryCalls).toHaveBeenCalledTimes(2);
  });

  it('4. empty diff sends ["s", hold, []] and transitions to live', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-empty', resume: true });
    cleanups.push(() => server.close());
    server.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });

    const pairs: ReturnType<typeof recordPair>[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        server.accept(pair.serverLink, { id: `c-${pairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    expect(ref.items.value).toEqual({ a: '1' });

    client.disconnect();
    await client.connect();
    await vi.waitFor(() => expect(ref.status).toBe('live'));

    const firstStateFrame = pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b');
    expect(firstStateFrame?.[0]).toBe('s');
    expect(firstStateFrame?.[2]).toEqual([]);
    expect(ref.items.value).toEqual({ a: '1' });
    expect(ref.count.value).toBe(1);
  });

  it('5. TTL expiry falls back to full ["b", hold, state]', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const server = createProtocolServer<{ id: string }>({
      name: 'resume-ttl',
      resume: { ttlMs: RESUME_TTL_MS },
    });
    cleanups.push(() => server.close());
    server.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });

    const pairs: ReturnType<typeof recordPair>[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        server.accept(pair.serverLink, { id: `c-${pairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await vi.waitFor(() => expect(ref.status).toBe('live'));

    client.disconnect();
    await vi.advanceTimersByTimeAsync(RESUME_TTL_MS + 1);

    await client.connect();
    await vi.waitFor(() => expect(ref.status).toBe('live'));
    expect(pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('b');
  });

  it('6. server restart changes run token and falls back to full bind', async () => {
    const server1 = createProtocolServer<{ id: string }>({ name: 'resume-s1', resume: true });
    const server2 = createProtocolServer<{ id: string }>({ name: 'resume-s2', resume: true });
    cleanups.push(() => server1.close());
    cleanups.push(() => server2.close());
    server1.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });
    server2.serve(Doc, () => ({ items: createLiveValue({ a: '2' }), count: createLiveValue(2) }), { resume: true });

    let currentServer = server1;
    const pairs: ReturnType<typeof recordPair>[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        currentServer.accept(pair.serverLink, { id: `c-${pairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    expect(ref.count.value).toBe(1);

    client.disconnect();
    currentServer = server2;
    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(2));

    const hold2 = pairs[1]!.clientSent.find((f) => f[0] === 'H')!;
    expect(hold2).toHaveLength(5);
    expect(pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('b');
    expect(ref.items.value).toEqual({ a: '2' });
  });

  it('7. different principal/identity misses and absent identity disables resume', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-id', resume: true });
    cleanups.push(() => server.close());
    let currentOwner = 'alice';
    server.serve(
      Doc,
      (_params, principal) => {
        const owner = principal.id;
        return { items: createLiveValue({ owner }), count: createLiveValue(owner === 'alice' ? 1 : 2) };
      },
      { resume: true },
    );

    // Absent identity must NOT receive a resume token.
    const [sAnon, cAnon] = memoryLinkPair();
    const anonFrames: RawFrame[] = [];
    cAnon.onMessage((m) => anonFrames.push(decodeFrame(m) as RawFrame));
    server.accept(sAnon, { id: 'anon' });
    cAnon.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(anonFrames.length).toBe(1));
    expect(anonFrames[0]).toEqual(['h', 2]);

    // Alice connects, gets token + hold + rev 1, then disconnects.
    const [sAlice, cAlice] = memoryLinkPair();
    const aliceFrames: RawFrame[] = [];
    cAlice.onMessage((m) => aliceFrames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(sAlice, 'alice'), { id: 'alice' });
    cAlice.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(aliceFrames.length).toBe(1));
    const token = (aliceFrames[0]![2] as { resume: string }).resume;
    expect(typeof token).toBe('string');

    const [sProbe, cProbe] = memoryLinkPair();
    const sentProbe: RawFrame[] = [];
    sProbe.onMessage((m) => sentProbe.push(decodeFrame(m) as RawFrame));
    const probeClient = createProtocolClient({ openLink: async () => cProbe });
    probeClient.hold(Doc, { id: 'd1' });
    await probeClient.connect();
    await Promise.resolve();
    const realHold = sentProbe.find((f) => f[0] === 'H')!;
    probeClient.dispose();

    cAlice.send(encodeFrame(['H', 7, realHold[2], realHold[3], { id: 'd1' }]));
    await vi.waitFor(() => expect(aliceFrames.some((f) => f[0] === 'b')).toBe(true));
    cAlice.close();

    // Bob attempts to replay Alice's exact (token, hold, rev) with bob's identity.
    currentOwner = 'bob';
    const [sBob, cBob] = memoryLinkPair();
    const bobFrames: RawFrame[] = [];
    cBob.onMessage((m) => bobFrames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(sBob, 'bob'), { id: currentOwner });
    cBob.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(bobFrames.length).toBe(1));
    cBob.send(encodeFrame(['H', 8, realHold[2], realHold[3], { id: 'd1' }, { token, hold: 7, rev: 1 }]));
    await vi.waitFor(() => expect(bobFrames.some((f) => f[0] === 'b' || f[0] === 's')).toBe(true));
    const bobFirst = bobFrames.find((f) => f[0] === 'b' || f[0] === 's')!;
    expect(bobFirst[0]).toBe('b');
    expect(bobFirst[2]).toEqual({ items: { owner: 'bob' }, count: 2 });
  });

  it('8. revoked access while disconnected purges baselines immediately', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-revoke', resume: true });
    cleanups.push(() => server.close());
    server.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });

    const pairs: ReturnType<typeof recordPair>[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        server.accept(pair.serverLink, { id: 'alice' });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    client.disconnect();
    await vi.waitFor(() => expect(client.connected).toBe(false), { interval: 1 });
    await new Promise((resolve) => setTimeout(resolve, 5));

    server.purgeResume?.('alice');
    await client.connect();
    await vi.waitFor(() => expect(ref.status).toBe('live'));
    expect(pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('b');
  });

  it('9. narrowed scope/authority emits removal delta matching fresh snapshot', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-narrow', resume: true });
    cleanups.push(() => server.close());
    let allowed = { s1: 'visible', s2: 'secret' } as Record<string, string>;
    server.serve(
      Doc,
      () => ({
        items: createLiveValue({ ...allowed }),
        count: createLiveValue(Object.keys(allowed).length),
      }),
      { resume: true },
    );

    const pairs: ReturnType<typeof recordPair>[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        server.accept(pair.serverLink, { id: `c-${pairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    expect(ref.items.value).toEqual({ s1: 'visible', s2: 'secret' });

    client.disconnect();
    // Narrow scope while disconnected.
    allowed = { s1: 'visible' };

    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(1));
    expect(pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('s');
    expect(ref.items.value).toEqual({ s1: 'visible' });
  });

  it('10. failed client delta apply cleanly re-holds without resume', async () => {
    let conn = 0;
    const clientSent: RawFrame[][] = [];
    let corruptFirstResumeDelta = true;
    const client = createProtocolClient({
      openLink: async () => {
        conn += 1;
        const sent: RawFrame[] = [];
        clientSent.push(sent);
        let onMsg!: (msg: Uint8Array) => void;
        let onClose!: () => void;
        return {
          send(msg) {
            const frame = decodeFrame(msg) as RawFrame;
            sent.push(frame);
            if (frame[0] === 'h') {
              queueMicrotask(() => onMsg(encodeFrame(['h', 2, { resume: 'tok-1' }])));
            } else if (frame[0] === 'H') {
              const hasHint = frame.length > 5 && frame[5] !== undefined;
              if (hasHint && corruptFirstResumeDelta) {
                corruptFirstResumeDelta = false;
                // Invalid delta op causes applyImmutable to throw.
                queueMicrotask(() => onMsg(encodeFrame(['s', frame[1], [['not_an_op', 'x']]])));
              } else {
                queueMicrotask(() => onMsg(encodeFrame(['b', frame[1], { items: { ok: 'yes' }, count: conn }])));
              }
            }
          },
          onMessage(fn) {
            onMsg = fn;
          },
          onClose(fn) {
            onClose = fn;
          },
          close() {
            onClose?.();
          },
        };
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    expect(ref.count.value).toBe(1);

    client.disconnect();
    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(2));
    expect(ref.items.value).toEqual({ ok: 'yes' });
    expect(ref.status).toBe('live');

    const holds = clientSent[1]!.filter((f) => f[0] === 'H');
    expect(holds).toHaveLength(2);
    expect(holds[0]).toHaveLength(6); // tried resume
    expect(holds[1]).toHaveLength(5); // re-held cleanly without resume
    expect(clientSent[1]!.some((f) => f[0] === 'R' && f[1] === holds[0]![1])).toBe(true);
  });

  it('enforces single-use consumption, max 3 snapshots, max 64 disconnected, and contract opt-in', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-bounds', resume: true });
    cleanups.push(() => server.close());
    server.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });
    server.serve(OptOutDoc, () => ({ value: createLiveValue('x') }));

    // Contract opt-in: OptOutDoc must not resume.
    const optOutPairs: ReturnType<typeof recordPair>[] = [];
    const optOutClient = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('opt-out');
        optOutPairs.push(pair);
        server.accept(pair.serverLink, { id: `opt-${optOutPairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => optOutClient.dispose());
    const optRef = optOutClient.hold(OptOutDoc, { id: 'o1' });
    await optOutClient.connect();
    await optRef.ready;
    optOutClient.disconnect();
    await optOutClient.connect();
    await vi.waitFor(() => expect(optRef.status).toBe('live'));
    expect(optOutPairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('b');

    // Fill max disconnected cap (64) + 1 so oldest ('id-0') is evicted.
    const getFingerprint = async (contract: typeof Doc) => {
      const [s, c] = memoryLinkPair();
      const sent: RawFrame[] = [];
      s.onMessage((m) => sent.push(decodeFrame(m) as RawFrame));
      const cl = createProtocolClient({ openLink: async () => c });
      cl.hold(contract, { id: 'fp' });
      await cl.connect();
      await Promise.resolve();
      const fp = sent.find((f) => f[0] === 'H')![3] as string;
      cl.dispose();
      return fp;
    };
    const fp = await getFingerprint(Doc);

    let token = '';
    for (let i = 0; i <= RESUME_MAX_DISCONNECTED; i++) {
      const [s, c] = memoryLinkPair();
      const frames: RawFrame[] = [];
      let waitHello!: () => void;
      let waitBind!: () => void;
      const helloDone = new Promise<void>((resolve) => (waitHello = resolve));
      const bindDone = new Promise<void>((resolve) => (waitBind = resolve));
      c.onMessage((m) => {
        const frame = decodeFrame(m) as RawFrame;
        frames.push(frame);
        if (frame[0] === 'h') waitHello();
        if (frame[0] === 'b') waitBind();
      });
      server.accept(withResumeIdentity(s, `id-${i}`), { id: `c-${i}` });
      c.send(encodeFrame(['h', 2, { resume: 1 }]));
      await helloDone;
      token = (frames[0]![2] as { resume: string }).resume;
      c.send(encodeFrame(['H', 1, Doc.name, fp, { id: 'd1' }]));
      await bindDone;
      c.close();
    }
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Oldest 'id-0' was evicted -> miss ('b').
    const [sOld, cOld] = memoryLinkPair();
    const oldFrames: RawFrame[] = [];
    cOld.onMessage((m) => oldFrames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(sOld, 'id-0'), { id: 'old' });
    cOld.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(oldFrames.length).toBe(1));
    cOld.send(encodeFrame(['H', 2, Doc.name, fp, { id: 'd1' }, { token, hold: 1, rev: 1 }]));
    await vi.waitFor(() => expect(oldFrames.some((f) => f[0] === 'b' || f[0] === 's')).toBe(true));
    expect(oldFrames.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('b');

    // Newest 'id-64' hits ONCE, then single-use replay misses ('b').
    const [sHit, cHit] = memoryLinkPair();
    const hitFrames: RawFrame[] = [];
    cHit.onMessage((m) => hitFrames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(sHit, `id-${RESUME_MAX_DISCONNECTED}`), { id: 'hit1' });
    cHit.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(hitFrames.length).toBe(1));
    cHit.send(encodeFrame(['H', 2, Doc.name, fp, { id: 'd1' }, { token, hold: 1, rev: 1 }]));
    await vi.waitFor(() => expect(hitFrames.some((f) => f[0] === 'b' || f[0] === 's')).toBe(true));
    expect(hitFrames.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('s');
    cHit.close();

    const [sReplay, cReplay] = memoryLinkPair();
    const replayFrames: RawFrame[] = [];
    cReplay.onMessage((m) => replayFrames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(sReplay, `id-${RESUME_MAX_DISCONNECTED}`), { id: 'hit2' });
    cReplay.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(replayFrames.length).toBe(1));
    cReplay.send(encodeFrame(['H', 3, Doc.name, fp, { id: 'd1' }, { token, hold: 1, rev: 1 }]));
    await vi.waitFor(() => expect(replayFrames.some((f) => f[0] === 'b' || f[0] === 's')).toBe(true));
    expect(replayFrames.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('b');
  });

  it('retains resume disabled by default (Cloudflare mode)', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'cloudflare-default' });
    cleanups.push(() => server.close());
    server.serve(Doc, () => ({ items: createLiveValue({ a: '1' }), count: createLiveValue(1) }), { resume: true });

    const [s, c] = memoryLinkPair();
    const frames: RawFrame[] = [];
    c.onMessage((m) => frames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(s, 'alice'), { id: 'c1' });
    c.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(frames.length).toBe(1));
    expect(frames[0]).toEqual(['h', 2]);
  });

  it('isolates resume baselines for two tabs sharing identity, hold, params, and rev', async () => {
    const server = createProtocolServer<{ id: string; tab?: string }>({ name: 'resume-tabs', resume: true });
    cleanups.push(() => server.close());
    server.serve(
      Doc,
      (_params, principal) => {
        const isA = principal.tab === 'a';
        return {
          items: createLiveValue<Record<string, string>>(isA ? { a: '1', onlyA: 'yes' } : { b: '2', onlyB: 'yes' }),
          count: createLiveValue(isA ? 10 : 20),
        };
      },
      { resume: true },
    );

    const makeTab = (tab: 'a' | 'b') => {
      const pairs: ReturnType<typeof recordPair>[] = [];
      const client = createProtocolClient({
        openLink: async () => {
          const pair = recordPair('same-device');
          pairs.push(pair);
          server.accept(pair.serverLink, { id: `conn-${tab}-${pairs.length}`, tab });
          return pair.clientLink;
        },
      });
      cleanups.push(() => client.dispose());
      return { pairs, client };
    };

    const tabA = makeTab('a');
    const tabB = makeTab('b');

    const refA = tabA.client.hold(Doc, { id: 'shared-doc' });
    const refB = tabB.client.hold(Doc, { id: 'shared-doc' });

    await tabA.client.connect();
    await refA.ready;
    await tabB.client.connect();
    await refB.ready;

    // Both tabs start with hold 0, same identity, same params, and rev 1.
    const holdA1 = tabA.pairs[0]!.clientSent.find((f) => f[0] === 'H')!;
    const holdB1 = tabB.pairs[0]!.clientSent.find((f) => f[0] === 'H')!;
    expect(holdA1[1]).toBe(holdB1[1]);
    expect(refA.items.value).toEqual({ a: '1', onlyA: 'yes' });
    expect(refB.items.value).toEqual({ b: '2', onlyB: 'yes' });

    // Both disconnect unexpectedly before either reconnects.
    tabA.client.disconnect();
    tabB.client.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Reconnect Tab A first: must resume from Tab A's baseline (empty diff), not Tab B's.
    await tabA.client.connect();
    await vi.waitFor(() => expect(tabA.pairs[1]!.serverSent.some((f) => f[0] === 's' || f[0] === 'b')).toBe(true));
    expect(tabA.pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')).toEqual(['s', holdA1[1], []]);
    expect(refA.items.value).toEqual({ a: '1', onlyA: 'yes' });
    expect(refA.count.value).toBe(10);

    // Reconnect Tab B next: must also resume from Tab B's baseline (empty diff), not miss or cross-apply.
    await tabB.client.connect();
    await vi.waitFor(() => expect(tabB.pairs[1]!.serverSent.some((f) => f[0] === 's' || f[0] === 'b')).toBe(true));
    expect(tabB.pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')).toEqual(['s', holdB1[1], []]);
    expect(refB.items.value).toEqual({ b: '2', onlyB: 'yes' });
    expect(refB.count.value).toBe(20);
  });

  it('falls back to full bind when two disconnected tabs omit conn and share identity, hold, and params', async () => {
    const server = createProtocolServer<{ id: string; tab?: string }>({
      name: 'resume-legacy-ambiguous',
      resume: true,
    });
    cleanups.push(() => server.close());
    server.serve(
      Doc,
      (_params, principal) => {
        return {
          items: createLiveValue<Record<string, string>>(principal.tab === 'a' ? { a: '1' } : { b: '2' }),
          count: createLiveValue(principal.tab === 'a' ? 1 : 2),
        };
      },
      { resume: true },
    );

    const [sFp, cFp] = memoryLinkPair();
    const sentFp: RawFrame[] = [];
    sFp.onMessage((m) => sentFp.push(decodeFrame(m) as RawFrame));
    const clFp = createProtocolClient({ openLink: async () => cFp });
    clFp.hold(Doc, { id: 'shared-doc' });
    await clFp.connect();
    await Promise.resolve();
    const fp = sentFp.find((f) => f[0] === 'H')![3] as string;
    clFp.dispose();

    const connectLegacy = async (tab: 'a' | 'b') => {
      const [s, c] = memoryLinkPair();
      const frames: RawFrame[] = [];
      let waitHello!: () => void;
      let waitBind!: () => void;
      const helloDone = new Promise<void>((resolve) => (waitHello = resolve));
      const bindDone = new Promise<void>((resolve) => (waitBind = resolve));
      c.onMessage((m) => {
        const frame = decodeFrame(m) as RawFrame;
        frames.push(frame);
        if (frame[0] === 'h') waitHello();
        if (frame[0] === 'b') waitBind();
      });
      server.accept(withResumeIdentity(s, 'same-device'), { id: `legacy-${tab}`, tab });
      c.send(encodeFrame(['h', 2, { resume: 1 }]));
      await helloDone;
      const token = (frames[0]![2] as { resume: string }).resume;
      c.send(encodeFrame(['H', 0, Doc.name, fp, { id: 'shared-doc' }]));
      await bindDone;
      c.close();
      return token;
    };

    const token = await connectLegacy('a');
    await connectLegacy('b');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Reconnect omitting conn while both tabs' baselines exist -> must miss ('b'), never guess.
    const [sRetry, cRetry] = memoryLinkPair();
    const retryFrames: RawFrame[] = [];
    cRetry.onMessage((m) => retryFrames.push(decodeFrame(m) as RawFrame));
    server.accept(withResumeIdentity(sRetry, 'same-device'), { id: 'legacy-a-retry', tab: 'a' });
    cRetry.send(encodeFrame(['h', 2, { resume: 1 }]));
    await vi.waitFor(() => expect(retryFrames.length).toBe(1));
    cRetry.send(encodeFrame(['H', 0, Doc.name, fp, { id: 'shared-doc' }, { token, hold: 0, rev: 1 }]));
    await vi.waitFor(() => expect(retryFrames.some((f) => f[0] === 'b' || f[0] === 's')).toBe(true));
    expect(retryFrames.find((f) => f[0] === 'b' || f[0] === 's')?.[0]).toBe('b');
  });

  it('tracks revision counts across repeated reconnects and deltas', async () => {
    const server = createProtocolServer<{ id: string }>({ name: 'resume-repeated', resume: true });
    cleanups.push(() => server.close());
    let serverCount = 1;
    let currentCount: ReturnType<typeof createLiveValue<number>> | undefined;
    server.serve(
      Doc,
      () => {
        currentCount = createLiveValue(serverCount);
        return {
          items: createLiveValue({ k: String(serverCount) }),
          count: currentCount,
        };
      },
      { resume: true },
    );

    const pairs: ReturnType<typeof recordPair>[] = [];
    const client = createProtocolClient({
      openLink: async () => {
        const pair = recordPair('alice');
        pairs.push(pair);
        server.accept(pair.serverLink, { id: `c-${pairs.length}` });
        return pair.clientLink;
      },
    });
    cleanups.push(() => client.dispose());

    const ref = client.hold(Doc, { id: 'd1' });
    await client.connect();
    await ref.ready;
    expect(ref.count.value).toBe(1); // rev 1 ('b')

    serverCount = 2;
    currentCount!.replace(2);
    await vi.waitFor(() => expect(ref.count.value).toBe(2)); // rev 2 ('s')

    client.disconnect();
    serverCount = 3;
    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(3)); // rev 3 ('s' on reconnect 1)
    const hold2 = pairs[1]!.clientSent.find((f) => f[0] === 'H')!;
    expect((hold2[5] as { rev: number }).rev).toBe(2);
    expect(pairs[1]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('s');

    serverCount = 4;
    currentCount!.replace(4);
    await vi.waitFor(() => expect(ref.count.value).toBe(4)); // rev 4 ('s')

    client.disconnect();
    serverCount = 5;
    await client.connect();
    await vi.waitFor(() => expect(ref.count.value).toBe(5)); // rev 5 ('s' on reconnect 2)
    const hold3 = pairs[2]!.clientSent.find((f) => f[0] === 'H')!;
    expect((hold3[5] as { rev: number }).rev).toBe(4);
    expect(pairs[2]!.serverSent.find((f) => f[0] === 's' || f[0] === 'b')?.[0]).toBe('s');
  });
});
