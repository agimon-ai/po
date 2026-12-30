import type { FederationConsentGrant } from '@agimon-ai/po-web-security/deviceProof';

export const directoryRoute = /^[/]api[/]network[/]workspaces[/]([a-zA-Z0-9_:@.-]+)[/]directory[/]discover$/;
export const directoryOperation = 'directory.discover';
export const directoryPackage = '@agimon-ai/po-network';

/** No execution or generic workspace operation may consume this grant. */
export function directoryGrant(g: FederationConsentGrant) {
  const c = g.constraints;
  return (
    g.redelegable === false &&
    Array.isArray(g.operations) &&
    g.operations.length === 1 &&
    g.operations[0] === directoryOperation &&
    !!c &&
    Object.keys(c).length === 3 &&
    c.package === directoryPackage &&
    typeof c.sessionId === 'string' &&
    /^[a-zA-Z0-9_:@.-]{1,256}$/.test(c.sessionId) &&
    typeof c.parentGeneration === 'number' &&
    Number.isSafeInteger(c.parentGeneration) &&
    c.parentGeneration > 0
  );
}

export function directoryInput(grant: FederationConsentGrant, body: unknown) {
  if (
    !directoryGrant(grant) ||
    !body ||
    typeof body !== 'object' ||
    Object.keys(body).length !== 3 ||
    !('sessionId' in body) ||
    body.sessionId !== grant.constraints.sessionId ||
    !('parentGeneration' in body) ||
    body.parentGeneration !== grant.constraints.parentGeneration ||
    !('input' in body)
  )
    return;
  const input = body.input;
  if (
    input &&
    typeof input === 'object' &&
    Object.keys(input).length === 3 &&
    'kind' in input &&
    input.kind === 'sessions' &&
    'workspaceId' in input &&
    input.workspaceId === grant.workspaceId &&
    'groupIds' in input &&
    Array.isArray(input.groupIds) &&
    input.groupIds.length > 0 &&
    input.groupIds.length <= 64 &&
    input.groupIds.every((id) => typeof id === 'string' && /^g[a-f0-9]{64}$/u.test(id))
  )
    return input;
  return;
}
