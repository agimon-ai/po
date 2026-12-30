export const VOICE_RECEIPT_TYPE = 'voice_receipt';
export type VoiceReceiptKind = 'waiting_for_tool' | 'queued' | 'transfer' | 'approval';

/** Only the generation and revision survive a clear, fencing delayed frames. */
export interface VoiceReceipt {
  registrationGeneration: number;
  revision: number;
  kind: VoiceReceiptKind | null;
}

export function parseVoiceReceipt(input: unknown): VoiceReceipt | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const { registrationGeneration, revision, kind } = input as Partial<VoiceReceipt>;
  if (
    Object.keys(input).length !== 3 ||
    typeof registrationGeneration !== 'number' ||
    !Number.isSafeInteger(registrationGeneration) ||
    registrationGeneration < 1 ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (kind !== null && kind !== 'waiting_for_tool' && kind !== 'queued' && kind !== 'transfer' && kind !== 'approval')
  )
    return null;
  return { registrationGeneration, revision, kind };
}

export function newerVoiceReceipt(current: VoiceReceipt | undefined, next: VoiceReceipt): boolean {
  return (
    !current ||
    next.registrationGeneration > current.registrationGeneration ||
    (next.registrationGeneration === current.registrationGeneration && next.revision > current.revision)
  );
}
