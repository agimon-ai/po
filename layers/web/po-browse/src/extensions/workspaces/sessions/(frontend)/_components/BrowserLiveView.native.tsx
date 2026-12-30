import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  ChevronLeftIcon,
  ChevronRightIcon,
  EmptyState,
  fontOf,
  GlobeIcon,
  Input,
  LockIcon,
  RefreshIcon,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import { useRef, useState, type ReactNode } from 'react';
import { Image, Text, View, type GestureResponderEvent } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { BrowseInteractAction } from '../../../../../types/webBrowseActivity';
import { framePoint, type Size } from '../_lib/browseLive';
import {
  liveStatus,
  notCurrentCopy,
  type BrowserIdentityView,
  type BrowserNotCurrent,
  type BrowserTabView,
} from '../_lib/browseModel';

/** The current state of a Snapshot to Author action. */
export type BrowserSnapshotState = 'idle' | 'taking' | { error: string };

export interface BrowserLiveViewProps {
  identity: BrowserIdentityView;
  tab: BrowserTabView;
  /** Latest frame of the tab as an image URL; absent until the first frame arrives. */
  frameSrc?: string;
  /** Called when the current frame image finishes decoding/loading, for live stream ACK flow control. */
  onFrameLoad?: () => void;
  /** Stands in for the frame in stories; runtime passes frameSrc. */
  frame?: ReactNode;
  /** The tab or its browser went away; the last frame stays, muted. */
  closed?: boolean;
  /** Why the frame is not current, e.g. "Po is on another tab". */
  stale?: string;
  /** Absent hides the button. */
  snapshot?: BrowserSnapshotState;
  onSnapshot?: () => void;
  /** Why the page is not current; shows the cause and the way back over the last frame. */
  notCurrent?: BrowserNotCurrent;
  /** Absent hides the button; a temporary browser has no profile to wake. */
  onWake?: () => void;
  onOpenBrowsers?: () => void;
  /** True while the person drives the page; taps, swipes and typed text go to it. */
  control?: boolean;
  /** Absent keeps the tab view only, e.g. once it closed or while it is not current. */
  onToggleControl?: () => void;
  onAction?: (action: BrowseInteractAction) => void;
  /** Why the page refused input, in plain words. */
  controlNotice?: string;
}

/** A touch that moves less than this is a tap; more is a scroll. */
const TAP_SLOP = 10;
const WHEEL_DELTA_MAX = 5000;

/**
 * One browser tab, watched live in a temporary session tab on the phone. It starts
 * view only, so watching never interrupts Po mid-step; Take control hands the person
 * taps, swipes and a typing field. The host tab bar closes it.
 */
