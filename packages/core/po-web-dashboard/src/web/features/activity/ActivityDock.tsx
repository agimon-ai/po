import { useT } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  Button,
  ChevronRightIcon,
  CloseIcon,
  EmptyState,
  Kbd,
  LoadingState,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { IsolatedSlotFills } from '../../components/IsolatedSlotFills';
import {
  type ActivityGroup,
  isBackgroundBusy,
  noticeFocusTransientTabRequest,
  resolveActivityDestination,
  resolveActivityNoticeGroup,
  useActivityGroups,
  useDockFaceBadges,
  useDockFaces,
} from '../../lib/composition';
import { dashboardLogger } from '../../lib/dashboardLogger';
import {
  retryWebPluginCompositions,
  webPluginCompositionStore,
  webPluginMountState,
} from '../../lib/pluginCompositions';
import { activityGroupSlot, HOST_SLOTS } from '../../lib/pluginRegistry';
import { pluginSlotFills } from '../../lib/pluginSlotProps';
import { promptWakeStore } from '../../stores/composerSubmissionStore';
import {
  announceStatusToast,
  consumePendingDestination,
  consumePendingNoticeFocus,
  useInAppNotices,
} from '../../stores/inAppNoticeStore';
import { ACTIVITY_DETAIL_CHANNEL_TYPES, holdSessionChannelTypes } from '../../stores/sessionChannelHoldsStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { useActiveSession } from '../../stores/sessionStore';
import { resolveTransientTab } from '../../stores/transientTabsStore';
import { dockTabFor, setDockTab, uiStore } from '../../stores/uiStore';
import { useActivityAttention } from '../../stores/useActivityAttention';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';
import { ContextPanel } from './ContextPanel';
import { DockTabs } from './DockTabs';
import { RecoveryView, SessionRecovery } from './RecoveryCard';

/** How long a face that just appeared keeps its tint before it fades. */
const ATTENTION_MS = 2400;

export interface DockFaceSnapshot {
  sessionId: string | null;
  ids: ReadonlySet<string>;
}

/**
 * Faces that appeared while this session's dock was already on screen. Faces
 * present when the dock mounts or the session changes are not news.
 */
export function appearedFaces(before: DockFaceSnapshot | undefined, after: DockFaceSnapshot): string[] {
  if (before === undefined || before.sessionId !== after.sessionId) return [];
  return [...after.ids].filter((id) => !before.ids.has(id));
}

function useAppearingFaces(sessionId: string | null, faceIds: readonly string[]): readonly string[] {
  const previous = useRef<DockFaceSnapshot | undefined>(undefined);
  const [attention, setAttention] = useState<readonly string[]>([]);
  const key = faceIds.join('\n');
  useEffect(() => {
    const after = {
      sessionId,
      ids: new Set(key === '' ? [] : key.split('\n')),
    };
    const before = previous.current;
    previous.current = after;
    if (before?.sessionId !== sessionId) setAttention([]);
    const appeared = appearedFaces(before, after);
    if (appeared.length === 0) return;
    setAttention((current) => [...current, ...appeared]);
    // Not cleared on the next change: a second face appearing must not strand this one's tint.
    setTimeout(() => setAttention((current) => current.filter((id) => !appeared.includes(id))), ATTENTION_MS);
  }, [sessionId, key]);
  return attention;
}
/**
 * The column for everything that is not the transcript.
 *
 * `activity` is asynchronous work that outlives the turn that started it.
 * `context` is the composition that work runs under, and what carrying it costs.
 *
 * On the activity face the host owns only the frame: which groups exist, their
 * key chips, and what they render come from the packages that declare them.
 * Each declared group opens the keyed slot activity.<name>; the sections any
 * plugin registers under that name render there, in slot order, and a group
 * nobody fills shows the one-line summary the session's footer publishes.
 *
 * Only the person moves between faces. A face that appears later, such as
 * Author when a document opens, announces itself in the tab strip instead of
 * taking the dock over.
 */
