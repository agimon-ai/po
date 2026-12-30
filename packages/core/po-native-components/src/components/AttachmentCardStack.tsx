import { useT } from '@agimon-ai/po-core/native';
import { type ReactNode, useEffect, useState } from 'react';
import { AccessibilityInfo, Image, Pressable, Text, View } from 'react-native';
import { GestureDetector, type PanGestureConfig, usePanGesture } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { StyleSheet } from 'react-native-unistyles';

import { AlertIcon, FileIcon, ImageIcon, NoteIcon, RefreshIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';

/*
 * The top-of-message attachment stack: one card in front, its neighbours
 * fanned out on the side a swipe brings them from. Images fill the card; text
 * cards use a shorter frame. The height depends only on what the cards are,
 * never on loading, error or expiry, so a list never jumps as a card resolves.
 * Inside its bounds the horizontal Pan wins; vertical movement fails it at
 * once, so the surrounding scroll and any row swipe keep working.
 */

/** The phone frame height when any card draws an image or a plugin body. */
export const ATTACHMENT_STACK_HEIGHT = 168;
/** The frame height when every card is only text. */
export const ATTACHMENT_STACK_COMPACT_HEIGHT = 96;
/** Horizontal travel that activates the stack's Pan, and vertical travel that fails it. */
export const ATTACHMENT_STACK_ACTIVE_OFFSET_X: [number, number] = [-12, 12];
export const ATTACHMENT_STACK_FAIL_OFFSET_Y: [number, number] = [-8, 8];
const SWIPE_DISTANCE = 56;
const SWIPE_VELOCITY = 500;
const PEEK = 2;
const SPRING = { damping: 20, stiffness: 220, mass: 0.6 } as const;
/** A plain style, not a theme one: Reanimated's web view does not carry Unistyles' generated styles. */
const FILL = { flex: 1 } as const;

export type AttachmentCardStatus = 'loading' | 'ready' | 'error' | 'expired';
export type AttachmentCardKind = 'image' | 'file' | 'pasted-text' | 'mention' | 'context' | (string & {});

/** One card; the same shape as the web AttachmentCardStack's. */
export interface AttachmentCard {
  id: string;
  kind: AttachmentCardKind;
  title: string;
  subtitle?: string;
  thumbnailUrl?: string;
  /** Defaults to `ready`, as on the web stack. */
  status?: AttachmentCardStatus;
  onOpen?: () => void;
  /** Offered only for `error`; never for `expired`. */
  onRetry?: () => void;
  /** Body for `context` cards (plugin cards), drawn inside the same fixed frame. */
  render?: () => ReactNode;
}

export interface AttachmentCardStackProps {
  cards: readonly AttachmentCard[];
  /** Controlled front card; defaults to uncontrolled from 0. */
  index?: number;
  onIndexChange?: (index: number) => void;
  /** Outside gestures (such as a row's swipe-to-quote) the stack's Pan blocks while it is active. */
  block?: PanGestureConfig['block'];
  accessibilityLabel?: string;
}

/** Where a released swipe settles: one card forward or back, clamped, or back where it was. */
export function settleIndex(index: number, count: number, translationX: number, velocityX: number): number {
  if (count <= 1) return 0;
  const forward = translationX < -SWIPE_DISTANCE || velocityX < -SWIPE_VELOCITY;
  const back = translationX > SWIPE_DISTANCE || velocityX > SWIPE_VELOCITY;
  const next = forward ? index + 1 : back ? index - 1 : index;
  return Math.min(count - 1, Math.max(0, next));
}

/** An image keeps its media area while it loads or fails; an image mention has nothing to draw. */
function hasMedia(card: AttachmentCard): boolean {
  return card.kind === 'image' && (card.thumbnailUrl !== undefined || (card.status ?? 'ready') !== 'ready');
}

/** One height for the whole stack, so swiping between cards never moves the message below. */
export function attachmentStackHeight(cards: readonly AttachmentCard[]): number {
  return cards.some((card) => card.render !== undefined || hasMedia(card))
    ? ATTACHMENT_STACK_HEIGHT
    : ATTACHMENT_STACK_COMPACT_HEIGHT;
}

/** Tracks the system Reduce Motion setting, as Dot does. */
export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    void AccessibilityInfo?.isReduceMotionEnabled?.()
      .then((enabled) => {
        if (active) setReduced(enabled === true);
      })
      .catch(() => {
        if (active) setReduced(false);
      });
    const subscription = AccessibilityInfo?.addEventListener?.('reduceMotionChanged', (enabled) =>
      setReduced(enabled === true),
    );
    return () => {
      active = false;
      subscription?.remove();
    };
  }, []);
  return reduced;
}

