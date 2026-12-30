import { runBrowserCallback, useT } from '@agimon-ai/po-core/native';
import { fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ComponentRef, type ReactNode, type RefObject, useLayoutEffect, useMemo, useRef } from 'react';
import {
  Image,
  Pressable,
  ScrollView,
  Text,
  View,
  useWindowDimensions,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AUTHOR_GRID_COLUMNS, AUTHOR_GRID_SIZE } from '../_lib/authorGridCells';
import type { NativeAuthorGridSnapshot } from '../_lib/authorNativeGrid';
import type { AuthorViewportSnapshot } from '../_lib/authorViewportTypes';
import type { AuthorDocumentBody } from './AuthorDocumentView.native';

export interface AuthorVoiceGridLayout {
  viewport: AuthorViewportSnapshot;
  targets: NonNullable<NativeAuthorGridSnapshot['targets']>;
}
type Measurable = {
  measureInWindow: (callback: (x: number, y: number, width: number, height: number) => void) => void;
};
type Bounds = { x: number; y: number; width: number; height: number };
interface AuthorVoiceGridProps {
  body: Extract<AuthorDocumentBody, { kind: 'text' | 'structured' | 'image' }>;
  onGridLayoutChange?: (layout: AuthorVoiceGridLayout | undefined) => void;
  renderContent?: (children: ReactNode) => ReactNode;
  children?: ReactNode;
  viewport?: AuthorViewportSnapshot;
  viewportStyle?: StyleProp<ViewStyle>;
  clippingRef?: RefObject<Measurable | null>;
  geometryRevision?: number;
  onFragmentPress?: (id: string) => void;
  scrollEnabled?: boolean;
  /** Document title, announced for the image. */
  name?: string;
}

