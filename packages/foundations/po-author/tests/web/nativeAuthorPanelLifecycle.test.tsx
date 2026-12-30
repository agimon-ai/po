// @vitest-environment jsdom
import { webcrypto } from 'node:crypto';

import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { act, createElement, useLayoutEffect, type ReactElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { AuthorDocumentViewProps } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentView.native';
import type { AuthorNativeFile } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native';

const boundary = vi.hoisted(() => ({
  view: undefined as AuthorDocumentViewProps | undefined,
  background: undefined as ((state: string) => void) | undefined,
  load: vi.fn<(...args: unknown[]) => Promise<AuthorNativeFile>>(),
  record: vi.fn(),
  open: vi.fn(),
  focus: vi.fn(),
  release: vi.fn(),
  keyboard: new Map<string, () => void>(),
  sheet: false,
  shellSupported: true,
  sheetListeners: new Set<() => void>(),
}));
vi.mock('@agimon-ai/po-core/native', async () => ({
  ...(await import('@agimon-ai/po-core/web')),
  encodeBase64: (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)),
  decodeBase64: (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0)),
}));
vi.mock('react-native', () => ({
  Image: () => null,
  Keyboard: {
    isVisible: () => false,
    addListener: (name: string, listener: () => void) => {
      boundary.keyboard.set(name, listener);
      return { remove: () => boundary.keyboard.delete(name) };
    },
  },
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      boundary.background = listener;
      return {
        remove: () => {
          boundary.background = undefined;
        },
      };
    },
  },
}));
vi.mock('@agimon-ai/po-native-components', () => ({ EmptyState: () => null, Spinner: () => null }));
vi.mock('@agimon-ai/po-native-components/shell', () => ({
  get hasPresentedSheets() {
    return boundary.shellSupported ? () => boundary.sheet : undefined;
  },
  subscribePresentedSheets: (listener: () => void) => {
    boundary.sheetListeners.add(listener);
    return () => boundary.sheetListeners.delete(listener);
  },
}));
vi.mock(
  '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorAnnotationStatusContainer.native',
  () => ({
    AuthorAnnotationStatusContainer: () => null,
  }),
);
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentView.native', () => ({
  AuthorDocumentView: (props: AuthorDocumentViewProps) => {
    boundary.view = props;
    return props.captureContent?.(null) ?? null;
  },
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorImageMeasure.native', () => ({
  AuthorImageMeasure: ({ onMeasured }: { onMeasured: (size: { width: number; height: number }) => void }) => {
    useLayoutEffect(() => onMeasured({ width: 800, height: 400 }), []);
    return null;
  },
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native')
  >()),
  loadAuthorFile: boundary.load,
  authorNativeCanOpen: () => true,
  openAuthorNativeCanvas: boundary.open,
  saveAuthorNativeText: vi.fn(),
  saveAuthorNativeStructured: vi.fn(),
  saveAuthorNativeImage: vi.fn(),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorBrowserBridge', () => ({
  openAuthorCanvas: vi.fn(async () => undefined),
  focusAuthorViewport: boundary.focus,
  dropAuthorViewportSession: vi.fn(),
  authorCanvasRejection: () => undefined,
  subscribeAuthorCanvasRejections: () => () => undefined,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorNativeRequests.native', () => {
  const empty: readonly unknown[] = [];
  return {
    nativeAuthorRequests: {
      store: { state: {}, subscribe: () => ({ unsubscribe: () => undefined }) },
      select: () => empty,
    },
    recordNativeAuthorRequest: boundary.record,
    failNativeAuthorRequest: vi.fn(),
  };
});

import {
  AuthorDocumentPanel,
  authorNativeFileLinks,
  authorNativeOpenSourceAction,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorDocumentPanel.native';
import {
  openAuthorNativeCanvas,
  saveAuthorNativeText,
  saveAuthorNativeStructured,
  saveAuthorNativeImage,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorFiles.native';

type NativeHost = NonNullable<WebPluginSlotProps['nativeAuthor']>;
const digest = 'a'.repeat(64);
const raster = { bytes: new Uint8Array([1, 2, 3]), width: 400, height: 200, mimeType: 'image/png' as const };
let root: ReturnType<typeof createRoot> | undefined;
let props: WebPluginSlotProps;
let session = 0;
let path: string;
let capture: ReturnType<typeof vi.fn<() => Promise<typeof raster>>>;
let submit: ReturnType<typeof vi.fn<NonNullable<WebPluginSlotProps['submitCapture']>>>;
let saveDraft: ReturnType<typeof vi.fn<NativeHost['saveDraft']>>;
let appendComposerDraft: ReturnType<typeof vi.fn>;
let attachComposerContext: ReturnType<typeof vi.fn>;
let attachComposerCapture: ReturnType<typeof vi.fn>;
function view() {
  expect(boundary.view).toBeDefined();
  return boundary.view!;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function render(nextPath = path) {
  path = nextPath;
  await act(async () => root!.render(createElement(AuthorDocumentPanel, { ...props, path })));
}
async function add(text = '', x = 0.25) {
  expect(view().onAddMark).toBeTypeOf('function');
  await act(async () => view().onAddMark!({ x, y: 0.5, text }));
}
async function change(id: string, text: string) {
  expect(view().onNoteChange).toBeTypeOf('function');
  await act(async () => view().onNoteChange!(id, text));
}
async function undo() {
  expect(view().canUndo).toBe(true);
  await act(async () => view().onUndo!());
}
async function redo() {
  expect(view().canRedo).toBe(true);
  await act(async () => view().onRedo!());
}
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.clearAllMocks();
  boundary.view = undefined;
  boundary.sheet = false;
  boundary.shellSupported = true;
  boundary.open.mockImplementation(async (_session: string, path: string) => ({
    alias: 'confirmed-image',
    path,
    sourceSha256: digest,
  }));
  boundary.focus.mockResolvedValue(boundary.release);
  boundary.load.mockResolvedValue({ kind: 'image', data: 'AQID', mimeType: 'image/png', sourceSha256: digest });
  path = 'drawing.png';
  root = createRoot(document.createElement('div'));
  capture = vi.fn(async () => raster);
  submit = vi.fn(async () => undefined);
  saveDraft = vi.fn(async () => undefined);
  appendComposerDraft = vi.fn();
  attachComposerContext = vi.fn();
  attachComposerCapture = vi.fn();
  props = {
    sessionId: `native-batch-lifecycle-${++session}`,
    statuses: { 'po-voice': 'voice auto: listening' },
    surfaceVisible: true,
    submitCapture: submit,
    appendComposerDraft,
    attachComposerContext,
    attachComposerCapture,
    nativeAuthor: {
      renderHtml: () => null,
      renderPdf: () => null,
      renderVideo: () => null,
      loadDraft: vi.fn(async () => null),
      saveDraft,
      renderCapture: ({ children, onReady }: Parameters<NativeHost['renderCapture']>[0]): ReactNode => {
        onReady(capture);
        return children;
      },
    },
  } as unknown as WebPluginSlotProps;
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.useRealTimers();
});

it('persists two continuous blank marks with the loaded digest and no legacy form', async () => {
  await render();
  await act(async () => {
    expect(view().onAddMark).toBeTypeOf('function');
    view().onAddMark!({ x: 0.1, y: 0.2, text: '' });
    view().onAddMark!({ x: 0.3, y: 0.4, text: '' });
  });
  expect(view().draft).toBeUndefined();
  expect(view().notes).toMatchObject([
    { x: 0.1, y: 0.2, text: '', sourceSha256: digest },
    { x: 0.3, y: 0.4, text: '', sourceSha256: digest },
  ]);
  expect(new Set(view().notes.map((note) => note.id)).size).toBe(2);
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: view().notes });
});

