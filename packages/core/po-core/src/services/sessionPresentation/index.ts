import type { ProtocolEvent, SessionPresentation } from '../../exports/sessionProtocol';
import { INTERNAL_CUSTOM_ENTRY_TYPES } from '../transcriptPages';

const MAX_EVENTS = 1024;
const LIVE_EVENTS = 64;
const DEFAULT_MAX_BYTES = 1 * 1024 * 1024;
const UTF8 = new TextEncoder();

function isPinnedProjectionKey(key: string): boolean {
  return key.startsWith('dialog:') || key.startsWith('agent:');
}

export interface SessionPresentationOptions {
  /** Combined logical byte ceiling across both events ring and projections (counts dual occurrences). */
  maxBytes?: number;
}

/** Retain current UI projections independently of the bounded live-event history. */
export function createSessionPresentation(options?: SessionPresentationOptions) {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_BYTES;
  let revision = 0;
  let dropped = 0;
  let resetRevision = 0;
  let bytes = 0;
  const events: Array<{ event: ProtocolEvent; size: number; dialogKey?: string }> = [];
  const projections = new Map<string, { event: ProtocolEvent; size: number }>();
  let projectedBytes = 0;
  const removeProjection = (key: string) => {
    projectedBytes -= projections.get(key)?.size ?? 0;
    projections.delete(key);
  };
  const evictOldestNonDialogEvent = (): boolean => {
    const index = events.findIndex((item) => item.dialogKey === undefined || !projections.has(item.dialogKey));
    if (index === -1) return false;
    const [removed] = events.splice(index, 1);
    if (removed) {
      bytes -= removed.size;
      dropped += 1;
      return true;
    }
    return false;
  };
  const evictOldestUnpinnedProjection = (): boolean => {
    for (const key of projections.keys()) {
      if (isPinnedProjectionKey(key)) continue;
      removeProjection(key);
      dropped += 1;
      return true;
    }
    return false;
  };
  const snapshot = (): SessionPresentation => ({
    revision,
    dropped,
    resetRevision,
    events: events.map((item) => item.event),
    projections: [...projections.values()].map((item) => item.event),
  });
  return {
    metrics(): { eventsBytes: number; projectedBytes: number; totalBytes: number } {
      return { eventsBytes: bytes, projectedBytes, totalBytes: bytes + projectedBytes };
    },
    clear(): SessionPresentation {
      // Release retained frames on teardown while keeping revision monotonic so attached stores do not reset.
      events.length = 0;
      projections.clear();
      bytes = 0;
      projectedBytes = 0;
      return snapshot();
    },
    resetCustomEntries(): SessionPresentation {
      // A tree replacement must not replay custom projections from the abandoned branch.
      events.length = 0;
      bytes = 0;
      for (const key of projections.keys()) if (key.startsWith('custom:')) removeProjection(key);
      resetRevision = ++revision;
      return snapshot();
    },
    record(raw: Record<string, unknown>): SessionPresentation | undefined {
      if (
        typeof raw.type !== 'string' ||
        // Streaming partials reach clients through `live`; the ring keeps only the frames around them.
        raw.type === 'message_update' ||
        raw.type === 'tool_execution_update' ||
        // Internal journal payloads are not browser state.
        (raw.type === 'entry_appended' &&
          raw.entry !== null &&
          typeof raw.entry === 'object' &&
          'type' in raw.entry &&
          raw.entry.type === 'custom' &&
          'customType' in raw.entry &&
          typeof raw.entry.customType === 'string' &&
          INTERNAL_CUSTOM_ENTRY_TYPES.includes(raw.entry.customType)) ||
        // Queries have typed replies. Do not replay raw history or model configuration.
        (raw.type === 'response' &&
          ['get_entries', 'get_messages', 'get_available_models'].includes(String(raw.command)))
      )
        return undefined;
      const encoded = JSON.stringify(raw);
      const frame: ProtocolEvent['frame'] = JSON.parse(encoded);
      const event = { sequence: ++revision, frame };
      let key: string | undefined;
      if (frame.type === 'response' && frame.command === 'get_state' && frame.success === true) key = 'agent:model';
      if (frame.type === 'settings_switch') key = 'agent:settings-switch';
      if (frame.type === 'thinking_level_changed') key = 'agent:thinking';
      if (frame.type === 'extension_ui_request') {
        if (frame.method === 'setStatus' && typeof frame.statusKey === 'string') key = `status:${frame.statusKey}`;
        else if (frame.method === 'setWidget' && typeof frame.widgetKey === 'string') key = `widget:${frame.widgetKey}`;
        else if (
          typeof frame.id === 'string' &&
          typeof frame.method === 'string' &&
          ['select', 'confirm', 'input', 'editor'].includes(frame.method)
        )
          key = `dialog:${frame.id}`;
      }
      if (frame.type === 'extension_ui_answered' && typeof frame.id === 'string')
        removeProjection(`dialog:${frame.id}`);
      const entry = frame.entry;
      if (
        frame.type === 'entry_appended' &&
        entry &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        entry.type === 'custom' &&
        typeof entry.customType === 'string' &&
        !['po-profile-identity', 'po.agent-settled', 'po.settings-switch.v1'].includes(entry.customType)
      )
        key = `custom:${entry.customType}`;
      const size = UTF8.encode(encoded).byteLength;
      const isDialog = key !== undefined && key.startsWith('dialog:');
      if (isDialog && key !== undefined) {
        // Reserve space for BOTH the ring copy (steady-state browsers) and pinned projection (initial attach).
        const existingProjectionSize = projections.get(key)?.size ?? 0;
        const requiredDelta = size * 2 - existingProjectionSize;
        if (size * 2 > maxBytes) {
          throw new RangeError(
            `Dialog '${key}' (${size} bytes x 2) exceeds presentation wire budget (${maxBytes} bytes).`,
          );
        }
        while (bytes + projectedBytes + requiredDelta > maxBytes) {
          if (evictOldestNonDialogEvent()) continue;
          if (evictOldestUnpinnedProjection()) continue;
          break;
        }
        if (bytes + projectedBytes + requiredDelta > maxBytes) {
          throw new RangeError(
            `Dialog '${key}' (${size} bytes x 2) could not fit within presentation wire budget (${maxBytes} bytes) alongside pinned projections.`,
          );
        }
      }
      if (key) {
        removeProjection(key);
        projections.set(key, { event, size });
        projectedBytes += size;
      }
      events.push({ event, size, ...(isDialog && key ? { dialogKey: key } : {}) });
      bytes += size;
      while (events.length > LIVE_EVENTS) {
        if (!evictOldestNonDialogEvent()) {
          const removed = events.shift();
          if (removed) {
            bytes -= removed.size;
            dropped += 1;
          }
        }
      }
      while (projections.size > MAX_EVENTS) {
        if (!evictOldestUnpinnedProjection()) break;
      }
      while (bytes + projectedBytes > maxBytes) {
        if (evictOldestNonDialogEvent()) continue;
        if (evictOldestUnpinnedProjection()) continue;
        break;
      }
      return snapshot();
    },
  };
}
