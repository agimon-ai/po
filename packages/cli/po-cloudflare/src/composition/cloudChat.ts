import type { FederationTransport, NetworkRosterState } from '@agimon-ai/po-mesh';

import { verifyCloudFederationRequest, type CloudFederationAdmission } from './federation';

/** Only a device request already signed for Node can transit Cloud. Never re-sign or delegate it. */
export async function verifyAndRouteChat(
  request: Request,
  admission: CloudFederationAdmission,
  outbound: {
    sealedRelay: boolean;
    crossPersonChat: boolean;
    member(subject: string): Promise<boolean>;
    refresh(): Promise<NetworkRosterState>;
    transport(): FederationTransport;
  },
) {
  const { input, ports } = admission;
  const hostId = input.envelope?.payload?.destinationHostId;
  if (!input.operation.startsWith('chat.') || !hostId || hostId === ports.hostId)
    return verifyCloudFederationRequest(request, admission);
  const missing = () => new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } });
  if (
    !outbound.sealedRelay ||
    (!outbound.crossPersonChat && (input.operation === 'chat.join' || input.operation === 'chat.post')) ||
    typeof hostId !== 'string' ||
    request.headers.has('x-po-identity-token') ||
    request.headers.has('x-po-federation-grant') ||
    request.headers.has('x-po-federation-envelope') ||
    !request.headers.get('authorization')?.startsWith('Bearer ')
  )
    return missing();
  try {
    // The workspace belongs to Node. Cloud checks org membership, Node enforces its own workspace and session ACLs.
    const verified = await verifyCloudFederationRequest(request, {
      ...admission,
      ports: {
        ...ports,
        hostId,
        authorize: async (caller) => !caller.via && outbound.member(caller.principal.subject),
      },
    });
    if (verified instanceof Response) return missing();
    const roster = await outbound.refresh();
    const networkId = input.networkId;
    const trust = roster.hostTrust?.[hostId];
    if (
      roster.networkId !== networkId ||
      roster.deletedAt !== undefined ||
      roster.tombstones.includes(hostId) ||
      (trust !== 'device-pinned' && trust !== 'issuer-member') ||
      !roster.hosts.some(
        (host) =>
          host.hostId === hostId &&
          host.networkId === networkId &&
          host.owner.issuer === verified.caller.principal.issuer,
      )
    )
      return missing();
    const result = await outbound.transport().request(
      { networkId, hostId },
      {
        url: request.url,
        method: request.method,
        headers: [
          ['content-type', 'application/json'],
          ['x-po-identity-token', input.token],
          ['x-po-federation-envelope', JSON.stringify(input.envelope)],
        ],
        ...(verified.rawBody === undefined ? {} : { body: verified.rawBody }),
      },
      AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
    );
    if (!result.ok) return missing();
    return new Response(result.body, {
      status: result.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    });
  } catch {
    return missing();
  }
}
