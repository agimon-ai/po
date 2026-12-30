import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  InfoStrip,
  LoadingState,
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { qualifyHostId, sessionsStore } from '@agimon-ai/po-web-dashboard/core';
import { useEffect, useRef, useState } from 'react';

import { readCoordination, seatImpact, seatLabel, writeReviewedRole } from '../app/orgChart';

export function CoordinatorSeatReviewSheet({
  hostId,
  hostName,
  workspaceId,
  workspaceName,
  sessionId,
  name,
  promote,
  refresh,
}: {
  hostId: string;
  hostName: string;
  workspaceId: string;
  workspaceName: string;
  sessionId: string;
  name: string;
  promote: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ReturnType<typeof seatImpact>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const action = promote
    ? t('native.orgChart.assignRole', 'Assign {name} as coordinator', { name })
    : t('native.orgChart.removeRole', 'Remove {name} as coordinator', { name });

  const check = async (submit: boolean) => {
    if (pending.current || (submit && !preview)) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError('');
    if (!submit) setPreview(undefined);
    try {
      const read = await readCoordination(hostId, signal);
      if (signal.aborted) return;
      const current = sessionsStore.state.byId[qualifyHostId(hostId, sessionId)];
      const summary = current?.summary;
      const validTarget =
        current?.canInteract === true &&
        summary?.workspaceId === qualifyHostId(hostId, workspaceId) &&
        (!promote ||
          (summary.parentSessionId === undefined &&
            summary.sessionProvenance === undefined &&
            summary.dormant !== true)) &&
        (promote || summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE);
      const fresh =
        read.coverage === 'live' && validTarget && summary
          ? seatImpact(read.coordination, workspaceId, sessionId, promote, summary.dormant === true)
          : undefined;
      if (!fresh || (submit && fresh.key !== preview?.key)) {
        setPreview(undefined);
        setError(
          t(
            'native.orgChart.roleChanged',
            'The seat changed or could not be verified. Refresh the preview before deciding.',
          ),
        );
        return;
      }
      if (!submit) {
        setPreview(fresh);
        return;
      }
      const response = await writeReviewedRole(
        hostId,
        workspaceId,
        sessionId,
        promote,
        fresh.expectedCoordinatorSessionIds,
        signal,
      );
      if (signal.aborted) return;
      refresh();
      if (response.ok) setOpen(false);
      else {
        setPreview(undefined);
        const body = await response.json().catch(() => undefined);
        if (!signal.aborted)
          setError(
            typeof body?.error === 'string'
              ? body.error
              : t(
                  'native.orgChart.roleRefused',
                  'The host refused the role change. Refresh the preview before trying again.',
                ),
          );
      }
    } catch {
      if (!signal.aborted) {
        setPreview(undefined);
        setError(
          t('native.orgChart.roleUnconfirmed', 'Could not verify the current seat. Refresh before trying again.'),
        );
      }
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        if (!busy) setOpen(next);
      }}
    >
      <Button
        size="card"
        variant="link"
        onPress={() => {
          setOpen(true);
          void check(false);
        }}
      >
        {action}
      </Button>
      <SheetContent snapPoints={['75%']}>
        <SheetHeader>
          <SheetTitle>{action}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <SheetDescription>
            {t('native.orgChart.roleContext', 'Verified impact preview: {workspaceName} · {hostName}', {
              workspaceName,
              hostName,
            })}
          </SheetDescription>
          {error && <InfoStrip message={error} />}
          {preview && (
            <>
              <SheetDescription>
                {t('native.orgChart.currentRoleSeat', 'Current seat: {seat}.', { seat: seatLabel(preview.seat) })}
              </SheetDescription>
              <SheetDescription>
                {promote
                  ? t('native.orgChart.promoteImpact', '{name} will reopen as coordinator.', { name })
                  : preview.dormant
                    ? t(
                        'native.orgChart.demoteDormantImpact',
                        'Only the saved role changes. {name} stays dormant. No replacement is assigned.',
                        { name },
                      )
                    : t(
                        'native.orgChart.demoteLiveImpact',
                        '{name} will reopen as a regular session. No replacement is assigned.',
                        { name },
                      )}
              </SheetDescription>
              {promote && 'name' in preview.seat && (
                <SheetDescription>
                  {preview.seat.status === 'dormant'
                    ? t('native.orgChart.replaceDormantImpact', '{name} loses the seat but stays dormant.', {
                        name: preview.seat.name,
                      })
                    : t('native.orgChart.replaceLiveImpact', '{name} will reopen as a regular session.', {
                        name: preview.seat.name,
                      })}
                </SheetDescription>
              )}
              <SheetDescription>
                {preview.downstream.length > 0
                  ? t('native.orgChart.roleDownstream', 'Visible workspaces reporting here: {names}.', {
                      names: preview.downstream.map(({ name, id }) => name ?? id).join(', '),
                    })
                  : t('native.orgChart.roleNoDownstream', 'No downstream workspaces reporting here are visible.')}
              </SheetDescription>
              <SheetDescription>
                {t(
                  'native.orgChart.roleNotPin',
                  'Changing a session role does not approve or clear a repository coordination pin.',
                )}
              </SheetDescription>
            </>
          )}
          {busy ? (
            <LoadingState label={t('native.orgChart.roleChecking', 'Checking coordinator seat')} />
          ) : preview ? (
            <Button size="card" variant="primary" onPress={() => void check(true)}>
              {action}
            </Button>
          ) : (
            <Button size="card" onPress={() => void check(false)}>
              {t('native.orgChart.roleRefresh', 'Refresh seat preview')}
            </Button>
          )}
          {!busy && (
            <SheetClose size="card" variant="ghost">
              {t('native.orgChart.dismiss', 'Not now')}
            </SheetClose>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
