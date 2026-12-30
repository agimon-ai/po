import { PO_CLOUD_HOST_ID, currentLocale, useT } from '@agimon-ai/po-core/web';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { useCallback, useEffect, useState } from 'react';

import { TEAM_ROUTE, useDashboardRoute } from '../../lib/dashboardRoute';
import { pairedHosts } from '../../lib/pairedHosts';
import { nodeTeamActivity, type TeamHostActivity } from '../../lib/sessionRailModel';
import { requestSharing } from '../../lib/sessionSharing';
import { accountStore } from '../../stores/accountStore';
import { cloudTeamActivity, railSummaries } from '../../stores/railSummaryStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { type PoTeam, type PoTeamClient, teamStore } from '../../stores/teamStore';
import { type TeamSection, TeamView } from './TeamView';

const sectionOf = (value: string | undefined): TeamSection =>
  value === 'members' || value === 'invitations' ? value : 'overview';
const hrefOf = (section: TeamSection): string => (section === 'overview' ? TEAM_ROUTE : `${TEAM_ROUTE}/${section}`);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
// English keeps the browser's own region; a chosen language formats in that language.
const expiresOf = (iso: string): string => {
  const locale = currentLocale();
  return new Date(iso).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
  });
};

/**
 * The Team pages over the host's Po Cloud Team client. Every change reads the team again, so what shows is what
 * Po Cloud now holds. Leaving or deleting the team reloads the app, whose host then asks for another team.
 */
export function TeamPage() {
  const t = useT();
  const client = useStore(teamStore, (state) => state.client);
  const route = useDashboardRoute();
  const navigate = useNavigate();
  const section = sectionOf(route.section);
  const [team, setTeam] = useState<PoTeam>();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pending, setPending] = useState(false);

  const account = useStore(accountStore, (state) => state.account);
  const issuer = account?.signedIn && account.org === team?.id && section === 'members' ? account.issuer : undefined;
  const hosts = pairedHosts()
    .filter(({ host }) => host.origin === issuer)
    .map(({ host, grant }) => ({ id: grant.hostId, name: host.label }));
  const hostKey = JSON.stringify(hosts);
  const order = useStore(sessionsStore, (state) => state.order);
  const epochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const rail = useStore(railSummaries, (state) => state);
  const rooms = order.flatMap((id) => sessionsStore.state.byId[id]?.summary ?? []);
  const cloud =
    team && issuer && status === 'ready'
      ? cloudTeamActivity(PO_CLOUD_HOST_ID, team.name, rooms, rail, issuer, team.people)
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
      (id, workspace, _host, signal) => requestSharing(id, workspace, undefined, signal),
      controller.signal,
    ).then((rows) => {
      if (!controller.signal.aborted) setActivity(rows);
    });
    return () => controller.abort();
  }, [issuer, team, status, hostKey, order, epochs]);
  const load = useCallback(async () => {
    if (!client) return;
    setStatus('loading');
    try {
      setTeam(await client.read());
      setError(undefined);
      setStatus('ready');
    } catch (failure) {
      setError(messageOf(failure));
      setStatus('error');
    }
  }, [client]);
  useEffect(() => {
    if (client) void load();
    // A Po without a Po Cloud team has no Team pages.
    else void navigate({ to: '/', replace: true });
  }, [client, load, navigate]);

  const act = async (run: (client: PoTeamClient, team: PoTeam) => Promise<void>, done: string, after?: () => void) => {
    if (!client || !team || pending) return;
    setPending(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await run(client, team);
      if (after) return after();
      setNotice(done);
      setTeam(await client.read());
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setPending(false);
    }
  };
  const restart = () => window.location.assign('/');

  if (!client) return null;
  return (
    <TeamView
      activity={[...cloud, ...activity]}
      onOpenSession={(sessionId) => void navigate({ to: '/session/$sessionId', params: { sessionId } })}
      section={section}
      href={hrefOf}
      onSection={(next) => void navigate({ to: hrefOf(next) })}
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
          (cloud, current) => cloud.rename(current, name),
          t('webDashboard.team.renamed', 'The team is now called {name}.', { name }),
        )
      }
      onLeave={() => void act((cloud, current) => cloud.leave(current), '', restart)}
      onDelete={() => void act((cloud, current) => cloud.delete(current), '', restart)}
      onRole={(person, role) =>
        void act(
          (cloud, current) => cloud.setRole(current, person.id, role),
          role === 'admin'
            ? t('webDashboard.team.nowAdmin', '{name} is now an admin.', { name: person.name })
            : t('webDashboard.team.nowMember', '{name} is now a member.', { name: person.name }),
        )
      }
      onRemove={(person) =>
        void act(
          (cloud, current) => cloud.remove(current, person.id),
          t('webDashboard.team.removed', '{name} no longer has access to {team}.', {
            name: person.name,
            team: team?.name ?? t('webDashboard.team.theTeam', 'the team'),
          }),
        )
      }
      onInvite={(email, role) =>
        void act(
          (cloud, current) => cloud.invite(current, email, role),
          t('webDashboard.team.invited', 'Invitation sent to {email}. It expires in 7 days.', { email }),
        )
      }
      onCancelInvite={(invite) =>
        void act(
          (cloud) => cloud.cancelInvite(invite.id),
          t('webDashboard.team.inviteCancelled', 'The invitation to {email} is cancelled.', { email: invite.email }),
        )
      }
    />
  );
}