it('groups consecutive explanation edits and restores deletion with undo and redo', async () => {
  await render();
  await add();
  const id = view().notes[0]!.id;
  await change(id, 'F');
  await change(id, 'Final explanation');
  await undo();
  expect(view().notes[0]!.text).toBe('');
  await redo();
  expect(view().notes[0]!.text).toBe('Final explanation');
  await act(async () => view().onDelete!(id));
  expect(view().notes).toEqual([]);
  await undo();
  expect(view().notes).toMatchObject([{ id, text: 'Final explanation' }]);
  await redo();
  expect(view().notes).toEqual([]);
});

it('does not apply another document key history to the current notes', async () => {
  await render();
  await add('First document');
  const first = view().notes;
  await render('other.png');
  expect(view().notes).toEqual([]);
  expect(view().canUndo).toBe(false);
  expect(view().canRedo).toBe(false);
  await add('Second document');
  await undo();
  expect(view().notes).toEqual([]);
  await render('drawing.png');
  expect(view().notes).toEqual(first);
  await add('Current document');
  await undo();
  expect(view().notes).toEqual(first);
});

it('flushes unsaved notes on background and unmount without waiting for debounce', async () => {
  await render();
  await add();
  saveDraft.mockClear();
  await act(async () => boundary.background!('background'));
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: view().notes });
  await change(view().notes[0]!.id, 'Latest explanation');
  saveDraft.mockClear();
  const latest = view().notes;
  await act(async () => root!.unmount());
  root = undefined;
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: latest });
  expect(boundary.background).toBeUndefined();
});

it('removes only the first 16 accepted objects after confirmation and clears undo history', async () => {
  await render();
  for (let index = 0; index < 17; index++) await add(`Note ${index}`);
  const accepted = view().notes.slice(0, 16);
  const remaining = view().notes[16]!;
  const confirmation = deferred<void>();
  submit.mockReturnValueOnce(confirmation.promise);
  await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
  await act(async () => view().onSend!());
  expect(submit).toHaveBeenCalledOnce();
  expect(boundary.record.mock.calls[0]![2].map((region: { id: string }) => region.id)).toEqual(
    accepted.map((note) => note.id),
  );
  expect(view().notes).toEqual([...accepted, remaining]);
  await change(accepted[0]!.id, 'Changed while confirming');
  await act(async () => {
    view().onDelete!(accepted[0]!.id);
    view().onAddMark!({ x: 0.8, y: 0.8, text: 'Not added during delivery' });
  });
  expect(view().notes).toEqual([...accepted, remaining]);
  await act(async () => confirmation.resolve());
  expect(view().notes).toEqual([remaining]);
  expect(view().notes[0]).toBe(remaining);
  expect(view().status.state).toBe('sent');
  expect(view().canUndo).toBe(false);
  expect(view().canRedo).toBe(false);
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: [remaining] });
  expect(appendComposerDraft).not.toHaveBeenCalled();
  expect(attachComposerContext).not.toHaveBeenCalled();
  expect(attachComposerCapture).not.toHaveBeenCalled();
});

it('preserves rejected notes for retry and never mutates the host composer', async () => {
  await render();
  await add('Please change this');
  const notes = view().notes;
  await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
  submit.mockRejectedValueOnce(new Error('Offline'));
  await act(async () => view().onSend!());
  expect(view().status).toEqual({ state: 'failed', message: 'Offline' });
  expect(view().notes).toBe(notes);
  await act(async () => view().onSend!());
  expect(submit).toHaveBeenCalledTimes(2);
  expect(view().notes).toEqual([]);
  expect(view().status.state).toBe('sent');
  expect(appendComposerDraft).not.toHaveBeenCalled();
  expect(attachComposerContext).not.toHaveBeenCalled();
  expect(attachComposerCapture).not.toHaveBeenCalled();
});

it('keeps controls locked until accepted-note persistence finishes, then accepts new marks', async () => {
  await render();
  await add('Send this');
  const flush = deferred<void>();
  saveDraft.mockReturnValueOnce(flush.promise);
  await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
  await act(async () => view().onSend!());
  expect(submit).toHaveBeenCalledOnce();
  expect(view().notes).toEqual([]);
  expect(view().status.state).toBe('sending');
  await act(async () => flush.resolve());
  expect(view().status.state).toBe('sent');
  await add('Next mark');
  expect(view().notes).toMatchObject([{ text: 'Next mark' }]);
});

it('rejects a note mutation during asynchronous raster capture before submitting', async () => {
  await render();
  await add('Original');
  await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
  const pending = deferred<typeof raster>();
  capture.mockReturnValueOnce(pending.promise);
  await act(async () => view().onSend!());
  await change(view().notes[0]!.id, 'Changed during capture');
  await act(async () => pending.resolve(raster));
  expect(submit).not.toHaveBeenCalled();
  expect(boundary.record).not.toHaveBeenCalled();
  expect(view().status.state).toBe('failed');
  expect(view().notes[0]!.text).toBe('Changed during capture');
});

it.each([
  { version: 2, notes: [] },
  { version: 1, notes: [{ id: 'bad', x: NaN, y: 0.5, text: 'Corrupt mark' }] },
  { version: 1, notes: [null] },
])('preserves an unreadable stored draft instead of overwriting it: %j', async (stored) => {
  vi.mocked(props.nativeAuthor!.loadDraft).mockResolvedValueOnce(stored);
  await render();
  expect(view().storageMessage).toContain('Draft storage unavailable:');
  await add('Still usable in memory');
  await act(async () => vi.advanceTimersByTime(300));
  await act(async () => boundary.background!('background'));
  expect(view().notes).toMatchObject([{ text: 'Still usable in memory' }]);
  expect(saveDraft).not.toHaveBeenCalled();
  await act(async () => root!.unmount());
  root = undefined;
  expect(saveDraft).not.toHaveBeenCalled();
});

