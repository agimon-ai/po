import type { SlotDeclaration } from '@agimon-ai/po-core/web';

export interface ApprovalVoiceCard {
  readonly hostId: string;
  readonly sessionId: string;
  readonly approvalId: string;
  readonly revision: number;
}

/** Reject legacy session-wide sources even when their isActive ignores its argument. */
export interface ApprovalVoiceHintSource {
  subscribe(listener: () => void): () => void;
  readonly scope: 'card';
  isActive(card: ApprovalVoiceCard): boolean;
}

function parseApprovalVoiceHintSource(input: unknown): ApprovalVoiceHintSource | null {
  const source = input as Partial<ApprovalVoiceHintSource> | null;
  return source?.scope === 'card' && typeof source.subscribe === 'function' && typeof source.isActive === 'function'
    ? (source as ApprovalVoiceHintSource)
    : null;
}

/** Voice fills this while installed; the hint shows only for `ask` approvals and only while a source is active. */
export const approvalVoiceHintSlot: SlotDeclaration<ApprovalVoiceHintSource> = {
  slot: 'approval.voice-hint',
  description: 'Indicate when a specific approval revision can accept a spoken answer.',
  parse: parseApprovalVoiceHintSource,
};
