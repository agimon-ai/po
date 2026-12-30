import type { WorkspaceCoordination } from '@agimon-ai/po-core/apiContracts';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { useT } from '@agimon-ai/po-core/web';
import { Button, DialogBody, DialogDescription, DialogFooter, LoadingState } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import type { SessionSummary } from '../../types/hub';
import { coordinatorSeatText } from '../lib/orgChartModel';
import { chartAddress, refreshCoordination, useCoordinationHosts } from '../stores/coordinationStore';
import { sessionsStore } from '../stores/sessionsStore';

function roleImpact(
  coordination: WorkspaceCoordination | undefined,
  workspaceId: string,
  sessionId: string,
  summary: SessionSummary | undefined,
  promote: boolean,
  assistant: boolean | undefined,
) {
  const workspace = coordination?.workspaces.find(({ id }) => id === workspaceId);
  if (!coordination || !workspace?.available || !summary) return undefined;
  const seat = workspace.kind === 'session' ? coordination.homeSeat : workspace.seat;
  if (seat.status === 'not-visible') return undefined;
  const occupant = 'sessionId' in seat ? seat.sessionId : undefined;
  const incumbent = summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE;
  if (incumbent !== (occupant === sessionId)) return undefined;
  // Seat-only callers cannot change ordinary sessions or reapply an existing role.
  if (incumbent === promote && assistant === undefined) return undefined;
  // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
  const hasAssistant = summary.bot !== undefined;
  if (incumbent === promote && hasAssistant === assistant) return undefined;
  const dormant = summary.dormant === true;
  const downstream = coordination.workspaces.filter(
    ({ reporting }) => reporting.status === 'approved' && reporting.coordinatorWorkspaceId === workspaceId,
  );
  return {
    incumbent,
    occupant,
    seat,
    dormant,
    downstream,
    key: JSON.stringify([seat, hasAssistant, dormant, downstream.map(({ id, name }) => [id, name])]),
  };
}

