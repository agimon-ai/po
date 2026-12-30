import { useT } from '@agimon-ai/po-core/web';
import {
  createBrowserCallback,
  type HtmlInspectInspection,
  htmlInspectBridgeScript,
  htmlInspectRequest,
  parseHtmlInspectMessage,
  type WebPluginSlotProps,
} from '@agimon-ai/po-core/web';
import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  KebabIcon,
  LoadingState,
  RefreshIcon,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { PREVIEW_THEMES } from '../../../../../constants/previewThemes';
import type {
  BuildStoryPreviewRequest,
  BuildStoryPreviewView,
  ExportStoryPreviewImageView,
  StoryPreviewMetadataView,
  StoryPreviewSeed,
  StoryPreviewSelection,
} from '../../../../../types/previewApi';
import { buildPreview, disposePreview, exportPreviewImage, storyMetadata } from '../_lib/previewApi';
import { base64Blob } from '../_lib/previewBlob.web';
import {
  isolatedPreviewHtml,
  normalizedAnnotationRect,
  PREVIEW_INSPECT_TIMEOUT_MS,
  previewAnnotationLocation,
  type PreviewAnnotationRect,
  type PreviewPoint,
} from '../_lib/previewFrame';
import { ShowDetails } from './ShowDetails';

function imageDownload(data: string, storyExport: string): void {
  const link = document.createElement('a');
  link.href = `data:image/png;base64,${data}`;
  link.download = `${storyExport.replace(/[^A-Za-z0-9_-]/g, '-')}.png`;
  link.click();
}

function point(event: ReactPointerEvent<HTMLElement>): PreviewPoint {
  const bounds = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
    y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
  };
}

/**
 * Asks the live story frame what is under a mark. Only a reply from that frame's own window, with
 * the opaque origin a sandboxed srcdoc frame has and this request's id, is accepted. Resolves
 * undefined on timeout or cancel. The reply is bounded evidence, never authority.
 */
function inspectLiveFrame(
  target: Window,
  id: number,
  rect: PreviewAnnotationRect,
  captureImage = true,
): { result: Promise<HtmlInspectInspection | undefined>; cancel: () => void } {
  const { promise: result, resolve: settle } = createBrowserCallback<HtmlInspectInspection | undefined>();
  const receive = (event: MessageEvent): void => {
    if (event.source !== target || event.origin !== 'null') return;
    const reply = parseHtmlInspectMessage(event.data, { id });
    if (reply?.type === 'inspected') finish(reply);
  };
  const timer = setTimeout(() => finish(undefined), PREVIEW_INSPECT_TIMEOUT_MS);
  function finish(value: HtmlInspectInspection | undefined): void {
    clearTimeout(timer);
    window.removeEventListener('message', receive);
    settle(value);
  }
  window.addEventListener('message', receive);
  try {
    // A sandboxed srcdoc frame has an opaque origin, so no narrower target origin can match it.
    target.postMessage(htmlInspectRequest(id, rect, { captureImage }), '*');
  } catch (reason: unknown) {
    finish(undefined);
    if (!(reason instanceof DOMException)) {
      if (reason instanceof Error) throw reason;
      throw new Error('Could not request story frame inspection', { cause: reason });
    }
  }
  return { result, cancel: () => finish(undefined) };
}

/** A box in the live frame's viewport, CSS pixels. */
interface PreviewFrameBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The mark waiting for the person's comment, drawn until Author adds or discards its draft. */
interface PendingMark {
  point: PreviewPoint;
  rect?: PreviewAnnotationRect;
  stroke?: readonly PreviewPoint[];
  /** The element the live frame captured, once it answers. */
  box?: PreviewFrameBox;
  label?: string;
  scroll?: { x: number; y: number };
  capturing: boolean;
}

/** How a captured element reads to the person: its tag and short text, else its last selector segments. */
function inspectedLabel(reply: HtmlInspectInspection): string | undefined {
  if (reply.element === undefined) return undefined;
  const tag = `<${reply.element.tag}>`;
  const quote = reply.quote?.trim() ?? '';
  if (quote !== '') return `${tag} “${quote.length > 32 ? `${quote.slice(0, 31)}…` : quote}”`;
  return `${tag} ${reply.element.selector.split(' > ').slice(-2).join(' > ')}`;
}

/** Hover inspection: one request in flight, the latest pointer position queued behind it. */
interface HoverInspect {
  id: number;
  busy: boolean;
  next?: PreviewPoint;
  cancel?: () => void;
}

function cancelHover(hover: HoverInspect): void {
  hover.id -= 1;
  hover.busy = false;
  hover.next = undefined;
  hover.cancel?.();
  hover.cancel = undefined;
}

/** Po's touch target for menu rows: 44px for fingers, 32px under a mouse. */
const MENU_ROW = 'min-h-11 [@media(pointer:fine)]:min-h-8';

const MARK_CHIP =
  'pointer-events-none absolute z-20 max-w-64 truncate rounded-sm border border-po-edge-magenta bg-po-panel px-1.5 py-0.5 font-mono text-sm text-po-hi';

/** A frame box as overlay style, shifted by how far the page scrolled since it was measured. */
function boxStyle(box: PreviewFrameBox, shift: { x: number; y: number }) {
  return { left: box.x + shift.x, top: box.y + shift.y, width: box.width, height: box.height };
}

/** A label above the box, or below it when the box touches the top. */
function chipStyle(box: PreviewFrameBox, shift: { x: number; y: number }) {
  const top = box.y + shift.y;
  // Kept inside the frame: a chip near the right edge slides left instead of being clipped.
  return {
    left: `clamp(0px, ${String(box.x + shift.x)}px, calc(100% - 16rem))`,
    top: top >= 28 ? top - 28 : top + box.height + 4,
  };
}

interface StoryPreviewSource {
  path: string;
  hasUnsavedChanges: boolean;
  kind?: string;
  revision?: number;
  sourceSha256?: string;
  preview?: StoryPreviewSelection;
}

interface StoryPreviewIdentity {
  version: 1;
  provider: string;
  projectPath: string;
  storyPath: string;
  storyExport: string;
  buildRevision: string;
  viewport: { width: number; height: number };
  sources: readonly { path: string; sha256: string }[];
}

/**
 * The style system browser's frame around the panel: its own controls lead the toolbar row, its
 * actions join the More menu, and its notices close the status line. Without it the panel keeps the
 * layout Author and the standalone preview tab were approved with.
 */
export interface StoryPreviewChrome {
  toolbarStart: ReactNode;
  moreActions: readonly { label: string; onSelect: () => void }[];
  statusEnd?: ReactNode;
  /** Replaces the built-in whole-preview feedback form. */
  footer?: ReactNode;
  /** The browser keeps the theme across export and project changes. */
  onThemeChange?: (theme: string) => void;
}

interface StoryPreviewPanelProps extends WebPluginSlotProps {
  seed?: StoryPreviewSeed;
  source?: StoryPreviewSource;
  chrome?: StoryPreviewChrome;
  activeTool?: 'select' | 'mark' | 'comment' | 'draw' | 'pan';
  displayedAnnotations?: readonly {
    ordinal: number;
    mode: 'region' | 'point';
    point: PreviewPoint;
    rect?: PreviewAnnotationRect;
    stroke?: readonly PreviewPoint[];
    scroll?: { x: number; y: number };
  }[];
  pendingCandidate?: boolean;
  onAnnotationCandidate?: (candidate: {
    mode: 'region' | 'point';
    point: PreviewPoint;
    rect?: PreviewAnnotationRect;
    stroke?: readonly PreviewPoint[];
    preview: StoryPreviewIdentity;
    evidence: Blob;
    thumbnailUrl: string;
    element?: { selector: string; tag: string };
    quote?: string;
    scroll?: { x: number; y: number };
  }) => void;
  /** Set by Author hosts that accept live HTML `element`, `quote`, and `scroll` on story candidates. */
  htmlAnnotations?: true;
}

type StoryPreviewCandidate = Parameters<NonNullable<StoryPreviewPanelProps['onAnnotationCandidate']>>[0];

