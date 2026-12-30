import { describe, expect, it } from 'vitest';

import { nativeAuthorCapture } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeCapture';
import { parseNativeAuthorDraft } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeDrafts';
import {
  nativeAuthorGridTools,
  resolveNativeAuthorGridNote,
  type NativeAuthorGridSnapshot,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeGrid';

const digest = 'a'.repeat(64);
const snapshot: NativeAuthorGridSnapshot = {
  sessionId: 's',
  documentPath: 'a.txt',
  alias: 'a',
  generation: 3,
  sourceSha256: digest,
  kind: 'text',
  geometryToken: 'geometry',
  snapshotId: 'snapshot',
  viewport: { width: 400, height: 200 },
  sourceText: 'hello world',
  targets: [{ bounds: { x: 0, y: 0, width: 100, height: 40 }, textRange: { startOffset: 0, endOffset: 5 } }],
};
const input = {
  cell: 'A1',
  geometryToken: 'geometry',
  expectedGeneration: 3,
  expectedSourceSha256: digest,
  instruction: 'Review this',
};

describe('native feedback grid', () => {
  it('resolves only measured canonical text and preserves evidence through draft and packet', () => {
    const note = resolveNativeAuthorGridNote(snapshot, input);
    expect(note.textRange).toEqual({ startOffset: 0, endOffset: 5 });
    const restored = parseNativeAuthorDraft({ version: 1, notes: [{ ...note, id: 'n' }] });
    expect(restored.notes[0]?.voiceGrid).toEqual(note.voiceGrid);
    const { packet } = nativeAuthorCapture(
      'capture',
      1,
      { path: 'a.txt', kind: 'text', version: 1, sourceSha256: digest, sourceText: snapshot.sourceText },
      restored.notes,
      snapshot.viewport,
    );
    expect(packet.regions[0]?.voiceGrid).toEqual(note.voiceGrid);
    expect(snapshot.sourceText).toBe('hello world');
  });
  it.each([{ geometryToken: 'old' }, { expectedGeneration: 2 }, { expectedSourceSha256: 'b'.repeat(64) }])(
    'rejects stale fences %s',
    (patch) => {
      expect(() => resolveNativeAuthorGridNote(snapshot, { ...input, ...patch })).toThrow('STALE_GRID');
    },
  );
  it('rejects missing layout, missing snapshot, ambiguity and invalid canonical offsets', () => {
    expect(() => resolveNativeAuthorGridNote(undefined, input)).toThrow('STALE_GRID');
    expect(() => resolveNativeAuthorGridNote({ ...snapshot, targets: [] }, input)).toThrow('layout');
    expect(() =>
      resolveNativeAuthorGridNote({ ...snapshot, targets: [...snapshot.targets!, ...snapshot.targets!] }, input),
    ).toThrow('AMBIGUOUS_GRID');
    expect(() => resolveNativeAuthorGridNote({ ...snapshot, sourceText: '' }, input)).toThrow('canonical');
    expect(() => resolveNativeAuthorGridNote(snapshot, { ...input, path: 'other' })).toThrow('Invalid');
    expect(() => resolveNativeAuthorGridNote(snapshot, { ...input, instruction: ' ' })).toThrow('Invalid');
    expect(() => resolveNativeAuthorGridNote(snapshot, { ...input, cell: 'A9' })).toThrow();
  });
  it('resolves a canonical fragment, not guessed source coordinates', () => {
    const structured = {
      ...snapshot,
      kind: 'structured' as const,
      targets: [{ bounds: snapshot.targets![0]!.bounds, fragmentId: 'missing' }],
    };
    expect(() => resolveNativeAuthorGridNote(structured, input)).toThrow('canonical');
    const fragment = { id: 'missing', kind: 'cell' as const, text: 'Value', location: 'Sheet1!A1' };
    expect(resolveNativeAuthorGridNote({ ...structured, fragments: [fragment] }, input).fragmentId).toBe('missing');
    expect(() => resolveNativeAuthorGridNote({ ...structured, fragments: [fragment, fragment] }, input)).toThrow(
      'canonical',
    );
  });
  it.each(['html', 'pdf', 'video'])('rejects unsupported %s snapshots at runtime', (kind) => {
    expect(() => resolveNativeAuthorGridNote({ ...snapshot, kind } as NativeAuthorGridSnapshot, input)).toThrow(
      'Unsupported',
    );
  });
  it('rejects blank cells and invalid viewport geometry', () => {
    expect(() => resolveNativeAuthorGridNote(snapshot, { ...input, cell: 'H8' })).toThrow('AMBIGUOUS_GRID');
    expect(() => resolveNativeAuthorGridNote({ ...snapshot, viewport: { width: 0, height: 200 } }, input)).toThrow(
      'layout',
    );
  });
  it('maps image centers using fitted layout units, not intrinsic pixels', () => {
    const image: NativeAuthorGridSnapshot = {
      ...snapshot,
      kind: 'image',
      naturalWidth: 2400,
      naturalHeight: 1200,
      viewport: { width: 400, height: 200, zoom: 1, originX: 0, originY: 0 },
    };
    expect(resolveNativeAuthorGridNote(image, input)).toMatchObject({ x: 0.0625, y: 0.0625 });
    expect(
      resolveNativeAuthorGridNote(
        { ...image, viewport: { ...image.viewport, zoom: 2, originX: -100, originY: -50 } },
        input,
      ),
    ).toMatchObject({ x: 0.15625, y: 0.15625 });
    expect(() =>
      resolveNativeAuthorGridNote({ ...image, viewport: { ...image.viewport, originX: 100 } }, input),
    ).toThrow('outside');
    expect(() => resolveNativeAuthorGridNote({ ...image, naturalWidth: 0 }, input)).toThrow('layout');
  });
  it.each([{ cell: 'A9' }, { geometryToken: '' }, { snapshotId: 'x'.repeat(257) }, { extra: true }])(
    'rejects malformed persisted evidence %s',
    (patch) => {
      const note = resolveNativeAuthorGridNote(snapshot, input);
      expect(() =>
        parseNativeAuthorDraft({
          version: 1,
          notes: [{ ...note, id: 'n', voiceGrid: { ...note.voiceGrid, ...patch } }],
        }),
      ).toThrow();
    },
  );
});

describe('native grid tools', () => {
  const { instruction: _instruction, ...resolveInput } = input;
  it('describes detached topology and resolves exact source without side effects, then adds a note', async () => {
    const added: unknown[] = [];
    const [describeGrid, resolve, add] = nativeAuthorGridTools(
      () => snapshot,
      (note, current) => added.push({ note, current }),
    );
    const signal = new AbortController().signal;
    expect([describeGrid!.name, resolve!.name, add!.name]).toEqual([
      'author_describe_grid',
      'author_resolve_grid_cell',
      'author_add_grid_note',
    ]);
    const description = (await describeGrid!.execute({}, signal)) as Record<string, unknown>;
    expect(description.viewport).not.toBe(snapshot.viewport);
    expect(description).not.toHaveProperty('sourceText');
    expect(description).not.toHaveProperty('targets');
    const target = await resolve!.execute(resolveInput, signal);
    expect(target).toEqual({
      x: 0.0625,
      y: 0.0625,
      sourceSha256: digest,
      voiceGrid: { cell: 'A1', geometryToken: 'geometry', snapshotId: 'snapshot' },
      textRange: { startOffset: 0, endOffset: 5 },
      quote: 'hello',
      location: { kind: 'text-range', startOffset: 0, endOffset: 5, startLine: 1, endLine: 1 },
    });
    expect(target).not.toHaveProperty('text');
    expect(added).toEqual([]);
    await add!.execute(input, signal);
    expect(added).toEqual([{ note: resolveNativeAuthorGridNote(snapshot, input), current: snapshot }]);
    await expect(resolve!.execute(input, signal)).rejects.toThrow('Invalid');
  });
  it('rejects aborted, stale and unloaded calls without adding', async () => {
    let additions = 0;
    const signal = new AbortController().signal;
    const aborted = new AbortController();
    aborted.abort();
    const tools = nativeAuthorGridTools(
      () => snapshot,
      () => additions++,
    );
    for (const tool of tools)
      await expect(tool.execute(tool.name === 'author_describe_grid' ? {} : input, aborted.signal)).rejects.toThrow();
    for (const tool of nativeAuthorGridTools(
      () => undefined,
      () => additions++,
    ))
      await expect(
        tool.execute(
          tool.name === 'author_describe_grid' ? {} : tool.name === 'author_resolve_grid_cell' ? resolveInput : input,
          signal,
        ),
      ).rejects.toThrow('STALE_GRID');
    await expect(tools[2]!.execute({ ...input, expectedGeneration: 2 }, signal)).rejects.toThrow('STALE_GRID');
    let reads = 0;
    const stale = nativeAuthorGridTools(
      () => (++reads === 1 ? snapshot : { ...snapshot }),
      () => additions++,
    );
    await expect(stale[2]!.execute(input, signal)).rejects.toThrow('STALE_GRID');
    expect(additions).toBe(0);
  });
});
