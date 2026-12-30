import { useT } from '@agimon-ai/po-core/native';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { type GestureResponderEvent, Pressable, type StyleProp, Text, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';

/** One note pinned to the content, with an optional stroke, in fractions (0 to 1) of the surface's width and height. */
export interface AnnotationMark {
  id: string;
  x: number;
  y: number;
  /** The short text drawn on the pin, such as "1". */
  label: string;
  /** What a screen reader announces for the pin, such as the note text. */
  description?: string;
  /** Optional normalized freehand stroke. At most 128 finite points are rendered. */
  points?: readonly { x: number; y: number }[];
  /** A translucent, thick rose stroke over the content. */
  highlight?: boolean;
}

export interface AnnotationSurfaceProps {
  /** The content being marked up: an image, a page, a block of text. */
  children: ReactNode;
  marks: readonly AnnotationMark[];
  selectedId?: string;
  /** A tap places a note there. Without onPlace or onDraw the surface is read-only. */
  onPlace?: (point: { x: number; y: number }) => void;
  /** Enables drawing instead of tap placement. Receives 2 to 128 finite [0,1] points only on a completed stroke. */
  onDraw?: (points: { x: number; y: number }[]) => void;
  onSelectMark?: (id: string) => void;
  /** What the content is, such as "hero.png". */
  accessibilityLabel: string;
  /** Image surfaces can pinch and move with two fingers on both native platforms. */
  zoomable?: boolean;
  /** Explicit one-finger pan instead of placing or drawing marks. */
  navigation?: boolean;
  /** Controlled transform. Origins are unscaled RN layout positions, not raster pixels. */
  viewport?: { zoom: number; originX: number; originY: number };
  /** Render the in-progress stroke as a highlight. */
  drawingHighlight?: boolean;
  /** Viewport dimensions and source-layout-to-viewport transform, all in RN layout units, not raster pixels. */
  onViewportChange?: (viewport: {
    width: number;
    height: number;
    zoom: number;
    originX: number;
    originY: number;
  }) => void;
  style?: StyleProp<ViewStyle>;
}

const clamp = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
const MAX_POINTS = 128;
type Point = { x: number; y: number };

function Stroke({
  points,
  width,
  height,
  highlight = false,
}: {
  points: readonly Point[];
  width: number;
  height: number;
  highlight?: boolean;
}) {
  const thickness = highlight ? 16 : 3;
  // Slice before processing so even externally supplied strokes have bounded work.
  const bounded = points.slice(0, MAX_POINTS);
  return bounded.map((point, index) => {
    const previous = bounded[index - 1];
    if (!previous || ![point.x, point.y, previous.x, previous.y].every(Number.isFinite)) return null;
    const x = clamp(previous.x) * width;
    const y = clamp(previous.y) * height;
    const dx = clamp(point.x) * width - x;
    const dy = clamp(point.y) * height - y;
    const length = Math.hypot(dx, dy);
    return (
      <View
        key={index}
        style={[
          styles.segment,
          highlight && styles.highlight,
          {
            left: x + dx / 2 - length / 2,
            top: y + dy / 2 - thickness / 2,
            width: length,
            transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
          },
        ]}
      />
    );
  });
}

/**
 * Tap to pin a note on whatever it wraps. Each pin is its own 44pt button, so a
 * screen reader can reach every note; the surface's own element sits behind the
 * content, so text and controls inside stay readable, and activating it places a
 * note at its centre.
 */
export function AnnotationSurface({
  children,
  marks,
  selectedId,
  onPlace,
  onDraw,
  onSelectMark,
  accessibilityLabel,
  zoomable = false,
  onViewportChange,
  navigation = false,
  viewport: controlledViewport,
  drawingHighlight = false,
  style,
}: AnnotationSurfaceProps) {
  const t = useT();
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [viewport, setViewport] = useState({ scale: 1, x: 0, y: 0 });
  const transform = useRef(viewport);
  const pinch = useRef<{
    count: number;
    focalX: number;
    focalY: number;
    distance: number;
    x: number;
    y: number;
    scale: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const suppressTap = useRef(false);
  const pressedPoint = useRef<Point | undefined>(undefined);
  const navigating = useRef(false);
  const reportViewport = (next: typeof viewport, dimensions = size) => {
    onViewportChange?.({
      ...dimensions,
      zoom: next.scale,
      originX: (dimensions.width * (1 - next.scale)) / 2 + next.x,
      originY: (dimensions.height * (1 - next.scale)) / 2 + next.y,
    });
  };
  const boundViewport = (request: NonNullable<AnnotationSurfaceProps['viewport']>, dimensions = size) => {
    const scale = zoomable && Number.isFinite(request.zoom) ? Math.max(1, Math.min(4, request.zoom)) : 1;
    const maxX = (dimensions.width * (scale - 1)) / 2;
    const maxY = (dimensions.height * (scale - 1)) / 2;
    return {
      scale,
      x: Math.max(-maxX, Math.min(maxX, (Number.isFinite(request.originX) ? request.originX : 0) + maxX)),
      y: Math.max(-maxY, Math.min(maxY, (Number.isFinite(request.originY) ? request.originY : 0) + maxY)),
    };
  };
  const resetViewport = (dimensions = size) => {
    pinch.current = null;
    transform.current = boundViewport(controlledViewport ?? { zoom: 1, originX: 0, originY: 0 }, dimensions);
    setViewport(transform.current);
    reportViewport(transform.current, dimensions);
  };
  // Layout effects publish programmatic zoom/Fit/focus before a parent's capture effect.
  useLayoutEffect(() => {
    const next = boundViewport(controlledViewport ?? { zoom: 1, originX: 0, originY: 0 });
    // A controlled parent's gesture echo is not a new navigation command.
    if (
      next.scale !== transform.current.scale ||
      Math.abs(next.x - transform.current.x) > 1e-6 ||
      Math.abs(next.y - transform.current.y) > 1e-6
    )
      resetViewport();
  }, [zoomable, controlledViewport?.zoom, controlledViewport?.originX, controlledViewport?.originY]);
  useLayoutEffect(() => {
    reportViewport(transform.current);
  }, [size, onViewportChange]);
  const sourcePoint = (x: number, y: number) => {
    const current = transform.current;
    return {
      x: clamp((x - size.width / 2 - current.x) / current.scale / size.width + 0.5),
      y: clamp((y - size.height / 2 - current.y) / current.scale / size.height + 0.5),
    };
  };
  const moveViewport = (event: GestureResponderEvent) => {
    const { touches } = event.nativeEvent;
    const [first, second] = touches;
    const count = touches.length;
    if (!zoomable || !first || (count !== 2 && !(navigation && count === 1)) || size.width <= 0 || size.height <= 0) {
      pinch.current = null;
      return;
    }
    cancel();
    suppressTap.current = true;
    const x = second ? (first.pageX + second.pageX) / 2 : first.pageX;
    const y = second ? (first.pageY + second.pageY) / 2 : first.pageY;
    const distance = second ? Math.hypot(first.pageX - second.pageX, first.pageY - second.pageY) : 1;
    if (![x, y, distance].every(Number.isFinite) || distance <= 0) {
      pinch.current = null;
      return;
    }
    if (!pinch.current || pinch.current.count !== count) {
      // Touch locations are frame-local; page positions are used only for movement deltas.
      const focalX = Number.isFinite(first.locationX) ? first.locationX + x - first.pageX : x;
      const focalY = Number.isFinite(first.locationY) ? first.locationY + y - first.pageY : y;
      pinch.current = {
        count,
        focalX,
        focalY,
        x,
        y,
        distance,
        scale: transform.current.scale,
        offsetX: transform.current.x,
        offsetY: transform.current.y,
      };
      return;
    }
    const start = pinch.current;
    const scale = Math.max(1, Math.min(4, (start.scale * distance) / start.distance));
    const ratio = scale / start.scale;
    const maxX = (size.width * (scale - 1)) / 2;
    const maxY = (size.height * (scale - 1)) / 2;
    transform.current = {
      scale,
      x: Math.max(
        -maxX,
        Math.min(maxX, start.offsetX * ratio + (start.focalX - size.width / 2) * (1 - ratio) + x - start.x),
      ),
      y: Math.max(
        -maxY,
        Math.min(maxY, start.offsetY * ratio + (start.focalY - size.height / 2) * (1 - ratio) + y - start.y),
      ),
    };
    // Publish synchronously so capture can reject a gesture even before React renders it.
    reportViewport(transform.current);
    setViewport(transform.current);
  };
  const [live, setLive] = useState<readonly Point[]>([]);
  const stroke = useRef<Point[] | null>(null);
  // Callers pass inline callbacks, so a new identity is not a new tool: only switching drawing off or on cancels.
  const draw = useRef(onDraw);
  draw.current = onDraw;
  const drawing = onDraw !== undefined;
  const cancel = () => {
    stroke.current = null;
    pressedPoint.current = undefined;
    setLive([]);
  };
  useEffect(() => {
    stroke.current = null;
    setLive([]);
    return () => {
      stroke.current = null;
    };
  }, [
    drawing,
    navigation,
    drawingHighlight,
    controlledViewport?.zoom,
    controlledViewport?.originX,
    controlledViewport?.originY,
  ]);
  const append = (event: GestureResponderEvent) => {
    if (!stroke.current || !draw.current) return cancel();
    const { locationX, locationY, touches } = event.nativeEvent;
    if (
      touches.length > 1 ||
      ![locationX, locationY, size.width, size.height].every(Number.isFinite) ||
      size.width <= 0 ||
      size.height <= 0
    )
      return cancel();
    const point = sourcePoint(locationX, locationY);
    const last = stroke.current[stroke.current.length - 1];
    if (last?.x === point.x && last.y === point.y) return;
    // Keep the start and a bounded prefix; update the last point once full.
    if (stroke.current.length < MAX_POINTS) stroke.current.push(point);
    else stroke.current[MAX_POINTS - 1] = point;
    setLive([...stroke.current]);
  };
  const place = (event: GestureResponderEvent) => {
    if (!onPlace || onDraw || navigation || suppressTap.current) return;
    const { locationX, locationY } = event.nativeEvent;
    const known = size.width > 0 && size.height > 0 && Number.isFinite(locationX) && Number.isFinite(locationY);
    const point = known ? sourcePoint(locationX, locationY) : (pressedPoint.current ?? { x: 0.5, y: 0.5 });
    pressedPoint.current = undefined;
    selectionTick();
    onPlace(point);
  };
  return (
    <View
      style={[styles.frame, zoomable && { overflow: 'hidden' }, style]}
      onStartShouldSetResponderCapture={(event) => zoomable && (navigation || event.nativeEvent.touches.length > 1)}
      onMoveShouldSetResponderCapture={(event) => zoomable && (navigation || event.nativeEvent.touches.length > 1)}
      onResponderGrant={
        zoomable
          ? (event) => {
              cancel();
              navigating.current = true;
              suppressTap.current = true;
              moveViewport(event);
            }
          : undefined
      }
      onResponderStart={
        zoomable
          ? (event) => {
              cancel();
              moveViewport(event);
            }
          : undefined
      }
      onResponderEnd={
        zoomable
          ? (event) => {
              cancel();
              moveViewport(event);
            }
          : undefined
      }
      onResponderMove={zoomable ? moveViewport : undefined}
      onResponderRelease={
        zoomable
          ? () => {
              navigating.current = false;
              pinch.current = null;
            }
          : undefined
      }
      onResponderTerminationRequest={() => true}
      onResponderTerminate={
        zoomable
          ? () => {
              navigating.current = false;
              pinch.current = null;
              cancel();
            }
          : undefined
      }
      onLayout={(event) => {
        cancel();
        const { width, height } = event.nativeEvent.layout;
        const dimensions = {
          width: Number.isFinite(width) ? Math.max(0, width) : 0,
          height: Number.isFinite(height) ? Math.max(0, height) : 0,
        };
        resetViewport(dimensions);
        setSize(dimensions);
      }}
    >
      <View
        pointerEvents="none"
        style={styles.overlay}
        accessible
        accessibilityRole={onPlace && !onDraw ? 'button' : 'image'}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={
          onPlace && !onDraw
            ? t(
                'nativeComponents.annotation.placeHint',
                'Double tap to add a note here. Use the Note on whole image action to mark the whole image.',
              )
            : undefined
        }
        accessibilityActions={
          onPlace
            ? [
                ...(onDraw ? [] : [{ name: 'activate' }]),
                {
                  name: 'noteWholeImage',
                  label: t('nativeComponents.annotation.noteWholeImage', 'Note on whole image'),
                },
              ]
            : undefined
        }
        onAccessibilityAction={(event) => {
          const { actionName } = event.nativeEvent;
          if (actionName === 'noteWholeImage' || (actionName === 'activate' && !onDraw)) onPlace?.({ x: 0.5, y: 0.5 });
        }}
      />
      <Pressable
        accessible={false}
        disabled={!onPlace || !!onDraw || navigation}
        onPressIn={(event) => {
          pressedPoint.current = undefined;
          if (navigating.current) return;
          suppressTap.current = false;
          // react-native-web onPress is a MouseEvent; its responder start retains the native location.
          const { locationX, locationY } = event.nativeEvent;
          if (size.width > 0 && size.height > 0 && Number.isFinite(locationX) && Number.isFinite(locationY))
            pressedPoint.current = sourcePoint(locationX, locationY);
        }}
        onPress={place}
      >
        {/* Zoomed content is only a picture, so every touch maps through the frame. At 1x it keeps its own controls, such as PDF page buttons. */}
        <View
          pointerEvents={zoomable && viewport.scale > 1 ? 'none' : 'auto'}
          style={
            zoomable
              ? { transform: [{ translateX: viewport.x }, { translateY: viewport.y }, { scale: viewport.scale }] }
              : undefined
          }
        >
          {children}
          <View pointerEvents="none" accessible={false} style={styles.overlay}>
            {marks.map(
              (mark) =>
                mark.points && (
                  <Stroke
                    key={mark.id}
                    points={mark.points}
                    width={size.width}
                    height={size.height}
                    highlight={mark.highlight}
                  />
                ),
            )}
            {onDraw && <Stroke points={live} width={size.width} height={size.height} highlight={drawingHighlight} />}
          </View>
        </View>
      </Pressable>
      {onDraw && !navigation && (
        <View
          accessible={false}
          // Only JS responder props, which Fabric may flatten out of the native tree; keep it hit-testable.
          collapsable={false}
          style={styles.overlay}
          onStartShouldSetResponder={() => true}
          onResponderGrant={(event) => {
            stroke.current = [];
            append(event);
          }}
          onResponderStart={(event) => {
            if (event.nativeEvent.touches.length > 1) cancel();
          }}
          onResponderMove={append}
          onResponderRelease={(event) => {
            append(event);
            const points = stroke.current;
            cancel();
            if (
              points &&
              points.length >= 2 &&
              points.some((point) => point.x !== points[0].x || point.y !== points[0].y)
            ) {
              draw.current?.(points);
            }
          }}
          onResponderTerminationRequest={() => true}
          onResponderTerminate={cancel}
        />
      )}
      {marks.map((mark) => {
        const selected = mark.id === selectedId;
        return (
          <Pressable
            key={mark.id}
            accessibilityRole="button"
            accessibilityLabel={
              mark.description
                ? t('nativeComponents.annotation.markDescribed', 'Note {label}: {description}', {
                    label: mark.label,
                    description: mark.description,
                  })
                : t('nativeComponents.annotation.mark', 'Note {label}', { label: mark.label })
            }
            accessibilityState={{ selected }}
            onPress={() => onSelectMark?.(mark.id)}
            style={[
              styles.hit,
              zoomable
                ? {
                    left: size.width / 2 + (clamp(mark.x) - 0.5) * size.width * viewport.scale + viewport.x,
                    top: size.height / 2 + (clamp(mark.y) - 0.5) * size.height * viewport.scale + viewport.y,
                  }
                : { left: `${clamp(mark.x) * 100}%`, top: `${clamp(mark.y) * 100}%` },
            ]}
          >
            <View style={[styles.pin, selected && styles.pinSelected]}>
              <Text style={[styles.label, selected && styles.labelSelected]}>{mark.label}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

const HIT = 44;
const PIN = 28;

const styles = StyleSheet.create((theme) => ({
  frame: { position: 'relative', alignSelf: 'stretch' },
  overlay: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  segment: { position: 'absolute', height: 3, borderRadius: 1.5, backgroundColor: theme.colors.magenta },
  highlight: { height: 16, borderRadius: 8, opacity: 0.3 },
  hit: {
    position: 'absolute',
    width: HIT,
    height: HIT,
    marginLeft: -HIT / 2,
    marginTop: -HIT / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pin: {
    width: PIN,
    height: PIN,
    borderRadius: PIN / 2,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    borderColor: theme.colors.magenta,
    backgroundColor: theme.colors.bg,
  },
  pinSelected: { backgroundColor: theme.colors.magenta },
  label: {
    color: theme.colors.magenta,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
  },
  labelSelected: { color: theme.colors.bg },
}));
