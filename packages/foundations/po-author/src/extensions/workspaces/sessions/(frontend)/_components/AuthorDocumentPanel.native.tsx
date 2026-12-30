import { useT } from '@agimon-ai/po-core/native';
import { defineHostStore, decodeBase64, encodeBase64, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { FileLinkSource, TransientTab } from '@agimon-ai/po-core/web';
import { EmptyState, Spinner } from '@agimon-ai/po-native-components';
import { subscribePresentedSheets, hasPresentedSheets } from '@agimon-ai/po-native-components/shell';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Alert, AppState, Image, Keyboard, Share } from 'react-native';

import { AUTHOR_ARTIFACT_PREFIX, AUTHOR_FILE_TAB_PREFIX } from '../../../../../constants/author';
import { AuthorConflictError } from '../../../../../dataTypes/AuthorConflictError';
import { authorCanvasTypeSlot } from '../../../../../types/authorCanvasType';
import { authorKindForPath } from '../../../../../types/authorKind';
import {
  authorPreviewActionSlot,
  type AuthorOpenSourceAction,
  type AuthorPreviewSelection,
} from '../../../../../types/authorPreview';
import {
  authorCanvasRejection,
  dropAuthorViewportSession,
  focusAuthorViewport,
  openAuthorCanvas,
  subscribeAuthorCanvasRejections,
} from '../_lib/authorBrowserBridge';
import { authorCanvasTypeForPath } from '../_lib/authorCanvasTypes';
import { authorCaptureContext } from '../_lib/authorCapturePacket';
import {
  authorNativeCanOpen,
  loadAuthorFile,
  loadAuthorMarkdownImage,
  openAuthorNativeCanvas,
  type AuthorNativeFile,
  saveAuthorNativeText,
  saveAuthorNativeStructured,
  saveAuthorNativeImage,
  type AuthorNativeStructuredFile,
} from '../_lib/authorFiles.native';
import { splitAuthorLine } from '../_lib/authorLineRange';
import { authorFrontendLogger as authorLogger } from '../_lib/authorLogger';
import { captureNativeAuthorViewport, nativeAuthorCapture } from '../_lib/authorNativeCapture';
import { parseNativeAuthorDraft, type NativeSavedEdit } from '../_lib/authorNativeDrafts';
import { nativeAuthorGridTools, type NativeAuthorGridSnapshot } from '../_lib/authorNativeGrid';
import {
  nativeAuthorRequests,
  recordNativeAuthorRequest,
  failNativeAuthorRequest,
} from '../_lib/authorNativeRequests.native';
import {
  authorNotePath,
  authorCanvasPath,
  authorNotesContent,
  nativeAuthorTextRange,
  nativeAuthorVisibleNotes,
} from '../_lib/authorNotes';
import { authorStrokeBounds } from '../_lib/authorRegions';
import { AUTHOR_RUNTIME_BINDING_IDS } from '../_lib/authorRuntime';
import type { AuthorTrustedProfile, AuthorTrustedTool, AuthorViewportSnapshot } from '../_lib/authorViewportTypes';
import { AuthorAnnotationStatusContainer } from './AuthorAnnotationStatusContainer.native';
import {
  AuthorDocumentView,
  type AuthorDocumentBody,
  type AuthorNote,
  type AuthorSendStatus,
} from './AuthorDocumentView.native';
import { AuthorImageMeasure } from './AuthorImageMeasure.native';
import type { AuthorVoiceGridLayout } from './AuthorVoiceGrid.native';

// The native host installs WebCrypto before loading compositions; RN's types omit it.
declare const crypto: { subtle: { digest(algorithm: string, bytes: Uint8Array): Promise<ArrayBuffer> } };
const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

// Session-qualified keys isolate local notes between hosts.
const notesStore = defineHostStore<Readonly<Record<string, readonly AuthorNote[]>>>({});
const noteKey = (sessionId: string, path: string) => `${sessionId}\n${path}`;
const EMPTY: readonly AuthorNote[] = [];
// @tanstack/react-store is not a native host module, so subscribe through React directly.
const subscribeNotes = (listener: () => void) => {
  const subscription = notesStore.store.subscribe(listener);
  return () => subscription.unsubscribe();
};

const subscribeRequests = (listener: () => void) => {
  const subscription = nativeAuthorRequests.store.subscribe(listener);
  return () => subscription.unsubscribe();
};
function setNotes(key: string, update: (notes: readonly AuthorNote[]) => readonly AuthorNote[]): void {
  notesStore.update((state) => ({ ...state, [key]: update(state[key] ?? EMPTY) }));
}
const formsStore = defineHostStore<Readonly<Record<string, Omit<AuthorNote, 'id'> | undefined>>>({});
const subscribeForms = (listener: () => void) => {
  const subscription = formsStore.store.subscribe(listener);
  return () => subscription.unsubscribe();
};
const hydratedKeys = new Set<string>();
function setForm(key: string, draft: Omit<AuthorNote, 'id'> | undefined): void {
  formsStore.update((state) => ({ ...state, [key]: draft }));
}

/** The server-confirmed canvas alias for each open document, the only name the agent knows it by. */
const aliasStore = defineHostStore<Readonly<Record<string, { alias: string; sourceSha256: string }>>>({});
const subscribeAliases = (listener: () => void) => {
  const subscription = aliasStore.store.subscribe(listener);
  return () => subscription.unsubscribe();
};
// Downloaded UI can run on hosts predating shell occlusion reporting.
function nativeSheetOccluded(): boolean {
  return (
    typeof subscribePresentedSheets !== 'function' || typeof hasPresentedSheets !== 'function' || hasPresentedSheets()
  );
}
let gridSequence = 0;
const pendingCanvases = new Map<string, AbortController>();
const pendingLoads = new Map<string, AbortController>();
/** The loaded text per document, so the agent's comments can be pinned beside the line they quote. */
const documentTexts = new Map<string, { text: string; sourceSha256?: string }>();

function forgetAlias(key: string): void {
  aliasStore.update((state) => {
    const next = { ...state };
    delete next[key];
    return next;
  });
}

const COMMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['body'],
  properties: { body: { type: 'string', minLength: 1 }, quote: { type: 'string' } },
} as const;

/** What the agent may do on the phone's canvas: text takes comments as notes, images are read-only as on web. */
function nativeProfiles(
  key: string,
  kind: AuthorNativeFile['kind'],
  gridTools: readonly AuthorTrustedTool[] = [],
): readonly AuthorTrustedProfile[] {
  if (kind !== 'text' && kind !== 'structured') return [{ id: AUTHOR_RUNTIME_BINDING_IDS.media, tools: gridTools }];
  return [
    {
      id: AUTHOR_RUNTIME_BINDING_IDS.text,
      tools: [
        ...gridTools,
        {
          name: 'author_add_comment',
          label: 'Add comment',
          description: 'Add a review note to the open Author document, beside the quoted text when given.',
          inputSchema: COMMENT_SCHEMA,
          execute: async (input) => {
            const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
            if (typeof value.body !== 'string' || value.body.trim() === '' || value.body.length > 2048)
              throw new Error('body must be 1 to 2048 characters');
            if (value.quote !== undefined && (typeof value.quote !== 'string' || value.quote.length > 4096))
              throw new Error('quote must be bounded text');
            if (Object.keys(value).some((name) => name !== 'body' && name !== 'quote'))
              throw new Error('Unknown comment argument.');
            const body = value.body;
            const document = documentTexts.get(key);
            if (!document || !aliasStore.store.state[key]) throw new Error('The native document is no longer open.');
            if ((notesStore.store.state[key]?.length ?? 0) >= 100)
              throw new Error('This draft has 100 marks. Send or remove some before adding more.');
            const text = document.text;
            const at = typeof value.quote === 'string' && value.quote !== '' ? text.indexOf(value.quote) : -1;
            const lines = text.split('\n').length;
            const line = at < 0 ? 0 : text.slice(0, at).split('\n').length - 1;
            const y = Math.min(1, (line + 0.5) / Math.max(1, lines));
            setNotes(key, (notes) => [
              ...notes,
              {
                id: `agent-${String(Date.now())}-${String(notes.length)}`,
                x: 0.04,
                y,
                text: body,
                sourceSha256: document.sourceSha256,
              },
            ]);
            return { added: true };
          },
        },
      ],
    },
  ];
}

