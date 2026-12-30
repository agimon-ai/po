import type { PoApprovalPrompt } from '@agimon-ai/po-core/approval';
import type { PoHubSessionScope, PoSessionAttention } from '@agimon-ai/po-core/hubChannel';

import type { VoiceMediaApiOptions } from '../clientMediaApi';
import type { GlobalLiveCompanionOptions } from '../globalLiveCompanion';
import type { GlobalLiveAgentEndpoint } from '../globalLiveCompanion/type';
import type { VoiceSessionOwners } from '../voiceSessionOwners';

export interface GlobalLiveManagerOptions {
  sessionOwners: VoiceSessionOwners;
  broker: Omit<VoiceMediaApiOptions, 'globalLive' | 'sessionId'>;
  companion: Omit<GlobalLiveCompanionOptions, 'broker' | 'reserveSession' | 'releaseSession'>;
}

export interface VoiceNoticeTarget {
  logicalDeviceId: string;
  registrationId?: string;
  hubConnectionId?: string;
  deviceId: string;
  sessionId: string;
  generation: number;
  activationId?: string;
  leaseId?: string;
  endpoint?: GlobalLiveAgentEndpoint;
}

export interface SessionNoticeState {
  scope: PoHubSessionScope;
  attention?: PoSessionAttention;
  approval?: PoApprovalPrompt;
  inputId?: string;
  stop(): void;
  running: boolean;
  run: number;
  completion?: AbortController;
  holdingSince?: number;
  warned?: boolean;
  entries: Set<string>;
  pending: Map<string, { target: VoiceNoticeTarget; controller: AbortController }>;
}
