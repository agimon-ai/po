import { t, useT } from '@agimon-ai/po-core/native';
import type { StoryPreviewInspectHandle, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CloseIcon,
  CopyButton,
  DownloadIcon,
  EditIcon,
  fontOf,
  ImageIcon,
  Input,
  KebabIcon,
  Label,
  ListRow,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Spinner,
  Textarea,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Image, Share, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PREVIEW_THEMES } from '../../../../../constants/previewThemes';
import type {
  BuildStoryPreviewView,
  ExportStoryPreviewImageView,
  StoryPreviewSeed,
} from '../../../../../types/previewApi';
import { buildPreview, disposePreview, exportPreviewImage, storyMetadata } from '../_lib/previewApi.native';
import {
  isolatedPreviewHtml,
  normalizedAnnotationRect,
  type PreviewAnnotationRect,
  type PreviewPoint,
} from '../_lib/previewFrame';
import { ShowDetails } from './ShowDetails.native';

type Tool = 'pan' | 'region' | 'point' | 'draw';
type LiveFrame = Awaited<ReturnType<StoryPreviewInspectHandle['capture']>>;
interface Size {
  width: number;
  height: number;
}

interface Mark {
  ordinal: number;
  kind: 'Region' | 'Point' | 'Draw';
  point: PreviewPoint;
  rect?: PreviewAnnotationRect;
  stroke?: readonly PreviewPoint[];
  /** Read from the live story at mark time. Untrusted page evidence for the agent, never authority. */
  element?: { selector: string; tag: string };
  quote?: string;
  scroll?: { x: number; y: number };
  /** The exact live frame this mark was made on. Each live mark keeps its own. */
  frame?: LiveFrame;
}

type GestureEvent = { nativeEvent: { locationX: number; locationY: number } };

const TOOLS: readonly { value: Tool; label: string }[] = [
  {
    value: 'pan',
    get label() {
      return t('styleSystem.ui.pan', 'Pan');
    },
  },
  {
    value: 'region',
    get label() {
      return t('styleSystem.ui.region', 'Region');
    },
  },
  {
    value: 'point',
    get label() {
      return t('styleSystem.ui.point', 'Point');
    },
  },
  {
    value: 'draw',
    get label() {
      return t('styleSystem.ui.draw', 'Draw');
    },
  },
];
const THEME_OPTIONS = [
  {
    value: '',
    get label() {
      return t('styleSystem.ui.default', 'Default');
    },
  },
  ...PREVIEW_THEMES.map(({ name }) => ({
    value: name,
    get label() {
      return name === 'po-one-light' ? t('styleSystem.ui.light', 'Light') : t('styleSystem.ui.dark', 'Dark');
    },
  })),
];
const MAX_STROKE_POINTS = 128;
const DOT = 4;

/**
 * The browser's frame around the panel on the phone: the picker card leads the screen, its actions
 * join the More sheet, and its notices sit beside the build status. The browser also owns the theme.
 * Without it the panel keeps its own story fields and theme choice for Author and the preview tab.
 */
export interface StoryPreviewChrome {
  header: ReactNode;
  theme: string;
  moreActions: readonly {
    label: string;
    onPress: () => void;
    icon?: ReactNode;
  }[];
  statusEnd?: ReactNode;
  /** Replaces the mark tools and composer: marking then lives in Author, as on web. */
  footer?: ReactNode;
}

function percent(value: number): `${number}%` {
  return `${value * 100}%`;
}

/**
 * Where a `contain`-fitted image sits inside its frame. Marks are measured against this box, not
 * the frame, so letterboxing above, below, or beside the image never skews their coordinates.
 */
