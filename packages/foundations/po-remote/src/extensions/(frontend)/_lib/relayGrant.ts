import type { AccountRelayScope } from '@agimon-ai/po-core/protocol';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

const route = '/api/remote/relay/grant';
export interface RelayReview {
  account: string;
  team: string;
  computer: string;
  workspaces: readonly {
    workspaceId: string;
    name: string;
    sessions: readonly { sessionId: string; title: string }[];
  }[];
}
export interface RelayGrant {
  readonly review?: RelayReview;
  readonly link?: string;
  readonly grantEpoch: string;
  readonly enabled: boolean;
  readonly scope?: AccountRelayScope;
  readonly reviewRequired: boolean;
  readonly devices: readonly { deviceAdmissionId: string }[];
}

export type Change =
  | { action: 'confirm'; link: string; grantEpoch: string; scope: AccountRelayScope }
  | { action: 'stop' }
  | { action: 'disconnect'; deviceAdmissionId: string };
function id(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function validReview(review: RelayReview) {
  if (!review || !id(review.account) || !id(review.team) || !id(review.computer) || !Array.isArray(review.workspaces))
    return false;
  for (const w of review.workspaces) {
    if (!id(w?.workspaceId) || !id(w.name) || !Array.isArray(w.sessions)) return false;
    const seen = new Set<string>();
    for (const s of w.sessions) {
      if (!id(s?.sessionId) || !id(s.title) || seen.has(s.sessionId)) return false;
      seen.add(s.sessionId);
    }
  }
  return new Set(review.workspaces.map((w) => w.workspaceId)).size === review.workspaces.length;
}
function validScope(scope: AccountRelayScope) {
  return (
    scope &&
    Array.isArray(scope.workspaces) &&
    scope.workspaces.every((w) => id(w?.workspaceId) && Array.isArray(w.sessionIds) && w.sessionIds.every(id)) &&
    [scope.view, scope.send, scope.start, scope.reviewApprovals].every((value) => typeof value === 'boolean')
  );
}

/** Never substitute an empty grant for unavailable or malformed host state. */
export async function readRelayGrant(): Promise<RelayGrant | undefined> {
  try {
    const response = await browserTransport.fetch(route, { cache: 'no-store', headers: { 'x-po-csrf': '1' } });
    if (!response.ok) return undefined;
    const grant: RelayGrant = await response.json();
    if (
      !id(grant?.grantEpoch) ||
      (grant.review !== undefined && !validReview(grant.review)) ||
      typeof grant.enabled !== 'boolean' ||
      typeof grant.reviewRequired !== 'boolean' ||
      (grant.link !== undefined && !id(grant.link)) ||
      (grant.scope !== undefined && !validScope(grant.scope)) ||
      (grant.enabled && (!grant.link || !grant.scope)) ||
      !Array.isArray(grant.devices) ||
      !grant.devices.every((device) => id(device?.deviceAdmissionId))
    )
      return undefined;
    return grant;
  } catch {
    return undefined;
  }
}

function scopeKey(scope: AccountRelayScope) {
  return JSON.stringify([
    scope.view,
    scope.send,
    scope.start,
    scope.reviewApprovals,
    scope.workspaces.map(({ workspaceId, sessionIds }) => JSON.stringify([workspaceId, [...sessionIds].sort()])).sort(),
  ]);
}

/** Keep the reviewed binding and epoch pinned. Only the host can atomically accept them. */
export async function changeRelayGrant(
  change: Change,
): Promise<{ status: 'confirmed'; grant: RelayGrant } | { status: 'stale' | 'uncertain' | 'rejected' }> {
  const body = JSON.stringify(change);
  const reviewed = change.action === 'confirm' ? scopeKey(change.scope) : undefined;
  if (change.action === 'confirm') {
    const current = await readRelayGrant();
    if (!current) return { status: 'uncertain' };
    if (!current.link || current.link !== change.link || current.grantEpoch !== change.grantEpoch)
      return { status: 'stale' };
  }
  try {
    const response = await browserTransport.fetch(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-po-csrf': '1' },
      body,
    });
    if (response.status === 409 || response.status === 412) return { status: 'stale' };
    if (!response.ok) return { status: response.status >= 500 ? 'uncertain' : 'rejected' };
    const grant = await readRelayGrant();
    if (!grant) return { status: 'uncertain' };
    const confirmed =
      change.action === 'stop'
        ? !grant.enabled && grant.devices.length === 0
        : change.action === 'disconnect'
          ? !grant.devices.some((device) => device.deviceAdmissionId === change.deviceAdmissionId)
          : grant.enabled &&
            !grant.reviewRequired &&
            grant.link === change.link &&
            grant.grantEpoch !== change.grantEpoch &&
            grant.scope &&
            scopeKey(grant.scope) === reviewed;
    return confirmed ? { status: 'confirmed', grant } : { status: 'uncertain' };
  } catch {
    return { status: 'uncertain' };
  }
}
