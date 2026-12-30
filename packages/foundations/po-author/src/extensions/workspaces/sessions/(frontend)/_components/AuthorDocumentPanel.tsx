import { runBrowserCallback, t, useT } from '@agimon-ai/po-core/web';
import { HTML_INSPECT_LIMITS } from '@agimon-ai/po-core/web';
import type { FileLinkSource, TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  BoxIcon,
  Button,
  Dot,
  EditIcon,
  EmptyState,
  FileIcon,
  HandIcon,
  markdownMediaReview,
  MessageIcon,
  PointerIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { api } from '../../../../../../generated/client';
import { AUTHOR_FILE_TAB_PREFIX } from '../../../../../constants/author';
import { AuthorConflictError } from '../../../../../dataTypes/AuthorConflictError';
import { authorCanvasTypeSlot } from '../../../../../types/authorCanvasType';
import {
  authorPreviewActionSlot,
  type AuthorPreviewActionSource,
  type AuthorPreviewAnnotationCandidate,
  type AuthorPreviewDisplayedAnnotation,
  type AuthorOpenSourceAction,
} from '../../../../../types/authorPreview';
import {
  authorCanvasRejection,
  type AuthorTabReconciler,
  dropAuthorViewportSession,
  focusAuthorViewport,
  openAuthorCanvas,
  subscribeAuthorCanvasRejections,
  updateAuthorCanvasProfiles,
} from '../_lib/authorBrowserBridge';
import { canvasAliases, canvasFailures, canvasPaths } from '../_lib/authorCanvasState';
import {
  authorCanvasTypeForPath,
  publishAuthorCanvasTypes,
  subscribeAuthorCanvasTypes,
} from '../_lib/authorCanvasTypes';
import { authorDocumentContextContent } from '../_lib/authorCapture';
import {
  authorFileName,
  authorReloadNeedsConfirm,
  followAuthorDocument,
  loadAuthorDocument,
  reloadAuthorDocument,
  saveAuthorDocument,
} from '../_lib/authorFiles';
import { isReadOnlyAuthorPath } from '../_lib/authorFileSave';
import { authorFrontendLogger as authorLogger } from '../_lib/authorLogger';
import { authorCanvasPath } from '../_lib/authorNotes';
import { authorProfilesForDocument } from '../_lib/authorProfiles';
import type { AuthorDisplayedRegion, AuthorRegionCandidate } from '../_lib/authorViewportTypes';
import {
  authorDocumentKey,
  authorWorkspace,
  completeAuthorSave,
  failAuthorSave,
  focusAuthorDocument,
  normalizeAuthorPath,
  putAuthorDocument,
  releaseAuthorDocumentFocus,
  requestAuthorSave,
  setAuthorPreviewSelection,
  setAuthorRegionCandidate,
  setAuthorStoryPreview,
  setAuthorToolMode,
  authorDocumentAnnotations,
  type AuthorDocumentAnnotationCollection,
} from '../_lib/authorWorkspaceStore';
import { AuthorFeedbackControls } from '../dock/_components/AuthorFeedbackControls';
import { authorToolClassName } from '../dock/_components/AuthorToolPalette';
import { AuthorGridOverlay, autonomousVoiceGridVisible } from './AuthorGridOverlay';
import { AuthorHtmlView } from './AuthorHtmlView';
import { AuthorMediaView } from './AuthorMediaView';
import { AuthorStructuredView } from './AuthorStructuredView';
import { AuthorTextView } from './AuthorTextView';
interface AuthorDocumentPanelProps extends WebPluginSlotProps {
  path: string;
  alias?: string;
  /** Opens the canvas again after a failed load; the file tab passes its own `onOpen`. */
  onRetry?: () => void;
  /** A 1-based line from a `path:line` link; the source view scrolls to and selects it. */
  reveal?: { line: number; column?: number };
}

/** Splits a trailing `:line` or `:line:column` off a linked path. */
function splitAuthorLine(path: string): { path: string; reveal?: { line: number; column?: number } } {
  const match = /:(\d+)(?::(\d+))?$/.exec(path);
  if (match === null) return { path };
  if (Number(match[1]) < 1) return { path: path.slice(0, match.index) };
  return {
    path: path.slice(0, match.index),
    reveal: { line: Number(match[1]), ...(match[2] === undefined ? {} : { column: Number(match[2]) }) },
  };
}

const MOBILE_TOOL_ICONS = {
  select: PointerIcon,
  pan: HandIcon,
  mark: BoxIcon,
  comment: MessageIcon,
  draw: EditIcon,
} as const;
const MOBILE_TOOL_LABELS = {
  get select() {
    return t('author.ui.select', 'Select');
  },
  get pan() {
    return t('author.ui.pan', 'Pan');
  },
  get mark() {
    return t('author.ui.region', 'Region');
  },
  get comment() {
    return t('author.ui.comment', 'Comment');
  },
  get draw() {
    return t('author.ui.draw', 'Draw');
  },
} as const;

const pendingCanvases = new Map<string, AbortController>();
const canvasOwners = new Map<string, Set<string>>();
/** Tabs closed while their open was in flight; that open closes the canvas it gets, and no snapshot restores the tab. */
const abandonedOpens = new Map<string, AbortController>();
/** Per open tab: stops following published canvas types, which can arrive after the canvas opened. */
const canvasTypeWatchers = new Map<string, () => void>();

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Closing a canvas nobody shows is best effort, but a failure is reported, never lost. */
function closeCanvas(sessionId: string, alias: string): void {
  void api
    .session(sessionId)
    .bridgeClose({ body: { alias } })
    .then((result) => {
      if (!result.ok) authorLogger.warn(`Author canvas '${alias}' did not close: ${result.error}`);
    })
    .catch((error: unknown) => authorLogger.warn(`Author canvas '${alias}' did not close: ${reason(error)}`));
}
function tabId(path: string): string {
  let hash = 2166136261;
  for (const char of normalizeAuthorPath(path)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return `${AUTHOR_FILE_TAB_PREFIX}${(hash >>> 0).toString(36)}`;
}

/** Unsent annotations only. Sent ones live in the request log, not on the canvas. */
export function displayedAuthorRegions(
  workspace: Pick<AuthorDocumentAnnotationCollection, 'annotations'> | undefined,
): readonly AuthorDisplayedRegion[] {
  return (workspace?.annotations ?? []).map((region, index) => ({ ordinal: index + 1, region }));
}

/** A plugin panel's mark as an Author annotation: story previews keep their identity, timed canvases a video-time anchor, grids a cell anchor. */
export function authorPreviewRegionCandidate(
  document: { path: string; version: number; sourceSha256?: string },
  candidate: AuthorPreviewAnnotationCandidate,
): AuthorRegionCandidate {
  if ('cell' in candidate) {
    const { sheet, range } = candidate.cell;
    return {
      documentPath: document.path,
      revision: document.version,
      sourceSha256: document.sourceSha256,
      mode: candidate.mode,
      quote: candidate.quote,
      anchor: { kind: 'cell', fragmentId: `${sheet}!${range}`, location: range, sheet },
      viewport: candidate.viewport,
      createdAt: Date.now(),
    };
  }
  const rect = candidate.mode === 'region' ? candidate.rect : undefined;
  let anchor: AuthorRegionCandidate['anchor'];
  let quote: string | undefined;
  let viewport: AuthorRegionCandidate['viewport'];
  if ('preview' in candidate) {
    const { point, preview, element, scroll } = candidate;
    // Canvas fills are other plugins: bound their page text before it reaches the agent packet.
    const evidence =
      element === undefined
        ? {}
        : {
            element: {
              selector: element.selector.slice(0, HTML_INSPECT_LIMITS.selectorChars),
              tag: element.tag.slice(0, HTML_INSPECT_LIMITS.tagChars),
            },
          };
    anchor =
      rect === undefined
        ? { kind: 'story-preview-point', point, preview, ...evidence }
        : { kind: 'story-preview-rect', rect, preview, ...evidence };
    quote = candidate.quote?.slice(0, HTML_INSPECT_LIMITS.quoteChars);
    viewport = scroll === undefined ? preview.viewport : { ...preview.viewport, scrollX: scroll.x, scrollY: scroll.y };
  } else {
    const { timeSeconds, frame, intrinsicWidth, intrinsicHeight } = candidate;
    const timing = { timeSeconds, intrinsicWidth, intrinsicHeight, ...(frame === undefined ? {} : { frame }) };
    anchor =
      rect === undefined
        ? { kind: 'video-time-point', point: candidate.point, ...timing }
        : { kind: 'video-time-rect', rect, ...timing };
    viewport = candidate.viewport;
  }
  return {
    documentPath: document.path,
    revision: document.version,
    sourceSha256: document.sourceSha256,
    mode: candidate.mode,
    ...(quote === undefined ? {} : { quote }),
    stroke: candidate.stroke,
    anchor,
    viewport,
    evidence: candidate.evidence,
    thumbnailUrl: candidate.thumbnailUrl,
    createdAt: Date.now(),
  };
}
export function AuthorDocumentPanel(props: AuthorDocumentPanelProps) {
  const t = useT();
  const { sessionId, statuses } = props;
  const path = useStore(canvasPaths, (state) =>
    sessionId === null ? props.path : (state[authorDocumentKey(sessionId, props.path)] ?? props.path),
  );
  const alias = useStore(
    canvasAliases,
    (state) => props.alias ?? (sessionId === null ? undefined : state[authorDocumentKey(sessionId, props.path)]),
  );
  // Another device holds this canvas for the agent: say so instead of failing silently, as native does.
  const ownedElsewhere = useSyncExternalStore(
    subscribeAuthorCanvasRejections,
    () => alias !== undefined && sessionId !== null && authorCanvasRejection(sessionId, alias) !== undefined,
    () => false,
  );
  const loadFailure = useStore(canvasFailures, (state) =>
    sessionId === null ? undefined : state[authorDocumentKey(sessionId, props.path)],
  );
  const document = useStore(authorWorkspace.store, (state) =>
    sessionId === null ? undefined : state.documents[authorDocumentKey(sessionId, path)],
  );
  const workspace = useStore(authorWorkspace.store, (state) =>
    sessionId === null ? undefined : state.sessions[sessionId],
  );
  const drafts = useStore(authorWorkspace.store, (state) => authorDocumentAnnotations(sessionId, path, state));
  const activeTool = workspace?.toolsByDocument[normalizeAuthorPath(path)] ?? 'select';
  // A revealed line lives in the source, so a `:line` link opens the source view.
  const [markdownPreview, setMarkdownPreview] = useState(props.reveal === undefined);
  const [status, setStatus] = useState<string | undefined>();
  const [conflict, setConflict] = useState(false);
  const markdown = document?.kind === 'markdown';
  useEffect(() => {
    if (!markdown || sessionId === null || typeof window === 'undefined') return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || window.document.hidden) return;
      pending = true;
      try {
        const followed = await followAuthorDocument(sessionId, path, controller.signal);
        if (!controller.signal.aborted) setConflict(!followed);
      } catch (error) {
        if (!controller.signal.aborted) authorLogger.warn('Author refresh failed: ' + reason(error));
      } finally {
        pending = false;
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    const timer = window.setInterval(refresh, 10000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [markdown, sessionId, path]);
  // Calm, translated failure copy; the technical reason only goes to the console.
  const [failure, setFailure] = useState<string | undefined>();
  const fail = (action: string, message: string, error: unknown): void => {
    authorLogger.warn(`Author ${action} of '${path}' failed: ${reason(error)}`);
    setStatus(undefined);
    setFailure(message);
  };
  const previewSelection =
    workspace?.previewSelections?.[normalizeAuthorPath(props.path)] ??
    workspace?.previewSelections?.[normalizeAuthorPath(path)];
  // Null until the person toggles, so a plugin canvas-type panel opens by default.
  const [previewChoice, setPreviewOpen] = useState<boolean | null>(previewSelection === undefined ? null : true);
  const [htmlSource, setHtmlSource] = useState(false);
  useEffect(() => {
    if (previewSelection !== undefined) setPreviewOpen(true);
  }, [previewSelection]);
  const kind = document?.kind;
  const previewSource: AuthorPreviewActionSource | undefined =
    document === undefined
      ? undefined
      : {
          path: document.path,
          kind: document.kind,
          hasUnsavedChanges: document.version !== document.savedVersion,
          revision: document.savedVersion,
          sourceSha256: document.sourceSha256,
          ...(previewSelection === undefined ? {} : { preview: previewSelection }),
        };
  // Before the profile effect below, so a plugin canvas type's tools join this canvas's profiles.
  const canvasTypeFills = props.slotData?.(authorCanvasTypeSlot);
  const CanvasTypePanel = authorCanvasTypeForPath(
    (canvasTypeFills ?? []).map((fill) => fill.data),
    path,
  )?.panel;
  const previewAction =
    previewSource === undefined || CanvasTypePanel !== undefined
      ? undefined
      : (props.slotData?.(authorPreviewActionSlot) ?? []).find(
          ({ data }) =>
            data.embeddedPanel !== undefined &&
            (data.supportsSource === undefined || data.supportsSource(previewSource)),
        );
  const PreviewPanel = CanvasTypePanel ?? previewAction?.data.embeddedPanel;
  const previewOpen = previewChoice ?? CanvasTypePanel !== undefined;
  useEffect(() => {
    if (sessionId === null) return;
    const generation = focusAuthorDocument(sessionId, path);
    return () => releaseAuthorDocumentFocus(sessionId, generation);
  }, [path, sessionId]);
  useEffect(() => {
    if (sessionId !== null && canvasTypeFills !== undefined) publishAuthorCanvasTypes(sessionId, canvasTypeFills);
  }, [canvasTypeFills, sessionId]);
  useEffect(() => {
    if (kind === undefined || sessionId === null || alias === undefined) return;
    const profiles = authorProfilesForDocument(sessionId, path, kind);
    let release: (() => void) | undefined;
    let cancelled = false;
    void focusAuthorViewport(sessionId, profiles, alias).then((nextRelease) => {
      if (cancelled) nextRelease();
      else release = nextRelease;
    });
    return () => {
      cancelled = true;
      release?.();
    };
  }, [alias, kind, path, sessionId]);
  // Drawing only exists on the rendered page, so choosing Draw leaves the source view.
  useEffect(() => {
    if (kind === 'html' && activeTool === 'draw') setHtmlSource(false);
  }, [activeTool, kind]);
  // A live story opens ready to mark: Comment highlights the element under the pointer at once.
  // Once per mount, and only over the default Select, so a tool the person picked is kept.
  const openedReady = useRef(false);
  useEffect(() => {
    if (openedReady.current || sessionId === null || kind !== 'story-preview' || !previewOpen) return;
    openedReady.current = true;
    if (activeTool === 'select') setAuthorToolMode(sessionId, path, 'comment');
  }, [activeTool, kind, path, previewOpen, sessionId]);
  if (document === undefined || sessionId === null) {
    // A canvas-type panel reads the file itself, so a file the built-in loader refuses still opens there.
    if (sessionId !== null && loadFailure !== undefined && CanvasTypePanel !== undefined)
      return <CanvasTypePanel {...props} source={{ path, hasUnsavedChanges: false }} />;
    if (sessionId !== null && loadFailure !== undefined)
      return (
        <EmptyState
          data-testid="author-document-error"
          tone="error"
          title={t('author.ui.couldnTOpenThisFile', "Couldn't open this file")}
          description={loadFailure}
          action={
            props.onRetry === undefined ? undefined : { label: t('author.ui.retry', 'Retry'), onAction: props.onRetry }
          }
        />
      );
    return <p className="p-4 text-sm text-po-dim">{status ?? t('author.ui.loadingDocument', 'Loading document...')}</p>;
  }

  const save = async (): Promise<void> => {
    const savedVersion = document.version;
    const savedFragments = document.fragments;
    requestAuthorSave(sessionId, path);
    setFailure(undefined);
    setStatus(t('author.ui.saving', 'Saving...'));
    try {
      const sha256 = await saveAuthorDocument(sessionId, document);
      completeAuthorSave(sessionId, path, sha256, savedVersion, savedFragments);
      setStatus(t('author.ui.saved', 'Saved'));
    } catch (error) {
      failAuthorSave(sessionId, path, savedVersion);
      if (error instanceof AuthorConflictError) {
        setConflict(true);
        setStatus(undefined);
      } else
        fail(
          'save',
          t('author.ui.couldNotSaveTryAgain', "Couldn't save this file. Your edits are still here; try Save again."),
          error,
        );
    }
  };
  const readOnly = isReadOnlyAuthorPath(document.path);
  const canSave = !readOnly && !conflict && document.revisions.length > 0 && document.savingVersion === undefined;
  const copyEdits = (): void => {
    const edits = document.content ?? (document.fragments ?? []).map((fragment) => fragment.text).join('\n\n');
    void navigator.clipboard.writeText(edits).then(
      () => setStatus(t('author.ui.editsCopied', 'Your edits are copied.')),
      (error: unknown) => fail('copy', t('author.ui.couldNotCopyEdits', "Couldn't copy your edits. Try again."), error),
    );
  };
  const reload = (): void => {
    if (
      authorReloadNeedsConfirm(sessionId, path) &&
      !window.confirm(
        t(
          'author.ui.reloadFromDiskConfirm',
          'Reload from disk? Your unsaved edits are replaced. Text notes follow their passage when they can.',
        ),
      )
    )
      return;
    void reloadAuthorDocument(sessionId, path).then(
      () => {
        setConflict(false);
        setStatus(undefined);
        setFailure(undefined);
      },
      (error: unknown) =>
        fail('reload', t('author.ui.couldNotReloadFile', "Couldn't reload this file. Try again."), error),
    );
  };
  const gridVisible = autonomousVoiceGridVisible(statuses);
  const displayedRegions = displayedAuthorRegions(drafts);
  const displayedPreviewAnnotations: readonly AuthorPreviewDisplayedAnnotation[] =
    displayedRegions.flatMap<AuthorPreviewDisplayedAnnotation>(({ ordinal, region }) => {
      const { anchor } = region;
      const scroll =
        region.viewport.scrollX === undefined && region.viewport.scrollY === undefined
          ? {}
          : { scroll: { x: region.viewport.scrollX ?? 0, y: region.viewport.scrollY ?? 0 } };
      if (anchor.kind === 'story-preview-rect' || anchor.kind === 'video-time-rect') {
        return [
          {
            ordinal,
            mode: 'region' as const,
            point: anchor.rect,
            rect: anchor.rect,
            stroke: region.stroke,
            ...(anchor.kind === 'video-time-rect' ? { timeSeconds: anchor.timeSeconds } : scroll),
          },
        ];
      }
      if (anchor.kind === 'story-preview-point')
        return [{ ordinal, mode: 'point' as const, point: anchor.point, ...scroll }];
      if (anchor.kind === 'video-time-point')
        return [{ ordinal, mode: 'point' as const, point: anchor.point, timeSeconds: anchor.timeSeconds }];
      return [];
    });
  // Built-in XLSX fragments carry no sheet name, so only grid-canvas marks come back to the panel.
  const displayedCells = displayedRegions.flatMap(({ ordinal, region }) =>
    region.anchor.kind === 'cell' && region.anchor.sheet !== undefined
      ? [
          {
            ordinal,
            mode: region.mode ?? ('region' as const),
            sheet: region.anchor.sheet,
            range: region.anchor.location,
          },
        ]
      : [],
  );
  const seekRequest = workspace?.videoSeekRequest;
  const textPanel = (
    <AuthorTextView
      sessionId={sessionId}
      document={document}
      // Region and Comment mark the reading view; only Edit and the autonomous voice grid need the source.
      preview={document.kind === 'markdown' && markdownPreview && !gridVisible}
      activeTool={activeTool}
      readOnly={readOnly}
      displayedRegions={displayedRegions}
      candidate={drafts.candidate}
      renderMediaReview={markdownMediaReview(props)}
      reveal={props.reveal}
    />
  );
  // A preview panel owns the rendered page, so its Source side is always the text source.
  const previewPanelAvailable = PreviewPanel !== undefined && previewSource !== undefined;
  const canvasOwnsView = CanvasTypePanel !== undefined && previewPanelAvailable && previewOpen;
  const sourcePanel =
    document.kind === 'html' && !htmlSource && !previewPanelAvailable ? (
      <AuthorHtmlView
        key={document.path}
        sessionId={sessionId}
        document={document}
        activeTool={activeTool}
        displayedRegions={displayedRegions}
        pendingCandidate={drafts.candidate !== undefined}
      />
    ) : document.kind === 'text' ||
      document.kind === 'markdown' ||
      document.kind === 'story-preview' ||
      document.kind === 'html' ? (
      textPanel
    ) : document.structuredFormat !== undefined ? (
      <AuthorStructuredView
        sessionId={sessionId}
        document={document}
        readOnly={readOnly}
        displayedRegions={displayedRegions}
      />
    ) : (
      <AuthorMediaView
        key={document.path}
        sessionId={sessionId}
        document={document}
        activeTool={activeTool}
        displayedRegions={displayedRegions}
        pendingCandidate={drafts.candidate !== undefined}
        seekRequest={workspace?.videoSeekRequest}
        onOpenAuthorDock={() => props.openDockFace?.('authoring')}
      />
    );

  return (
    <section
      data-testid="author-document"
      className="flex min-h-0 flex-1 flex-col"
      onKeyDownCapture={(event) => {
        if (event.key.toLowerCase() !== 's' || !(event.metaKey || event.ctrlKey) || event.altKey) return;
        event.preventDefault();
        if (canSave) void save();
      }}
    >
      <header className="flex items-center gap-2 border-b border-po-border bg-po-bg px-4 py-2">
        <FileIcon aria-hidden="true" className="size-4 shrink-0 text-po-dim" />
        <strong className="min-w-0 truncate text-base font-medium text-po-hi">
          {alias === undefined ? '' : `${alias} · `}
          {document.title ?? <span className="font-mono">{document.path}</span>}
        </strong>
        <span className="min-w-0 flex-1">
          {readOnly ? (
            <span data-testid="author-read-only" className="text-sm text-po-dim">
              {t('author.ui.readOnlyBadge', 'Read-only')}
            </span>
          ) : null}
          {document.version === document.savedVersion ? null : (
            <span className="inline-flex items-center gap-1.5 text-sm text-po-dim">
              <Dot tone="neutral" size="md" /> {t('author.ui.unsaved', 'unsaved')}{' '}
            </span>
          )}
        </span>
        {previewPanelAvailable ? (
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 [@media(pointer:fine)]:min-h-8"
            data-testid="author-story-preview-toggle"
            aria-pressed={previewOpen}
            aria-label={
              previewOpen
                ? t('author.ui.showStorySource', 'show story source')
                : t('author.ui.showStoryPreview', 'show story preview')
            }
            onClick={() => setPreviewOpen(!previewOpen)}
          >
            {previewOpen ? t('author.ui.source', 'Source') : t('author.ui.preview', 'Preview')}
          </Button>
        ) : null}
        {document.kind === 'markdown' ? (
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 [@media(pointer:fine)]:min-h-8"
            data-testid="author-markdown-toggle"
            onClick={() => setMarkdownPreview(!markdownPreview)}
          >
            <span className="first-letter:uppercase">
              {markdownPreview ? t('author.ui.edit', 'edit') : t('author.ui.previewLower', 'preview')}
            </span>
          </Button>
        ) : null}
        {document.kind === 'html' && !previewPanelAvailable ? (
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 [@media(pointer:fine)]:min-h-8"
            data-testid="author-html-toggle"
            aria-pressed={htmlSource}
            onClick={() => setHtmlSource(!htmlSource)}
          >
            {htmlSource ? t('author.ui.preview', 'Preview') : t('author.ui.source', 'Source')}
          </Button>
        ) : null}
        {document.kind === 'video' ? (
          <span className="text-base text-po-dim">{t('author.ui.videoFeedback', 'Video feedback')}</span>
        ) : readOnly || (canvasOwnsView && previewSource?.hasUnsavedChanges !== true) ? null : (
          <Button
            className="min-h-11 px-4 text-base [@media(pointer:fine)]:min-h-8"
            variant="outline"
            data-testid="author-save"
            disabled={!canSave}
            onClick={() => void save()}
          >
            {previewOpen && previewSource?.hasUnsavedChanges
              ? t('author.ui.saveRefresh', 'Save & refresh')
              : t('author.ui.save', 'Save')}
          </Button>
        )}
      </header>
      {status === undefined ? null : <output className="px-4 py-1 text-sm text-po-dim">{status}</output>}
      {ownedElsewhere ? (
        <output
          data-testid="author-open-elsewhere"
          className="block border-b border-po-border bg-po-bg px-4 py-2 text-sm text-po-text"
        >
          <strong className="font-medium">{t('author.ui.openOnAnotherDevice', 'Open on another device')}</strong>{' '}
          {t(
            'author.ui.youCanStillAddNotesTheAgentKeepsUsingTheOtherDevice',
            'You can still add notes. The agent keeps using the other device until it closes there.',
          )}
        </output>
      ) : null}
      {failure === undefined ? null : (
        <div
          role="alert"
          data-testid="author-failure"
          className="flex items-center gap-2 border-b border-po-border bg-po-bg px-4 py-2 text-sm text-po-text"
        >
          <AlertIcon aria-hidden="true" className="size-4 shrink-0 text-po-red" />
          {failure}
        </div>
      )}
      {conflict ? (
        <div
          role="alert"
          data-testid="author-conflict"
          className="flex flex-wrap items-center gap-2 border-b border-po-border bg-po-bg px-4 py-2 text-sm text-po-text"
        >
          <span className="min-w-0 flex-1">
            {t(
              'author.ui.fileChangedElsewhere',
              'This file changed elsewhere. Copy your edits, then reload from disk.',
            )}
          </span>
          <Button size="sm" variant="outline" data-testid="author-copy-edits" onClick={copyEdits}>
            {t('author.ui.copyMyEdits', 'Copy my edits')}
          </Button>
          <Button size="sm" variant="outline" data-testid="author-reload" onClick={reload}>
            {t('author.ui.reloadFromDisk', 'Reload from disk')}
          </Button>
        </div>
      ) : null}
      {['image', 'pdf', 'video', 'story-preview', 'html', 'text', 'markdown'].includes(document.kind) ? (
        <nav
          aria-label={t('author.ui.authorCanvasTools', 'Author canvas tools')}
          className="flex shrink-0 gap-1.5 overflow-x-auto border-b border-po-border bg-po-bg px-3 py-2 sm:hidden"
        >
          {(document.kind === 'story-preview'
            ? (['pan', 'mark', 'comment', 'draw'] as const)
            : document.kind === 'text' || document.kind === 'markdown'
              ? (['select', 'mark', 'comment'] as const)
              : // A rendered HTML page scrolls itself, so Pan would do nothing there.
                document.kind === 'html'
                ? (['select', 'mark', 'comment', 'draw'] as const)
                : (['select', 'pan', 'mark', 'comment', 'draw'] as const)
          ).map((mode) => {
            const Icon = MOBILE_TOOL_ICONS[mode];
            // On a live story, Interact (pan) and Select both hand the pointer to the page.
            const active =
              activeTool === mode || (document.kind === 'story-preview' && mode === 'pan' && activeTool === 'select');
            const label =
              document.kind === 'story-preview' && mode === 'pan'
                ? t('author.ui.interact', 'Interact')
                : MOBILE_TOOL_LABELS[mode];
            return (
              <Button
                key={mode}
                size="md"
                variant="outline"
                className={`min-w-16 shrink-0 ${authorToolClassName(active, mode !== 'select' && mode !== 'pan')}`}
                aria-label={t('author.ui.toolLabel', '{label} tool', { label: label })}
                aria-pressed={active}
                onClick={() => setAuthorToolMode(sessionId, document.path, mode)}
              >
                <Icon aria-hidden="true" className="size-5" />
                <span className="text-sm">{label}</span>
              </Button>
            );
          })}
        </nav>
      ) : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {previewOpen && PreviewPanel !== undefined && previewSource !== undefined ? (
          <PreviewPanel
            {...props}
            source={previewSource}
            activeTool={activeTool === 'crop' ? 'select' : activeTool}
            displayedAnnotations={displayedPreviewAnnotations}
            pendingCandidate={drafts.candidate !== undefined}
            timedAnnotations
            cellAnnotations
            htmlAnnotations
            displayedCells={displayedCells}
            seekRequest={
              seekRequest?.path === normalizeAuthorPath(document.path)
                ? { timeSeconds: seekRequest.timeSeconds, sequence: seekRequest.sequence }
                : undefined
            }
            onAnnotationCandidate={(candidate) => {
              if ('preview' in candidate) setAuthorStoryPreview(sessionId, document.path, candidate.preview);
              setAuthorRegionCandidate(sessionId, document.path, authorPreviewRegionCandidate(document, candidate));
            }}
            // The file changed elsewhere (Studio, an agent): follow it, or offer Reload when local edits would be lost.
            onSourceChanged={() =>
              void followAuthorDocument(sessionId, document.path).then(
                (followed) => {
                  if (!followed) setConflict(true);
                },
                (error: unknown) =>
                  fail('reload', t('author.ui.couldNotReloadFile', "Couldn't reload this file. Try again."), error),
              )
            }
          />
        ) : (
          sourcePanel
        )}
        {previewOpen && PreviewPanel !== undefined && previewSource !== undefined ? null : (
          <AuthorGridOverlay sessionId={sessionId} document={document} visible={gridVisible} />
        )}
      </div>
      <div className="max-h-56 shrink-0 overflow-y-auto border-t border-po-border bg-po-bg p-3 sm:hidden">
        <AuthorFeedbackControls
          sessionId={sessionId}
          document={document}
          drafts={drafts}
          submitCapture={props.submitCapture}
        />
      </div>
    </section>
  );
}

export const authorOpenSourceAction: AuthorOpenSourceAction = {
  version: 1,
  watchFocusedPath(sessionId, onChange) {
    let path = authorWorkspace.store.state.sessions[sessionId]?.focusedDocument?.path;
    onChange(path);
    const subscription = authorWorkspace.store.subscribe(() => {
      const next = authorWorkspace.store.state.sessions[sessionId]?.focusedDocument?.path;
      if (next === path) return;
      path = next;
      onChange(path);
    });
    return () => subscription.unsubscribe();
  },
  createCanvasTab({ sessionId, path, reveal }, slotData) {
    if (sessionId.trim() === '' || authorCanvasPath(path) === undefined) return undefined;
    const normalized = normalizeAuthorPath(path);
    if (authorCanvasPath(normalized) === undefined) return undefined;
    // Workspace files use Author's built-in viewers. Other roots keep their own fallback.
    if (
      (normalized.startsWith('artifact:') || normalized.startsWith('temporary:')) &&
      !authorCanvasTypeForPath(
        slotData(authorCanvasTypeSlot).map((fill) => fill.data),
        normalized,
      )
    ) {
      return undefined;
    }
    return authorFileTab(normalized, canvasAliases.state[authorDocumentKey(sessionId, normalized)], reveal);
  },
  createTab({ sessionId, path, preview }) {
    const normalized = normalizeAuthorPath(path);
    if (
      sessionId.trim() === '' ||
      normalized === '' ||
      path.startsWith('/') ||
      /^[A-Za-z]:/.test(path) ||
      path.replaceAll('\\', '/').split('/').includes('..')
    )
      throw new Error('Author source opening requires a session and a repository-relative path.');
    if (
      preview !== undefined &&
      (typeof preview.appPath !== 'string' ||
        preview.appPath.trim() === '' ||
        typeof preview.storyExport !== 'string' ||
        !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(preview.storyExport) ||
        (preview.snapshot !== undefined && typeof preview.snapshot !== 'boolean'))
    )
      throw new Error('Author preview requires a project and an exact story export.');
    const canonical = canvasPaths.state[authorDocumentKey(sessionId, normalized)] ?? normalized;
    const prefix = `${sessionId}\n`;
    const ownerKey = Object.entries(canvasPaths.state).find(
      ([key, path]) => key.startsWith(prefix) && path === canonical,
    )?.[0];
    const tabPath = ownerKey?.slice(prefix.length) ?? normalized;
    setAuthorPreviewSelection(sessionId, tabPath, preview);
    if (canonical !== tabPath) setAuthorPreviewSelection(sessionId, canonical, preview);
    return authorFileTab(tabPath, canvasAliases.state[authorDocumentKey(sessionId, tabPath)]);
  },
  confirmDocumentLoad({ sessionId, path, signal }) {
    const normalized = normalizeAuthorPath(path);
    if (sessionId.trim() === '' || normalized === '') {
      return Promise.resolve({ ok: false, reason: 'Author document confirmation requires a session and path.' });
    }
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, reason: 'Cancelled.' });
    }
    const rawKey = authorDocumentKey(sessionId, normalized);
    const evaluate = (): { ok: boolean; reason?: string } | undefined => {
      const failure = canvasFailures.state[rawKey];
      if (failure !== undefined) return { ok: false, reason: failure };
      const canonical = canvasPaths.state[rawKey] ?? normalized;
      const canonicalKey = authorDocumentKey(sessionId, canonical);
      const canonicalFailure = canvasFailures.state[canonicalKey];
      if (canonicalFailure !== undefined) return { ok: false, reason: canonicalFailure };
      const doc = authorWorkspace.store.state.documents[canonicalKey] ?? authorWorkspace.store.state.documents[rawKey];
      if (doc === undefined) return undefined;
      if (isReadOnlyAuthorPath(doc.path)) {
        return { ok: false, reason: 'This file is read-only in Author.' };
      }
      return { ok: true };
    };
    const immediate = evaluate();
    if (immediate !== undefined) return Promise.resolve(immediate);
    return runBrowserCallback<{ ok: boolean; reason?: string }>(({ resolve }) => {
      const check = () => {
        const result = evaluate();
        if (result !== undefined) resolve(result);
      };
      const onAbort = () => resolve({ ok: false, reason: 'Author timed out before confirming the editor.' });
      const docSub = authorWorkspace.store.subscribe(check);
      const failSub = canvasFailures.subscribe(check);
      const pathSub = canvasPaths.subscribe(check);
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
      return () => {
        docSub.unsubscribe();
        failSub.unsubscribe();
        pathSub.unsubscribe();
        signal?.removeEventListener('abort', onAbort);
      };
    });
  },
};

export function authorFileTab(
  path: string,
  preferredAlias?: string,
  reveal?: { line: number; column?: number },
): TransientTab {
  const normalized = normalizeAuthorPath(path);
  const tab: TransientTab = {
    id: tabId(normalized),
    label:
      preferredAlias === undefined ? authorFileName(normalized) : `${preferredAlias} · ${authorFileName(normalized)}`,
    ...(reveal === undefined ? {} : { reveal }),
    retainComposer: true,
    composerAside: true,
    // The Author dock face (dock/authoring.web.tsx), so the conversation reads as part of this canvas.
    asideFace: 'authoring',
    composerContext(sessionId) {
      const key = authorDocumentKey(sessionId, normalized);
      const documentPath = canvasPaths.state[key] ?? normalized;
      // Server-confirmed alias only: the alias asked for at open can name the wrong canvas when the file was already open.
      const alias = canvasAliases.state[key];
      const name = authorFileName(documentPath);
      return {
        kind: 'author-document',
        source: 'author',
        id: documentPath,
        label: alias === undefined ? name : `${alias} · ${name}`,
        content: authorDocumentContextContent(
          documentPath,
          alias,
          authorDocumentAnnotations(sessionId, documentPath).annotations,
        ),
      };
    },
    onOpen(sessionId) {
      const key = authorDocumentKey(sessionId, normalized);
      const controller = new AbortController();
      pendingCanvases.set(key, controller);
      abandonedOpens.delete(key);
      canvasFailures.setState((state) => {
        const next = { ...state };
        delete next[key];
        return next;
      });
      void (async () => {
        const result = await api.session(sessionId).documentsOpen({
          body: { path: normalized, ...(preferredAlias === undefined ? {} : { alias: preferredAlias }) },
          query: { session: sessionId },
          signal: controller.signal,
        });
        if (!result.ok) throw new Error(result.error);
        if (!('alias' in result.data) || typeof result.data.alias !== 'string')
          throw new Error('The Author canvas did not return an alias. Reopen the document.');
        const opened = result.data;
        const canonicalAlias = opened.alias!;
        if (controller.signal.aborted || pendingCanvases.get(key) !== controller) {
          if ((canvasOwners.get(`${sessionId}\n${canonicalAlias}`)?.size ?? 0) === 0)
            closeCanvas(sessionId, canonicalAlias);
          return;
        }
        canvasAliases.setState((state) => ({
          ...state,
          [key]: canonicalAlias,
          [authorDocumentKey(sessionId, opened.path)]: canonicalAlias,
        }));
        canvasPaths.setState((state) => ({ ...state, [key]: opened.path }));
        const ownerKey = `${sessionId}\n${canonicalAlias}`;
        const owners = canvasOwners.get(ownerKey) ?? new Set<string>();
        owners.add(key);
        canvasOwners.set(ownerKey, owners);
        const documentKey = authorDocumentKey(sessionId, opened.path);
        if (authorWorkspace.store.state.documents[documentKey] === undefined) {
          const loaded = await loadAuthorDocument(sessionId, opened.path, controller.signal);
          if (controller.signal.aborted || pendingCanvases.get(key) !== controller) return;
          putAuthorDocument(sessionId, loaded);
        }
        const document = authorWorkspace.store.state.documents[documentKey];
        if (document !== undefined && !controller.signal.aborted) {
          await openAuthorCanvas(
            sessionId,
            canonicalAlias,
            authorProfilesForDocument(sessionId, opened.path, document.kind),
          );
          // A plugin canvas type published later (by a panel or a tool card) brings its tools to this canvas.
          canvasTypeWatchers.get(key)?.();
          canvasTypeWatchers.set(
            key,
            subscribeAuthorCanvasTypes(sessionId, () => {
              const current = authorWorkspace.store.state.documents[documentKey];
              if (current === undefined) return;
              void updateAuthorCanvasProfiles(
                sessionId,
                canonicalAlias,
                authorProfilesForDocument(sessionId, opened.path, current.kind),
              ).catch((error: unknown) =>
                authorLogger.warn(`Author canvas '${canonicalAlias}' could not take new tools: ${reason(error)}`),
              );
            }),
          );
        }
      })()
        .catch((error: unknown) => {
          if (!controller.signal.aborted && pendingCanvases.get(key) === controller)
            canvasFailures.setState((state) => ({
              ...state,
              [key]: error instanceof Error ? error.message : String(error),
            }));
        })
        .finally(() => {
          if (pendingCanvases.get(key) === controller) pendingCanvases.delete(key);
          if (abandonedOpens.get(key) === controller) abandonedOpens.delete(key);
        });
    },
    onClose(sessionId) {
      const key = authorDocumentKey(sessionId, normalized);
      const canonical = canvasPaths.state[key] ?? normalized;
      setAuthorToolMode(sessionId, canonical, 'select');
      setAuthorPreviewSelection(sessionId, normalized, undefined);
      if (canonical !== normalized) setAuthorPreviewSelection(sessionId, canonical, undefined);
      canvasTypeWatchers.get(key)?.();
      canvasTypeWatchers.delete(key);
      const pending = pendingCanvases.get(key);
      pendingCanvases.delete(key);
      const alias = canvasAliases.state[key] ?? (pending === undefined ? preferredAlias : undefined);
      if (alias === undefined) {
        // The server may already hold the canvas; the open still in flight closes it once the server answers.
        if (pending !== undefined) abandonedOpens.set(key, pending);
        return;
      }
      pending?.abort();
      const owners = canvasOwners.get(`${sessionId}\n${alias}`);
      owners?.delete(key);
      if (owners !== undefined && owners.size === 0) canvasOwners.delete(`${sessionId}\n${alias}`);
      const lastOwner = owners === undefined || owners.size === 0;
      if (lastOwner) dropAuthorViewportSession(sessionId, alias);
      canvasAliases.setState((state) => {
        const next = { ...state };
        delete next[key];
        return next;
      });
      canvasPaths.setState((state) => {
        const next = { ...state };
        delete next[key];
        return next;
      });
      canvasFailures.setState((state) => {
        const next = { ...state };
        delete next[key];
        return next;
      });
      if (lastOwner) closeCanvas(sessionId, alias);
    },
    panel: (props) => {
      const { sessionId } = props;
      return (
        <AuthorDocumentPanel
          {...props}
          path={normalized}
          reveal={reveal}
          onRetry={sessionId === null ? undefined : () => tab.onOpen?.(sessionId)}
        />
      );
    },
  };
  return tab;
}

/** Keeps one tab per canvas the server has open: restores missing ones after a reload, closes evicted ones. */
export const reconcileAuthorTabs: AuthorTabReconciler = (host, sessionId, canvases) => {
  if (host.openSessionTab === undefined || host.closeSessionTab === undefined) return;
  const prefix = `${sessionId}\n`;
  const open = new Set(canvases.map((canvas) => canvas.alias));
  for (const [ownerKey, owners] of canvasOwners) {
    if (!ownerKey.startsWith(prefix) || open.has(ownerKey.slice(prefix.length))) continue;
    for (const key of owners) host.closeSessionTab(sessionId, tabId(key.slice(prefix.length)));
  }
  // ponytail: restored tabs reopen in parallel, so network order may reshuffle their eviction recency; serialize if that matters.
  for (const { alias, path } of canvases) {
    if ((canvasOwners.get(`${prefix}${alias}`)?.size ?? 0) > 0) continue;
    if (abandonedOpens.has(authorDocumentKey(sessionId, normalizeAuthorPath(path)))) continue;
    host.openSessionTab(sessionId, authorFileTab(path, alias));
  }
};

export const authorFileLinks: FileLinkSource = {
  requiredMode: 'author',
  subscribe(listener) {
    const subscription = authorWorkspace.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  fingerprint(sessionId) {
    if (sessionId === null) return '';
    const prefix = `${sessionId}\n`;
    return Object.keys(authorWorkspace.store.state.documents)
      .filter((key) => key.startsWith(prefix))
      .sort()
      .join('\n');
  },
  resolve(sessionId, path) {
    if (sessionId === null) return undefined;
    const linked = splitAuthorLine(path);
    const normalized = normalizeAuthorPath(linked.path);
    return authorWorkspace.store.state.documents[authorDocumentKey(sessionId, normalized)] === undefined
      ? undefined
      : authorFileTab(normalized, canvasAliases.state[authorDocumentKey(sessionId, normalized)], linked.reveal);
  },
  openPath(sessionId, path) {
    if (sessionId === null) return undefined;
    const linked = splitAuthorLine(path);
    const normalized = normalizeAuthorPath(linked.path);
    return normalized === ''
      ? undefined
      : authorFileTab(normalized, canvasAliases.state[authorDocumentKey(sessionId, normalized)], linked.reveal);
  },
};
