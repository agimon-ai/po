import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  type BadgeTone,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  MessageLines,
  VolumeIcon,
  toolTone,
} from '@agimon-ai/po-web-components';

import {
  narrationText,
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
 * The voice tools' timeline item. Facade calls keep their structured tool card.
 * Narration is conversational output rather than implementation detail, so its
 * spoken text stays in the transcript as a plain message with a speaker icon.
 * A JSON result is never printed: the voice status a local handoff returns is
 * laid out as chips, and any other record as a key and value list, from the
 * same view model the native card uses. A failure shows only the reason; the
 * edge and status badge say it failed.
 */
export function VoiceToolMessage({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  if (toolName === VOICE_NARRATE_TOOL) {
    const text = narrationText(args);
    return (
      <fieldset
        aria-label={t('voice.ui.narrationLowercase', 'narration')}
        data-testid="narration-message"
        data-narration-state={running ? 'playing' : isError ? 'failed' : 'complete'}
        className="m-0 flex min-w-0 items-start gap-2 border-0 p-0 text-base text-po-text"
      >
        <VolumeIcon aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-po-magenta" />
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
          {text || t('voice.ui.narrationUnavailable', 'Narration unavailable.')}
        </p>
      </fieldset>
    );
  }
  const summary = voiceCallSummary(toolName, args, t);
  const collapsed = voiceResultLines(toolName, result, { expanded: false, isError, isPartial: running }, t);
  const full = voiceResultLines(toolName, result, { expanded: true, isError, isPartial: running }, t);
  const view = voiceResultView(toolName, result, { expanded: false, isError, isPartial: running }, t);
  const reason = isError ? voiceFailureReason(result) : '';
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={!isError && full.length > collapsed.length}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName}>
            <span data-testid={`tool-call-${toolName}`} className="flex min-w-0 flex-1 items-center gap-2">
              <span className="shrink-0 font-semibold text-po-hi">
                {summary.glyph} {summary.action}
              </span>
              {summary.detail ? (
                <span className={`min-w-0 truncate ${summary.detailIsName ? 'text-po-blue' : 'text-po-dim'}`}>
                  {summary.detail}
                </span>
              ) : null}
            </span>
          </MessageItemHeader>
          {isError ? (
            reason.length > 0 ? (
              <MessageItemBody data-testid={`tool-result-${toolName}`}>
                <p className="whitespace-pre-wrap break-words text-po-red">{reason}</p>
              </MessageItemBody>
            ) : null
          ) : (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              {running && result === null ? (
                <MessageItemStatus tone="running">{t('voice.ui.running', 'running')}</MessageItemStatus>
              ) : view.kind === 'status' ? (
                <StatusBody status={view.status} />
              ) : view.kind === 'fields' ? (
                <FieldsBody fields={view.fields} />
              ) : (
                <MessageLines lines={expanded ? full : collapsed} />
              )}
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

/** The voice status after a handoff: voice state, mode, microphone and dictation as chips, any error in red. */
function StatusBody({ status }: { status: VoiceStatusView }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-1.5">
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
      </div>
      {status.error !== undefined ? <p className="break-words text-po-red">{status.error}</p> : null}
    </div>
  );
}

/** A JSON result of no known shape: one compact key and value row per flat field. */
function FieldsBody({ fields }: { fields: readonly VoiceField[] }) {
  const t = useT();
  if (fields.length === 0)
    return <p className="text-po-faint">{t('voice.ui.noResultDetails', 'No result details.')}</p>;
  return (
    <dl className="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-0.5">
      {fields.map((field) => (
        <div key={field.key} className="contents">
          <dt className="truncate text-po-dim">{field.key}</dt>
          <dd className="break-words text-po-text">{field.value}</dd>
        </div>
      ))}
    </dl>
  );
}