export function BrowserLiveView({
  identity,
  tab,
  frameSrc,
  onFrameLoad,
  frame,
  closed = false,
  stale,
  snapshot,
  onSnapshot,
  notCurrent,
  onWake,
  onOpenBrowsers,
  control = false,
  onToggleControl,
  onAction,
  controlNotice,
}: BrowserLiveViewProps) {
  const t = useT();
  const { live, badge, footer } = liveStatus(t, identity, tab, closed, stale);
  const secure = tab.url.startsWith('https://');
  const hasFrame = frameSrc !== undefined || frame !== undefined;
  const driving = control && onAction !== undefined && hasFrame && notCurrent === undefined;
  const box = useRef<Size>({ width: 0, height: 0 });
  const natural = useRef<Size>({ width: 0, height: 0 });
  const touch = useRef({ x: 0, y: 0 });
  const pointOf = (x: number, y: number) => framePoint(box.current, natural.current, { x, y }, 'center');
  const onRelease = (event: GestureResponderEvent) => {
    const start = touch.current;
    const point = pointOf(start.x, start.y);
    if (!point || !onAction) return;
    const dx = event.nativeEvent.locationX - start.x;
    const dy = event.nativeEvent.locationY - start.y;
    if (Math.abs(dx) < TAP_SLOP && Math.abs(dy) < TAP_SLOP) {
      onAction({ kind: 'click', ...point });
      return;
    }
    // A swipe up scrolls the page down, as on any touch screen, by the distance it covered on the page.
    const scale = natural.current.width / Math.max(1, box.current.width);
    const clamp = (delta: number) => Math.max(-WHEEL_DELTA_MAX, Math.min(WHEEL_DELTA_MAX, -delta * scale));
    onAction({ kind: 'wheel', ...point, deltaX: clamp(dx), deltaY: clamp(dy) });
  };
  return (
    <View
      testID="browser-live-view"
      accessibilityLabel={t('browse.live.viewLabel', '{title}, live view', { title: tab.title })}
      style={styles.screen}
    >
      <Text numberOfLines={1} style={styles.title}>
        <Text style={styles.name}>{identity.name}</Text>
        {` › ${tab.title}`}
      </Text>
      <View style={styles.bar}>
        <StatusBadge tone={live ? 'running' : 'neutral'} testID="browser-live-state" style={styles.badge}>
          {badge}
        </StatusBadge>
        {control ? null : <Text style={styles.dim}>{t('browse.ui.viewOnly', 'View only')}</Text>}
        <View style={styles.spacer} />
        {onToggleControl ? (
          <Button
            size="sm"
            variant={control ? 'primary' : 'outline'}
            testID="browser-live-control"
            accessibilityState={{ selected: control, disabled: !hasFrame }}
            disabled={!hasFrame}
            style={styles.control}
            onPress={onToggleControl}
          >
            {control ? t('browse.live.inControl', 'In control') : t('browse.live.takeControl', 'Take control')}
          </Button>
        ) : null}
        {snapshot === undefined ? null : (
          <Button
            size="sm"
            variant="outline"
            testID="browser-live-snapshot"
            disabled={closed || !hasFrame}
            loading={snapshot === 'taking'}
            loadingLabel={t('browse.ui.takingSnapshot', 'Taking snapshot')}
            style={styles.snapshot}
            onPress={onSnapshot}
          >
            {t('browse.ui.snapshotToAuthor', 'Snapshot to Author')}
          </Button>
        )}
      </View>
      {typeof snapshot === 'object' ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {snapshot.error}
        </Text>
      ) : null}
      <View style={styles.window}>
        <View style={styles.url}>
          {driving && onAction ? <NavButtons onAction={onAction} /> : null}
          {secure ? (
            <LockIcon size={12} accessibilityLabel={t('browse.ui.secureConnection', 'Secure connection')} />
          ) : (
            <GlobeIcon size={12} accessibilityLabel={t('browse.ui.notSecure', 'Not secure')} />
          )}
          <Text testID="browser-live-url" numberOfLines={1} ellipsizeMode="middle" style={styles.urlText}>
            {tab.url}
          </Text>
        </View>
        <View style={styles.frameArea}>
          <View style={[styles.frame, closed && styles.closed]}>
            {frameSrc ? (
              <Image
                source={{ uri: frameSrc }}
                accessibilityLabel={t('browse.live.imageLabel', 'Live view of {title}', { title: tab.title })}
                resizeMode="contain"
                style={styles.image}
                onLoad={(event) => {
                  natural.current = { width: event.nativeEvent.source.width, height: event.nativeEvent.source.height };
                  onFrameLoad?.();
                }}
              />
            ) : frame ? (
              frame
            ) : notCurrent ? null : (
              <View style={styles.waiting}>
                <Text style={styles.dim}>
                  {closed
                    ? t('browse.ui.thisTabClosedBeforeTheFirstFrame', 'This tab closed before the first frame')
                    : t('browse.ui.waitingForTheFirstFrame', 'Waiting for the first frame')}
                </Text>
              </View>
            )}
          </View>
          {driving ? (
            <View
              testID="browser-live-surface"
              accessible
              accessibilityLabel={t(
                'browse.live.touchSurfaceLabel',
                '{title}, you are in control. Tap to click, swipe to scroll.',
                {
                  title: tab.title,
                },
              )}
              style={styles.surface}
              onLayout={(event) => {
                box.current = { width: event.nativeEvent.layout.width, height: event.nativeEvent.layout.height };
              }}
              onStartShouldSetResponder={() => true}
              onResponderGrant={(event) => {
                touch.current = { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY };
              }}
              onResponderRelease={onRelease}
            />
          ) : null}
          {notCurrent ? <NotCurrentNotice state={notCurrent} onWake={onWake} onOpenBrowsers={onOpenBrowsers} /> : null}
        </View>
      </View>
      {driving && onAction ? <TypeBar onAction={onAction} /> : null}
      {notCurrent ? null : (
        <Text testID="browser-live-footer" numberOfLines={2} style={styles.dim}>
          {controlNotice ?? footer}
        </Text>
      )}
    </View>
  );
}

