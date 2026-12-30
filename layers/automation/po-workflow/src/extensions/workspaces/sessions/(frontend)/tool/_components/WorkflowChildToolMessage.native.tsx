import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  workflowChildRunningLabel,
  workflowChildSummary,
  workflowChildToolTitle,
  workflowChildView,
} from '../_lib/workflowChildToolView';
import { workflowFailureReason } from '../_lib/workflowToolRender';
import {
  WorkflowFacts,
  WorkflowHeadline,
  WorkflowLines,
  WorkflowNote,
  WorkflowReason,
  WorkflowRows,
} from './WorkflowResultParts.native';

/**
 * The workflow child tools' timeline item on native, as the web's: the job,
 * invocation or criteria count whole beside the tool name, the key figure
 * and its chip as the collapsed preview, and the facts and compact lists
 * once expanded. A failure shows only its reason.
 */
export function WorkflowChildToolMessage({ toolName, args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const title = workflowChildToolTitle(t, toolName);
  const summary = workflowChildSummary(t, toolName, args);
  const rawView = running || isError ? undefined : workflowChildView(t, toolName, args, result);
  const view =
    rawView === undefined || rawView.text !== undefined
      ? rawView
      : {
          ...rawView,
          facts: [...rawView.facts, { label: t('workflow.tool.fact.tool', 'tool'), value: toolName }],
        };
  const expandable =
    view !== undefined &&
    (view.facts.length > 0 ||
      view.sections.length > 0 ||
      view.error !== undefined ||
      view.note !== undefined ||
      (view.text?.length ?? 0) > 1);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={expandable}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={title}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              {summary.primary !== undefined ? (
                <Text numberOfLines={1} style={[styles.sans, styles.primary]}>
                  {summary.primary}
                </Text>
              ) : null}
              {/* Beside a main piece the detail only ever fit as a stub, so it shows when it is the summary. */}
              {summary.primary === undefined && summary.detail.length > 0 ? (
                <Text numberOfLines={1} style={[styles.sans, styles.detail]}>
                  {summary.detail.join(' · ')}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {isError ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <WorkflowReason>{workflowFailureReason(t, result, output)}</WorkflowReason>
            </MessageItemBody>
          ) : running ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <MessageItemStatus tone="running">{workflowChildRunningLabel(t, toolName)}</MessageItemStatus>
            </MessageItemBody>
          ) : view === undefined ? null : view.text !== undefined ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <WorkflowLines
                lines={(expanded ? view.text : view.text.slice(0, 1)).map((text) => ({ text, tone: 'text' }))}
              />
            </MessageItemBody>
          ) : (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <View style={styles.stack}>
                <WorkflowHeadline text={view.headline} {...(view.chip === undefined ? {} : { chip: view.chip })} />
                {expanded ? (
                  <>
                    {view.error !== undefined ? <WorkflowReason>{view.error}</WorkflowReason> : null}
                    <WorkflowFacts facts={view.facts} />
                    {view.sections.map((section) => (
                      <WorkflowRows key={section.title} title={section.title} rows={section.rows} />
                    ))}
                    {view.note !== undefined ? <WorkflowNote>{view.note}</WorkflowNote> : null}
                  </>
                ) : null}
              </View>
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  // One line on the title's row beside the long tool name: the job, id or count, or the detail
  // when there is no main piece.
  summary: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  primary: { flexShrink: 1, fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  detail: { flexShrink: 1, color: theme.colors.faint },
  stack: { gap: theme.spacing(3) },
}));
