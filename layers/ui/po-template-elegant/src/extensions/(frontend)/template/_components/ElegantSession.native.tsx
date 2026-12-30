import type { NativeTemplateChildConversationProps } from '@agimon-ai/po-core/native';
import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  CheckIcon,
  EmptyState,
  ChevronDownIcon,
  ChevronRightIcon,
  Dot,
  EditIcon,
  FileIcon,
  FolderIcon,
  fontOf,
  GlobeIcon,
  HelpIcon,
  type IconProps,
  LinkText,
  LoadingState,
  SearchIcon,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SparklesIcon,
  Spinner,
  TerminalIcon,
  WorkflowIcon,
  WrenchIcon,
} from '@agimon-ai/po-native-components';
import { ChildConversationScreen, childTranscriptIdentity } from '@agimon-ai/po-native-dashboard';
import {
  requestActivityRun,
  SessionScreen,
  type SessionScreenProps,
  type SessionTranscript,
  type TimelineEntry,
  useActivityRun,
} from '@agimon-ai/po-native-dashboard';
import { type ComponentRef, type ComponentType, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  activityCount,
  activityRunGap,
  callState,
  createActivityGrouper,
  type NativeActivitySelection,
  resolveNativeActivitySelection,
  runOutputs,
  type TurnEnding,
  turnRunsTool,
} from '../_lib/nativeActivity.native';
import { ResponseOutputs } from './ResponseOutputs.native';
/** The phone half of Elegant's conversation: the app's session screen with quiet activity. */
export function ElegantSession(props: SessionScreenProps) {
  const transcript = useElegantTranscript(props.sessionId);
  return <SessionScreen {...props} transcript={transcript} composer={{ ...props.composer, quiet: true }} />;
}
export function ElegantChildConversation(props: NativeTemplateChildConversationProps) {
  const transcript = useElegantTranscript(childTranscriptIdentity(props).transcriptKey);
  return <ChildConversationScreen {...props} quiet transcript={transcript} />;
}
export function useElegantTranscript(transcriptKey: string) {
  const [selectionState, setSelectionState] = useState<{
    sessionId: string;
    selection: NativeActivitySelection;
  } | null>(null);
  const selection = selectionState?.sessionId === transcriptKey ? selectionState.selection : null;
  return useMemo<SessionTranscript>(() => {
    const onSelect = (next: NativeActivitySelection | null) =>
      setSelectionState(next === null ? null : { sessionId: transcriptKey, selection: next });
    return {
      createGrouper: createActivityGrouper,
      renderItem: (entry, builtIn, slotProps) =>
        entry.role !== 'tools' ? (
          builtIn(entry)
        ) : (entry.payload as { lines?: readonly string[] } | undefined)?.lines ? (
          <SummaryRows entry={entry} host={slotProps} selection={selection} onSelect={onSelect} />
        ) : (
          <ActivityRow entry={entry} host={slotProps} selection={selection} onSelect={onSelect} />
        ),
      renderOverlay: (entries, builtIn) => (
        <HoistedActivitySheet
          sessionId={transcriptKey}
          entries={entries}
          selection={selection}
          onClose={() => setSelectionState(null)}
          builtIn={builtIn}
        />
      ),
      // The running row names the call, so the screen's Working line would say it twice.
      showsWork: turnRunsTool,
    };
  }, [transcriptKey, selection]);
}