/** Approved outside axes. Only the inner frame is part of the grid coordinate space. */
export function AuthorVoiceGrid(props: AuthorVoiceGridProps) {
  const t = useT();
  const { body } = props;
  const window = useWindowDimensions();
  const frame = useRef<ComponentRef<typeof View>>(null);
  const nodes = useRef(new Map<number, Measurable>());
  const generation = useRef(0);
  const scrolling = useRef(false);
  const source = body.kind === 'text' ? body.text : body.kind === 'structured' ? body.fragments : body.uri;
  const intrinsic = body.kind === 'image' ? `${body.naturalWidth}:${body.naturalHeight}` : '';
  const enabled = !!props.onGridLayoutChange;
  const geometry = useMemo(
    () => ({}),
    [source, body.kind, intrinsic, props.viewport, props.geometryRevision, window.width, window.height, enabled],
  );
  const latestGeometry = useRef(geometry);
  latestGeometry.current = geometry;
  const callback = useRef(props.onGridLayoutChange);
  callback.current = props.onGridLayoutChange;
  const targets: AuthorVoiceGridLayout['targets'][number][] = [];
  const lines = body.kind === 'text' ? body.text.split('\n') : [];
  let offset = 0;
  const ranges = lines.map((line) => {
    const startOffset = offset;
    offset += line.length + 1;
    return { startOffset, endOffset: startOffset + line.length };
  });
  if (body.kind === 'text')
    lines.forEach((line, index) => {
      if (line.trim()) targets.push({ bounds: { x: 0, y: 0, width: 0, height: 0 }, textRange: ranges[index] });
    });
  if (body.kind === 'structured')
    body.fragments.forEach((fragment) => {
      if (
        fragment.text.trim() &&
        fragment.location &&
        body.fragments.filter((item) => item.id === fragment.id).length === 1
      )
        targets.push({ bounds: { x: 0, y: 0, width: 0, height: 0 }, fragmentId: fragment.id });
    });
  const invalidate = () => {
    generation.current += 1;
    callback.current?.(undefined);
  };
  const verify = () => {
    if (geometry !== latestGeometry.current) return;
    invalidate();
    const current = generation.current;
    if (!callback.current || scrolling.current) return;
    const measure = (node: Measurable | null | undefined) =>
      runBrowserCallback<Bounds | undefined>(({ resolve }) => {
        if (!node) resolve(undefined);
        else node.measureInWindow((x, y, width, height) => resolve({ x, y, width, height }));
      });
    void Promise.all([
      measure(frame.current),
      props.clippingRef ? measure(props.clippingRef.current) : Promise.resolve(undefined),
      ...targets.map((_, index) => measure(nodes.current.get(index))),
    ]).then(([bounds, clip, ...measured]) => {
      if (current !== generation.current || geometry !== latestGeometry.current || scrolling.current || !bounds) return;
      const valid = (b: Bounds) => [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0;
      const inside = (b: Bounds, outer: Bounds) =>
        b.x >= outer.x &&
        b.y >= outer.y &&
        b.x + b.width <= outer.x + outer.width &&
        b.y + b.height <= outer.y + outer.height;
      if (
        !valid(bounds) ||
        !inside(bounds, { x: 0, y: 0, width: window.width, height: window.height }) ||
        (props.clippingRef && (!clip || !valid(clip) || !inside(bounds, clip)))
      )
        return;
      const viewport = props.viewport ?? { width: bounds.width, height: bounds.height };
      if (viewport.width !== bounds.width || viewport.height !== bounds.height) return;
      if (body.kind === 'image') {
        if (
          ![body.naturalWidth, body.naturalHeight, viewport.zoom].every(
            (n) => typeof n === 'number' && Number.isFinite(n) && n > 0,
          ) ||
          ![viewport.originX, viewport.originY].every((n) => typeof n === 'number' && Number.isFinite(n))
        )
          return;
      }
      const visible = targets.flatMap((target, index) => {
        const b = measured[index];
        if (!b || !valid(b) || !inside(b, bounds)) return [];
        return [{ ...target, bounds: { ...b, x: b.x - bounds.x, y: b.y - bounds.y } }];
      });
      if (body.kind !== 'image' && !visible.length) return;
      if (
        visible.some((a, index) =>
          visible
            .slice(index + 1)
            .some(
              (b) =>
                a.bounds.x < b.bounds.x + b.bounds.width &&
                a.bounds.x + a.bounds.width > b.bounds.x &&
                a.bounds.y < b.bounds.y + b.bounds.height &&
                a.bounds.y + a.bounds.height > b.bounds.y,
            ),
        )
      )
        return;
      callback.current?.({ viewport, targets: visible });
    });
  };
  useLayoutEffect(() => {
    verify();
    return invalidate;
  }, [geometry]);
  let targetIndex = 0;
  const document =
    body.kind === 'image' ? (
      (props.children ?? (
        <Image
          source={{ uri: body.uri }}
          style={s.image}
          resizeMode="contain"
          accessibilityLabel={props.name ?? t('author.ui.documentImage', 'Document image')}
        />
      ))
    ) : (
      <ScrollView
        style={s.reader}
        scrollEnabled={props.scrollEnabled}
        contentContainerStyle={s.document}
        onScroll={() => {
          scrolling.current = true;
          invalidate();
        }}
        scrollEventThrottle={16}
        onScrollBeginDrag={() => {
          scrolling.current = true;
          invalidate();
        }}
        onMomentumScrollBegin={() => {
          scrolling.current = true;
          invalidate();
        }}
        onScrollEndDrag={() => {
          scrolling.current = false;
          verify();
        }}
        onMomentumScrollEnd={() => {
          scrolling.current = false;
          verify();
        }}
        onContentSizeChange={verify}
      >
        {body.kind === 'text'
          ? lines.map((line, index) => {
              const id = line.trim() ? targetIndex++ : undefined;
              return (
                <Text
                  key={index}
                  ref={(node) => {
                    if (id !== undefined) {
                      if (node) nodes.current.set(id, node);
                      else nodes.current.delete(id);
                    }
                  }}
                  onLayout={verify}
                  style={s.sourceText}
                  selectable
                >
                  {line || ' '}
                </Text>
              );
            })
          : body.fragments.map((fragment) => {
              const id = targets.some((target) => target.fragmentId === fragment.id) ? targetIndex++ : undefined;
              const Card = props.onFragmentPress ? Pressable : View;
              return (
                <Card
                  key={fragment.id}
                  ref={(node) => {
                    if (id !== undefined) {
                      if (node) nodes.current.set(id, node);
                      else nodes.current.delete(id);
                    }
                  }}
                  collapsable={false}
                  onLayout={verify}
                  style={s.fragment}
                  accessibilityRole={props.onFragmentPress ? 'button' : undefined}
                  accessibilityLabel={
                    props.onFragmentPress
                      ? t('author.ui.commentOnLocation', 'Comment on {location}', { location: fragment.location })
                      : undefined
                  }
                  onPress={
                    props.onFragmentPress
                      ? (event) => {
                          event.stopPropagation();
                          props.onFragmentPress?.(fragment.id);
                        }
                      : undefined
                  }
                >
                  <Text style={s.secondary}>
                    {body.format === 'pptx' ? t('author.ui.slide', 'Slide') : t('author.ui.cell', 'Cell')}{' '}
                    {fragment.location}
                  </Text>
                  <Text style={s.fragmentText} selectable>
                    {fragment.text}
                  </Text>
                </Card>
              );
            })}
      </ScrollView>
    );
  return (
    <View style={s.gridFrame}>
      <View
        ref={frame}
        collapsable={false}
        onLayout={verify}
        style={[s.viewport, body.kind === 'image' ? s.imageViewport : undefined, props.viewportStyle]}
      >
        {props.renderContent ? props.renderContent(document) : document}
        <View
          pointerEvents="none"
          style={s.grid}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {Array.from({ length: AUTHOR_GRID_SIZE }, (_, row) => (
            <View key={row} style={s.gridRow}>
              {Array.from({ length: AUTHOR_GRID_SIZE }, (_, column) => (
                <View key={column} style={s.cell} />
              ))}
            </View>
          ))}
        </View>
      </View>
      <View
        pointerEvents="none"
        style={s.columnAxis}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {AUTHOR_GRID_COLUMNS.split('').map((column) => (
          <View key={column} style={s.axisCell}>
            <Text style={s.axisLabel}>{column}</Text>
          </View>
        ))}
      </View>
      <View
        pointerEvents="none"
        style={s.rowAxis}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {Array.from({ length: AUTHOR_GRID_SIZE }, (_, row) => (
          <View key={row} style={s.axisCell}>
            <Text style={s.axisLabel}>{row + 1}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}
const s = StyleSheet.create((theme: PoNativeTheme) => ({
  secondary: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  viewport: {
    aspectRatio: 0.75,
    maxHeight: 480,
    position: 'relative',
    overflow: 'hidden',
    backgroundColor: theme.colors.panel,
  },
  imageViewport: { maxHeight: undefined },
  image: { width: '100%', height: '100%' },
  reader: { flex: 1 },
  document: { padding: theme.spacing(4), gap: theme.spacing(2) },
  gridFrame: { paddingTop: theme.spacing(6), paddingLeft: theme.spacing(6) },
  columnAxis: {
    position: 'absolute',
    top: 0,
    left: theme.spacing(6),
    right: 0,
    height: theme.spacing(6),
    flexDirection: 'row',
  },
  rowAxis: { position: 'absolute', left: 0, top: theme.spacing(6), bottom: 0, width: theme.spacing(6) },
  axisCell: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  axisLabel: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.xs },
  sourceText: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
  },
  fragment: {
    padding: theme.spacing(3),
    gap: theme.spacing(1),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  fragmentText: { color: theme.colors.hi, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
  grid: {
    ...StyleSheet.absoluteFillObject,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  gridRow: { flex: 1, flexDirection: 'row' },
  cell: {
    flex: 1,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
}));
