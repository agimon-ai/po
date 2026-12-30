import type { PoVoiceAdmissionReceipt } from '@agimon-ai/po-core/headless';

import type { LiveAgentSession } from '../src/services/liveAgentSession';

export function liveAdmission(consumingRunId?: string): ConstructorParameters<typeof LiveAgentSession>[2] {
  return async (_text, _context, request) => {
    const receipt: PoVoiceAdmissionReceipt = {
      requestId: request.requestId,
      requestedDelivery: 'steer',
      admissionKind: 'harness_submission',
      submissionId: crypto.randomUUID(),
    };
    request.onAdmission?.(receipt);
    if (consumingRunId)
      request.onPlacement?.({ ...receipt, consumingRunId, effectivePlacement: 'steer', entryId: crypto.randomUUID() });
    return receipt;
  };
}