export function CoordinatorRoleReview({
  sessionId,
  name,
  workspaceName,
  promote,
  assistant,
  write,
  close,
}: {
  sessionId: string;
  name: string;
  workspaceName: string;
  promote: boolean;
  assistant?: boolean;
  write: (expectedCoordinatorSessionIds: readonly string[]) => Promise<{ error: string } | undefined>;
  close: () => void;
}) {
  const t = useT();
  const meta = useStore(sessionsStore, (state) => state.byId[sessionId]);
  const workspaceId = meta?.summary.workspaceId;
  const address = workspaceId === undefined ? undefined : chartAddress(workspaceId, sessionId);
  const [host] = useCoordinationHosts([], address?.host ?? 'local');
  const impact =
    address?.session === undefined || host?.coverage !== 'live'
      ? undefined
      : roleImpact(host.coordination, address.workspace, address.session, meta?.summary, promote, assistant);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [reviewed, setReviewed] = useState(impact?.key);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [requiresRefresh, setRequiresRefresh] = useState(false);
  if (reviewed === undefined && impact !== undefined && !requiresRefresh) setReviewed(impact.key);
  const changed = impact !== undefined && reviewed !== undefined && impact.key !== reviewed;
  const action =
    assistant !== undefined
      ? promote
        ? t('webDashboard.coordinator.setCoordinator', 'Set role to Coordinator')
        : assistant
          ? t('webDashboard.coordinator.setAssistant', 'Set role to Assistant')
          : t('webDashboard.coordinator.setSession', 'Set role to Session')
      : promote
        ? t('webDashboard.coordinator.assign', 'Assign {name} as coordinator', { name })
        : t('webDashboard.coordinator.remove', 'Remove {name} as coordinator', { name });

  const submit = async () => {
    if (busy || changed || requiresRefresh || !impact || address?.session === undefined) return;
    setBusy(true);
    setError('');
    const read = await refreshCoordination(address.host);
    if (!mounted.current) return;
    const current = sessionsStore.state.byId[sessionId];
    const fresh =
      read?.coverage !== 'live'
        ? undefined
        : roleImpact(read.coordination, address.workspace, address.session, current?.summary, promote, assistant);
    if (
      !fresh ||
      fresh.key !== reviewed ||
      current?.summary.workspaceId !== workspaceId ||
      current.canInteract !== true
    ) {
      setError(
        t(
          'webDashboard.coordinator.impactChanged',
          'The verified impact changed or access is unavailable. Review the current seat before confirming again.',
        ),
      );
      setRequiresRefresh(true);
      setBusy(false);
      return;
    }
    const result = await write(fresh.occupant === undefined ? [] : [fresh.occupant]);
    if (result === undefined) {
      close();
      return;
    }
    setError(result.error);
    setRequiresRefresh(true);
    await refreshCoordination(address.host);
    setBusy(false);
  };

  return (
    <DialogBody>
      <DialogDescription>
        {t('webDashboard.coordinator.impactPreview', 'Verified impact preview for {workspace}', {
          workspace: workspaceName,
        })}
      </DialogDescription>
      {impact ? (
        <ul className="grid gap-2 break-words text-po-dim">
          <li>
            {impact.incumbent === promote
              ? t('webDashboard.coordinator.seatUnchanged', 'Current seat: {seat}. This seat will not change.', {
                  seat: coordinatorSeatText(impact.seat),
                })
              : promote
                ? t('webDashboard.coordinator.seatAssigned', 'Current seat: {seat}. {name} will take this seat.', {
                    seat: coordinatorSeatText(impact.seat),
                    name,
                  })
                : t('webDashboard.coordinator.seatUnassigned', 'Current seat: {seat}. This seat will be unassigned.', {
                    seat: coordinatorSeatText(impact.seat),
                  })}
          </li>
          <li>
            {promote
              ? impact.dormant
                ? t('webDashboard.coordinator.wakesAsCoordinator', '{name} will wake and reopen as coordinator.', {
                    name,
                  })
                : t('webDashboard.coordinator.reopensAsCoordinator', '{name} will reopen as coordinator.', { name })
              : impact.dormant
                ? t(
                    'webDashboard.coordinator.savedRoleOnly',
                    'Only {name}’s saved role changes. The session stays dormant.',
                    { name },
                  )
                : assistant
                  ? t('webDashboard.coordinator.reopensAsAssistant', '{name} will reopen as an Assistant.', { name })
                  : t('webDashboard.coordinator.reopensAsRegular', '{name} will reopen as a regular session.', {
                      name,
                    })}
          </li>
          <li>
            {promote || assistant
              ? t(
                  'webDashboard.coordinator.assistantEnabled',
                  'Assistant will be on for {name}. Existing wake settings are preserved.',
                  { name },
                )
              : t(
                  'webDashboard.coordinator.assistantDisabled',
                  'Assistant will be off for {name}. Scheduled Assistant wakes will stop.',
                  { name },
                )}
          </li>
          {promote && !impact.incumbent && 'name' in impact.seat ? (
            <li>
              {impact.seat.status === 'dormant'
                ? t(
                    'webDashboard.coordinator.replacedDormant',
                    '{name} becomes a regular session with Assistant off. It stays dormant.',
                    { name: impact.seat.name },
                  )
                : t(
                    'webDashboard.coordinator.replacedReopens',
                    '{name} becomes a regular session with Assistant off. It reopens to take the new role.',
                    { name: impact.seat.name },
                  )}
            </li>
          ) : null}
          <li>
            {impact.downstream.length
              ? t('webDashboard.coordinator.downstream', 'Visible workspaces reporting here: {workspaces}.', {
                  workspaces: impact.downstream.map(({ name, id }) => name ?? id).join(', '),
                })
              : t(
                  'webDashboard.coordinator.noDownstream',
                  'No downstream workspaces reporting here are visible to you.',
                )}
          </li>
        </ul>
      ) : busy || host?.busy ? (
        <LoadingState label={t('webDashboard.coordinator.checkingSeat', 'Checking coordinator seat')} />
      ) : (
        <p role="status">
          {t('webDashboard.coordinator.unverifiedSeat', 'The current coordinator seat could not be verified.')}
        </p>
      )}
      <p className="text-po-dim">
        {t(
          'webDashboard.coordinator.roleOnly',
          'Changing a session role does not approve or clear repository reporting.',
        )}
      </p>
      {error ? (
        <p role="status" className="text-po-yellow">
          {error}
        </p>
      ) : null}
      {changed || requiresRefresh ? (
        <Button
          disabled={busy || !impact}
          className="min-h-11"
          onClick={() => {
            if (!impact) return;
            setReviewed(impact.key);
            setRequiresRefresh(false);
            setError('');
          }}
        >
          {t('webDashboard.coordinator.reviewUpdated', 'Review updated impact')}
        </Button>
      ) : null}
      {!impact && address ? (
        <Button
          disabled={busy || host?.busy}
          className="min-h-11"
          onClick={() => void refreshCoordination(address.host)}
        >
          {t('webDashboard.coordinator.refreshSeat', 'Refresh seat')}
        </Button>
      ) : null}
      <DialogFooter className="flex-wrap">
        <Button variant="outline" className="min-h-11" disabled={busy} onClick={close}>
          {t('webDashboard.common.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          className="min-h-11"
          disabled={busy || !impact || changed || requiresRefresh}
          onClick={() => void submit()}
        >
          {action}
        </Button>
      </DialogFooter>
    </DialogBody>
  );
}
