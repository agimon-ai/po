import type { HostStore } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { voice } from '../../../../../../generated/client';
import type { VoiceControlView } from '../../../../../types/apiRoutes';
import {
  validDevices,
  type BrowserVoiceOwnershipPayload,
  type VoiceOwnershipDevice,
  type VoiceTransferEnvelope,
} from '../../../../../types/voiceOwnership';
import { warnVoiceFrontend } from './voiceLogger';

export interface VoiceHandoff {
  devices: readonly VoiceOwnershipDevice[];
  selected?: VoiceOwnershipDevice;
  hasSelection?: boolean;
  select(device: VoiceOwnershipDevice): void;
  transfer?: VoiceTransferEnvelope;
  secondsLeft: number;
  pending: boolean;
  error?: string;
  move?: () => void;
  cancel?: () => void;
  moveNow?: () => void;
  sourceSessionId?: string;
  localDeviceId?: string;
  localDeviceLabel?: string;
  sourceLabel?: string;
  targetLabel?: string;
  muted?: boolean;
  mode?: VoiceTransferEnvelope['mode'];
}

type Catalog = NonNullable<VoiceControlView['catalog']>;

function matchDevice(devices: readonly VoiceOwnershipDevice[], selected?: VoiceOwnershipDevice) {
  return devices.find(
    (device) =>
      device.registrationId === selected?.registrationId &&
      device.logicalDeviceId === selected.logicalDeviceId &&
      device.registrationGeneration === selected.registrationGeneration &&
      device.deviceCatalogRevision === selected.deviceCatalogRevision,
  );
}

/** The displayed label is not an address. Bind both the session and endpoint to the source's catalog. */
export function moveRequest(catalog: Catalog, sessionId: string | null, selection?: VoiceOwnershipDevice) {
  const target = catalog.targets.find((row) => row.sessionId === sessionId);
  if (!target || !catalog.revision || !validDevices(catalog.devices)) return;
  const device = matchDevice(catalog.devices, selection);
  if (selection && !device) return;
  return {
    action: 'transfer',
    target: target.order,
    revision: catalog.revision,
    ...(device && {
      targetDeviceId: device.logicalDeviceId,
      registrationId: device.registrationId,
      deviceCatalogRevision: device.deviceCatalogRevision,
    }),
  };
}

export function transferControls(transfer: VoiceTransferEnvelope, localDeviceId: string | undefined, now: number) {
  const waiting = transfer.mode === 'dailyWork' && transfer.phase === 'waiting';
  const holding =
    transfer.mode === 'live' &&
    transfer.targetDeviceId === localDeviceId &&
    (transfer.phase === 'held' || transfer.phase === 'preparing');
  if (transfer.terminalOutcome || transfer.deadlineMs <= now || (!waiting && !holding)) return;
  return {
    cancel: { action: 'cancelTransfer', transferId: transfer.transferId },
    moveNow: waiting ? { action: 'moveNow', transferId: transfer.transferId } : undefined,
  };
}

// The source may have closed since the last frame. Session address lookup can throw synchronously.
async function request(api: typeof voice, source: string, body: { action: string; transferId?: string }) {
  const result = await api.session(source).control({ body });
  if (!result.ok) throw new Error(result.error);
  if (result.data.ownershipConflict) throw new Error('deviceUnavailable');
  return result.data;
}

