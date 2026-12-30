import { formatCollisionAwareShortIds } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  ArrowRightIcon,
  Button,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  StatusBadge,
  type StatusTone,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { agentThreadTab, subagentsTab } from '../../_components/SubagentsPanel.native';
import { subagents } from '../../_lib/subagentsStore.native';
import {
  COLLAPSED_RESULT_ROWS,
  shapeResult,
  stubRunFromRow,
  subagentStateLabel,
  teamActionLabel,
  subagentCallDetail,
  subagentResultView,
  type SubagentRow,
  type SubagentRowTone,
} from '../_lib/toolText';

const CLOSING = (t: (key: string, fallback: string) => string) =>
  ({
    running: { tone: 'running', text: t('team.ui.running', 'Running') },
    done: { tone: 'ok', text: t('team.ui.done', 'Done') },
  }) as const;

const ROW_BADGE: Record<SubagentRowTone, StatusTone> = {
  ok: 'ok',
  error: 'error',
  running: 'running',
  idle: 'neutral',
};

const STATUS_TONE: Record<SubagentRowTone, StatusTone> = {
  ok: 'ok',
  error: 'error',
  running: 'running',
  idle: 'ok',
};

/** One structured row: the run or agent, what it is doing, and its state flushed right. */
function SubagentRowLine({ row, onOpen, shortId }: { shortId?: string; row: SubagentRow; onOpen?: () => void }) {
  const t = useT();
  const content = (
    <>
      <AgentAvatar name={row.label} seed={row.seed} state={row.avatar} />
      <View style={styles.rowText}>
        <Text numberOfLines={1} style={[styles.sans, styles.label]}>
          {row.label}
        </Text>
        {shortId ? <Text style={[styles.small, styles.action]}>{shortId}</Text> : null}
        {row.detail ? (
          <Text numberOfLines={1} style={[styles.small, styles.dim]}>
            {row.detail}
          </Text>
        ) : null}
      </View>
      {row.state ? (
        <StatusBadge
          tone={ROW_BADGE[row.tone]}
          size="md"
          // The neutral badge shares the card's surface, so it takes the rail's fill to stay visible.
          style={ROW_BADGE[row.tone] === 'neutral' ? styles.neutralBadge : undefined}
        >
          {subagentStateLabel(row.state, t)}
        </StatusBadge>
      ) : null}
    </>
  );
  if (onOpen) {
    return (
      <Pressable accessibilityRole="button" testID="tool-result-subagent-row" onPress={onOpen} style={styles.row}>
        {content}
      </Pressable>
    );
  }
  return (
    <View testID="tool-result-subagent-row" style={styles.row}>
      {content}
    </View>
  );
}

/**
 * The subagent tool's timeline item on native, as the web's: the action and
 * its per-action detail in the header, the rows the result reported in the
 * body, and the subagents tab one tap away. A result the narrower does not
 * recognise, a partial one included, falls back to the text the model was
 * given. A failure shows only its reason, in red.
 */
