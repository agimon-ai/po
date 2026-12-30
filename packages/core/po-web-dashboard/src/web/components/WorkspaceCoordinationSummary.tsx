import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Panel,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { qualifyHostId } from '../lib/hostIdentity';
import { reviveSession, setSessionRole } from '../lib/hubApi';
import { coordinatorSeatText, decisionBoundaryPreview, projectOrgChart } from '../lib/orgChartModel';
import {
  chartAddress,
  coordinationHostId,
  refreshCoordination,
  useCoordinationHosts,
} from '../stores/coordinationStore';
import { sessionsStore } from '../stores/sessionsStore';
import { CoordinatorRoleReview } from './CoordinatorRoleReview';
import { OrganizationChartLink } from './OrganizationChartLink';

export function WorkspaceCoordinationSummary({
  workspaceId,
  settings = false,
}: {
  workspaceId: string;
  settings?: boolean;
}) {
  const t = useT();
  const address = chartAddress(workspaceId);
  const hosts = useCoordinationHosts([], address.host);
  const host = projectOrgChart(hosts, address).hosts[0];
  const workspace = host?.workspaces.find(({ selected }) => selected);
  const review = host?.reviews.find(({ coordinatorWorkspaceId }) => coordinatorWorkspaceId === address.workspace);
  const seat = workspace?.seat;
  const occupant = seat && 'sessionId' in seat ? seat : undefined;
  const hostId = coordinationHostId(address.host);
  const sessionId =
    occupant === undefined
      ? undefined
      : hostId === undefined
        ? occupant.sessionId
        : qualifyHostId(hostId, occupant.sessionId);
  const canManageSeat = useStore(
    sessionsStore,
    (state) => sessionId !== undefined && state.byId[sessionId]?.canInteract === true,
  );
  const [manage, setManage] = useState<{ id: string; name: string }>();
  const [waking, setWaking] = useState(false);
  const [wakeError, setWakeError] = useState('');
  const wake = async (id: string) => {
    setWaking(true);
    setWakeError('');
    const result = await reviveSession(id);
    if ('error' in result) setWakeError(result.error);
    else await refreshCoordination(address.host);
    setWaking(false);
  };
  const boundary = decisionBoundaryPreview(workspace?.decisionBoundary);
  const details = (
    <>
      {workspace?.seat ? <p>Coordinator seat: {coordinatorSeatText(workspace.seat)}</p> : null}
      {!settings && ((host?.coverage === 'live' && canManageSeat && occupant && sessionId) || manage) ? (
        <div className="flex flex-wrap gap-2">
          <Dialog
            open={manage !== undefined}
            onOpenChange={(open) => {
              if (!open) setManage(undefined);
              else if (sessionId && occupant) setManage({ id: sessionId, name: occupant.name });
            }}
          >
            <DialogTrigger asChild>
              <Button className="min-h-11" disabled={host?.coverage !== 'live'}>
                Manage seat
              </Button>
            </DialogTrigger>
            {manage && host?.coverage !== 'denied' ? (
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Remove {manage.name} as coordinator</DialogTitle>
                </DialogHeader>
                <CoordinatorRoleReview
                  sessionId={manage.id}
                  name={manage.name}
                  workspaceName={workspace?.name ?? workspaceId}
                  promote={false}
                  close={() => setManage(undefined)}
                  write={async (expected) => {
                    const result = await setSessionRole(manage.id, false, expected);
                    return 'error' in result ? result : undefined;
                  }}
                />
              </DialogContent>
            ) : null}
          </Dialog>
          {host?.coverage === 'live' && canManageSeat && occupant?.status === 'dormant' && sessionId ? (
            <Button className="min-h-11" loading={waking} disabled={waking} onClick={() => void wake(sessionId)}>
              Wake {occupant.name}
            </Button>
          ) : null}
        </div>
      ) : null}
      {wakeError ? (
        <p role="status" className="text-po-red">
          {wakeError}
        </p>
      ) : null}
      {workspace?.reporting ? <p>{workspace.reporting}</p> : null}
      {workspace?.declarationError ? <p className="break-words text-po-yellow">{workspace.declarationError}</p> : null}
      {!workspace?.reporting ? (
        <p>
          {host?.coverage === 'loading' ? 'Checking reporting on this host…' : 'Reporting information is unavailable.'}
        </p>
      ) : null}
      {boundary ? (
        <p className="truncate" data-testid="workspace-boundary-preview" title={workspace?.decisionBoundary}>
          {t('webDashboard.orgChart.boundaryPreview', 'Decision boundary: {boundary}', { boundary })}
        </p>
      ) : null}
      {host?.coverage === 'stale' ? <p>Showing last confirmed reporting.</p> : null}
      {settings && review ? (
        <>
          <p className="break-words">
            {review.permittedActions.clear
              ? `Saved approval: ${review.pinnedMemberIds.join(', ') || 'no members'}`
              : 'No saved repository approval.'}
          </p>
          {!review.permittedActions.approve ? (
            <p>Approval is unavailable until the declaration resolves and all workspaces are available.</p>
          ) : null}
        </>
      ) : settings ? (
        <p>Only the host owner can approve or clear repository reporting.</p>
      ) : null}
      <OrganizationChartLink
        restoreFocus
        className="inline-flex min-h-11 items-center text-po-blue focus-visible:ring-2"
        search={
          settings && review
            ? { ...address, review: address.workspace, view: 'canvas' }
            : { ...address, view: 'canvas' }
        }
      >
        {settings && review
          ? `Review on ${host?.name}`
          : t('webDashboard.orgChart.viewInCanvas', 'View in organization canvas')}
      </OrganizationChartLink>
    </>
  );
  return settings ? (
    <Panel className="grid gap-2 p-4 text-po-dim">
      <h2 className="font-semibold text-po-hi">Coordination</h2>
      {details}
    </Panel>
  ) : (
    <div className="grid gap-1 text-po-dim">{details}</div>
  );
}
