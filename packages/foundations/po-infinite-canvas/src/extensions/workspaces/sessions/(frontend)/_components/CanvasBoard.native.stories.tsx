/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The phone's view of a *.canvas.json board. Fixtures are fixed so every render
 * matches; thumbnails are inline SVG mock screens. The Spatial* stories are the
 * proposed 2D canvas that replaces the relationship list; every export stays a
 * mockup until the person approves the rendered light and dark captures.
 */
import { bindNativeApiTransport, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  fontOf,
  type IconProps,
  Input,
  KebabIcon,
  MessageIcon,
  NoteIcon,
  PointerIcon,
  PoNativeProvider,
  SegmentedControl,
  SparklesIcon,
  StepBackIcon,
  StepForwardIcon,
  TrashIcon,
  UndoIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ComponentType, type ReactNode, useEffect, useId, useState } from 'react';
import { type LayoutChangeEvent, Image, Pressable, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime, useUnistyles } from 'react-native-unistyles';

import { CanvasNativeApiError } from '../../../../../dataTypes/canvasNativeApiErrors';
import { boardBounds, nodeBox, removeNodes, type CanvasBoardDocument } from '../../../../../types/canvasBoard';
import type {} from '../../../../../types/unistyles.native';
import { type CanvasNativeApi, type CanvasNativeLoaded } from '../_lib/canvasBoardApi.native';
import {
  canvasBoardLocal,
  canvasBoardLocalKey,
  replaceCanvasBoardLocal,
  updateCanvasBoardLocal,
} from '../_lib/canvasBoardLocalStore.native';
import { type CanvasScreenSize, type CanvasViewport, centreOn, fitViewport, openViewport } from '../_lib/canvasSpatial';
import type { CanvasNodePreview } from '../_lib/canvasView';
import { CanvasBoard, type CanvasBoardMode, CanvasBoardView, type CanvasBoardViewProps } from './CanvasBoard.native';
import { CanvasSpatialStage } from './CanvasSpatialStage.native';

type Ink = PoNativeTheme['colors'];

/** A mock screen drawn in the active theme's own tokens, so thumbnails stay deterministic and on palette. */
const screen = (ink: Ink, accent: 'green' | 'blue', rows: number) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
  <rect width="160" height="160" fill="${ink.deep}"/>
  <rect x="14" y="14" width="56" height="10" rx="3" fill="${ink[accent]}"/>
  ${Array.from({ length: rows }, (_, index) => `<rect x="14" y="${40 + index * 22}" width="${132 - index * 18}" height="12" rx="3" fill="${ink.faint}"/>`).join('')}
  <rect x="14" y="128" width="64" height="18" rx="9" fill="${ink[accent]}"/>
</svg>`,
  )}`;

const SCREEN_SHAPES: Record<string, ['green' | 'blue', number]> = {
  'shots/home.png': ['green', 3],
  'shots/checkout.png': ['green', 4],
  'shots/payment.png': ['green', 2],
  'shots/done.png': ['green', 1],
  'artifact:storyboard/intro.mp4': ['blue', 2],
};

const at = (x: number, y = 0) => ({ x, y });

const PAGE_MAP: CanvasBoardDocument = {
  version: 1,
  title: 'Checkout page map',
  nodes: [
    { id: 'home', type: 'frame', position: at(0), label: 'Home', ref: { path: 'shots/home.png' } },
    { id: 'checkout', type: 'frame', position: at(320), label: 'Checkout', ref: { path: 'shots/checkout.png' } },
    {
      id: 'payment',
      type: 'story',
      position: at(640),
      label: 'Payment',
      ref: { projectPath: 'apps/shop', storyPath: 'src/Payment.stories.tsx', storyExport: 'Card' },
    },
    { id: 'done', type: 'frame', position: at(960), label: 'Order placed', ref: { path: 'shots/done.png' } },
    { id: 'help', type: 'artifact', position: at(0, 320), label: 'Help centre', ref: { path: 'docs/help.md' } },
    {
      id: 'faq',
      type: 'artifact',
      position: at(320, 320),
      label: 'Shipping FAQ',
      ref: { path: 'docs/shipping-faq.md' },
    },
    { id: 'idea', type: 'note', position: at(640, 320), text: 'Try Apple Pay on the payment step before launch.' },
  ],
  edges: [
    { id: 'e1', source: 'home', target: 'checkout', label: 'Buy now', kind: 'flow' },
    { id: 'e2', source: 'checkout', target: 'payment', kind: 'flow' },
    { id: 'e3', source: 'payment', target: 'done', label: 'Paid', kind: 'flow' },
    { id: 'e4', source: 'help', target: 'faq' },
  ],
};