/** Recheck the canonical alias against the bytes loaded by this native document. */
function openNativeCanvas(
  sessionId: string,
  path: string,
  kind: AuthorNativeFile['kind'],
  sourceSha256?: string,
): () => void {
  const key = noteKey(sessionId, path);
  pendingCanvases.get(key)?.abort();
  const controller = new AbortController();
  pendingCanvases.set(key, controller);
  forgetAlias(key);
  void openAuthorNativeCanvas(sessionId, path, controller.signal)
    .then(async (opened) => {
      if (controller.signal.aborted || pendingCanvases.get(key) !== controller) return;
      if (
        opened.path !== path ||
        !opened.alias.trim() ||
        opened.alias.length > 256 ||
        !/^[a-f0-9]{64}$/u.test(opened.sourceSha256) ||
        opened.sourceSha256 !== sourceSha256
      )
        throw new Error('The native document and canvas source differ. Reopen the file before voice targeting.');
      const { alias } = opened;
      aliasStore.update((state) => ({ ...state, [key]: { alias, sourceSha256: opened.sourceSha256 } }));
      await openAuthorCanvas(sessionId, alias, nativeProfiles(key, kind));
    })
    .catch((error: unknown) => {
      // The person can still read and mark up the file; only the agent's view of it is missing.
      if (!controller.signal.aborted)
        authorLogger.warn(`Author could not hand '${path}' to the agent: ${String(error)}`);
    })
    .finally(() => {
      if (pendingCanvases.get(key) === controller) pendingCanvases.delete(key);
    });
  return () => {
    if (pendingCanvases.get(key) === controller) controller.abort();
  };
}

function closeNativeCanvas(sessionId: string, path: string): void {
  const key = noteKey(sessionId, path);
  pendingLoads.get(key)?.abort();
  pendingLoads.delete(key);
  pendingCanvases.get(key)?.abort();
  pendingCanvases.delete(key);
  documentTexts.delete(key);
  const alias = aliasStore.store.state[key]?.alias;
  if (alias === undefined) return;
  forgetAlias(key);
  dropAuthorViewportSession(sessionId, alias);
  // Release this device's lease only. Global bridgeClose would also close the other device's canvas.
}

const fileName = (path: string) =>
  (path.startsWith(AUTHOR_ARTIFACT_PREFIX) ? path.slice(AUTHOR_ARTIFACT_PREFIX.length) : path).split('/').at(-1) ??
  path;

type NativeImage = Awaited<ReturnType<NonNullable<WebPluginSlotProps['nativeAuthor']>['cropImage']>>;
type NativeEdit = (
  | { kind: 'text'; text: string; sourceSha256: string }
  | { kind: 'structured'; file: AuthorNativeStructuredFile }
  | { kind: 'image'; image: NativeImage; uri: string; sourceSha256: string }
) & { saving: boolean; error?: string; conflict?: boolean };
const editsStore = defineHostStore<Readonly<Record<string, NativeEdit | undefined>>>({});
const subscribeEdits = (listener: () => void) => {
  const subscription = editsStore.store.subscribe(listener);
  return () => subscription.unsubscribe();
};

function setEdit(key: string, edit: NativeEdit | undefined): void {
  editsStore.update((state) => ({ ...state, [key]: edit }));
}

async function persistNativeDraft(key: string, path: string, host: WebPluginSlotProps['nativeAuthor']): Promise<void> {
  if (!hydratedKeys.has(key) || typeof host?.saveDraft !== 'function') return;
  const edit = editsStore.store.state[key];
  const savedEdit: NativeSavedEdit | undefined =
    edit?.kind === 'text'
      ? { kind: 'text', text: edit.text, sourceSha256: edit.sourceSha256 }
      : edit?.kind === 'structured'
        ? {
            kind: 'structured',
            sourceSha256: edit.file.sourceSha256,
            fragments: edit.file.fragments.map(({ id, text }) => ({ id, text })),
          }
        : undefined;
  const value = parseNativeAuthorDraft({
    version: 1,
    notes: notesStore.store.state[key] ?? EMPTY,
    draft: formsStore.store.state[key],
    edit: savedEdit,
  });
  await host.saveDraft(path, value.notes.length || value.draft || value.edit ? value : null);
}

type Loaded = { key: string; body: AuthorDocumentBody; file: AuthorNativeFile } | { key: string; error: string };
type InlineImage = Extract<AuthorNativeFile, { kind: 'image' }> & { title: string };