it('keeps notes in memory when the host cannot restore drafts', async () => {
  props.nativeAuthor = { ...props.nativeAuthor!, loadDraft: undefined } as unknown as NativeHost;
  await render();
  expect(view().storageMessage).toContain('Update the native app');
  await add('Do not overwrite storage');
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).not.toHaveBeenCalled();
});

it('waits for hydration, restores an unfinished note, and saves its explanation without losing recovered notes', async () => {
  const restored = deferred<unknown>();
  vi.mocked(props.nativeAuthor!.loadDraft).mockReturnValueOnce(restored.promise);
  await render();
  expect(boundary.view).toBeUndefined();
  expect(boundary.load).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).not.toHaveBeenCalled();
  await act(async () =>
    restored.resolve({
      version: 1,
      notes: [{ id: 'recovered', x: 0.1, y: 0.2, text: 'Recovered', sourceSha256: digest }],
      draft: { x: 0.3, y: 0.4, text: '', sourceSha256: digest },
    }),
  );
  expect(view().notes).toMatchObject([{ id: 'recovered', text: 'Recovered' }]);
  await act(async () => view().onDraftSave!());
  expect(view().notes).toHaveLength(1);
  await act(async () => view().onDraftChange!('Finish recovered note'));
  await act(async () => view().onDraftSave!());
  expect(view().draft).toBeUndefined();
  expect(view().notes).toMatchObject([{ id: 'recovered' }, { text: 'Finish recovered note', x: 0.3, y: 0.4 }]);
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: view().notes });
});

it('ignores late hydration after switching documents without saving over the abandoned stored copy', async () => {
  const restored = deferred<unknown>();
  vi.mocked(props.nativeAuthor!.loadDraft).mockReturnValueOnce(restored.promise);
  await render();
  await render('other.png');
  await act(async () => restored.resolve({ version: 1, notes: [{ id: 'old', x: 0.5, y: 0.5, text: 'Old' }] }));
  expect(view().notes).toEqual([]);
  expect(boundary.load).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft.mock.calls.every(([savedPath]) => savedPath === 'other.png')).toBe(true);
});

it('retains notes after a storage-save failure and clears the warning on a successful retry', async () => {
  await render();
  await add('Keep this');
  const notes = view().notes;
  saveDraft.mockRejectedValueOnce(new Error('Device storage full'));
  await act(async () => vi.advanceTimersByTime(300));
  expect(view().storageMessage).toContain("Couldn't store this draft: Device storage full");
  expect(view().notes).toBe(notes);
  await change(notes[0]!.id, 'Retry storage');
  await act(async () => vi.advanceTimersByTime(300));
  expect(view().storageMessage).toBeUndefined();
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: view().notes });
});

it('reports accepted delivery even when clearing the stored draft fails, without resurrecting accepted notes', async () => {
  await render();
  await add('Accepted once');
  await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
  saveDraft.mockRejectedValueOnce(new Error('Disk full'));
  await act(async () => view().onSend!());
  expect(submit).toHaveBeenCalledOnce();
  expect(view().notes).toEqual([]);
  expect(view().status.state).toBe('sent');
  expect(view().storageMessage).toContain("Sent, but couldn't update the stored draft:");
  expect(view().storageMessage).toContain('It may reappear after restart.');
  expect(view().canUndo).toBe(false);
});

it('rejects invalid marks and oversized explanations without damaging existing notes', async () => {
  await render();
  await add('Original');
  const notes = view().notes;
  await add('Outside image', -0.1);
  expect(view().notes).toBe(notes);
  expect(view().storageMessage).toContain("Couldn't add this mark:");
  await act(async () => view().onAddMark!({ x: 0.5, y: 0.5, text: '', points: [{ x: 0.1, y: 0.2 }] }));
  expect(view().notes).toBe(notes);
  await change(notes[0]!.id, 'x'.repeat(2049));
  expect(view().notes).toBe(notes);
  await change(notes[0]!.id, 'x'.repeat(2048));
  expect(view().notes[0]!.text).toHaveLength(2048);
});

it('preserves all 100 restored marks when adding beyond the draft limit', async () => {
  const notes = Array.from({ length: 100 }, (_, index) => ({ id: `restored-${index}`, x: 0.5, y: 0.5, text: 'Keep' }));
  vi.mocked(props.nativeAuthor!.loadDraft).mockResolvedValueOnce({ version: 1, notes });
  await render();
  await add('Over limit');
  expect(view().notes).toEqual(notes);
  expect(view().storageMessage).toContain('This draft has 100 marks.');
  await act(async () => view().onPlace!({ x: 0.2, y: 0.2 }));
  await act(async () => view().onDraftChange!('Legacy form also limited'));
  await act(async () => view().onDraftSave!());
  expect(view().notes).toEqual(notes);
  expect(view().draft?.text).toBe('Legacy form also limited');
});

it.each(['capture provider', 'geometry', 'confirmation', 'explanation'] as const)(
  'keeps notes unsent when %s is unavailable',
  async (missing) => {
    if (missing === 'capture provider') props.nativeAuthor!.renderCapture = ({ children }) => children;
    if (missing === 'confirmation') props.submitCapture = undefined;
    await render();
    await add(missing === 'explanation' ? '  ' : 'Keep until confirmed');
    const notes = view().notes;
    if (missing !== 'geometry')
      await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
    await act(async () => view().onSend!());
    expect(view().status.state).toBe('failed');
    expect(view().notes).toBe(notes);
    expect(submit).not.toHaveBeenCalled();
    expect(boundary.record).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  },
);

it('rejects capture when the image moves away and back while rasterization is pending', async () => {
  await render();
  await add('Stable evidence required');
  const notes = view().notes;
  const viewport = { width: 400, height: 200, zoom: 1, originX: 0, originY: 0 };
  await act(async () => view().onViewportChange!(viewport));
  const pending = deferred<typeof raster>();
  capture.mockReturnValueOnce(pending.promise);
  await act(async () => view().onSend!());
  await act(async () => view().onViewportChange!({ ...viewport, originX: 10 }));
  await act(async () => view().onViewportChange!(viewport));
  await act(async () => pending.resolve(raster));
  expect(view().status).toEqual({
    state: 'failed',
    message: 'The document moved during capture. Keep it still and try again.',
  });
  expect(view().notes).toBe(notes);
  expect(submit).not.toHaveBeenCalled();
  expect(boundary.record).not.toHaveBeenCalled();
});