const PAGE_PREVIEWS: Record<string, CanvasNodePreview> = {
  home: { kind: 'image', src: { scope: 'workspace', path: 'shots/home.png' }, mimeType: 'image/png' },
  checkout: { kind: 'image', src: { scope: 'workspace', path: 'shots/checkout.png' }, mimeType: 'image/png' },
  payment: { kind: 'image', src: { scope: 'workspace', path: 'shots/payment.png' }, mimeType: 'image/png' },
  done: { kind: 'image', src: { scope: 'workspace', path: 'shots/done.png' }, mimeType: 'image/png' },
  help: { kind: 'text', text: '# Help centre\nAnswers for orders, delivery, and returns.', truncated: false },
  faq: { kind: 'text', text: 'Orders ship within two working days. Tracking arrives by email.', truncated: false },
};

const STORYBOARD: CanvasBoardDocument = {
  version: 1,
  title: 'Launch video storyboard',
  nodes: [
    {
      id: 's1',
      type: 'frame',
      position: at(0),
      label: 'Cold open',
      ref: { path: 'artifact:storyboard/intro.mp4', timeSeconds: 0 },
    },
    {
      id: 's2',
      type: 'frame',
      position: at(320),
      label: 'Problem',
      ref: { path: 'artifact:storyboard/intro.mp4', timeSeconds: 6 },
    },
    {
      id: 's3',
      type: 'story',
      position: at(640),
      label: 'Product reveal',
      ref: { projectPath: 'apps/site', storyPath: 'src/Hero.stories.tsx' },
    },
    { id: 's4', type: 'frame', position: at(960), label: 'Call to action', ref: { path: 'shots/done.png' } },
    { id: 'alt', type: 'note', position: at(640, 320), text: 'Alternate ending with the team on camera.' },
  ],
  edges: [
    { id: 'q1', source: 's1', target: 's2', label: '6s', kind: 'sequence' },
    { id: 'q2', source: 's2', target: 's3', label: 'Cut', kind: 'sequence' },
    { id: 'q3', source: 's3', target: 's4', kind: 'sequence' },
    { id: 'q4', source: 's3', target: 'alt', label: 'Option B', kind: 'sequence' },
  ],
};

const STORYBOARD_PREVIEWS: Record<string, CanvasNodePreview> = {
  s1: {
    kind: 'video',
    src: { scope: 'artifacts', path: 'storyboard/intro.mp4' },
    mimeType: 'video/mp4',
    timeSeconds: 0,
  },
  s2: {
    kind: 'video',
    src: { scope: 'artifacts', path: 'storyboard/intro.mp4' },
    mimeType: 'video/mp4',
    timeSeconds: 6,
  },
  s3: { kind: 'image', src: { scope: 'workspace', path: 'shots/payment.png' }, mimeType: 'image/png' },
  s4: { kind: 'image', src: { scope: 'workspace', path: 'shots/done.png' }, mimeType: 'image/png' },
};

const mediaUriFor =
  (ink: Ink): CanvasBoardViewProps['mediaUri'] =>
  (media) => {
    const shape = SCREEN_SHAPES[media.scope === 'artifacts' ? `artifact:${media.path}` : media.path];
    return shape ? screen(ink, ...shape) : undefined;
  };

