import { useLocale, useT, type t as translate } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  LiveDuration,
  KebabIcon,
  LoadingState,
  Panel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  STATUS_EDGE,
  StatusBadge,
  type StatusTone,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState, useCallback } from 'react';
import { FlatList, Pressable, Text, View, type StyleProp, type TextStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import type { SubagentRun, SubagentRunState } from '../../../../../types/webSubagents';
import { abbreviateCwd, agentDisplay, agentRunLabel, formatRunDuration, formatTokens } from '../_lib/format';
import { formatRunDisplay } from '../_lib/subagentsStore.native';
import { isTerminalRun } from '../_lib/subagentsStore.native';
import { subagentStateLabel } from '../tool/_lib/toolText';

const BADGES = (
  t: (key: string, fallback: string) => string,
): Readonly<Record<SubagentRunState, { label: string; tone: StatusTone }>> => ({
  queued: { label: t('team.ui.queued', 'Queued'), tone: 'neutral' },
  running: { label: t('team.ui.running', 'Running'), tone: 'running' },
  done: { label: t('team.ui.done', 'Done'), tone: 'ok' },
  failed: { label: t('team.ui.failed', 'Failed'), tone: 'error' },
  stopped: { label: t('team.ui.stopped', 'Stopped'), tone: 'neutral' },
});

export type CompactAgentAction = 'launch' | 'thread' | 'details' | 'stop' | 'clear';
type Action = CompactAgentAction;

export function elapsedRun(item: SubagentRun, now: number, t?: typeof translate): string {
  return formatRunDuration(
    Math.max(0, (item.endedAt ?? (isTerminalRun(item) ? item.lastUpdate : now)) - item.startedAt),
    t,
  );
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '') ?? '';
}

/** Duration-only clock on the UI thread, never a React state tick. */
export function RunElapsed({
  item,
  now,
  active = true,
  style,
}: {
  item: SubagentRun;
  now?: number;
  active?: boolean;
  style?: StyleProp<TextStyle>;
}) {
  const t = useT();
  const clock = useCallback(
    (clockNow: number) => {
      const time = now ?? clockNow;
      const text = elapsedRun(item, time, t);
      if (now !== undefined || !active || isTerminalRun(item) || item.endedAt !== undefined) return { text };
      return { text, nextMs: 60_000 - (Math.max(0, time - item.startedAt) % 60_000) };
    },
    [item, now, active, t],
  );
  return <LiveDuration clock={clock} style={style} />;
}

