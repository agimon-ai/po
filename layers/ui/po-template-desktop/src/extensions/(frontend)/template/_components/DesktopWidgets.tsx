import { PO_REGIONS, useT } from '@agimon-ai/po-core/web';
import {
  ActivityIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  EmptyState,
  LoadingState,
  PlusIcon,
  SlidersIcon,
} from '@agimon-ai/po-web-components';
import {
  activityGroupSlot,
  announceStatusToast,
  consumePendingDestination,
  isBackgroundBusy,
  IsolatedSlotFills,
  pluginSlotFills,
  retryWebPluginCompositions,
  sessionsStore,
  useActiveSession,
  resolveActivityDestination,
  useActivityGroups,
  useActivityAttention,
  useInAppNotices,
  usePluginSlotProps,
  webPluginCompositionStore,
  webPluginMountState,
  type ActivityGroup,
} from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { attentionWidgets } from '../_lib/attentionWidgets';
import { chosenWidgets, type DesktopLayout } from '../_lib/windowLayout';
import { GLASS } from './DesktopWindow';

/** Plugin group names are lowercase identifiers; the heading reads in sentence case. */
function sentenceCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * One activity group. Folded it shows its name and one summary line, so every group fits the
 * column; unfolded it shows what the group's package renders.
 */
function Widget({
  group,
  slotProps,
  editing,
  expanded,
  onRemove,
  onToggle,
}: {
  group: ActivityGroup;
  slotProps: ReturnType<typeof usePluginSlotProps>;
  editing: boolean;
  expanded: boolean;
  onRemove: () => void;
  onToggle: () => void;
}) {
  const t = useT();
  // Only a group whose package renders detail has more to show than its summary.
  const slot = activityGroupSlot(group.name);
  const detailed = pluginSlotFills(slot, slotProps.sessionId).some((fill) => fill.component !== undefined);
  const collapsible = group.collapsible !== false;
  const open = detailed && (!collapsible || expanded);
  const Glyph = group.icon ?? ActivityIcon;
  const label = group.label ?? sentenceCase(group.name);
  const busy = isBackgroundBusy(group);
  // The folded line says only what is known: the package's summary, that it is busy, or, for a group
  // with nothing more to show, that it is idle. A folded group with detail and no summary says nothing,
  // because its detail (warnings, agents, a plan) may well be there.
  const folded =
    group.summary ||
    (busy
      ? t('templateDesktop.widgets.working', 'Working')
      : detailed
        ? null
        : t('templateDesktop.widgets.idle', 'Idle'));
  const heading = (
    <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-po-dim">
      <Glyph aria-hidden className={`size-3.5 shrink-0 ${busy ? 'text-po-yellow' : ''}`} />
      <span className="truncate">{label}</span>
    </span>
  );
  return (
    <section
      aria-label={label}
      data-testid={`desktop-widget-${group.name}`}
      data-active={group.active}
      className={`relative flex shrink-0 flex-col gap-2 rounded-2xl px-4 py-3.5 shadow-sm ${GLASS}`}
    >
      {editing ? (
        <button
          type="button"
          aria-label={t('templateDesktop.widgets.remove', 'Remove {label}', { label })}
          onClick={onRemove}
          className="absolute -top-1.5 -left-1.5 grid size-5 place-items-center rounded-full bg-po-panel text-po-dim shadow-md ring-1 ring-po-border hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
        >
          <span aria-hidden className="h-px w-2.5 bg-current" />
        </button>
      ) : null}
      <div className="flex min-w-0 items-center justify-between gap-2">
        {/* A group that owns a panel opens it from its own name, as in the Activity dock. */}
        {group.transientTab === undefined ? (
          heading
        ) : (
          <button
            type="button"
            title={t('templateDesktop.widgets.open', 'Open {name}', { name: label })}
            onClick={() => {
              const tab = group.transientTab?.();
              if (tab !== undefined) slotProps.openTransientTab(tab);
            }}
            className="group/heading flex min-w-0 items-center gap-1 text-left focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
          >
            {heading}
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-faint group-hover/heading:text-po-dim" />
          </button>
        )}
        {detailed && collapsible ? (
          <button
            type="button"
            aria-expanded={open}
            aria-label={
              open
                ? t('templateDesktop.widgets.fold', 'Fold {label}', { label })
                : t('templateDesktop.widgets.unfold', 'Unfold {label}', { label })
            }
            title={
              open
                ? t('templateDesktop.widgets.showLess', 'Show less')
                : t('templateDesktop.widgets.showMore', 'Show more')
            }
            data-testid={`desktop-widget-toggle-${group.name}`}
            onClick={onToggle}
            className="grid size-6 shrink-0 place-items-center rounded-full text-po-dim hover:bg-po-rail hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
          >
            <ChevronDownIcon aria-hidden className={`size-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
        ) : null}
      </div>
      {open ? (
        <IsolatedSlotFills
          slot={slot}
          sessionId={slotProps.sessionId}
          slotProps={slotProps}
          fallback={
            group.summary ? (
              <p
                data-testid={`desktop-widget-summary-${group.name}`}
                className={`truncate text-base first-letter:uppercase ${busy ? 'text-po-yellow' : 'text-po-hi'}`}
              >
                {group.summary}
              </p>
            ) : (
              <EmptyState
                data-testid={`desktop-widget-fallback-${group.name}`}
                size="inline"
                tone="error"
                title={t('templateDesktop.widgets.sectionUnavailable', 'Could not display this section.')}
              />
            )
          }
        />
      ) : folded === null ? null : (
        <p
          data-testid={`desktop-widget-summary-${group.name}`}
          className={`truncate text-base first-letter:uppercase ${busy ? 'text-po-yellow' : 'text-po-hi'}`}
        >
          {folded}
        </p>
      )}
    </section>
  );
}

/**
 * Activity as widgets the person chooses: one card per activity group the focused session's
 * plugins declare. Customise removes with the minus and adds from the tray. The other rail tabs
 * (Context and the plugins' faces) are picked in the bar and take this column's place.
 */
export function DesktopWidgets({
  layout,
  activeId,
  editing,
  overlay,
  onEditingChange,
  onRemove,
  onAdd,
  onToggleExpanded,
}: {
  layout: DesktopLayout;
  activeId: string | null;
  editing: boolean;
  /** Phone width: the column floats over the windows instead of taking space. */
  overlay: boolean;
  onEditingChange: (editing: boolean) => void;
  onRemove: (name: string, available: readonly string[]) => void;
  onAdd: (name: string, available: readonly string[]) => void;
  onToggleExpanded: (name: string) => void;
}) {
  const t = useT();
  const statuses = useActiveSession((state) => state.statuses);
  const widgets = useActiveSession((state) => state.widgets);
  const workspaceId = useStore(sessionsStore, (state) =>
    activeId === null ? undefined : state.byId[activeId]?.summary.workspaceId,
  );
  const compositionPhase = useStore(
    webPluginCompositionStore,
    (state) =>
      webPluginMountState(
        activeId === null
          ? { scope: 'host' }
          : { scope: 'session', sessionId: activeId, workspaceId: workspaceId ?? '' },
        state,
      ).phase,
  );
  const groups = useActivityGroups(statuses, widgets, activeId);
  const slotProps = usePluginSlotProps(activeId);
  const pendingFocus = useInAppNotices().pendingFocus;
  const asideRef = useRef<HTMLElement>(null);
  const [temporaryReveal, setTemporaryReveal] = useState<{ sessionId: string | null; name: string | null }>({
    sessionId: null,
    name: null,
  });
  useEffect(() => {
    if (activeId === null || compositionPhase === 'loading') return;
    if (pendingFocus?.sessionId !== activeId || !pendingFocus.destination || pendingFocus.ref?.id) return;
    const destination = consumePendingDestination(activeId);
    if (!destination) return;
    const targetGroup = resolveActivityDestination(groups, destination, activeId);
    if (targetGroup?.transientTab) {
      const transient = targetGroup.transientTab();
      if (transient) slotProps.openTransientTab(transient);
      return;
    }
    if (targetGroup) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) setTemporaryReveal({ sessionId: activeId, name: targetGroup.name });
      });
      const frame = requestAnimationFrame(() => {
        if (cancelled) return;
        const card = asideRef.current?.querySelector<HTMLElement>(`[data-testid="desktop-widget-${destination}"]`);
        if (card) {
          const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
          card.scrollIntoView?.({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
        }
      });
      return () => {
        cancelled = true;
        cancelAnimationFrame(frame);
      };
    }
    announceStatusToast(
      t('templateDesktop.widgets.destinationUnavailable', 'This section is no longer available'),
      undefined,
      'info',
    );
    return;
  }, [activeId, compositionPhase, pendingFocus, groups, slotProps, t]);
  const available = groups.map((group) => group.name);
  const chosen = chosenWidgets(layout, available);
  const { actionableGroups } = useActivityAttention(activeId);
  const { shown: selected, expanded } = attentionWidgets(layout, available, actionableGroups);
  const revealedName = temporaryReveal.sessionId === activeId ? temporaryReveal.name : null;
  const effectiveChosen =
    revealedName !== null && available.includes(revealedName) && !selected.includes(revealedName)
      ? [revealedName, ...selected]
      : selected;
  const shown = effectiveChosen.flatMap((name) => groups.filter((group) => group.name === name));
  const ordinaryShown = shown.filter((group) => group.placement !== 'bottom');
  const pinnedShown = shown.filter((group) => group.placement === 'bottom');
  const orderedShown = [...ordinaryShown, ...pinnedShown];
  const hidden = groups.filter((group) => !chosen.includes(group.name));

  return (
    <aside
      ref={asideRef}
      data-po-region={PO_REGIONS.activity}
      data-testid="desktop-widgets"
      // The margin keeps the scrolling edge clear of the bar, the gap windows keep; the padding
      // spaces the first and last card from that edge.
      aria-label={t('templateDesktop.widgets.activity', 'Activity')}
      className={`mb-1.5 flex min-h-0 w-[22rem] max-w-[calc(100%-1.5rem)] shrink-0 flex-col gap-3 overflow-y-auto overscroll-contain pt-3 pb-1.5 pr-3 pl-2 [scrollbar-width:thin] ${
        overlay ? 'absolute inset-y-0 right-0 z-[60] pl-3' : ''
      }`}
    >
      {compositionPhase === 'error' ? (
        <div className={`rounded-2xl px-4 py-3.5 shadow-sm ${GLASS}`}>
          <EmptyState
            data-testid="desktop-widgets-error"
            size={groups.length === 0 ? 'compact' : 'inline'}
            surface="plain"
            tone="error"
            title={t('templateDesktop.widgets.loadFailed', 'Activity failed to load')}
            action={{
              label: t('templateDesktop.widgets.tryAgain', 'Try again'),
              onAction: () =>
                void retryWebPluginCompositions().catch((error: unknown) => {
                  if (typeof globalThis.reportError === 'function')
                    globalThis.reportError(error instanceof Error ? error : new Error(String(error)));
                }),
            }}
          />
        </div>
      ) : null}
      {groups.length === 0 && compositionPhase === 'loading' ? (
        <div className={`rounded-2xl px-4 py-3.5 shadow-sm ${GLASS}`}>
          <LoadingState
            data-testid="desktop-widgets-loading"
            size="compact"
            label={t('templateDesktop.widgets.loadingActivity', 'Loading activity')}
          />
        </div>
      ) : null}
      {orderedShown.map((group) => (
        <Widget
          key={group.name}
          group={group}
          slotProps={slotProps}
          editing={editing && chosen.includes(group.name)}
          expanded={expanded.includes(group.name) || revealedName === group.name}
          onRemove={() => onRemove(group.name, available)}
          onToggle={() => onToggleExpanded(group.name)}
        />
      ))}
      {orderedShown.length === 0 && !editing && compositionPhase !== 'loading' && compositionPhase !== 'error' ? (
        <p className={`rounded-2xl px-4 py-3.5 text-sm text-po-dim ${GLASS}`}>
          {groups.length === 0
            ? t('templateDesktop.widgets.nothingSupervised', 'Nothing supervised yet.')
            : t('templateDesktop.widgets.noneChosen', 'No widgets chosen.')}
        </p>
      ) : null}
      {editing ? (
        <div className={`flex flex-col gap-0.5 rounded-2xl p-2 ${GLASS}`}>
          <span className="px-2 pt-1 pb-1 text-sm font-medium text-po-dim">
            {t('templateDesktop.widgets.add', 'Add a widget')}
          </span>
          {hidden.map((group) => {
            const Glyph = group.icon ?? ActivityIcon;
            return (
              <button
                key={group.name}
                type="button"
                onClick={() => onAdd(group.name, available)}
                className="flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-base font-medium text-po-text hover:bg-po-rail focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none"
              >
                <Glyph aria-hidden className="size-4 text-po-dim" />
                <span className="flex-1">{group.label ?? sentenceCase(group.name)}</span>
                <PlusIcon aria-hidden className="size-3.5 text-po-dim" />
              </button>
            );
          })}
          {hidden.length === 0 ? (
            <span className="px-2 pb-1 text-sm text-po-dim">
              {t('templateDesktop.widgets.allShowing', 'Every widget is showing.')}
            </span>
          ) : null}
        </div>
      ) : null}
      <Button
        variant={editing ? 'primary' : 'ghost'}
        size="sm"
        onClick={() => onEditingChange(!editing)}
        className={`shrink-0 gap-1.5 self-center rounded-full ${editing ? 'px-5' : 'text-po-dim'}`}
      >
        {editing ? null : <SlidersIcon className="size-3.5" />}
        {editing ? t('templateDesktop.widgets.done', 'Done') : t('templateDesktop.widgets.customise', 'Customise')}
      </Button>
    </aside>
  );
}