function Board({
  scheme = 'light',
  mode: initialMode = 'map',
  selectedId: initialSelected,
  document: initialDocument = PAGE_MAP,
  ...props
}: Partial<CanvasBoardViewProps> & { scheme?: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const { theme } = useUnistyles();
  const [document, setDocument] = useState(initialDocument);
  const [mode, setMode] = useState<CanvasBoardMode>(initialMode);
  const [selectedId, setSelectedId] = useState(initialSelected);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <CanvasBoardView
          previews={PAGE_PREVIEWS}
          mediaUri={mediaUriFor(theme.colors)}
          writable
          onEdit={setDocument}
          onDeleteNode={(id) => setDocument((current) => removeNodes(current, [id]))}
          {...props}
          document={document}
          mode={mode}
          onModeChange={setMode}
          selectedId={selectedId}
          onSelect={setSelectedId}
        />
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'InfiniteCanvas/CanvasBoard (native)',
  component: CanvasBoardView,
  tags: ['style-system', 'native', 'mockup'],
};

export default meta;

export const Playground = { render: () => <Board /> };
function PreviewRatios({ scheme }: { scheme: 'light' | 'dark' }) {
  const ink = UnistylesRuntime.getTheme(scheme).colors;
  return (
    <Board
      scheme={scheme}
      document={{
        version: 1,
        title: 'Preview sizes',
        nodes: [
          { id: 'portrait', type: 'frame', position: at(0), label: 'Portrait', ref: { path: 'portrait.png' } },
          {
            id: 'wide',
            type: 'artifact',
            position: at(0, 220),
            label: 'Landscape HTML capture',
            ref: { path: 'page.html', capture: 'wide.png' },
          },
        ],
        edges: [],
      }}
      previews={{
        portrait: { kind: 'image', src: { scope: 'workspace', path: 'portrait.png' }, mimeType: 'image/png' },
        wide: { kind: 'html', html: '<p>Landscape fallback</p>', truncated: false },
      }}
      mediaUri={({ path }) => {
        const [width, height] = path === 'portrait.png' ? [90, 200] : [300, 100];
        const corners = [0, width - 16].flatMap((x) =>
          [0, height - 16].map((y) => `<rect x="${x}" y="${y}" width="16" height="16" fill="${ink.green}"/>`),
        );
        return `data:image/svg+xml,${encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${ink.faint}"/>${corners.join('')}</svg>`,
        )}`;
      }}
    />
  );
}

export const PreviewRatiosLight = { render: () => <PreviewRatios scheme="light" /> };
export const PreviewRatiosDark = { render: () => <PreviewRatios scheme="dark" /> };
export const PageMapLight = { render: () => <Board /> };
export const PageMapDark = { render: () => <Board scheme="dark" /> };
export const StoryboardLight = {
  render: () => <Board document={STORYBOARD} previews={STORYBOARD_PREVIEWS} mode="sequences" />,
};
export const StoryboardDark = {
  render: () => <Board scheme="dark" document={STORYBOARD} previews={STORYBOARD_PREVIEWS} mode="sequences" />,
};
export const EmptyLight = {
  render: () => <Board document={{ version: 1, title: 'New board', nodes: [], edges: [] }} />,
};
export const EmptyDark = {
  render: () => <Board scheme="dark" document={{ version: 1, title: 'New board', nodes: [], edges: [] }} />,
};
export const SheetOpenLight = { render: () => <Board selectedId="checkout" /> };
export const SheetOpenDark = { render: () => <Board scheme="dark" selectedId="checkout" /> };
// The Add card sheet uses the same scoped transports as the installed composition.
bindSessionApiWorkspace(() => 'canvas-story-workspace');
bindNativeApiTransport(async (input) => {
  const url = new URL(input, 'https://story.invalid');
  const scope = url.searchParams.get('scope');
  return url.pathname.endsWith('/artifacts') && (scope === 'temporary' || scope === 'artifacts')
    ? Response.json({
        items: [{ path: scope === 'temporary' ? 'scratch/draft.png' : 'shots/checkout.png', modifiedAt: 1 }],
      })
    : Response.json({ error: 'Not available in this story.' }, { status: 503 });
});

function RecoveryBoard({
  scheme,
  stopped = false,
  scenario = 'conflict',
}: {
  scheme: 'light' | 'dark';
  stopped?: boolean;
  scenario?: 'conflict' | 'failure' | 'editing' | 'scratch';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const sessionId = useId();
  const originalPath = scenario === 'scratch' ? 'temporary:page-map.canvas.json' : 'page-map.canvas.json';
  const [path, setPath] = useState(originalPath);
  const [ready, setReady] = useState(false);
  const [api] = useState<CanvasNativeApi>(() => {
    let failRead = scenario === 'failure';
    let failCopy = failRead;
    const files = new Map<string, CanvasNativeLoaded>([
      [
        originalPath,
        {
          document:
            scenario === 'conflict' || scenario === 'failure'
              ? { ...PAGE_MAP, title: 'Checkout page map from disk' }
              : PAGE_MAP,
          sha256: 'disk',
          writable: true,
        },
      ],
    ]);
    return {
      async read(path) {
        if (failRead) {
          failRead = false;
          throw new CanvasNativeApiError({ message: 'Computer offline', status: 0 });
        }
        const file = files.get(path);
        if (!file) throw new CanvasNativeApiError({ message: 'Not found', status: 404 });
        return file;
      },
      async write(path, document, expectedSha256) {
        if (files.get(path)?.sha256 !== expectedSha256)
          throw new CanvasNativeApiError({ message: 'Changed elsewhere', status: 409 });
        const sha256 = `${expectedSha256}-next`;
        files.set(path, { document, sha256, writable: true });
        return { sha256 };
      },
      async create(path, document) {
        if (failCopy) {
          failCopy = false;
          throw new CanvasNativeApiError({ message: 'Could not save copy', status: 503 });
        }
        if (files.has(path)) throw new CanvasNativeApiError({ message: 'Already exists', status: 409 });
        files.set(path, { document, sha256: 'copy', writable: true });
        return { sha256: 'copy' };
      },
      async searchFiles(query) {
        return query === '.stories.' ? ['apps/web/src/Card.stories.tsx'] : ['docs/spec.md'];
      },
      async previews() {
        return scenario === 'editing'
          ? { ...PAGE_PREVIEWS, home: { kind: 'html', html: '<p>Checkout preview</p>', truncated: false } }
          : PAGE_PREVIEWS;
      },
      async media(source) {
        return mediaUriFor(UnistylesRuntime.getTheme(scheme).colors)?.({ ...source, kind: 'image' }) ?? '';
      },
    };
  });
  useEffect(() => {
    if (scenario === 'conflict' || scenario === 'failure' || stopped) {
      const key = canvasBoardLocalKey(sessionId, originalPath);
      updateCanvasBoardLocal(key, (entry) => ({
        ...replaceCanvasBoardLocal(entry, {
          document: PAGE_MAP,
          sha256: stopped ? 'disk' : 'draft-base',
          writable: true,
        }),
        conflict: !stopped,
        stopped,
        dirty: true,
      }));
    }
    setReady(true);
    return () =>
      canvasBoardLocal.update((records) =>
        Object.fromEntries(
          Object.entries(records).filter(([key]) => !key.startsWith(`[${JSON.stringify(sessionId)},`)),
        ),
      );
  }, [sessionId, stopped, originalPath, scenario]);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        {ready ? (
          <CanvasBoard
            source={{ path }}
            sessionId={sessionId}
            canvasApi={api}
            openTab={() => setPath(originalPath)}
            openTransientTab={(tab) => setPath(tab.label)}
            closeTransientTab={() => setPath(originalPath)}
            fileTabFor={(path) => ({ id: 'canvas-story-copy', label: path, panel: () => null })}
            renderThread={() => null}
            renderFilePreview={({ html }) => <Text style={styles.body}>{html.replace(/<\/?p>/gu, '')}</Text>}
            appendComposerDraft={() => undefined}
            attachComposerContext={() => undefined}
            attachComposerCapture={() => undefined}
            contextActionsFor={() => []}
            sendSessionFrame={() => undefined}
            renderSlot={() => null}
            slotData={() => []}
            statuses={{}}
          />
        ) : null}
      </View>
    </PoNativeProvider>
  );
}

export const ConflictLight = { render: () => <RecoveryBoard scheme="light" /> };
export const ConflictDark = { render: () => <RecoveryBoard scheme="dark" /> };
export const FailedRecovery = { render: () => <RecoveryBoard scheme="dark" scenario="failure" /> };
export const EditAndInspectCards = { render: () => <RecoveryBoard scheme="light" scenario="editing" /> };
export const TemporaryReadOnly = { render: () => <RecoveryBoard scheme="dark" scenario="scratch" /> };

const customBoard = {
  ...PAGE_MAP,
  nodes: PAGE_MAP.nodes.map((node, index) => (index === 0 ? { ...node, type: 'release-status' } : node)),
};
export const CustomNode = {
  render: () => (
    <Board
      scheme="dark"
      document={customBoard}
      nodeTypes={[
        {
          version: 1,
          type: 'release-status',
          label: 'Release status',
          render: () => <Badge tone="green">Ready to ship</Badge>,
        },
      ]}
    />
  ),
};
export const MissingNodePlugin = { render: () => <Board scheme="dark" document={customBoard} /> };

/* The real spatial view in the states the approved mockups below show. */
const noop = () => undefined;
export const LiveArrangeLight = {
  render: () => <Board selectedId="checkout" onMove={noop} onDeleteNode={noop} defaultSpatial={{ arrange: true }} />,
};
export const LiveArrangeDark = {
  render: () => (
    <Board scheme="dark" selectedId="checkout" onMove={noop} onDeleteNode={noop} defaultSpatial={{ arrange: true }} />
  ),
};
export const LiveStoppedLight = { render: () => <RecoveryBoard scheme="light" stopped /> };
export const LiveStoppedDark = { render: () => <RecoveryBoard scheme="dark" stopped /> };
export const LiveFitAllLight = { render: () => <Board defaultSpatial={{ fit: 'all' }} /> };
export const LiveFitAllDark = { render: () => <Board scheme="dark" defaultSpatial={{ fit: 'all' }} /> };
export const LiveEdgeSheetLight = { render: () => <Board defaultSpatial={{ sheet: { kind: 'edge', id: 'e1' } }} /> };
export const LiveEdgeSheetDark = {
  render: () => <Board scheme="dark" defaultSpatial={{ sheet: { kind: 'edge', id: 'e1' } }} />,
};
export const LiveCardsSheetLight = { render: () => <Board defaultSpatial={{ sheet: { kind: 'cards' } }} /> };
export const LiveCardsSheetDark = {
  render: () => <Board scheme="dark" defaultSpatial={{ sheet: { kind: 'cards' } }} />,
};
export const LiveMoreSheetLight = { render: () => <Board defaultSpatial={{ sheet: { kind: 'more' } }} /> };
export const LiveMoreSheetDark = { render: () => <Board scheme="dark" defaultSpatial={{ sheet: { kind: 'more' } }} /> };

/*
 * Comment threads on the phone: the Threads segment, card chips, the Comments
 * section of a card's sheet, and one Thread sheet per turn. Mirrors the approved
 * web targets in evidence/canvas-threads-web/approved.
 */
const stamp = (minute: number) => `2026-05-04T09:${String(minute).padStart(2, '0')}:00.000Z`;

const THREADS: CanvasBoardDocument = {
  ...PAGE_MAP,
  comments: [
    {
      id: 'c-checkout',
      anchor: { kind: 'node', nodeId: 'checkout' },
      status: 'replied',
      messages: [
        { author: 'person', body: 'Split this into two pages: cart, then delivery.', createdAt: stamp(1) },
        { author: 'po', body: 'Done: added a Delivery card after Checkout and linked it.', createdAt: stamp(2) },
      ],
    },
    {
      id: 'c-buy',
      anchor: { kind: 'edge', edgeId: 'e1' },
      status: 'asked',
      messages: [{ author: 'person', body: 'Is "Buy now" too pushy for the first step?', createdAt: stamp(3) }],
    },
    {
      id: 'c-payment',
      anchor: { kind: 'node', nodeId: 'payment' },
      status: 'open',
      messages: [{ author: 'person', body: 'Show the accepted cards above the form.', createdAt: stamp(4) }],
    },
    {
      id: 'c-note',
      anchor: { kind: 'point', x: 480, y: 160 },
      status: 'open',
      messages: [{ author: 'person', body: 'Check the whole flow reads well on a small phone.', createdAt: stamp(5) }],
    },
    {
      id: 'c-help',
      anchor: { kind: 'node', nodeId: 'help' },
      status: 'resolved',
      messages: [
        { author: 'person', body: 'Link the help centre from the payment step.', createdAt: stamp(6) },
        { author: 'po', body: 'Linked it from Payment with a Get help connection.', createdAt: stamp(7) },
      ],
    },
  ],
};

export const ThreadsListLight = { render: () => <Board document={THREADS} mode="threads" /> };
export const ThreadsListDark = {
  render: () => <Board scheme="dark" document={THREADS} mode="threads" />,
};
export const NodeSheetWithCommentsLight = {
  render: () => <Board document={THREADS} selectedId="checkout" />,
};
export const ThreadDraftSheetLight = {
  render: () => (
    <Board
      document={THREADS}
      defaultThreads={{
        draft: { anchor: { kind: 'node', nodeId: 'done' }, body: 'Show the order number in large type here.' },
      }}
    />
  ),
};
export const ThreadAskedWaitingDark = {
  render: () => <Board scheme="dark" document={THREADS} defaultThreads={{ openThreadId: 'c-buy' }} />,
};
export const ThreadPoRepliedLight = {
  render: () => <Board document={THREADS} defaultThreads={{ openThreadId: 'c-checkout' }} />,
};
export const ThreadResolvedLight = {
  render: () => (
    <Board document={THREADS} mode="threads" defaultThreads={{ filter: 'resolved', openThreadId: 'c-help' }} />
  ),
};

/** The phone draws no video or PDF, so a card without a poster names its timecode or type. */
export const StoryboardNoPostersLight = {
  render: () => (
    <Board
      document={STORYBOARD}
      previews={{
        ...STORYBOARD_PREVIEWS,
        s4: { kind: 'pdf', src: { scope: 'workspace', path: 'shots/brief.pdf' }, mimeType: 'application/pdf' },
      }}
      mediaUri={() => undefined}
      mode="sequences"
    />
  ),
};

/*
 * The proposed spatial board: cards where the file places them, connectors with
 * their labels, and one compact tool row (Arrange, Comment, + Note, Undo, More,
 * and Chat when the host has a conversation). Sheets are drawn statically so the
 * render is deterministic; the build uses the shared Sheet.
 */
type SpatialSheet = 'conversation' | 'note' | 'cards' | 'edge';

const FIRST_GROUP = ['home', 'checkout', 'payment', 'done'];
const CHAIN = ['s1', 's2', 's3', 's4'];
const CONVERSATION_DETENT = 0.58;

function Tool({
  label,
  Icon,
  selected = false,
  disabled = false,
  accessibilityLabel,
}: {
  label: string;
  Icon: ComponentType<IconProps>;
  selected?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      style={[styles.tool, selected && styles.toolSelected, disabled && styles.toolDisabled]}
    >
      <Icon size={18} color={selected ? 'green' : disabled ? 'faint' : 'text'} />
      <Text
        numberOfLines={1}
        style={[styles.toolLabel, selected && styles.toolLabelSelected, disabled && styles.faint]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function MockSheet({
  title,
  detail,
  tall = false,
  children,
}: {
  title: string;
  detail?: string;
  tall?: boolean;
  children: ReactNode;
}) {
  return (
    <View style={[styles.sheet, tall && styles.sheetTall]}>
      <View style={styles.grabber} />
      <View style={styles.sheetHead}>
        <View style={styles.grow}>
          <Text style={styles.sheetTitle}>{title}</Text>
          {detail ? <Text style={styles.meta}>{detail}</Text> : null}
        </View>
        <Button variant="ghost" size="icon-md" accessibilityLabel="Close">
          <CloseIcon size={16} color="dim" />
        </Button>
      </View>
      {children}
    </View>
  );
}

function SheetContentFor({ sheet, mediaUri }: { sheet: SpatialSheet; mediaUri: CanvasBoardViewProps['mediaUri'] }) {
  if (sheet === 'conversation') {
    return (
      <MockSheet title="Conversation" tall>
        <View style={[styles.grow, styles.sheetBody]}>
          <View style={[styles.bubble, styles.bubbleMine]}>
            <Text style={styles.body}>Add a delivery step after Checkout.</Text>
          </View>
          <View style={styles.bubble}>
            <Text style={styles.body}>Added a Delivery card after Checkout and linked it with a flow.</Text>
          </View>
        </View>
        <View style={styles.composer}>
          <Text style={styles.meta}>Message Po</Text>
        </View>
      </MockSheet>
    );
  }
  if (sheet === 'note') {
    return (
      <MockSheet title="Note">
        <View style={styles.sheetBody}>
          <Input
            multiline
            accessibilityLabel="Note text"
            value="Try Apple Pay on the payment step before launch."
            style={styles.noteField}
          />
          <View style={styles.actions}>
            <Button variant="danger-outline" size="md">
              <TrashIcon size={16} color="red" />
              <Text style={styles.danger}>Delete card</Text>
            </Button>
            <Button variant="primary" size="md">
              Done
            </Button>
          </View>
        </View>
      </MockSheet>
    );
  }
  if (sheet === 'edge') {
    return (
      <MockSheet title="Connection" detail="Home → Checkout">
        <View style={styles.sheetBody}>
          <Text style={styles.label}>Label</Text>
          <Input accessibilityLabel="Connection label" value="Buy now" />
          <Text style={styles.label}>Kind</Text>
          <SegmentedControl
            accessibilityLabel="Connection kind"
            options={[
              { value: 'link', label: 'Link' },
              { value: 'flow', label: 'Flow' },
              { value: 'sequence', label: 'Sequence' },
            ]}
            value="flow"
            onValueChange={() => undefined}
          />
          <View style={styles.actions}>
            <Button variant="danger-outline" size="md">
              Remove connection
            </Button>
            <Button variant="primary" size="md">
              Done
            </Button>
          </View>
        </View>
      </MockSheet>
    );
  }
  return (
    <MockSheet title="Cards" detail="Tap a card to jump to it">
      <View style={styles.list}>
        {PAGE_MAP.nodes.map((node) => {
          const path = node.ref && 'path' in node.ref ? node.ref.path : undefined;
          const uri = path ? mediaUri?.({ scope: 'workspace', path, kind: 'image' }) : undefined;
          return (
            <Pressable key={node.id} accessibilityRole="button" style={styles.cardRow}>
              {uri ? (
                <Image source={{ uri }} style={styles.thumb} />
              ) : (
                <View style={[styles.thumb, styles.thumbEmpty]} />
              )}
              <Text numberOfLines={1} style={[styles.body, styles.grow]}>
                {node.label ?? node.text}
              </Text>
              <View>
                <Badge tone="neutral" size="xs">
                  {node.type}
                </Badge>
              </View>
            </Pressable>
          );
        })}
      </View>
    </MockSheet>
  );
}

function Spatial({
  scheme = 'light',
  document = PAGE_MAP,
  previews = PAGE_PREVIEWS,
  mode = 'map',
  fit = 'open',
  arrange,
  sequenceStep,
  sheet,
  stopped = false,
  host = false,
}: {
  scheme?: 'dark' | 'light';
  document?: CanvasBoardDocument;
  previews?: Record<string, CanvasNodePreview>;
  mode?: CanvasBoardMode;
  fit?: 'open' | 'all';
  /** The card being arranged. */
  arrange?: string;
  /** The active step on the storyboard's first sequence. */
  sequenceStep?: number;
  sheet?: SpatialSheet;
  stopped?: boolean;
  /** Draws an iPhone status bar (59pt Dynamic Island inset) and the session stack header above the board. */
  host?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const { theme } = useUnistyles();
  const [screenHeight, setScreenHeight] = useState(0);
  const [stage, setStage] = useState<CanvasScreenSize & { top: number }>();
  const mediaUri = mediaUriFor(theme.colors);
  const inset =
    sheet === 'conversation' && stage
      ? Math.max(0, stage.top + stage.height - screenHeight * (1 - CONVERSATION_DETENT))
      : 0;
  const visible = stage && { width: stage.width, height: stage.height - inset };
  let viewport: CanvasViewport | undefined;
  if (visible && sequenceStep !== undefined) {
    const node = document.nodes.find((candidate) => candidate.id === CHAIN[sequenceStep - 1]);
    viewport = node
      ? centreOn({ x: 0, y: 0, zoom: 0.7 }, { x: node.position.x + 140, y: node.position.y + 100 }, visible)
      : undefined;
  } else if (visible) {
    const all = boardBounds(document.nodes);
    viewport =
      fit === 'all' && all
        ? fitViewport(all, visible)
        : openViewport(
            document.nodes.filter((node) => FIRST_GROUP.includes(node.id)),
            visible,
          );
  }
  const arranged = document.nodes.find((node) => node.id === arrange);
  // The card being arranged or edited is brought into view horizontally.
  if (viewport && visible && arranged) {
    const box = nodeBox(arranged);
    viewport = { ...viewport, x: visible.width / 2 - (box.x + box.width / 2) * viewport.zoom };
  }
  const onStage = (event: LayoutChangeEvent) => {
    const { width, height, y } = event.nativeEvent.layout;
    setStage({ width, height, top: y });
  };
  return (
    <PoNativeProvider>
      <View style={styles.screen} onLayout={(event) => setScreenHeight(event.nativeEvent.layout.height)}>
        {host ? (
          <>
            <View style={styles.statusBar}>
              <Text style={styles.label}>9:41</Text>
            </View>
            <View style={styles.navBar}>
              <ChevronLeftIcon size={20} />
              <Text numberOfLines={1} style={[styles.label, styles.grow]}>
                page-map.canvas.json
              </Text>
            </View>
          </>
        ) : null}
        <View style={styles.chrome}>
          <View style={styles.titleRow}>
            <Text numberOfLines={1} style={[styles.boardTitle, styles.grow]}>
              {document.title}
            </Text>
            <Text style={styles.meta}>{stopped ? 'Not saved' : 'Saved'}</Text>
          </View>
          <SegmentedControl
            accessibilityLabel="View"
            options={[
              { value: 'map', label: 'Map' },
              { value: 'sequences', label: 'Sequences' },
              { value: 'threads', label: 'Threads' },
            ]}
            value={mode}
            onValueChange={() => undefined}
          />
          <View style={styles.bar}>
            <Tool
              label="Arrange"
              Icon={PointerIcon}
              selected={arrange !== undefined && sheet !== 'note'}
              disabled={stopped}
            />
            <Tool label="Comment" Icon={MessageIcon} disabled={stopped} />
            <Tool label="+ Note" Icon={NoteIcon} disabled={stopped} />
            <Tool label="Undo" Icon={UndoIcon} disabled={stopped} />
            <Tool label="More" Icon={KebabIcon} />
            <Tool
              label="Chat"
              Icon={SparklesIcon}
              selected={sheet === 'conversation'}
              accessibilityLabel="Open the conversation"
            />
          </View>
          {stopped ? (
            <View style={styles.stopped}>
              <Text style={styles.body}>Saving stopped. Your last change is still on this phone, not in the file.</Text>
              <View style={styles.actions}>
                <Button variant="outline" size="sm">
                  Reload board
                </Button>
                <Button variant="primary" size="sm">
                  Try again
                </Button>
              </View>
            </View>
          ) : null}
          {sequenceStep !== undefined ? (
            <View style={styles.stepper}>
              <Button variant="ghost" size="icon-md" accessibilityLabel="Previous step">
                <StepBackIcon size={16} />
              </Button>
              <View style={styles.grow}>
                <Text numberOfLines={1} style={styles.label}>
                  Sequence 1: Cold open → Problem → Product reveal → Call to action
                </Text>
                <Text numberOfLines={1} style={styles.meta}>
                  4 steps · Step {sequenceStep}.{' '}
                  {document.nodes.find((node) => node.id === CHAIN[sequenceStep - 1])?.label}
                </Text>
              </View>
              <Button variant="ghost" size="icon-md" accessibilityLabel="Next step">
                <StepForwardIcon size={16} />
              </Button>
            </View>
          ) : null}
        </View>
        <View style={styles.grow} onLayout={onStage}>
          {viewport ? (
            <CanvasSpatialStage
              document={document}
              previews={previews}
              mediaUri={mediaUri}
              viewport={viewport}
              selectedId={arrange}
              highlight={sequenceStep !== undefined ? new Set(CHAIN) : undefined}
              steps={
                sequenceStep !== undefined ? Object.fromEntries(CHAIN.map((id, index) => [id, index + 1])) : undefined
              }
              // A sheet covers the lower board, so its zoom buttons step aside; pinch still zooms.
              onZoomIn={sheet ? undefined : () => undefined}
              onZoomOut={sheet ? undefined : () => undefined}
              onFit={sheet ? undefined : () => undefined}
              bottomInset={inset + (arranged && !sheet ? 76 : 0)}
            />
          ) : null}
          {arranged && !sheet && viewport ? (
            <View style={styles.arrange}>
              <Text numberOfLines={1} style={[styles.label, styles.grow]}>
                Move {arranged.label}
              </Text>
              {(
                [
                  ['left', ChevronLeftIcon],
                  ['up', ChevronUpIcon],
                  ['down', ChevronDownIcon],
                  ['right', ChevronRightIcon],
                ] as const
              ).map(([direction, Icon]) => (
                <Button key={direction} variant="outline" size="icon-md" accessibilityLabel={`Move ${direction}`}>
                  <Icon size={16} />
                </Button>
              ))}
              <Button variant="danger-outline" size="icon-md" accessibilityLabel="Delete card">
                <TrashIcon size={16} color="red" />
              </Button>
            </View>
          ) : null}
        </View>
        {sheet ? <SheetContentFor sheet={sheet} mediaUri={mediaUri} /> : null}
      </View>
    </PoNativeProvider>
  );
}

export const SpatialZoomedLight = { render: () => <Spatial document={THREADS} /> };
export const SpatialZoomedDark = { render: () => <Spatial scheme="dark" document={THREADS} /> };
/** Zoomed out past 0.55x: cards turn into title tiles whose text stays readable. */
export const SpatialLowZoomLight = { render: () => <Spatial fit="all" /> };
export const SpatialLowZoomDark = { render: () => <Spatial scheme="dark" fit="all" /> };
/** Arrange: drag a card, or nudge it with the arrow buttons; Delete relies on Undo instead of a confirm. */
export const SpatialArrangeModeLight = { render: () => <Spatial arrange="checkout" /> };
export const SpatialArrangeModeDark = { render: () => <Spatial scheme="dark" arrange="checkout" /> };
export const SpatialSequenceStepperLight = {
  render: () => <Spatial document={STORYBOARD} previews={STORYBOARD_PREVIEWS} mode="sequences" sequenceStep={2} />,
};
export const SpatialSequenceStepperDark = {
  render: () => (
    <Spatial scheme="dark" document={STORYBOARD} previews={STORYBOARD_PREVIEWS} mode="sequences" sequenceStep={2} />
  ),
};
/** The host conversation at its 58% detent; the zoom cluster rides above it and the board stays live. */
export const SpatialConversationOpenLight = { render: () => <Spatial sheet="conversation" /> };
export const SpatialConversationOpenDark = { render: () => <Spatial scheme="dark" sheet="conversation" /> };
/** A refusal a retry will not fix: editing tools turn off until Try again or Reload. */
export const StoppedSaveLight = { render: () => <Spatial stopped /> };
export const StoppedSaveDark = { render: () => <Spatial scheme="dark" stopped /> };
/** + Note drops a note at the centre of view and opens its text at once. */
export const NoteEditorSheetLight = { render: () => <Spatial arrange="idea" sheet="note" /> };
export const NoteEditorSheetDark = { render: () => <Spatial scheme="dark" arrange="idea" sheet="note" /> };
/** More > Cards: every card as a list, to jump to one on a crowded board. */
export const CardsJumpSheetLight = { render: () => <Spatial sheet="cards" /> };
export const CardsJumpSheetDark = { render: () => <Spatial scheme="dark" sheet="cards" /> };
/** Tapping a connector's pill edits its label and kind, keeping its threads. */
export const EdgeEditSheetLight = { render: () => <Spatial sheet="edge" /> };
export const EdgeEditSheetDark = { render: () => <Spatial scheme="dark" sheet="edge" /> };
/** In the app: status bar inset and the session stack header sit above the board's own chrome. */
export const SpatialInHostLight = { render: () => <Spatial host /> };
export const SpatialInHostDark = { render: () => <Spatial scheme="dark" host /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    screen: { flex: 1, minHeight: 852, backgroundColor: theme.colors.bg },
    grow: { flex: 1, minWidth: 0 },
    statusBar: { height: 59, flexDirection: 'row', alignItems: 'center', paddingHorizontal: theme.spacing(8) },
    navBar: {
      height: 44,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    faint: { color: theme.colors.faint },
    chrome: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(3),
      paddingBottom: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    titleRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    boardTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    meta: text('sm', theme.colors.dim),
    label: { ...text('sm', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    body: text('base', theme.colors.text),
    danger: { ...text('base', theme.colors.red), marginLeft: theme.spacing(1.5) },
    bar: {
      flexDirection: 'row',
      padding: theme.spacing(1),
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.panel,
    },
    tool: {
      flex: 1,
      minWidth: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 2,
      paddingVertical: theme.spacing(1),
      borderRadius: theme.borderRadius.md,
    },
    toolSelected: { backgroundColor: theme.colors['tint-green'] },
    toolDisabled: { opacity: 0.4 },
    toolLabel: text('xs', theme.colors.dim),
    toolLabelSelected: { color: theme.colors.green, fontWeight: theme.fontWeight.semibold },
    stopped: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderWidth: 1,
      borderRadius: theme.borderRadius.md,
      borderColor: theme.colors['edge-red'],
      backgroundColor: theme.colors['tint-red'],
    },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
    stepper: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    arrange: {
      position: 'absolute',
      left: theme.spacing(3),
      right: theme.spacing(3),
      bottom: theme.spacing(3),
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      padding: theme.spacing(2),
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.panel,
    },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingBottom: theme.spacing(8),
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderTopWidth: 1,
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.bg,
    },
    sheetTall: { height: `${CONVERSATION_DETENT * 100}%`, paddingBottom: theme.spacing(6) },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 5,
      borderRadius: 3,
      marginTop: theme.spacing(2),
      backgroundColor: theme.colors.border,
    },
    sheetHead: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: theme.spacing(5),
      paddingRight: theme.spacing(2),
      paddingVertical: theme.spacing(1),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    sheetTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    sheetBody: { gap: theme.spacing(3), padding: theme.spacing(4) },
    noteField: { minHeight: 96 },
    bubble: {
      alignSelf: 'flex-start',
      maxWidth: '85%',
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.panel,
    },
    bubbleMine: { alignSelf: 'flex-end', backgroundColor: theme.colors['tint-green'] },
    composer: {
      height: 44,
      justifyContent: 'center',
      marginHorizontal: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    list: { paddingHorizontal: theme.spacing(3), paddingTop: theme.spacing(2) },
    cardRow: {
      minHeight: 52,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    thumb: { width: 36, height: 36, borderRadius: theme.borderRadius.md },
    thumbEmpty: { backgroundColor: theme.colors.deep, borderWidth: 1, borderColor: theme.colors['border-soft'] },
  };
});