export function ActivityDock({
  onClose,
  onOpenContent,
  scope,
  conversation,
  conversationBeside,
  conversationLabel,
}: {
  onClose: () => void;
  onOpenContent: () => void;
  /**
   * The conversation, passed only while the dock is on screen beside a panel
   * that gave up its own prompt. Its presence adds the Conversation face.
   */
  conversation?: ReactNode;
  /** The face the Conversation face sits beside, grouped, such as the plugin face whose canvas gave up the prompt. */
  conversationBeside?: string;
  /** What the conversation is about, such as the open file; names the Conversation face and its group. */
  conversationLabel?: string;
  /** Names what the activity face is showing when it is not the session itself, such as a workflow step. */
  scope?: string;
}) {
  const t = useT();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  // Only an offline reason shows here, so a status or timestamp change does not render the dock.
  const wake = useStore(promptWakeStore, (rows) => (activeId ? rows.get(activeId) : undefined));
  const offlineReason = useStore(sessionsStore, (state) => {
    const meta = state.activeId === null ? undefined : state.byId[state.activeId];
    return meta?.attach === 'offline' ? (meta.reason ?? '') : null;
  });
  const updateRequired = useStore(sessionsStore, (state) => state.updateRequired);
  const statuses = useActiveSession((state) => state.statuses);
  const widgets = useActiveSession((state) => state.widgets);
  const slotProps = usePluginSlotProps(activeId, onOpenContent);
  const tab = useStore(uiStore, (state) => dockTabFor(state, activeId));
  const declaredFaces = useDockFaces(activeId);
  const dockFaces = declaredFaces.filter(
    (face) => face.requiredMode === undefined || slotProps.activeModes?.includes(face.requiredMode),
  );
  const disabledSelection = declaredFaces.some(
    (face) => face.id === tab && face.requiredMode !== undefined && !slotProps.activeModes?.includes(face.requiredMode),
  );
  useEffect(() => {
    // Turning a mode off leaves Activity selected, even when the mode is enabled again.
    if (disabledSelection) setDockTab(activeId, 'activity');
  }, [activeId, disabledSelection]);
  const selectedFace = dockFaces.find((face) => face.id === tab);
  // Display only: a saved face that is not available yet (Author before its
  // document opens) shows Activity and comes back when it does.
  const resolvedTab =
    tab === 'context' ||
    tab === 'activity' ||
    (tab === 'conversation' && conversation !== undefined) ||
    selectedFace !== undefined
      ? tab
      : 'activity';
  const DockPanel = selectedFace?.panel;
  const badges = useDockFaceBadges(dockFaces, activeId);
  const { waitingCount: waiting, recovery } = useActivityAttention(activeId);
  const saved = wake === 'saved' && !recovery;
  const attention = useAppearingFaces(
    activeId,
    dockFaces.map((face) => face.id),
  ).filter((id) => id !== resolvedTab);
  const workspaceId = useStore(sessionsStore, (state) =>
    state.activeId === null ? undefined : state.byId[state.activeId]?.summary.workspaceId,
  );
  const compositionPhase = useStore(
    webPluginCompositionStore,
    (state) =>
      webPluginMountState(
        activeId === null
          ? { scope: 'host' }
          : {
              scope: 'session',
              sessionId: activeId,
              workspaceId: workspaceId ?? '',
            },
        state,
      ).phase,
  );
  const modes = useActiveSession((state) => state.modes);
  const groups = useActivityGroups(statuses, widgets, activeId, modes);
  const pendingFocus = useInAppNotices().pendingFocus;
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (activeId === null) return;
    let release: (() => void) | undefined;
    const sync = () => {
      const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
      if (visible && release === undefined) {
        release = holdSessionChannelTypes(activeId, ACTIVITY_DETAIL_CHANNEL_TYPES);
      } else if (!visible && release !== undefined) {
        release();
        release = undefined;
      }
    };
    sync();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', sync);
    return () => {
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', sync);
      release?.();
    };
  }, [activeId]);
  const resolveAbortRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
    },
    [activeId],
  );
  useEffect(() => {
    if (activeId === null || compositionPhase === 'loading') return;
    if (pendingFocus?.sessionId !== activeId) return;
    const refKind = pendingFocus.ref?.kind;
    const refId = pendingFocus.ref?.id;
    if (refId) {
      if (!refKind) return;
      const refGroup = resolveActivityNoticeGroup(activeId, refKind);
      if (!refGroup) return;
      const focusId = consumePendingNoticeFocus(activeId, refKind);
      if (!focusId) return;
      if (refGroup.resolveTransientTab) {
        resolveAbortRef.current?.abort();
        const controller = new AbortController();
        resolveAbortRef.current = controller;
        const request = noticeFocusTransientTabRequest(refGroup.name, refKind, focusId);
        void resolveTransientTab(request, {
          sessionId: activeId,
          slotProps,
          signal: controller.signal,
        }).then((result) => {
          if (controller.signal.aborted) return;
          if (result.status === 'resolved') {
            slotProps.openTransientTab(result.tab);
            return;
          }
          announceStatusToast(
            t('webDashboard.activity.destinationUnavailable', 'This section is no longer available'),
            undefined,
            'info',
          );
        });
        return;
      }
      if (refGroup.transientTab) {
        const transient = refGroup.transientTab();
        if (transient) slotProps.openTransientTab(transient);
      }
      return;
    }
    if (!pendingFocus.destination) return;
    const destination = consumePendingDestination(activeId);
    if (!destination) return;
    const targetGroup = resolveActivityDestination(groups, destination, activeId);
    if (targetGroup?.transientTab) {
      const transient = targetGroup.transientTab();
      if (transient) slotProps.openTransientTab(transient);
      return;
    }
    if (targetGroup) {
      setDockTab(activeId, 'activity');
      const card = scrollRef.current?.querySelector<HTMLElement>(`[data-testid="activity-${destination}"]`);
      if (card) {
        const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
        card.scrollIntoView?.({
          block: 'nearest',
          behavior: reduced ? 'auto' : 'smooth',
        });
      }
      return;
    }
    announceStatusToast(
      t('webDashboard.activity.destinationUnavailable', 'This section is no longer available'),
      undefined,
      'info',
    );
  }, [activeId, compositionPhase, pendingFocus, groups, slotProps, t]);
  const ordinaryGroups = groups.filter((group) => group.placement !== 'bottom');
  const pinnedGroups = groups.filter((group) => group.placement === 'bottom');
  const busy = groups.filter(isBackgroundBusy).length;
  const hasBareActivityFills =
    activeId === null && pluginSlotFills(HOST_SLOTS.activity, activeId).some((fill) => fill.component !== undefined);

  return (
    <aside
      data-testid="activity-dock"
      className="flex w-[min(360px,calc(100vw-48px))] shrink-0 flex-col overflow-hidden border-l border-po-border-soft bg-po-rail sm:w-[360px]"
    >
      <div className="flex h-16 shrink-0 items-end gap-4 border-b border-po-border-soft px-5">
        <DockTabs
          contributed={dockFaces}
          conversation={conversation !== undefined}
          conversationBeside={conversationBeside}
          conversationLabel={conversationLabel}
          active={resolvedTab}
          onSelect={(id) => setDockTab(activeId, id)}
          badges={badges}
          waiting={waiting + Number(saved)}
          blocked={!!recovery || saved}
          attention={attention}
        />
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon"
          data-testid="activity-close"
          aria-label={t('webDashboard.activity.hideActivity', 'Hide activity')}
          title={t('webDashboard.activity.hideActivity', 'Hide activity')}
          onClick={onClose}
          className="mb-4 text-po-dim"
        >
          <CloseIcon aria-hidden className="size-3.5" />
        </Button>
      </div>

      {resolvedTab === 'conversation' ? (
        conversation
      ) : DockPanel !== undefined ? (
        <DockPanel {...slotProps} />
      ) : resolvedTab === 'context' ? (
        <ContextPanel />
      ) : (
        <>
          <div
            ref={scrollRef}
            data-testid="activity-scroll"
            className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4"
          >
            {scope === undefined ? null : (
              <p data-testid="activity-scope" className="px-1 text-sm text-po-dim">
                {scope}
              </p>
            )}
            {saved && offlineReason === null ? <RecoveryView state="saved" /> : null}
            {recovery && activeId && offlineReason === null ? (
              <SessionRecovery
                key={JSON.stringify([activeId, recovery.attemptId])}
                sessionId={activeId}
                state={wake === 'failed' && recovery.state === 'failed' ? 'failed' : undefined}
                reason={recovery.reason}
              />
            ) : null}
            {offlineReason !== null ? (
              <output
                data-testid="activity-offline"
                className={updateRequired ? 'block px-1 text-sm text-po-magenta' : 'block px-1 text-sm text-po-dim'}
              >
                {offlineReason || t('webDashboard.activity.reconnecting', 'Reconnecting')}
                {!updateRequired && offlineReason ? (
                  <> {t('approval.ui.reconnect', 'Reconnect to try again.')}</>
                ) : null}
              </output>
            ) : null}
            {compositionPhase === 'error' ? (
              <EmptyState
                data-testid="activity-error"
                size={groups.length === 0 ? 'compact' : 'inline'}
                tone="error"
                title={t('webDashboard.activity.loadFailed', 'Activity failed to load')}
                action={{
                  label: t('webDashboard.activity.tryAgain', 'Try again'),
                  testId: 'activity-retry',
                  onAction: () =>
                    void retryWebPluginCompositions().catch((error: unknown) =>
                      dashboardLogger.error('Retry web plugin compositions failed.', { error }),
                    ),
                }}
              />
            ) : null}
            {!saved && !recovery && groups.length === 0 && compositionPhase === 'loading' ? (
              <LoadingState
                data-testid="activity-loading"
                size="compact"
                label={t('webDashboard.activity.loadingActivity', 'Loading activity')}
              />
            ) : null}
            {groups.length === 0 &&
            !saved &&
            !recovery &&
            !hasBareActivityFills &&
            compositionPhase !== 'loading' &&
            compositionPhase !== 'error' ? (
              <EmptyState
                data-testid="activity-empty"
                size="compact"
                title={t('webDashboard.activity.nothingSupervised', 'Nothing supervised yet')}
                description={t(
                  'webDashboard.activity.nothingSupervisedDescription',
                  "A package's group appears here once its extension reports in.",
                )}
              />
            ) : null}
            {ordinaryGroups.map((group) => (
              <ActivityGroupView key={group.name} group={group} slotProps={slotProps} />
            ))}

            {slotProps.renderSlot(HOST_SLOTS.activity)}
            {slotProps.renderSlot(HOST_SLOTS.activityPromo)}
          </div>

          {pinnedGroups.length > 0 ? (
            <div
              data-testid="activity-pinned"
              className="flex max-h-[45%] shrink-0 flex-col gap-3 overflow-y-auto border-t border-po-border-soft bg-po-rail px-4 pt-3 pb-4"
            >
              {pinnedGroups.map((group) => (
                <ActivityGroupView key={group.name} group={group} slotProps={slotProps} />
              ))}
            </div>
          ) : null}

          {busy > 0 ? (
            <div className="shrink-0 border-t border-po-border-soft bg-po-rail px-4 py-2">
              <output
                data-testid="activity-busy"
                className="flex items-center gap-2 rounded-lg bg-po-tint-yellow px-3 py-2 text-sm text-po-yellow"
              >
                <span aria-hidden className="mx-0.5 size-2 shrink-0 rounded-full bg-current" />
                {t('webDashboard.activity.runningInBackground', '{count} running in the background', { count: busy })}
              </output>
            </div>
          ) : null}
        </>
      )}
    </aside>
  );
}

