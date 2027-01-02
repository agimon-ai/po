import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  Button,
  ChevronRightIcon,
  EmptyState,
  fontOf,
  IconColorContext,
  InfoStrip,
  LightbulbIcon,
  LoadingState,
  Sheet,
  SheetContent,
  TabBadge,
} from '@agimon-ai/po-native-components';
import {
  ACTIVITY_DETAIL_CHANNEL_TYPES,
  type ActivityGroup,
  activityGroupSlot,
  useActivityAttention,
  consumePendingDestination,
  consumePendingNoticeFocus,
  fillBoundaryKey,
  getInAppNoticeState,
  holdSessionChannelTypes,
  HOST_SLOTS,
  isBackgroundBusy,
  noticeFocusTransientTabRequest,
  pluginActivityGroups,
  recordWebPluginRenderFailure,
  resolveActivityDestination,
  resolveActivityNoticeGroup,
  resolveTransientTab,
  sessionsStore,
  sessionStoreFor,
  slotFills,
  subscribeInAppNotices,
  subscribeWebPluginRegistry,
  ToolRendererBoundary,
  useActivityGroups,
  useDockFaceBadges,
  useDockFaces,
  webPluginRegistryRevision,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { Effect } from 'effect';
import { createElement, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { AppState, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ActivityLoadState } from '../app/liveRuntime';
import type { PluginCompatibility } from '../services/pluginRuntime';
import {
  type GroupRefreshState,
  pendingActivityGroups,
  PendingGroupCard,
  useActivityGroupRefresh,
} from './ActivityPendingGroups';
import { ContextFace } from './ContextFace';

/** Plugin group names are lowercase identifiers; the heading reads in sentence case. */
function sentenceCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** The fills a slot resolves to, drawn behind session-scoped error boundaries. */
function Fills({
  slot,
  slotProps,
  fallback = null,
}: {
  slot: string;
  slotProps: WebPluginSlotProps;
  fallback?: ReactNode;
}) {
  const fills = slotFills(slot, slotProps.sessionId).filter((fill) => fill.component !== undefined);
  const scopeKey = `${slotProps.sessionId ?? '__host__'}:${slot}`;
  const [failed, setFailed] = useState<{ scope: string; keys: Readonly<Record<string, boolean>> }>({
    scope: scopeKey,
    keys: {},
  });
  const activeFailed = failed.scope === scopeKey ? failed.keys : {};
  if (fills.length === 0) return null;
  const entries = fills.map((fill) => {
    const component = fill.component!;
    const toolName = `${fill.pluginId}:${fill.id}`;
    const key = fillBoundaryKey(slotProps.sessionId, slot, toolName, component);
    return { fill, component, toolName, key };
  });
  const allFailed = entries.every((entry) => activeFailed[entry.key] === true);
  return (
    <>
      {entries.map(({ fill, component, toolName, key }) => (
        <ToolRendererBoundary
          key={key}
          toolName={toolName}
          onError={() => {
            recordWebPluginRenderFailure(fill.pluginId, fill.id, slot);
            setFailed((previous) => ({
              scope: scopeKey,
              keys: { ...(previous.scope === scopeKey ? previous.keys : {}), [key]: true },
            }));
          }}
        >
          {(isFailed) => (isFailed ? null : createElement(component, slotProps))}
        </ToolRendererBoundary>
      ))}
      {allFailed ? fallback : null}
    </>
  );
}

/** Background work a session supervises: the counts as `useActivityGroups` reports them. */
export function useActivityBusy(sessionId: string): number {
  const modes = useStore(sessionStoreFor(sessionId), (state) => state.modes);
  const statuses = useStore(sessionStoreFor(sessionId), (state) => state.statuses);
  const widgets = useStore(sessionStoreFor(sessionId), (state) => state.widgets);
  return useActivityGroups(statuses, widgets, sessionId, modes).filter(isBackgroundBusy).length;
}

function GroupCard({ group, slotProps }: { group: ActivityGroup; slotProps: WebPluginSlotProps }) {
  const t = useT();
  const slot = activityGroupSlot(group.name);
  const name = group.label ?? sentenceCase(group.name);
  const busy = isBackgroundBusy(group);
  const hasFills = slotFills(slot, slotProps.sessionId).some((fill) => fill.component !== undefined);
  const summaryNode = (
    <Text style={[styles.summary(busy), styles.indent]}>{group.summary || t('native.activity.idle', 'Idle')}</Text>
  );
  const failedFallback = group.summary ? (
    summaryNode
  ) : (
    <EmptyState
      size="inline"
      tone="error"
      title={t('native.activity.sectionUnavailable', 'Could not display this section.')}
    />
  );
  // Inline with the name, as the cockpit card: strong at rest, yellow while its work runs.
  const heading = (
    <>
      <IconColorContext.Provider value={busy ? 'yellow' : 'hi'}>
        {group.icon ? createElement(group.icon, { 'aria-hidden': true }) : <ActivityIcon size={20} />}
      </IconColorContext.Provider>
      <Text style={styles.cardName}>{name}</Text>
      {group.transientTab ? <ChevronRightIcon size={16} color="faint" /> : null}
    </>
  );
  return (
    <View style={styles.card} accessibilityLabel={name}>
      {group.transientTab ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('native.activity.openGroup', 'Open {name}', { name })}
          style={styles.cardHead}
          hitSlop={14}
          onPress={() => {
            const tab = group.transientTab?.();
            if (tab) slotProps.openTransientTab(tab);
          }}
        >
          {heading}
        </Pressable>
      ) : (
        <View style={styles.cardHead}>{heading}</View>
      )}
      {hasFills ? (
        // A package's own body takes the card's full width; only the summary line sits under the name.
        <View style={styles.cardBody}>
          <Fills slot={slot} slotProps={slotProps} fallback={failedFallback} />
        </View>
      ) : (
        summaryNode
      )}
    </View>
  );
}