function KindIcon({ kind }: { kind: AttachmentCardKind }) {
  if (kind === 'image') return <ImageIcon size={16} color="dim" />;
  if (kind === 'context' || kind === 'pasted-text') return <NoteIcon size={16} color="dim" />;
  return <FileIcon size={16} color="dim" />;
}

function CardFace({ card: input, front, position }: { card: AttachmentCard; front: boolean; position?: string }) {
  const t = useT();
  const card = { ...input, status: input.status ?? 'ready' };
  const media = hasMedia(card);
  const detail =
    card.status === 'loading'
      ? t('nativeComponents.attachmentCardStack.loading', 'Loading\u2026')
      : card.status === 'error'
        ? t('nativeComponents.attachmentCardStack.error', 'Could not load')
        : card.status === 'expired'
          ? t('nativeComponents.attachmentCardStack.expired', 'No longer available (kept 7 days)')
          : card.subtitle;
  const count = position ? <Text style={styles.position}>{position}</Text> : null;
  const heading = (
    <View style={styles.titleRow}>
      <KindIcon kind={card.kind} />
      <Text numberOfLines={1} style={styles.title}>
        {card.title}
      </Text>
      {count}
    </View>
  );
  const retry =
    front && card.status === 'error' && card.onRetry !== undefined ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('nativeComponents.attachmentCardStack.retry', 'Retry')}
        onPress={card.onRetry}
        hitSlop={8}
        style={styles.retry}
      >
        <RefreshIcon size={14} color="text" />
        <Text style={styles.retryText}>{t('nativeComponents.attachmentCardStack.retry', 'Retry')}</Text>
      </Pressable>
    ) : null;
  const status = (
    <>
      {card.status === 'error' || card.status === 'expired' ? (
        <AlertIcon size={16} color={card.status === 'error' ? 'red' : 'dim'} />
      ) : null}
      {detail ? (
        <Text numberOfLines={card.status === 'ready' ? 2 : 1} style={styles.subtitle}>
          {detail}
        </Text>
      ) : null}
      {retry}
    </>
  );
  const body = card.render ? (
    <View style={[styles.card, styles.padded]}>
      {card.render()}
      {count ? <View style={styles.floatingPosition}>{count}</View> : null}
    </View>
  ) : media ? (
    <View style={styles.card}>
      <View style={styles.media}>
        {card.status === 'ready' ? (
          <Image
            source={{ uri: card.thumbnailUrl }}
            accessibilityIgnoresInvertColors
            resizeMode="cover"
            style={styles.thumb}
          />
        ) : (
          <View style={[styles.statusRow, styles.mediaStatus]}>{status}</View>
        )}
      </View>
      <View style={styles.caption}>{heading}</View>
    </View>
  ) : (
    <View style={[styles.card, styles.padded]}>
      {heading}
      <View style={styles.statusRow}>{status}</View>
    </View>
  );
  if (!front || card.status !== 'ready' || card.onOpen === undefined) return body;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t('nativeComponents.attachmentCardStack.open', 'Open {title}', { title: card.title })}
      onPress={card.onOpen}
      style={styles.fill}
    >
      {body}
    </Pressable>
  );
}

