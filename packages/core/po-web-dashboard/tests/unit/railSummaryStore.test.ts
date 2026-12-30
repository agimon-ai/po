import type { ProtocolClient } from '@agimon-ai/po-core/sessionProtocol';
import { expect, it, vi } from 'vitest';

import { teammateSessions } from '../../src/web/lib/sessionRailModel';
import {
  bindHostRailSummaries,
  bindRailSummary,
  cloudTeamActivity,
  railSummaries,
} from '../../src/web/stores/railSummaryStore';

const host = '11111111-1111-1111-1111-111111111111';
const id = host + '/room';
const summary = {
  hostMode: 'cloud',
  activeActorIds: [JSON.stringify(['issuer', 'alex']), JSON.stringify(['foreign', 'sam'])],
  presentActorIds: ['sam'],
  attention: [],
} as const;

it('reads the admitted local session and never counts visibility, presence or incomplete hosts', async () => {
  const release = vi.fn();
  const readSummary = vi.fn(async () => summary);
  const get = vi.fn(async () => ({ readSummary, release }));
  const stop = bindRailSummary({ get } as unknown as ProtocolClient, id, 'room');
  try {
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(get).toHaveBeenCalledWith(expect.anything(), { sessionId: 'room' });
    expect(readSummary).toHaveBeenCalledWith({});
    const [cloud] = cloudTeamActivity(host, 'Team', [{ id }], railSummaries.state, 'issuer', [
      { userId: 'alex' },
      { userId: 'sam' },
    ]);
    expect(teammateSessions(cloud!, 'alex')).toHaveLength(1);
    expect(teammateSessions(cloud!, 'sam')).toEqual([]);
    expect(
      cloudTeamActivity(host, 'Team', [{ id }, { id: host + '/other' }], railSummaries.state, 'issuer', [
        { userId: 'alex' },
        { userId: 'sam' },
      ]),
    ).toEqual([]);
  } finally {
    stop();
  }
  expect(railSummaries.state.has(id)).toBe(false);
});

it('releases late summary references without reading a replaced session', async () => {
  const release = vi.fn();
  const readSummary = vi.fn();
  const stop = bindRailSummary(
    { get: async () => ({ release, readSummary }) } as unknown as ProtocolClient,
    id,
    'room',
  );
  stop();
  await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
  expect(readSummary).not.toHaveBeenCalled();
});
it('batches local ids by host and rejects foreign rows and extra fields', async () => {
  const request = vi.fn(async (path: string) => {
    const keys = new URL(path, 'https://example.org').searchParams.getAll('sessionId');
    return Response.json({
      summaries: [...keys, 'unexpected'].map((sessionId) => ({ ...summary, sessionId, body: 'not for rail' })),
    });
  });
  const transport = vi.fn(() => request);
  const ids = [id, ...Array.from({ length: 50 }, (_, i) => host + '/room ' + i), 'room'];
  const stop = bindHostRailSummaries(ids, transport);
  try {
    await vi.waitFor(() => expect(railSummaries.state.size).toBe(ids.length));
    expect(transport.mock.calls).toEqual([[host], [undefined], [host]]);
    expect(
      request.mock.calls.map(([path]) => new URL(path, 'https://example.org').searchParams.getAll('sessionId').length),
    ).toEqual([50, 1, 1]);
    expect(request.mock.calls[1]?.[0]).toBe('/api/session-summaries?sessionId=room');
    for (const key of ids) expect(railSummaries.state.get(key)).toEqual(summary);
  } finally {
    stop();
  }
  expect(railSummaries.state.size).toBe(0);
});
it('drops omitted rows and ignores late responses after an account change', async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ summaries: [{ sessionId: 'room', ...summary }] }))
    .mockResolvedValueOnce(Response.json({ summaries: [] }))
    .mockResolvedValueOnce(Response.json({ summaries: [{ sessionId: 'room', ...summary }] }));
  const stop = bindHostRailSummaries([id], () => request);
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(railSummaries.state.has(id)).toBe(true);
    await vi.advanceTimersByTimeAsync(30000);
    expect(railSummaries.state.has(id)).toBe(false);
    vi.advanceTimersByTime(30000);
    stop();
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(railSummaries.state.has(id)).toBe(false);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
