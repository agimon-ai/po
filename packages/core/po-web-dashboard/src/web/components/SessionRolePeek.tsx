import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { useT } from '@agimon-ai/po-core/web';
import {
  ChevronDownIcon,
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTrigger,
  type AssistantKind,
} from '@agimon-ai/po-web-components';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';

import { defaultHostId, qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { sessionOrgSummary, type SessionOrgSummary } from '../lib/orgChartModel';
import { chartAddress, useCoordinationHosts } from '../stores/coordinationStore';
import { useActiveSessionMeta } from '../stores/sessionsStore';
import { OrganizationChartLink } from './OrganizationChartLink';

/** How fresh the peek's organization read is. */
export type HierarchyPeekStatus = 'loading' | 'live' | 'stale' | 'offline' | 'unavailable';

/**
 * An assistant's role, written as its name line: plain text with a small chevron, no pill. Clicking it
 * opens a Hierarchy Peek: who it reports to, what it coordinates, its decision boundary, and links out.
 * Props driven; the caller reads the organization only while the peek is open and passes the links it
 * can offer.
 */
export function SessionRolePeek({
  kind,
  summary,
  status = 'live',
  open,
  onOpenChange,
  canvasLink,
  profileLink,
  home = false,
  side = 'top',
  children,
}: {
  kind: AssistantKind;
  /** The host's Home coordinator; names the closed trigger before the organization is read. */
  home?: boolean;
  /** Replaces the peek body, so a caller can read the organization only while the peek is mounted. */
  children?: ReactNode;
  summary?: SessionOrgSummary;
  status?: HierarchyPeekStatus;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** An "Open in organization canvas" link, rendered as given. */
  canvasLink?: ReactNode;
  /** A "{profile} · Organization" link, rendered as given; absent when the assistant has no profile. */
  profileLink?: ReactNode;
  /** Where the peek opens; the composer sits at the bottom, so it opens upward by default. */
  side?: 'top' | 'bottom';
}) {
  const t = useT();
  const label = sessionRoleLabel(t, kind, summary, home);
  const popoverProps = {
    ...(open === undefined ? {} : { open }),
    ...(onOpenChange === undefined ? {} : { onOpenChange }),
  };
  return (
    <Popover {...popoverProps}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="session-role"
          data-kind={kind}
          aria-label={t('webDashboard.sessionKind.open', '{role}. Show hierarchy', { role: label })}
          className="group -mx-1 inline-flex max-w-full min-w-0 items-center gap-1 rounded-sm px-1 text-sm font-medium text-po-text transition-colors hover:text-po-hi focus-visible:ring-2 focus-visible:ring-po-green focus-visible:outline-none data-[state=open]:text-po-hi motion-reduce:transition-none pointer-coarse:min-h-11"
        >
          <span aria-hidden className="min-w-0 truncate">
            {label}
          </span>
          <ChevronDownIcon
            aria-hidden
            className="size-3.5 shrink-0 text-po-dim transition-transform group-hover:text-po-text group-data-[state=open]:rotate-180 motion-reduce:transition-none"
          />
        </button>
      </PopoverTrigger>
      <PopoverContent side={side} data-testid="hierarchy-peek" className="w-80">
        <PopoverHeader>
          <span className="truncate text-sm font-medium text-po-hi">
            {t('webDashboard.sessionKind.peekTitle', 'Hierarchy')}
          </span>
          <span className="shrink-0 text-xs text-po-dim">{label}</span>
        </PopoverHeader>
        {children ?? <HierarchyPeekBody summary={summary} status={status} />}
        {canvasLink || profileLink ? (
          <div className="flex flex-col border-t border-po-border-soft bg-po-deep py-1 text-sm [&>*]:flex [&>*]:min-h-11 [&>*]:items-center [&>*]:px-3 [&>*]:text-po-blue [&>*]:hover:bg-po-panel [&>*]:focus-visible:ring-2 [&>*]:focus-visible:ring-po-green [&>*]:focus-visible:outline-none">
            {canvasLink}
            {profileLink}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

type Translate = ReturnType<typeof useT>;

/** The role's words: Home coordinator, Coordinator, Coordinator assistant, or Assistant. */
function sessionRoleLabel(t: Translate, kind: AssistantKind, summary: SessionOrgSummary | undefined, home: boolean) {
  const role = summary?.role ?? (kind === 'coordinator' && home ? 'home-coordinator' : undefined);
  return role === 'home-coordinator'
    ? t('webDashboard.sessionKind.homeCoordinator', 'Home coordinator')
    : role === 'workspace-coordinator'
      ? summary?.upstream === undefined
        ? t('webDashboard.sessionKind.coordinator', 'Coordinator')
        : t('webDashboard.sessionKind.coordinatorAssistant', 'Coordinator assistant')
      : role === 'member-assistant' || kind === 'assistant'
        ? t('webDashboard.sessionKind.assistant', 'Assistant')
        : t('webDashboard.sessionKind.coordinator', 'Coordinator');
}

/**
 * The active session's role line. An assistant or coordinator in a workspace gets the peek trigger; anything
 * else gets the plain `fallback` text, so the composer's name line never changes shape.
 */
export function ActiveSessionRole({ fallback }: { fallback: ReactNode }) {
  const t = useT();
  const meta = useActiveSessionMeta();
  const summary = meta?.summary;
  // po-assistant-terminology: ignore - summary.bot is the Tier 5 wire field that marks an assistant session.
  const assistant = summary?.bot !== undefined;
  const coordinator = summary?.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
  const workspaceId = summary?.workspaceId;
  if (summary === undefined || workspaceId === undefined || (!assistant && !coordinator)) {
    return <span className="max-w-full truncate">{fallback}</span>;
  }
  const target = chartAddress(workspaceId, summary.id);
  const host = splitHostId(workspaceId)?.hostId;
  const profilePage = host !== undefined && host !== defaultHostId() ? qualifyHostId(host, 'profiles') : 'profiles';
  const profile = summary.profile;
  return (
    <SessionRolePeek
      kind={coordinator ? 'coordinator' : 'assistant'}
      canvasLink={
        <OrganizationChartLink search={{ ...target, view: 'canvas' }} data-testid="hierarchy-peek-canvas">
          {t('webDashboard.sessionKind.openCanvas', 'Open in organization canvas')}
        </OrganizationChartLink>
      }
      profileLink={
        assistant && profile?.name ? (
          <Link
            to="/page/$pageId"
            params={{ pageId: profilePage }}
            search={{ workspace: workspaceId, item: profile.name, tab: 'organization' }}
            data-testid="hierarchy-peek-profile-organization"
          >
            {t('webDashboard.orgChart.profileOrganization', '{profile} · Organization', {
              profile: profile.displayName || profile.name,
            })}
          </Link>
        ) : undefined
      }
    >
      {target.session === undefined ? null : (
        <LiveHierarchyPeek host={target.host} workspace={target.workspace} session={target.session} />
      )}
    </SessionRolePeek>
  );
}

/**
 * The peek's live body. It mounts only while the peek is open, so the host's organization is retained
 * for exactly that long and released when the peek closes.
 */
function LiveHierarchyPeek({ host, workspace, session }: { host: string; workspace: string; session: string }) {
  const hosts = useCoordinationHosts(undefined, host);
  const summary = sessionOrgSummary(hosts, workspace, session);
  const coverage = hosts[0]?.coverage;
  const status: HierarchyPeekStatus =
    coverage === 'loading' && summary === undefined
      ? 'loading'
      : summary === undefined
        ? 'unavailable'
        : coverage === 'stale' || coverage === 'offline'
          ? coverage
          : 'live';
  return <HierarchyPeekBody status={status} {...(summary === undefined ? {} : { summary })} />;
}

/** The peek's facts: who the session reports to, what it coordinates, and its decision boundary. */
export function HierarchyPeekBody({
  summary,
  status = 'live',
}: {
  summary?: SessionOrgSummary;
  status?: HierarchyPeekStatus;
}) {
  const t = useT();
  const upstream = summary?.upstream
    ? summary.upstream.home
      ? t('webDashboard.sessionKind.home', 'Home')
      : summary.upstream.label
    : undefined;
  const downstream = summary?.downstream;
  return (
    <div className="flex flex-col gap-2 px-3 py-2.5 text-sm">
      {status === 'loading' ? (
        <p role="status" data-testid="hierarchy-peek-loading" className="text-po-dim">
          {t('webDashboard.sessionKind.loading', 'Reading the organization…')}
        </p>
      ) : status === 'unavailable' || summary === undefined ? (
        <p data-testid="hierarchy-peek-empty" className="text-po-dim">
          {t('webDashboard.sessionKind.unavailable', 'This host has no organization to show yet.')}
        </p>
      ) : (
        <>
          {status === 'stale' || status === 'offline' ? (
            <p role="status" data-testid="hierarchy-peek-stale" className="text-xs text-po-yellow">
              {status === 'offline'
                ? t('webDashboard.sessionKind.offline', 'Host offline. Showing the last confirmed hierarchy.')
                : t('webDashboard.sessionKind.stale', 'Last confirmed hierarchy. It may have changed.')}
            </p>
          ) : null}
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
            <dt className="text-po-dim">{t('webDashboard.sessionKind.reportsTo', 'Reports to')}</dt>
            <dd data-testid="hierarchy-peek-upstream" className="truncate text-po-hi">
              {upstream ?? t('webDashboard.sessionKind.nobody', 'No one')}
              {summary.upstream?.paused ? (
                <span className="text-po-yellow">{t('webDashboard.sessionKind.paused', ' (paused)')}</span>
              ) : null}
            </dd>
            <dt className="text-po-dim">{t('webDashboard.sessionKind.coordinates', 'Coordinates')}</dt>
            <dd data-testid="hierarchy-peek-downstream" className="truncate text-po-hi">
              {downstream === undefined || downstream.count === 0
                ? t('webDashboard.sessionKind.noWorkspaces', 'No workspaces')
                : downstream.labels.join(', ')}
            </dd>
          </dl>
          {summary.decisionBoundaryPreview ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-xs text-po-dim">{t('webDashboard.sessionKind.boundary', 'Decision boundary')}</span>
              <span data-testid="hierarchy-peek-boundary" className="truncate text-po-text">
                {summary.decisionBoundaryPreview}
              </span>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
