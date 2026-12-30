import { t } from '@agimon-ai/po-core/native';
import type { Team, TeamClient } from '@agimon-ai/po-identity/team';
import {
  cloudTeamActivity,
  railSummaries,
  nodeTeamActivity,
  type TeamHostActivity,
  sessionsStore,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useRef, useState } from 'react';

import { TeamView } from '../screens/TeamView';
import { hostedTeam } from '../services/accountClient';
import { apiTransportForHost } from '../services/apiTransport';
import { isCloudHost } from '../services/cloudHosts';
import type { HostRuntimeState } from './hostRuntimes';
import type { SharingAccess } from './SessionSharingRoute';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const expiresOf = (iso: string): string =>
  new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

/**
 * Settings, Team: the phone's hosted Po Cloud team over po-identity's Team client. Every change reads the team
 * again. Leaving or deleting it hands back to `onLeft` with its issuer, so the phone can ask for another team.
 */
export function TeamRoute({
  onLeft,
  hostStates,
  onOpenSession,
}: {
  hostStates: readonly HostRuntimeState[];
  onOpenSession: (id: string, name: string) => void;
  onLeft: (issuer: string) => void;
}) {
  const hosted = useRef<{ issuer: string; client: TeamClient }>(undefined);
  const [team, setTeam] = useState<Team>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pending, setPending] = useState(false);

  const issuer = hosted.current?.issuer;
  const hosts = hostStates
    .filter(({ host, status }) => status === 'connected' && !isCloudHost(host))
    .map(({ host }) => ({ id: host.id, name: host.displayName || host.label }));
  const hostKey = JSON.stringify(hosts);
  const order = useStore(sessionsStore, (state) => state.order);
  const epochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const rail = useStore(railSummaries, (state) => state);
  const rooms = order.flatMap((id) => sessionsStore.state.byId[id]?.summary ?? []);
  const cloud =
    team && issuer && status === 'ready'
      ? hostStates.flatMap(({ host, status }) =>
          status === 'connected' &&
          isCloudHost(host) &&
          !host.computer &&
          host.person.issuer === issuer &&
          host.networkId === team.id
            ? cloudTeamActivity(host.id, host.displayName || host.label, rooms, rail, issuer, team.people)
            : [],
        )
      : [];
  const [activity, setActivity] = useState<TeamHostActivity[]>([]);
  useEffect(() => {
    setActivity([]);
    if (!issuer || !team || status !== 'ready') return;
    const controller = new AbortController();
    const summaries = order.flatMap((id) => sessionsStore.state.byId[id]?.summary ?? []);
    void nodeTeamActivity(
      JSON.parse(hostKey),
      summaries,
      { issuer, id: team.id },
      async (id, workspace, hostId, signal) => {
        const response = await apiTransportForHost(hostId)(
          `/api/workspaces/${encodeURIComponent(workspace)}/sessions/${encodeURIComponent(id)}/access`,
          { method: 'GET', signal },
        );
        if (!response.ok) throw new Error('Sharing unavailable');
        return (await response.json()) as SharingAccess;
      },
      controller.signal,
    ).then((rows) => {
      if (!controller.signal.aborted) setActivity(rows);
    });
    return () => controller.abort();
  }, [issuer, team, status, hostKey, order, epochs]);
  const load = useCallback(async () => {
    setStatus('loading');
    try {
      const found = hosted.current ?? (await hostedTeam());
      if (!found)
        throw new Error(t('native.teamRoute.noTeam', 'This phone is not in a Po Cloud team. Sign in from Account.'));
      hosted.current = found;
      setTeam(await found.client.read());
      setError(undefined);
      setStatus('ready');
    } catch (failure) {
      setError(messageOf(failure));
      setStatus('error');
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (run: (client: TeamClient, team: Team) => Promise<void>, done: string, left = false) => {
    const current = hosted.current;
    if (!current || !team || pending) return;
    setPending(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await run(current.client, team);
      if (left) return onLeft(current.issuer);
      setNotice(done);
      setTeam(await current.client.read());
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setPending(false);
    }
  };

  return (
    <TeamView
      activity={[...cloud, ...activity]}
      onOpenSession={onOpenSession}
      name={team?.name ?? ''}
      role={team?.role ?? 'member'}
      people={team?.people ?? []}
      invites={(team?.invites ?? []).map((invite) => ({ ...invite, expires: expiresOf(invite.expiresAt) }))}
      status={status}
      pending={pending}
      {...(error ? { error } : {})}
      {...(notice ? { notice } : {})}
      onRetry={() => void load()}
      onRename={(name) =>
        void act(
          (client, current) => client.rename(current, name),
          t('native.teamRoute.renamed', 'The team is now called {name}.', { name }),
        )
      }
      onLeave={() => void act((client, current) => client.leave(current), '', true)}
      onDelete={() => void act((client, current) => client.delete(current), '', true)}
      onRole={(person, role) =>
        void act(
          (client, current) => client.setRole(current, person.id, role),
          role === 'admin'
            ? t('native.teamRoute.nowAdmin', '{name} is now an admin.', { name: person.name })
            : t('native.teamRoute.nowMember', '{name} is now a member.', { name: person.name }),
        )
      }
      onRemove={(person) =>
        void act(
          (client, current) => client.remove(current, person.id),
          t('native.teamRoute.removed', '{name} no longer has access to {team}.', {
            name: person.name,
            team: team?.name ?? t('native.teamRoute.theTeam', 'the team'),
          }),
        )
      }
      onInvite={(email, role) =>
        void act(
          (client, current) => client.invite(current, email, role),
          t('native.teamRoute.invited', 'Invitation sent to {email}. It expires in 7 days.', { email }),
        )
      }
      onCancelInvite={(invite) =>
        void act(
          (client) => client.cancelInvite(invite.id),
          t('native.teamRoute.inviteCancelled', 'The invitation to {email} is cancelled.', { email: invite.email }),
        )
      }
    />
  );
}
