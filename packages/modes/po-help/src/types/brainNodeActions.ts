import type { SlotDeclaration, WebPluginSlotProps } from '@agimon-ai/po-core/web';

import type { BrainNode } from './brainGraph';

export interface BrainNodeAction {
  readonly id: string;
  readonly label: string;
  matches(node: BrainNode): boolean;
  run(node: BrainNode, props: WebPluginSlotProps): void;
}

function cleanLabel(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

export function parseHelpBrainNodeAction(raw: unknown): BrainNodeAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = cleanLabel(record.id, 64);
  const label = cleanLabel(record.label, 80);
  if (!id || !label) return null;
  if (typeof record.matches !== 'function' || typeof record.run !== 'function') return null;
  return {
    id,
    label,
    matches: record.matches as BrainNodeAction['matches'],
    run: record.run as BrainNodeAction['run'],
  };
}

export const helpBrainNodeActionsSlot: SlotDeclaration<BrainNodeAction> = {
  slot: 'help.brain.node-actions',
  description: 'Contribute a direction-specific action button to the Session Brain inspector for matching nodes.',
  parse: parseHelpBrainNodeAction,
};