it.each([
  { ...raster, width: 1601 },
  { ...raster, bytes: new Uint8Array(2 * 1024 * 1024 + 1) },
])('rejects evidence exceeding raster budgets before recording or delivery', async (oversized) => {
  await render();
  await add('Keep');
  const notes = view().notes;
  capture.mockResolvedValueOnce(oversized);
  await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
  await act(async () => view().onSend!());
  expect(view().status).toEqual({ state: 'failed', message: 'This capture exceeds the Author evidence budget.' });
  expect(view().notes).toBe(notes);
  expect(submit).not.toHaveBeenCalled();
  expect(boundary.record).not.toHaveBeenCalled();
});

it('restores a text edit with its original digest, keeps it on failed save, and locks duplicate saves', async () => {
  boundary.load.mockResolvedValueOnce({ kind: 'text', text: 'Server text', sourceSha256: digest });
  const originalDigest = 'b'.repeat(64);
  vi.mocked(props.nativeAuthor!.loadDraft).mockResolvedValueOnce({
    version: 1,
    notes: [],
    edit: { kind: 'text', text: 'Recovered text', sourceSha256: originalDigest },
  });
  await render('notes.md');
  expect(view().body).toEqual({ kind: 'text', text: 'Server text' });
  expect(view().edit).toMatchObject({ text: 'Recovered text', saving: false });
  vi.mocked(saveAuthorNativeText).mockRejectedValueOnce(new Error('Source changed'));
  await act(async () => view().onEditSave!());
  expect(saveAuthorNativeText).toHaveBeenLastCalledWith(
    props.sessionId,
    path,
    'Recovered text',
    originalDigest,
    expect.any(AbortSignal),
  );
  expect(view().edit).toMatchObject({ text: 'Recovered text', error: 'Source changed', saving: false });
  await act(async () => view().onEditChange!('Retry text'));
  const saved = deferred<string>();
  vi.mocked(saveAuthorNativeText).mockReturnValueOnce(saved.promise);
  await act(async () => view().onEditSave!());
  await act(async () => {
    view().onEditSave!();
    view().onEditChange!('Must not race save');
    view().onEditCancel!();
  });
  expect(saveAuthorNativeText).toHaveBeenCalledTimes(2);
  expect(view().edit).toMatchObject({ text: 'Retry text', saving: true });
  await act(async () => saved.resolve('c'.repeat(64)));
  expect(view().edit).toBeUndefined();
  expect(view().body).toEqual({ kind: 'text', text: 'Retry text' });
  expect(view().sourceSha256).toBe('c'.repeat(64));
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).toHaveBeenLastCalledWith(path, null);
});

it('starts and cancels a fresh text preview without saving or changing the loaded source', async () => {
  boundary.load.mockResolvedValueOnce({ kind: 'text', text: 'Original', sourceSha256: digest });
  await render('notes.md');
  await act(async () => view().onEdit!());
  await act(async () => view().onEditChange!('Preview only'));
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).toHaveBeenLastCalledWith(path, {
    version: 1,
    notes: [],
    edit: { kind: 'text', text: 'Preview only', sourceSha256: digest },
  });
  expect(view().body).toEqual({ kind: 'text', text: 'Original' });
  await act(async () => view().onEditCancel!());
  expect(view().edit).toBeUndefined();
  expect(saveAuthorNativeText).not.toHaveBeenCalled();
});

const structuredFile = () => {
  const fragments = [
    { id: 'cell', kind: 'cell' as const, text: 'Original', location: 'A1' },
    { id: 'formula', kind: 'cell' as const, text: '=1+1', location: 'A2', readOnly: true },
  ];
  return {
    kind: 'structured' as const,
    format: 'xlsx' as const,
    sourceSha256: digest,
    fragments,
    originalFragments: fragments,
  };
};

it.each(['digest', 'missing fragment', 'read-only replacement', 'wrong kind'] as const)(
  'preserves incompatible stored edits with %s and never overwrites their copy',
  async (reason) => {
    const file = structuredFile();
    boundary.load.mockResolvedValueOnce(
      reason === 'wrong kind' ? { kind: 'image', data: 'AQID', mimeType: 'image/png', sourceSha256: digest } : file,
    );
    vi.mocked(props.nativeAuthor!.loadDraft).mockResolvedValueOnce({
      version: 1,
      notes: [],
      edit: {
        kind: 'structured',
        sourceSha256: reason === 'digest' ? 'b'.repeat(64) : digest,
        fragments:
          reason === 'missing fragment'
            ? [{ id: 'cell', text: 'Recovered' }]
            : [
                { id: 'cell', text: 'Recovered' },
                { id: 'formula', text: reason === 'read-only replacement' ? 'Unsafe' : '=1+1' },
              ],
      },
    });
    await render(reason === 'wrong kind' ? 'drawing.png' : 'sheet.xlsx');
    expect(view().edit).toBeUndefined();
    expect(view().storageMessage).toContain('Its stored copy was kept; new notes stay in memory.');
    await act(async () => vi.advanceTimersByTime(300));
    await act(async () => boundary.background!('background'));
    expect(saveDraft).not.toHaveBeenCalled();
  },
);

it('restores compatible structured edits, protects read-only fragments, and replaces the baseline only after save', async () => {
  const file = structuredFile();
  boundary.load.mockResolvedValueOnce(file);
  vi.mocked(props.nativeAuthor!.loadDraft).mockResolvedValueOnce({
    version: 1,
    notes: [],
    edit: {
      kind: 'structured',
      sourceSha256: digest,
      fragments: [
        { id: 'cell', text: 'Recovered' },
        { id: 'formula', text: '=1+1' },
      ],
    },
  });
  await render('sheet.xlsx');
  expect(view().edit?.fragments?.[0]?.text).toBe('Recovered');
  await act(async () => view().onEditFragmentChange!('formula', 'Unsafe'));
  await act(async () => view().onEditFragmentChange!('cell', 'Updated'));
  expect(view().edit?.fragments?.map((fragment) => fragment.text)).toEqual(['Updated', '=1+1']);
  expect(view().body).toMatchObject({ fragments: file.fragments });
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).toHaveBeenLastCalledWith(path, {
    version: 1,
    notes: [],
    edit: {
      kind: 'structured',
      sourceSha256: digest,
      fragments: [
        { id: 'cell', text: 'Updated' },
        { id: 'formula', text: '=1+1' },
      ],
    },
  });
  vi.mocked(saveAuthorNativeStructured).mockRejectedValueOnce(new Error('Conflict'));
  await act(async () => view().onEditSave!());
  expect(view().edit?.error).toBe('Conflict');
  expect(view().body).toMatchObject({ fragments: file.fragments });
  vi.mocked(saveAuthorNativeStructured).mockResolvedValueOnce('b'.repeat(64));
  await act(async () => view().onEditSave!());
  expect(view().edit).toBeUndefined();
  expect(view().body).toMatchObject({ fragments: [{ text: 'Updated' }, { text: '=1+1' }] });
  await act(async () => view().onEdit!());
  expect(view().edit?.fragments?.[0]?.text).toBe('Updated');
});

