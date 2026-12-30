import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

export const PO_SUBAGENT_POLICY_SERVICE = 'po/subagent-policy';

export interface SubagentPolicy {
  owner: string;
  allowedTools?: string[];
  requiredTools?: string[];
  allowMcpTools?: boolean;
  denyExtensions?: boolean;
  /** Effect ceiling for child tools and code-mode members; intersected across policies. */
  effects?: ('read' | 'session' | 'write')[];
}

export interface SubagentPolicyHandle {
  update(policy: SubagentPolicy): void;
  dispose(): void;
}

export interface PoSubagentPolicyService {
  register(policy: SubagentPolicy): SubagentPolicyHandle;
}

/** The optional subagent policy registry a team package may bind for the session. */
export const PO_SUBAGENT_POLICY_CONTRACT = defineServiceContract<PoSubagentPolicyService>()(
  PO_SUBAGENT_POLICY_SERVICE,
  {
    scope: 'session',
    description: 'Registers tool policies that constrain subagents spawned from this session.',
  },
);
