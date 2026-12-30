import { type WorkspaceCoordination, WORKSPACE_COORDINATION_REVISION } from '@agimon-ai/po-core/apiContracts';
import { subscribeHubRevision } from '@agimon-ai/po-core/native';
import { useIsFocused } from '@react-navigation/native';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useEffect, useState } from 'react';
import { AppState } from 'react-native';

import { apiTransportForHost } from '../services/apiTransport';
import { isCloudHost } from '../services/cloudHosts';
import { currentSession } from '../services/deviceTrust';
import type { HostRuntimeState } from './hostRuntimes';

export type Review = WorkspaceCoordination['reviews'][number];
export type ReviewAction = 'approve' | 'clear';

export function reviewChange(review: Review, action: ReviewAction, clearToken?: string): RequestInit | undefined {
  if (action === 'clear' && clearToken !== review.reviewToken) return undefined;
  if (!review.permittedActions[action] || !/^"[A-Za-z0-9_-]+"$/u.test(review.reviewToken)) return undefined;
  return {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'if-match': review.reviewToken },
    body: JSON.stringify({ coordination: action === 'clear' ? null : { members: review.proposedMemberIds } }),
  };
}

async function patchWorkspaceGovernance(
  hostId: string,
  workspaceId: string,
  token: string,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ ok: true } | { error: string }> {
  if (!/^"[A-Za-z0-9_-]+"$/u.test(token)) return { error: 'Refresh the chart before submitting.' };
  try {
    const response = await apiTransportForHost(hostId, { pairedOnly: true })(
      `/api/workspaces/${encodeURIComponent(workspaceId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'if-match': token },
        body: JSON.stringify(payload),
        signal,
      },
    );
    if (response.ok) return { ok: true };
    const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
    return { error: typeof body?.error === 'string' ? body.error : `The host answered ${response.status}.` };
  } catch (error) {
    if (signal.aborted) return { error: 'Cancelled.' };
    return { error: error instanceof Error ? error.message : 'Could not confirm the change.' };
  }
}

export function setWorkspaceDecisionBoundary(
  hostId: string,
  workspaceId: string,
  token: string,
  decisionBoundary: string | null,
  signal: AbortSignal,
): Promise<{ ok: true } | { error: string }> {
  return patchWorkspaceGovernance(hostId, workspaceId, token, { decisionBoundary }, signal);
}

export function setWorkspaceDelegationAuthority(
  hostId: string,
  workspaceId: string,
  token: string,
  delegationAuthorityWorkspaceId: string | null,
  signal: AbortSignal,
): Promise<{ ok: true } | { error: string }> {
  return patchWorkspaceGovernance(hostId, workspaceId, token, { delegationAuthorityWorkspaceId }, signal);
}

export function reviewForWorkspace(data: WorkspaceCoordination | undefined, id: string): Review | undefined {
  return (
    data?.reviews.find((review) => review.coordinatorWorkspaceId === id) ??
    data?.reviews.find((review) => review.pinnedMemberIds.includes(id))
  );
}

export function reviewsNeedingAttention(data: WorkspaceCoordination): Review[] {
  const paused = new Set(data.workspaces.filter((row) => row.reporting.status === 'suspended').map(({ id }) => id));
  return data.reviews.filter(
    (review) =>
      review.unresolvedError !== undefined ||
      review.unavailableWorkspaceIds.length > 0 ||
      review.pinnedMemberIds.length !== review.proposedMemberIds.length ||
      review.proposedMemberIds.some((id) => !review.pinnedMemberIds.includes(id)) ||
      review.pinnedMemberIds.some((id) => paused.has(id)),
  );
}

export function seatLabel(seat: WorkspaceCoordination['homeSeat']): string {
  if (seat.status === 'live' || seat.status === 'dormant')
    return `${seat.name} · ${seat.status === 'live' ? 'Live' : 'Dormant'}`;
  return seat.status === 'unassigned' ? 'Unassigned' : 'Seat unavailable';
}

export function seatImpact(
  data: WorkspaceCoordination,
  workspaceId: string,
  sessionId: string,
  promote: boolean,
  dormant: boolean,
) {
  const workspace = data.workspaces.find(({ id }) => id === workspaceId);
  if (!workspace?.available) return undefined;
  const seat = workspace.kind === 'session' ? data.homeSeat : workspace.seat;
  if (seat.status === 'not-visible' || (promote && workspace.reporting.status === 'sandboxed')) return undefined;
  const incumbent = 'sessionId' in seat ? seat.sessionId : undefined;
  if (promote ? incumbent === sessionId : incumbent !== sessionId) return undefined;
  const downstream = data.workspaces.filter(
    ({ reporting }) => reporting.status === 'approved' && reporting.coordinatorWorkspaceId === workspaceId,
  );
  return {
    seat,
    downstream,
    dormant,
    expectedCoordinatorSessionIds: incumbent ? [incumbent] : [],
    key: JSON.stringify([seat, dormant, downstream.map(({ id, name }) => [id, name])]),
  };
}

export function writeReviewedRole(
  hostId: string,
  workspaceId: string,
  sessionId: string,
  coordinator: boolean,
  expectedCoordinatorSessionIds: readonly string[],
  signal: AbortSignal,
) {
  if (admissions.get(hostId)?.state.status !== 'connected' || !currentSession(hostId)) {
    return Promise.reject(new Error('No admitted paired host is available for this review.'));
  }
  return apiTransportForHost(hostId, { pairedOnly: true })(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/role`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ coordinator, expectedCoordinatorSessionIds }),
      signal,
    },
  );
}