export function useHandoffState(
  api: typeof voice,
  sessionId: string | null,
  frame: BrowserVoiceOwnershipPayload | undefined,
  selection: HostStore<VoiceOwnershipDevice | undefined>,
  localDeviceId: string | undefined,
  localDeviceLabel: string | undefined,
  live?: string,
): VoiceHandoff {
  const ownership = frame?.deviceId === localDeviceId ? frame : undefined;
  const route = ownership?.transfer;
  const transfer = route?.terminalOutcome === null ? route : undefined;
  const sourceSessionId = transfer?.sourceSessionId ?? live ?? ownership?.activeSessionId ?? undefined;
  const subscribe = useCallback(
    (listener: () => void) => {
      const subscription = selection.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    [selection],
  );
  const read = () => selection.store.state;
  const selectionState = useSyncExternalStore(subscribe, read, read);
  const [snapshot, setSnapshot] = useState<{ source: string; device: string; status: VoiceControlView }>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState<string>();
  // A Live transfer request can remain in flight while its held buffer is cancellable.
  const [pendingAction, setPendingAction] = useState<string>();
  const busy = useRef<{ action: string } | undefined>(undefined);
  const [now, setNow] = useState(Date.now);
  const deadline = transfer?.deadlineMs ?? 0;
  useEffect(() => {
    if (!deadline) return;
    let timer = setTimeout(tick, 0);
    function tick() {
      const time = Date.now();
      setNow(time);
      if (time < deadline) timer = setTimeout(tick, Math.min(1000, deadline - time));
    }
    return () => clearTimeout(timer);
  }, [deadline]);
  useEffect(() => {
    if (!sourceSessionId || !localDeviceId) {
      return;
    }
    let current = true;
    void request(api, sourceSessionId, { action: 'status' })
      .then((status) => {
        if (current) setSnapshot({ source: sourceSessionId, device: localDeviceId, status });
      })
      .catch((reason: unknown) => {
        if (current) {
          // Clear stale status so a closed or unreachable source no longer exposes handoff controls.
          setSnapshot(undefined);
          warnVoiceFrontend(
            'Voice handoff status check failed:',
            reason instanceof Error ? reason.name : typeof reason,
          );
        }
      });
    return () => {
      current = false;
    };
  }, [api, localDeviceId, sourceSessionId, sessionId, refresh, route?.terminalOutcome]);
  const status =
    snapshot && snapshot.source === sourceSessionId && snapshot.device === localDeviceId ? snapshot.status : undefined;
  const catalog = status?.catalog;
  const devices = validDevices(catalog?.devices) ? (catalog?.devices ?? []) : [];
  const selected = matchDevice(devices, selectionState);
  const move = catalog && !transfer && moveRequest(catalog, sessionId, selectionState);
  const controls = transfer && transferControls(transfer, localDeviceId, now);
  function action(body: { action: string; transferId?: string }) {
    return () => {
      if (!sourceSessionId || (transfer && Date.now() >= transfer.deadlineMs)) return;
      if (busy.current && !(busy.current.action === 'transfer' && transfer)) return;
      busy.current = body;
      setPendingAction(body.action);
      setError(undefined);
      void request(api, sourceSessionId, body)
        .then((status) => {
          if (busy.current !== body) return;
          if (status.error) throw new Error(status.error);
          selection.update((current) => (current === selectionState ? undefined : current));
        })
        .catch((reason: unknown) => {
          if (busy.current !== body) return;
          setError(reason instanceof Error ? reason.message : 'deviceUnavailable');
          setRefresh((value) => value + 1);
        })
        .finally(() => {
          if (busy.current !== body) return;
          busy.current = undefined;
          setPendingAction(undefined);
        });
    };
  }
  return {
    devices,
    selected,
    hasSelection: !!selectionState,
    sourceSessionId,
    localDeviceId,
    localDeviceLabel,
    muted: status?.muted,
    mode: transfer?.mode ?? (catalog ? (status?.mode === 'live' ? 'live' : 'dailyWork') : undefined),
    sourceLabel: catalog?.targets.find((row) => row.sessionId === sourceSessionId)?.label,
    targetLabel: catalog?.targets.find((row) => row.sessionId === (transfer?.targetSessionId ?? sessionId))?.label,
    select(device) {
      const verified = matchDevice(devices, device);
      if (!verified || busy.current || transfer) return;
      selection.update(() => verified);
      setError(undefined);
    },
    transfer: deadline > now ? transfer : undefined,
    secondsLeft: deadline ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0,
    pending: !!pendingAction && !(pendingAction === 'transfer' && transfer),
    error,
    move: move ? action(move) : undefined,
    cancel: controls && action(controls.cancel),
    moveNow: controls?.moveNow && action(controls.moveNow),
  };
}
