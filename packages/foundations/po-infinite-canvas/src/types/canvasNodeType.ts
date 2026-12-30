import type { AuthorRenderedPreview } from '@agimon-ai/po-author';
import type { SlotDeclaration } from '@agimon-ai/po-core/web';
import type { ComponentType } from 'react';

import type { CanvasBoardNode } from './canvasBoard';

/** What a node-type view receives: the stored node, its preview once it arrives, and the card's current size. */
export interface CanvasNodeTypeRenderProps {
  node: CanvasBoardNode;
  preview?: AuthorRenderedPreview;
  /** Object or data URL for an image or video preview, once loaded. */
  mediaUrl?: string;
  /** The session the board belongs to, for views that fetch from their own plugin. */
  sessionId?: string;
  width: number;
  height: number;
}

/**
 * Data a plugin places in `infinite-canvas.node-type`: a card body for nodes whose `type`, or whose
 * `custom` preview `type`, equals `type`. The board still draws the card frame, title, and open action.
 */
export interface CanvasNodeTypeContribution {
  version: 1;
  /** Lowercase id `[a-z][a-z0-9-]{0,31}`. */
  type: string;
  /** A short human name, shown in the card header when the node has no label. */
  label: string;
  render: ComponentType<CanvasNodeTypeRenderProps>;
}

const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
const MAX_LABEL_LENGTH = 80;

export function parseCanvasNodeTypeContribution(input: unknown): CanvasNodeTypeContribution | null {
  if (typeof input !== 'object' || input === null) return null;
  const candidate = input as Record<string, unknown>;
  if (candidate.version !== 1) return null;
  if (typeof candidate.type !== 'string' || !TYPE_PATTERN.test(candidate.type)) return null;
  if (typeof candidate.label !== 'string' || candidate.label.length === 0 || candidate.label.length > MAX_LABEL_LENGTH)
    return null;
  if (typeof candidate.render !== 'function') return null;
  return candidate as unknown as CanvasNodeTypeContribution;
}

export const canvasNodeTypeSlot: SlotDeclaration<CanvasNodeTypeContribution> = {
  slot: 'infinite-canvas.node-type',
  description: 'Draw the body of an infinite canvas card for a plugin node type or custom preview type.',
  parse: parseCanvasNodeTypeContribution,
};
