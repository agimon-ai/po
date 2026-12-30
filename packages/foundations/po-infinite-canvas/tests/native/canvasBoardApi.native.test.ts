import { describe, expect, it, vi } from 'vitest';

/* The generated client, po-artifact's route copy, and the byte readers are faked; the calls and refusals are real. */
const calls = vi.hoisted(() => ({
  document: vi.fn(),
  write: vi.fn(),
  previews: vi.fn(),
  file: vi.fn(),
  content: vi.fn(),
}));
vi.mock('../../generated/client.native', () => ({
  api: {
    session: () => ({ document: calls.document, write: calls.write, previews: calls.previews, file: calls.file }),
  },
}));
vi.mock('@agimon-ai/po-core/native', () => ({
  apiResponse: () => undefined,
  createApiClient: () => ({ session: () => ({ content: calls.content }) }),
  encodeBase64: () => 'AQI=',
  nativeApiTransport: vi.fn(),
  sessionApiAddress: vi.fn(),
  defineSessionStore: () => ({ channel: () => ({}) }),
  t: (_key: string, fallback: string) => fallback,
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  boundedFileSource: async (
    _path: string,
    read: (headers: Record<string, string>, signal: AbortSignal) => Promise<unknown>,
    signal: AbortSignal,
  ) => read({}, signal),
  readMediaBytes: async () => ({ bytes: new Uint8Array([1, 2]), mimeType: 'image/png' }),
}));

const { CanvasNativeApiError } = await import('../../src/dataTypes/canvasNativeApiErrors');
const { nativeCanvasApi, nativePreviewsInBatches, openInAuthorNative } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasBoardApi.native');
const { parseCanvasNativeChange } =
  await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/canvasChangedStore.native');

const DOC = { version: 1 as const, nodes: [], edges: [] };

describe('the native canvas API', () => {
  it('reads, writes, and previews through the session routes', async () => {
    const api = nativeCanvasApi('s1');
    calls.document.mockResolvedValueOnce({ ok: true, data: { document: DOC, sha256: 'a', writable: false } });
    await expect(api.read('b.canvas.json')).resolves.toEqual({ document: DOC, sha256: 'a', writable: false });
    expect(calls.document).toHaveBeenCalledWith({ query: { path: 'b.canvas.json' } });
    calls.write.mockResolvedValueOnce({ ok: true, data: { path: 'b.canvas.json', sha256: 'b' } });
    await expect(api.write('b.canvas.json', DOC, 'a')).resolves.toMatchObject({ sha256: 'b' });
    expect(calls.write).toHaveBeenCalledWith({ body: { path: 'b.canvas.json', document: DOC, expectedSha256: 'a' } });
    const signal = new AbortController().signal;
    calls.previews.mockResolvedValueOnce({ ok: true, data: { previews: { n: { kind: 'unavailable', reason: 'x' } } } });
    await expect(api.previews('b.canvas.json', ['n'], signal)).resolves.toEqual({
      n: { kind: 'unavailable', reason: 'x' },
    });
    expect(calls.previews).toHaveBeenCalledWith({ body: { path: 'b.canvas.json', nodeIds: ['n'] }, signal });
  });

  it('turns a refusal into an error carrying the status', async () => {
    const api = nativeCanvasApi('s1');
    calls.write.mockResolvedValueOnce({ ok: false, status: 409, error: '' });
    const refusal = await api.write('b.canvas.json', DOC, 'old').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CanvasNativeApiError);
    expect(refusal).toMatchObject({ status: 409, message: 'Could not save the board (409).' });
    calls.document.mockResolvedValueOnce({ ok: false, status: 404, error: 'Missing' });
    await expect(api.read('b.canvas.json')).rejects.toMatchObject({ status: 404, message: 'Missing' });
  });

  it('loads image previews from the host file route or the artifact route as data URIs', async () => {
    const api = nativeCanvasApi('s1');
    const signal = new AbortController().signal;
    calls.file.mockResolvedValueOnce({ ok: true, response: {} });
    await expect(api.media({ scope: 'workspace', path: 'a.png' }, signal)).resolves.toBe('data:image/png;base64,AQI=');
    expect(calls.file).toHaveBeenCalledWith(expect.objectContaining({ query: { path: 'a.png' } }));
    calls.content.mockResolvedValueOnce({ ok: false, status: 416, response: {} });
    await expect(api.media({ scope: 'artifacts', path: 'b.png' }, signal)).resolves.toMatch(/^data:/u);
    calls.file.mockResolvedValueOnce({ ok: false, status: 404 });
    await expect(api.media({ scope: 'workspace', path: 'c.png' }, signal)).rejects.toMatchObject({
      status: 404,
      message: 'Preview media could not be loaded.',
    });
    calls.content.mockResolvedValueOnce({ ok: true, response: {} });
    await expect(api.media({ scope: 'temporary', path: 'shot.png' }, signal)).resolves.toMatch(/^data:/u);
    expect(calls.content).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { scope: 'temporary', path: 'shot.png' } }),
    );
    calls.content.mockResolvedValueOnce({ ok: false, status: 503, error: 'Temp off' });
    await expect(api.media({ scope: 'temporary', path: 'shot.png' }, signal)).rejects.toMatchObject({
      status: 503,
      message: 'Temp off',
    });
  });

  it('publishes progressive preview batches with bounded concurrency and isolates batch failure', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let inFlight = 0;
    let peak = 0;
    const published: string[][] = [];
    const previews = vi.fn(async (_path: string, ids: readonly string[]) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        if (ids[0] === 'n0') await firstGate;
        if (ids[0] === 'n50') throw new CanvasNativeApiError({ message: 'offline', status: 0 });
        return Object.fromEntries(ids.map((id) => [id, { kind: 'text' as const, text: id, truncated: false }]));
      } finally {
        inFlight -= 1;
      }
    });
    const ids = Array.from({ length: 110 }, (_, index) => `n${index}`);
    const pending = nativePreviewsInBatches(
      { previews } as unknown as Parameters<typeof nativePreviewsInBatches>[0],
      'b.canvas.json',
      ids,
      undefined,
      { concurrency: 2, onBatch: (batch) => published.push(Object.keys(batch)) },
    );
    await vi.waitFor(() => expect(published.length).toBeGreaterThanOrEqual(2));
    // Batches 2 (failed -> unavailable) and 3 (succeeded) publish before slow batch 1 finishes.
    expect(peak).toBeLessThanOrEqual(2);
    releaseFirst();
    const merged = await pending;
    expect(merged.n0).toEqual({ kind: 'text', text: 'n0', truncated: false });
    expect(merged.n50).toEqual({ kind: 'unavailable', reason: 'Host is offline. Retry when reconnected.' });
    expect(merged.n100).toEqual({ kind: 'text', text: 'n100', truncated: false });
  });
});