export function SubagentToolMessage({
  sessionId,
  args,
  result,
  output,
  running,
  isError,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const action = typeof args.action === 'string' ? args.action : '';
  const detail = subagentCallDetail(args, t);
  const view = running || isError ? null : subagentResultView(result?.details, t);
  const hiddenRows = view ? Math.max(0, view.rows.length - COLLAPSED_RESULT_ROWS) : 0;
  const collapsedText = view ? null : shapeResult(output, { expanded: false, isPartial: running, isError });
  const openRow = (row: SubagentRow) => {
    if (sessionId === null || !row.runId) return;
    const live = subagents.select(subagents.store.state, sessionId).runs.find((run) => run.runId === row.runId);
    const target = live ?? stubRunFromRow(row);
    if (target) openTransientTab(agentThreadTab(target));
  };
  return (
    <MessageItem
      tone={toolTone({ running, isError })}
      expandable={view ? hiddenRows > 0 : (collapsedText?.hidden ?? 0) > 0}
    >
      {({ expanded }) => {
        const shaped =
          view || !collapsedText
            ? null
            : expanded
              ? shapeResult(output, { expanded: true, isPartial: running, isError })
              : collapsedText;
        const closing =
          shaped && (shaped.glyph === 'running' || shaped.glyph === 'done') ? CLOSING(t)[shaped.glyph] : null;
        const ids = formatCollisionAwareShortIds(view?.rows.flatMap((r) => (r.runId ? [r.runId] : [])) ?? []);
        const rows = view ? (expanded ? view.rows : view.rows.slice(0, COLLAPSED_RESULT_ROWS)) : [];
        return (
          <>
            {/* no-untranslated-jsx: ignore - tool identifier */}
            <MessageItemHeader title="subagent">
              <View testID="tool-call-subagent" style={styles.summary}>
                <Text numberOfLines={1} style={[styles.sans, styles.action]}>
                  {teamActionLabel(action, t)}
                </Text>
                {detail ? (
                  <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                    {detail}
                  </Text>
                ) : null}
              </View>
            </MessageItemHeader>
            <MessageItemBody testID="tool-result-subagent" style={styles.body}>
              {isError ? (
                <Text selectable accessibilityRole="alert" style={[styles.sans, styles.error]}>
                  {shaped?.lines.join('\n')}
                </Text>
              ) : (
                <>
                  {rows.length > 0 ? (
                    <View style={styles.rows}>
                      {rows.map((row) => (
                        <SubagentRowLine
                          shortId={row.runId ? ids.get(row.runId) : undefined}
                          key={row.key}
                          row={row}
                          onOpen={sessionId !== null && row.runId ? () => openRow(row) : undefined}
                        />
                      ))}
                    </View>
                  ) : null}
                  {shaped && shaped.lines.length > 0 ? (
                    <Text selectable numberOfLines={expanded ? undefined : 1} style={[styles.mono, styles.dim]}>
                      {shaped.lines.join('\n')}
                    </Text>
                  ) : null}
                  {!expanded && hiddenRows > 0 ? (
                    <MessageItemStatus expands>
                      {t('team.ui.moreCount', '{count} more', { count: hiddenRows })}
                    </MessageItemStatus>
                  ) : null}
                  {closing ? <MessageItemStatus tone={closing.tone}>{closing.text}</MessageItemStatus> : null}
                </>
              )}
              {!expanded && (shaped?.hidden ?? 0) > 0 ? (
                <MessageItemStatus expands>
                  {t('team.ui.moreLines', '{count} more line(s)', { count: shaped?.hidden ?? 0 })}
                </MessageItemStatus>
              ) : null}
              {isError || sessionId === null ? null : (
                <View style={[styles.footer, rows.length > 0 ? styles.footerRule : null]}>
                  {view && view.summary ? (
                    <MessageItemStatus testID="tool-result-subagent-summary" tone={STATUS_TONE[view.tone]}>
                      {view.summary}
                    </MessageItemStatus>
                  ) : null}
                  <Button
                    variant="link"
                    size="sm"
                    testID="tool-result-subagent-open"
                    onPress={() => openTransientTab(subagentsTab())}
                    style={styles.open}
                  >
                    <Text style={[styles.small, styles.openText]}>{t('team.ui.openSubagents', 'Open subagents')}</Text>
                    <ArrowRightIcon size={14} color="green" />
                  </Button>
                </View>
              )}
            </MessageItemBody>
          </>
        );
      }}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  // The action is one short word and always whole; the per-action detail yields when the row runs out.
  action: { flexShrink: 0, color: theme.colors.dim },
  detail: { flexShrink: 1, color: theme.colors.dim },
  body: { gap: theme.spacing(1) },
  rows: { marginHorizontal: -theme.spacing(2) },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1.5),
  },
  rowText: { flex: 1, minWidth: 0 },
  label: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  neutralBadge: { backgroundColor: theme.colors.rail },
  footer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: theme.spacing(4),
    rowGap: theme.spacing(1),
  },
  footerRule: {
    marginTop: theme.spacing(1),
    paddingTop: theme.spacing(2.5),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
  },
  open: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  openText: { fontWeight: theme.fontWeight.medium, color: theme.colors.green },
  dim: { color: theme.colors.dim },
  error: { color: theme.colors.red },
}));