export function HoistedActivitySheet({
  sessionId,
  entries,
  selection,
  onClose,
  builtIn,
}: {
  sessionId: string;
  entries: readonly TimelineEntry[];
  selection: NativeActivitySelection | null;
  onClose: () => void;
  builtIn: BuiltIn;
}) {
  const t = useT();
  const resolved = useMemo(() => resolveNativeActivitySelection(entries, selection), [entries, selection]);
  useEffect(() => {
    if (selection !== null && resolved === null) onClose();
  }, [selection, resolved, onClose]);
  // A run cut by paging reads its omitted middle once the person opens it.
  const groupId =
    resolved?.kind === 'run'
      ? resolved.items.find((item) => item.activityGroupId !== undefined)?.activityGroupId
      : undefined;
  const gap = activityRunGap(useActivityRun(sessionId, groupId));
  const gapCursor = gap?.cursor ?? null;
  const gapIdle = gap !== null && gap.state === 'loading' && !gap.started;
  useEffect(() => {
    if (gapCursor !== null && gapIdle) requestActivityRun(sessionId, gapCursor);
  }, [gapCursor, gapIdle, sessionId]);
  return (
    <Sheet open={resolved !== null} onOpenChange={(next) => (!next ? onClose() : undefined)}>
      {/* ActivityScroll owns scrolling, so the sheet cannot measure its content for dynamic sizing. */}
      <SheetContent scrollable={false} snapPoints={['75%']}>
        <SheetHeader closeLabel={t('templateElegant.responseActivity.close', 'Close activity')}>
          <SheetTitle>{t('templateElegant.responseActivity.title', 'Activity')}</SheetTitle>
        </SheetHeader>
        <ActivityScroll follow={resolved != null && 'items' in resolved}>
          <SheetBody>
            {resolved?.kind === 'run' && gap?.state === 'error' ? (
              <EmptyState
                size="compact"
                tone="error"
                title={t('templateElegant.responseActivity.loadFailed', 'Could not load this activity')}
                description={gap.error ?? undefined}
                action={{
                  label: t('templateElegant.responseActivity.retry', 'Try again'),
                  onAction: () => requestActivityRun(sessionId, gap.cursor),
                }}
              />
            ) : resolved?.kind === 'run' && gap !== null ? (
              <LoadingState
                size="compact"
                rows={2}
                label={t('templateElegant.responseActivity.loading', 'Loading activity')}
              />
            ) : resolved?.kind === 'run' ? (
              <ActivityTimeline items={resolved.items} builtIn={builtIn} />
            ) : resolved?.kind === 'summary' ? (
              <View style={styles.expandedDetail}>{builtIn(resolved.call)}</View>
            ) : null}
          </SheetBody>
        </ActivityScroll>
      </SheetContent>
    </Sheet>
  );
}

function ActivityScroll({ follow, children }: { follow: boolean; children: ReactNode }) {
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const pinned = useRef(true);
  const latest = () => {
    if (follow && pinned.current) scroll.current?.scrollToEnd({ animated: false });
  };
  return (
    <ScrollView
      ref={scroll}
      onLayout={latest}
      onContentSizeChange={latest}
      onScrollBeginDrag={() => {
        pinned.current = false;
      }}
      onScrollEndDrag={({ nativeEvent: e }) => {
        pinned.current = e.contentOffset.y + e.layoutMeasurement.height >= e.contentSize.height - 8;
      }}
    >
      {children}
    </ScrollView>
  );
}

type BuiltIn = (entry: TimelineEntry) => ReactNode;

/** The mark each tool reads as in the strip and the timeline; any other tool is a wrench. */
const TOOL_ICONS: Record<string, ComponentType<IconProps>> = {
  bash: TerminalIcon,
  grep: SearchIcon,
  find: SearchIcon,
  ls: FolderIcon,
  read: FileIcon,
  edit: EditIcon,
  write: EditIcon,
  exec: WorkflowIcon,
  web_search: GlobeIcon,
  web_fetch: GlobeIcon,
  ask_user_question: HelpIcon,
};

function ToolGlyph({ name }: { name: string | undefined }) {
  const Icon = TOOL_ICONS[name ?? ''] ?? WrenchIcon;
  return <Icon size={14} color="dim" />;
}

const toolsIn = (items: readonly TimelineEntry[]) => items.filter((item) => item.role === 'tool');
const namesOf = (calls: readonly TimelineEntry[]) => [...new Set(calls.map((call) => call.toolName ?? 'tool'))];

/** What the call was asked to do, on one line: the host's argument summary, else its first line of text. */
function summaryOf(call: TimelineEntry): string {
  const summary = (call.payload as { argSummary?: unknown } | undefined)?.argSummary;
  return typeof summary === 'string' && summary ? summary : (call.text.split('\n')[0] ?? '');
}

/** The last lines a failed call printed, where errors land. */
function errorOf(call: TimelineEntry): string {
  const output = (call.payload as { output?: unknown } | undefined)?.output;
  const text = typeof output === 'string' && output ? output : call.text;
  return text
    .split('\n')
    .filter((line) => line.trim())
    .slice(-2)
    .join('\n');
}