describe('opening a card in Author', () => {
  const slotProps = (overrides: Record<string, unknown>) =>
    ({ sessionId: 's1', slotData: () => [], openTransientTab: vi.fn(), ...overrides }) as never;

  it('explains why it could not open', () => {
    expect(openInAuthorNative(slotProps({ sessionId: null }), 'a.md')).toBe('Open a session to view this file.');
    expect(openInAuthorNative(slotProps({}), 'a.md')).toBe('Author is not installed on this computer.');
    const throwing = {
      version: 1,
      createTab: () => {
        throw new Error('Not on this device yet.');
      },
    };
    expect(openInAuthorNative(slotProps({ slotData: () => [{ data: throwing }] }), 'a.pdf')).toBe(
      'Po could not open this card in Author.',
    );
  });

  it('lets a plugin canvas type claim the file before the built-in kinds', () => {
    const openTransientTab = vi.fn();
    const createTab = vi.fn(() => {
      throw new Error('Not on this device yet.');
    });
    const createCanvasTab = vi.fn(() => ({ id: 'sheet' }));
    const slotData = () => [{ data: { version: 1, createTab, createCanvasTab } }];
    expect(openInAuthorNative(slotProps({ slotData, openTransientTab }), 'a.xlsx')).toBeUndefined();
    expect(createCanvasTab).toHaveBeenCalledWith({ sessionId: 's1', path: 'a.xlsx' }, slotData);
    expect(createTab).not.toHaveBeenCalled();
    expect(openTransientTab).toHaveBeenCalledWith({ id: 'sheet' });
  });

  it('opens temporary non-canvas cards via fileTabFor without calling writable createTab', () => {
    const openTransientTab = vi.fn();
    const createTab = vi.fn();
    const createCanvasTab = vi.fn(() => undefined);
    const fileTabFor = vi.fn(() => ({ id: 'temp-preview' }));
    const slotData = () => [{ data: { version: 1, createTab, createCanvasTab } }];
    expect(
      openInAuthorNative(slotProps({ slotData, openTransientTab, fileTabFor }), 'temporary:shot.png'),
    ).toBeUndefined();
    expect(createTab).not.toHaveBeenCalled();
    expect(fileTabFor).toHaveBeenCalledWith('temporary:shot.png');
    expect(openTransientTab).toHaveBeenCalledWith({ id: 'temp-preview' });
  });
});

describe('the change frame parser', () => {
  it('keeps a path and sha and refuses anything else', () => {
    expect(parseCanvasNativeChange({ path: 'a.canvas.json', sha256: 'x', extra: 1 })).toEqual({
      path: 'a.canvas.json',
      sha256: 'x',
    });
    expect(parseCanvasNativeChange({ path: 'a' })).toBeNull();
    expect(parseCanvasNativeChange(null)).toBeNull();
  });
});