type Read =
  | { coverage: 'live' | 'stale'; coordination: WorkspaceCoordination }
  | { coverage: 'offline' | 'unsupported' | 'denied' | 'loading' | 'error'; coordination?: never };

function pairedAdmission(host: HostRuntimeState | undefined): string | undefined {
  if (
    !host ||
    host.admissionLost ||
    host.status === 'update_required' ||
    host.via === 'cloud' ||
    isCloudHost(host.host)
  )
    return undefined;
  const { trustedDeviceId, signer, person, accountDeviceKeyId, enrollmentGeneration } = host.host;
  if (!trustedDeviceId || !signer?.publicKey) return undefined;
  return JSON.stringify([
    trustedDeviceId,
    signer.publicKey,
    signer.revision,
    person?.issuer,
    person?.subject,
    accountDeviceKeyId,
    enrollmentGeneration,
  ]);
}

// A process-local, display-only cache. The host manager owns its lifetime, not a mounted route.
const admissions = new Map<
  string,
  { key: string; state: HostRuntimeState; topology?: WorkspaceCoordination; fence: number }
>();

const admissionInvalidations = new Store(0);

export function syncCoordinationAdmissions(hosts: readonly HostRuntimeState[]) {
  const present = new Set<string>();
  for (const host of hosts) {
    const id = host.host.id;
    const key = pairedAdmission(host);
    if (key === undefined) continue;
    present.add(id);
    const current = admissions.get(id);
    if (current?.key === key) {
      if (current.state.runtime !== host.runtime || current.state.status !== host.status) current.fence++;
      current.state = host;
    } else admissions.set(id, { key, state: host, fence: 0 });
  }
  for (const id of admissions.keys()) if (!present.has(id)) admissions.delete(id);
}

export function offlineCoordination(host: HostRuntimeState | undefined): WorkspaceCoordination | undefined {
  if (host?.status !== 'disconnected') return undefined;
  const admission = admissions.get(host.host.id);
  return admission?.key === pairedAdmission(host) ? admission?.topology : undefined;
}