function RunActions({
  allowed = false,
  item,
  stopping,
  initiallyOpen,
  onAction,
}: {
  item: SubagentRun;
  allowed?: boolean;
  stopping: boolean;
  initiallyOpen: boolean;
  onAction: (action: Action, item: SubagentRun) => void;
}) {
  const t = useT();
  return (
    <DropdownMenu defaultOpen={initiallyOpen}>
      <DropdownMenuTrigger
        variant="ghost"
        size="icon"
        style={styles.menu}
        testID={`compact-run-menu-${item.runId}`}
        accessibilityLabel={t('team.ui.actionsFor', 'Actions for {name}', { name: agentRunLabel(item) })}
      >
        <KebabIcon size={14} />
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuItem onSelect={() => onAction('thread', item)}>
          {t('team.ui.openThread', 'Open thread')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onAction('details', item)}>
          {t('team.ui.details', 'Details')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {isTerminalRun(item) ? (
          <DropdownMenuItem onSelect={() => onAction('clear', item)}>
            {t('team.ui.clearFromTheList', 'Clear from the list')}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem
            variant="destructive"
            disabled={stopping || !allowed}
            onSelect={() => onAction('details', item)}
          >
            {stopping ? t('team.ui.stopping', 'Stopping…') : t('team.ui.stop', 'Stop')}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CompactRun({
  allowed = false,
  shortId,
  now,
  item,
  stopping,
  menuRunId,
  stopError,
  onAction,
}: {
  now?: number;
  item: SubagentRun;
  allowed?: boolean;
  stopping: boolean;
  shortId?: string;
  menuRunId?: string;
  stopError?: string;
  onAction: (action: Action, item: SubagentRun) => void;
}) {
  const t = useT();
  const who = agentDisplay(item);
  const badge = BADGES(t)[item.state];
  const summary = item.promptWithheld
    ? t('team.ui.promptWithheldThisTaskWasMarkedSensitive', 'Prompt withheld: this task was marked sensitive.')
    : firstLine(item.error ?? item.summary ?? item.task) || t('team.ui.noPromptRecorded', 'No prompt recorded');
  return (
    <Panel testID={`compact-run-${item.runId}`} style={styles.card(STATUS_EDGE[badge.tone])}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('team.ui.openConversation', "Open {name}'s conversation", { name: who.name })}
        testID={`compact-run-open-${item.runId}`}
        onPress={() => onAction('thread', item)}
        style={styles.open}
      >
        <View style={styles.rowHead}>
          <AgentAvatar name={who.name} seed={who.seed} size="sm" />
          <View style={styles.nameBlock}>
            <Text numberOfLines={2} style={styles.name}>
              {who.name}
            </Text>
            <Text style={styles.shortId}>{shortId}</Text>
            <View style={styles.elapsed}>
              {who.role ? (
                <Text numberOfLines={1} style={styles.dim}>
                  {who.role} ·{' '}
                </Text>
              ) : null}
              <RunElapsed item={item} now={now} style={styles.dim} />
            </View>
          </View>
          <StatusBadge tone={badge.tone} style={badge.tone === 'neutral' ? styles.neutralBadge : undefined}>
            {stopping ? t('team.ui.stopping', 'Stopping…') : badge.label}
          </StatusBadge>
        </View>
        <Text numberOfLines={2} style={item.error ? styles.error : styles.workText}>
          {summary}
        </Text>
        {stopError ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {stopError}
          </Text>
        ) : null}
      </Pressable>
      <RunActions
        allowed={allowed}
        item={item}
        stopping={stopping}
        initiallyOpen={menuRunId === item.runId}
        onAction={onAction}
      />
    </Panel>
  );
}

/** Same prompt/report/failure and control contract as the web run details sheet. */
export function CompactRunDetails({
  allowed = false,
  now,
  stopError,
  item,
  stopping,
  onClose,
  onAction,
}: {
  now?: number;
  stopError?: string;
  item: SubagentRun;
  allowed?: boolean;
  stopping: boolean;
  onClose: () => void;
  onAction: (action: Action, item: SubagentRun) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const badge = BADGES(t)[item.state];
  const terminal = isTerminalRun(item);
  const [confirming, confirm] = useState(false);
  const facts = [
    [t('team.ui.run', 'Run'), item.runId],
    ...(item.taskRef ? [[t('team.ui.task', 'Task'), item.taskRef]] : []),
    [t('team.ui.model', 'Model'), item.model ?? t('team.ui.theRuntimeDefault', 'The runtime default')],
    [t('team.ui.folder', 'Folder'), abbreviateCwd(item.cwd)],
    ...(item.currentTool ? [[t('team.ui.currentAction', 'Current action'), item.currentTool]] : []),
    [
      t('team.ui.work', 'Work'),
      [
        item.toolCount === undefined
          ? t('team.ui.noToolsReported', 'No tools reported')
          : t('team.ui.toolCount', '{count} tools', { count: item.toolCount }),
        item.tokens === undefined
          ? undefined
          : t('team.ui.tokenCountShort', '{count} tk', { count: formatTokens(item.tokens, locale) }),
      ]
        .filter(Boolean)
        .join(' · '),
    ],
  ];
  const footer = (
    <View style={styles.sheetFooter}>
      <Button
        variant="primary"
        testID={`compact-detail-thread-${item.runId}`}
        style={styles.footerButton}
        onPress={() => onAction('thread', item)}
      >
        {t('team.ui.openThread', 'Open thread')}
      </Button>
      <Button
        variant={terminal || stopping ? 'outline' : 'danger-outline'}
        testID={`compact-detail-control-${item.runId}`}
        disabled={stopping || (!terminal && !allowed)}
        style={styles.footerButton}
        onPress={() => {
          if (!terminal && !confirming) {
            confirm(true);
            return;
          }
          confirm(false);
          onAction(terminal ? 'clear' : 'stop', item);
        }}
      >
        {terminal
          ? t('team.ui.clearFromTheList', 'Clear from the list')
          : stopping
            ? t('team.ui.stopping', 'Stopping…')
            : confirming
              ? t('team.ui.control.confirm', 'Stop {name}?', { name: formatRunDisplay(item, []).label })
              : t('team.ui.stop', 'Stop')}
      </Button>
      {confirming ? (
        <Button variant="outline" onPress={() => confirm(false)}>
          {t('team.ui.cancel', 'Cancel')}
        </Button>
      ) : null}
    </View>
  );
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent footer={footer}>
        <SheetHeader>
          <SheetTitle>{agentRunLabel(item)}</SheetTitle>
          <StatusBadge tone={badge.tone} style={badge.tone === 'neutral' ? styles.neutralBadge : undefined}>
            {badge.label}
          </StatusBadge>
        </SheetHeader>
        <SheetBody>
          {stopError ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {stopError}
            </Text>
          ) : null}
          <RunElapsed item={item} now={now} style={styles.dim} />
          {facts.map(([label, value]) => (
            <View key={label} style={styles.fact}>
              <Text style={styles.factLabel}>{label}</Text>
              <Text selectable style={styles.factValue}>
                {value}
              </Text>
            </View>
          ))}
          <View style={styles.detailBlock}>
            <Text style={styles.name}>{t('team.ui.promptFromTheMainAgent', 'Prompt from the main agent')}</Text>
            <Text selectable style={styles.body}>
              {item.promptWithheld
                ? t('team.ui.withheldThisTaskWasMarkedSensitive', 'Withheld: this task was marked sensitive.')
                : item.task || t('team.ui.noPromptRecordedLower', '(no prompt recorded)')}
            </Text>
          </View>
          {item.summary ? (
            <View style={styles.detailBlock}>
              <Text style={styles.name}>{t('team.ui.report', 'Report')}</Text>
              <Text selectable style={styles.body}>
                {item.summary}
              </Text>
            </View>
          ) : null}
          {item.error ? (
            <View style={styles.detailBlock}>
              <Text style={styles.name}>{t('team.ui.failure', 'Failure')}</Text>
              <Text selectable style={styles.error}>
                {item.error}
              </Text>
            </View>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export function CompactAgents({
  allowed = false,
  now,
  items,
  onEndReached,
  stoppingRunIds = [],
  menuRunId,
  stopError,
  stopErrorRunId,
  loading = false,
  onAction,
}: {
  now?: number;
  /** True until the hub first reports this session's fleet. */
  loading?: boolean;
  stopErrorRunId?: string;
  allowed?: boolean;
  items: readonly SubagentRun[];
  onEndReached?: () => void;
  stoppingRunIds?: readonly string[];
  menuRunId?: string;
  stopError?: string;
  onAction: (action: Action, item?: SubagentRun) => void;
}) {
  const t = useT();
  // Separate stopped from failed and omit zero-count states so the tally stays scannable.
  const tally = (Object.keys(BADGES(t)) as SubagentRunState[])
    .map((state) => ({ state, count: items.filter((item) => item.state === state).length }))
    .filter(({ count, state }) => count > 0 || (state === 'running' && items.some((item) => item.state === 'failed')))
    .map(({ state, count }) =>
      t('team.count.state', '{count} {state}', {
        count,
        state: subagentStateLabel(state, t),
      }),
    )
    .join(' · ');
  return (
    <View style={styles.screen}>
      <FlatList
        accessibilityLabel={t('team.ui.agentRuns', 'Agent runs')}
        data={items}
        onEndReached={onEndReached}
        keyExtractor={(item) => item.runId}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        initialNumToRender={8}
        maxToRenderPerBatch={8}
        windowSize={5}
        ListHeaderComponent={
          <View style={styles.headingBlock}>
            <View style={styles.headingRow}>
              <Text accessibilityRole="header" style={styles.heading}>
                {t('team.ui.agentsThisSession', 'Agents · this session')}
              </Text>
              {/* An empty list offers the same step inside its card, so the header keeps one primary. */}
              {items.length === 0 ? null : (
                <Button
                  disabled={!allowed}
                  variant="primary"
                  testID="compact-agent-launch"
                  onPress={() => onAction('launch')}
                >
                  {t('team.ui.newAgentRun', 'New agent run')}
                </Button>
              )}
            </View>
            {/* Until the fleet is known, the tally would claim an empty one. */}
            {loading && items.length === 0 ? null : (
              <Text testID="compact-agent-tally" style={styles.dim}>
                {items.length === 0 ? t('team.ui.noRunsYet', 'No runs yet') : tally}
              </Text>
            )}
          </View>
        }
        ListEmptyComponent={
          loading ? (
            <LoadingState label={t('team.ui.loadingAgentRuns', 'Loading agent runs')} testID="compact-agent-loading" />
          ) : (
            <EmptyState
              icon={<UsersIcon size={20} />}
              title={t('team.ui.noRunsYet', 'No runs yet')}
              description={t(
                'team.ui.startAnAgentRunToGetHelpWithYourWork',
                'Start an agent run to get help with your work.',
              )}
              action={
                allowed
                  ? {
                      label: t('team.ui.newAgentRun', 'New agent run'),
                      onAction: () => onAction('launch'),
                      testId: 'compact-agent-launch',
                    }
                  : undefined
              }
            />
          )
        }
        renderItem={({ item }) => (
          <CompactRun
            allowed={allowed}
            shortId={formatRunDisplay(item, items).shortId}
            item={item}
            now={now}
            stopping={stoppingRunIds.includes(item.runId)}
            menuRunId={menuRunId}
            stopError={stopErrorRunId === item.runId ? stopError : undefined}
            onAction={onAction}
          />
        )}
        ListFooterComponent={
          items.length === 0 ? undefined : (
            <Text style={styles.dim}>
              {t(
                'team.ui.tapARunToOpenItsThreadRunActionsHoldsDetailsStopAndClear',
                'Tap a run to open its thread. Run actions holds details, stop and clear.',
              )}
            </Text>
          )
        }
      />
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const small = { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm };
  const base = { fontFamily: sans, fontSize: theme.fontSize.base, lineHeight: theme.lineHeight.base };
  return {
    elapsed: { flexDirection: 'row', alignItems: 'center' },
    list: { flex: 1 },
    listContent: { padding: theme.spacing(3) },
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    headingBlock: { gap: theme.spacing(2), paddingBottom: theme.spacing(3) },
    headingRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: theme.spacing(2),
    },
    heading: {
      fontFamily: sans,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    card: (edge: keyof PoNativeTheme['colors']) => ({
      flexDirection: 'row',
      marginBottom: theme.spacing(3),
      borderColor: theme.colors[edge],
    }),
    open: { flex: 1, minWidth: 0, minHeight: 44, padding: theme.spacing(3), gap: theme.spacing(1.5) },
    rowHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    shortId: { ...base, flexShrink: 0 },
    nameBlock: { flex: 1, minWidth: 0 },
    name: { ...base, fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
    dim: { ...small, color: theme.colors.dim },
    error: { ...small, color: theme.colors.red },
    body: { ...base, color: theme.colors.text },
    workText: { ...base, minWidth: 0, color: theme.colors.text },
    neutralBadge: { backgroundColor: theme.colors.rail },
    menu: { width: 44, minWidth: 44, minHeight: 44, alignSelf: 'flex-start' },
    fact: { flexDirection: 'row', gap: theme.spacing(3) },
    factLabel: { ...small, width: 96, flexShrink: 0, color: theme.colors.dim },
    factValue: { ...base, flex: 1, minWidth: 0, color: theme.colors.text },
    sheetFooter: { flexDirection: 'row', gap: theme.spacing(2) },
    footerButton: { flex: 1, minHeight: 44 },
    detailBlock: {
      gap: theme.spacing(1),
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.deep,
      padding: theme.spacing(3),
    },
  };
});
