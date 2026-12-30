import { defineSessionStore } from '@agimon-ai/po-core/web';

import { INFINITE_CANVAS_CHANGED_EVENT } from '../../../../../constants/infiniteCanvas';

/**
 * The latest `infinite_canvas_changed` frame per session (`{ path, sha256 }`).
 * `sequence` grows with every frame, so an open board notices a repeat save of
 * the same file even when it lands with a sha it has seen before.
 */
export interface CanvasChange {
  path: string;
  sha256: string;
  sequence: number;
}

export const canvasChanges = defineSessionStore<CanvasChange | null>(null);

export function parseCanvasChange(input: unknown): { path: string; sha256: string } | null {
  if (typeof input !== 'object' || input === null) return null;
  const frame = input as Record<string, unknown>;
  return typeof frame.path === 'string' && typeof frame.sha256 === 'string'
    ? { path: frame.path, sha256: frame.sha256 }
    : null;
}

export const canvasChangedChannel = canvasChanges.channel<{ path: string; sha256: string }>({
  channel: INFINITE_CANVAS_CHANGED_EVENT,
  parse: parseCanvasChange,
  reduce: (current, change) => ({ ...change, sequence: (current?.sequence ?? 0) + 1 }),
});
