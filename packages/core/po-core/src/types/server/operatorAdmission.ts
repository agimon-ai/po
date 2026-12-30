import type { PoVoicePromptRequest } from '../../schemas/headlessSession';
import type { AgentMessage } from './directHarnessAgentTypes';

/** Admission callbacks and authority for one operator prompt. */
export type OperatorAdmissionOptions = Pick<
  PoVoicePromptRequest,
  'requestId' | 'requestedDelivery' | 'expectedRunId' | 'onAdmission' | 'onPlacement' | 'onSettlement'
> & {
  isAuthorized: () => boolean;
  context?: AgentMessage;
};
