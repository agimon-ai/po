import type { HumanActor } from '../../src/schemas/humanIdentity';

export const steeringOperator = { kind: 'member', issuer: 'conformance', subject: 'author' } as const;

export const resolveHumanIdentity = async (actor: HumanActor) =>
  actor.kind === 'member' && actor.issuer === steeringOperator.issuer && actor.subject === steeringOperator.subject
    ? { name: 'Author', profileId: 'u-111111111111' }
    : undefined;
