import type { AuditActorRef, CommittedAuditMutation, PoHumanIdentityService } from '@agimon-ai/po-core/serverPlugin';

/** The session starter is deliberately absent. Anonymous HTTP calls must not inherit the assistant identity. */
export async function auditActor(
  input: CommittedAuditMutation,
  assistant: () => AuditActorRef,
  identities: () => PoHumanIdentityService | undefined,
): Promise<AuditActorRef> {
  if ('caller' in input) {
    const caller = input.caller;
    if (caller?.principal?.issuer && caller.principal.subject) {
      try {
        const human = await identities()?.resolve({
          kind: 'member',
          issuer: caller.principal.issuer,
          subject: caller.principal.subject,
          org: caller.org,
          orgIncarnation: caller.orgIncarnation,
        });
        if (human?.profileId) return { kind: 'human', profileId: human.profileId };
      } catch {
        /* identity resolution unavailable */
      }
    }
    return { kind: 'unknown' };
  }
  return input.systemService ? { kind: 'system', service: input.systemService } : assistant();
}