/** Plugin group names are lowercase identifiers; the heading reads in sentence case. */
function sentenceCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function ActivityGroupView({
  group,
  slotProps,
}: {
  group: ActivityGroup;
  slotProps: ReturnType<typeof usePluginSlotProps>;
}) {
  const t = useT();
  // Plugins without icon metadata get the host's generic mark rather than nothing.
  const GroupIcon = group.icon ?? ActivityIcon;
  const label = group.label ?? sentenceCase(group.name);
  const busy = isBackgroundBusy(group);
  const slot = activityGroupSlot(group.name);
  const hasFills = pluginSlotFills(slot, slotProps.sessionId).some((fill) => fill.component !== undefined);
  const summaryNode = (
    <p
      data-testid={`activity-summary-${group.name}`}
      className={`text-sm first-letter:uppercase ${busy ? 'text-po-yellow' : 'text-po-dim'}`}
    >
      {group.summary || t('webDashboard.activity.idle', 'Idle')}
    </p>
  );
  const failedFallback = group.summary ? (
    summaryNode
  ) : (
    <EmptyState
      data-testid={`activity-fallback-${group.name}`}
      size="inline"
      tone="error"
      title={t('webDashboard.activity.sectionUnavailable', 'Could not display this section.')}
    />
  );
  const heading = (
    <>
      <span className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi">{label}</span>
      {group.keys ? (
        <Kbd data-testid={`activity-keys-${group.name}`} className="bg-po-bg">
          {group.keys}
        </Kbd>
      ) : null}
    </>
  );
  return (
    <div
      data-testid={`activity-${group.name}`}
      data-active={group.active}
      className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2 rounded-lg border border-po-border-soft px-4 py-4"
    >
      {/* One marker per head, carrying the busy colour. */}
      <GroupIcon aria-hidden className={`mt-0.5 size-5 shrink-0 ${busy ? 'text-po-yellow' : 'text-po-hi'}`} />
      <div className="flex min-w-0 flex-col">
        {/* A group that owns a panel opens it from its own name: the tab is
            temporary, so the tab strip carries it only while the reader is
            using it. Only those headings get a chevron. */}
        {group.transientTab === undefined ? (
          <span className="flex min-w-0 items-center gap-2">{heading}</span>
        ) : (
          <Button
            variant="ghost"
            size="xs"
            data-testid={`activity-open-${group.name}`}
            title={t('webDashboard.activity.openGroup', 'Open {name}', {
              name: label,
            })}
            onClick={() => {
              const tab = group.transientTab?.();
              if (tab !== undefined) slotProps.openTransientTab(tab);
            }}
            className="group/heading h-auto min-w-0 justify-start gap-2 px-0 py-0 hover:bg-transparent"
          >
            {heading}
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-faint group-hover/heading:text-po-dim" />
          </Button>
        )}
      </div>
      {/* Decision groups (Approval, Questions) need the width for their controls, so they drop the icon gutter. */}
      <div className={group.collapsible === false ? 'col-span-full min-w-0' : 'col-start-2 min-w-0'}>
        {hasFills ? (
          <IsolatedSlotFills
            slot={slot}
            sessionId={slotProps.sessionId}
            slotProps={slotProps}
            fallback={failedFallback}
          />
        ) : (
          summaryNode
        )}
      </div>
    </div>
  );
}