it('keeps crop previews temporary and the original untouched until an explicit successful save', async () => {
  const cropImage = vi
    .fn<NativeHost['cropImage']>()
    .mockRejectedValueOnce(new Error('Decoder unavailable'))
    .mockResolvedValue(raster);
  props.nativeAuthor!.cropImage = cropImage;
  await render();
  const originalBody = view().body;
  await act(async () =>
    view().onAddMark!({
      x: 0.75,
      y: 0.75,
      text: 'Crop this',
      points: [
        { x: 0.25, y: 0.25 },
        { x: 0.75, y: 0.75 },
      ],
    }),
  );
  await act(async () => view().onSelect!(view().notes[0]!.id));
  await act(async () => view().onCrop!());
  expect(view().status).toEqual({ state: 'failed', message: 'Crop failed: Decoder unavailable' });
  expect(view().body).toBe(originalBody);
  const cropped = deferred<typeof raster>();
  cropImage.mockReturnValueOnce(cropped.promise);
  await act(async () => view().onCrop!());
  expect(view().cropping).toBe(true);
  await act(async () => view().onCrop!());
  expect(cropImage).toHaveBeenCalledTimes(2);
  await act(async () => cropped.resolve(raster));
  expect(cropImage).toHaveBeenLastCalledWith(
    expect.objectContaining({ rect: { originX: 200, originY: 100, width: 400, height: 200 }, format: 'png' }),
  );
  expect(view().edit?.image).toEqual({ uri: 'data:image/png;base64,AQID', aspectRatio: 2 });
  expect(view().body).toBe(originalBody);
  expect(view().storageMessage).toBe('Crop previews are temporary until saved.');
  await act(async () => vi.advanceTimersByTime(300));
  expect(saveDraft).toHaveBeenLastCalledWith(path, { version: 1, notes: view().notes });
  expect(saveAuthorNativeImage).not.toHaveBeenCalled();
  vi.mocked(saveAuthorNativeImage).mockRejectedValueOnce(new Error('Source changed'));
  await act(async () => view().onEditSave!());
  expect(view().edit?.error).toBe('Source changed');
  expect(view().body).toBe(originalBody);
  vi.mocked(saveAuthorNativeImage).mockResolvedValueOnce('b'.repeat(64));
  await act(async () => view().onEditSave!());
  expect(saveAuthorNativeImage).toHaveBeenLastCalledWith(
    props.sessionId,
    path,
    raster,
    digest,
    expect.any(AbortSignal),
  );
  expect(view().edit).toBeUndefined();
  expect(view().body).toMatchObject({ naturalWidth: 400, naturalHeight: 200 });
  expect(view().notes).toHaveLength(1);
  expect(view().onCrop).toBeUndefined();
});

it('keeps the host composer beside the canvas for image and text transient tabs', () => {
  for (const file of ['drawing.png', 'notes.md']) {
    const tab = authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path: file });
    expect(tab).toMatchObject({ retainComposer: true, composerAside: true });
  }
});
it('opens temporary paths only through a matching plugin canvas type', () => {
  const sessionId = props.sessionId!;
  expect(() => authorNativeOpenSourceAction.createTab({ sessionId, path: 'temporary:note.md' })).toThrow(
    'repository-relative path',
  );
  const input = { sessionId, path: 'temporary:board.canvas.json' };
  expect(authorNativeOpenSourceAction.createCanvasTab?.(input, () => [])).toBeUndefined();
  const Board = () => null;
  const slotData: WebPluginSlotProps['slotData'] = (slot) => {
    if (slot.slot !== 'author.canvas-type') return [];
    const data = slot.parse?.({
      version: 1,
      type: 'board',
      match: (path: string) => path.endsWith('.canvas.json'),
      tools: [],
      panel: Board,
    });
    return data == null ? [] : [{ pluginId: 'canvas', id: 'board', order: 0, data }];
  };
  const tab = authorNativeOpenSourceAction.createCanvasTab?.(input, slotData);
  expect(tab).toBeDefined();
  const element = (tab!.panel as (input: WebPluginSlotProps) => ReactElement)({ ...props, slotData });
  expect(element.type).toBe(Board);
  expect(element.props).toMatchObject({ source: { path: input.path } });
});

it("gives a matching plugin canvas type's panel the whole tab", () => {
  const CanvasPanel = () => null;
  const slotData = vi.fn(() => [
    {
      pluginId: 'scenes',
      id: 'scene',
      order: 0,
      data: {
        version: 1,
        type: 'scene',
        match: (path: string) => path.endsWith('.scene.md'),
        tools: [],
        panel: CanvasPanel,
      },
    },
  ]);
  const tab = authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path: 'intro.scene.md' });
  const element = (tab.panel as (input: WebPluginSlotProps) => ReactElement)({ ...props, slotData } as never);
  expect(element.type).toBe(CanvasPanel);
  expect(element.props).toMatchObject({
    sessionId: props.sessionId,
    source: { path: 'intro.scene.md', kind: 'markdown', hasUnsavedChanges: false },
  });
  expect((element.props as { source: object }).source).not.toHaveProperty('preview');
  const other = authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path: 'notes.md' });
  expect((other.panel as (input: WebPluginSlotProps) => ReactElement)({ ...props, slotData } as never).type).not.toBe(
    CanvasPanel,
  );
});
it("forwards the caller's story selection to a plugin canvas type without forcing a snapshot", () => {
  const CanvasPanel = () => null;
  const slotData = vi.fn(() => [
    {
      pluginId: 'style-system',
      id: 'story',
      order: 0,
      data: {
        version: 1,
        type: 'story',
        match: (path: string) => path.endsWith('.stories.tsx'),
        tools: [],
        panel: CanvasPanel,
      },
    },
  ]);
  const tab = authorNativeOpenSourceAction.createTab({
    sessionId: props.sessionId!,
    path: 'src/Button.stories.tsx',
    preview: { appPath: 'apps/web', storyExport: 'Primary' },
  });
  const element = (tab.panel as (input: WebPluginSlotProps) => ReactElement)({ ...props, slotData } as never);
  expect(element.type).toBe(CanvasPanel);
  expect((element.props as { source: object }).source).toEqual({
    path: 'src/Button.stories.tsx',
    kind: 'story-preview',
    hasUnsavedChanges: false,
    preview: { appPath: 'apps/web', storyExport: 'Primary' },
  });
});
it('attaches the open file to the conversation before any notes exist', () => {
  const tab = authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path: 'drawing.png' });
  expect(tab.composerContext?.(props.sessionId!)).toEqual({
    kind: 'author-document',
    source: 'author',
    id: 'drawing.png',
    label: 'drawing.png',
    content: 'Author document: drawing.png',
  });
});
it('threads the host conversation opener to the canvas', async () => {
  const openConversation = vi.fn();
  props = { ...props, openConversation };
  await render();
  expect(view().onOpenConversation).toBe(openConversation);
});