export function containedImageRect(frame: Size, image: Size): Size & { left: number; top: number } {
  if (frame.width <= 0 || frame.height <= 0 || image.width <= 0 || image.height <= 0)
    return { left: 0, top: 0, width: 0, height: 0 };
  const scale = Math.min(frame.width / image.width, frame.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  return {
    left: (frame.width - width) / 2,
    top: (frame.height - height) / 2,
    width,
    height,
  };
}

/** The element a live mark landed on, by tag and quoted text, for its chip. */
export function markLabel(mark: Pick<Mark, 'ordinal' | 'kind' | 'element' | 'quote'>): string {
  const head = `${mark.ordinal} ${mark.kind}`;
  if (mark.element === undefined) return head;
  const quote = mark.quote?.trim() ?? '';
  const detail =
    quote === ''
      ? mark.element.selector.split(' > ').slice(-1).join('')
      : `“${quote.length > 24 ? `${quote.slice(0, 23)}…` : quote}”`;
  return `${head} <${mark.element.tag}> ${detail}`;
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

function describeMark(mark: Mark): string {
  const at = `x=${mark.point.x.toFixed(3)}, y=${mark.point.y.toFixed(3)}`;
  const box = (rect: PreviewAnnotationRect) =>
    `x=${rect.x.toFixed(3)}, y=${rect.y.toFixed(3)}, width=${rect.width.toFixed(3)}, height=${rect.height.toFixed(3)}`;
  const head =
    mark.kind === 'Point'
      ? `Mark ${mark.ordinal}: point at ${at}`
      : mark.kind === 'Region'
        ? `Mark ${mark.ordinal}: region ${box(mark.rect!)}`
        : `Mark ${mark.ordinal}: drawn around ${box(mark.rect!)}`;
  return [
    head,
    ...(mark.element ? [`  Element: ${mark.element.selector} (${mark.element.tag})`] : []),
    ...(mark.quote ? [`  Text: ${JSON.stringify(mark.quote)}`] : []),
    ...(mark.scroll ? [`  Scroll: x=${Math.round(mark.scroll.x)}, y=${Math.round(mark.scroll.y)}`] : []),
  ].join('\n');
}

/** Package-owned source builds, rendered inside the host's genuine isolated HTML adapter. */
export function StoryPreviewPanel(
  props: WebPluginSlotProps & {
    seed?: StoryPreviewSeed;
    source?: StoryPreviewSeed['source'];
    chrome?: StoryPreviewChrome;
  },
) {
  const t = useT();
  const { chrome } = props;
  const source = props.source ?? props.seed?.source;
  const [appPath, setAppPath] = useState(props.seed?.appPath ?? source?.preview?.appPath ?? '');
  const [storyPath, setStoryPath] = useState(source?.path ?? props.seed?.storyPath ?? '');
  const [storyExport, setStoryExport] = useState(
    props.seed?.storyExport ?? source?.preview?.storyExport ?? 'Playground',
  );
  const [ownTheme, setOwnTheme] = useState('');
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<BuildStoryPreviewView>();
  const [image, setImage] = useState<ExportStoryPreviewImageView>();
  const [status, setStatus] = useState(
    t('styleSystem.ui.chooseAnExactStoryFileAndExport', 'Choose an exact story file and export.'),
  );
  const [working, setWorking] = useState(false);
  // A real failure, shown in red with its raw text behind Show details. `retry` names what Try again repeats.
  const [failure, setFailure] = useState<{ message: string; detail?: string; retry?: 'build' | 'image' }>();
  const [feedback, setFeedback] = useState('');
  const [tool, setTool] = useState<Tool>('pan');
  const [marks, setMarks] = useState<readonly Mark[]>([]);
  const committedMarks = useMemo(
    () =>
      marks.map((mark) => (
        <View key={mark.ordinal} pointerEvents="none" style={StyleSheet.absoluteFill}>
          {mark.kind === 'Region' && mark.rect ? (
            <View
              style={[
                styles.region,
                {
                  left: percent(mark.rect.x),
                  top: percent(mark.rect.y),
                  width: percent(mark.rect.width),
                  height: percent(mark.rect.height),
                },
              ]}
            />
          ) : null}
          {(mark.stroke ?? []).map((point, index) => (
            <View key={index} style={[styles.dot, { left: percent(point.x), top: percent(point.y) }]} />
          ))}
          <Text style={[styles.badge, { left: percent(mark.point.x), top: percent(mark.point.y) }]}>
            {mark.ordinal}
          </Text>
        </View>
      )),
    [marks],
  );
  const [draft, setDraft] = useState<{
    rect?: PreviewAnnotationRect;
    stroke: readonly PreviewPoint[];
  }>();
  const [moreOpen, setMoreOpen] = useState(false);
  // The host's handle into the live WebView, present only while it is loaded and visible.
  const [inspectHandle, setInspectHandle] = useState<StoryPreviewInspectHandle>();
  const [frameSize, setFrameSize] = useState<Size>();
  const liveAbort = useRef<AbortController | undefined>(undefined);
  const gestureStart = useRef<PreviewPoint | undefined>(undefined);
  const imageBounds = useRef({ width: 1, height: 1 });
  const generation = useRef(0);
  const builtProject = useRef('');
  const previewTheme = chrome?.theme ?? ownTheme;
  const snapshot = props.seed?.snapshot ?? source?.preview?.snapshot ?? false;
  const dirty = source?.hasUnsavedChanges === true;
  const sessionId = props.sessionId;
  useEffect(() => {
    setAppPath(props.seed?.appPath ?? source?.preview?.appPath ?? '');
    setStoryPath(source?.path ?? props.seed?.storyPath ?? '');
    setStoryExport(props.seed?.storyExport ?? source?.preview?.storyExport ?? 'Playground');
  }, [
    sessionId,
    props.seed?.appPath,
    props.seed?.storyPath,
    props.seed?.storyExport,
    source?.path,
    source?.preview?.appPath,
    source?.preview?.storyExport,
  ]);
  /** Provenance for an image of the story, so Po edits its source and never the preview. */
  const captureContext = (id: string, story: { storyPath: string; storyExport: string; sourceSha256: string }) => ({
    kind: 'author-capture',
    source: 'style-system',
    id,
    label: `${story.storyPath}#${story.storyExport}`,
    content: `Project: ${builtProject.current}\nStory: ${story.storyPath}#${story.storyExport}\nStory source sha256: ${story.sourceSha256}`,
  });
  const imageContext = image === undefined ? undefined : captureContext(image.captureId, image);
  useEffect(() => {
    generation.current += 1;
    setPreview(undefined);
    setImage(undefined);
    setInspectHandle(undefined);
    setFailure(undefined);
    setMarks([]);
    setTool('pan');
    setWorking(false);
    if (sessionId === null || storyPath.trim() === '' || dirty) return;
    let current = true;
    let handle: string | undefined;
    const run = async () => {
      setWorking(true);
      setStatus(t('styleSystem.ui.loadingStoryMetadata', 'Loading story metadata…'));
      let step: 'read' | 'build' = 'read';
      try {
        const metadata = await storyMetadata(sessionId, {
          storyPath,
          ...(appPath === '' ? {} : { appPath }),
        });
        if (!current) return;
        if (!metadata.ok) {
          setFailure({ message: metadata.error, detail: metadata.detail, retry: 'build' });
          return;
        }
        if (!metadata.metadata.exports.some((entry) => entry.exportName === storyExport)) {
          setFailure({
            message: t(
              'styleSystem.ui.exportUnavailable',
              'Story export "{name}" is no longer available. Choose an export.',
              { name: storyExport },
            ),
            retry: 'build',
          });
          return;
        }
        step = 'build';
        const request = {
          appPath: metadata.metadata.appPath,
          storyPath: metadata.metadata.storyPath,
          storyExport,
          ...(previewTheme === '' ? {} : { theme: previewTheme }),
        };
        builtProject.current = request.appPath;
        setStatus(t('styleSystem.ui.buildingPreview', 'Building preview…'));
        if (snapshot) {
          const result = await exportPreviewImage(sessionId, request);
          if (!current) return;
          if (!result.ok) {
            setFailure({ message: result.error, detail: result.detail, retry: 'build' });
            return;
          }
          setImage(result.image);
        } else {
          const result = await buildPreview(sessionId, request);
          if (!result.ok) {
            if (current) setFailure({ message: result.error, detail: result.detail, retry: 'build' });
            return;
          }
          handle = result.preview.handle;
          if (!current) {
            void disposePreview(sessionId, handle);
            return;
          }
          setPreview(result.preview);
        }
        setStatus(t('styleSystem.ui.builtFromSavedSource', 'Built from saved source'));
      } catch (reason) {
        if (current)
          setFailure({
            message:
              step === 'read'
                ? t('styleSystem.ui.couldNotReadThisStory', "Couldn't read this story.")
                : t('styleSystem.ui.thePreviewDidNotBuild', 'The preview did not build.'),
            detail: errorText(reason),
            retry: 'build',
          });
      } finally {
        if (current) setWorking(false);
      }
    };
    void run();
    return () => {
      current = false;
      generation.current += 1;
      liveAbort.current?.abort();
      liveAbort.current = undefined;
      if (handle !== undefined) void disposePreview(sessionId, handle);
    };
  }, [
    sessionId,
    appPath,
    storyPath,
    storyExport,
    previewTheme,
    revision,
    snapshot,
    dirty,
    source?.revision,
    source?.sourceSha256,
  ]);
  /** Freezes the current source into an image the marks are drawn on, and returns it. */
  const prepareImage = async (): Promise<ExportStoryPreviewImageView | undefined> => {
    if (sessionId === null || working || dirty) return undefined;
    const operation = generation.current;
    setWorking(true);
    setFailure(undefined);
    let step: 'read' | 'image' = 'read';
    try {
      const metadata = await storyMetadata(sessionId, {
        storyPath,
        ...(appPath === '' ? {} : { appPath }),
      });
      if (generation.current !== operation) return undefined;
      if (!metadata.ok) {
        setFailure({ message: metadata.error, detail: metadata.detail, retry: 'image' });
        return undefined;
      }
      step = 'image';
      const result = await exportPreviewImage(sessionId, {
        appPath: metadata.metadata.appPath,
        storyPath,
        storyExport,
        ...(previewTheme === '' ? {} : { theme: previewTheme }),
      });
      if (generation.current !== operation) return undefined;
      if (!result.ok) {
        setFailure({ message: result.error, detail: result.detail, retry: 'image' });
        return undefined;
      }
      builtProject.current = metadata.metadata.appPath;
      setMarks([]);
      setImage(result.image);
      setStatus(t('styleSystem.ui.frozenRenderFromSavedSource', 'Frozen render from saved source'));
      return result.image;
    } catch (reason) {
      if (generation.current === operation)
        setFailure({
          message:
            step === 'read'
              ? t('styleSystem.ui.couldNotReadThisStory', "Couldn't read this story.")
              : t('styleSystem.ui.couldNotExportTheImage', "Couldn't export the image."),
          detail: errorText(reason),
          retry: 'image',
        });
      return undefined;
    } finally {
      if (generation.current === operation) setWorking(false);
    }
  };
  // Marks land on the running story when the host can inspect it; otherwise on a frozen render.
  const live = !snapshot && inspectHandle !== undefined && preview !== undefined && image === undefined;
  const chooseTool = (next: string) => {
    setTool(next as Tool);
    if (next !== 'pan' && image === undefined && !live) void prepareImage();
  };
  const at = (x: number, y: number): PreviewPoint => ({
    x: Math.min(1, Math.max(0, x / imageBounds.current.width)),
    y: Math.min(1, Math.max(0, y / imageBounds.current.height)),
  });
  const addMark = (mark: Omit<Mark, 'ordinal'>) =>
    setMarks((current) => [
      ...current,
      {
        ...mark,
        ordinal: Math.max(0, ...current.map((entry) => entry.ordinal)) + 1,
      },
    ]);
  /** Reads the element, text, and scroll under the mark, and the exact frame it was made on. */
  const markLive = async (mark: Omit<Mark, 'ordinal'>) => {
    const handle = inspectHandle;
    if (handle === undefined) return;
    const operation = generation.current;
    const controller = new AbortController();
    liveAbort.current?.abort();
    liveAbort.current = controller;
    const stale = () => generation.current !== operation || controller.signal.aborted;
    const { width, height } = imageBounds.current;
    const area = mark.rect ?? {
      x: mark.point.x,
      y: mark.point.y,
      width: 0,
      height: 0,
    };
    setWorking(true);
    setFailure(undefined);
    try {
      const inspection = await handle.inspect(
        {
          x: area.x * width,
          y: area.y * height,
          width: area.width * width,
          height: area.height * height,
        },
        controller.signal,
      );
      if (stale()) return;
      const frame = await handle.capture(controller.signal);
      if (stale()) return;
      addMark({
        ...mark,
        ...(inspection.element ? { element: inspection.element } : {}),
        ...(inspection.quote ? { quote: inspection.quote } : {}),
        scroll: { x: inspection.view.scrollX, y: inspection.view.scrollY },
        frame,
      });
    } catch (reason) {
      if (!stale())
        setFailure({
          message: t('styleSystem.ui.couldNotAddThatMark', "Couldn't add that mark."),
          detail: errorText(reason),
        });
    } finally {
      if (liveAbort.current === controller) liveAbort.current = undefined;
      if (generation.current === operation) setWorking(false);
    }
  };
  const commitMark = (mark: Omit<Mark, 'ordinal'>) => (live ? void markLive(mark) : addMark(mark));
  // The frame of the latest remaining live mark, so removing a mark never sends its frame.
  // Not findLast: older Hermes builds lack it.
  const framedMark = [...marks].reverse().find((mark) => mark.frame !== undefined);
  const markedFrame = framedMark?.frame;
  /** The marked live frame, or a fresh one for whole-preview feedback, with its provenance. */
  const liveCapture = async () => {
    if (preview === undefined) return undefined;
    const operation = generation.current;
    let frame = markedFrame;
    if (frame === undefined) {
      if (inspectHandle === undefined) return undefined;
      try {
        frame = await inspectHandle.capture();
      } catch (reason) {
        if (generation.current === operation)
          setFailure({
            message: t('styleSystem.ui.couldNotCaptureThePreview', "Couldn't capture the preview."),
            detail: errorText(reason),
          });
        return undefined;
      }
    }
    if (generation.current !== operation) return undefined;
    return {
      ...frame,
      id: `${preview.handle}:${preview.sourceSha256}`,
      preview,
      ordinal: framedMark?.ordinal,
    };
  };
  /** What the person sees now: the frozen image, else a live frame, else a fresh render of the saved source. */
  const currentCapture = async () => {
    const frame = live ? await liveCapture() : undefined;
    if (frame !== undefined)
      return { data: frame.data, mimeType: frame.mimeType, context: captureContext(frame.id, frame.preview) };
    const still = image ?? (await prepareImage());
    return still === undefined
      ? undefined
      : { data: still.data, mimeType: still.mimeType, context: captureContext(still.captureId, still) };
  };
  const sendLive = async () => {
    if (props.submitCapture === undefined) return;
    const operation = generation.current;
    setFailure(undefined);
    const captured = await liveCapture();
    if (captured === undefined || generation.current !== operation) return;
    const { storyPath, storyExport, sourceSha256 } = captured.preview;
    try {
      await props.submitCapture({
        data: captured.data,
        mimeType: captured.mimeType,
        context: {
          kind: 'author-capture',
          source: 'style-system',
          id: captured.id,
          label: `${storyPath}#${storyExport}`,
          content: [
            'Edit the underlying story or component source, never the generated preview HTML.',
            `Project: ${builtProject.current}`,
            `Story: ${storyPath}#${storyExport}`,
            `Story source sha256: ${sourceSha256}`,
            'Live frame captured from the running story preview at mark time.',
            ...(marks.length === 0 ? [t('styleSystem.ui.wholePreview', 'Whole preview')] : marks.map(describeMark)),
            ...(captured.ordinal === undefined ? [] : [`Attached image: frame of mark ${captured.ordinal}`]),
            `Feedback: ${feedback.trim()}`,
            'After editing, rebuild this preview before treating it as visually verified.',
          ].join('\n'),
        },
      });
      if (generation.current !== operation) return;
      setFeedback('');
      setMarks([]);
      setStatus(
        t('styleSystem.ui.feedbackAndTheMarkedLiveFrameWere', 'Feedback and the marked live frame were sent to Po.'),
      );
    } catch (reason: unknown) {
      if (generation.current === operation)
        setFailure({
          message: t('styleSystem.ui.couldNotSendYourFeedback', "Couldn't send your feedback."),
          detail: errorText(reason),
        });
    }
  };
  const send = async () => {
    if (props.submitCapture === undefined) return;
    // Live marks keep their live frame even if the host's handle has since gone stale.
    if (image === undefined && !snapshot && (live || markedFrame !== undefined)) return sendLive();
    const operation = generation.current;
    setFailure(undefined);
    const captured = image ?? (await prepareImage());
    if (captured === undefined || generation.current !== operation) return;
    try {
      await props.submitCapture({
        ...captured,
        context: {
          kind: 'author-capture',
          source: 'style-system',
          id: captured.captureId,
          label: `${captured.storyPath}#${captured.storyExport}`,
          content: [
            'Edit the underlying story or component source, never the generated preview HTML.',
            `Project: ${builtProject.current}`,
            `Story: ${captured.storyPath}#${captured.storyExport}`,
            `Story source sha256: ${captured.sourceSha256}`,
            `Source-backed image revision: ${captured.sourceSha256}`,
            ...(marks.length === 0 ? [t('styleSystem.ui.wholePreview', 'Whole preview')] : marks.map(describeMark)),
            `Feedback: ${feedback.trim()}`,
            'After editing, rebuild this preview before treating it as visually verified.',
          ].join('\n'),
        },
      });
      if (generation.current !== operation) return;
      setFeedback('');
      setMarks([]);
      setStatus(
        t(
          'styleSystem.ui.feedbackAndTheFrozenSourceBackedImage',
          'Feedback and the frozen source-backed image were sent to Po.',
        ),
      );
    } catch (reason: unknown) {
      if (generation.current === operation)
        setFailure({
          message: t('styleSystem.ui.couldNotSendYourFeedback', "Couldn't send your feedback."),
          detail: errorText(reason),
        });
    }
  };
  // A host footer owns marking, so a tool picked before it arrived never leaves the overlay stuck on.
  const marking = chrome?.footer === undefined && tool !== 'pan' && (image !== undefined || live);
  const marksLayer = (
    <>
      {committedMarks}
      {draft?.rect ? (
        <View
          pointerEvents="none"
          style={[
            styles.region,
            {
              left: percent(draft.rect.x),
              top: percent(draft.rect.y),
              width: percent(draft.rect.width),
              height: percent(draft.rect.height),
            },
          ]}
        />
      ) : null}
      {(draft?.stroke ?? []).map((point, index) => (
        <View
          key={index}
          pointerEvents="none"
          style={[styles.dot, { left: percent(point.x), top: percent(point.y) }]}
        />
      ))}
    </>
  );
  const responder = {
    onLayout: (event: { nativeEvent: { layout: { width: number; height: number } } }) => {
      imageBounds.current = event.nativeEvent.layout;
    },
    onStartShouldSetResponder: () => marking && !working,
    onResponderGrant: (event: GestureEvent) => {
      const start = at(event.nativeEvent.locationX, event.nativeEvent.locationY);
      gestureStart.current = start;
      setDraft({ stroke: tool === 'draw' ? [start] : [] });
    },
    onResponderMove: (event: GestureEvent) => {
      const start = gestureStart.current;
      if (start === undefined) return;
      const current = at(event.nativeEvent.locationX, event.nativeEvent.locationY);
      if (tool === 'region')
        setDraft({
          rect: normalizedAnnotationRect(start, current),
          stroke: [],
        });
      if (tool === 'draw')
        setDraft((value) => ({
          stroke:
            (value?.stroke.length ?? 0) >= MAX_STROKE_POINTS ? value!.stroke : [...(value?.stroke ?? []), current],
        }));
    },
    onResponderRelease: (event: GestureEvent) => {
      const start = gestureStart.current;
      gestureStart.current = undefined;
      const end = at(event.nativeEvent.locationX, event.nativeEvent.locationY);
      const stroke = draft?.stroke ?? [];
      setDraft(undefined);
      if (start === undefined) return;
      if (tool === 'point') commitMark({ kind: 'Point', point: end });
      if (tool === 'region') {
        const rect = normalizedAnnotationRect(start, end);
        if (rect.width > 0 && rect.height > 0) commitMark({ kind: 'Region', point: { x: rect.x, y: rect.y }, rect });
      }
      if (tool === 'draw' && stroke.length >= 2) {
        const xs = stroke.map((item) => item.x);
        const ys = stroke.map((item) => item.y);
        const x = Math.min(...xs);
        const y = Math.min(...ys);
        commitMark({
          kind: 'Draw',
          point: stroke[0]!,
          stroke,
          rect: {
            x,
            y,
            width: Math.max(...xs) - x,
            height: Math.max(...ys) - y,
          },
        });
      }
    },
    onResponderTerminate: () => {
      gestureStart.current = undefined;
      setDraft(undefined);
    },
  };
  const ready = preview !== undefined || image !== undefined;
  const closeMore = () => setMoreOpen(false);

  return (
    <View style={styles.panel}>
      <View style={styles.content}>
        {chrome?.header}
        {chrome === undefined ? (
          <>
            <Label>{t('styleSystem.ui.projectPath', 'Project path')}</Label>
            <Input value={appPath} onChangeText={setAppPath} />
            <Label>{t('styleSystem.ui.storyFile', 'Story file')}</Label>
            <Input value={storyPath} onChangeText={setStoryPath} />
            <Label>{t('styleSystem.ui.storyExport', 'Story export')}</Label>
            <Input value={storyExport} onChangeText={setStoryExport} />
            <Label>{t('styleSystem.ui.theme', 'Theme')}</Label>
            <SegmentedControl
              accessibilityLabel={t('styleSystem.ui.previewTheme', 'Preview theme')}
              options={THEME_OPTIONS}
              value={ownTheme}
              onValueChange={setOwnTheme}
            />
          </>
        ) : null}
        <View style={styles.statusRow}>
          {working && !dirty ? <Spinner label={status} /> : null}
          <Text
            numberOfLines={2}
            accessibilityRole={failure !== undefined && !dirty ? 'alert' : undefined}
            style={[styles.meta, styles.grow, dirty ? styles.caution : failure !== undefined && styles.error]}
          >
            {dirty ? t('styleSystem.ui.saveChangesToPreview', 'Save changes to preview') : (failure?.message ?? status)}
          </Text>
          {dirty ? null : <ShowDetails detail={failure?.detail} />}
          {chrome?.statusEnd}
          <Button
            variant="ghost"
            size="sm"
            disabled={working || dirty || sessionId === null}
            onPress={() => (failure?.retry === 'image' ? void prepareImage() : setRevision((value) => value + 1))}
          >
            {failure?.retry !== undefined
              ? t('styleSystem.ui.tryAgain', 'Try again')
              : ready
                ? t('styleSystem.ui.refresh', 'Refresh')
                : t('styleSystem.ui.build', 'Build')}
          </Button>
          {/* A host footer or a failed build hides the composer, so More moves up here to stay reachable. */}
          {chrome === undefined || (chrome.footer === undefined && ready) ? null : (
            <Button
              variant="ghost"
              size="icon-md"
              accessibilityLabel={t('styleSystem.ui.morePreviewActions', 'More preview actions')}
              onPress={() => setMoreOpen(true)}
            >
              <KebabIcon size={14} />
            </Button>
          )}
        </View>
        {ready && chrome?.footer === undefined ? (
          <SegmentedControl
            accessibilityLabel={t('styleSystem.ui.markTool', 'Mark tool')}
            options={TOOLS}
            value={tool}
            onValueChange={chooseTool}
            disabled={working}
          />
        ) : null}
        {image !== undefined && (marking || preview === undefined) ? (
          <View style={styles.frame} onLayout={(event) => setFrameSize(event.nativeEvent.layout)}>
            {/* Marks and touches are bound to the contained image, not the taller frame around it. */}
            {frameSize === undefined ? null : (
              <View
                style={[styles.contained, containedImageRect(frameSize, image)]}
                accessibilityLabel={
                  marking
                    ? t('styleSystem.ui.markWithTool', 'Mark the preview with the {tool} tool', {
                        tool: TOOLS.find((entry) => entry.value === tool)?.label ?? tool,
                      })
                    : t('styleSystem.ui.frozenSourceBackedStoryRender', 'Frozen source-backed story render')
                }
                {...responder}
              >
                <Image
                  accessibilityLabel={t(
                    'styleSystem.ui.frozenSourceBackedStoryRender',
                    'Frozen source-backed story render',
                  )}
                  source={{
                    uri: `data:${image.mimeType};base64,${image.data}`,
                  }}
                  style={StyleSheet.absoluteFill}
                  resizeMode="contain"
                />
                {marksLayer}
              </View>
            )}
          </View>
        ) : preview ? (
          <View style={styles.frame}>
            {props.renderStoryPreview?.({
              key: `${sessionId}:${preview.handle}`,
              html: isolatedPreviewHtml(preview.html),
              title: `${preview.storyPath}#${preview.storyExport}`,
              // The host adds its inspect bridge only when asked, so snapshot-only stories skip it.
              ...(snapshot ? {} : { onInspectReady: setInspectHandle }),
            })}
            {/* The live WebView stays mounted under the marks, so animated and interactive state is what gets marked. */}
            {marking ? (
              <View
                style={StyleSheet.absoluteFill}
                accessibilityLabel={t('styleSystem.ui.markLiveWithTool', 'Mark the live preview with the {tool} tool', {
                  tool: TOOLS.find((entry) => entry.value === tool)?.label ?? tool,
                })}
                {...responder}
              >
                {marksLayer}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {chrome?.footer ??
        (ready ? (
          <View style={styles.composer}>
            {marks.length === 0 ? null : (
              <View style={styles.chips}>
                {marks.map((mark) => (
                  <View key={mark.ordinal} style={styles.chip}>
                    {/* The person's marks are rose, never yellow. */}
                    <Badge tone="magenta">{markLabel(mark)}</Badge>
                    <Button
                      variant="ghost"
                      size="icon"
                      accessibilityLabel={t('styleSystem.ui.removeMark', 'Remove mark {number}', {
                        number: mark.ordinal,
                      })}
                      onPress={() => setMarks((current) => current.filter((entry) => entry.ordinal !== mark.ordinal))}
                    >
                      <CloseIcon size={12} />
                    </Button>
                  </View>
                ))}
              </View>
            )}
            <Textarea
              accessibilityLabel={t('styleSystem.ui.designFeedback', 'Design feedback')}
              placeholder={t(
                'styleSystem.ui.markThePreviewThenTellPoWhat',
                'Mark the preview, then tell Po what to change',
              )}
              rows={2}
              value={feedback}
              onChangeText={setFeedback}
            />
            <View style={styles.actions}>
              <Button
                variant="ghost"
                size="lg"
                accessibilityLabel={t('styleSystem.ui.morePreviewActions', 'More preview actions')}
                onPress={() => setMoreOpen(true)}
              >
                <KebabIcon size={14} />
                <Text style={styles.meta}>{t('styleSystem.ui.more', 'More')}</Text>
              </Button>
              <View style={styles.grow}>
                <Button
                  variant="primary"
                  size="lg"
                  disabled={working || dirty || props.submitCapture === undefined || feedback.trim() === ''}
                  onPress={() => void send()}
                >
                  {t('styleSystem.ui.sendToPo', 'Send to Po')}
                </Button>
              </View>
            </View>
          </View>
        ) : null)}

      {moreOpen ? (
        <Sheet open onOpenChange={(open) => !open && closeMore()}>
          <SheetContent>
            <SheetHeader closeLabel={t('styleSystem.ui.closeMoreActions', 'Close more actions')}>
              <SheetTitle>{`${storyPath.split('/').pop() ?? storyPath}, ${storyExport}`}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <Text numberOfLines={1} style={styles.mono}>
                {storyPath}
              </Text>
              <View style={styles.rows}>
                <ListRow
                  title={t('styleSystem.ui.attachImageToComposer', 'Attach image to composer')}
                  leading={<ImageIcon size={16} />}
                  disabled={!ready || working || dirty}
                  disclosure={false}
                  onPress={() => {
                    closeMore();
                    void currentCapture().then((captured) => {
                      if (captured !== undefined) props.attachComposerCapture(captured);
                    });
                  }}
                />
                <ListRow
                  title={t('styleSystem.ui.sharePNG', 'Share PNG')}
                  leading={<DownloadIcon size={16} />}
                  disabled={!ready || working || dirty}
                  disclosure={false}
                  onPress={() => {
                    closeMore();
                    void currentCapture()
                      .then((captured) =>
                        captured === undefined
                          ? undefined
                          : Share.share({
                              url: `data:${captured.mimeType};base64,${captured.data}`,
                              title: captured.context.label,
                            }),
                      )
                      .catch((reason: unknown) =>
                        setFailure({
                          message: t('styleSystem.ui.couldNotExportTheImage', "Couldn't export the image."),
                          detail: errorText(reason),
                        }),
                      );
                  }}
                />
                {(imageContext === undefined ? [] : props.contextActionsFor(imageContext)).map((action) => (
                  <ListRow
                    key={action.id}
                    title={action.label}
                    disclosure={false}
                    onPress={() => {
                      action.run();
                      closeMore();
                    }}
                  />
                ))}
                {(chrome?.moreActions ?? []).map((action) => (
                  <ListRow
                    key={action.label}
                    title={action.label}
                    leading={action.icon ?? <EditIcon size={16} />}
                    disclosure={false}
                    onPress={() => {
                      closeMore();
                      action.onPress();
                    }}
                  />
                ))}
                <ListRow
                  title={t('styleSystem.ui.copyStoryPath', 'Copy story path')}
                  trailing={<CopyButton text={storyPath} label={t('styleSystem.ui.storyPath', 'story path')} />}
                  disclosure={false}
                />
              </View>
            </SheetBody>
          </SheetContent>
        </Sheet>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { flex: 1, backgroundColor: theme.colors.bg },
  content: { flex: 1, gap: theme.spacing(3), padding: theme.spacing(4) },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  grow: { flex: 1, minWidth: 0 },
  frame: {
    flex: 1,
    minHeight: 360,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.panel,
  },
  contained: { position: 'absolute' },
  region: {
    position: 'absolute',
    borderWidth: 2,
    // The person's marks are rose, matching Author's own marks; yellow reads as a warning.
    borderColor: theme.colors.magenta,
    borderRadius: theme.borderRadius.sm,
  },
  dot: {
    position: 'absolute',
    width: DOT,
    height: DOT,
    marginLeft: -DOT / 2,
    marginTop: -DOT / 2,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.magenta,
  },
  badge: {
    position: 'absolute',
    minWidth: 20,
    height: 20,
    marginLeft: -10,
    marginTop: -10,
    paddingHorizontal: theme.spacing(1),
    borderRadius: theme.borderRadius.full,
    overflow: 'hidden',
    textAlign: 'center',
    color: theme.colors.rail,
    backgroundColor: theme.colors.magenta,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: 20,
    fontWeight: theme.fontWeight.semibold,
  },
  composer: {
    gap: theme.spacing(2),
    padding: theme.spacing(4),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.rail,
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  chip: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(0.5) },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  rows: {
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  // Unsaved source is the person's own pending edit: a gentle rose ask, never a yellow warning.
  caution: { color: theme.colors.magenta },
  error: { color: theme.colors.red },
}));
