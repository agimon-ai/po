import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { type Static, Type } from 'typebox';

/** Team-owned service for session-scoped subagent policy contributions. */
export const PO_SUBAGENT_POLICY_SERVICE = 'po/subagent-policy';

export const SubagentPolicySchema = Type.Object(
  {
    owner: Type.String({ minLength: 1 }),
    allowedTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    requiredTools: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    allowMcpTools: Type.Optional(Type.Boolean()),
    denyExtensions: Type.Optional(Type.Boolean()),
    /** Effect ceiling for child tools and code-mode members; intersected across policies. */
    effects: Type.Optional(
      Type.Array(Type.Union([Type.Literal('read'), Type.Literal('session'), Type.Literal('write')])),
    ),
  },
  { additionalProperties: false },
);
export type SubagentPolicy = Static<typeof SubagentPolicySchema>;

export interface SubagentPolicyHandle {
  readonly owner: string;
  readonly generation: string;
  update(policy: SubagentPolicy): void;
  dispose(): void;
}

export interface PoSubagentPolicyService {
  readonly generation: string;
  register(policy: SubagentPolicy): SubagentPolicyHandle;
}

export const PO_SUBAGENT_POLICY_CONTRACT = defineServiceContract<PoSubagentPolicyService>()('po/subagent-policy', {
  scope: 'session',
  description:
    'Session-scoped subagent capability policies: packages register tool allow/require lists for child runs.',
});