/** A swipeable stack of attachment cards. */
export function AttachmentCardStack({
  cards,
  index: controlled,
  onIndexChange,
  block,
  accessibilityLabel,
}: AttachmentCardStackProps) {
  const t = useT();
  const reduced = useReducedMotion();
  const [own, setOwn] = useState(0);
  const count = cards.length;
  const index = Math.min(Math.max(0, controlled ?? own), Math.max(0, count - 1));
  const offset = useSharedValue(0);
  const go = (next: number) => {
    if (next !== index) {
      selectionTick();
      setOwn(next);
      onIndexChange?.(next);
    }
  };
  const pan = usePanGesture({
    runOnJS: true,
    enabled: count > 1,
    activeOffsetX: ATTACHMENT_STACK_ACTIVE_OFFSET_X,
    failOffsetY: ATTACHMENT_STACK_FAIL_OFFSET_Y,
    block,
    onUpdate: (event) => {
      // Under Reduce Motion the card does not follow the finger; it only changes on release.
      if (!reduced) offset.value = event.translationX;
    },
    onDeactivate: (event) => {
      go(settleIndex(index, count, event.translationX, event.velocityX));
      offset.value = reduced ? 0 : withSpring(0, SPRING);
    },
  });
  const frontStyle = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));
  if (count === 0) return null;
  // Later cards fan out to the right and, near the end, earlier ones to the left: the card width never changes.
  const gutters = Math.min(PEEK, count - 1);
  const after = Math.min(gutters, count - 1 - index);
  const before = gutters - after;
  const position = t('nativeComponents.attachmentCardStack.position', '{current} of {total}', {
    current: index + 1,
    total: count,
  });
  const visible = cards
    .slice(index - before, index + after + 1)
    .map((card, at) => ({ card, step: at - before }))
    .sort((a, b) => Math.abs(b.step) - Math.abs(a.step));
  return (
    <GestureDetector gesture={pan}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={accessibilityLabel ?? t('nativeComponents.attachmentCardStack.label', 'Attachments')}
        accessibilityValue={{ text: position }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) => {
          if (nativeEvent.actionName === 'increment') go(Math.min(count - 1, index + 1));
          if (nativeEvent.actionName === 'decrement') go(Math.max(0, index - 1));
        }}
        style={[styles.frame, { height: attachmentStackHeight(cards) }]}
      >
        {visible.map(({ card, step }) => (
          // A plain View owns the absolute layer, so react-native-web keeps it; the Animated.View inside only
          // carries the swipe's translate, which Reanimated applies on both platforms.
          <View
            key={card.id}
            pointerEvents={step === 0 ? 'auto' : 'none'}
            style={[styles.layer, styles.fan(before + step, after - step, Math.abs(step))]}
          >
            <Animated.View style={[FILL, step === 0 ? frontStyle : undefined]}>
              <CardFace card={card} front={step === 0} {...(step === 0 && count > 1 ? { position } : {})} />
            </Animated.View>
          </View>
        ))}
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { width: '100%', position: 'relative' },
  layer: { position: 'absolute' },
  fan: (left: number, right: number, depth: number) => ({
    left: left * theme.spacing(3),
    right: right * theme.spacing(3),
    top: depth * theme.spacing(2),
    bottom: depth * theme.spacing(2),
  }),
  fill: { flex: 1, borderRadius: theme.borderRadius.lg },
  card: {
    flex: 1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
    overflow: 'hidden',
  },
  padded: { padding: theme.spacing(3), gap: theme.spacing(1) },
  media: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.deep,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  thumb: { width: '100%', height: '100%' },
  caption: {
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(1.5),
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  mediaStatus: { paddingHorizontal: theme.spacing(3) },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  position: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  floatingPosition: {
    position: 'absolute',
    right: theme.spacing(2),
    bottom: theme.spacing(2),
    paddingHorizontal: theme.spacing(2),
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.panel,
  },
  title: {
    flex: 1,
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  subtitle: {
    flex: 1,
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  retry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1),
    minHeight: 44,
    paddingHorizontal: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  retryText: { color: theme.colors.text, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm },
}));
