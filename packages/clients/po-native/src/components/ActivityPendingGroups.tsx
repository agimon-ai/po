/**
 * Actionable Activity groups whose stores are still empty: the hub summary says something waits for the
 * person (an approval, say) before the owning package has loaded it. The sheet asks each such group to
 * refresh and shows a loading row, then a retryable fallback, instead of "Nothing supervised yet".
 */
import { useT } from '@agimon-ai/po-core/native';
import type { ActivityGroupContribution } from '@agimon-ai/po-core/web';
import { ActivityIcon, EmptyState, fontOf, IconColorContext, LoadingState } from '@agimon-ai/po-native-components';
import { pluginActivityGroups, subscribeWebPluginRegistry } from '@agimon-ai/po-web-dashboard/core';
import { createElement, useCallback, useEffect, useState } from 'react';
import { AppState, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export type GroupRefreshState = 'loading' | 'settled';

/** A waiting group the dock cannot draw yet, with what its card needs. */
export interface PendingActivityGroup {
  name: string;
  label: string;
  icon?: ActivityGroupContribution['icon'];
  refresh?: (sessionId: string) => Promise<void>;
}

/** Plugin group names are lowercase identifiers; the heading reads in sentence case. */
function sentenceCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Groups the attention count calls actionable but the dock hides because their store is empty.
 * The hub can report approval before registration. Until then, Retry reloads the session extensions.
 */
export function pendingActivityGroups(
  actionableGroups: readonly string[],
  visibleGroups: readonly string[],
  contributions: readonly ActivityGroupContribution[],
  translate: (key: string, fallback: string) => string,
): PendingActivityGroup[] {
  return actionableGroups.flatMap<PendingActivityGroup>((name) => {
    if (visibleGroups.includes(name)) return [];
    const contribution = contributions.find((entry) => entry.name === name);
    if (contribution?.refresh === undefined) {
      return name === 'approval' ? [{ name, label: translate('approval.activityGroup.label', 'Approval') }] : [];
    }
    const label =
      typeof contribution.label === 'function'
        ? contribution.label(translate)
        : (contribution.label ?? sentenceCase(name));
    return [
      {
        name,
        label,
        refresh: contribution.refresh,
        ...(contribution.icon === undefined ? {} : { icon: contribution.icon }),
      },
    ];
  });
}

/** Asks one plugin activity group to load its state now; a failure leaves the sheet's retry in charge. */
export function refreshActivityGroup(sessionId: string, name: string): void {
  const group = pluginActivityGroups(sessionId).find((entry) => entry.name === name);
  void group?.refresh?.(sessionId).catch(() => undefined);
}

/**
 * Refreshes every group that can, once each time the sheet opens and whenever the app returns to the
 * foreground while it is open. Returns each group's refresh state and a retry for one group.
 */
export function useActivityGroupRefresh(
  sessionId: string,
  open: boolean,
): { states: Readonly<Record<string, GroupRefreshState>>; retry: (name: string) => void } {
  const [current, setCurrent] = useState<{ sessionId: string; states: Readonly<Record<string, GroupRefreshState>> }>({
    sessionId,
    states: {},
  });
  const run = useCallback(
    (only?: string) => {
      const targets = pluginActivityGroups(sessionId).filter(
        (group) => group.refresh !== undefined && (only === undefined || group.name === only),
      );
      if (targets.length === 0) return;
      setCurrent((previous) => ({
        sessionId,
        states: {
          ...(previous.sessionId === sessionId ? previous.states : {}),
          ...Object.fromEntries(targets.map((group) => [group.name, 'loading' as const])),
        },
      }));
      for (const group of targets) {
        const settle = () =>
          setCurrent((previous) =>
            previous.sessionId === sessionId
              ? { sessionId, states: { ...previous.states, [group.name]: 'settled' } }
              : previous,
          );
        // A transport failure settles too: the fallback offers Retry.
        void Promise.resolve()
          .then(() => group.refresh!(sessionId))
          .then(settle, settle);
      }
    },
    [sessionId],
  );
  useEffect(() => {
    if (!open || !sessionId) return;
    // Registrations can arrive after opening. Ignore changes to other sessions and unchanged loaders.
    let loaders = new Map<string, ActivityGroupContribution['refresh']>();
    const sync = () => {
      const next = new Map(pluginActivityGroups(sessionId).map(({ name, refresh }) => [name, refresh]));
      for (const [name, refresh] of next) {
        if (refresh && loaders.get(name) !== refresh) run(name);
      }
      loaders = next;
    };
    const unsubscribe = subscribeWebPluginRegistry(sync);
    sync();
    const subscription =
      typeof AppState?.addEventListener === 'function'
        ? AppState.addEventListener('change', (state) => {
            if (state === 'active') run();
          })
        : undefined;
    return () => {
      unsubscribe();
      subscription?.remove();
    };
  }, [open, sessionId, run]);
  return { states: current.sessionId === sessionId ? current.states : {}, retry: run };
}

/** A waiting group's card while its package loads it, then a calm retry if nothing arrived. */
export function PendingGroupCard({
  group,
  state,
  onRetry,
}: {
  group: PendingActivityGroup;
  state: GroupRefreshState | undefined;
  onRetry?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.card} accessibilityLabel={group.label}>
      <View style={styles.cardHead}>
        <IconColorContext.Provider value="hi">
          {group.icon ? createElement(group.icon, { 'aria-hidden': true }) : <ActivityIcon size={20} />}
        </IconColorContext.Provider>
        <Text style={styles.cardName}>{group.label}</Text>
      </View>
      {state === 'settled' ? (
        <EmptyState
          size="inline"
          title={
            group.refresh
              ? t('native.activity.waitingGone', 'This request may have been answered elsewhere.')
              : t('native.activity.sectionUnavailable', 'Could not display this section.')
          }
          action={onRetry ? { label: t('native.common.retry', 'Retry'), onAction: onRetry } : undefined}
        />
      ) : (
        <LoadingState size="inline" label={t('native.activity.loadingWaiting', 'Loading waiting request...')} />
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  card: {
    gap: theme.spacing(1.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  cardName: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
    fontWeight: theme.fontWeight.semibold,
    flex: 1,
  },
}));
