import { useT } from '@agimon-ai/po-core/native';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CodeBlock,
  Dot,
  fontOf,
  ToolPathLink,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {
  InspectApprovalView,
  InspectFailureView,
  InspectRecordedCall,
  InspectRejectionView,
} from '../../../../../types/backgroundScripts';
import { callArgsSummary, callErrorLine } from '../tool/_lib/execToolView';

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function InspectCallRow({ call }: { call: InspectRecordedCall }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const args = asRecord(call.args);
  const hasArgs = Object.keys(args).length > 0;
  const hasOutput = typeof call.resultText === 'string' && call.resultText !== '';
  const opens = hasArgs || hasOutput || call.error !== undefined;
  return (
    <View testID="script-inspector-call" style={styles.callRow}>
      <Pressable
        disabled={!opens}
        accessibilityRole={opens ? 'button' : undefined}
        accessibilityState={opens ? { expanded: open } : undefined}
        onPress={() => setOpen((value) => !value)}
        style={styles.callPress}
      >
        <View style={styles.line}>
          <Dot tone={call.ok ? 'green' : 'red'} size="xs" />
          <Text numberOfLines={1} style={[styles.mono, styles.name, styles.flex]}>
            {call.name}
          </Text>
          <Text style={styles.sub}>{t('codemode.ui.durationMs', '{ms} ms', { ms: call.ms })}</Text>
        </View>
        {hasArgs && !open ? (
          <Text numberOfLines={1} style={[styles.mono, styles.sub]}>
            {callArgsSummary(args)}
          </Text>
        ) : null}
        {call.error && !open ? (
          <Text numberOfLines={1} style={[styles.sans, styles.error]}>
            {callErrorLine(call.error)}
          </Text>
        ) : null}
      </Pressable>
      {open ? (
        <View style={styles.callBody}>
          {hasArgs ? <CodeBlock text={JSON.stringify(args, null, 2)} language="json" /> : null}
          {hasOutput ? (
            <Text selectable style={[styles.mono, styles.codeText]}>
              {call.resultText}
            </Text>
          ) : null}
          {call.imageCount && call.imageCount > 0 ? (
            <Text style={styles.sub}>
              {t('codemode.ui.callImagesOmitted', '{count} image(s) omitted; view in transcript.', {
                count: call.imageCount,
              })}
            </Text>
          ) : null}
          {call.error ? <Text style={[styles.sans, styles.error]}>{call.error}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

/** Recorded namespace calls section for the native script inspector. */
export function ExecInspectCallsSection({
  calls,
  totalCalls,
  omittedCallsCount,
  callsTruncated,
}: {
  calls: readonly InspectRecordedCall[];
  totalCalls: number;
  omittedCallsCount: number;
  callsTruncated: boolean;
}) {
  const t = useT();
  const hiddenCount = Math.max(omittedCallsCount, Math.max(0, totalCalls - calls.length));
  return (
    <View testID="script-inspector-calls" style={styles.section}>
      <View style={styles.line}>
        <Text style={[styles.sectionLabel, styles.flex]}>
          {t('codemode.ui.callsHeading', 'Calls ({count})', { count: totalCalls })}
        </Text>
        {callsTruncated || hiddenCount > 0 ? (
          <Text testID="script-inspector-calls-truncated" style={styles.sub}>
            {t('codemode.ui.callsTruncatedHint', 'Showing {shown} of {total} ({omitted} omitted)', {
              shown: calls.length,
              total: totalCalls,
              omitted: hiddenCount,
            })}
          </Text>
        ) : null}
      </View>
      {calls.length === 0 ? (
        <Text style={styles.sub}>{t('codemode.ui.noCallsRecordedYet', 'No namespace calls recorded yet.')}</Text>
      ) : (
        <View style={styles.card}>
          {calls.map((call, index) => (
            <InspectCallRow key={`${String(index)}-${call.name}`} call={call} />
          ))}
        </View>
      )}
    </View>
  );
}

/** Approvals, rejections, and failure details for the native script inspector. */
export function ExecInspectNotesSection({
  approvals,
  omittedApprovalsCount,
  rejections,
  omittedRejectionsCount,
  failure,
}: {
  approvals?: readonly InspectApprovalView[];
  omittedApprovalsCount?: number;
  rejections?: readonly InspectRejectionView[];
  omittedRejectionsCount?: number;
  failure?: InspectFailureView;
}) {
  const t = useT();
  const hasApprovals = (approvals?.length ?? 0) > 0 || (omittedApprovalsCount ?? 0) > 0;
  const hasRejections = (rejections?.length ?? 0) > 0 || (omittedRejectionsCount ?? 0) > 0;
  if (!hasApprovals && !hasRejections && failure === undefined) return null;

  return (
    <View testID="script-inspector-notes" style={styles.notesCard}>
      {approvals?.map((entry) => (
        <Text key={entry.approvalId} style={[styles.sans, styles.accent]}>
          {t('codemode.ui.inspectorApprovalNote', 'Waiting on approval for {name} ({id})', {
            name: entry.name,
            id: entry.approvalId,
          })}
          {entry.reason ? ` · ${entry.reason}` : ''}
        </Text>
      ))}
      {omittedApprovalsCount && omittedApprovalsCount > 0 ? (
        <Text style={styles.sub}>
          {t('codemode.ui.omittedApprovals', '{count} more approval(s) omitted.', { count: omittedApprovalsCount })}
        </Text>
      ) : null}
      {rejections?.map((entry, idx) => (
        <Text key={`${entry.operation}-${String(idx)}`} style={[styles.sans, entry.ran ? styles.error : styles.sub]}>
          {entry.ran
            ? t('codemode.ui.inspectorReviewFailed', 'Failed review after running: {operation}', {
                operation: entry.operation,
              })
            : t('codemode.ui.inspectorBlocked', 'Blocked before running: {operation}', {
                operation: entry.operation,
              })}
        </Text>
      ))}
      {omittedRejectionsCount && omittedRejectionsCount > 0 ? (
        <Text style={styles.sub}>
          {t('codemode.ui.omittedRejections', '{count} more policy note(s) omitted.', {
            count: omittedRejectionsCount,
          })}
        </Text>
      ) : null}
      {failure ? (
        <Text style={[styles.sans, styles.error]}>
          {t('codemode.ui.inspectorFailure', 'Failure ({kind}): {reason}', {
            kind: failure.kind,
            reason: failure.reason,
          })}
        </Text>
      ) : null}
    </View>
  );
}

/** Console tail or terminal output section on native. */
export function ExecInspectOutputSection({
  phase,
  consoleTail,
  outputText,
  outputTruncated,
  imageCount,
  logPath,
  onOpenLog,
}: {
  phase: 'live' | 'terminal';
  consoleTail?: readonly string[];
  outputText?: string;
  outputTruncated: boolean;
  imageCount: number;
  logPath?: string;
  onOpenLog?: (path: string) => void;
}) {
  const t = useT();
  const bodyText = phase === 'live' ? (consoleTail ?? []).join('\n') : (outputText ?? '');
  return (
    <View testID="script-inspector-output" style={styles.section}>
      <View style={styles.line}>
        <Text style={[styles.sectionLabel, styles.flex]}>
          {phase === 'live' ? t('codemode.ui.consoleHeading', 'Console') : t('codemode.ui.outputHeading', 'Output')}
        </Text>
        {outputTruncated ? (
          <Text style={styles.sub}>{t('codemode.ui.outputTrimmed', 'Trimmed to fit budget')}</Text>
        ) : null}
      </View>
      {bodyText === '' ? (
        <Text style={styles.sub}>
          {phase === 'live'
            ? t('codemode.ui.noConsoleOutputYet', 'No console output yet.')
            : t('codemode.ui.noOutputReturned', 'No text output.')}
        </Text>
      ) : (
        <View style={styles.codeBox}>
          <Text selectable style={[styles.mono, styles.codeText]}>
            {bodyText}
          </Text>
        </View>
      )}
      {imageCount > 0 ? (
        <Text testID="script-inspector-images-note" style={styles.sub}>
          {imageCount === 1
            ? t('codemode.ui.oneImageInTranscript', '1 image emitted; view it in the transcript.')
            : t('codemode.ui.manyImagesInTranscript', '{count} images emitted; view them in the transcript.', {
                count: imageCount,
              })}
        </Text>
      ) : null}
      {logPath ? (
        <View style={styles.line}>
          <Text style={styles.sub}>{t('codemode.ui.fullLogLabel', 'Full log')}</Text>
          <ToolPathLink
            path={logPath}
            style={styles.flex}
            {...(onOpenLog === undefined ? {} : { onOpen: () => onOpenLog(logPath) })}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Collapsible script source disclosure on native (collapsed by default). */
export function ExecInspectSourceSection({ code, codeTruncated }: { code: string; codeTruncated: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (code === '') return null;
  return (
    <View testID="script-inspector-source" style={styles.section}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
        style={styles.disclosure}
      >
        {open ? <ChevronDownIcon size={16} color="dim" /> : <ChevronRightIcon size={16} color="dim" />}
        <Text style={[styles.sub, styles.flex]}>{t('codemode.ui.sourceCodeLabel', 'Source code')}</Text>
        {codeTruncated ? <Text style={styles.sub}>{t('codemode.ui.sourceTrimmed', 'Trimmed')}</Text> : null}
      </Pressable>
      {open ? <CodeBlock text={code} language="ts" /> : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  section: { gap: theme.spacing(2) },
  sectionLabel: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.medium,
    textTransform: 'uppercase',
  },
  card: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
    paddingHorizontal: theme.spacing(3),
  },
  notesCard: {
    gap: theme.spacing(1.5),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.rail,
  },
  callRow: {
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  callPress: {
    minHeight: 44,
    justifyContent: 'center',
    gap: theme.spacing(0.5),
    paddingVertical: theme.spacing(1.5),
  },
  callBody: {
    gap: theme.spacing(2),
    paddingBottom: theme.spacing(2),
  },
  codeBox: {
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
  disclosure: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(1.5),
  },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  flex: { flex: 1, minWidth: 0 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
  name: { color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
  codeText: { color: theme.colors.text },
  sub: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.xs,
  },
  accent: { color: theme.colors.magenta },
  error: { color: theme.colors.red },
}));
