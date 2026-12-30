import type { PoClientDevice } from '@agimon-ai/po-core/clientDevices';
import { t } from '@agimon-ai/po-core/native';
import { updateClientDeviceName } from '@agimon-ai/po-web-security/browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';

import { hostApiTransport, settingsTransportForHost } from '../services/apiTransport';
import { currentClientMetadata } from '../services/clientIdentity';
import { ClientDevicesView, type NativeDeviceRow } from './ClientDevicesView';

export function ClientDevices({ hostId, hostLabel }: { hostId?: string; hostLabel: string }) {
  const local = currentClientMetadata();
  const [name, setName] = useState(local.deviceName);
  const [devices, setDevices] = useState<PoClientDevice[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [renameError, setRenameError] = useState<string>();
  const [editing, setEditing] = useState<NativeDeviceRow>();
  const [renameName, setRenameName] = useState('');
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const request = useCallback(
    (path: string, init?: RequestInit) =>
      (hostId === undefined ? hostApiTransport : settingsTransportForHost(hostId))(path, init),
    [hostId],
  );
  const refresh = useCallback(async () => {
    const response = await request('/api/client-devices', { cache: 'no-store' });
    if (!response.ok) throw new Error(`Devices could not be loaded (${response.status}).`);
    const body = (await response.json()) as { devices: PoClientDevice[] };
    const own = body.devices.find((device) => device.deviceId === local.deviceId);
    if (own) {
      await updateClientDeviceName(own.deviceName, own.nameUpdatedAt);
      setName(currentClientMetadata().deviceName);
    }
    setDevices(body.devices);
    setStatus('ready');
  }, [request, local.deviceId]);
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
  async function save(deviceId: string, value: string, rename: boolean) {
    if (saving.current) return;
    saving.current = true;
    setPending(true);
    (rename ? setRenameError : setError)(undefined);
    try {
      const response = await request(`/api/client-devices/${encodeURIComponent(deviceId)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
        body: JSON.stringify({ deviceName: value }),
      });
      if (!response.ok)
        throw new Error(
          t('native.clientDevices.saveFailed', 'The name could not be saved. Your edit is still here. Try again.'),
        );
      const body = (await response.json()) as { device: PoClientDevice };
      if (body.device.deviceId === local.deviceId)
        await updateClientDeviceName(body.device.deviceName, body.device.nameUpdatedAt);
      await refresh();
      if (rename) setEditing(undefined);
    } catch (failure) {
      (rename ? setRenameError : setError)(failure instanceof Error ? failure.message : String(failure));
    } finally {
      saving.current = false;
      setPending(false);
    }
  }
  return (
    <ClientDevicesView
      hostLabel={hostLabel}
      deviceId={local.deviceId}
      defaultName={Platform.OS === 'ios' ? 'iPhone' : 'Android'}
      name={name}
      onNameChange={setName}
      devices={devices.map((device) => ({
        ...device,
        description: [
          device.clientKind === 'ios'
            ? 'iOS'
            : device.clientKind === 'android'
              ? 'Android'
              : device.clientKind === 'desktop'
                ? t('native.clientDevices.kind.desktop', 'Desktop')
                : t('native.clientDevices.kind.web', 'Web'),
          device.platform,
          device.browser,
          t('native.clientDevices.lastSeen', 'Last seen {time}', { time: new Date(device.lastSeen).toLocaleString() }),
        ]
          .filter(Boolean)
          .join(' · '),
      }))}
      status={status}
      error={error}
      pending={pending}
      editing={editing}
      renameName={renameName}
      renameError={renameError}
      onRename={(device) => {
        setEditing(device);
        setRenameName(device.deviceName);
        setRenameError(undefined);
      }}
      onRenameNameChange={setRenameName}
      onCancel={() => setEditing(undefined)}
      onSave={() => void save(local.deviceId, name, false)}
      onSaveRename={() => {
        if (editing) void save(editing.deviceId, renameName, true);
      }}
      onRetry={() => void load()}
    />
  );
}
