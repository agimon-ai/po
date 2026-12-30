import { describe, expect, it } from 'vitest';

import {
  activeModeTags,
  applyBoundary,
  buildPlanEntryMetadata,
  checkEntryMetadataFilter,
  type EntryId,
  type EntryRecord,
  MemoryStorage,
  matchesEntryMetadata,
  normalizeEntryMetadata,
  prepareBoundary,
  toEntryTag,
} from '../src/exports';
import { projectDurableEntries } from '../src/exports/sessionFormat';
import { type Turn, ctx, openHarness, reply } from './harnessFixture';

/** A request that streams until its signal aborts. */
const hang: Turn = (stream, options) =>
  options?.signal?.addEventListener(
    'abort',
    () => stream.push({ type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted', content: [] }) }),
    { once: true },
  );

async function allEntries(lane: Awaited<ReturnType<typeof openHarness>>['lane']): Promise<readonly EntryRecord[]> {
  return (await lane.entries({ order: 'ascending' }, 100, undefined, ctx)).items;
}

describe('normalizeEntryMetadata', () => {
  it('trims, lowercases, deduplicates and sorts tags and omits empty parts', () => {
    expect(
      normalizeEntryMetadata({ tags: [' Subagent:Result ', 'mode:plan', 'subagent:result'], attrs: { b: 1, a: 'x' } }),
    ).toEqual({ tags: ['mode:plan', 'subagent:result'], attrs: { a: 'x', b: 1 } });
    expect(normalizeEntryMetadata({ tags: [], attrs: {} })).toBeUndefined();
    expect(normalizeEntryMetadata(undefined)).toBeUndefined();
  });

  it('rejects invalid shapes and exceeded bounds', () => {
    expect(() => normalizeEntryMetadata('x')).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ other: 1 })).toThrow('Unknown entry metadata key');
    expect(() => normalizeEntryMetadata({ tags: ['has space'] })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ tags: ['quote"'] })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ tags: Array.from({ length: 25 }, (_, i) => 't' + i) })).toThrow('24 tags');
    expect(() => normalizeEntryMetadata({ source: 'Bad Source' })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ attrs: { 'bad key': 1 } })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ attrs: { n: Number.NaN } })).toThrow('finite');
    expect(() => normalizeEntryMetadata({ attrs: { s: 'x'.repeat(257) } })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ attrs: { s: 'a\0b' } })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ attrs: { s: '\uD800' } })).toThrow(TypeError);
    expect(() => normalizeEntryMetadata({ attrs: { o: {} } })).toThrow(TypeError);
    const attrs = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['k' + i, 'v'.repeat(200)]));
    expect(() => normalizeEntryMetadata({ attrs })).toThrow('2048');
  });
});

describe('metadata filters', () => {
  it('rejects empty lists and unknown keys', () => {
    expect(() => checkEntryMetadataFilter({ tags: [] })).toThrow('must not be empty');
    expect(() => checkEntryMetadataFilter({ kinds: [] })).toThrow('must not be empty');
    expect(() => checkEntryMetadataFilter({ tagsAny: [] })).toThrow('must not be empty');
    expect(() => checkEntryMetadataFilter({ nope: true })).toThrow('Unknown');
    expect(checkEntryMetadataFilter({ attrs: {} })).toEqual({});
  });

  it('matches every supplied field and distinguishes scalar types', () => {
    const record = {
      kind: 'po.entry',
      metadata: { tags: ['mode:plan', 'subagent:result'], source: 'po-team', attrs: { flag: true, n: 1 } },
    };
    expect(matchesEntryMetadata(record, checkEntryMetadataFilter({ tags: ['subagent:result'] }))).toBe(true);
    expect(matchesEntryMetadata(record, { tags: ['subagent:result', 'plan'] })).toBe(false);
    expect(matchesEntryMetadata(record, { tagsAny: ['plan', 'mode:plan'] })).toBe(true);
    expect(matchesEntryMetadata(record, { source: 'po-task' })).toBe(false);
    expect(matchesEntryMetadata(record, { kinds: ['pi.user'] })).toBe(false);
    expect(matchesEntryMetadata(record, { attrs: { flag: true } })).toBe(true);
    expect(matchesEntryMetadata(record, { attrs: { flag: 1 } })).toBe(false);
    expect(matchesEntryMetadata(record, { attrs: { n: '1' } })).toBe(false);
    expect(matchesEntryMetadata({ kind: 'x' }, { hasMetadata: true })).toBe(false);
    expect(matchesEntryMetadata({ kind: 'x' }, { hasMetadata: false })).toBe(true);
  });
});

describe('tag helpers', () => {
  it('sanitizes tags without throwing', () => {
    expect(toEntryTag('agent', 'Po Scout')).toBe('agent:po-scout');
    expect(toEntryTag('run', '"; DROP')).toBe('run:drop');
    expect(toEntryTag('run', '!!!')).toBeUndefined();
    expect(toEntryTag('subagent', undefined)).toBe('subagent');
    expect(toEntryTag('x', 'y'.repeat(200))!.length).toBe(64);
  });

  it('derives mode and plan tags', () => {
    expect(activeModeTags(['help', 'plan'], { active: true, flavor: 'Standard' })).toEqual([
      'mode:help',
      'mode:plan',
      'plan:standard',
    ]);
    expect(activeModeTags(undefined)).toEqual([]);
  });

  it('builds Plan entry metadata', () => {
    expect(buildPlanEntryMetadata({ event: 'document', flavor: 'debug', path: '/p/plan.md', title: 'T' })).toEqual({
      tags: ['mode:plan', 'plan', 'plan:debug', 'plan:document'],
      source: 'po-plan',
      attrs: { event: 'document', flavor: 'debug', path: '/p/plan.md', title: 'T' },
    });
  });
});

