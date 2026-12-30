import { t } from '@agimon-ai/po-core/native';
import { teamRequestOver } from '@agimon-ai/po-identity/team';
import { fetch as nativeFetch } from 'expo/fetch';
import { useEffect, useRef, useState } from 'react';

import { SessionSharingView, type Permission, type SharingPerson } from '../screens/SessionSharingView';
import { hostedAccount, identityCookie } from '../services/accountClient';
import { apiTransportForHost } from '../services/apiTransport';

export interface SharingAccess {
  visibility: 'private' | 'team';
  view?: string[];
  interact: string[];
  level: 'none' | 'view' | 'interact' | 'own';
  owner?: { issuer: string; subject: string; org?: string };
  inheritedFrom?: { sessionId: string; workspaceId: string; name: string };
}

export function sharingGrants(access: SharingAccess): Record<string, Permission> {
  return Object.fromEntries([
    ...(access.view ?? []).map((id) => [id, 'view']),
    ...access.interact.map((id) => [id, 'interact']),
  ]);
}

export function sharingBody(visibility: 'private' | 'team', grants: Record<string, Permission>) {
  return {
    visibility,
    view: Object.keys(grants).filter((id) => grants[id] === 'view'),
    interact: Object.keys(grants).filter((id) => grants[id] === 'interact'),
  };
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Fail closed: an active Cloud team is not evidence of a paired session's team. */
export function sharingRoster(access: SharingAccess, issuer: string, team: unknown) {
  if (!access.owner?.org || access.owner.issuer !== issuer || !record(team) || access.owner.org !== team.id)
    throw new Error(t('native.sharing.signInTeam', 'Sign in to the team that owns this session to read its people.'));
  if (typeof team.name !== 'string' || !team.name.trim() || !Array.isArray(team.members))
    throw new Error(t('native.sharing.invalidRoster', 'The session team returned an invalid roster.'));
  const people: SharingPerson[] = team.members.map((member: unknown) => {
    if (
      !record(member) ||
      typeof member.userId !== 'string' ||
      !member.userId ||
      !record(member.user) ||
      typeof member.user.email !== 'string' ||
      !member.user.email
    )
      throw new Error(t('native.sharing.invalidPerson', 'The session team returned an invalid person.'));
    return {
      id: member.userId,
      name: typeof member.user.name === 'string' && member.user.name ? member.user.name : member.user.email,
      email: member.user.email,
    };
  });
  if (new Set(people.map((person) => person.id)).size !== people.length)
    throw new Error(t('native.sharing.invalidRoster', 'The session team returned an invalid roster.'));
  if (!people.some((person) => person.id === access.owner?.subject))
    throw new Error(t('native.sharing.ownerMissing', 'The session owner is not in this team roster.'));
  return { name: team.name, people };
}

async function readRoster(access: SharingAccess): Promise<{ name: string; people: SharingPerson[] }> {
  const owner = access.owner;
  if (!owner?.org) return { name: t('native.sharing.noTeam', 'No team'), people: [] };
  // Both are existing account stores. Neither issues a new grant or changes the active team.
  const cookie = (await hostedAccount.cookie(owner.issuer)) ?? (await identityCookie(owner.issuer));
  if (!cookie)
    throw new Error(t('native.sharing.signInTeam', 'Sign in to the team that owns this session to read its people.'));
  const request = teamRequestOver(nativeFetch, owner.issuer, { cookie, origin: 'po://' });
  // Joining in another client need not select an active team on this phone. This read never switches it.
  const team = await request({
    method: 'GET',
    path: `/api/auth/organization/get-full-organization?organizationId=${encodeURIComponent(owner.org)}`,
  });
  return sharingRoster(access, owner.issuer, team);
}

export interface SharingTarget {
  sessionId: string;
  workspaceId: string;
  hostId: string;
  name: string;
  hostName: string;
}

export function SessionSharingRoute({ target, onClose }: { target: SharingTarget; onClose: () => void }) {
  const [access, setAccess] = useState<SharingAccess>();
  const [roster, setRoster] = useState<{ name: string; people: SharingPerson[] }>();
  const [visibility, setVisibility] = useState<'private' | 'team'>('private');
  const [grants, setGrants] = useState<Record<string, Permission>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const lifetime = useRef<AbortController | undefined>(undefined);
  const pending = useRef(false);
  const request = apiTransportForHost(target.hostId);
  const path = `/api/workspaces/${encodeURIComponent(target.workspaceId)}/sessions/${encodeURIComponent(target.sessionId)}/access`;
  const exchange = async (init: RequestInit, signal: AbortSignal): Promise<SharingAccess> => {
    const response = await request(path, { ...init, signal });
    const value = await response.json();
    if (!response.ok)
      throw new Error(
        value.error ??
          t('native.sharing.readFailedStatus', 'Could not read sharing ({status}).', { status: response.status }),
      );
    return value;
  };

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setLoading(true);
    setError('');
    void (async () => {
      try {
        const found = await exchange({}, controller.signal);
        if (controller.signal.aborted) return;
        setAccess(found);
        setVisibility(found.visibility);
        setGrants(sharingGrants(found));
        const people = await readRoster(found);
        if (!controller.signal.aborted) setRoster(people);
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(cause instanceof Error ? cause.message : t('native.sharing.readFailed', 'Could not read sharing.'));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
    // The keyed owner mounts a new editor for each host/session. Retry intentionally rereads authority.
  }, [target.sessionId, target.workspaceId, target.hostId, revision]);

  const canSave = access?.level === 'own' && !access.inheritedFrom && roster !== undefined && !loading;
  const save = async () => {
    const controller = lifetime.current;
    if (!canSave || pending.current || !controller || controller.signal.aborted) return;
    pending.current = true;
    setSaving(true);
    setError('');
    try {
      await exchange(
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(sharingBody(visibility, grants)),
        },
        controller.signal,
      );
      if (!controller.signal.aborted) onClose();
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          t('native.sharing.saveFailed', '{error} Your edits are still here. Try again.', {
            error:
              cause instanceof Error
                ? cause.message
                : t('native.sharing.confirmFailed', 'Could not confirm these changes.'),
          }),
        );
    } finally {
      pending.current = false;
      if (!controller.signal.aborted) setSaving(false);
    }
  };
  const people = roster?.people ?? [];
  const owner = people.find((person) => person.id === access?.owner?.subject);
  const teammates = people.filter((person) => person.id !== access?.owner?.subject);
  // Stale grants stay explicit, so revocation is possible without silently dropping other edits.
  for (const id of Object.keys(grants)) {
    if (id !== access?.owner?.subject && !teammates.some((person) => person.id === id))
      teammates.push({ id, name: id, email: t('native.sharing.notInRoster', 'Not in the current team roster') });
  }
  return (
    <SessionSharingView
      open
      state={
        loading ? 'loading' : access?.inheritedFrom ? 'inherited' : !canSave ? 'viewer' : saving ? 'saving' : 'ready'
      }
      description={`${target.name} · ${target.hostName}`}
      teamName={roster?.name ?? t('native.sharing.sessionTeam', 'Session team')}
      owner={owner ?? { name: access?.owner?.subject ?? t('native.sharing.sessionOwner', 'Session owner'), email: '' }}
      inheritedName={access?.inheritedFrom?.name}
      teammates={teammates}
      visibility={visibility}
      grants={grants}
      error={error}
      canSave={canSave && !saving}
      onVisibility={setVisibility}
      onGrant={(id, permission) => setGrants((current) => ({ ...current, [id]: permission }))}
      onSave={() => void save()}
      onClose={() => {
        lifetime.current?.abort();
        onClose();
      }}
      onRetry={!loading && !roster ? () => setRevision((current) => current + 1) : undefined}
    />
  );
}
