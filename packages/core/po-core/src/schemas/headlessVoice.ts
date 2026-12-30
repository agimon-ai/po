import type { PoClientMetadata } from './clientMetadata';
import type { PoHeadlessInformationalMessage } from './headlessHistory';
import type { PoHubMediaRegistration } from './hubChannel';

export interface PoVoiceAdmissionReceipt {
  requestId: string;
  requestedDelivery: 'steer' | 'interrupt' | 'followUp';
  admissionKind: 'harness_submission' | 'held_queue';
  submissionId?: string;
  heldEntryId?: string;
  reason?: string;
}

export interface PoVoicePlacement extends PoVoiceAdmissionReceipt {
  effectivePlacement: string;
  consumingRunId: string;
  entryId: string;
}

export interface PoVoiceSettlement extends PoVoiceAdmissionReceipt {
  status: string;
}

export interface PoVoicePromptRequest {
  /** Exact host registration. A copy or a caller-supplied identity conveys no authority. */
  registration: PoHubMediaRegistration;
  text: string;
  requestId: string;
  requestedDelivery: PoVoiceAdmissionReceipt['requestedDelivery'];
  expectedRunId?: string;
  clientMetadata?: PoClientMetadata;
  displayedRevisions?: Record<string, number>;
  context?: PoHeadlessInformationalMessage;
  /** Additional activation fence. Cannot grant authority. */
  isCurrent?: () => boolean;
  onAdmission?: (receipt: PoVoiceAdmissionReceipt) => void;
  onPlacement?: (event: PoVoicePlacement) => void;
  onSettlement?: (event: PoVoiceSettlement) => void;
}