function gridLayout() {
  return { viewport: { width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }, targets: [] };
}
function gridTool(name: string) {
  const profiles = boundary.focus.mock.calls.at(
    -1,
  )![1] as readonly import('../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes').AuthorTrustedProfile[];
  return profiles.flatMap((profile) => profile.tools).find((tool) => tool.name === name)!;
}
async function describeGrid() {
  return (await gridTool('author_describe_grid').execute({}, new AbortController().signal)) as {
    geometryToken: string;
    snapshotId: string;
    generation: number;
    sourceSha256: string;
  };
}
function gridInput(description: Awaited<ReturnType<typeof describeGrid>>) {
  return {
    cell: 'A1',
    geometryToken: description.geometryToken,
    expectedGeneration: description.generation,
    expectedSourceSha256: description.sourceSha256,
    instruction: 'Feedback only',
  };
}
it('publishes a focused measured grid, adds ordinary undoable notes, and fences every call against server bytes', async () => {
  await render();
  expect(view().voiceGrid).toBe(true);
  await act(async () => view().onGridLayoutChange!(gridLayout()));
  const description = await describeGrid();
  await act(async () => gridTool('author_add_grid_note').execute(gridInput(description), new AbortController().signal));
  expect(view().notes).toMatchObject([{ text: 'Feedback only', sourceSha256: digest, voiceGrid: { cell: 'A1' } }]);
  await undo();
  expect(view().notes).toEqual([]);
  boundary.open.mockResolvedValueOnce({ path, alias: 'confirmed-image', sourceSha256: 'b'.repeat(64) });
  await expect(describeGrid()).rejects.toThrow('STALE_GRID');
  await expect(describeGrid()).rejects.toThrow('STALE_GRID');
});
it('keeps ordinary notes usable but grid disabled without host random identities', async () => {
  vi.stubGlobal('crypto', undefined);
  try {
    await render();
    expect(view().voiceGrid).toBe(false);
    expect(boundary.focus).not.toHaveBeenCalled();
    await add('Still available');
    expect(view().notes).toMatchObject([{ text: 'Still available' }]);
  } finally {
    vi.unstubAllGlobals();
  }
});
it('opens tool-result bytes in the existing canvas and sends marked feedback without file IO', async () => {
  vi.stubGlobal('crypto', webcrypto);
  try {
    const input = { sessionId: props.sessionId!, data: 'AQID', mimeType: 'image/png', title: 'Rendered story' };
    const tab = await authorNativeOpenSourceAction.createImageTab!(input);
    const again = await authorNativeOpenSourceAction.createImageTab!(input);
    expect(again.id).toBe(tab.id);
    expect(
      (await authorNativeOpenSourceAction.createImageTab!({ ...input, sessionId: 'another-host::session' })).id,
    ).not.toBe(tab.id);
    expect((await authorNativeOpenSourceAction.createImageTab!({ ...input, data: 'BAUG' })).id).not.toBe(tab.id);
    expect(tab.retainComposer).toBe(true);
    expect(tab.composerAside).toBe(true);
    await act(async () => root!.render(createElement(tab.panel, props)));
    expect(view().body).toMatchObject({ kind: 'image', uri: 'data:image/png;base64,AQID' });
    expect(view().name).toBe(input.title);
    expect(boundary.load).not.toHaveBeenCalled();
    expect(openAuthorNativeCanvas).not.toHaveBeenCalled();
    expect(view().voiceGrid).toBe(false);
    expect(boundary.focus).not.toHaveBeenCalled();
    expect(view().onEdit).toBeUndefined();
    await add('Please fix this');
    const notes = view().notes;
    await act(async () => root!.render(null));
    await act(async () => root!.render(createElement(again.panel, props)));
    expect(view().notes).toEqual(notes);
    await act(async () => view().onViewportChange!({ width: 400, height: 200, zoom: 1, originX: 0, originY: 0 }));
    await act(async () => view().onSend!());
    expect(submit).toHaveBeenCalledOnce();
    expect(boundary.record.mock.calls[0]![1].document).toMatchObject({
      path: expect.stringMatching(/^tool-result-images\/[a-f0-9]{64}\.png$/),
      markdownMedia: { kind: 'image' },
    });
    expect(view().status.state).toBe('sent');
    expect(view().notes).toEqual([]);
    expect(saveAuthorNativeImage).not.toHaveBeenCalled();
    expect(appendComposerDraft).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
it('uses host-random snapshot identities rather than restartable generation counters', async () => {
  await render();
  await act(async () => view().onGridLayoutChange!(gridLayout()));
  const first = await describeGrid();
  await act(async () => view().onGridLayoutChange!(gridLayout()));
  const second = await describeGrid();
  const tokens = [first.geometryToken, first.snapshotId, second.geometryToken, second.snapshotId];
  for (const token of tokens) expect(token).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  expect(new Set(tokens).size).toBe(4);
  expect(second.generation).toBeGreaterThan(first.generation);
});
it.each(['blur', 'background', 'keyboardDidShow', 'keyboardWillShow', 'sheet', 'layout', 'mode', 'edit'] as const)(
  'revokes old callbacks across %s and reactivation',
  async (reason) => {
    await render();
    const layout = view().onGridLayoutChange!;
    await act(async () => layout(gridLayout()));
    const oldTool = gridTool('author_describe_grid');
    await describeGrid();
    await act(async () => {
      if (reason === 'blur') {
        props.surfaceVisible = false;
        await render();
      }
      if (reason === 'background') boundary.background!('background');
      if (reason === 'keyboardDidShow' || reason === 'keyboardWillShow') boundary.keyboard.get(reason)!();
      if (reason === 'sheet') {
        boundary.sheet = true;
        boundary.sheetListeners.forEach((listener) => listener());
      }
      if (reason === 'layout') layout(undefined);
      if (reason === 'mode') {
        props.statuses = {};
        await render();
      }
      if (reason === 'edit') view().onPlace!({ x: 0.5, y: 0.5 });
    });
    await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
    await act(async () => {
      props.surfaceVisible = true;
      props.statuses = { 'po-voice': 'voice auto: listening' };
      boundary.background!('active');
      boundary.keyboard.get('keyboardDidHide')!();
      boundary.sheet = false;
      boundary.sheetListeners.forEach((listener) => listener());
      view().onDraftCancel!();
      await render();
    });
    if (reason !== 'layout') {
      await act(async () => layout(gridLayout()));
      await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
    }
  },
);
it('also bounds legacy agent comments and refuses their callbacks after the tab closes', async () => {
  boundary.load.mockResolvedValue({ kind: 'text', text: 'Canonical text', sourceSha256: digest });
  await render('notes.md');
  const comment = gridTool('author_add_comment');
  await act(async () => {
    for (let index = 0; index < 100; index += 1)
      await comment.execute({ body: `Note ${index}` }, new AbortController().signal);
  });
  expect(view().notes).toHaveLength(100);
  await expect(comment.execute({ body: 'Too many' }, new AbortController().signal)).rejects.toThrow('100 marks');
  await act(async () =>
    authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path }).onClose!(props.sessionId!),
  );
  await expect(comment.execute({ body: 'Closed' }, new AbortController().signal)).rejects.toThrow('no longer open');
  expect(view().notes).toHaveLength(100);
});
it('retains document capabilities while its tab stays open but releases viewport tools on unmount', async () => {
  await render();
  await act(async () => view().onGridLayoutChange!(gridLayout()));
  const oldTool = gridTool('author_describe_grid');
  const fingerprint = authorNativeFileLinks.fingerprint(props.sessionId);
  expect(fingerprint).not.toBe('');
  await act(async () => root!.unmount());
  root = undefined;
  expect(boundary.release).toHaveBeenCalled();
  await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
  expect(authorNativeFileLinks.fingerprint(props.sessionId)).toBe(fingerprint);
  authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path }).onClose!(props.sessionId!);
  expect(authorNativeFileLinks.fingerprint(props.sessionId)).toBe('');
});
it('fails closed without host visibility and keeps background profiles free of grid tools', async () => {
  props.surfaceVisible = undefined;
  await render();
  expect(view().voiceGrid).toBe(false);
  expect(boundary.focus).not.toHaveBeenCalled();
});
it('releases a late focus lease and refuses its tools after a path switch', async () => {
  const pending = deferred<() => void>();
  boundary.focus.mockReturnValueOnce(pending.promise);
  await render();
  const oldLayout = view().onGridLayoutChange!;
  const oldTool = gridTool('author_describe_grid');
  await render('other.png');
  const dispose = vi.fn();
  await act(async () => pending.resolve(dispose));
  expect(dispose).toHaveBeenCalledOnce();
  await act(async () => oldLayout(gridLayout()));
  await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
});
it('refuses an in-flight grid call after close and preserves all notes at the mark limit', async () => {
  vi.mocked(props.nativeAuthor!.loadDraft).mockResolvedValueOnce({
    version: 1,
    notes: Array.from({ length: 100 }, (_, i) => ({ id: `limit-${i}`, x: 0.5, y: 0.5, text: 'Keep' })),
  });
  await render();
  await act(async () => view().onGridLayoutChange!(gridLayout()));
  const description = await describeGrid();
  const tool = gridTool('author_add_grid_note');
  await expect(tool.execute(gridInput(description), new AbortController().signal)).rejects.toThrow('100 marks');
  const pending = deferred<{ path: string; alias: string; sourceSha256: string }>();
  boundary.open.mockReturnValueOnce(pending.promise);
  const result = tool.execute(gridInput(description), new AbortController().signal);
  const rejected = expect(result).rejects.toThrow('STALE_GRID');
  await act(async () =>
    authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path }).onClose!(props.sessionId!),
  );
  await act(async () => pending.resolve({ path, alias: 'confirmed-image', sourceSha256: digest }));
  await rejected;
  expect(view().notes).toHaveLength(100);
});
it('refuses capture after a path or provider change during rasterization without dropping notes', async () => {
  await render();
  await add('Keep old note');
  await act(async () => view().onViewportChange!(gridLayout().viewport));
  const pending = deferred<typeof raster>();
  capture.mockReturnValueOnce(pending.promise);
  await act(async () => view().onSend!());
  await render('other.png');
  await act(async () => pending.resolve(raster));
  expect(submit).not.toHaveBeenCalled();
  await render('drawing.png');
  expect(view().notes).toMatchObject([{ text: 'Keep old note' }]);
});

