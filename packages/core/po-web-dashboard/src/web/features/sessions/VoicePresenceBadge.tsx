import { useT, type WebTemplateRailVoicePresence } from '@agimon-ai/po-core/web';
import { AudioLinesIcon, Dot } from '@agimon-ai/po-web-components';

/**
 * Independent Voice presence pill shown on the owning session's rail card.
 * Never alters running, phase, waitingCount, or plugin activity priority.
 */
export function VoicePresenceBadge({ presence }: { presence: WebTemplateRailVoicePresence }) {
  const t = useT();
  const modeLabel =
    presence.mode === 'live'
      ? t('webDashboard.voicePresence.live', 'Live')
      : t('webDashboard.voicePresence.daily', 'Daily');
  const stateLabel =
    presence.state === 'connecting'
      ? t('webDashboard.voicePresence.connecting', 'connecting')
      : presence.state === 'muted'
        ? t('webDashboard.voicePresence.muted', 'muted')
        : t('webDashboard.voicePresence.active', 'active');
  const dotTone = presence.state === 'connecting' ? 'yellow' : presence.state === 'muted' ? 'muted' : 'green';
  const textTone =
    presence.state === 'connecting' ? 'text-po-yellow' : presence.state === 'muted' ? 'text-po-dim' : 'text-po-green';
  return (
    <span
      data-testid="session-voice-presence"
      data-voice-mode={presence.mode}
      data-voice-state={presence.state}
      className={`inline-flex items-center gap-1.5 rounded-full border border-po-border-soft bg-po-bg px-2 py-0.5 text-2xs font-medium ${textTone}`}
    >
      <Dot tone={dotTone} pulse={presence.state !== 'muted'} />
      <AudioLinesIcon aria-hidden className="size-3 shrink-0" />
      <span>
        {modeLabel} · {stateLabel}
      </span>
    </span>
  );
}
