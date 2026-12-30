import { useT } from '@agimon-ai/po-core/native';
import {
  BoxIcon,
  Button,
  EditIcon,
  FileIcon,
  FitIcon,
  fontOf,
  type IconProps,
  ImageIcon,
  MessageIcon,
  MinusIcon,
  PaletteIcon,
  PlayCircleIcon,
  PlusIcon,
} from '@agimon-ai/po-native-components';
import type { NativeColorToken, PoNativeTheme } from '@agimon-ai/po-theme';
import { type ComponentType, type ReactNode, memo, useMemo, useState } from 'react';
import { Image, type ImageStyle, Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import {
  type CanvasBoardBox,
  type CanvasBoardComment,
  type CanvasBoardDocument,
  type CanvasBoardEdge,
  type CanvasBoardPoint,
  edgeRoute,
  nodeBox,
} from '../../../../../types/canvasBoard';
import type { CanvasNodeTypeContribution } from '../../../../../types/canvasNodeType';
import { nativePreviewSummary } from '../_lib/canvasBoardApi.native';
import { commentPins } from '../_lib/canvasBoardEdits';
import { type CanvasViewport, isCompact, toScreen } from '../_lib/canvasSpatial';
import {
  buildCanvasView,
  type CanvasNodePreview,
  type CanvasView,
  formatTimecode,
  relationAnnouncement,
} from '../_lib/canvasView';
import type { CanvasMediaRef } from './CanvasBoard.native';

/**
 * The phone's board drawn in space: cards where the file places them, connectors between them, and a screen-space
 * overlay for connector pills, thread pins, and step badges so every tap target stays 44pt at any zoom.
 *
 * DESIGN PATTERNS:
 * - Presentational. The container owns the viewport, selection, and edits; this draws them.
 * - The card layer sits in a zero-size view scaled about its origin, so board points need no per-card maths.
 * - Dashes and arrows are small Views, never `borderStyle: 'dashed'`, which draws unevenly on one side.
 *
 * AVOID:
 * - Text in the overlay that scales with zoom. The overlay is screen-space on purpose.
 */

/** A bounded file may still fail to decode on the phone. Keep the text fallback available. */
export function CanvasPreviewImage({ uri, style, fallback }: { uri: string; style: ImageStyle; fallback: ReactNode }) {
  const [failed, setFailed] = useState<string>();
  return failed === uri ? (
    fallback
  ) : (
    <Image
      accessibilityIgnoresInvertColors
      source={{ uri }}
      resizeMode="contain"
      style={style}
      onError={() => setFailed(uri)}
    />
  );
}

export interface CanvasSpatialStageProps {
  document: CanvasBoardDocument;
  previews?: Readonly<Record<string, CanvasNodePreview>>;
  mediaUri?: (media: CanvasMediaRef) => string | undefined;
  nodeTypes?: readonly CanvasNodeTypeContribution[];
  sessionId?: string;
  viewport: CanvasViewport;
  selectedId?: string;
  onSelect?: (nodeId: string) => void;
  /** Cards outside this set draw dimmed, such as every card off the active sequence. */
  highlight?: ReadonlySet<string>;
  /** Step numbers by card, drawn as badges on the active sequence. */
  steps?: Readonly<Record<string, number>>;
  onEdgePress?: (edgeId: string) => void;
  onThreadPress?: (threadId: string) => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onFit?: () => void;
  /** Screen points kept clear at the bottom, such as a conversation sheet, so the zoom cluster sits above it. */
  bottomInset?: number;
}

const TYPE_ICON: Record<string, ComponentType<IconProps>> = {
  artifact: FileIcon,
  story: PaletteIcon,
  frame: PlayCircleIcon,
  note: EditIcon,
};
const MEDIA_ICON: Record<CanvasMediaRef['kind'], ComponentType<IconProps>> = {
  image: ImageIcon,
  video: PlayCircleIcon,
  pdf: FileIcon,
};
const PIN_TONE: Record<CanvasBoardComment['status'], NativeColorToken> = {
  open: 'yellow',
  asked: 'magenta',
  replied: 'green',
  resolved: 'faint',
};
const LINE = 2;
const DASH = 8;
const GAP = 6;
const ARROW = 10;
const TITLE_HEIGHT = 40;
/** The smallest card title, in screen points. */
const MIN_TITLE = 13;

interface Segment {
  key: string;
  from: CanvasBoardPoint;
  to: CanvasBoardPoint;
}

/** Splits a route into drawable pieces: whole segments, or dashes for a link. */
function pieces(id: string, route: readonly CanvasBoardPoint[], dashed: boolean, zoom: number): Segment[] {
  return route.slice(1).flatMap((to, index) => {
    const from = route[index];
    if (!from) return [];
    if (!dashed) return [{ key: `${id}-${index}`, from, to }];
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const dash = DASH / zoom;
    const step = (DASH + GAP) / zoom;
    const count = Math.max(1, Math.ceil(length / step));
    return Array.from({ length: count }, (_, n) => {
      const start = Math.min(length, n * step) / length;
      const end = Math.min(length, n * step + dash) / length;
      return {
        key: `${id}-${index}-${n}`,
        from: { x: from.x + (to.x - from.x) * start, y: from.y + (to.y - from.y) * start },
        to: { x: from.x + (to.x - from.x) * end, y: from.y + (to.y - from.y) * end },
      };
    });
  });
}

function Line({
  from,
  to,
  width,
  color,
}: {
  from: CanvasBoardPoint;
  to: CanvasBoardPoint;
  width: number;
  color: string;
}) {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        left: (from.x + to.x) / 2 - length / 2,
        top: (from.y + to.y) / 2 - width / 2,
        width: length,
        height: width,
        backgroundColor: color,
        transform: [{ rotate: `${angle}rad` }],
      }}
    />
  );
}

