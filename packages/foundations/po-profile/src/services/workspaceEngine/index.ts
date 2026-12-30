import { parseProfileBinding, type ProfileIntegrationBinding } from '@agimon-ai/po-config/profiles';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { PoWorkflowExpectedIdentity } from '@agimon-ai/po-core/workflow';
import { Effect } from 'effect';

import { definitionDiscovery } from './discovery';
type Selection = {
  readonly profileName?: string;
  readonly integration?: Pick<ProfileIntegrationBinding, 'provider' | 'organizationId' | 'mailboxId' | 'credentialRef'>;
};
/** Value-free comparison of the actual selection to trusted evidence. The stable ref is never compared to credentialRef. */
export function matchesExpectedIdentity(snapshot: Selection | undefined, expected: PoWorkflowExpectedIdentity) {
  if (expected.kind === 'none') return snapshot === undefined || snapshot.profileName === undefined;
  const actual = snapshot?.integration;
  if (actual === undefined) {
    return snapshot?.profileName === expected.profile && expected.provider.provider === 'po';
  }
  return (
    snapshot?.profileName === expected.profile &&
    actual.provider === expected.provider.provider &&
    actual.organizationId === expected.provider.organizationId &&
    actual.mailboxId === expected.provider.mailboxId &&
    actual.credentialRef === expected.provider.credentialRef
  );
}

function createEngine() {
  return Object.freeze({ discover: definitionDiscovery(), parseProfileBinding, matchesExpectedIdentity });
}
export const WorkspaceEngine = defineServiceContract<ReturnType<typeof createEngine>>()('po/profile-engine', {
  scope: 'workspace',
  description: 'Parse profile bindings and compare workflow identities.',
});
export const makeWorkspaceEngine = Effect.sync(createEngine);
