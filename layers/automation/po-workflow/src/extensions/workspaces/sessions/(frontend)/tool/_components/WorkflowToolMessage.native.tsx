import { useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { fontOf, MessageItem, MessageItemBody, MessageItemHeader, toolTone } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  workflowCallSummary,
  workflowFailureReason,
  workflowResultLines,
  workflowStructuredView,
  workflowToolHeaderTarget,
  workflowToolName,
  workflowToolTitle,
} from '../_lib/workflowToolRender';
import {
  WorkflowFacts,
  WorkflowHeadline,
  WorkflowLines,
  WorkflowNote,
  WorkflowReason,
  WorkflowRows,
} from './WorkflowResultParts.native';

/**
 * The workflow tools' timeline item on native, as the web's: the action
 * whole beside the tool name with the target and flags truncating after it,
 * and the shape-specific summary lines in the body (a preview collapsed, as
 * the web shows). A JSON result the lines have no shape for, such as
 * list-failed, is laid out as figures and rows rather than printed. A failure
 * shows only its reason; the edge and icon say it failed.
 */
export function WorkflowToolMessage({ toolName, args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const name = workflowToolName(toolName);
  const title = workflowToolTitle(t, name, args);
  const summary = workflowCallSummary(t, name, args);
  const headerTarget = workflowToolHeaderTarget(name, args);
  const detail = [headerTarget, ...summary.metadata].filter((value): value is string => value !== undefined);
  const structured = running || isError ? undefined : workflowStructuredView(t, name, args, result);
  const structuredWithTool =
    structured === undefined
      ? undefined
      : {
          ...structured,
          facts: [...structured.facts, { label: t('workflow.tool.fact.tool', 'tool'), value: toolName }],
        };
  const collapsed = workflowResultLines(t, name, args, result, { expanded: false, isError, isPartial: running });
  const rawFull = workflowResultLines(t, name, args, result, { expanded: true, isError, isPartial: running });
  const full =
    rawFull.length > 0 && !running && !isError
      ? [
          ...rawFull,
          { text: t('workflow.tool.fact.toolLine', 'tool {name}', { name: toolName }), tone: 'dim' as const },
        ]
      : rawFull;
  const expandable =
    !isError &&
    (structuredWithTool !== undefined
      ? structuredWithTool.facts.length + structuredWithTool.rows.length > 0 || structuredWithTool.note !== undefined
      : full.length > collapsed.length);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={expandable}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={title}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              {detail.length > 0 ? (
                <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.sans, styles.detail]}>
                  {detail.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {isError ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <WorkflowReason>{workflowFailureReason(t, result, output)}</WorkflowReason>
            </MessageItemBody>
          ) : structuredWithTool !== undefined ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <View style={styles.stack}>
                <WorkflowHeadline text={structuredWithTool.headline} />
                {expanded ? (
                  <>
                    <WorkflowFacts facts={structuredWithTool.facts} />
                    <WorkflowRows rows={structuredWithTool.rows} />
                    {structuredWithTool.note !== undefined ? (
                      <WorkflowNote>{structuredWithTool.note}</WorkflowNote>
                    ) : null}
                  </>
                ) : null}
              </View>
            </MessageItemBody>
          ) : (expanded ? full : collapsed).length > 0 ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <WorkflowLines lines={expanded ? full : collapsed} />
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  // One line on the title's row: the action stays whole, the target and flags truncate in the middle.
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  primary: { flexShrink: 0, maxWidth: '50%', fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  detail: { flexShrink: 1, color: theme.colors.faint },
  stack: { gap: theme.spacing(3) },
}));
