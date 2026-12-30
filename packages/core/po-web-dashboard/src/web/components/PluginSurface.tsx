import { usePluginSlotProps } from '../stores/usePluginSlotProps';

/**
 * Renders every fill placed into one of the host's slots. Host surfaces put
 * this where their layout wants plugin content; a slot nobody filled renders
 * nothing.
 */
export function PluginSurface({
  slot,
  sessionId,
  sessionReservationId,
  outbackVoiceMode,
  externalVoiceControls = false,
  insertDraftAtCaret,
}: {
  slot: string;
  sessionId: string | null;
  sessionReservationId?: string;
  outbackVoiceMode?: 'daily' | 'live' | undefined;
  externalVoiceControls?: boolean;
  insertDraftAtCaret?: boolean;
}) {
  const props = usePluginSlotProps(sessionId, undefined, sessionReservationId, undefined, undefined, {
    outbackVoiceMode,
    outbackVoice: slot === 'outback.voice',
    externalVoiceControls,
    insertDraftAtCaret,
  });
  return <>{props.renderSlot(slot)}</>;
}
