import {
  PO_NOTIFICATION_ENTRY_TYPE,
  type PoNotificationEntryData,
  isPoNotificationEntryData,
} from '@agimon-ai/po-core/notification';

export interface PoNotificationEntry {
  entryId: string;
  data: PoNotificationEntryData;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads only a direct, validated Po notification custom-entry frame. */
export function parsePoNotificationEntry(frame: unknown): PoNotificationEntry | undefined {
  if (!isRecord(frame) || frame.type !== 'entry_appended' || !isRecord(frame.entry)) return undefined;
  const entry = frame.entry;
  if (
    entry.type !== 'custom' ||
    entry.customType !== PO_NOTIFICATION_ENTRY_TYPE ||
    typeof entry.id !== 'string' ||
    entry.id.trim().length === 0 ||
    !isPoNotificationEntryData(entry.data)
  ) {
    return undefined;
  }
  return { entryId: entry.id, data: entry.data };
}
