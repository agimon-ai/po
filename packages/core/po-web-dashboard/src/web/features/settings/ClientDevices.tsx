import type { PoClientDevice } from '@agimon-ai/po-core/clientDevices';
import { deviceLabelFor, poClientMetadataFrom } from '@agimon-ai/po-core/clientMetadata';
import { currentLocale, useT } from '@agimon-ai/po-core/web';
import { browserTransport, clientMetadata, updateClientDeviceName } from '@agimon-ai/po-web-security/browser';
import { useCallback, useEffect, useState } from 'react';

import { ClientDevicesView, type ClientDeviceRow } from './ClientDevicesView';

const request = (path: string, init?: RequestInit): Promise<Response> => browserTransport.fetch(path, init);

/** Devices unseen for longer fold under a toggle; this device always shows. */
const RECENT_MS = 3 * 24 * 60 * 60 * 1000;
export interface ClientDevicesProps {
  hostLabel?: string;
  isSignedInWorkerOrigin?: boolean;
  request?: (path: string, init?: RequestInit) => Promise<Response>;
}

/** Uses the admitted browser transport, including sealed and hosted capabilities. */
export function ClientDevices({
  hostLabel: suppliedHostLabel,
  request: send = request,
  isSignedInWorkerOrigin = false,
}: ClientDevicesProps) {
  const t = useT();
  const hostLabel = suppliedHostLabel ?? t('webDashboard.settings.devices.defaultHost', 'this Po host');
  const parsed = poClientMetadataFrom({ header: clientMetadata() });
  const local = parsed.status === 'ok' ? parsed.metadata : undefined;
  const [devices, setDevices] = useState<PoClientDevice[]>([]);
  const [name, setName] = useState(local?.deviceName ?? '');
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [renameError, setRenameError] = useState<string>();
  const [editing, setEditing] = useState<ClientDeviceRow>();
  const [renameName, setRenameName] = useState('');
  const [pending, setPending] = useState(false);
  const refresh = useCallback(async () => {
    const response = await send('/api/client-devices', { cache: 'no-store' });
    if (!response.ok)
      throw new Error(
        t('webDashboard.settings.devices.loadError', 'Devices could not be loaded ({status}).', {
          status: response.status,
        }),
      );
    const body = (await response.json()) as { devices: PoClientDevice[] };
    const own = body.devices.find((device) => device.deviceId === local?.deviceId);
    if (own) {
      await updateClientDeviceName(own.deviceName, own.nameUpdatedAt);
      setName(own.deviceName);
    }
    setDevices(body.devices);
    setStatus('ready');
  }, [send, local?.deviceId, t]);
  const load = useCallback(async () => {
    setStatus('loading');
    setError(undefined);
    try {
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setStatus('error');
    }
  }, [refresh]);
  useEffect(() => {
    void load();
  }, [load]);

  async function save(deviceId: string, value: string, rename: boolean): Promise<void> {
    if (pending) return;
    setPending(true);
    (rename ? setRenameError : setError)(undefined);
    try {
      const response = await send(`/api/client-devices/${encodeURIComponent(deviceId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
        body: JSON.stringify({ deviceName: value }),
      });
      if (!response.ok)
        throw new Error(
          t(
            'webDashboard.settings.devices.saveError',
            'The name could not be saved. Your edit is still here. Try again.',
          ),
        );
      const body = (await response.json()) as { device: PoClientDevice };
      if (body.device.deviceId === local?.deviceId)
        await updateClientDeviceName(body.device.deviceName, body.device.nameUpdatedAt);
      await refresh();
      if (rename) setEditing(undefined);
    } catch (failure) {
      (rename ? setRenameError : setError)(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPending(false);
    }
  }
  // The registry keeps observation order, oldest first; show the most recently seen first.
  const rows = devices
    .toSorted((a, b) => b.lastSeen - a.lastSeen)
    .map((device) => ({
      recent: device.deviceId === local?.deviceId || Date.now() - device.lastSeen < RECENT_MS,
      row: {
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        description: [
          device.clientKind === 'web'
            ? t('webDashboard.settings.devices.kind.web', 'Web')
            : device.clientKind === 'desktop'
              ? t('webDashboard.settings.devices.kind.desktop', 'Desktop')
              : device.clientKind === 'ios'
                ? t('webDashboard.settings.devices.kind.ios', 'iOS')
                : t('webDashboard.settings.devices.kind.android', 'Android'),
          device.platform,
          device.browser,
          t('webDashboard.settings.devices.lastSeen', 'Last seen {time}', {
            time: new Date(device.lastSeen).toLocaleString(currentLocale()),
          }),
        ]
          .filter(Boolean)
          .join(' · '),
      } satisfies ClientDeviceRow,
    }));
  return (
    <ClientDevicesView
      hostLabel={hostLabel}
      isSignedInWorkerOrigin={isSignedInWorkerOrigin}
      deviceId={local?.deviceId}
      defaultName={deviceLabelFor(navigator.userAgent)}
      name={name}
      onNameChange={setName}
      devices={rows.filter((entry) => entry.recent).map((entry) => entry.row)}
      olderDevices={rows.filter((entry) => !entry.recent).map((entry) => entry.row)}
      status={status}
      editing={editing}
      renameName={renameName}
      onRenameNameChange={setRenameName}
      onRename={(device) => {
        setEditing(device);
        setRenameName(device.deviceName);
        setRenameError(undefined);
      }}
      onCancel={() => setEditing(undefined)}
      onSave={() => {
        if (local) void save(local.deviceId, name, false);
      }}
      onSaveRename={() => {
        if (editing) void save(editing.deviceId, renameName, true);
      }}
      pending={pending}
      error={error}
      renameError={renameError}
      onRetry={() => {
        void load();
      }}
    />
  );
}
