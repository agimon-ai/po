import { defineServiceContract } from './serverScope';

// ponytail: keeps the wire identity the workflow-named contract shipped with during compat window C; rename in Release B.
export const PO_PROMPT_ADMISSION_SERVICE = 'po/workflow-profile-admission';

/**
 * A required check before any model request in a session whose admitted creation context carries evidence,
 * such as a workflow step's expected identity. Absent or rejecting fails the prompt closed; sessions without
 * evidence never ask. The provider validates the evidence it receives.
 */
export interface PoPromptAdmissionService {
  assertReady(evidence: unknown): Promise<void>;
}

export const PO_PROMPT_ADMISSION_CONTRACT = defineServiceContract<PoPromptAdmissionService>()(
  PO_PROMPT_ADMISSION_SERVICE,
  {
    scope: 'session',
    description: 'Check admitted session evidence, such as a workflow identity, before any model request.',
  },
);