function ActivityFace({
  actionableGroups,
  sessionId,
  slotProps,
  scope,
  compatibility,
  load,
  onRetry,
  groupRefresh,
  onRetryGroup,
}: {
  actionableGroups: readonly string[];
  sessionId: string;
  slotProps: WebPluginSlotProps;
  scope?: string;
  compatibility?: readonly PluginCompatibility[];
  load?: ActivityLoadState;
  onRetry?: () => void;
  /** Each refreshable group's refresh state for this opening of the sheet. */
  groupRefresh?: Readonly<Record<string, GroupRefreshState>>;
  onRetryGroup?: (name: string) => void;
}) {
  const t = useT();
  const modes = useStore(sessionStoreFor(sessionId), (state) => state.modes);
  const statuses = useStore(sessionStoreFor(sessionId), (state) => state.statuses);
  const widgets = useStore(sessionStoreFor(sessionId), (state) => state.widgets);
  // Only an offline reason shows here, so a status or timestamp change does not render the sheet.
  const offlineReason = useStore(sessionsStore, (state) => {
    const meta = state.byId[sessionId];
    return meta?.attach === 'offline' ? (meta.reason ?? '') : null;
  });
  const updateRequired = useStore(sessionsStore, (state) => state.updateRequired);
  const compacting = useStore(sessionStoreFor(sessionId), (state) => state.compacting);
  const activityProps = { ...slotProps, compacting };
  const groups = useActivityGroups(statuses, widgets, sessionId, modes);
  // Waiting groups (an approval the hub summary counts) whose store has not loaded them yet.
  const pending = pendingActivityGroups(
    actionableGroups,
    groups.map((group) => group.name),
    pluginActivityGroups(sessionId),
    t,
  );
  const pendingFocus = useSyncExternalStore(
    subscribeInAppNotices,
    getInAppNoticeState,
    getInAppNoticeState,
  ).pendingFocus;
  const [unavailableNotice, setUnavailableNotice] = useState<string | null>(null);
  useEffect(() => {
    if (load?.loading) return;
    if (pendingFocus?.sessionId !== sessionId || !pendingFocus.destination || pendingFocus.ref?.id) return;
    const targetGroup = resolveActivityDestination(groups, pendingFocus.destination, sessionId);
    // The destination's group is still loading its waiting request; its card shows the wait.
    if (!targetGroup && pending.some((group) => group.name === pendingFocus.destination)) return;
    if (!targetGroup && load?.error) return;
    const destination = consumePendingDestination(sessionId);
    if (!destination) return;
    const resolvedGroup =
      destination === pendingFocus.destination
        ? targetGroup
        : resolveActivityDestination(groups, destination, sessionId);
    if (resolvedGroup?.transientTab) {
      const transient = resolvedGroup.transientTab();
      if (transient) slotProps.openTransientTab(transient);
      return;
    }
    if (!resolvedGroup) {
      setUnavailableNotice(t('native.activity.destinationUnavailable', 'This section is no longer available'));
    }
  }, [sessionId, load?.loading, load?.error, pendingFocus, groups, pending.length, slotProps, t]);
  const actionable = (group: ActivityGroup) => actionableGroups.includes(group.name);
  const ordinaryGroups = [
    ...groups.filter(actionable),
    ...groups.filter((group) => !actionable(group) && group.placement !== 'bottom'),
  ];
  const pinnedGroups = groups.filter((group) => !actionable(group) && group.placement === 'bottom');
  const busy = groups.filter(isBackgroundBusy).length;
  const hasBareFills =
    slotFills(HOST_SLOTS.activity, sessionId).some((fill) => fill.component !== undefined) ||
    slotFills(HOST_SLOTS.activityPromo, sessionId).some((fill) => fill.component !== undefined);
  const hasUsableContent = groups.length > 0 || pending.length > 0 || hasBareFills;
  const outdatedPlugins = compatibility?.length
    ? [...new Set(compatibility.filter((issue) => issue.reason === 'plugin-too-old').map((issue) => issue.pluginId))]
    : [];
  const needsAppUpdate = compatibility?.some((issue) => issue.reason !== 'plugin-too-old') === true;

  if (!hasUsableContent && load?.error) {
    return (
      <View style={styles.face}>
        <EmptyState
          size="compact"
          tone="error"
          title={t('native.activity.failed', 'Activity failed to load')}
          description={t(
            'native.activity.failed.detail',
            'Your session is still here. Try loading its extensions again.',
          )}
          action={onRetry ? { label: t('native.common.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      </View>
    );
  }

  if (!hasUsableContent && load?.loading) {
    return (
      <View style={styles.face}>
        <LoadingState size="compact" label={t('native.activity.loading', 'Loading activity')} />
      </View>
    );
  }

  const bareFillFallback =
    groups.length === 0 ? (
      <EmptyState
        size="inline"
        tone="error"
        title={t('native.activity.sectionUnavailable', 'Could not display this section.')}
      />
    ) : null;

  return (
    <View style={styles.face}>
      {scope === undefined ? null : <Text style={styles.scope}>{scope}</Text>}
      {offlineReason !== null ? (
        <Text style={updateRequired ? [styles.meta, styles.ask] : styles.meta}>
          {offlineReason || t('native.activity.reconnecting', 'Reconnecting')}
        </Text>
      ) : null}
      {unavailableNotice ? (
        <InfoStrip
          message={unavailableNotice}
          dismissLabel={t('native.common.dismiss', 'Dismiss')}
          onDismiss={() => setUnavailableNotice(null)}
        />
      ) : null}
      {load?.error ? (
        <InfoStrip
          message={t('native.activity.failed', 'Activity failed to load')}
          actionLabel={onRetry ? t('native.common.tryAgain', 'Try again') : undefined}
          onAction={onRetry}
        />
      ) : load?.loading ? (
        <Text style={styles.meta} accessibilityLiveRegion="polite">
          {t('native.activity.refreshing', 'Refreshing activity...')}
        </Text>
      ) : null}
      {needsAppUpdate ? (
        <Text style={[styles.meta, styles.ask]} accessibilityRole="alert">
          {t('native.activity.updateApp', 'Update Po on this phone to use all extensions. Other features still work.')}
        </Text>
      ) : null}
      {outdatedPlugins.length > 0 ? (
        <Text style={[styles.meta, styles.ask]} accessibilityRole="alert">
          {t(
            'native.activity.updatePlugins',
            'Update {plugins} on your computer to use with this version of Po. Other features still work.',
            { plugins: outdatedPlugins.join(', ') },
          )}
        </Text>
      ) : null}
      {pending.map((group) => (
        <PendingGroupCard
          key={group.name}
          group={group}
          state={group.refresh ? groupRefresh?.[group.name] : load?.loading ? 'loading' : 'settled'}
          onRetry={group.refresh ? () => onRetryGroup?.(group.name) : onRetry}
        />
      ))}
      {groups.length === 0 ? (
        !load?.error && !load?.loading && pending.length === 0 ? (
          <>
            <EmptyState
              size="compact"
              title={t('native.activity.nothing', 'Nothing supervised yet')}
              description={t(
                'native.activity.nothing.detail',
                "A package's group appears here once its extension reports in.",
              )}
            />
            <View style={styles.note}>
              <LightbulbIcon size={14} color="dim" />
              <Text style={styles.noteText}>
                {t(
                  'native.activity.note',
                  'Each group comes from the package that owns it. Its summary line stands in until the package shows more.',
                )}
              </Text>
            </View>
          </>
        ) : null
      ) : (
        ordinaryGroups.map((group) => <GroupCard key={group.name} group={group} slotProps={activityProps} />)
      )}
      <Fills slot={HOST_SLOTS.activity} slotProps={activityProps} fallback={bareFillFallback} />
      <Fills slot={HOST_SLOTS.activityPromo} slotProps={activityProps} fallback={bareFillFallback} />
      {pinnedGroups.length > 0 ? (
        <View style={styles.pinned}>
          {pinnedGroups.map((group) => (
            <GroupCard key={group.name} group={group} slotProps={activityProps} />
          ))}
        </View>
      ) : null}
      {busy > 0 ? (
        <View style={styles.banner} accessibilityLiveRegion="polite">
          <View style={styles.busyDot} />
          <Text style={styles.bannerText}>
            {t('native.activity.running', '{count} running in the background', { count: busy })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** One exact request, without the Activity groups or the transcript. Its owner says when it changed or is gone. */
function ReviewFace({
  review,
  slotProps,
}: {
  review: NonNullable<WebPluginSlotProps['reviewTarget']>;
  slotProps: WebPluginSlotProps;
}) {
  const t = useT();
  const slot = activityGroupSlot(review.kind);
  const unavailable = (
    <EmptyState
      size="compact"
      tone="error"
      title={t('native.activity.sectionUnavailable', 'Could not display this section.')}
    />
  );
  const owned = slotFills(slot, slotProps.sessionId).some((fill) => fill.component !== undefined);
  return (
    <View style={styles.face}>
      {owned ? (
        <Fills slot={slot} slotProps={{ ...slotProps, reviewTarget: review }} fallback={unavailable} />
      ) : (
        unavailable
      )}
    </View>
  );
}

export interface ActivitySheetProps {
  sessionId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slotProps: WebPluginSlotProps;
  load?: ActivityLoadState;
  onRetry?: () => void;
  /** Names what the activity face shows when it is not the session itself, such as a workflow step. */
  scope?: string;
  /** Overrides the Activity tab waiting count (defaults to actionable session attention). */
  waiting?: number;
  /** Optional dock face id to select once composition is ready (e.g. 'workflow'). */
  initialFace?: string;
  /** Called once `initialFace` has been applied. */
  onFaceConsumed?: () => void;
  onReturnToConversation?: () => void;
  /** Shows only this request, from the plugin that owns it, in place of the faces. */
  review?: WebPluginSlotProps['reviewTarget'];
}

/** The cockpit's right rail as a phone sheet: host and plugin faces on a scrolling tab strip. */
export function ActivitySheet({
  sessionId,
  open,
  onOpenChange,
  slotProps,
  load,
  onRetry,
  scope,
  waiting: waitingProp,
  initialFace,
  onFaceConsumed,
  onReturnToConversation,
  review,
}: ActivitySheetProps) {
  const t = useT();
  const [savedFaces, setSavedFaces] = useState<Readonly<Record<string, string>>>({});
  // Before the face effects, so the dock-face reset stays the last effect this sheet registers.
  const groupRefresh = useActivityGroupRefresh(sessionId, open);
  const bridge = slotProps.transcriptEntry;
  // The native modal still owns accessibility focus until its dismissal completes.
  const generation = useRef(0);
  const afterDismiss = useRef<((dismissed: boolean) => void) | null>(null);
  useEffect(
    () => () => {
      generation.current++;
      afterDismiss.current?.(false);
      afterDismiss.current = null;
    },
    [sessionId, bridge],
  );
  const activitySlots = bridge
    ? {
        ...slotProps,
        transcriptEntry: {
          ...bridge,
          async focus(owner: string, entryId: string) {
            if (owner !== sessionId || afterDismiss.current) return false;
            const attempt = ++generation.current;
            const dismissed = await Effect.runPromise(
              Effect.callback<boolean>((resume) => {
                const resolve = (value: boolean) => resume(Effect.succeed(value));
                afterDismiss.current = resolve;
                onOpenChange(false);
                onReturnToConversation?.();
                return Effect.sync(() => {
                  if (afterDismiss.current === resolve) afterDismiss.current = null;
                });
              }),
            );
            if (!dismissed) return false;
            const focused = await bridge.focus(owner, entryId);
            if (!focused && attempt === generation.current) onOpenChange(true);
            return focused;
          },
        },
      }
    : slotProps;
  const face = savedFaces[sessionId] ?? 'activity';
  const setFace = (next: string) =>
    setSavedFaces((current) => (current[sessionId] === next ? current : { ...current, [sessionId]: next }));
  const declaredFaces = useDockFaces(sessionId);
  const dockFaces = declaredFaces.filter(
    (entry) => entry.requiredMode === undefined || slotProps.activeModes?.includes(entry.requiredMode),
  );
  const disabledSelection = declaredFaces.some(
    (entry) =>
      entry.id === face && entry.requiredMode !== undefined && !slotProps.activeModes?.includes(entry.requiredMode),
  );
  useEffect(() => {
    if (!open || !sessionId) return;
    let release: (() => void) | undefined;
    const sync = (state: string) => {
      const active = state === 'active';
      if (active && release === undefined) {
        release = holdSessionChannelTypes(sessionId, ACTIVITY_DETAIL_CHANNEL_TYPES);
      } else if (!active && release !== undefined) {
        release();
        release = undefined;
      }
    };
    sync(AppState?.currentState ?? 'active');
    const subscription =
      typeof AppState?.addEventListener === 'function' ? AppState.addEventListener('change', sync) : undefined;
    return () => {
      subscription?.remove();
      release?.();
    };
  }, [open, sessionId]);
  const sheetPendingFocus = useSyncExternalStore(
    subscribeInAppNotices,
    getInAppNoticeState,
    getInAppNoticeState,
  ).pendingFocus;
  const registryRevision = useSyncExternalStore(
    subscribeWebPluginRegistry,
    webPluginRegistryRevision,
    webPluginRegistryRevision,
  );
  const resolveAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
    },
    [sessionId],
  );
  useEffect(() => {
    if (load?.loading) return;
    if (sheetPendingFocus?.sessionId !== sessionId) return;
    const refKind = sheetPendingFocus.ref?.kind;
    const refId = sheetPendingFocus.ref?.id;
    if (!refKind || !refId) return;
    const refGroup = resolveActivityNoticeGroup(sessionId, refKind);
    if (!refGroup) return;
    const focusId = consumePendingNoticeFocus(sessionId, refKind);
    if (!focusId) return;
    if (refGroup.resolveTransientTab) {
      resolveAbortRef.current?.abort();
      const controller = new AbortController();
      resolveAbortRef.current = controller;
      const request = noticeFocusTransientTabRequest(refGroup.name, refKind, focusId);
      void resolveTransientTab(request, {
        sessionId,
        slotProps,
        signal: controller.signal,
      }).then((result) => {
        if (controller.signal.aborted) return;
        if (result.status === 'resolved') slotProps.openTransientTab(result.tab);
      });
      return;
    }
    if (refGroup.transientTab) {
      const transient = refGroup.transientTab();
      if (transient) slotProps.openTransientTab(transient);
    }
  }, [sessionId, load?.loading, sheetPendingFocus, registryRevision, slotProps]);
  useEffect(() => {
    if (disabledSelection) {
      setSavedFaces((current) =>
        current[sessionId] === 'activity' ? current : { ...current, [sessionId]: 'activity' },
      );
      return;
    }
    if (!open || initialFace === undefined || load?.loading) return;
    if (
      initialFace === 'activity' ||
      initialFace === 'context' ||
      dockFaces.some((entry) => entry.id === initialFace)
    ) {
      setSavedFaces((current) =>
        current[sessionId] === initialFace ? current : { ...current, [sessionId]: initialFace },
      );
      onFaceConsumed?.();
    }
  }, [sessionId, disabledSelection, open, initialFace, load?.loading, dockFaces, onFaceConsumed]);
  const selectedFace = dockFaces.find((entry) => entry.id === face);
  const resolvedFace = face === 'activity' || face === 'context' || selectedFace !== undefined ? face : 'activity';
  const DockPanel = selectedFace?.panel;
  const badges = useDockFaceBadges(dockFaces, sessionId);
  const { waitingCount: storeWaiting, actionableGroups } = useActivityAttention(open ? sessionId : null);
  const waiting = waitingProp ?? storeWaiting;
  const tabEntries = [
    { id: 'activity', label: t('native.activity.tab.activity', 'Activity') },
    ...dockFaces.map((entry) => ({ id: entry.id, label: entry.translateLabel?.(t) ?? entry.label })),
    { id: 'context', label: t('native.activity.tab.context', 'Context') },
  ];
  const tabs = (
    <View style={styles.tabsRow}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.tabsBar}
        contentContainerStyle={styles.tabs}
        accessibilityRole="tablist"
      >
        {tabEntries.map((entry) => {
          const ask = entry.id === 'activity';
          const count = ask ? waiting : (badges[entry.id] ?? 0);
          return (
            <Pressable
              key={entry.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: entry.id === resolvedFace }}
              accessibilityLabel={
                count > 0
                  ? ask
                    ? t('native.activity.tabWaiting', '{label}, {count} waiting for you', {
                        label: entry.label,
                        count: String(count),
                      })
                    : t('native.activity.tabNew', '{label}, {count} new', {
                        label: entry.label,
                        count: String(count),
                      })
                  : entry.label
              }
              onPress={() => setFace(entry.id)}
              style={styles.tab(entry.id === resolvedFace)}
            >
              <Text style={styles.tabText(entry.id === resolvedFace)}>{entry.label}</Text>
              {count > 0 ? (
                <TabBadge active ask={ask}>
                  {count}
                </TabBadge>
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
      <Button
        variant="ghost"
        size="sm"
        accessibilityLabel={t('native.activity.minimize', 'Minimize')}
        onPress={() => onOpenChange(false)}
      >
        {t('native.activity.minimize', 'Minimize')}
      </Button>
    </View>
  );
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        onDismiss={() => {
          afterDismiss.current?.(true);
          afterDismiss.current = null;
        }}
        scrollable={review !== undefined || (resolvedFace !== 'context' && selectedFace?.ownsScroll !== true)}
      >
        {!open ? null : review ? (
          <ReviewFace review={review} slotProps={activitySlots} />
        ) : resolvedFace === 'context' ? (
          <ContextFace sessionId={sessionId} slotProps={slotProps} sheet embedded header={tabs} />
        ) : DockPanel !== undefined && selectedFace?.ownsScroll === true ? (
          <DockPanel {...slotProps} dockHeader={tabs} />
        ) : (
          <>
            {tabs}
            {DockPanel !== undefined ? (
              <DockPanel {...slotProps} />
            ) : (
              <ActivityFace
                actionableGroups={actionableGroups}
                sessionId={sessionId}
                slotProps={activitySlots}
                scope={scope}
                compatibility={load?.compatibility}
                load={load}
                onRetry={onRetry}
                groupRefresh={groupRefresh.states}
                onRetryGroup={groupRefresh.retry}
              />
            )}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    tabsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingRight: theme.spacing(3),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    tabsBar: {
      flex: 1,
    },
    tabs: { gap: theme.spacing(6), paddingHorizontal: theme.spacing(5) },
    tab: (active: boolean) => ({
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(3),
      borderBottomWidth: 2,
      borderBottomColor: active ? theme.colors.green : 'transparent',
    }),
    tabText: (active: boolean) => ({
      ...text('base', active ? theme.colors.hi : theme.colors.text),
      fontWeight: active ? theme.fontWeight.semibold : theme.fontWeight.medium,
    }),
    face: { gap: theme.spacing(3), padding: theme.spacing(4) },
    pinned: {
      gap: theme.spacing(3),
      paddingTop: theme.spacing(3),
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors['border-soft'],
    },
    failure: { ...text('base', theme.colors.red), fontWeight: theme.fontWeight.semibold },
    meta: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    scope: { ...text('sm', theme.colors.dim), paddingHorizontal: theme.spacing(1) },
    // A gentle ask of the person, not a failure.
    ask: { color: theme.colors.magenta },
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors['tint-yellow'],
    },
    bannerText: text('sm', theme.colors.yellow),
    busyDot: {
      width: 8,
      height: 8,
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.yellow,
    },
    card: {
      gap: theme.spacing(1.5),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3.5),
      borderRadius: theme.borderRadius.lg,
      // Like the cockpit rail: an outline on the rail surface, no fill.
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
    },
    cardBody: { minWidth: 0, gap: theme.spacing(1.5) },
    // The summary under the name starts where the name does, past the 20 point icon.
    indent: { paddingLeft: 20 + theme.spacing(3) },
    cardHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    cardName: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    summary: (active: boolean) => text('sm', active ? theme.colors.yellow : theme.colors.dim),
    nothing: {
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderStyle: 'dashed',
      borderColor: theme.colors.border,
    },
    nothingTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    note: {
      flexDirection: 'row',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
      paddingTop: theme.spacing(2),
    },
    noteText: { ...text('sm', theme.colors.dim), flex: 1, lineHeight: theme.lineHeightRelaxed.sm },
  };
});