export async function readCoordination(hostId: string, signal: AbortSignal): Promise<Read> {
  const admission = admissions.get(hostId);
  const fence = admission?.fence;
  const session = currentSession(hostId);
  const sameAdmission = () =>
    admission !== undefined &&
    admissions.get(hostId) === admission &&
    admission.fence === fence &&
    admission.state.status === 'connected';
  const clear = () => {
    const current = currentSession(hostId);
    // A refusal arriving during an outage still revokes the cached read for that same identity.
    if (admission && admissions.get(hostId) === admission && (current === undefined || current === session)) {
      delete admission.topology;
      admission.fence++;
      admissionInvalidations.setState((value) => value + 1);
    }
  };
  let response: Response;
  try {
    response = await apiTransportForHost(hostId)('/api/workspace-coordination', { signal });
  } catch (error) {
    if (
      error instanceof Error &&
      (('status' in error && (error.status === 401 || error.status === 403)) ||
        ('code' in error && error.code === 'device_sign_in'))
    ) {
      clear();
      return { coverage: 'denied' };
    }
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  signal.throwIfAborted();
  if (response.ok) {
    const coordination = (await response.json()) as WorkspaceCoordination;
    signal.throwIfAborted();
    if (admission && (!sameAdmission() || currentSession(hostId) !== session)) return { coverage: 'denied' };
    if (sameAdmission() && admission && session !== undefined) {
      admission.topology = {
        ...coordination,
        reviews: [],
        workspaces: coordination.workspaces.map(({ declarationError: _private, ...row }) => row),
      };
    }
    return { coverage: 'live', coordination };
  }
  if (response.status === 403 || response.status === 401 || response.status === 404 || response.status === 501) {
    clear();
    return { coverage: response.status === 403 || response.status === 401 ? 'denied' : 'unsupported' };
  }
  return { coverage: 'error' };
}

export function useCoordination(host: HostRuntimeState | undefined) {
  const focused = useIsFocused();
  useStore(admissionInvalidations, (value) => value);
  const [version, refresh] = useState(0);
  const runtime = host?.runtime;
  const id = host?.host.id;
  const connected = host?.status === 'connected' && runtime !== undefined;
  const cloudHost = host !== undefined && isCloudHost(host.host) ? host.host : undefined;
  const unsupportedCloud = cloudHost !== undefined && cloudHost.computer === undefined;
  const via = host?.via;
  const key = pairedAdmission(host);
  const stale = offlineCoordination(host);
  const [read, setRead] = useState<{
    runtime: typeof runtime;
    id: typeof id;
    via: typeof via;
    key: typeof key;
    admission: ReturnType<typeof admissions.get>;
    fence: number | undefined;
    result: Read;
  }>();
  useEffect(() => {
    if (!connected || unsupportedCloud || !focused || id === undefined) return;
    let controller: AbortController | undefined;
    const load = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const admission = admissions.get(id);
      const fence = admission?.fence;
      const finish = (result: Read) => {
        if (!current.signal.aborted) setRead({ runtime, id, via, key, admission, fence, result });
      };
      void readCoordination(id, current.signal)
        .then(finish)
        .catch(() => finish({ coverage: 'error' }));
    };
    const unsubscribe = subscribeHubRevision(`${id}/${WORKSPACE_COORDINATION_REVISION}`, load);
    const foreground = AppState.addEventListener('change', (state) => {
      if (state === 'active') load();
    });
    load();
    return () => {
      foreground.remove();
      unsubscribe();
      controller?.abort();
    };
  }, [unsupportedCloud, connected, focused, id, runtime, via, key, version]);
  const admission = id === undefined ? undefined : admissions.get(id);
  const value: Read = unsupportedCloud
    ? { coverage: 'unsupported' }
    : host?.admissionLost
      ? { coverage: 'denied' }
      : !connected
        ? stale
          ? { coverage: 'stale', coordination: stale }
          : { coverage: 'offline' }
        : read?.runtime === runtime && read?.id === id && read?.via === via && read?.key === key && read
          ? read.result.coverage === 'live' && (read.admission !== admission || read.fence !== admission?.fence)
            ? { coverage: 'denied' }
            : read.result
          : { coverage: 'loading' };
  return {
    ...value,
    refresh: () => refresh((v) => v + 1),
    writable:
      key !== undefined &&
      connected &&
      value.coverage === 'live' &&
      id !== undefined &&
      currentSession(id) !== undefined,
  };
}
