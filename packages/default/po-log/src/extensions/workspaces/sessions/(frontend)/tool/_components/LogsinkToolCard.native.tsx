import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  CodeBlock,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { logsinkCardSummary } from '../_lib/logsinkToolRender';

function NativeExpandedEvidence({ formatEvidence }: { formatEvidence: () => string }) {
  const evidenceText = useMemo(() => formatEvidence(), [formatEvidence]);
  return <CodeBlock text={evidenceText} language="json" />;
}

/**
 * The logsink tools' timeline item on native, as the web's LogsinkToolCardView: the
 * same summary (heading, counts, coverage, per-tool counts) and lazy evidence on expand.
 */
export function LogsinkToolCard(
  props: Pick<
    ToolMessageRenderProps,
    'toolName' | 'args' | 'output' | 'result' | 'running' | 'isError' | 'openSettings'
  >,
) {
  const t = useT();
  const { toolName, running, isError, openSettings } = props;
  const fixture = logsinkCardSummary(t, props);
  const missing = fixture.state === 'missing';
  const compact = fixture.countFreeSearch;
  const neutral = compact || missing || fixture.state === 'unavailable';
  return (
    <MessageItem
      tone={neutral ? 'neutral' : toolTone({ running, isError })}
      expandable={fixture.hasEvidence}
      defaultExpanded={false}
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader
            title={toolName}
            badge={
              isError ? t('log.ui.queryFailed', 'Query failed') : missing ? t('log.ui.noData', 'No data') : undefined
            }
          >
            <Text numberOfLines={1} style={compact ? undefined : [styles.sans, styles.dim, styles.shrink]}>
              {fixture.scope}
            </Text>
          </MessageItemHeader>
          <MessageItemBody style={compact ? undefined : styles.body}>
            {compact ? (
              <>
                <Text>{fixture.heading}</Text>
                <Text>{fixture.summary}</Text>
              </>
            ) : (
              <View style={styles.block}>
                <Text style={[styles.sans, styles.heading]}>{fixture.heading}</Text>
                {fixture.summary ? <Text style={[styles.sans, styles.text]}>{fixture.summary}</Text> : null}
                {fixture.coverage ? <Text style={[styles.sans, styles.dim]}>{fixture.coverage}</Text> : null}
              </View>
            )}
            {fixture.tools ? (
              <View style={[styles.block, styles.divided]}>
                {fixture.tools.map((tool) => (
                  <View key={tool.name} style={styles.toolRow}>
                    <Text style={[styles.sans, styles.mono]}>{tool.name}</Text>
                    <Text style={[styles.sans, styles.dim]}>
                      {t('log.ui.occurrences', '{count} occurrences', { count: tool.count })}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
            {fixture.note ? <Text style={compact ? undefined : [styles.sans, styles.dim]}>{fixture.note}</Text> : null}
            {running ? (
              <MessageItemStatus tone="running">{t('log.ui.readingTelemetry', 'Reading telemetry')}</MessageItemStatus>
            ) : null}
            {openSettings !== undefined ? (
              <Pressable accessibilityRole="button" onPress={() => openSettings('metrics')} style={styles.actionButton}>
                <Text style={[styles.sans, styles.text]}>{t('log.ui.openHostMetrics', 'Open host metrics')}</Text>
              </Pressable>
            ) : null}
            {fixture.hasEvidence ? (
              <View style={compact ? undefined : [styles.block, styles.divided]}>
                <MessageItemStatus expands glyph={expanded ? '⌄' : '›'}>
                  {expanded ? t('log.ui.hideEvidence', 'Hide evidence') : t('log.ui.showEvidence', 'Show evidence')}
                </MessageItemStatus>
                {expanded ? <NativeExpandedEvidence formatEvidence={fixture.formatEvidence} /> : null}
              </View>
            ) : null}
          </MessageItemBody>
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  body: { gap: theme.spacing(3) },
  block: { gap: theme.spacing(1) },
  toolRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(3) },
  divided: { paddingTop: theme.spacing(3), borderTopWidth: 1, borderColor: theme.colors['border-soft'] },
  actionButton: {
    minHeight: 44,
    alignSelf: 'flex-start',
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  mono: { fontFamily: fontOf(theme.fontFamily.mono), color: theme.colors.text },
  heading: { color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  shrink: { flexShrink: 1 },
}));