describe('durable entry metadata', () => {
  it('attaches normalized metadata on appendEntry and never consumes an ID for invalid metadata', async () => {
    const { harness, lane, storage } = await openHarness([]);
    try {
      const before = await storage.mintId<EntryId>();
      await expect(
        lane.commit((tx) => tx.appendEntry(lane.id, { kind: 'note', metadata: { tags: ['Bad Tag'] } }), ctx),
      ).rejects.toThrow(TypeError);
      const written = await lane.commit(
        (tx) => tx.appendEntry(lane.id, { kind: 'note', data: 1, metadata: { tags: ['B', 'a'] } }),
        ctx,
      );
      // Only the probe mint sits between: the rejected draft minted nothing.
      expect(written.id).toBe(before + 1);
      expect(written.metadata).toEqual({ tags: ['a', 'b'] });
      expect((await lane.entry(written.id, ctx))?.metadata).toEqual({ tags: ['a', 'b'] });
    } finally {
      await harness.close(ctx);
    }
  });

  it('places idle and queued input with metadata on pi.user and custom input entries', async () => {
    const { harness, lane } = await openHarness([hang]);
    try {
      await lane.submit({ type: 'input', content: 'first', metadata: { tags: ['idle'] } }, ctx);
      await lane.submit(
        {
          type: 'input',
          content: 'queued',
          whenBusy: 'followUp',
          entry: { kind: 'po.custom', data: { x: 1 }, metadata: { tags: ['entry-level'] } },
          metadata: { tags: ['draft-level'] },
        },
        ctx,
      );
      await lane.submit(
        {
          type: 'input',
          content: 'fallback',
          whenBusy: 'followUp',
          entry: { kind: 'po.custom', metadata: { tags: ['entry-level'] } },
        },
        ctx,
      );
      await expect(
        lane.submit({ type: 'input', content: 'bad', whenBusy: 'followUp', metadata: { tags: ['Bad Tag'] } }, ctx),
      ).rejects.toThrow(TypeError);
      // Place the queued items at a final boundary, as the run's end would.
      await lane.commit(async (tx) => {
        const boundary = await prepareBoundary(tx, lane.id, { steeringMode: 'all', followUpMode: 'all' });
        await applyBoundary(tx, boundary, 'final', 1);
      }, ctx);
      await lane.abort(ctx, { wait: 'none' });
      const entries = await allEntries(lane);
      const first = entries.find((entry) => entry.kind === 'pi.user')!;
      expect(first.metadata).toEqual({ tags: ['idle'] });
      const custom = entries.filter((entry) => entry.kind === 'po.custom');
      expect(custom.map((entry) => entry.metadata)).toEqual([{ tags: ['draft-level'] }, { tags: ['entry-level'] }]);
      expect(custom[0]!.data).toEqual({ x: 1 });
    } finally {
      await harness.close(ctx);
    }
  });

  it('reads one entry with and without the ancestry check and finds head markers across forks', async () => {
    const storage = new MemoryStorage();
    const { harness, lane } = await openHarness([], undefined, storage);
    try {
      const a = await lane.commit((tx) => tx.appendEntry(lane.id, { kind: 'note', metadata: { tags: ['a'] } }), ctx);
      const marker = await lane.commit((tx) => tx.appendEntry(lane.id, { kind: 'mark', head: 'self' }), ctx);
      const fork = await lane.fork(marker.id, { ownership: { kind: 'ownerless' } }, ctx);
      const sibling = await lane.commit((tx) => tx.appendEntry(lane.id, { kind: 'later' }), ctx);
      expect((await fork.entry(a.id, ctx))?.metadata).toEqual({ tags: ['a'] });
      // The root's later entry is not visible through the fork's ancestry.
      expect(await fork.entry(sibling.id, ctx)).toBeUndefined();
      expect((await fork.entryById(sibling.id, ctx))?.kind).toBe('later');
      expect((await fork.latestHeadMarker(undefined, ctx))?.id).toBe(marker.id);
      expect(await lane.latestHeadMarker(a.id, ctx)).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it('projects metadata onto session entries', () => {
    const projected = projectDurableEntries([
      {
        id: 4 as EntryId,
        conversationId: 1 as never,
        kind: 'pi.user',
        model: [
          { role: 'user', content: 'a', timestamp: 1 },
          { role: 'user', content: 'b', timestamp: 1 },
        ],
        metadata: { tags: ['x'] },
      },
      { id: 5 as EntryId, conversationId: 1 as never, kind: 'note', data: { v: 1 } },
    ]);
    expect(projected.map((entry) => [entry.id, entry.metadata])).toEqual([
      ['4', { tags: ['x'] }],
      ['4:1', { tags: ['x'] }],
      ['5', undefined],
    ]);
  });
});
