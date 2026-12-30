import { useT } from '@agimon-ai/po-core/native';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  AudioLinesIcon,
  Badge,
  type BadgeTone,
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
  type LineTone,
  narrationText,
  type ToolLine,
  VOICE_NARRATE_TOOL,
  voiceCallSummary,
  voiceFailureReason,
  type VoiceField,
  voiceResultLines,
  voiceResultView,
  voiceStatusLabel,
  type VoiceStatusView,
} from '../_lib/voiceToolRender';

/**
 * The voice tools' timeline item on native, as the web's. Narration is
 * conversational output, so its spoken text stays in the transcript as a plain
 * message with a speaker icon. The facade calls keep a tool card: the action
 * beside the tool name, the capability it targets after it, and the catalog,
 * batch or text lines in the body (shown collapsed too, as the web does). A
 * JSON result is never printed: the voice status a local handoff returns is
 * laid out as chips, and any other record as a key and value list. A
 * failure shows only the reason; the edge and icon say it failed.
 */
export function VoiceToolMessage({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  if (toolName === VOICE_NARRATE_TOOL) {
    const text = narrationText(args);
    return (
      <View
        testID="narration-message"
        accessibilityLabel={t('voice.ui.narrationLowercase', 'narration')}
        style={styles.narration}
      >
        <AudioLinesIcon size={14} color="magenta" style={styles.speaker} />
        <Text selectable style={[styles.sans, styles.spoken]}>
          {text || t('voice.ui.narrationUnavailable', 'Narration unavailable.')}
        </Text>
      </View>
    );
  }
  const summary = voiceCallSummary(toolName, args, t);
  const collapsed = voiceResultLines(toolName, result, { expanded: false, isError, isPartial: running }, t);
  const full = voiceResultLines(toolName, result, { expanded: true, isError, isPartial: running }, t);
  const view = voiceResultView(toolName, result, { expanded: false, isError, isPartial: running }, t);
  const reason = isError ? voiceFailureReason(result) : '';
  const action = summary.glyph === undefined ? summary.action : `${summary.glyph} ${summary.action}`;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={!isError && full.length > collapsed.length}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName}>
            <View testID={`tool-call-${toolName}`} style={styles.summary}>
              <Text numberOfLines={1} style={[styles.sans, styles.action]}>
                {action}
              </Text>
              {summary.detail !== undefined ? (
                <Text
                  numberOfLines={1}
                  style={[styles.sans, styles.detail, summary.detailIsName ? styles.name : styles.dim]}
                >
                  {summary.detail}
                </Text>
              ) : null}
            </View>
          </MessageItemHeader>
          {isError ? (
            reason.length > 0 ? (
              <MessageItemBody testID={`tool-result-${toolName}`}>
                <Text selectable style={[styles.sans, styles.error]}>
                  {reason}
                </Text>
              </MessageItemBody>
            ) : null
          ) : running && result === null ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <MessageItemStatus tone="running">{t('voice.ui.running', 'running')}</MessageItemStatus>
            </MessageItemBody>
          ) : view.kind === 'status' ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <StatusBody status={view.status} />
            </MessageItemBody>
          ) : view.kind === 'fields' ? (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <FieldsBody fields={view.fields} />
            </MessageItemBody>
          ) : (
            <MessageItemBody testID={`tool-result-${toolName}`}>
              <View style={styles.lines}>
                {(expanded ? full : collapsed).map((entry, index) => (
                  <ToneLine key={`${String(index)}-${entry.text}`} entry={entry} />
                ))}
              </View>
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}

const PHASE_TONE: Readonly<Record<VoiceStatusView['phase'], BadgeTone>> = {
  active: 'green',
  pending: 'yellow',
  idle: 'neutral',
};

/** The voice status after a handoff: the state as the key figure, then mode, microphone and dictation as chips. */
function StatusBody({ status }: { status: VoiceStatusView }) {
  const t = useT();
  return (
    <View style={styles.status}>
      <View style={styles.chips}>
        <Badge tone={PHASE_TONE[status.phase]}>
          {t('voice.ui.voiceState', 'voice {state}', { state: voiceStatusLabel(status.state, t) })}
        </Badge>
        <Badge tone="blue">{t('voice.ui.modeValue', 'mode {mode}', { mode: voiceStatusLabel(status.mode, t) })}</Badge>
        <Badge tone={status.muted ? 'yellow' : 'neutral'}>
          {status.muted ? t('voice.ui.micMuted', 'mic muted') : t('voice.ui.micOn', 'mic on')}
        </Badge>
        {status.manual !== undefined ? (
          <Badge>
            {t('voice.ui.dictationState', 'dictation {state}', { state: voiceStatusLabel(status.manual, t) })}
          </Badge>
        ) : null}
      </View>
      {status.error !== undefined ? (
        <Text selectable style={[styles.sans, styles.error]}>
          {status.error}
        </Text>
      ) : null}
    </View>
  );
}

/** A JSON result of no known shape: one compact key and value row per flat field. */
function FieldsBody({ fields }: { fields: readonly VoiceField[] }) {
  const t = useT();
  if (fields.length === 0)
    return <Text style={[styles.sans, styles.muted]}>{t('voice.ui.noResultDetails', 'No result details.')}</Text>;
  return (
    <View style={styles.lines}>
      {fields.map((field) => (
        <View key={field.key} style={styles.field}>
          <Text numberOfLines={1} style={[styles.sans, styles.dim, styles.fieldKey]}>
            {field.key}
          </Text>
          <Text selectable style={[styles.sans, styles.text, styles.fieldValue]}>
            {field.value}
          </Text>
        </View>
      ))}
    </View>
  );
}

function ToneLine({ entry }: { entry: ToolLine }) {
  return (
    <Text
      selectable
      style={[
        styles.sans,
        TONE_STYLE[entry.tone],
        entry.bold === true ? styles.bold : null,
        entry.indent === true ? styles.indent : null,
      ]}
    >
      {entry.text}
    </Text>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  narration: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2), minWidth: 0 },
  speaker: { marginTop: theme.spacing(1) },
  spoken: { flex: 1, minWidth: 0, color: theme.colors.text },
  // The action and the capability it targets are two short pieces that both matter, so beside a long
  // tool name the capability drops under the action rather than both cutting to nothing.
  summary: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: theme.spacing(2),
    minWidth: 0,
  },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  action: { flexShrink: 0, maxWidth: '100%', fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  detail: { flexShrink: 1, maxWidth: '100%' },
  name: { color: theme.colors.blue },
  lines: { gap: theme.spacing(0.5) },
  status: { gap: theme.spacing(2) },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(1.5) },
  field: { flexDirection: 'row', gap: theme.spacing(3), minWidth: 0 },
  fieldKey: { flexShrink: 0, maxWidth: '40%' },
  fieldValue: { flex: 1, minWidth: 0 },
  bold: { fontWeight: theme.fontWeight.semibold },
  indent: { paddingLeft: theme.spacing(4) },
  error: { color: theme.colors.red },
  hi: { color: theme.colors.hi },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  muted: { color: theme.colors.faint },
  success: { color: theme.colors.green },
  warning: { color: theme.colors.yellow },
  accent: { color: theme.colors.blue },
}));

/** The line tones of the web's MessageLines, drawn with the same theme tokens. */
const TONE_STYLE: Readonly<Record<LineTone, object>> = {
  hi: styles.hi,
  text: styles.text,
  dim: styles.dim,
  muted: styles.muted,
  success: styles.success,
  error: styles.error,
  warning: styles.warning,
  accent: styles.accent,
};
