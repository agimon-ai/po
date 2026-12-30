import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { CanvasApiError } from '../../../../../dataTypes/CanvasApiError';
import { updateComment, type CanvasBoardDocument, type CanvasBoardNode } from '../../../../../types/canvasBoard';
import { canvasNodeTypeSlot } from '../../../../../types/canvasNodeType';
import { listArtifactPaths, loadCanvasMedia, openInAuthor } from '../_lib/authorBridge';
import { rankSuggestions } from '../_lib/canvasAddSuggestions';
import { previewsInBatches, saveBoardCopy, sessionCanvasApi, type CanvasBoardApi } from '../_lib/canvasBoardApi';
import { emptyBoard, openablePath, type CanvasAddableType } from '../_lib/canvasBoardEdits';
import { canvasChanges } from '../_lib/canvasChangedStore';
import { canvasFailureReason, threadPrompt, type CanvasNodePreview } from '../_lib/canvasView';
import { CanvasBoard, type CanvasBoardStatus } from './CanvasBoard';

/**
 * The live board inside an Author tab: loads the file, saves edits after a
 * short pause with the sha it last read, and never overwrites a board that
 * changed elsewhere. A 409 or a foreign `infinite_canvas_changed` while edits
 * are pending raises the rose reload banner; a clean board just reloads.
 */
export interface CanvasBoardPanelProps extends WebPluginSlotProps {
  source: { path: string };
  /** Defaults to the session's live API. */
  api?: CanvasBoardApi;
  /** Pause after the last edit before saving. */
  saveDelayMs?: number;
  /** Media loader for image and video previews; defaults to the session file routes. */
  loadMedia?: typeof loadCanvasMedia;
  /** The session's artifacts the add form suggests; defaults to po-artifact's listing. */
  listArtifacts?: typeof listArtifactPaths;
}

const SAVE_DELAY_MS = 600;
const DEFAULT_HEIGHT = 640;
/** Workspace search joins the suggestions once this many characters are typed; artifacts show from the start. */
const SEARCH_FROM_CHARS = 2;
const MIN_HEIGHT = 320;

/** What a preview depends on: the node's type and reference. A moved card keeps its preview. */
function previewKey(node: CanvasBoardNode): string | undefined {
  return node.ref === undefined ? undefined : JSON.stringify([node.type, node.ref]);
}