const minuteOf = (timestamp: number | undefined) =>
  timestamp === undefined ? '' : new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function ActivityRow({
  entry,
  host,
  selection,
  onSelect,
}: {
  entry: TimelineEntry;
  host: WebPluginSlotProps;
  selection: NativeActivitySelection | null;
  onSelect: (next: NativeActivitySelection | null) => void;
}) {
  const t = useT();
  const items = entry.calls ?? [];
  const open = selection?.kind === 'run' && items.some((item) => item.id === selection.entryId);
  const calls = toolsIn(items);
  const names = namesOf(calls);
  const running = calls.filter((call) => callState(call).running).at(-1);
  const { ended, busy = running !== undefined } =
    (entry.payload as { ended?: TurnEnding | boolean; busy?: boolean } | undefined) ?? {};
  const count = activityCount(calls.length, t);
  const summary = names.length > 0 ? `${count} · ${names.join(', ')}` : count;
  const work = busy
    ? running?.toolName
      ? t('templateElegant.activity.runningTool', 'Running {name}', { name: running.toolName })
      : t('templateElegant.turn.working', 'Po is working')
    : undefined;
  const label = t('templateElegant.turn.viewActivitySummary', 'View activity, {summary}', { summary });
  const outputs = runOutputs(calls);
  const gallery = outputs.length > 0 ? <ResponseOutputs key="outputs" items={outputs} host={host} /> : null;
  return (
    <View>
      {busy ? gallery : null}
      <Button
        key="activity"
        variant="ghost"
        size="sm"
        style={[styles.strip, styles.summaryTouchTarget]}
        onPress={() => onSelect(open ? null : { kind: 'run', entryId: items[0]?.id ?? entry.id })}
        accessibilityLabel={[label, work, endingText(ended, t)].filter(Boolean).join(', ')}
        accessibilityState={{ busy, expanded: open }}
      >
        <View style={styles.stripRow}>
          {busy ? <Spinner color="green" /> : null}
          <View style={styles.inline}>
            {names.slice(0, 3).map((name) => (
              <ToolGlyph key={name} name={name} />
            ))}
          </View>

          <Text style={[styles.stripText, styles.flexShrink]} numberOfLines={1}>
            {summary}
          </Text>
          <View style={styles.chevron}>
            <ChevronRightIcon size={14} />
          </View>
        </View>
      </Button>
      <EndingCue ended={ended} />
      {busy ? null : gallery}
    </View>
  );
}

/** What a call means to the person, one quiet line each; a tap opens the call's own card in the activity sheet. */
function SummaryRows({
  entry,
  host,
  selection,
  onSelect,
}: {
  entry: TimelineEntry;
  host: WebPluginSlotProps;
  selection: NativeActivitySelection | null;
  onSelect: (next: NativeActivitySelection | null) => void;
}) {
  const t = useT();
  const { lines = [], ended } =
    (entry.payload as { lines?: readonly string[]; ended?: TurnEnding | boolean } | undefined) ?? {};
  const call = entry.calls?.[0];
  if (!call) return null;
  const open = selection?.kind === 'summary' && selection.entryId === call.id;
  const { running, isError } = callState(call);
  // The compact run already owns exec's gallery and progress.
  const standalone = call.toolName !== 'exec';
  const outputs = standalone ? runOutputs([call]) : [];
  return (
    <View>
      {lines.map((line, at) => (
        <Button
          // Every summary opens the same call, so its position is enough to key it.
          key={`${entry.id}:${String(at)}`}
          variant="ghost"
          size="sm"
          style={[styles.strip, styles.summaryTouchTarget]}
          onPress={() => onSelect(open ? null : { kind: 'summary', entryId: call.id })}
          accessibilityLabel={
            isError
              ? t('templateElegant.turn.viewActivityFailed', 'View activity, {line}, failed', { line })
              : t('templateElegant.turn.viewActivity', 'View activity, {line}', { line })
          }
          accessibilityState={{ expanded: open, busy: standalone && running }}
        >
          <View style={styles.stripRow}>
            {isError ? <AlertIcon size={14} color="red" /> : <ToolGlyph name={call.toolName} />}
            {standalone && running ? <Dot tone="green" size="xs" /> : null}
            <Text style={[isError ? styles.failedText : styles.stripText, styles.flexShrink]} numberOfLines={1}>
              {line}
            </Text>
            {isError ? <Text style={styles.failedText}>{t('templateElegant.turn.failed', 'failed')}</Text> : null}
            <View style={styles.chevron}>
              <ChevronRightIcon size={14} />
            </View>
          </View>
        </Button>
      ))}
      <EndingCue ended={ended} />
      {outputs.length > 0 ? <ResponseOutputs items={outputs} host={host} /> : null}
    </View>
  );
}