it('does not resurrect an old snapshot after batched background, keyboard, or sheet transitions', async () => {
  await render();
  const oldLayout = view().onGridLayoutChange!;
  await act(async () => oldLayout(gridLayout()));
  const oldTool = gridTool('author_describe_grid');
  await act(async () => {
    boundary.background!('background');
    boundary.background!('active');
    boundary.keyboard.get('keyboardDidShow')!();
    boundary.keyboard.get('keyboardDidHide')!();
    boundary.sheet = true;
    boundary.sheetListeners.forEach((listener) => listener());
    boundary.sheet = false;
    boundary.sheetListeners.forEach((listener) => listener());
  });
  await act(async () => oldLayout(gridLayout()));
  await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
  await expect(describeGrid()).rejects.toThrow('STALE_GRID');
  await act(async () => view().onGridLayoutChange!(gridLayout()));
  await describeGrid();
});
it('ignores late file loads and late server opens after closing or changing paths', async () => {
  const loading = deferred<AuthorNativeFile>();
  boundary.load.mockReturnValueOnce(loading.promise);
  await render();
  await act(async () =>
    authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path }).onClose!(props.sessionId!),
  );
  await act(async () => loading.resolve({ kind: 'image', data: 'AQID', mimeType: 'image/png', sourceSha256: digest }));
  expect(boundary.open).not.toHaveBeenCalled();
  const opening = deferred<{ path: string; alias: string; sourceSha256: string }>();
  boundary.open.mockReturnValueOnce(opening.promise);
  await render('late.png');
  await render('current.png');
  await act(async () => opening.resolve({ path: 'late.png', alias: 'late-alias', sourceSha256: digest }));
  expect(view().name).toBe('current.png');
  expect(boundary.focus.mock.calls.every((call) => call[2] !== 'late-alias')).toBe(true);
});
it('refuses a changed capture provider and busy grid calls while retaining unsent notes', async () => {
  await render();
  await add('Keep');
  await act(async () => {
    view().onViewportChange!(gridLayout().viewport);
    view().onGridLayoutChange!(gridLayout());
  });
  const oldTool = gridTool('author_describe_grid');
  const pending = deferred<typeof raster>();
  capture.mockReturnValueOnce(pending.promise);
  await act(async () => view().onSend!());
  await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
  capture = vi.fn(async () => raster);
  await render();
  await act(async () => pending.resolve(raster));
  expect(submit).not.toHaveBeenCalled();
  expect(view().notes).toMatchObject([{ text: 'Keep' }]);
});
it.each(['page.html', 'movie.mp4', 'document.pdf'])(
  'never exposes native grid authority for %s',
  async (unsupported) => {
    boundary.load.mockResolvedValueOnce(
      unsupported.endsWith('.html')
        ? { kind: 'text', text: '<p>Restricted</p>', sourceSha256: digest }
        : unsupported.endsWith('.pdf')
          ? { kind: 'pdf', bytes: new Uint8Array([1]), mimeType: 'application/pdf', sourceSha256: digest }
          : { kind: 'video', bytes: new Uint8Array([1]), mimeType: 'video/mp4', sourceSha256: digest },
    );
    await render(unsupported);
    await act(async () => view().onGridLayoutChange!(gridLayout()));
    expect(view().voiceGrid).toBe(false);
    expect(boundary.focus).not.toHaveBeenCalled();
  },
);