/** The cause over a frame that is no longer current, and the one or two ways back to a live page. */
function NotCurrentNotice({
  state,
  onWake,
  onOpenBrowsers,
}: {
  state: BrowserNotCurrent;
  onWake?: () => void;
  onOpenBrowsers?: () => void;
}) {
  const t = useT();
  const { title, description } = notCurrentCopy(t, state);
  const wake = state.cause === 'closed' ? undefined : onWake;
  return (
    <View style={styles.notice}>
      <EmptyState
        testID="browser-live-not-current"
        size="panel"
        surface="plain"
        tone={state.cause === 'wake-failed' ? 'error' : 'neutral'}
        title={title}
        description={description}
        action={
          wake
            ? {
                label: t('browse.live.wakeAndWatch', 'Wake and watch'),
                onAction: wake,
                loading: state.cause === 'waking',
                testId: 'browser-live-wake',
              }
            : undefined
        }
        secondaryAction={
          onOpenBrowsers
            ? {
                label: t('browse.live.openBrowsers', 'Open Browsers'),
                onAction: onOpenBrowsers,
                testId: 'browser-live-open-browsers',
              }
            : undefined
        }
      />
    </View>
  );
}

function NavButtons({ onAction }: { onAction: (action: BrowseInteractAction) => void }) {
  const t = useT();
  return (
    <View style={styles.nav}>
      <Button
        size="icon-md"
        variant="ghost"
        testID="browser-live-back"
        accessibilityLabel={t('browse.live.back', 'Back')}
        onPress={() => onAction({ kind: 'back' })}
      >
        <ChevronLeftIcon size={16} />
      </Button>
      <Button
        size="icon-md"
        variant="ghost"
        testID="browser-live-forward"
        accessibilityLabel={t('browse.live.forward', 'Forward')}
        onPress={() => onAction({ kind: 'forward' })}
      >
        <ChevronRightIcon size={16} />
      </Button>
      <Button
        size="icon-md"
        variant="ghost"
        testID="browser-live-reload"
        accessibilityLabel={t('browse.live.reload', 'Reload')}
        onPress={() => onAction({ kind: 'reload' })}
      >
        <RefreshIcon size={16} />
      </Button>
    </View>
  );
}

/** The phone keyboard has no frame to type on, so typing goes through a field; Return also presses Enter. */
function TypeBar({ onAction }: { onAction: (action: BrowseInteractAction) => void }) {
  const t = useT();
  const [text, setText] = useState('');
  const send = (enter: boolean) => {
    if (text) onAction({ kind: 'type', text: text.slice(0, 1000) });
    if (enter) onAction({ kind: 'key', key: 'Enter' });
    setText('');
  };
  return (
    <View style={styles.typeBar}>
      <Input
        size="lg"
        testID="browser-live-type"
        accessibilityLabel={t('browse.live.typeLabel', 'Type into the page')}
        placeholder={t('browse.live.typeLabel', 'Type into the page')}
        returnKeyType="send"
        value={text}
        onChangeText={setText}
        onSubmitEditing={() => send(true)}
        style={styles.typeField}
      />
      <Button size="lg" variant="outline" disabled={!text} style={styles.control} onPress={() => send(false)}>
        {t('browse.live.type', 'Type')}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, gap: theme.spacing(3), padding: theme.spacing(5), backgroundColor: theme.colors.bg },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  name: { fontWeight: '600', color: theme.colors.hi },
  bar: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2), minHeight: 44 },
  badge: { alignSelf: 'center' },
  spacer: { flex: 1 },
  snapshot: { minHeight: 44 },
  control: { minHeight: 44, borderRadius: theme.borderRadius.full },
  nav: { flexDirection: 'row', alignItems: 'center', marginLeft: -theme.spacing(1.5) },
  surface: { ...StyleSheet.absoluteFillObject },
  typeBar: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  typeField: { flex: 1, minHeight: 44 },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  window: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
  },
  url: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(1.5),
    backgroundColor: theme.colors.panel,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  urlText: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  frameArea: { flex: 1 },
  frame: { flex: 1, backgroundColor: theme.colors.bg },
  notice: { ...StyleSheet.absoluteFillObject, justifyContent: 'center', backgroundColor: theme.colors.bg },
  closed: { opacity: 0.5 },
  image: { flex: 1, width: '100%' },
  waiting: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: theme.spacing(4) },
}));