type Translate = ReturnType<typeof useT>;

/** How the turn ended at this row; `true` from an older payload reads as failed. */
function endingText(ended: TurnEnding | boolean | undefined, t: Translate): string | undefined {
  if (!ended) return undefined;
  return ended === 'interrupted'
    ? t('templateElegant.turn.interrupted', 'Stopped before finishing')
    : t('templateElegant.turn.endedFailed', 'Turn failed');
}

/** The quiet end-of-turn line under the row it ended on, matching the web; red only for a real failure. */
function EndingCue({ ended }: { ended: TurnEnding | boolean | undefined }) {
  const t = useT();
  const text = endingText(ended, t);
  if (text === undefined) return null;
  const failed = ended !== 'interrupted';
  return (
    <View style={[styles.strip, styles.inline]}>
      {failed ? <AlertIcon size={14} color="red" /> : null}
      <Text style={failed ? styles.failedText : styles.stripText}>{text}</Text>
    </View>
  );
}

/**
 * One run's calls as a timeline, grouped by the minute they started. A row opens into its tool's own card;
 * a failed row shows its last error lines without a tap.
 */
export function ActivityTimeline({ items, builtIn }: { items: readonly TimelineEntry[]; builtIn: BuiltIn }) {
  const t = useT();
  const [filter, setFilter] = useState('all');
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const calls = toolsIn(items);
  const failed = calls.filter((call) => callState(call).isError).length;
  const running = calls.filter((call) => callState(call).running).length;
  const done = calls.length - failed - running;
  const summary = [
    activityCount(calls.length, t),
    ...(done > 0 ? [t('templateElegant.activity.doneCount', '{count} done', { count: done })] : []),
    ...(running > 0 ? [t('templateElegant.activity.runningCount', '{count} running', { count: running })] : []),
    ...(failed > 0 ? [t('templateElegant.turn.erroredCount', '{count} failed', { count: failed })] : []),
  ].join(' · ');
  const shown =
    filter === 'failed' && failed > 0 ? items.filter((item) => item.role === 'tool' && callState(item).isError) : items;
  const groups: { label: string; items: TimelineEntry[] }[] = [];
  for (const item of shown) {
    const label = minuteOf(item.timestamp);
    const last = groups.at(-1);
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  const toggle = (id: string) =>
    setOpened((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <View style={styles.timeline}>
      <Text style={styles.summary}>{summary}</Text>
      {failed > 0 ? (
        <SegmentedControl
          options={[
            { value: 'all', label: t('templateElegant.activity.filterAll', 'All {count}', { count: items.length }) },
            { value: 'failed', label: t('templateElegant.activity.filterFailed', 'Failed {count}', { count: failed }) },
          ]}
          value={filter}
          onValueChange={setFilter}
          accessibilityLabel={t('templateElegant.responseActivity.title', 'Activity')}
        />
      ) : null}
      {groups.map((group) => (
        <View key={group.items[0]!.id}>
          {group.label ? <Text style={styles.minute}>{group.label}</Text> : null}
          {group.items.map((item, at) =>
            item.role === 'tool' ? (
              <CallRow
                key={item.id}
                call={item}
                last={at === group.items.length - 1}
                open={opened.has(item.id) !== (item.toolName === 'exec')}
                onToggle={() => toggle(item.id)}
                builtIn={builtIn}
              />
            ) : (
              <View key={item.id} style={styles.note}>
                <SparklesIcon size={14} color="dim" />
                <LinkText text={item.text} style={[styles.stripText, styles.flexShrink]} />
              </View>
            ),
          )}
        </View>
      ))}
    </View>
  );
}

function CallRow({
  call,
  last,
  open,
  onToggle,
  builtIn,
}: {
  call: TimelineEntry;
  last: boolean;
  open: boolean;
  onToggle: () => void;
  builtIn: BuiltIn;
}) {
  const t = useT();
  const { running, isError } = callState(call);
  const name = call.toolName ?? 'tool';
  const summary = summaryOf(call);
  const error = isError ? errorOf(call) : '';
  return (
    <View>
      <View style={styles.call}>
        <View style={styles.rail}>
          {running ? (
            <View style={styles.node('running')}>
              <Dot tone="green" size="sm" />
            </View>
          ) : isError ? (
            <View style={styles.node('error')}>
              <AlertIcon size={12} color="red" />
            </View>
          ) : (
            <View style={styles.node('ok')}>
              <CheckIcon size={11} color="on-selected" />
            </View>
          )}
          {last || open ? null : <View style={styles.line} />}
        </View>
        <View style={styles.callBody}>
          <Pressable
            style={styles.callHead}
            onPress={onToggle}
            accessibilityRole="button"
            accessibilityLabel={
              running
                ? t('templateElegant.activity.callRunning', '{name} {summary}, running', { name, summary })
                : isError
                  ? t('templateElegant.activity.callFailed', '{name} {summary}, failed', { name, summary })
                  : t('templateElegant.activity.callDone', '{name} {summary}, done', { name, summary })
            }
            accessibilityState={{ expanded: open }}
          >
            <ToolGlyph name={name} />
            <Text style={styles.callName}>{name}</Text>
            <Text style={styles.callSummary} numberOfLines={1}>
              {summary}
            </Text>
            {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          </Pressable>
          {error && !open ? (
            <View style={styles.error}>
              <Text style={styles.errorText} numberOfLines={2}>
                {error}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
      {open ? <View style={styles.expandedDetail}>{builtIn(call)}</View> : null}
    </View>
  );
}

const NODE_SIZE = 18;

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const small = { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm };
  return {
    // Flush with the message prose; the ghost press fills the whole strip.
    strip: { alignSelf: 'stretch', marginHorizontal: theme.spacing(2), paddingHorizontal: theme.spacing(2) },
    summaryTouchTarget: { minHeight: 44 },
    stripRow: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    flexShrink: { flexShrink: 1 },
    stripText: { ...small, color: theme.colors.dim },
    failedText: { ...small, color: theme.colors.red },
    chevron: { marginLeft: 'auto' },
    timeline: { gap: theme.spacing(3) },
    summary: { ...small, color: theme.colors.dim },
    minute: { ...small, color: theme.colors.faint, paddingBottom: theme.spacing(1) },
    note: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2), paddingVertical: theme.spacing(1) },
    call: { flexDirection: 'row', gap: theme.spacing(2.5) },
    rail: { width: NODE_SIZE, alignItems: 'center' },
    node: (state: 'ok' | 'error' | 'running') => ({
      width: NODE_SIZE,
      height: NODE_SIZE,
      marginTop: (44 - NODE_SIZE) / 2,
      borderRadius: NODE_SIZE / 2,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
      backgroundColor:
        state === 'ok' ? theme.colors.green : state === 'error' ? theme.colors['tint-red'] : 'transparent',
    }),
    line: { flex: 1, width: StyleSheet.hairlineWidth * 2, backgroundColor: theme.colors.border },
    callBody: { flex: 1, minWidth: 0, gap: theme.spacing(1.5), paddingBottom: theme.spacing(1.5) },
    // Cancels TimelineItem's own horizontal padding so expanded cards use the full sheet width.
    expandedDetail: { marginHorizontal: -theme.spacing(4), paddingBottom: theme.spacing(1.5) },
    // 44pt keeps the row a full touch target.
    callHead: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    callName: { ...small, color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    callSummary: {
      flex: 1,
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.text,
    },
    error: {
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors['tint-red'],
    },
    errorText: {
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color: theme.colors.red,
    },
  };
});
