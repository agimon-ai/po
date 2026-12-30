import { PO_VOICE_AUTO_MODE_ID, PO_VOICE_SOURCE } from '@agimon-ai/po-core/voiceTools';
import type { ModeRecord } from '@agimon-ai/po-mode';
/**
 * Matches only the Voice package's own autonomous mode, and only while it reports active.
 *
 * Both the source and the mode id are checked because another package may register a mode
 * under the same id, and a transitional `activating` or `deactivating` record is not yet
 * (or no longer) speaking.
 */
export function isAutonomousVoiceRecord(record: ModeRecord): boolean {
  return (
    record.descriptor.source === PO_VOICE_SOURCE &&
    record.descriptor.id === PO_VOICE_AUTO_MODE_ID &&
    record.state.activation === 'active'
  );
}

export function isAutonomousVoiceActive(records: readonly ModeRecord[]): boolean {
  return records.some((record) => isAutonomousVoiceRecord(record));
}
