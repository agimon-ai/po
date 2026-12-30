import type { VoiceSessionOwner } from '../../types/clientMedia';

export type VoiceSessionClaim = { ok: true; owner: VoiceSessionOwner } | { ok: false; owner: VoiceSessionOwner };
