import { beforeEach, expect, it, vi } from 'vitest';

import * as web from '../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewStore';
import * as native from '../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewStore.native';
import nativeChannel from '../../src/extensions/workspaces/sessions/(frontend)/channel/story-review.native';
import webChannel from '../../src/extensions/workspaces/sessions/(frontend)/channel/story-review.web';

const { transport, address, hooks } = vi.hoisted(() => ({
  transport: vi.fn(),
  address: (sessionId: string) => ({ scope: 'session', workspaceId: 'workspace', sessionId }),
  hooks: { deps: [] as unknown[], callbackDeps: [] as unknown[], callback: undefined as unknown },
}));
vi.mock('@agimon-ai/po-core/web', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/web')>()),
  sessionApiAddress: address,
}));
vi.mock('@agimon-ai/po-web-security/browser', () => ({ browserTransport: { fetch: transport } }));
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  sessionApiAddress: address,
  nativeApiTransport: transport,
  encodeBase64: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64'),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
  useCallback: (fn: unknown, deps: unknown[]) => {
    if (!hooks.callback || deps.some((value, index) => value !== hooks.callbackDeps[index])) {
      hooks.callback = fn;
      hooks.callbackDeps = deps;
    }
    return hooks.callback;
  },
  useEffect: (effect: () => void, deps: unknown[]) => {
    if (deps.some((v, i) => v !== hooks.deps[i])) {
      hooks.deps = deps;
      effect();
    }
  },
}));
function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const row = {
  reviewId: 'review',
  artifactId: 'render',
  revision: 3,
  status: 'pass',
  targetApprovalStatus: 'none',
  findingCounts: { error: 0, warn: 0, human: 0 },
  stale: false,
};
const detail = {
  ...row,
  provenance: { frameManifest: [], incompleteEvidence: [] },
  humanApproval: 'not-granted',
  findings: [],
  dispositions: [],
};
const page = (revision: number, sessionId = 's') => Response.json({ sessionId, items: [{ ...detail, revision }] });
beforeEach(() => {
  hooks.deps = [];
  hooks.callback = undefined;
  transport.mockReset();
  for (const client of [web, native]) client.storyReviewChannel.drop('host/s');
});
for (const [name, client, channel] of [
  ['web', web, webChannel],
  ['native', native, nativeChannel],
] as const) {
  it(name + ' rehydrates on connect and revision, ignores stale snapshots and isolates hosts', async () => {
    expect(channel).toMatchObject(client.storyReviewChannel);
    const live = {
      connection: 'connected',
      freshness: 'live',
      authorization: 'interactive',
      authGeneration: 'a',
    } as const;
    const read = () => client.useStoryReviews('host/s', live);
    transport.mockResolvedValueOnce(page(3));
    read();
    await vi.waitFor(() => expect(read().items[0]?.revision).toBe(3));
    expect(transport).toHaveBeenLastCalledWith(
      '/api/workspaces/workspace/sessions/host%2Fs/plugins/story-review/reviews',
      { method: 'GET' },
    );
    const ch = client.storyReviewChannel;
    expect(ch.channel).toBe('style_review');
    expect(ch.parse({ ...row, revision: -1 })).toBeNull();
    expect(ch.parse({ ...row, findingCounts: null })).toBeNull();
    ch.apply('other/s', ch.parse({ ...row, revision: 5 }));
    ch.apply('host/s', ch.parse({ ...row, revision: 2 }));
    read();
    expect(transport).toHaveBeenCalledTimes(1);
    transport.mockResolvedValueOnce(page(4));
    ch.apply('host/s', ch.parse({ ...row, revision: 4 }));
    read();
    await vi.waitFor(() => expect(read().items[0]?.revision).toBe(4));
    transport.mockResolvedValueOnce(page(2));
    await read().refresh();
    expect(read().items[0]?.revision).toBe(4);
    transport.mockResolvedValueOnce(page(5));
    client.useStoryReviews('host/s', { ...live, connection: 'reconnecting' });
    transport.mockResolvedValueOnce(page(6));
    read();
    await vi.waitFor(() => expect(read().items[0]?.revision).toBe(6));
    ch.apply('host/s', ch.parse({ ...row, revision: 5 }));
    const calls = transport.mock.calls.length;
    read();
    expect(transport).toHaveBeenCalledTimes(calls);
    const pending = deferred();
    transport.mockReturnValueOnce(pending.promise);
    const refresh = read().refresh();
    expect(client.useStoryReviews('host/s', { ...live, authorization: 'denied' }).items).toEqual([]);
    pending.resolve(page(8));
    await refresh;
    transport.mockResolvedValueOnce(page(7, 'another'));
    expect(read().items).toEqual([]);
    await vi.waitFor(() => expect(read().error).toBeTruthy());
    transport.mockResolvedValueOnce(page(7, 'another'));
    await read().refresh();
    expect(read().items).toEqual([]);
    expect(read().error).toBeTruthy();
  });
  it(name + ' fences superseded reads and drop while fetching', async () => {
    const first = deferred();
    transport.mockReturnValueOnce(first.promise);
    client.useStoryReviews('host/s');
    transport.mockResolvedValueOnce(page(6));
    await client.useStoryReviews('host/s').refresh();
    first.resolve(page(2));
    await first.promise;
    expect(client.useStoryReviews('host/s').items[0]?.revision).toBe(6);
    const last = deferred();
    transport.mockReturnValueOnce(last.promise);
    const pending = client.useStoryReviews('host/s').refresh();
    client.storyReviewChannel.drop('host/s');
    last.resolve(page(9));
    await pending;
    expect(client.useStoryReviews('host/s').items).toEqual([]);
  });
  it(name + ' routes evidence and preserves request id, revision and refusal status', async () => {
    transport.mockResolvedValueOnce(Response.json(detail));
    expect(await client.readStoryReview('s', 'review')).toMatchObject({ ok: true, data: row });
    transport.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }),
    );
    expect(await client.readStoryFrame('s', 'review', 'focus')).toEqual({
      ok: true,
      data: 'data:image/png;base64,AQID',
    });
    expect(transport).toHaveBeenLastCalledWith(expect.stringContaining('/reviews/review/frames/focus'), {
      method: 'GET',
    });
    const request = {
      requestId: 'same',
      reviewRevision: 3,
      kind: 'fix' as const,
      findingIds: ['a'],
      notes: [{ findingId: 'a', text: 'adjust' }],
    };
    transport.mockResolvedValueOnce(Response.json({ error: 'stale' }, { status: 409 }));
    expect(await client.requestStoryReview('s', { reviewId: 'review', ...request })).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(transport).toHaveBeenLastCalledWith(
      expect.stringContaining('/reviews/review/requests'),
      expect.objectContaining({ method: 'POST', body: JSON.stringify(request) }),
    );
    transport.mockResolvedValueOnce(Response.json({ error: 'unverified' }, { status: 422 }));
    expect(
      await client.disposeStoryFinding('s', {
        reviewId: 'review',
        reviewRevision: 3,
        findingId: 'a',
        status: 'confirm',
      }),
    ).toMatchObject({ ok: false, status: 422 });
    transport.mockResolvedValueOnce(Response.json({ status: 'queued' }));
    expect(await client.rerunStoryReview('s', 'review')).toMatchObject({ ok: true, data: { status: 'queued' } });
  });
}