function Arrow({
  from,
  to,
  size,
  color,
}: {
  from: CanvasBoardPoint;
  to: CanvasBoardPoint;
  size: number;
  color: string;
}) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        // The tip sits on the target: the box centre is half a size back along the line, and it rotates about that centre.
        left: to.x - (Math.cos(angle) * size) / 2 - size / 2,
        top: to.y - (Math.sin(angle) * size) / 2 - size * 0.6,
        width: 0,
        height: 0,
        borderLeftWidth: size,
        borderTopWidth: size * 0.6,
        borderBottomWidth: size * 0.6,
        borderLeftColor: color,
        borderTopColor: 'transparent',
        borderBottomColor: 'transparent',
        transform: [{ rotate: `${angle}rad` }],
      }}
    />
  );
}

/** The middle of a route: its middle corner, or the centre of its middle segment. */
function middle(route: readonly CanvasBoardPoint[]): CanvasBoardPoint {
  const half = Math.floor(route.length / 2);
  const a = route[half - (route.length % 2 === 0 ? 1 : 0)] ?? { x: 0, y: 0 };
  const b = route[half] ?? a;
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

interface CardLayerProps {
  document: CanvasBoardDocument;
  view: CanvasView;
  previews?: CanvasSpatialStageProps['previews'];
  mediaUri?: CanvasSpatialStageProps['mediaUri'];
  nodeTypes?: CanvasSpatialStageProps['nodeTypes'];
  sessionId?: string;
  zoom: number;
  selectedId?: string;
  highlight?: ReadonlySet<string>;
  onSelect?: (nodeId: string) => void;
  routes: Map<string, CanvasBoardPoint[]>;
}

/** Cards and connectors in board units. Memoized, so a pan that only moves the layer redraws nothing inside it. */
const CardLayer = memo(function CardLayer({
  document,
  view,
  previews,
  mediaUri,
  nodeTypes,
  sessionId,
  zoom,
  selectedId,
  highlight,
  onSelect,
  routes,
}: CardLayerProps) {
  const t = useT();
  const { theme } = useUnistyles();
  const compact = isCompact(zoom);
  // Titles never draw below the smallest readable size on screen, however far the board is zoomed out.
  const titleSize = {
    fontSize: Math.max(theme.fontSize.base, MIN_TITLE / zoom),
    lineHeight: Math.max(theme.lineHeight.base, (MIN_TITLE + 4) / zoom),
  };
  const lit = (edge: CanvasBoardEdge) => !highlight || (highlight.has(edge.source) && highlight.has(edge.target));
  const edgeColor = (edge: CanvasBoardEdge) =>
    !lit(edge) ? theme.colors['border-soft'] : edge.kind === 'sequence' ? theme.colors.green : theme.colors.dim;
  return (
    <>
      {document.edges.map((edge) => {
        const route = routes.get(edge.id);
        if (!route) return null;
        const color = edgeColor(edge);
        const last = route.at(-1);
        const before = route.at(-2);
        return (
          <View key={edge.id} pointerEvents="none">
            {pieces(edge.id, route, (edge.kind ?? 'link') === 'link', zoom).map((piece) => (
              <Line key={piece.key} from={piece.from} to={piece.to} width={LINE / zoom} color={color} />
            ))}
            {last && before ? <Arrow from={before} to={last} size={ARROW / zoom} color={color} /> : null}
          </View>
        );
      })}
      {document.nodes.map((node) => {
        const box = nodeBox(node);
        const viewNode = view.nodes[node.id];
        const preview = previews?.[node.id];
        const customType = preview?.kind === 'custom' ? preview.type : undefined;
        const fill = nodeTypes?.find((entry) => entry.type === node.type || entry.type === customType);
        const Body = fill?.render;
        const summary = nativePreviewSummary(node, preview);
        const uri = summary.media && mediaUri?.(summary.media);
        const selected = node.id === selectedId;
        const dimmed = highlight !== undefined && !highlight.has(node.id);
        const media = summary.media;
        const Icon = media ? MEDIA_ICON[media.kind] : (TYPE_ICON[node.type] ?? BoxIcon);
        const tag =
          media?.kind === 'video' ? formatTimecode(media.timeSeconds ?? 0) : media?.kind === 'pdf' ? 'PDF' : undefined;
        const title = node.label || fill?.label || viewNode?.title || node.id;
        const fallback = summary.excerpt ? (
          <View style={[styles.preview, styles.excerptBox]}>
            <Text numberOfLines={6} style={styles.excerpt}>
              {summary.excerpt}
            </Text>
          </View>
        ) : (
          <View style={[styles.preview, styles.placeholder]}>
            <Icon size={28} color="dim" />
            {tag ? <Text style={styles.tag}>{tag}</Text> : null}
          </View>
        );
        return (
          <Pressable
            key={node.id}
            accessibilityRole="button"
            accessibilityLabel={viewNode ? relationAnnouncement(viewNode, t) : title}
            accessibilityHint={t(
              'infiniteCanvas.ui.opensDetailsConnectionsAndOpenInAuthor',
              'Opens details, connections, and Open in Author',
            )}
            accessibilityState={{ selected }}
            onPress={() => onSelect?.(node.id)}
            style={[
              styles.card,
              node.type === 'note' && styles.note,
              selected && styles.cardSelected,
              dimmed && styles.dimmed,
              { left: box.x, top: box.y, width: box.width, height: box.height, borderWidth: (selected ? 2 : 1) / zoom },
            ]}
          >
            {compact ? (
              <View style={[styles.compact, { padding: 8 / zoom }]}>
                <Text numberOfLines={2} style={[styles.compactTitle, { fontSize: 15 / zoom, lineHeight: 20 / zoom }]}>
                  {title}
                </Text>
              </View>
            ) : node.type === 'note' && !Body ? (
              <Text numberOfLines={5} style={styles.noteText}>
                {node.text ?? ''}
              </Text>
            ) : (
              <>
                {Body ? (
                  <View style={styles.preview}>
                    <Body
                      node={node}
                      preview={preview}
                      mediaUrl={uri}
                      sessionId={sessionId}
                      width={box.width}
                      height={box.height - TITLE_HEIGHT}
                    />
                  </View>
                ) : uri ? (
                  <CanvasPreviewImage uri={uri} style={styles.preview} fallback={fallback} />
                ) : (
                  fallback
                )}
                <View style={styles.titleBar}>
                  <Text numberOfLines={1} style={[styles.title, titleSize]}>
                    {title}
                  </Text>
                </View>
              </>
            )}
          </Pressable>
        );
      })}
    </>
  );
});

export function CanvasSpatialStage({
  document,
  previews,
  mediaUri,
  nodeTypes,
  sessionId,
  viewport,
  selectedId,
  onSelect,
  highlight,
  steps,
  onEdgePress,
  onThreadPress,
  onZoomIn,
  onZoomOut,
  onFit,
  bottomInset = 0,
}: CanvasSpatialStageProps) {
  const t = useT();
  const view = useMemo(() => buildCanvasView(document, t), [document, t]);
  const boxes = useMemo(
    () => new Map<string, CanvasBoardBox>(document.nodes.map((node) => [node.id, nodeBox(node)])),
    [document.nodes],
  );
  const routes = useMemo(() => {
    const out = new Map<string, CanvasBoardPoint[]>();
    for (const edge of document.edges) {
      const route = edgeRoute(edge, boxes);
      if (route) out.set(edge.id, route);
    }
    return out;
  }, [document.edges, boxes]);
  const pins = useMemo(
    () => commentPins(document.comments ?? [], document.edges, (id) => boxes.get(id)),
    [document.comments, document.edges, boxes],
  );
  return (
    <View style={styles.stage}>
      <View
        style={[
          styles.layer,
          { transform: [{ translateX: viewport.x }, { translateY: viewport.y }, { scale: viewport.zoom }] },
        ]}
      >
        <CardLayer
          document={document}
          view={view}
          previews={previews}
          mediaUri={mediaUri}
          nodeTypes={nodeTypes}
          sessionId={sessionId}
          zoom={viewport.zoom}
          selectedId={selectedId}
          highlight={highlight}
          onSelect={onSelect}
          routes={routes}
        />
      </View>
      {document.edges.map((edge) => {
        const route = routes.get(edge.id);
        if (!route) return null;
        const at = toScreen(viewport, middle(route));
        const dimmed = highlight !== undefined && !(highlight.has(edge.source) && highlight.has(edge.target));
        const source = view.nodes[edge.source]?.title ?? edge.source;
        const target = view.nodes[edge.target]?.title ?? edge.target;
        return (
          <Pressable
            key={edge.id}
            accessibilityRole="button"
            accessibilityLabel={t('infiniteCanvas.ui.editConnectionBetween', 'Edit connection {source} to {target}', {
              source,
              target,
            })}
            onPress={() => onEdgePress?.(edge.id)}
            style={[styles.hit, { left: at.x - 22, top: at.y - 22 }, dimmed && styles.dimmed]}
          >
            {/* Compact tiles leave no room for labels, so a connector keeps only its tap dot. */}
            {edge.label && !isCompact(viewport.zoom) ? (
              <View style={styles.pill}>
                <Text numberOfLines={1} style={styles.pillText}>
                  {edge.label}
                </Text>
              </View>
            ) : (
              <View style={styles.dot} />
            )}
          </Pressable>
        );
      })}
      {steps
        ? Object.entries(steps).map(([nodeId, step]) => {
            const box = boxes.get(nodeId);
            if (!box) return null;
            const at = toScreen(viewport, box);
            return (
              <View
                key={`step-${nodeId}`}
                pointerEvents="none"
                style={[styles.step, { left: at.x - 12, top: at.y - 12 }]}
              >
                <Text style={styles.stepText}>{step}</Text>
              </View>
            );
          })
        : null}
      {pins.map((pin) => {
        const at = toScreen(viewport, pin);
        return (
          <Pressable
            key={pin.comment.id}
            accessibilityRole="button"
            accessibilityLabel={t('infiniteCanvas.ui.openThread', 'Open thread')}
            onPress={() => onThreadPress?.(pin.comment.id)}
            style={[styles.hit, { left: at.x + pin.shift.x - 22, top: at.y + pin.shift.y - 22 }]}
          >
            <View style={[styles.pin, pin.comment.status === 'resolved' && styles.pinResolved]}>
              <MessageIcon size={14} color={PIN_TONE[pin.comment.status]} />
            </View>
          </Pressable>
        );
      })}
      {onZoomIn || onZoomOut || onFit ? (
        <View style={[styles.zoom, { bottom: bottomInset + 12 }]}>
          <Button
            variant="ghost"
            size="icon-md"
            style={styles.zoomButton}
            accessibilityLabel={t('infiniteCanvas.ui.zoomOut', 'Zoom out')}
            onPress={onZoomOut}
          >
            <MinusIcon size={16} />
          </Button>
          <Button
            variant="ghost"
            size="icon-md"
            style={styles.zoomButton}
            accessibilityLabel={t('infiniteCanvas.ui.fitBoard', 'Fit board')}
            onPress={onFit}
          >
            <FitIcon size={16} />
          </Button>
          <Button
            variant="ghost"
            size="icon-md"
            style={styles.zoomButton}
            accessibilityLabel={t('infiniteCanvas.ui.zoomIn', 'Zoom in')}
            onPress={onZoomIn}
          >
            <PlusIcon size={16} />
          </Button>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  stage: { flex: 1, overflow: 'hidden', backgroundColor: theme.colors.deep },
  layer: { position: 'absolute', left: 0, top: 0, width: 0, height: 0, overflow: 'visible' },
  card: {
    position: 'absolute',
    overflow: 'hidden',
    borderRadius: theme.borderRadius.lg,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  note: { backgroundColor: theme.colors['tint-yellow'], borderColor: theme.colors['edge-yellow'] },
  cardSelected: { borderColor: theme.colors.green },
  dimmed: { opacity: 0.35 },
  compact: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  compactTitle: {
    textAlign: 'center',
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
  },
  preview: { flex: 1, width: '100%', backgroundColor: theme.colors.deep },
  placeholder: { alignItems: 'center', justifyContent: 'center', gap: theme.spacing(1) },
  excerptBox: { padding: theme.spacing(3), backgroundColor: theme.colors.panel },
  excerpt: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  tag: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  titleBar: {
    height: TITLE_HEIGHT,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(3),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
  },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  noteText: {
    padding: theme.spacing(3),
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
  hit: { position: 'absolute', minWidth: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pill: {
    maxWidth: 140,
    paddingHorizontal: theme.spacing(2.5),
    paddingVertical: theme.spacing(1),
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  pillText: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
  dot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: theme.colors.dim,
    backgroundColor: theme.colors.panel,
  },
  step: {
    position: 'absolute',
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.green,
  },
  stepText: {
    color: theme.colors.bg,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
    fontWeight: theme.fontWeight.semibold,
  },
  pin: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  pinResolved: { opacity: 0.6 },
  zoomButton: { width: 44, height: 44 },
  zoom: {
    position: 'absolute',
    right: theme.spacing(3),
    flexDirection: 'row',
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
}));