export function CanvasBoardPanel(props: CanvasBoardPanelProps) {
  const t = useT();
  const {
    sessionId,
    source,
    saveDelayMs = SAVE_DELAY_MS,
    loadMedia = loadCanvasMedia,
    listArtifacts = listArtifactPaths,
  } = props;
  /** Calm, status-mapped words for a failure; the raw error text never reaches the board. */
  const reasonOf = (error: unknown) =>
    canvasFailureReason(error instanceof CanvasApiError ? error.status : undefined, t);
  const path = source.path;
  const canvasApi = useMemo(
    () => props.api ?? (sessionId === null ? undefined : sessionCanvasApi(sessionId)),
    [props.api, sessionId],
  );
  const [document, setDocument] = useState<CanvasBoardDocument>(() => emptyBoard(path));
  const [status, setStatus] = useState<CanvasBoardStatus>('loading');
  const [statusMessage, setStatusMessage] = useState<string>();
  const [notice, setNotice] = useState<string>();
  /** A notice the next load shows instead of clearing, such as where a saved copy went. */
  const carriedNotice = useRef<string>(undefined);
  const [previews, setPreviews] = useState<Record<string, CanvasNodePreview>>({});
  const [mediaUrls, setMediaUrls] = useState<Record<string, string>>({});
  /** The preview key each node's current preview answers, so media from a swapped reference is never shown or measured. */
  const [answeredFor, setAnsweredFor] = useState<Record<string, string>>({});
  const [height, setHeight] = useState(DEFAULT_HEIGHT);
  const [generation, setGeneration] = useState(0);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Save bookkeeping lives in refs: timers and in-flight requests must see the newest values, not a render's.
  const saved = useRef<{ sha256?: string; exists: boolean; writable: boolean }>({ exists: false, writable: true });
  const draft = useRef(document);
  const dirty = useRef(false);
  const saving = useRef<Promise<boolean> | undefined>(undefined);
  const conflict = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const deferredChange = useRef<string | undefined>(undefined);
  const previewKeys = useRef<Record<string, string>>({});
  const failed = useRef<'load' | 'save' | undefined>(undefined);
  // The artifact list for the open add form: read again whenever the field is empty, kept while the person types.
  const artifactList = useRef<Promise<string[]> | undefined>(undefined);
  const onSuggestPaths = useCallback(
    async (type: Exclude<CanvasAddableType, 'note'>, query: string, signal: AbortSignal) => {
      if (sessionId === null) return [];
      const needle = query.trim();
      if (type !== 'story' && (artifactList.current === undefined || needle === '')) {
        const listing = listArtifacts(sessionId).then((items) => items.map((item) => item.path));
        // A failed read is tried again on the next keystroke rather than remembered.
        listing.catch(() => {
          if (artifactList.current === listing) artifactList.current = undefined;
        });
        artifactList.current = listing;
      }
      const search = canvasApi?.searchFiles;
      const [artifacts, files] = await Promise.allSettled([
        type === 'story' ? Promise.resolve([]) : artifactList.current!,
        search === undefined
          ? Promise.resolve([])
          : type === 'story'
            ? search(needle.length >= SEARCH_FROM_CHARS ? needle : '.stories.', signal)
            : needle.length >= SEARCH_FROM_CHARS
              ? search(needle, signal)
              : Promise.resolve([]),
      ]);
      if (artifacts.status === 'rejected' && files.status === 'rejected') throw artifacts.reason;
      return rankSuggestions(
        type,
        needle,
        artifacts.status === 'fulfilled' ? artifacts.value : [],
        files.status === 'fulfilled' ? files.value : [],
      );
    },
    [canvasApi, sessionId, listArtifacts],
  );

  const nodeTypes = (props.slotData?.(canvasNodeTypeSlot) ?? []).map((fill) => fill.data);
  const change = useStore(canvasChanges.store, (state) => canvasChanges.select(state, sessionId));

  const showConflict = () => {
    conflict.current = true;
    if (timer.current !== undefined) clearTimeout(timer.current);
    setStatus('conflict');
  };

  const refreshPreviews = async (board: CanvasBoardDocument, signal?: AbortSignal) => {
    if (canvasApi === undefined || !saved.current.exists) return;
    const wanted = board.nodes.filter((node) => {
      const key = previewKey(node);
      return key !== undefined && previewKeys.current[node.id] !== key;
    });
    if (wanted.length === 0) return;
    const keys = Object.fromEntries(wanted.map((node) => [node.id, previewKey(node) ?? '']));
    Object.assign(previewKeys.current, keys);
    try {
      const answers = await previewsInBatches(
        canvasApi,
        path,
        wanted.map((node) => node.id),
        signal,
      );
      setPreviews((current) => ({ ...current, ...answers }));
      setAnsweredFor((current) => ({ ...current, ...keys }));
    } catch (error) {
      if (signal?.aborted) return;
      // Leave the keys unset so the next save asks again; the cards show what they had.
      for (const node of wanted) delete previewKeys.current[node.id];
      setPreviews((current) => ({
        ...current,
        ...Object.fromEntries(
          wanted.map((node) => [
            node.id,
            {
              kind: 'unavailable',
              reason: t('infiniteCanvas.ui.previewFailedValue1', 'Preview failed: {value1}', {
                value1: reasonOf(error),
              }),
            },
          ]),
        ),
      }));
    }
  };

  const load = async (signal?: AbortSignal) => {
    if (canvasApi === undefined) return;
    if (timer.current !== undefined) clearTimeout(timer.current);
    setStatus('loading');
    setNotice(carriedNotice.current);
    carriedNotice.current = undefined;
    try {
      const loaded = await canvasApi.read(path, signal);
      if (signal?.aborted) return;
      saved.current = { sha256: loaded.sha256, exists: true, writable: loaded.writable };
      draft.current = loaded.document;
      dirty.current = false;
      conflict.current = false;
      previewKeys.current = {};
      setDocument(loaded.document);
      setPreviews({});
      setAnsweredFor({});
      setStatus(loaded.writable ? 'saved' : 'readonly');
      setStatusMessage(undefined);
      await refreshPreviews(loaded.document, signal);
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof CanvasApiError && error.status === 404) {
        // A board that does not exist yet starts empty; the first edit creates the file.
        saved.current = { exists: false, writable: true };
        const empty = emptyBoard(path);
        draft.current = empty;
        dirty.current = false;
        conflict.current = false;
        setDocument(empty);
        setStatus('saved');
        setStatusMessage(undefined);
        return;
      }
      setStatus('error');
      failed.current = 'load';
      setStatusMessage(
        t('infiniteCanvas.ui.poCouldNotOpenThisBoardValue1', 'Po could not open this board. {value1}', {
          value1: reasonOf(error),
        }),
      );
    }
  };

  /** Writes pending edits; answers whether the board on disk now holds them. A save in flight is waited for first. */
  const save = async (): Promise<boolean> => {
    // A save asked for directly also cancels the pending autosave.
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    if (canvasApi === undefined || conflict.current) return false;
    if (!dirty.current) return true;
    if (saving.current) {
      await saving.current;
      return save();
    }
    const run = write(canvasApi);
    saving.current = run;
    try {
      return await run;
    } finally {
      saving.current = undefined;
      const pendingSha = deferredChange.current;
      deferredChange.current = undefined;
      if (pendingSha !== undefined && pendingSha !== saved.current.sha256) {
        if (dirty.current) showConflict();
        else void load();
      }
    }
  };

  const write = async (api: CanvasBoardApi): Promise<boolean> => {
    const snapshot = draft.current;
    setStatus('saving');
    try {
      const { sha256 } = saved.current.exists
        ? await api.write(path, snapshot, saved.current.sha256 ?? '')
        : await api.create(path, snapshot);
      saved.current = { ...saved.current, sha256, exists: true };
      if (draft.current === snapshot) {
        dirty.current = false;
        setStatus('saved');
      } else schedule();
      setStatusMessage(undefined);
      await refreshPreviews(snapshot);
      return true;
    } catch (error) {
      if (error instanceof CanvasApiError && error.status === 409) showConflict();
      else {
        setStatus('error');
        failed.current = 'save';
        setStatusMessage(
          t(
            'infiniteCanvas.ui.poCouldNotSaveYourChangesValue1YourEditsAreStillHere',
            'Po could not save your changes. {value1} Your edits are still here.',
            { value1: reasonOf(error) },
          ),
        );
      }
      return false;
    }
  };

  const schedule = () => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), saveDelayMs);
  };

  // Load on open, on a new path, and when asked to reload.
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
      if (timer.current !== undefined) clearTimeout(timer.current);
    };
    // load reads refs; only these inputs start a new load
  }, [canvasApi, path, generation]);

  // A save from elsewhere: ignore our own, reload a clean board, and ask before discarding pending edits.
  const seenSequence = useRef(change?.sequence ?? 0);
  useEffect(() => {
    if (change === null || change.sequence === seenSequence.current) return;
    seenSequence.current = change.sequence;
    if (change.path !== path || change.sha256 === saved.current.sha256) return;
    if (saving.current) deferredChange.current = change.sha256;
    else if (dirty.current) showConflict();
    else setGeneration((value) => value + 1);
    // only a new frame matters
  }, [change]);

  // Media bytes for image and video previews. A card keeps its loaded bytes while its source is unchanged, so
  // adding or editing another card never sends every image back to its skeleton.
  const media = useRef(new Map<string, { key: string; controller: AbortController; dispose?: () => void }>());
  useEffect(() => {
    if (sessionId === null) return;
    const held = media.current;
    // A deleted card keeps its preview entry, and a card whose reference changed keeps its old one until the new answer
    // arrives, so only cards whose preview matches their current reference hold media.
    const keys = new Map(document.nodes.map((node) => [node.id, previewKey(node)]));
    const wanted = new Map<string, Extract<CanvasNodePreview, { src: unknown }>>();
    for (const [nodeId, preview] of Object.entries(previews)) {
      const key = keys.get(nodeId);
      if ((preview.kind === 'image' || preview.kind === 'video') && key !== undefined && answeredFor[nodeId] === key)
        wanted.set(nodeId, preview);
    }
    const keyOf = (preview: Extract<CanvasNodePreview, { src: unknown }>) => `${preview.src.scope}:${preview.src.path}`;
    const removed: string[] = [];
    for (const [nodeId, entry] of held) {
      const preview = wanted.get(nodeId);
      if (preview && keyOf(preview) === entry.key) continue;
      entry.controller.abort();
      entry.dispose?.();
      held.delete(nodeId);
      removed.push(nodeId);
    }
    if (removed.length)
      setMediaUrls((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removed.includes(id))));
    for (const [nodeId, preview] of wanted) {
      if (held.has(nodeId)) continue;
      const entry: { key: string; controller: AbortController; dispose?: () => void } = {
        key: keyOf(preview),
        controller: new AbortController(),
      };
      held.set(nodeId, entry);
      const { signal } = entry.controller;
      void loadMedia(sessionId, preview.src, signal)
        .then((loaded) => {
          if (signal.aborted) return loaded.dispose();
          entry.dispose = () => loaded.dispose();
          setMediaUrls((current) => ({ ...current, [nodeId]: loaded.url }));
        })
        .catch((error: unknown) => {
          // A video keeps its poster fallback. An image would sit on its loading skeleton forever, so it says why.
          if (signal.aborted || preview.kind !== 'image') return;
          setPreviews((current) => ({
            ...current,
            [nodeId]: {
              kind: 'unavailable',
              reason: t('infiniteCanvas.ui.poCouldNotLoadThisImageValue1', 'Po could not load this image. {value1}', {
                value1: reasonOf(error),
              }),
            },
          }));
        });
    }
  }, [previews, answeredFor, document.nodes, sessionId, loadMedia]);
  // Everything is released when the board closes or the session or loader changes.
  useEffect(
    () => () => {
      for (const entry of media.current.values()) {
        entry.controller.abort();
        entry.dispose?.();
      }
      media.current.clear();
      setMediaUrls({});
    },
    [sessionId, loadMedia],
  );

  // The canvas fills the tab: track the wrapper's height.
  useEffect(() => {
    const element = wrapperRef.current;
    if (element === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry?.contentRect.height ?? 0);
      if (next > 0) setHeight(Math.max(MIN_HEIGHT, next));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const onChange = (next: CanvasBoardDocument) => {
    if (conflict.current || !saved.current.writable) return;
    draft.current = next;
    dirty.current = true;
    setDocument(next);
    setStatus('unsaved');
    schedule();
  };

  const onOpenNode = (node: CanvasBoardNode) => {
    const target = openablePath(node);
    if (target === undefined) return;
    let opened = false;
    try {
      opened = openInAuthor(props, target);
    } catch {
      // Author refuses some paths, such as absolute or `..` ones; the notice below says so.
      opened = false;
    }
    setNotice(
      opened ? undefined : t('infiniteCanvas.ui.couldNotOpenInAuthor', 'Po could not open this card in Author.'),
    );
  };

  /** On a conflict: keep the person's edits as a new board beside the original, open it, and reload the original. */
  const onSaveCopy = async () => {
    if (canvasApi === undefined) return;
    try {
      const copy = await saveBoardCopy(canvasApi, path, draft.current);
      const opened = openInAuthor(props, copy);
      carriedNotice.current = opened
        ? undefined
        : t('infiniteCanvas.ui.yourCopyWasSavedAsValue1', 'Your copy was saved as {value1}.', {
            value1: copy.split('/').at(-1) ?? copy,
          });
      setGeneration((value) => value + 1);
    } catch (error) {
      setNotice(
        t('infiniteCanvas.ui.poCouldNotSaveYourCopyValue1', 'Po could not save your copy. {value1}', {
          value1: reasonOf(error),
        }),
      );
    }
  };

  /** Save the asked thread now, past the autosave pause, and hand it to Po only once the board on disk holds it. */
  const onAskPo = async ({ document: next, threadId }: { document: CanvasBoardDocument; threadId: string }) => {
    if (conflict.current || !saved.current.writable)
      throw new Error(
        t('infiniteCanvas.ui.reloadTheBoardBeforeUpdatingComments', 'Reload the board before updating comments.'),
      );
    onChange(next);
    if (!(await save())) {
      // The thread was never handed over, so it must not stay marked as waiting on Po.
      onChange(updateComment(draft.current, threadId, { status: 'open' }));
      throw new Error(
        conflict.current
          ? t('infiniteCanvas.ui.reloadTheBoardBeforeUpdatingComments', 'Reload the board before updating comments.')
          : t('infiniteCanvas.ui.poCouldNotSaveThisCommentTryAgain', 'Po could not save this comment. Try again.'),
      );
    }
    const message = threadPrompt(draft.current, threadId, path);
    try {
      if (sessionId === null || message === undefined)
        throw new Error(t('infiniteCanvas.ui.noSessionToSendTo', 'No session to send to.'));
      props.sendSessionFrame(sessionId, { type: 'prompt', message });
    } catch (error) {
      onChange(updateComment(draft.current, threadId, { status: 'open' }));
      throw new Error(
        t(
          'infiniteCanvas.ui.savedToTheBoardButPoCouldNotBeReachedTryAskPoAgain',
          'Saved to the board, but Po could not be reached. Try Ask Po again.',
        ),
        { cause: error },
      );
    }
  };

  return (
    <div ref={wrapperRef} className="h-full min-h-0 w-full">
      <CanvasBoard
        document={document}
        previews={Object.fromEntries(
          document.nodes.flatMap((node) => {
            const preview = previews[node.id];
            return preview && (preview.kind === 'unavailable' || answeredFor[node.id] === previewKey(node))
              ? [[node.id, preview]]
              : [];
          }),
        )}
        mediaUrls={mediaUrls}
        nodeTypes={nodeTypes}
        status={status}
        statusMessage={statusMessage}
        notice={notice}
        historyKey={`${path}:${generation}`}
        onSaveCopy={() => void onSaveCopy()}
        height={height}
        onChange={onChange}
        onOpenNode={onOpenNode}
        onAskPo={onAskPo}
        onCheckPath={canvasApi?.fileExists?.bind(canvasApi)}
        onSuggestPaths={canvasApi === undefined || sessionId === null ? undefined : onSuggestPaths}
        sessionId={sessionId ?? undefined}
        onReload={() => setGeneration((value) => value + 1)}
        onRetry={() => {
          if (failed.current === 'load') setGeneration((value) => value + 1);
          else void save();
        }}
        onRefresh={() => {
          // Pending edits are saved first rather than thrown away; a clean board reads the file again.
          if (dirty.current) void save();
          else setGeneration((value) => value + 1);
        }}
        onSave={() => {
          // Asked for, so a clean board writes too: the sha check proves the file on disk still holds this board.
          dirty.current = true;
          void save();
        }}
      />
    </div>
  );
}