/** The phone's Author canvas: loads one document, keeps its notes, and hands them to the agent. */
export function AuthorDocumentPanel({
  path,
  image,
  reveal,
  ...props
}: WebPluginSlotProps & { path: string; image?: InlineImage; reveal?: TransientTab['reveal'] }) {
  const t = useT();
  const { sessionId } = props;
  const key = noteKey(sessionId ?? '', path);
  const notes = useSyncExternalStore(subscribeNotes, () => notesStore.store.state[key] ?? EMPTY);
  const binding = useSyncExternalStore(subscribeAliases, () => aliasStore.store.state[key]);
  const alias = binding?.alias;
  const ownedElsewhere = useSyncExternalStore(
    subscribeAuthorCanvasRejections,
    () => alias !== undefined && sessionId !== null && authorCanvasRejection(sessionId, alias) !== undefined,
  );
  const [loaded, setLoaded] = useState<Loaded>();
  const committed = loaded?.key === key && 'file' in loaded ? loaded : undefined;
  const [measuring, setMeasuring] = useState<{
    key: string;
    file: AuthorNativeFile;
    uri: string;
    signal: AbortSignal;
  }>();
  const draft = useSyncExternalStore(subscribeForms, () => formsStore.store.state[key]);
  const setDraft = (value: Omit<AuthorNote, 'id'> | undefined) => {
    invalidateGrid();
    setActivation((epoch) => epoch + 1);
    setForm(key, value);
  };
  const [storageState, setStorageState] = useState<{ key: string; message?: string }>();
  /** Bumped by Try again so the stored draft, and the file when it failed, are read once more. */
  const [attempt, setAttempt] = useState(0);
  const retryStorage = () => {
    setStorageState({ key });
    setAttempt((value) => value + 1);
    // A draft that failed to store is written again; one never read is read again by the load above.
    void persistNativeDraft(key, path, props.nativeAuthor).catch((error: unknown) =>
      setStorageState({
        key,
        message: t('author.ui.draftStoreFailed', "Couldn't store this draft: {error} Keep this tab open.", {
          error: error instanceof Error ? error.message : String(error),
        }),
      }),
    );
  };
  const retryLoad = () => {
    setMeasuring(undefined);
    setLoaded(undefined);
    retryStorage();
  };
  const [selectedId, setSelectedId] = useState<string>();
  const [sendState, setSendState] = useState<{ key: string; status: AuthorSendStatus }>({
    key,
    status: { state: 'idle' },
  });
  const status: AuthorSendStatus = sendState.key === key ? sendState.status : { state: 'idle' };
  const setStatus = (status: AuthorSendStatus) => setSendState({ key, status });
  const history = useRef<{
    key: string;
    past: (readonly AuthorNote[])[];
    future: (readonly AuthorNote[])[];
    present?: readonly AuthorNote[];
    group?: string;
  }>({ key, past: [], future: [] });
  const noteSequence = useRef(0);
  const requests = useSyncExternalStore(subscribeRequests, () =>
    nativeAuthorRequests.select(nativeAuthorRequests.store.state, sessionId),
  );
  const sending = useRef<'capturing' | 'submitting' | false>(false);
  const [mediaPage, setMediaPage] = useState(1);
  const [seekSeconds, setSeekSeconds] = useState<number>();
  const [cropping, setCropping] = useState(false);
  const [videoFrame, setVideoFrame] = useState<NativeImage & { timeSeconds: number }>();
  const mediaTime = useRef(0);
  const geometry = useRef<{ key: string; viewport: AuthorViewportSnapshot } | undefined>(undefined);
  const onViewportChange = useCallback(
    (viewport: AuthorViewportSnapshot) => {
      if (!live.current.mounted || live.current.key !== key || live.current.committed !== committed) return;
      const previous = geometry.current;
      if (
        previous?.key !== key ||
        previous.viewport.width !== viewport.width ||
        previous.viewport.height !== viewport.height ||
        previous.viewport.zoom !== viewport.zoom ||
        previous.viewport.originX !== viewport.originX ||
        previous.viewport.originY !== viewport.originY
      ) {
        snapshot.current = undefined;
        geometry.current = { key, viewport: { ...viewport } };
      }
    },
    [key, committed],
  );
  const edit = useSyncExternalStore(subscribeEdits, () => editsStore.store.state[key]);
  const [appActive, setAppActive] = useState(AppState.currentState === 'active');
  const [keyboardHidden, setKeyboardHidden] = useState(Keyboard.isVisible() === false);
  const [busy, setBusy] = useState(false);
  const [activation, setActivation] = useState(0);
  const subscribeSheets = useCallback(
    (listener: () => void) =>
      typeof subscribePresentedSheets !== 'function'
        ? () => undefined
        : subscribePresentedSheets(() => {
            snapshot.current = undefined;
            live.current.voiceGrid = false;
            setActivation((value) => value + 1);
            listener();
          }),
    [],
  );
  const sheetPresented = useSyncExternalStore(subscribeSheets, nativeSheetOccluded);
  const nativeCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  const voiceGrid =
    image === undefined &&
    typeof nativeCrypto?.randomUUID === 'function' &&
    !sheetPresented &&
    props.statuses?.['po-voice']?.trimStart().startsWith('voice auto:') === true &&
    props.surfaceVisible === true &&
    appActive &&
    keyboardHidden &&
    !ownedElsewhere &&
    !draft &&
    !edit &&
    !cropping &&
    !busy &&
    committed !== undefined &&
    ['image', 'text', 'structured'].includes(committed.file.kind) &&
    !/\.html?$/iu.test(path) &&
    binding !== undefined &&
    binding.sourceSha256 === committed.file.sourceSha256;
  // Each eligibility transition gets a new identity, even when returning to the same source.
  const gridIdentity = useMemo(() => ({}), [key, committed, binding, voiceGrid, activation]);
  const live = useRef({ key, committed, binding, gridIdentity, voiceGrid, mounted: true });
  live.current = { key, committed, binding, gridIdentity, voiceGrid, mounted: true };
  const snapshot = useRef<NativeAuthorGridSnapshot | undefined>(undefined);
  const layoutIdentity = useRef(gridIdentity);
  if (layoutIdentity.current !== gridIdentity) {
    layoutIdentity.current = gridIdentity;
    snapshot.current = undefined;
  }
  const invalidateGrid = () => {
    snapshot.current = undefined;
  };
  const onGridLayoutChange = useCallback(
    (layout: AuthorVoiceGridLayout | undefined) => {
      if (live.current.gridIdentity !== gridIdentity || !live.current.mounted) return;
      snapshot.current = undefined;
      if (
        !layout ||
        !voiceGrid ||
        !live.current.voiceGrid ||
        !committed ||
        !binding ||
        !sessionId ||
        nativeSheetOccluded() ||
        typeof nativeCrypto?.randomUUID !== 'function'
      )
        return;
      const file = committed.file;
      if (file.kind !== 'image' && file.kind !== 'text' && file.kind !== 'structured') return;
      if (![layout.viewport.width, layout.viewport.height].every((n) => Number.isFinite(n) && n > 0)) return;
      if (file.kind !== 'image' && !layout.targets.length) return;
      const generation = ++gridSequence;
      snapshot.current = {
        sessionId,
        documentPath: path,
        alias: binding.alias,
        sourceSha256: binding.sourceSha256,
        generation,
        geometryToken: nativeCrypto.randomUUID(),
        snapshotId: nativeCrypto.randomUUID(),
        kind: file.kind,
        viewport: { ...layout.viewport },
        targets: layout.targets.map((target) => ({
          ...target,
          bounds: { ...target.bounds },
          ...(target.textRange ? { textRange: { ...target.textRange } } : {}),
        })),
        ...(file.kind === 'text' ? { sourceText: file.text } : {}),
        ...(file.kind === 'structured' ? { fragments: file.fragments } : {}),
        ...(committed.body.kind === 'image'
          ? { naturalWidth: committed.body.naturalWidth, naturalHeight: committed.body.naturalHeight }
          : {}),
      };
    },
    [gridIdentity],
  );
  useEffect(() => {
    const show = () => {
      invalidateGrid();
      live.current.voiceGrid = false;
      setActivation((value) => value + 1);
      setKeyboardHidden(false);
    };
    const willShow = Keyboard.addListener('keyboardWillShow', show);
    const didShow = Keyboard.addListener('keyboardDidShow', show);
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      invalidateGrid();
      setActivation((value) => value + 1);
      setKeyboardHidden(true);
    });
    return () => {
      willShow.remove();
      didShow.remove();
      hide.remove();
    };
  }, []);
  useEffect(() => {
    live.current.mounted = true;
    return () => {
      live.current.mounted = false;
      invalidateGrid();
    };
  }, [key]);
  useEffect(() => {
    // Inline previews have no server-confirmed file identity to bind.
    if (!sessionId || !committed || image !== undefined) return;
    const file = committed.file;
    if (file.kind === 'text' || file.kind === 'structured')
      documentTexts.set(key, {
        text: file.kind === 'text' ? file.text : file.fragments.map((fragment) => fragment.text).join('\n'),
        sourceSha256: file.sourceSha256,
      });
    return openNativeCanvas(sessionId, path, file.kind, file.sourceSha256);
  }, [sessionId, path, committed, image]);
  type CaptureImage = NativeImage;
  const captureRef = useRef<{ key: string; capture: () => Promise<CaptureImage> } | undefined>(undefined);
  const onCaptureReady = useCallback(
    (capture: (() => Promise<CaptureImage>) | undefined) => {
      if (!live.current.mounted || live.current.key !== key || live.current.committed !== committed) return;
      if (capture !== undefined) {
        if (captureRef.current?.key !== key || captureRef.current.capture !== capture)
          captureRef.current = { key, capture };
      } else if (captureRef.current?.key === key) captureRef.current = undefined;
    },
    [key, committed],
  );

  const changeNotes = (change: (notes: readonly AuthorNote[]) => readonly AuthorNote[], group?: string) => {
    if (sending.current === 'submitting') return;
    const current = notesStore.store.state[key] ?? EMPTY;
    const next = change(current);
    if (next === current) return;
    const previous = history.current;
    const valid = previous.key === key && previous.present === current;
    history.current = {
      key,
      present: next,
      group,
      future: [],
      past:
        valid && group !== undefined && previous.group === group
          ? previous.past
          : [...(valid ? previous.past : []), current].slice(-50),
    };
    setNotes(key, () => next);
    setStatus({ state: 'idle' });
  };
  const travelHistory = (direction: 'past' | 'future') => {
    const timeline = history.current;
    const current = notesStore.store.state[key] ?? EMPTY;
    if (sending.current || timeline.key !== key || timeline.present !== current) return;
    const target = timeline[direction].at(-1);
    if (!target) return;
    const opposite = direction === 'past' ? 'future' : 'past';
    history.current = {
      ...timeline,
      present: target,
      group: undefined,
      [direction]: timeline[direction].slice(0, -1),
      [opposite]: [...timeline[opposite], current].slice(-50),
    };
    setNotes(key, () => target);
    setSelectedId(undefined);
    setStatus({ state: 'idle' });
  };
  useEffect(() => {
    if (!voiceGrid || !sessionId || !binding || !committed) return;
    let active = true;
    let release: (() => void) | undefined;
    const read = () =>
      active &&
      live.current.mounted &&
      live.current.gridIdentity === gridIdentity &&
      live.current.voiceGrid &&
      !nativeSheetOccluded() &&
      !sending.current &&
      !formsStore.store.state[key] &&
      !editsStore.store.state[key] &&
      aliasStore.store.state[key] === binding &&
      !authorCanvasRejection(sessionId, binding.alias)
        ? snapshot.current
        : undefined;
    const tools = nativeAuthorGridTools(read, (note, expected) => {
      if (read() !== expected) throw new Error('STALE_GRID: Describe the current native grid again.');
      if ((notesStore.store.state[key]?.length ?? 0) >= 100)
        throw new Error(
          t('author.ui.draftMarkLimit', 'This draft has 100 marks. Send or remove some before adding more.'),
        );
      noteSequence.current += 1;
      const parsed = parseNativeAuthorDraft({
        version: 1,
        notes: [{ ...note, id: `note-${Date.now()}-${noteSequence.current}` }],
      }).notes[0]!;
      changeNotes((notes) => [...notes, parsed]);
    }).map((tool): AuthorTrustedTool => ({
      ...tool,
      execute: async (input, signal) => {
        const expected = read();
        if (!expected) throw new Error('STALE_GRID: No loaded native grid.');
        const opened = await openAuthorNativeCanvas(sessionId, path, signal);
        signal.throwIfAborted();
        if (
          read() !== expected ||
          opened.path !== path ||
          opened.alias !== binding.alias ||
          opened.sourceSha256 !== expected.sourceSha256
        ) {
          if (read() === expected) invalidateGrid();
          throw new Error('STALE_GRID: Reopen the native source before targeting.');
        }
        return tool.execute(input, signal);
      },
    }));
    void focusAuthorViewport(sessionId, nativeProfiles(key, committed.file.kind, tools), binding.alias)
      .then((dispose) => {
        if (!active || live.current.gridIdentity !== gridIdentity) dispose();
        else release = dispose;
      })
      .catch((error: unknown) => {
        if (active) {
          invalidateGrid();
          authorLogger.warn(`Author native focus failed: ${String(error)}`);
        }
      });
    return () => {
      active = false;
      invalidateGrid();
      release?.();
    };
  }, [gridIdentity]);

  useEffect(() => {
    if (sessionId === null) return;
    const controller = new AbortController();
    pendingLoads.get(key)?.abort();
    pendingLoads.set(key, controller);
    const host = props.nativeAuthor;
    const fail = (error: unknown) => {
      if (!controller.signal.aborted) setLoaded({ key, error: error instanceof Error ? error.message : String(error) });
    };
    void (async () => {
      let restoredEdit: NativeSavedEdit | undefined;
      let restoreReady = hydratedKeys.has(key);
      if (!hydratedKeys.has(key)) {
        try {
          if (typeof host?.loadDraft !== 'function')
            throw new Error('Update the native app to keep drafts across restarts.');
          const value = await host.loadDraft(path);
          if (controller.signal.aborted) return;
          if (value !== null) {
            const restored = parseNativeAuthorDraft(value);
            setNotes(key, (notes) => [
              ...restored.notes.filter((note) => !notes.some((current) => current.id === note.id)),
              ...notes,
            ]);
            if (formsStore.store.state[key] === undefined) setForm(key, restored.draft);
            restoredEdit = restored.edit;
          }
          restoreReady = true;
        } catch (error) {
          if (controller.signal.aborted) return;
          // Never replace a corrupt/unreadable stored copy with an empty draft.
          setStorageState({
            key,
            message: t('author.ui.draftStorageUnavailable', 'Draft storage unavailable: {error} Keep this tab open.', {
              error: error instanceof Error ? error.message : String(error),
            }),
          });
        }
      }
      const file = image ?? (await loadAuthorFile(sessionId, path, controller.signal));
      if (controller.signal.aborted) return;
      if (restoredEdit && editsStore.store.state[key] === undefined) {
        if (restoredEdit.kind === 'text' && file.kind === 'text') setEdit(key, { ...restoredEdit, saving: false });
        else if (
          restoredEdit.kind === 'structured' &&
          file.kind === 'structured' &&
          restoredEdit.sourceSha256 === file.sourceSha256
        ) {
          const replacements = new Map(restoredEdit.fragments.map((fragment) => [fragment.id, fragment.text]));
          const valid =
            replacements.size === file.fragments.length &&
            file.fragments.every(
              (fragment) =>
                replacements.has(fragment.id) &&
                (!fragment.readOnly || replacements.get(fragment.id) === fragment.text),
            );
          if (valid)
            setEdit(key, {
              kind: 'structured',
              file: {
                ...file,
                fragments: file.fragments.map((fragment) => ({ ...fragment, text: replacements.get(fragment.id)! })),
              },
              saving: false,
            });
          else restoredEdit = undefined;
        } else restoredEdit = undefined;
        if (restoredEdit === undefined) {
          restoreReady = false;
          setStorageState({
            key,
            message: t(
              'author.ui.draftMismatch',
              'The stored edit no longer matches this document. Its stored copy was kept; new notes stay in memory. Keep this tab open.',
            ),
          });
        }
      }
      if (restoreReady) {
        hydratedKeys.add(key);
        setStorageState({ key });
      }
      if (file.kind === 'text') {
        documentTexts.set(key, { text: file.text, sourceSha256: file.sourceSha256 });
        setLoaded({ key, file, body: { kind: 'text', text: file.text } });
      } else if (file.kind === 'structured') {
        documentTexts.set(key, {
          text: file.fragments.map((fragment) => fragment.text).join('\n'),
          sourceSha256: file.sourceSha256,
        });
        setLoaded({ key, file, body: { kind: 'structured', format: file.format, fragments: file.fragments } });
      } else if (file.kind === 'pdf' || file.kind === 'video') {
        setLoaded({ key, file, body: { kind: file.kind } });
        setMediaPage(1);
        setSeekSeconds(undefined);
        setVideoFrame(undefined);
        mediaTime.current = 0;
      } else {
        setMeasuring({ key, file, uri: `data:${file.mimeType};base64,${file.data}`, signal: controller.signal });
      }
    })().catch(fail);
    return () => {
      controller.abort();
      if (pendingLoads.get(key) === controller) pendingLoads.delete(key);
    };
  }, [sessionId, path, key, image, attempt]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void persistNativeDraft(key, path, props.nativeAuthor)
        .then(() => {
          if (hydratedKeys.has(key)) setStorageState({ key });
        })
        .catch((error: unknown) =>
          setStorageState({
            key,
            message: t('author.ui.draftStoreFailed', "Couldn't store this draft: {error} Keep this tab open.", {
              error: error instanceof Error ? error.message : String(error),
            }),
          }),
        );
    }, 300);
    return () => clearTimeout(timer);
  }, [key, path, notes, draft, edit]);

  useEffect(() => {
    let mounted = true;
    const host = props.nativeAuthor;
    const flush = () => {
      void persistNativeDraft(key, path, host).catch((error: unknown) => {
        authorLogger.warn(`Author draft storage failed for '${path}': ${String(error)}`);
        if (mounted)
          setStorageState({
            key,
            message: t('author.ui.draftStoreFailed', "Couldn't store this draft: {error} Keep this tab open.", {
              error: String(error),
            }),
          });
      });
    };
    const subscription = AppState.addEventListener('change', (state) => {
      invalidateGrid();
      live.current.voiceGrid = false;
      setActivation((value) => value + 1);
      setAppActive(state === 'active');
      if (state !== 'active') flush();
    });
    return () => {
      mounted = false;
      subscription.remove();
      flush();
    };
  }, [key, path]);

  // The host header already shows the file name; this fills its quiet line and trailing spinner.
  const { setTabHeader } = props;
  const loadedFile = loaded?.key === key && 'file' in loaded ? loaded.file : undefined;
  const latestRequest = requests.filter((request) => request.documentPath === path).at(-1);
  const working = latestRequest?.status === 'REQUESTED' || latestRequest?.status === 'CHANGING';
  const subtitle =
    loadedFile === undefined
      ? undefined
      : working
        ? t('author.ui.workingNotes', 'Po is working on your {notes}', {
            notes:
              latestRequest.regions.length === 1
                ? t('author.ui.noteCountOne', '{count} note', { count: latestRequest.regions.length })
                : t('author.ui.noteCount', '{count} notes', { count: latestRequest.regions.length }),
          })
        : `${
            loadedFile.kind === 'structured'
              ? loadedFile.format === 'pptx'
                ? t('author.ui.kindSlides', 'Slides')
                : t('author.ui.kindSpreadsheet', 'Spreadsheet')
              : loadedFile.kind === 'text'
                ? /\.(?:md|markdown)$/iu.test(path)
                  ? t('author.ui.kindMarkdown', 'Markdown')
                  : t('author.ui.kindText', 'Text')
                : loadedFile.kind === 'pdf'
                  ? t('author.ui.kindPDF', 'PDF')
                  : loadedFile.kind === 'video'
                    ? t('author.ui.kindVideo', 'Video')
                    : t('author.ui.kindImage', 'Image')
          }${notes.length ? t('author.ui.unsentNotes', ' \u00b7 {notes}, not sent', { notes: loadedFile.kind === 'image' ? (notes.length === 1 ? t('author.ui.markCountOne', '{count} mark', { count: notes.length }) : t('author.ui.markCount', '{count} marks', { count: notes.length })) : notes.length === 1 ? t('author.ui.noteCountOne', '{count} note', { count: notes.length }) : t('author.ui.noteCount', '{count} notes', { count: notes.length }) }) : ''}`;
  useEffect(() => {
    if (setTabHeader && subtitle !== undefined)
      setTabHeader({
        subtitle,
        ...(working ? { action: <Spinner color="green" label={t('author.ui.poIsWorking', 'Po is working')} /> } : {}),
      });
  }, [setTabHeader, subtitle, working]);
  if (sessionId === null)
    return <EmptyState title={t('author.ui.thisSessionIsUnavailable', 'This session is unavailable.')} />;
  const current = loaded?.key === key ? loaded : undefined;
  if (current === undefined && measuring?.key === key)
    return (
      <AuthorImageMeasure
        uri={measuring.uri}
        onMeasured={(size) => {
          if (measuring.signal.aborted || live.current.key !== key || !live.current.mounted) return;
          setLoaded(
            'error' in size
              ? { key, error: size.error }
              : {
                  key,
                  file: measuring.file,
                  body: {
                    kind: 'image',
                    uri: measuring.uri,
                    aspectRatio: size.height > 0 ? size.width / size.height : 1,
                    naturalWidth: size.width,
                    naturalHeight: size.height,
                  },
                },
          );
        }}
      />
    );
  if (current === undefined) return <Spinner label={t('author.ui.opening', 'Opening')} />;
  if ('error' in current)
    return (
      <EmptyState
        tone="error"
        title={t('author.ui.couldnTOpenThisFile', "Couldn't open this file")}
        description={current.error}
        action={{ label: t('author.ui.tryAgain', 'Try again'), onAction: retryLoad, testId: 'author-open-retry' }}
      />
    );

  const visibleNotes = nativeAuthorVisibleNotes(
    notes,
    current.file.kind,
    mediaPage,
    videoFrame?.timeSeconds,
    current.file.sourceSha256,
  );
  const send = async () => {
    if (sending.current) return;
    if (!live.current.mounted || live.current.key !== key || live.current.committed !== current) return;
    const sourceBinding = live.current.binding;
    sending.current = 'capturing';
    invalidateGrid();
    setBusy(true);
    const sourceNotes = notesStore.store.state[key] ?? EMPTY;
    const sent = nativeAuthorVisibleNotes(
      sourceNotes,
      current.file.kind,
      mediaPage,
      videoFrame?.timeSeconds,
      current.file.sourceSha256,
    ).slice(0, 16);
    const capturedAt = Date.now();
    const captureId = `native-author-${String(capturedAt)}-${sent[0]?.id ?? 'notes'}`;
    let recorded = false;
    try {
      if (!sent.length) throw new Error('Open a marked page or capture its video frame before sending notes.');
      if (sent.some((note) => !note.text.trim()))
        throw new Error(
          t('author.ui.addAnExplanationToEachMarkBeforeSending', 'Add an explanation to each mark before sending.'),
        );
      if (!props.submitCapture)
        throw new Error('This host cannot confirm feedback delivery. Your notes have not been sent.');
      const provider = captureRef.current;
      if (provider?.key !== key)
        throw new Error('The document is not ready to capture. Try again when it has finished opening.');
      const { capture, viewport } = await captureNativeAuthorViewport(provider.capture, () =>
        geometry.current?.key === key ? geometry.current.viewport : undefined,
      );
      if (
        !live.current.mounted ||
        live.current.key !== key ||
        live.current.committed !== current ||
        live.current.binding !== sourceBinding ||
        aliasStore.store.state[key] !== sourceBinding ||
        captureRef.current !== provider
      )
        throw new Error('The source or capture provider changed during capture. Your notes are still here.');
      if ((notesStore.store.state[key] ?? EMPTY) !== sourceNotes)
        throw new Error('The notes changed during capture. Keep them still and try again.');
      // Capture's generation fence must finish before the sending UI changes its children.
      sending.current = 'submitting';
      setStatus({ state: 'sending' });
      if (capture.bytes.byteLength > 2 * 1024 * 1024 || Math.max(capture.width, capture.height) > 1600)
        throw new Error('This capture exceeds the Author evidence budget.');
      const { file, body } = current;
      const { packet, regions } = nativeAuthorCapture(
        captureId,
        capturedAt,
        {
          path,
          version: 1,
          sourceSha256: file.sourceSha256,
          kind:
            file.kind === 'structured'
              ? file.format
              : file.kind === 'text' && /\.html?$/iu.test(path)
                ? 'html'
                : file.kind,
          ...(file.kind === 'structured' ? { fragments: file.fragments } : {}),
          ...(file.kind === 'text' ? { sourceText: file.text } : {}),
          ...(body.kind === 'image' ? { naturalWidth: body.naturalWidth, naturalHeight: body.naturalHeight } : {}),
          ...(image === undefined ? {} : { markdownMedia: { kind: 'image' as const } }),
        },
        sent,
        viewport,
        alias,
      );
      recordNativeAuthorRequest(sessionId, packet, regions);
      recorded = true;
      await props.submitCapture({
        data: encodeBase64(capture.bytes),
        mimeType: capture.mimeType,
        context: authorCaptureContext(packet, t),
      });
      // Accepted feedback cannot be resurrected by Undo and submitted twice.
      if (history.current.key === key) history.current = { key, past: [], future: [] };
      setNotes(key, (notes) => notes.filter((note) => !sent.includes(note)));
      setSelectedId(undefined);
      await persistNativeDraft(key, path, props.nativeAuthor).catch((error: unknown) =>
        setStorageState({
          key,
          message: t(
            'author.ui.draftUpdateFailed',
            "Sent, but couldn't update the stored draft: {error} It may reappear after restart.",
            { error: String(error) },
          ),
        }),
      );
      setStatus({ state: 'sent' });
    } catch (error) {
      if (recorded) failNativeAuthorRequest(sessionId, captureId, error);
      setStatus({ state: 'failed', message: error instanceof Error ? error.message : String(error) });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const save = async () => {
    const pending = editsStore.store.state[key];
    if (pending === undefined || pending.saving) return;
    const source = live.current.committed;
    const load = pendingLoads.get(key);
    const stillCurrent = () =>
      live.current.mounted &&
      live.current.key === key &&
      live.current.committed === source &&
      load?.signal.aborted === false;
    invalidateGrid();
    setEdit(key, { ...pending, saving: true });
    try {
      // A save finishes even if its tab becomes hidden. Its draft is retained until the server accepts it.
      const signal = new AbortController().signal;
      if (pending.kind === 'structured') {
        const digest = await saveAuthorNativeStructured(sessionId, path, pending.file, signal);
        if (!stillCurrent()) {
          setEdit(key, undefined);
          return;
        }
        const file = {
          ...pending.file,
          sourceSha256: digest,
          originalFragments: pending.file.fragments.map((fragment) => ({ ...fragment })),
        };
        documentTexts.set(key, {
          text: file.fragments.map((fragment) => fragment.text).join('\n'),
          sourceSha256: file.sourceSha256,
        });
        setLoaded({ key, file, body: { kind: 'structured', format: file.format, fragments: file.fragments } });
      } else if (pending.kind === 'image') {
        const digest = await saveAuthorNativeImage(sessionId, path, pending.image, pending.sourceSha256, signal);
        if (!stillCurrent()) {
          setEdit(key, undefined);
          return;
        }
        const { width, height, mimeType, bytes } = pending.image;
        setLoaded({
          key,
          file: { kind: 'image', data: encodeBase64(bytes), mimeType, sourceSha256: digest },
          body: {
            kind: 'image',
            uri: pending.uri,
            aspectRatio: width / height,
            naturalWidth: width,
            naturalHeight: height,
          },
        });
      } else {
        const digest = await saveAuthorNativeText(sessionId, path, pending.text, pending.sourceSha256, signal);
        if (!stillCurrent()) {
          setEdit(key, undefined);
          return;
        }
        documentTexts.set(key, { text: pending.text, sourceSha256: digest });
        setLoaded({
          key,
          file: { kind: 'text', text: pending.text, sourceSha256: digest },
          body: { kind: 'text', text: pending.text },
        });
      }
      setEdit(key, undefined);
    } catch (error) {
      // A conflict keeps the edit but blocks Save, so nothing overwrites the newer file.
      setEdit(key, {
        ...pending,
        saving: false,
        conflict: error instanceof AuthorConflictError,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const native = props.nativeAuthor;
  const selectedNote = notes.find((note) => note.id === selectedId);
  const cropBounds = selectedNote?.points === undefined ? null : authorStrokeBounds(selectedNote.points);
  const canCrop =
    image === undefined &&
    native !== undefined &&
    current.file.kind === 'image' &&
    current.file.sourceSha256 !== undefined &&
    selectedNote?.sourceSha256 === current.file.sourceSha256 &&
    /\.(?:png|jpe?g)$/iu.test(path) &&
    !path.startsWith(AUTHOR_ARTIFACT_PREFIX) &&
    current.body.kind === 'image' &&
    current.body.naturalWidth !== undefined &&
    current.body.naturalHeight !== undefined &&
    cropBounds !== null;
  const crop = async () => {
    if (
      !canCrop ||
      cropping ||
      current.file.kind !== 'image' ||
      current.body.kind !== 'image' ||
      !native ||
      !cropBounds
    )
      return;
    const width = current.body.naturalWidth!;
    const height = current.body.naturalHeight!;
    const originX = Math.floor(cropBounds.x * width);
    const originY = Math.floor(cropBounds.y * height);
    const source = live.current.committed;
    const load = pendingLoads.get(key);
    invalidateGrid();
    setCropping(true);
    try {
      const image = await native.cropImage({
        source: { sessionId, bytes: decodeBase64(current.file.data), mimeType: current.file.mimeType },
        rect: {
          originX,
          originY,
          width: Math.max(1, Math.min(width, Math.ceil((cropBounds.x + cropBounds.width) * width)) - originX),
          height: Math.max(1, Math.min(height, Math.ceil((cropBounds.y + cropBounds.height) * height)) - originY),
        },
        format: /\.png$/iu.test(path) ? 'png' : 'jpeg',
        signal: new AbortController().signal,
      });
      if (
        !live.current.mounted ||
        live.current.key !== key ||
        live.current.committed !== source ||
        load?.signal.aborted !== false
      )
        return;
      setEdit(key, {
        kind: 'image',
        image,
        uri: `data:${image.mimeType};base64,${encodeBase64(image.bytes)}`,
        sourceSha256: current.file.sourceSha256!,
        saving: false,
      });
    } catch (error) {
      setStatus({
        state: 'failed',
        message: t('author.ui.cropFailed', 'Crop failed: {error}', {
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    } finally {
      setCropping(false);
    }
  };
  const nativeContent =
    current.file.kind === 'pdf' ? (
      (native?.renderPdf({
        key,
        source: { sessionId, bytes: current.file.bytes, mimeType: current.file.mimeType },
        page: mediaPage,
        onPageChange: ({ page }) => setMediaPage(page),
      }) ?? (
        <EmptyState title={t('author.ui.updateTheNativeAppToViewThisPdf', 'Update the native app to view this PDF.')} />
      ))
    ) : current.file.kind === 'video' ? (
      videoFrame !== undefined ? (
        <Image
          accessibilityLabel={t('author.ui.videoFrameAtSeconds', 'Video frame at {seconds} seconds', {
            seconds: String(videoFrame.timeSeconds),
          })}
          source={{ uri: `data:${videoFrame.mimeType};base64,${encodeBase64(videoFrame.bytes)}` }}
          style={{ width: '100%', aspectRatio: videoFrame.width / videoFrame.height }}
          resizeMode="contain"
        />
      ) : (
        (native?.renderVideo({
          key,
          source: { sessionId, bytes: current.file.bytes, mimeType: current.file.mimeType },
          seekSeconds,
          onTimeChange: (seconds) => {
            mediaTime.current = seconds;
          },
          onFrame: (frame) => {
            mediaTime.current = frame.timeSeconds;
            setVideoFrame(frame);
          },
        }) ?? (
          <EmptyState
            title={t('author.ui.updateTheNativeAppToPlayThisVideo', 'Update the native app to play this video.')}
          />
        ))
      )
    ) : current.file.kind === 'text' && /\.html?$/iu.test(path) ? (
      native?.renderHtml({ key, html: current.file.text })
    ) : undefined;
  const noteLocation = () =>
    current.file.kind === 'pdf'
      ? { page: mediaPage }
      : current.file.kind === 'video'
        ? { timeSeconds: mediaTime.current }
        : {};
  const view = (
    <AuthorDocumentView
      reveal={reveal}
      voiceGrid={voiceGrid}
      onGridLayoutChange={onGridLayoutChange}
      onOpenConversation={props.openConversation}
      name={image?.title ?? fileName(path)}
      body={current.body}
      sourceSha256={current.file.sourceSha256}
      loadImage={(imagePath) => loadAuthorMarkdownImage(sessionId, path, imagePath)}
      nativeContent={nativeContent}
      captureContent={(children) => native?.renderCapture({ key, children, onReady: onCaptureReady }) ?? children}
      onViewportChange={onViewportChange}
      onResumeVideo={
        videoFrame === undefined
          ? undefined
          : () => {
              setSeekSeconds(videoFrame.timeSeconds);
              setVideoFrame(undefined);
            }
      }
      storageMessage={
        storageState?.key === key
          ? (storageState.message ??
            (edit?.kind === 'image'
              ? t('author.ui.cropPreviewsAreTemporaryUntilSaved', 'Crop previews are temporary until saved.')
              : undefined))
          : undefined
      }
      onStorageRetry={storageState?.key === key && storageState.message !== undefined ? retryStorage : undefined}
      page={current.file.kind === 'pdf' ? mediaPage : undefined}
      timeSeconds={current.file.kind === 'video' ? mediaTime.current : undefined}
      notes={notes}
      requests={requests.filter((request) => request.documentPath === path)}
      annotationStatus={sessionId ? <AuthorAnnotationStatusContainer sessionId={sessionId} path={path} /> : undefined}
      draft={draft}
      status={status}
      edit={
        edit?.kind === 'structured'
          ? { fragments: edit.file.fragments, saving: edit.saving, error: edit.error, conflict: edit.conflict }
          : edit?.kind === 'image'
            ? {
                image: { uri: edit.uri, aspectRatio: edit.image.width / edit.image.height },
                saving: edit.saving,
                error: edit.error,
              }
            : edit
      }
      onCrop={canCrop ? () => void crop() : undefined}
      cropping={cropping}
      onEdit={
        (current.file.kind === 'text' || current.file.kind === 'structured') &&
        current.file.sourceSha256 !== undefined &&
        !path.startsWith(AUTHOR_ARTIFACT_PREFIX)
          ? () => {
              invalidateGrid();
              setActivation((epoch) => epoch + 1);
              if (current.file.kind === 'text' && current.file.sourceSha256 !== undefined)
                setEdit(key, {
                  kind: 'text',
                  text: current.file.text,
                  sourceSha256: current.file.sourceSha256,
                  saving: false,
                });
              else if (current.file.kind === 'structured')
                setEdit(key, { kind: 'structured', file: current.file, saving: false });
            }
          : undefined
      }
      onEditChange={(text) => {
        if (edit?.kind === 'text' && !edit.saving) setEdit(key, { ...edit, text });
      }}
      onEditFragmentChange={(id, text) => {
        if (edit?.kind !== 'structured' || edit.saving) return;
        const fragments = edit.file.fragments.map((fragment) =>
          fragment.id === id && !fragment.readOnly ? { ...fragment, text } : fragment,
        );
        setEdit(key, { ...edit, file: { ...edit.file, fragments } });
      }}
      onEditCancel={() => {
        if (!edit?.saving) {
          invalidateGrid();
          setActivation((epoch) => epoch + 1);
          setEdit(key, undefined);
        }
      }}
      onEditSave={() => void save()}
      onEditCopy={() => {
        const text =
          edit?.kind === 'text'
            ? edit.text
            : edit?.kind === 'structured'
              ? edit.file.fragments.map((fragment) => fragment.text).join('\n\n')
              : undefined;
        // ponytail: no clipboard module on native, so the system share sheet offers Copy.
        if (text !== undefined)
          void Share.share({ message: text }).catch((error: unknown) =>
            setStorageState({
              key,
              message: t(
                'author.ui.couldNotShareEdits',
                "Couldn't open the share sheet: {error} Your edits are still here.",
                {
                  error: error instanceof Error ? error.message : String(error),
                },
              ),
            }),
          );
      }}
      onEditReload={() =>
        Alert.alert(
          t('author.ui.reloadFromDisk', 'Reload from disk'),
          t(
            'author.ui.reloadFromDiskConfirmNative',
            'Reload from disk? Your unsaved edits are replaced. Your notes stay here.',
          ),
          [
            { text: t('author.ui.cancel', 'Cancel'), style: 'cancel' },
            {
              text: t('author.ui.reloadFromDisk', 'Reload from disk'),
              style: 'destructive',
              onPress: () => {
                setEdit(key, undefined);
                retryLoad();
              },
            },
          ],
        )
      }
      ownedElsewhere={ownedElsewhere}
      {...(selectedId === undefined ? {} : { selectedId })}
      onPlace={
        current.file.kind === 'video' && videoFrame === undefined
          ? undefined
          : (point) => {
              setSelectedId(undefined);
              setDraft({
                ...point,
                ...noteLocation(),
                sourceSha256: current.file.sourceSha256,
                text: draft?.text ?? '',
              });
            }
      }
      onSelectText={
        current.file.kind === 'text' &&
        current.file.sourceSha256 !== undefined &&
        /^[a-f0-9]{64}$/u.test(current.file.sourceSha256) &&
        !/\.html?$/iu.test(path)
          ? (textRange) => {
              if (current.file.kind !== 'text' || nativeAuthorTextRange(current.file.text, textRange) === undefined)
                return;
              setSelectedId(undefined);
              setDraft({
                x: 0.5,
                y: 0.5,
                textRange: { ...textRange },
                sourceSha256: current.file.sourceSha256,
                text: '',
              });
            }
          : undefined
      }
      onDraw={
        current.file.kind === 'video' && videoFrame === undefined
          ? undefined
          : (points) => {
              const point = points.at(-1);
              if (point === undefined) return;
              setSelectedId(undefined);
              setDraft({ ...point, ...noteLocation(), sourceSha256: current.file.sourceSha256, text: '', points });
            }
      }
      onAddMark={
        current.file.kind === 'image'
          ? (mark) => {
              if (sending.current === 'submitting') return;
              if ((notesStore.store.state[key]?.length ?? 0) >= 100) {
                setStorageState({
                  key,
                  message: t(
                    'author.ui.draftMarkLimit',
                    'This draft has 100 marks. Send or remove some before adding more.',
                  ),
                });
                return;
              }
              try {
                noteSequence.current += 1;
                const note = parseNativeAuthorDraft({
                  version: 1,
                  notes: [
                    {
                      ...mark,
                      id: `note-${Date.now()}-${noteSequence.current}`,
                      sourceSha256: current.file.sourceSha256,
                    },
                  ],
                }).notes[0]!;
                changeNotes((notes) => [...notes, note]);
              } catch (error) {
                setStorageState({
                  key,
                  message: t(
                    'author.ui.markFailed',
                    "Couldn't add this mark: {error} Your other notes are still here.",
                    { error: error instanceof Error ? error.message : String(error) },
                  ),
                });
              }
            }
          : undefined
      }
      onNoteChange={(id, text) => {
        if (text.length > 2048) return;
        changeNotes((notes) => notes.map((note) => (note.id === id ? { ...note, text } : note)), id);
      }}
      canUndo={history.current.key === key && history.current.present === notes && history.current.past.length > 0}
      canRedo={history.current.key === key && history.current.present === notes && history.current.future.length > 0}
      onUndo={() => travelHistory('past')}
      onRedo={() => travelHistory('future')}
      onSelect={(id) => {
        history.current.group = undefined;
        const note = notes.find((note) => note.id === id);
        if (note?.page !== undefined) setMediaPage(note.page);
        if (note?.timeSeconds !== undefined) {
          setVideoFrame(undefined);
          setSeekSeconds(note.timeSeconds);
        }
        setSelectedId((value) => (current.file.kind === 'image' ? id : value === id ? undefined : id));
      }}
      onDelete={(id) => {
        changeNotes((notes) => notes.filter((note) => note.id !== id));
        if (selectedId === id) setSelectedId(undefined);
      }}
      onClearMarks={() => {
        changeNotes(() => []);
        setSelectedId(undefined);
      }}
      onRemoveNotes={(ids) => {
        changeNotes((notes) => notes.filter((note) => !ids.includes(note.id)));
        if (selectedId !== undefined && ids.includes(selectedId)) setSelectedId(undefined);
      }}
      onDraftChange={(text) => {
        if (draft !== undefined) setDraft({ ...draft, text });
      }}
      onDraftCancel={() => setDraft(undefined)}
      onDraftSave={() => {
        if (draft === undefined || draft.text.trim() === '') return;
        if (sending.current) return;
        if (notes.length >= 100) {
          setStorageState({
            key,
            message: t('author.ui.draftMarkLimit', 'This draft has 100 marks. Send or remove some before adding more.'),
          });
          return;
        }
        noteSequence.current += 1;
        changeNotes((notes) => [...notes, { ...draft, id: `note-${Date.now()}-${noteSequence.current}` }]);
        setDraft(undefined);
        if (status.state !== 'sending') setStatus({ state: 'idle' });
      }}
      sendCount={Math.min(16, visibleNotes.length)}
      onSend={() => void send()}
    />
  );
  return view;
}

function tabId(sessionId: string, path: string): string {
  let hash = 2166136261;
  for (const char of `${sessionId}\n${path}`) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `${AUTHOR_FILE_TAB_PREFIX}${(hash >>> 0).toString(36)}`;
}

/** The Author tab for one validated path; callers decide whether the phone can show it. */
function authorNativeTab(
  sessionId: string,
  valid: string,
  preview?: AuthorPreviewSelection,
  reveal?: TransientTab['reveal'],
): TransientTab {
  return {
    id: tabId(sessionId, valid),
    label: fileName(valid),
    ...(reveal === undefined ? {} : { reveal }),
    // The host keeps its composer, shown beside the canvas, for images and text alike.
    retainComposer: true,
    composerAside: true,
    panel: (props) => {
      // A plugin canvas type with its own view takes the whole tab on the phone.
      const CanvasTypePanel = authorCanvasTypeForPath(
        props.slotData(authorCanvasTypeSlot).map((fill) => fill.data),
        valid,
      )?.panel;
      if (CanvasTypePanel !== undefined) {
        // The panel chooses live or snapshot itself, so a caller's story selection passes through unchanged.
        const source = {
          path: valid,
          kind: authorKindForPath(valid),
          hasUnsavedChanges: editsStore.store.state[noteKey(sessionId, valid)] !== undefined,
          ...(preview === undefined ? {} : { preview }),
        };
        return <CanvasTypePanel {...props} sessionId={sessionId} source={source} />;
      }
      if (/\.stories\.(?:jsx?|tsx?)$/iu.test(valid)) {
        const source = {
          path: valid,
          kind: 'story-preview',
          hasUnsavedChanges: editsStore.store.state[noteKey(sessionId, valid)] !== undefined,
          // Native story feedback is always a raster snapshot, never an embedded browser screen.
          preview: {
            appPath: preview?.appPath ?? '',
            storyExport: preview?.storyExport ?? 'Playground',
            snapshot: true,
          },
        };
        const action = props.slotData(authorPreviewActionSlot).find((fill) => fill.data.supportsSource?.(source));
        const Preview = action?.data.embeddedPanel;
        if (Preview !== undefined) return <Preview {...props} sessionId={sessionId} source={source} />;
      }
      return <AuthorDocumentPanel {...props} sessionId={sessionId} path={valid} reveal={reveal} />;
    },
    onClose(target) {
      closeNativeCanvas(target, valid);
    },
    composerContext(target) {
      const key = noteKey(target, valid);
      const notes = notesStore.store.state[key] ?? EMPTY;
      // Server-confirmed alias only, so the agent is pointed at the canvas it can actually reach.
      const alias = aliasStore.store.state[key]?.alias;
      return {
        kind: 'author-document',
        source: 'author',
        id: valid,
        label: alias === undefined ? fileName(valid) : `${alias} · ${fileName(valid)}`,
        content: authorNotesContent(valid, notes),
      };
    },
  };
}

/** The `author.open-source` fill on the phone: the same contract web reads, opening the native canvas. */
export const authorNativeOpenSourceAction: AuthorOpenSourceAction = {
  version: 1,
  // A plugin canvas type opens any file it claims, before the built-in kinds are checked.
  createCanvasTab({ sessionId, path, reveal }, slotData) {
    const valid = authorCanvasPath(path);
    if (sessionId.trim() === '' || valid === undefined) return undefined;
    return authorCanvasTypeForPath(
      slotData(authorCanvasTypeSlot).map((fill) => fill.data),
      valid,
    ) === undefined
      ? undefined
      : authorNativeTab(sessionId, valid, undefined, reveal);
  },
  createTab({ sessionId, path, preview }): TransientTab {
    const valid = authorNotePath(path);
    if (sessionId.trim() === '' || valid === undefined)
      throw new Error('Author source opening requires a session and a repository-relative path.');
    // Callers fall back to their own viewer, so PDFs and video keep working until the phone can mark them up.
    if (!authorNativeCanOpen(valid)) throw new Error('This kind of file cannot be marked up on this device yet.');
    return authorNativeTab(sessionId, valid, preview);
  },
  async createImageTab({ sessionId, data, mimeType, title }) {
    if (sessionId.trim() === '' || !/^image\/(?:png|jpeg|gif|webp|bmp)$/u.test(mimeType))
      throw new Error('Author requires a session and a supported image.');
    if (!data || data.length > 4 * Math.ceil(MAX_INLINE_IMAGE_BYTES / 3) || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data))
      throw new Error('This image is empty, invalid, or too large to open here (5 MiB limit).');
    const bytes = decodeBase64(data);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES)
      throw new Error('This image is empty or too large to open here (5 MiB limit).');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sourceSha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
    // A synthetic identity, never a path to read or overwrite. Reopening restores this picture's notes.
    const path = `tool-result-images/${sourceSha256}.${mimeType.slice('image/'.length)}`;
    const image: InlineImage = { kind: 'image', data, mimeType, sourceSha256, title };
    return {
      id: `${tabId(sessionId, path)}-image-${sourceSha256}`,
      label: title,
      // Same as a file tab: the composer stays beside the picture so Ask Po is one tap away.
      retainComposer: true,
      composerAside: true,
      panel: (props) => <AuthorDocumentPanel {...props} sessionId={sessionId} path={path} image={image} />,
      composerContext(target) {
        const key = noteKey(target, path);
        return {
          kind: 'author-document',
          source: 'author',
          id: path,
          label: title,
          content: authorNotesContent(path, notesStore.store.state[key] ?? EMPTY),
        };
      },
    };
  },
};

const nativeFileTab = (sessionId: string | null, path: string): TransientTab | undefined => {
  if (sessionId === null) return undefined;
  // A `:line` link opens the file at that line, the same as on the web.
  const linked = splitAuthorLine(path);
  const normalized = authorNotePath(linked.path);
  return normalized !== undefined && authorNativeCanOpen(normalized)
    ? authorNativeTab(sessionId, normalized, undefined, linked.reveal)
    : undefined;
};

export const authorNativeFileLinks: FileLinkSource = {
  requiredMode: 'author',
  subscribe: subscribeAliases,
  fingerprint(sessionId) {
    return Object.keys(aliasStore.store.state)
      .filter((key) => key.startsWith(`${sessionId ?? ''}\n`))
      .sort()
      .join('\n');
  },
  resolve(sessionId, path) {
    const normalized = authorNotePath(path.replace(/:\d+(?::\d+)?$/, ''));
    return sessionId !== null &&
      normalized !== undefined &&
      aliasStore.store.state[noteKey(sessionId, normalized)] !== undefined
      ? nativeFileTab(sessionId, normalized)
      : undefined;
  },
  openPath: nativeFileTab,
};
