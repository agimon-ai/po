import { defineSessionStore } from '@agimon-ai/po-core/native';

import { INFINITE_CANVAS_CHANGED_EVENT } from '../../../../../constants/infiniteCanvas';

/**
 * The latest `infinite_canvas_changed` frame per session (`{ path, sha256 }`) on the phone, the native twin of
 * canvasChangedStore.ts. `sequence` grows with every frame, so a repeat save of the same file is still noticed.
 */
export interface CanvasNativeChange {
  path: string;
  sha256: string;
  sequence: number;
}

export const canvasNativeChanges = defineSessionStore<CanvasNativeChange | null>(null);

export function parseCanvasNativeChange(input: unknown): { path: string; sha256: string } | null {
  if (typeof input !== 'object' || input === null) return null;
  const frame = input as Record<string, unknown>;
  return typeof frame.path === 'string' && typeof frame.sha256 === 'string'
    ? { path: frame.path, sha256: frame.sha256 }
    : null;
}

export const canvasNativeChangedChannel = canvasNativeChanges.channel<{ path: string; sha256: string }>({
  channel: INFINITE_CANVAS_CHANGED_EVENT,
  parse: parseCanvasNativeChange,
  reduce: (current, change) => ({ ...change, sequence: (current?.sequence ?? 0) + 1 }),
});