function preferredExport(exports: readonly StoryPreviewMetadataView['exports'][number][]): string {
  return exports.find((entry) => entry.exportName === 'Playground')?.exportName ?? exports[0]?.exportName ?? '';
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** The step that failed decides the copy and what Try again does. */
type PreviewStep = 'read' | 'build' | 'image' | 'feedback' | 'mark';

export function StoryPreviewPanel({
  sessionId,
  submitCapture,
  seed,
  source,
  chrome,
  activeTool = 'select',
  displayedAnnotations = [],
  pendingCandidate = false,
  onAnnotationCandidate,
  htmlAnnotations,
}: StoryPreviewPanelProps) {
  const t = useT();
  const contextualSource = source ?? seed?.source;
  const sourcePath = contextualSource?.path ?? seed?.storyPath ?? '';
  const sourceDirty = contextualSource?.hasUnsavedChanges === true;
  const sourceRevision = contextualSource?.revision ?? 0;
  const sourceSha256 = contextualSource?.sourceSha256 ?? '';
  const selectedAppPath = seed?.appPath ?? contextualSource?.preview?.appPath;
  const selectedExport = seed?.storyExport ?? contextualSource?.preview?.storyExport;
  const snapshot = seed?.snapshot ?? contextualSource?.preview?.snapshot ?? false;
  const contextual = contextualSource !== undefined || seed?.storyPath !== undefined;
  /** Marks land on the running story instead of a frozen render. Snapshot configs and older hosts keep the frozen path. */
  const liveMarking = htmlAnnotations === true && !snapshot && onAnnotationCandidate !== undefined;
  /** Hosted by the style system browser, whose one toolbar row leaves little room for status text. */
  const framed = chrome !== undefined;
  const [appPath, setAppPath] = useState(selectedAppPath ?? (contextual ? '' : '.'));
  const [storyPath, setStoryPath] = useState(sourcePath);
  const [storyExport, setStoryExport] = useState(selectedExport ?? (contextual ? '' : 'Playground'));
  const [storyExports, setStoryExports] = useState<
    readonly StoryPreviewMetadataView['exports'][number][] | undefined
  >();
  const [theme, setTheme] = useState(seed?.theme ?? '');
  const [preview, setPreview] = useState<BuildStoryPreviewView | undefined>(undefined);
  const [builtRequest, setBuiltRequest] = useState<BuildStoryPreviewRequest | undefined>(undefined);
  const [annotationImage, setAnnotationImage] = useState<ExportStoryPreviewImageView | undefined>(undefined);
  const [annotationStart, setAnnotationStart] = useState<PreviewPoint | undefined>(undefined);
  const [annotationRect, setAnnotationRect] = useState<PreviewAnnotationRect | undefined>(undefined);
  const [feedback, setFeedback] = useState('');
  const [status, setStatus] = useState(
    contextual
      ? sourceDirty
        ? t(
            'styleSystem.ui.loadingStoryMetadataPreviewUsesSavedSource',
            'Loading story metadata. Preview uses saved source.',
          )
        : t('styleSystem.ui.loadingStoryMetadata', 'Loading story metadata…')
      : t('styleSystem.ui.chooseAnExactStoryFileAndExport', 'Choose an exact story file and export.'),
  );
  const [working, setWorking] = useState(false);
  /** Why the last step failed: friendly copy, the raw diagnostic, and the step; cleared by the next attempt. */
  const [failure, setFailure] = useState<{ message: string; detail?: string; step: PreviewStep }>();
  /** Bumped by Try again after a failed read, so the metadata read runs again. */
  const [metadataAttempt, setMetadataAttempt] = useState(0);
  const generationRef = useRef(0);
  const operationRef = useRef(0);
  const previewRef = useRef<BuildStoryPreviewView | undefined>(undefined);
  const builtRequestRef = useRef<BuildStoryPreviewRequest | undefined>(undefined);
  const workingRef = useRef(false);
  const dirtyRef = useRef(sourceDirty);
  const annotationExportRef = useRef('');
  const [stroke, setStroke] = useState<readonly PreviewPoint[]>([]);
  const [zoom, setZoom] = useState(1);
  const [gesture, setGesture] = useState<number>();
  const pointers = useRef(new Map<number, PreviewPoint>());
  const pinch = useRef<{ distance: number; zoom: number } | undefined>(undefined);
  const pan = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined);
  const imageScroll = useRef<HTMLDivElement>(null);
  const [snapshotImage, setSnapshotImage] = useState<ExportStoryPreviewImageView | undefined>();
  const iframeRef = useRef<HTMLIFrameElement>(null);
  /** The in-flight live mark: a newer id, a preview change, or unmount makes its reply stale. */
  const liveInspectRef = useRef<{ id: number; busy: boolean; cancel?: () => void }>({ id: 0, busy: false });
  /** The element under the pointer while Comment or Region waits for a mark. */
  const [hover, setHover] = useState<{ box: PreviewFrameBox; label: string } | undefined>();
  /** The on-canvas tool hint has done its job once the person has seen a hover highlight. */
  const [hinted, setHinted] = useState(false);
  const hoverRef = useRef<HoverInspect>({ id: 0, busy: false });
  const [pendingMark, setPendingMark] = useState<PendingMark | undefined>();
  const pendingCandidateRef = useRef(pendingCandidate);
  const [frameScroll, setFrameScroll] = useState({ x: 0, y: 0 });

  /** Shows the step's copy (or the friendlier message a wrapper already chose) and keeps the raw text as detail. */
  const fail = (step: PreviewStep, detail?: string, message?: string): void => {
    const copy =
      message ??
      {
        read: t('styleSystem.ui.couldNotReadThisStory', "Couldn't read this story."),
        build: t('styleSystem.ui.thePreviewDidNotBuild', 'The preview did not build.'),
        image: t('styleSystem.ui.couldNotExportTheImage', "Couldn't export the image."),
        feedback: t('styleSystem.ui.couldNotSendYourFeedback', "Couldn't send your feedback."),
        mark: t('styleSystem.ui.couldNotAddThatMark', "Couldn't add that mark."),
      }[step];
    setStatus(copy);
    setFailure({ message: copy, ...(detail ? { detail } : {}), step });
  };
  dirtyRef.current = sourceDirty;

  const request = useMemo<BuildStoryPreviewRequest>(
    () => ({ appPath, storyPath, storyExport, ...(theme === '' ? {} : { theme }) }),
    [appPath, storyPath, storyExport, theme],
  );

  useEffect(() => {
    operationRef.current += 1;
    if (!workingRef.current) return;
    workingRef.current = false;
    setWorking(false);
  }, [request]);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    operationRef.current += 1;
    workingRef.current = false;
    setWorking(false);
    setStoryExports(undefined);
    setFailure(undefined);
    setAppPath(selectedAppPath ?? (contextual ? '' : '.'));
    setStoryPath(sourcePath);
    setStoryExport(selectedExport ?? (contextual ? '' : 'Playground'));
    setSnapshotImage(undefined);
    builtRequestRef.current = undefined;
    setBuiltRequest(undefined);
    setAnnotationImage(undefined);
    setAnnotationStart(undefined);
    setAnnotationRect(undefined);
    setStroke([]);
    setZoom(1);
    pointers.current.clear();
    pinch.current = undefined;

    if (sessionId === null || sourcePath === '') {
      setPreview(undefined);
      previewRef.current = undefined;
      return () => {
        if (generationRef.current === generation) generationRef.current += 1;
      };
    }

    const previous = previewRef.current;
    previewRef.current = undefined;
    setPreview(undefined);
    if (previous !== undefined) void disposePreview(sessionId, previous.handle);

    let current = true;
    setStatus(
      sourceDirty
        ? t(
            'styleSystem.ui.loadingStoryMetadataPreviewUsesSavedSource',
            'Loading story metadata. Preview uses saved source.',
          )
        : t('styleSystem.ui.loadingStoryMetadata', 'Loading story metadata…'),
    );
    void storyMetadata(sessionId, {
      storyPath: sourcePath,
      ...(selectedAppPath === undefined ? {} : { appPath: selectedAppPath }),
    })
      .then((result) => {
        if (!current || generationRef.current !== generation) return;
        if (!result.ok) {
          setStoryExports(undefined);
          fail('read', result.detail, result.error);
          return;
        }
        const exports = result.metadata.exports;
        setAppPath(result.metadata.appPath);
        setStoryPath(result.metadata.storyPath);
        setStoryExports(exports);
        if (selectedExport !== undefined && !exports.some((entry) => entry.exportName === selectedExport)) {
          setStoryExport('');
          setStatus(
            t('styleSystem.ui.exportUnavailable', 'Story export "{name}" is no longer available. Choose an export.', {
              name: selectedExport,
            }),
          );
          return;
        }
        setStoryExport(selectedExport ?? preferredExport(exports));
        if (exports.length === 0) {
          setStatus(t('styleSystem.ui.noStoryExportsWereFoundInThis', 'No story exports were found in this file.'));
        } else if (dirtyRef.current) {
          setStatus(
            t(
              'styleSystem.ui.saveChangesToPreviewPreviewUsesSaved',
              'Save changes to preview. Preview uses saved source.',
            ),
          );
        } else if (exports.length === 1) {
          setStatus(t('styleSystem.ui.storyFoundBuildingPreview', 'Story found. Building preview…'));
        } else {
          setStatus(
            t('styleSystem.ui.storyFoundBuildingThePlaygroundExport', 'Story found. Building the Playground export…'),
          );
        }
      })
      .catch((reason: unknown) => {
        if (current && generationRef.current === generation) {
          fail('read', errorText(reason));
        }
      });

    return () => {
      current = false;
      if (generationRef.current === generation) generationRef.current += 1;
      operationRef.current += 1;
      const ownedPreview = previewRef.current;
      previewRef.current = undefined;
      if (ownedPreview !== undefined) void disposePreview(sessionId, ownedPreview.handle);
    };
  }, [
    contextual,
    sessionId,
    sourcePath,
    sourceRevision,
    sourceSha256,
    selectedAppPath,
    selectedExport,
    snapshot,
    metadataAttempt,
  ]);

  useEffect(() => {
    if (!contextual || !sourceDirty) return;
    setStatus(
      t('styleSystem.ui.saveChangesToPreviewPreviewUsesSaved', 'Save changes to preview. Preview uses saved source.'),
    );
  }, [contextual, sourceDirty]);

  const rebuild = useCallback(async (): Promise<boolean> => {
    if (
      sessionId === null ||
      workingRef.current ||
      request.appPath.trim() === '' ||
      request.storyPath.trim() === '' ||
      request.storyExport.trim() === ''
    )
      return false;
    if (dirtyRef.current) {
      setStatus(
        t('styleSystem.ui.saveChangesToPreviewPreviewUsesSaved', 'Save changes to preview. Preview uses saved source.'),
      );
      return false;
    }

    const generation = generationRef.current;
    const operation = operationRef.current + 1;
    operationRef.current = operation;
    const requestSessionId = sessionId;
    workingRef.current = true;
    setWorking(true);
    setStatus(t('styleSystem.ui.buildingPreview', 'Building preview…'));
    setFailure(undefined);
    try {
      if (snapshot) {
        const result = await exportPreviewImage(requestSessionId, request);
        if (generationRef.current !== generation || operationRef.current !== operation) return false;
        if (!result.ok) {
          fail('build', result.detail, result.error);
          return false;
        }
        const previous = previewRef.current;
        previewRef.current = undefined;
        setPreview(undefined);
        if (previous !== undefined) void disposePreview(requestSessionId, previous.handle);
        builtRequestRef.current = request;
        setBuiltRequest(request);
        setSnapshotImage(result.image);
        setAnnotationImage(undefined);
        // The snapshot chip on the preview says it is a still image, so the compact row stays quiet.
        setStatus(
          contextual
            ? ''
            : t(
                'styleSystem.ui.snapshotPreviewReadyThisConfigurationDoesNot',
                'Snapshot preview ready. This configuration does not use the interactive web preview.',
              ),
        );
        return true;
      }
      const result = await buildPreview(requestSessionId, request);
      if (generationRef.current !== generation || operationRef.current !== operation) {
        if (result.ok) void disposePreview(requestSessionId, result.preview.handle);
        return false;
      }
      if (!result.ok) {
        fail('build', result.detail, result.error);
        return false;
      }
      const previous = previewRef.current;
      previewRef.current = result.preview;
      builtRequestRef.current = request;
      setPreview(result.preview);
      setBuiltRequest(request);
      setAnnotationImage(undefined);
      setAnnotationStart(undefined);
      setAnnotationRect(undefined);
      if (previous !== undefined && previous.handle !== result.preview.handle) {
        void disposePreview(requestSessionId, previous.handle);
      }
      setStatus(
        dirtyRef.current
          ? t(
              'styleSystem.ui.previewReadyFromSavedSourceSaveChanges',
              'Preview ready from saved source. Save changes to refresh.',
            )
          : // Live and Refresh already say this in the compact Author row, so the status stays quiet there.
            contextual
            ? ''
            : t('styleSystem.ui.previewReadyRefreshAfterSourceEdits', 'Preview ready. Refresh after source edits.'),
      );
      return true;
    } catch (reason: unknown) {
      if (generationRef.current === generation && operationRef.current === operation) {
        fail('build', errorText(reason));
      }
      return false;
    } finally {
      if (generationRef.current === generation && operationRef.current === operation) {
        workingRef.current = false;
        setWorking(false);
      }
    }
  }, [contextual, request, sessionId, snapshot]);

  useEffect(() => {
    if (
      !contextual ||
      sessionId === null ||
      sourceDirty ||
      storyExports === undefined ||
      storyExport.trim() === '' ||
      appPath.trim() === '' ||
      storyPath.trim() === ''
    )
      return;
    void rebuild();
  }, [appPath, contextual, rebuild, sessionId, sourceDirty, storyExport, storyExports, storyPath]);

  const image = useCallback(async (): Promise<ExportStoryPreviewImageView | undefined> => {
    const currentRequest = builtRequestRef.current;
    if (sessionId === null || workingRef.current || currentRequest === undefined) return undefined;
    const generation = generationRef.current;
    const operation = operationRef.current + 1;
    operationRef.current = operation;
    const requestSessionId = sessionId;
    workingRef.current = true;
    setWorking(true);
    setStatus(t('styleSystem.ui.renderingAFreshSourceBackedImage', 'Rendering a fresh source-backed image…'));
    setFailure(undefined);
    try {
      const result = await exportPreviewImage(requestSessionId, currentRequest);
      if (generationRef.current !== generation || operationRef.current !== operation) return undefined;
      if (!result.ok) {
        fail('image', result.detail, result.error);
        return undefined;
      }
      setStatus(
        t(
          'styleSystem.ui.imageRenderedFromTheCurrentSourceTransient',
          'Image rendered from the current source. Transient iframe interactions are not included.',
        ),
      );
      return result.image;
    } catch (reason: unknown) {
      if (generationRef.current === generation && operationRef.current === operation) {
        fail('image', errorText(reason));
      }
      return undefined;
    } finally {
      if (generationRef.current === generation && operationRef.current === operation) {
        workingRef.current = false;
        setWorking(false);
      }
    }
  }, [sessionId]);

  async function prepareAnnotation(): Promise<void> {
    const generation = generationRef.current;
    const result = await image();
    if (result === undefined || generationRef.current !== generation) return;
    setAnnotationImage(result);
    setAnnotationRect(undefined);
    setStatus(
      t(
        'styleSystem.ui.annotationImageReadyDragARegionOr',
        'Annotation image ready. Drag a region or comment on the whole preview.',
      ),
    );
  }

  /** Sends the feedback with the annotation image, or a fresh whole-preview image when none is prepared. */
  async function sendFeedback(): Promise<void> {
    if (submitCapture === undefined) return;
    const generation = generationRef.current;
    setFailure(undefined);
    const captured = annotationImage ?? (await image());
    if (captured === undefined || generationRef.current !== generation) return;
    const location =
      annotationRect === undefined
        ? t('styleSystem.ui.wholePreview', 'Whole preview')
        : `Region: x=${annotationRect.x.toFixed(3)}, y=${annotationRect.y.toFixed(3)}, width=${annotationRect.width.toFixed(3)}, height=${annotationRect.height.toFixed(3)}`;
    try {
      await submitCapture({
        ...captured,
        context: {
          kind: 'author-capture',
          source: 'style-system',
          id: crypto.randomUUID(),
          label: `${captured.storyPath}#${captured.storyExport}`,
          content: [
            'Edit the underlying story or component source, never the generated preview HTML.',
            `Project: ${builtRequest?.appPath ?? appPath}`,
            `Story: ${captured.storyPath}#${captured.storyExport}`,
            `Story source sha256: ${captured.sourceSha256}`,
            `Source-backed image revision: ${captured.sourceSha256}`,
            location,
            `Feedback: ${feedback.trim()}`,
            'After editing, rebuild this preview before treating it as visually verified.',
          ].join('\n'),
        },
      });
      if (generationRef.current !== generation) return;
      setStatus(
        t('styleSystem.ui.feedbackAndTheMarkedStillImageWere', 'Feedback and the marked still image were sent to Po.'),
      );
      setFeedback('');
    } catch (reason: unknown) {
      if (generationRef.current === generation) {
        fail('feedback', errorText(reason));
      }
    }
  }

  useEffect(() => {
    if (onAnnotationCandidate === undefined) return;
    if (activeTool === 'select') {
      annotationExportRef.current = '';
      setAnnotationImage(undefined);
      setAnnotationStart(undefined);
      setAnnotationRect(undefined);
      return;
    }
    if (liveMarking) return;
    const captureKey = preview?.handle ?? snapshotImage?.captureId;
    if (
      captureKey === undefined ||
      annotationImage !== undefined ||
      working ||
      annotationExportRef.current === captureKey
    )
      return;
    // A snapshot already is the still image; marking it needs no second export.
    if (snapshotImage !== undefined && preview === undefined) {
      annotationExportRef.current = captureKey;
      setAnnotationImage(snapshotImage);
      return;
    }
    const generation = generationRef.current;
    void image().then((result) => {
      if (result === undefined || generationRef.current !== generation) return;
      annotationExportRef.current = captureKey;
      setAnnotationImage(result);
      // The browser's toolbar row is narrow, and the marking view already says what it is.
      setStatus(framed ? '' : t('styleSystem.ui.stillImageReadyToMark', 'Still image ready to mark.'));
    });
  }, [activeTool, annotationImage, framed, image, liveMarking, onAnnotationCandidate, preview, snapshotImage, working]);

  useEffect(() => {
    const live = liveInspectRef.current;
    const hovering = hoverRef.current;
    setAnnotationStart(undefined);
    setAnnotationRect(undefined);
    setStroke([]);
    setPendingMark(undefined);
    setHover(undefined);
    return () => {
      live.id += 1;
      live.busy = false;
      live.cancel?.();
      live.cancel = undefined;
      cancelHover(hovering);
    };
  }, [preview?.handle, storyExport]);

  // Author adding or discarding the draft ends the pending mark; a new candidate keeps it.
  useEffect(() => {
    const was = pendingCandidateRef.current;
    pendingCandidateRef.current = pendingCandidate;
    if (was && !pendingCandidate) {
      setPendingMark(undefined);
      // "Add your comment" no longer applies once the draft is added or discarded.
      setStatus('');
    }
  }, [pendingCandidate]);

  // The page reports its scroll, so marks stay on the content they were made on.
  useEffect(() => {
    setFrameScroll({ x: 0, y: 0 });
    if (!liveMarking || preview === undefined) return;
    const receive = (event: MessageEvent): void => {
      const frame = iframeRef.current?.contentWindow;
      if (frame == null || event.source !== frame || event.origin !== 'null') return;
      const reply = parseHtmlInspectMessage(event.data, { allowImage: false });
      if (reply?.type === 'view') setFrameScroll({ x: reply.scrollX, y: reply.scrollY });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [liveMarking, preview]);

  function updateAnnotation(event: ReactPointerEvent<HTMLDivElement>): void {
    if (annotationStart === undefined) return;
    const end = point(event);
    setAnnotationRect(normalizedAnnotationRect(annotationStart, end));
  }

  /** Names the element under the pointer. Replies arrive at frame speed, so moves queue behind one request. */
  function requestHover(at: PreviewPoint): void {
    const hovering = hoverRef.current;
    if (hovering.busy) {
      hovering.next = at;
      return;
    }
    const frame = iframeRef.current;
    const target = frame?.contentWindow;
    if (frame == null || target == null) return;
    hovering.id -= 1;
    const id = hovering.id;
    hovering.busy = true;
    const inspect = inspectLiveFrame(
      target,
      id,
      { x: at.x * frame.clientWidth, y: at.y * frame.clientHeight, width: 0, height: 0 },
      false,
    );
    hovering.cancel = inspect.cancel;
    void inspect.result.then((reply) => {
      if (hovering.id !== id) return;
      hovering.busy = false;
      hovering.cancel = undefined;
      const label = reply === undefined ? undefined : inspectedLabel(reply);
      setHover(reply?.box !== undefined && label !== undefined ? { box: reply.box, label } : undefined);
      if (label !== undefined) setHinted(true);
      const next = hovering.next;
      hovering.next = undefined;
      if (next !== undefined) requestHover(next);
    });
  }

  function stopHover(): void {
    cancelHover(hoverRef.current);
    setHover(undefined);
  }

  function emitCandidate(
    location: PreviewPoint,
    rect: PreviewAnnotationRect | undefined,
    points: readonly PreviewPoint[] | undefined,
    capture: Pick<StoryPreviewCandidate, 'preview' | 'evidence' | 'element' | 'quote' | 'scroll'>,
  ): void {
    if (onAnnotationCandidate === undefined) return;
    const thumbnailUrl = URL.createObjectURL(capture.evidence);
    try {
      onAnnotationCandidate({
        mode: rect === undefined ? 'point' : 'region',
        point: location,
        ...(rect === undefined ? {} : { rect }),
        ...(points === undefined ? {} : { stroke: points.map((point) => ({ ...point })) }),
        ...capture,
        thumbnailUrl,
      });
    } catch (reason) {
      URL.revokeObjectURL(thumbnailUrl);
      setPendingMark(undefined);
      fail('mark', errorText(reason));
    }
  }

  function authorCandidate(
    location: PreviewPoint,
    rect?: PreviewAnnotationRect,
    points?: readonly PreviewPoint[],
  ): void {
    if (liveMarking) {
      void liveCandidate(location, rect, points);
      return;
    }
    if (annotationImage === undefined || builtRequest === undefined) return;
    setPendingMark({
      point: location,
      ...(rect === undefined ? {} : { rect }),
      ...(points === undefined ? {} : { stroke: points }),
      capturing: false,
    });
    emitCandidate(location, rect, points, {
      preview: {
        version: 1,
        provider: 'style-system',
        projectPath: builtRequest.appPath,
        storyPath: annotationImage.storyPath,
        storyExport: annotationImage.storyExport,
        buildRevision: annotationImage.sourceSha256,
        viewport: { width: annotationImage.width, height: annotationImage.height },
        sources: [{ path: annotationImage.storyPath, sha256: annotationImage.sourceSha256 }],
      },
      evidence: base64Blob(annotationImage.data, annotationImage.mimeType),
    });
  }

  /**
   * Inspects the running story under a mark and captures that frame. Provenance comes only from the
   * trusted build response; the frame contributes bounded element, quote, scroll, and PNG evidence.
   * Without a frame image the mark falls back to a server render and keeps what the frame reported.
   */
  async function liveCandidate(
    location: PreviewPoint,
    rect?: PreviewAnnotationRect,
    points?: readonly PreviewPoint[],
  ): Promise<void> {
    const frame = iframeRef.current;
    const target = frame?.contentWindow;
    const built = previewRef.current;
    const request = builtRequestRef.current;
    const live = liveInspectRef.current;
    if (frame == null || target == null || built === undefined || request === undefined || live.busy) return;
    const id = live.id + 1;
    live.id = id;
    live.busy = true;
    const width = frame.clientWidth;
    const height = frame.clientHeight;
    const area = rect ?? { ...location, width: 0, height: 0 };
    const current = () => live.id === id && previewRef.current?.handle === built.handle;
    setPendingMark({
      point: location,
      ...(rect === undefined ? {} : { rect }),
      ...(points === undefined ? {} : { stroke: points }),
      capturing: true,
    });
    // The capturing chip on the preview says this in the browser, whose toolbar row is narrow.
    setStatus(framed ? '' : t('styleSystem.ui.capturingTheMarkedElement', 'Capturing the marked element…'));
    try {
      const inspect = inspectLiveFrame(target, id, {
        x: area.x * width,
        y: area.y * height,
        width: area.width * width,
        height: area.height * height,
      });
      live.cancel = inspect.cancel;
      const reply = await inspect.result;
      if (!current()) return;
      live.cancel = undefined;
      let evidence: Blob;
      let viewport: { width: number; height: number };
      // A server render reflects the current saved source, so it must carry its own provenance.
      let source: { storyPath: string; storyExport: string; sourceSha256: string } = built;
      if (reply?.image !== undefined) {
        evidence = base64Blob(reply.image.slice(reply.image.indexOf(',') + 1), 'image/png');
        viewport = { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
        setStatus(
          framed
            ? ''
            : t('styleSystem.ui.capturedAddYourCommentToKeepThis', 'Captured. Add your comment to keep this mark.'),
        );
      } else {
        const fallback = await image();
        if (!current()) return;
        if (fallback === undefined) {
          setPendingMark(undefined);
          setStatus(t('styleSystem.ui.thisMarkCouldNotBeCapturedTry', 'This mark could not be captured. Try again.'));
          return;
        }
        evidence = base64Blob(fallback.data, fallback.mimeType);
        viewport = { width: fallback.width, height: fallback.height };
        source = fallback;
        setStatus(
          t(
            'styleSystem.ui.liveCaptureWasUnavailableSoThisMark',
            'Live capture was unavailable, so this mark uses a static render of the saved source.',
          ),
        );
      }
      const label = reply === undefined ? undefined : inspectedLabel(reply);
      setPendingMark((mark) =>
        mark === undefined
          ? undefined
          : {
              ...mark,
              capturing: false,
              ...(reply?.box === undefined ? {} : { box: reply.box }),
              ...(label === undefined ? {} : { label }),
              ...(reply === undefined ? {} : { scroll: { x: reply.view.scrollX, y: reply.view.scrollY } }),
            },
      );
      emitCandidate(location, rect, points, {
        preview: {
          version: 1,
          provider: 'style-system',
          projectPath: request.appPath,
          storyPath: source.storyPath,
          storyExport: source.storyExport,
          buildRevision: source.sourceSha256,
          viewport,
          sources: [{ path: source.storyPath, sha256: source.sourceSha256 }],
        },
        evidence,
        ...(reply?.element === undefined ? {} : { element: { ...reply.element } }),
        ...(reply?.quote === undefined ? {} : { quote: reply.quote }),
        ...(reply === undefined ? {} : { scroll: { x: reply.view.scrollX, y: reply.view.scrollY } }),
      });
    } finally {
      if (live.id === id) {
        live.busy = false;
        live.cancel = undefined;
      }
    }
  }

  const multipleExports = storyExports !== undefined && storyExports.length > 1;
  const previewVisible = preview !== undefined || snapshotImage !== undefined;
  const authorAnnotationActive = onAnnotationCandidate !== undefined && activeTool !== 'select';
  /** Select and pan leave the live story interactive; only the marking tools capture the pointer. */
  const liveOverlayActive = activeTool === 'mark' || activeTool === 'comment' || activeTool === 'draw';
  useEffect(() => {
    setStroke([]);
    setAnnotationStart(undefined);
    setGesture(undefined);
    pointers.current.clear();
    pinch.current = undefined;
    pan.current = undefined;
    cancelHover(hoverRef.current);
    setHover(undefined);
    // A draft still waiting for its comment keeps its mark visible under any tool.
    if (!pendingCandidateRef.current && !liveInspectRef.current.busy) setPendingMark(undefined);
  }, [activeTool, annotationImage?.sourceSha256]);

  const buildDisabled =
    sessionId === null ||
    working ||
    sourceDirty ||
    request.storyPath.trim() === '' ||
    request.storyExport.trim() === '';
  const annotationPointerHandlers = {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (pendingCandidate || liveInspectRef.current.busy) return;
      stopHover();
      pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      event.currentTarget.setPointerCapture(event.pointerId);
      if (pointers.current.size === 2) {
        setStroke([]);
        setAnnotationStart(undefined);
        const [a, b] = [...pointers.current.values()];
        pinch.current = { distance: Math.hypot(a!.x - b!.x, a!.y - b!.y), zoom };
        return;
      }
      if (activeTool === 'pan') {
        const container = imageScroll.current;
        if (container)
          pan.current = {
            x: event.clientX,
            y: event.clientY,
            left: container.scrollLeft,
            top: container.scrollTop,
          };
        return;
      }
      if (activeTool !== 'mark' && activeTool !== 'comment' && activeTool !== 'draw') return;
      setGesture(event.pointerId);
      if (activeTool === 'draw') setStroke([point(event)]);
      const start = point(event);
      setAnnotationStart(start);
      setAnnotationRect(activeTool === 'mark' ? { ...start, width: 0, height: 0 } : undefined);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (pointers.current.has(event.pointerId))
        pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinch.current !== undefined && pointers.current.size >= 2) {
        const [a, b] = [...pointers.current.values()];
        if (pinch.current.distance > 0)
          setZoom(
            Math.max(
              1,
              Math.min(8, (pinch.current.zoom * Math.hypot(a!.x - b!.x, a!.y - b!.y)) / pinch.current.distance),
            ),
          );
        return;
      }
      if (pan.current !== undefined && activeTool === 'pan') {
        const container = imageScroll.current;
        if (container) {
          container.scrollLeft = pan.current.left + pan.current.x - event.clientX;
          container.scrollTop = pan.current.top + pan.current.y - event.clientY;
        }
        return;
      }
      if (annotationStart === undefined) {
        if (
          liveMarking &&
          (activeTool === 'mark' || activeTool === 'comment') &&
          !pendingCandidate &&
          !liveInspectRef.current.busy
        )
          requestHover(point(event));
        return;
      }
      if (gesture !== event.pointerId) return;
      if (activeTool === 'mark') updateAnnotation(event);
      if (activeTool === 'draw') setStroke((points) => (points.length >= 128 ? points : [...points, point(event)]));
    },
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => {
      pointers.current.delete(event.pointerId);
      if (pinch.current !== undefined || pan.current !== undefined) {
        if (pointers.current.size < 2) pinch.current = undefined;
        pan.current = undefined;
        return;
      }
      const start = annotationStart;
      if (start === undefined || gesture !== event.pointerId) return;
      setGesture(undefined);
      if (activeTool === 'draw') {
        const points = stroke.length >= 128 ? stroke : [...stroke, point(event)];
        setStroke([]);
        setAnnotationStart(undefined);
        if (points.length < 2 || !points.some((item) => item.x !== points[0]?.x || item.y !== points[0]?.y)) return;
        const x = Math.min(...points.map((item) => item.x));
        const y = Math.min(...points.map((item) => item.y));
        const rect = {
          x: Math.min(x, 0.999),
          y: Math.min(y, 0.999),
          width: Math.max(0.001, Math.max(...points.map((item) => item.x)) - x),
          height: Math.max(0.001, Math.max(...points.map((item) => item.y)) - y),
        };
        authorCandidate(points[0]!, rect, points);
        return;
      }
      const end = point(event);
      setAnnotationStart(undefined);
      const location = previewAnnotationLocation(activeTool === 'comment' ? 'comment' : 'mark', start, end);
      if (location === null) return;
      setAnnotationRect(undefined);
      authorCandidate(location.point, location.mode === 'region' ? location.rect : undefined);
    },
    onPointerCancel: () => {
      setAnnotationStart(undefined);
      setAnnotationRect(undefined);
      setStroke([]);
      setGesture(undefined);
      pointers.current.clear();
      pinch.current = undefined;
      pan.current = undefined;
      stopHover();
    },
    onPointerLeave: () => {
      if (annotationStart === undefined) stopHover();
    },
  };

  /** Live marks keep to their content: shifted by how far the page scrolled since they were made. */
  const shift = (scroll: { x: number; y: number } | undefined) =>
    liveMarking && scroll !== undefined ? { x: scroll.x - frameScroll.x, y: scroll.y - frameScroll.y } : { x: 0, y: 0 };
  const along = (fraction: number, px: number) => `calc(${String(fraction * 100)}% + ${String(px)}px)`;
  const percent = (fraction: number) => `${String(fraction * 100)}%`;
  /** The person's marks are rose. Badges stay inside the frame so an edge mark keeps its number. */
  const badge = (label: number, left: string, top: string) => (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute z-10 flex h-6 min-w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-po-panel bg-po-magenta px-1 text-sm font-semibold text-po-rail"
      style={{ left: `clamp(12px, ${left}, calc(100% - 12px))`, top: `clamp(12px, ${top}, calc(100% - 12px))` }}
    >
      {label}
    </span>
  );
  const strokeLine = (points: readonly PreviewPoint[], testId?: string) => (
    <svg
      aria-hidden="true"
      data-testid={testId}
      className="pointer-events-none absolute inset-0 h-full w-full text-po-magenta"
      viewBox="0 0 1000 1000"
      preserveAspectRatio="none"
    >
      <polyline
        points={points.map((item) => `${String(item.x * 1000)},${String(item.y * 1000)}`).join(' ')}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        vectorEffect="non-scaling-stroke"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
  const pendingShift = shift(pendingMark?.scroll);
  // While a draft waits for its comment, new marks are held back, so the canvas says why.
  const markHint = pendingCandidate
    ? t('styleSystem.ui.addOrDiscardTheCurrentMarkTo', 'Add or discard the current mark to place another')
    : hinted || displayedAnnotations.length > 0
      ? undefined
      : activeTool === 'comment'
        ? t('styleSystem.ui.hoverToHighlightAnElementThenClick', 'Hover to highlight an element, then click to mark it')
        : activeTool === 'mark'
          ? t('styleSystem.ui.dragABoxOverWhatYouMean', 'Drag a box over what you mean')
          : activeTool === 'draw'
            ? t('styleSystem.ui.drawOverWhatYouMean', 'Draw over what you mean')
            : undefined;

  const annotationMarks = (
    <>
      {displayedAnnotations.map((annotation) => {
        const { x: dx, y: dy } = shift(annotation.scroll);
        if (annotation.stroke !== undefined)
          return (
            <div
              key={annotation.ordinal}
              data-author-stroke={annotation.ordinal}
              className="pointer-events-none absolute inset-0"
              style={{ transform: `translate(${String(dx)}px, ${String(dy)}px)` }}
            >
              {strokeLine(annotation.stroke)}
              {badge(annotation.ordinal, percent(annotation.stroke[0]!.x), percent(annotation.stroke[0]!.y))}
            </div>
          );
        if (annotation.mode === 'point' || annotation.rect === undefined)
          // A dot marks the exact point; the number sits just above it so the marked label stays readable.
          return (
            <span key={annotation.ordinal} data-author-point={annotation.ordinal} className="contents">
              <span
                className="pointer-events-none absolute z-10 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-po-panel bg-po-magenta"
                style={{ left: along(annotation.point.x, dx), top: along(annotation.point.y, dy) }}
              />
              {badge(annotation.ordinal, along(annotation.point.x, dx), along(annotation.point.y, dy - 18))}
            </span>
          );
        return (
          <span key={annotation.ordinal} data-author-region={annotation.ordinal} className="contents">
            <span
              className="pointer-events-none absolute border-2 border-po-magenta shadow-[0_0_0_1px_var(--po-panel)]"
              style={{
                left: along(annotation.rect.x, dx),
                top: along(annotation.rect.y, dy),
                width: percent(annotation.rect.width),
                height: percent(annotation.rect.height),
              }}
            />
            {badge(annotation.ordinal, along(annotation.rect.x, dx), along(annotation.rect.y, dy))}
          </span>
        );
      })}
      {pendingMark === undefined ? null : (
        <span data-testid="style-system-pending-mark" className="contents">
          {pendingMark.stroke !== undefined ? (
            <span
              className="pointer-events-none absolute inset-0"
              style={{ transform: `translate(${String(pendingShift.x)}px, ${String(pendingShift.y)}px)` }}
            >
              {strokeLine(pendingMark.stroke)}
            </span>
          ) : pendingMark.rect !== undefined ? (
            <span
              className="pointer-events-none absolute border-2 border-po-magenta shadow-[0_0_0_1px_var(--po-panel)]"
              style={{
                left: along(pendingMark.rect.x, pendingShift.x),
                top: along(pendingMark.rect.y, pendingShift.y),
                width: percent(pendingMark.rect.width),
                height: percent(pendingMark.rect.height),
              }}
            />
          ) : (
            <span
              className="pointer-events-none absolute z-10 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-po-panel bg-po-magenta"
              style={{
                left: along(pendingMark.point.x, pendingShift.x),
                top: along(pendingMark.point.y, pendingShift.y),
              }}
            />
          )}
          {pendingMark.box === undefined ? null : (
            <span
              data-testid="style-system-captured-element"
              className="pointer-events-none absolute border border-dashed border-po-magenta/80"
              style={boxStyle(pendingMark.box, pendingShift)}
            />
          )}
          {pendingMark.capturing ? (
            <span
              role="status"
              className="pointer-events-none absolute z-20 rounded-full border border-po-border bg-po-panel px-2 py-0.5 text-sm text-po-dim motion-safe:animate-pulse"
              style={{
                left: `clamp(0px, ${along(pendingMark.point.x, 8)}, calc(100% - 7rem))`,
                top: `clamp(0px, ${along(pendingMark.point.y, 12)}, calc(100% - 2rem))`,
              }}
            >
              {t('styleSystem.ui.capturing', 'Capturing…')}
            </span>
          ) : pendingMark.label !== undefined && pendingMark.box !== undefined ? (
            <span className={MARK_CHIP} style={chipStyle(pendingMark.box, pendingShift)}>
              {pendingMark.label}
            </span>
          ) : null}
        </span>
      )}
      {hover === undefined || pendingMark !== undefined ? null : (
        <span data-testid="style-system-hover-element" className="contents">
          <span
            className="pointer-events-none absolute border border-dashed border-po-magenta shadow-[0_0_0_1px_var(--po-panel)]"
            style={boxStyle(hover.box, { x: 0, y: 0 })}
          />
          <span className={MARK_CHIP} style={chipStyle(hover.box, { x: 0, y: 0 })}>
            {hover.label}
          </span>
        </span>
      )}
      {stroke.length < 2 ? null : strokeLine(stroke, 'style-system-author-stroke-selection')}
      {annotationRect === undefined ? null : (
        <span
          className="pointer-events-none absolute border-2 border-po-magenta"
          style={{
            left: percent(annotationRect.x),
            top: percent(annotationRect.y),
            width: percent(annotationRect.width),
            height: percent(annotationRect.height),
          }}
        />
      )}
      {liveMarking &&
      markHint !== undefined &&
      hover === undefined &&
      (pendingCandidate || pendingMark === undefined) &&
      annotationStart === undefined ? (
        <span className="pointer-events-none absolute left-1/2 top-2 z-20 -translate-x-1/2 whitespace-nowrap rounded-full border border-po-edge-magenta bg-po-panel px-3 py-1 text-sm text-po-text">
          {markHint}
        </span>
      ) : null}
    </>
  );

  const exportImage = () => void image().then((result) => result && imageDownload(result.data, result.storyExport));
  const chooseTheme = (next: string): void => {
    setTheme(next);
    chrome?.onThemeChange?.(next);
  };

  return (
    <section
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-1 flex-col',
        chrome !== undefined ? 'bg-po-bg text-po-text' : contextual ? 'gap-2 px-3 py-2' : 'gap-3 p-3',
      )}
      data-testid="style-system-preview-panel"
    >
      {chrome !== undefined ? (
        // One row: the browser's controls, the theme, a quiet status, then Refresh and More.
        <div className="flex min-w-0 flex-wrap items-center gap-2 border-b border-po-border px-4 py-2">
          {chrome.toolbarStart}
          <Tabs value={theme} onValueChange={chooseTheme}>
            <TabsList aria-label={t('styleSystem.ui.previewTheme', 'Preview theme')}>
              <TabsTrigger value="" className="min-h-11 [@media(pointer:fine)]:min-h-8">
                {t('styleSystem.ui.default', 'Default')}
              </TabsTrigger>
              {PREVIEW_THEMES.map((entry) => (
                <TabsTrigger
                  key={entry.name}
                  value={entry.name}
                  title={
                    entry.name === 'po-one-light'
                      ? t('styleSystem.ui.bloomLight', 'Po Gumlight (light)')
                      : t('styleSystem.ui.nordDark', 'Po Bushnight (dark)')
                  }
                  className="min-h-11 [@media(pointer:fine)]:min-h-8"
                >
                  {entry.name === 'po-one-light'
                    ? t('styleSystem.ui.light', 'Light')
                    : t('styleSystem.ui.dark', 'Dark')}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <output
            aria-live="polite"
            role={failure !== undefined && !sourceDirty ? 'alert' : undefined}
            title={
              sourceDirty
                ? t(
                    'styleSystem.ui.saveChangesToPreviewPreviewUsesSaved',
                    'Save changes to preview. Preview uses saved source.',
                  )
                : status
            }
            className={cn(
              // A floor, so a narrow pane wraps the status to its own row instead of clipping it to "Bu...".
              'min-w-24 flex-1 truncate text-sm text-po-dim',
              sourceDirty ? 'text-po-magenta' : failure !== undefined && 'text-po-red',
            )}
          >
            {sourceDirty
              ? t(
                  'styleSystem.ui.saveChangesToPreviewPreviewUsesSaved',
                  'Save changes to preview. Preview uses saved source.',
                )
              : status}
          </output>
          {previewVisible && !sourceDirty ? <ShowDetails detail={failure?.detail} /> : null}
          {chrome.statusEnd}
          {/* Refresh and More travel together, so More never wraps alone to the far edge. */}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Button
              size="icon-md"
              variant="ghost"
              className="min-h-11 min-w-11 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8"
              aria-label={
                previewVisible
                  ? t('styleSystem.ui.refreshPreview', 'Refresh preview')
                  : t('styleSystem.ui.buildPreview', 'Build preview')
              }
              title={
                previewVisible
                  ? t('styleSystem.ui.refreshPreview', 'Refresh preview')
                  : t('styleSystem.ui.buildPreview', 'Build preview')
              }
              disabled={buildDisabled}
              onClick={() => void rebuild()}
            >
              <RefreshIcon className={cn('size-4', working && 'motion-safe:animate-spin')} />
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="icon-md"
                  variant="ghost"
                  className="min-h-11 min-w-11 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8"
                  aria-label={t('styleSystem.ui.morePreviewActions', 'More preview actions')}
                  title={t('styleSystem.ui.morePreviewActions', 'More preview actions')}
                >
                  <KebabIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem className={MENU_ROW} disabled={!previewVisible || working} onSelect={exportImage}>
                  {t('styleSystem.ui.exportPNG', 'Export PNG')}
                </DropdownMenuItem>
                {/* A host footer (Author) owns marking; only the bare tab keeps the frozen-image flow. */}
                {onAnnotationCandidate === undefined && chrome.footer === undefined ? (
                  <DropdownMenuItem
                    className={MENU_ROW}
                    disabled={!previewVisible || working}
                    onSelect={() => void prepareAnnotation()}
                  >
                    {t('styleSystem.ui.prepareAnnotation', 'Prepare annotation')}
                  </DropdownMenuItem>
                ) : null}
                {chrome.moreActions.map((action) => (
                  <DropdownMenuItem key={action.label} className={MENU_ROW} onSelect={action.onSelect}>
                    {action.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      ) : contextual ? (
        // One quiet row: the host already names the file, so the story itself gets the space.
        <header
          className="flex min-w-0 items-center gap-2 text-sm text-po-dim"
          title={`${storyPath || sourcePath}${appPath === '' ? '' : ` · ${appPath}`}`}
        >
          <span className="sr-only">
            {t('styleSystem.ui.story', 'Story')} {storyPath || sourcePath}
            {t('styleSystem.ui.project', ', project')} {appPath || t('styleSystem.ui.resolving', 'resolving')}
          </span>
          {liveMarking && preview !== undefined ? (
            <span className="shrink-0 rounded-full border border-po-edge-green bg-po-tint-green px-2 py-0.5 text-sm font-medium text-po-green">
              {t('styleSystem.ui.live', 'Live')}
            </span>
          ) : null}
          {multipleExports ? (
            <select
              className="min-h-11 min-w-0 max-w-48 truncate rounded border border-po-border-soft bg-po-deep px-2 text-sm text-po-text [@media(pointer:fine)]:min-h-8"
              value={storyExport}
              aria-label={t('styleSystem.ui.storyExport', 'Story export')}
              onChange={(event) => {
                setStoryExport(event.target.value);
                builtRequestRef.current = undefined;
                setBuiltRequest(undefined);
                setAnnotationImage(undefined);
                setAnnotationRect(undefined);
              }}
            >
              {storyExports.map((entry) => (
                <option key={entry.exportName} value={entry.exportName}>
                  {entry.label ?? entry.exportName}
                </option>
              ))}
            </select>
          ) : null}
          <output
            aria-live="polite"
            role={failure !== undefined && !sourceDirty ? 'alert' : undefined}
            className={cn(
              'min-w-0 flex-1 truncate',
              sourceDirty ? 'text-po-magenta' : failure !== undefined && 'text-po-red',
            )}
          >
            {sourceDirty
              ? t(
                  'styleSystem.ui.saveChangesToPreviewPreviewUsesSaved',
                  'Save changes to preview. Preview uses saved source.',
                )
              : status}
          </output>
          {previewVisible && !sourceDirty ? <ShowDetails detail={failure?.detail} className="shrink-0" /> : null}
          <select
            className="min-h-11 min-w-0 max-w-40 truncate rounded border border-po-border-soft bg-po-deep px-2 text-sm text-po-text [@media(pointer:fine)]:min-h-8"
            value={theme}
            aria-label={t('styleSystem.ui.previewTheme', 'Preview theme')}
            onChange={(event) => chooseTheme(event.target.value)}
          >
            <option value="">{t('styleSystem.ui.projectTheme', 'Project theme')}</option>
            {PREVIEW_THEMES.map((entry) => (
              <option key={entry.name} value={entry.name}>
                {entry.name === 'po-one-light'
                  ? t('styleSystem.ui.bloomLight', 'Po Gumlight (light)')
                  : t('styleSystem.ui.nordDark', 'Po Bushnight (dark)')}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            variant="ghost"
            className="min-h-11 shrink-0 [@media(pointer:fine)]:min-h-8"
            disabled={buildDisabled}
            onClick={() => void rebuild()}
          >
            {previewVisible ? t('styleSystem.ui.refresh', 'Refresh') : t('styleSystem.ui.build', 'Build')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                className="min-h-11 min-w-11 shrink-0 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8"
                aria-label={t('styleSystem.ui.morePreviewActions', 'More preview actions')}
              >
                <KebabIcon className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem className={MENU_ROW} disabled={!previewVisible || working} onSelect={exportImage}>
                {t('styleSystem.ui.exportPNG', 'Export PNG')}
              </DropdownMenuItem>
              {onAnnotationCandidate === undefined ? (
                <DropdownMenuItem
                  className={MENU_ROW}
                  disabled={!previewVisible || working}
                  onSelect={() => void prepareAnnotation()}
                >
                  {t('styleSystem.ui.prepareAnnotation', 'Prepare annotation')}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </header>
      ) : (
        <header className="grid gap-2 md:grid-cols-3">
          <label className="grid gap-1 text-base font-medium text-po-dim">
            {t('styleSystem.ui.projectPath', 'Project path')}
            <input
              className="rounded border border-po-border bg-po-bg px-2 py-1 text-po-text"
              value={appPath}
              onChange={(event) => setAppPath(event.target.value)}
            />
          </label>
          <label className="grid gap-1 text-base font-medium text-po-dim">
            {t('styleSystem.ui.storyFile', 'Story file')}
            <input
              className="rounded border border-po-border bg-po-bg px-2 py-1 text-po-text"
              placeholder="packages/ui/Button.stories.tsx" // no-untranslated-jsx: ignore - example file path
              value={storyPath}
              onChange={(event) => {
                setStoryPath(event.target.value);
                setStoryExports(undefined);
              }}
            />
          </label>
          <label className="grid gap-1 text-base font-medium text-po-dim">
            {t('styleSystem.ui.storyExport', 'Story export')}
            {storyExports === undefined ? (
              <input
                className="rounded border border-po-border bg-po-bg px-2 py-1 text-po-text"
                value={storyExport}
                onChange={(event) => setStoryExport(event.target.value)}
              />
            ) : (
              <select
                className="rounded border border-po-border bg-po-bg px-2 py-1 text-po-text"
                value={storyExport}
                onChange={(event) => setStoryExport(event.target.value)}
              >
                <option value="">{t('styleSystem.ui.chooseAnExport', 'Choose an export')}</option>
                {storyExports.map((entry) => (
                  <option key={entry.exportName} value={entry.exportName}>
                    {entry.label ?? entry.exportName}
                  </option>
                ))}
              </select>
            )}
          </label>
        </header>
      )}
      {chrome !== undefined || contextual ? null : (
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={buildDisabled} onClick={() => void rebuild()}>
            {previewVisible
              ? t('styleSystem.ui.refreshPreview', 'Refresh preview')
              : t('styleSystem.ui.buildPreview', 'Build preview')}
          </Button>
          <Button variant="outline" disabled={!previewVisible || working} onClick={exportImage}>
            {t('styleSystem.ui.exportPNG', 'Export PNG')}
          </Button>
          {onAnnotationCandidate === undefined ? (
            <Button variant="outline" disabled={!previewVisible || working} onClick={() => void prepareAnnotation()}>
              {t('styleSystem.ui.prepareAnnotation', 'Prepare annotation')}
            </Button>
          ) : null}
          <label className="flex items-center gap-1 text-base font-medium text-po-dim">
            {t('styleSystem.ui.theme', 'Theme')}
            <select
              className="rounded border border-po-border bg-po-bg px-2 py-1 text-po-text"
              value={theme}
              onChange={(event) => chooseTheme(event.target.value)}
            >
              <option value="">{t('styleSystem.ui.projectDefault', 'Project default')}</option>
              {PREVIEW_THEMES.map((entry) => (
                <option key={entry.name} value={entry.name}>
                  {entry.name === 'po-one-light'
                    ? t('styleSystem.ui.bloomLight', 'Po Gumlight (light)')
                    : t('styleSystem.ui.nordDark', 'Po Bushnight (dark)')}
                </option>
              ))}
            </select>
          </label>
          <output className="text-sm text-po-dim" aria-live="polite">
            {status}
          </output>
          {previewVisible ? <ShowDetails detail={failure?.detail} /> : null}
        </div>
      )}
      {sourceDirty && chrome === undefined && !contextual ? (
        <p data-testid="style-system-preview-dirty" className="text-sm text-po-magenta">
          {t(
            'styleSystem.ui.saveChangesToPreviewPreviewUsesSaved',
            'Save changes to preview. Preview uses saved source.',
          )}
        </p>
      ) : null}
      <div className={chrome === undefined ? 'contents' : 'flex min-h-0 flex-1 gap-3 px-4 py-3 max-md:flex-col'}>
        <div className={chrome === undefined ? 'contents' : 'flex min-h-0 min-w-0 flex-1 flex-col gap-2'}>
          {!previewVisible ? (
            failure !== undefined && !working ? (
              // Only a failed read or build leaves no preview; Try again repeats that step.
              <EmptyState
                size="panel"
                tone="error"
                title={failure.message}
                action={
                  failure.step === 'read'
                    ? {
                        label: t('styleSystem.ui.tryAgain', 'Try again'),
                        onAction: () => setMetadataAttempt((attempt) => attempt + 1),
                        disabled: sessionId === null || sourceDirty,
                      }
                    : {
                        label: t('styleSystem.ui.tryAgain', 'Try again'),
                        onAction: () => void rebuild(),
                        disabled: buildDisabled,
                      }
                }
              >
                <ShowDetails detail={failure.detail} />
              </EmptyState>
            ) : working || (contextual && storyExports === undefined && sessionId !== null) ? (
              <LoadingState
                className="min-h-48 flex-1"
                label={
                  working
                    ? t('styleSystem.ui.buildingPreviewText', 'Building preview')
                    : t('styleSystem.ui.readingTheStory', 'Reading the story')
                }
              />
            ) : (
              <div className="grid min-h-48 place-items-center rounded border border-dashed border-po-border text-sm text-po-dim">
                {t('styleSystem.ui.noPreviewBuilt', 'No preview built.')}
              </div>
            )
          ) : liveMarking && preview !== undefined ? (
            // White is the browser's own page canvas, not Po chrome: an unthemed story renders on it as in a real tab.
            <div
              className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded border border-po-border bg-white"
              data-testid="style-system-live-preview"
            >
              <iframe
                key={preview.handle}
                ref={iframeRef}
                title={t('styleSystem.ui.storyPreviewTitle', '{story} story preview', { story: preview.storyExport })}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                srcDoc={isolatedPreviewHtml(preview.html, { inspectBridge: htmlInspectBridgeScript() })}
                className="min-h-0 w-full flex-1 bg-white"
              />
              {liveOverlayActive ? (
                <div
                  className={cn(
                    'absolute inset-0',
                    pendingMark?.capturing === true
                      ? 'cursor-progress'
                      : pendingCandidate
                        ? 'cursor-default'
                        : 'cursor-crosshair',
                  )}
                  aria-busy={pendingMark?.capturing === true}
                  style={{ touchAction: 'none' }}
                  aria-label={
                    activeTool === 'comment'
                      ? t(
                          'styleSystem.ui.clickToPlaceAnAnnotationPointOn',
                          'Click to place an annotation point on the live story',
                        )
                      : activeTool === 'draw'
                        ? t(
                            'styleSystem.ui.drawAFeedbackLocationMarkOnThe',
                            'Draw a feedback location mark on the live story',
                          )
                        : t('styleSystem.ui.dragToMarkARegionOfThe', 'Drag to mark a region of the live story')
                  }
                  data-testid="style-system-author-annotation-overlay"
                  {...annotationPointerHandlers}
                >
                  {annotationMarks}
                </div>
              ) : (
                <div className="pointer-events-none absolute inset-0">{annotationMarks}</div>
              )}
            </div>
          ) : authorAnnotationActive && annotationImage !== undefined ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded border border-po-border bg-po-deep">
              <div
                className="flex items-center gap-2 p-2"
                role="group"
                aria-label={t('styleSystem.ui.previewZoom', 'Preview zoom')}
              >
                <Button
                  variant="outline"
                  className="min-h-11 min-w-11 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8"
                  aria-label={t('styleSystem.ui.zoomOut', 'Zoom out')}
                  onClick={() => setZoom((value) => Math.max(1, value / 1.5))}
                >
                  −
                </Button>
                <output className="text-sm text-po-dim">{Math.round(zoom * 100)}%</output>
                <Button
                  variant="outline"
                  className="min-h-11 min-w-11 [@media(pointer:fine)]:min-h-8 [@media(pointer:fine)]:min-w-8"
                  aria-label={t('styleSystem.ui.zoomIn', 'Zoom in')}
                  onClick={() => setZoom((value) => Math.min(8, value * 1.5))}
                >
                  +
                </Button>
                <Button
                  variant="outline"
                  className="min-h-11 [@media(pointer:fine)]:min-h-8"
                  aria-label={t('styleSystem.ui.fitPreview', 'Fit preview')}
                  onClick={() => setZoom(1)}
                >
                  {t('styleSystem.ui.fit', 'Fit')}
                </Button>
              </div>
              <div ref={imageScroll} className="min-h-0 flex-1 overflow-auto">
                <div
                  className="relative mx-auto w-fit max-w-full overflow-hidden"
                  style={{ zoom, touchAction: 'none' }}
                  aria-label={
                    activeTool === 'comment'
                      ? t('styleSystem.ui.clickToPlaceAnAnnotationPoint', 'Click to place an annotation point')
                      : activeTool === 'draw'
                        ? t('styleSystem.ui.drawAFeedbackLocationMark', 'Draw a feedback location mark')
                        : activeTool === 'pan'
                          ? t('styleSystem.ui.dragToPanPreview', 'Drag to pan preview')
                          : t('styleSystem.ui.dragToMarkAnAnnotationRegion', 'Drag to mark an annotation region')
                  }
                  data-testid="style-system-author-annotation-overlay"
                  {...annotationPointerHandlers}
                >
                  <img
                    className="block max-h-full max-w-full select-none"
                    src={`data:${annotationImage.mimeType};base64,${annotationImage.data}`}
                    alt={t(
                      'styleSystem.ui.frozenSourceBackedStoryRenderForAuthor',
                      'Frozen source-backed story render for Author annotation',
                    )}
                    draggable={false}
                  />
                  {annotationMarks}
                </div>
              </div>
            </div>
          ) : snapshotImage !== undefined ? (
            // A still frame at its rendered size on a neutral backdrop: phone-sized stories stay phone-sized.
            <figure className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-auto rounded border border-po-border-soft bg-po-deep p-3">
              <figcaption
                className="self-start rounded-full border border-po-border px-2 py-0.5 text-sm text-po-dim"
                title={t(
                  'styleSystem.ui.thisProjectRendersThroughASnapshotSo',
                  'This project renders through a snapshot, so the story is a still image. It does not respond to clicks.',
                )}
              >
                {t('styleSystem.ui.snapshotNotInteractive', 'Snapshot, not interactive')}
              </figcaption>
              <img
                className="block h-auto max-w-full"
                style={{ width: snapshotImage.width }}
                src={`data:${snapshotImage.mimeType};base64,${snapshotImage.data}`}
                alt={t('styleSystem.ui.storySnapshotTitle', '{story} story snapshot', {
                  story: snapshotImage.storyExport,
                })}
              />
            </figure>
          ) : preview !== undefined ? (
            // White is the browser's page canvas, as above.
            <iframe
              key={preview.handle}
              title={t('styleSystem.ui.storyPreviewTitle', '{story} story preview', { story: preview.storyExport })}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={isolatedPreviewHtml(preview.html)}
              className="min-h-0 flex-1 rounded border border-po-border bg-white"
            />
          ) : null}
          {annotationImage === undefined ||
          onAnnotationCandidate !== undefined ||
          chrome?.footer !== undefined ? null : (
            <div className="grid gap-2">
              <div
                className="relative max-h-80 w-fit max-w-full touch-none overflow-hidden rounded border border-po-border"
                aria-label={t('styleSystem.ui.dragToMarkAnAnnotationRegion', 'Drag to mark an annotation region')}
                onPointerDown={(event) => {
                  event.currentTarget.setPointerCapture(event.pointerId);
                  const start = point(event);
                  setAnnotationStart(start);
                  setAnnotationRect({ ...start, width: 0, height: 0 });
                }}
                onPointerMove={updateAnnotation}
                onPointerUp={(event) => {
                  updateAnnotation(event);
                  setAnnotationStart(undefined);
                }}
              >
                <img
                  className="block max-h-80 max-w-full select-none"
                  src={`data:${annotationImage.mimeType};base64,${annotationImage.data}`}
                  alt={t(
                    'styleSystem.ui.freshSourceBackedStoryRenderForAnnotation',
                    'Fresh source-backed story render for annotation',
                  )}
                  draggable={false}
                />
                {annotationRect === undefined ? null : (
                  <div
                    className="pointer-events-none absolute border-2 border-po-magenta"
                    style={{
                      left: `${String(annotationRect.x * 100)}%`,
                      top: `${String(annotationRect.y * 100)}%`,
                      width: `${String(annotationRect.width * 100)}%`,
                      height: `${String(annotationRect.height * 100)}%`,
                    }}
                  />
                )}
              </div>
              <p className="text-sm text-po-dim">
                {t(
                  'styleSystem.ui.thisImageIsRebuiltFromSourceAnd',
                  'This image is rebuilt from source and does not preserve transient iframe interactions.',
                )}
              </p>
            </div>
          )}
        </div>
      </div>
      {/* A host footer (the Author button) needs no preview; the built-in form sends one, so it waits. */}
      {chrome !== undefined && (chrome.footer !== undefined || previewVisible)
        ? (chrome.footer ?? (
            <form
              className="flex items-center gap-2 border-t border-po-border px-4 py-2"
              onSubmit={(event) => {
                event.preventDefault();
                void sendFeedback();
              }}
            >
              <Input
                aria-label={t('styleSystem.ui.designFeedback', 'Design feedback')}
                className="min-h-11 min-w-0 flex-1 [@media(pointer:fine)]:min-h-8"
                placeholder={t('styleSystem.ui.tellPoWhatToChangeInThis', 'Tell Po what to change in this story')}
                value={feedback}
                onChange={(event) => setFeedback(event.target.value)}
              />
              <Button
                type="submit"
                size="sm"
                variant="primary"
                className="min-h-11 [@media(pointer:fine)]:min-h-8"
                disabled={working || submitCapture === undefined || feedback.trim() === ''}
              >
                {t('styleSystem.ui.sendToPo', 'Send to Po')}
              </Button>
            </form>
          ))
        : null}
      {chrome !== undefined || !previewVisible || onAnnotationCandidate !== undefined ? null : (
        <div className="flex gap-2">
          <label className="grid min-w-0 flex-1 gap-1 text-base font-medium text-po-dim">
            {t('styleSystem.ui.designFeedbackForPo', 'Design feedback for Po')}
            <textarea
              className="min-h-20 rounded border border-po-border bg-po-bg px-2 py-1 text-po-text"
              value={feedback}
              onChange={(event) => setFeedback(event.target.value)}
            />
          </label>
          <Button
            className="self-end"
            variant="outline"
            disabled={working || submitCapture === undefined || feedback.trim() === '' || annotationImage === undefined}
            onClick={() => void sendFeedback()}
          >
            {t('styleSystem.ui.sendToPo', 'Send to Po')}
          </Button>
        </div>
      )}
    </section>
  );
}