it.each(['text', 'structured'] as const)(
  'adds canonical measured %s targets without synthetic ranges',
  async (kind) => {
    boundary.load.mockResolvedValueOnce(
      kind === 'text' ? { kind: 'text', text: 'First\nSecond', sourceSha256: digest } : structuredFile(),
    );
    await render(kind === 'text' ? 'notes.txt' : 'sheet.xlsx');
    await act(async () =>
      view().onGridLayoutChange!({
        viewport: gridLayout().viewport,
        targets: [
          {
            bounds: { x: 0, y: 0, width: 400, height: 200 },
            ...(kind === 'text' ? { textRange: { startOffset: 0, endOffset: 5 } } : { fragmentId: 'cell' }),
          },
        ],
      }),
    );
    const input = gridInput(await describeGrid());
    await act(async () => gridTool('author_add_grid_note').execute(input, new AbortController().signal));
    expect(view().notes).toHaveLength(1);
    if (kind === 'structured') {
      expect(view().notes[0]!.fragmentId).toBe('cell');
      expect(view().notes[0]!.textRange).toBeUndefined();
    } else expect(view().notes[0]!.textRange).toEqual({ startOffset: 0, endOffset: 5 });
  },
);
it('keeps ordinary Author usable but grid disabled on hosts missing shell occlusion exports', async () => {
  boundary.shellSupported = false;
  await render();
  await add('Ordinary feedback works');
  expect(view().notes).toMatchObject([{ text: 'Ordinary feedback works' }]);
  expect(view().voiceGrid).toBe(false);
  expect(boundary.focus).not.toHaveBeenCalled();
});
it('reopens a committed text save against the new digest and rejects old layouts and tools', async () => {
  boundary.load.mockResolvedValueOnce({ kind: 'text', text: 'Old', sourceSha256: digest });
  await render('notes.txt');
  const layout = view().onGridLayoutChange!;
  const oldTool = gridTool('author_describe_grid');
  await act(async () => view().onEdit!());
  await act(async () => view().onEditChange!('New committed'));
  const nextDigest = 'c'.repeat(64);
  vi.mocked(saveAuthorNativeText).mockResolvedValueOnce(nextDigest);
  boundary.open.mockImplementation(async (_session: string, openedPath: string) => ({
    path: openedPath,
    alias: 'confirmed-image',
    sourceSha256: nextDigest,
  }));
  await act(async () => view().onEditSave!());
  expect(view().sourceSha256).toBe(nextDigest);
  expect(view().voiceGrid).toBe(true);
  await act(async () => layout(gridLayout()));
  await expect(oldTool.execute({}, new AbortController().signal)).rejects.toThrow('STALE_GRID');
  await expect(describeGrid()).rejects.toThrow('STALE_GRID');
  await act(async () =>
    view().onGridLayoutChange!({
      viewport: gridLayout().viewport,
      targets: [{ bounds: { x: 0, y: 0, width: 400, height: 200 }, textRange: { startOffset: 0, endOffset: 3 } }],
    }),
  );
  expect((await describeGrid()).sourceSha256).toBe(nextDigest);
});
it('never applies a late save to a different path or session', async () => {
  boundary.load.mockResolvedValueOnce({ kind: 'text', text: 'Original', sourceSha256: digest });
  await render('notes.txt');
  await act(async () => view().onEdit!());
  await act(async () => view().onEditChange!('Late save'));
  const saved = deferred<string>();
  vi.mocked(saveAuthorNativeText).mockReturnValueOnce(saved.promise);
  await act(async () => view().onEditSave!());
  props.sessionId = `${props.sessionId}-new`;
  await render('other.png');
  const body = view().body;
  await act(async () => saved.resolve('b'.repeat(64)));
  expect(view().name).toBe('other.png');
  expect(view().body).toBe(body);
});
it('does not reopen a closed canvas when a pending save commits', async () => {
  boundary.load.mockResolvedValueOnce({ kind: 'text', text: 'Original', sourceSha256: digest });
  await render('notes.txt');
  await act(async () => view().onEdit!());
  const saved = deferred<string>();
  vi.mocked(saveAuthorNativeText).mockReturnValueOnce(saved.promise);
  await act(async () => view().onEditSave!());
  await act(async () =>
    authorNativeOpenSourceAction.createTab({ sessionId: props.sessionId!, path }).onClose!(props.sessionId!),
  );
  const opens = boundary.open.mock.calls.length;
  await act(async () => saved.resolve('b'.repeat(64)));
  expect(boundary.open).toHaveBeenCalledTimes(opens);
  expect(view().sourceSha256).toBe(digest);
});

it.each([
  { mimeType: 'text/html', data: 'AQID' },
  { mimeType: 'image/svg+xml', data: 'AQID' },
  { mimeType: 'image/png', data: '' },
  { mimeType: 'image/png', data: 'not base64!' },
  { mimeType: 'image/png', data: 'A'.repeat(7 * 1024 * 1024) },
])('rejects unsupported, invalid, or oversized inline images before opening', async (image) => {
  await expect(
    authorNativeOpenSourceAction.createImageTab!({ sessionId: props.sessionId!, title: 'Picture', ...image }),
  ).rejects.toThrow();
  expect(boundary.load).not.toHaveBeenCalled();
});
