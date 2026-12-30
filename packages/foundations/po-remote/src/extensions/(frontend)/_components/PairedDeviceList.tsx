import { useT } from '@agimon-ai/po-core/web';
import { Badge, SectionLabel } from '@agimon-ai/po-web-components';
import { deviceCategories, remoteSessionLabel } from '@agimon-ai/po-web-components/text';
import { useStore } from '@tanstack/react-store';

import { remoteAccessStore, revokePairedDevice } from '../_lib/remoteAccessStore';
import type { RemoteRoute } from '../_lib/remoteApi';
import { RevokeDeviceMenu } from './RevokeDeviceMenu';

/** Every device currently holding a session, with the one way to take it back. */
export function PairedDeviceList({ route }: { route?: RemoteRoute }) {
  const t = useT();
  const state = useStore(remoteAccessStore);
  const devices = (route === 'relay' ? state.relayView : state.view)?.devices ?? [];
  const { sessions } = deviceCategories(undefined, t);
  const transport =
    route === 'relay'
      ? t('remote.ui.relayRoute', 'Relay')
      : route === 'tunnel'
        ? t('remote.ui.tunnelRoute', 'Tunnel')
        : undefined;
  if (devices.length === 0) return null;

  return (
    <div className="flex w-full flex-col gap-1.5">
      <SectionLabel>
        {sessions.title}
        {transport ? ' · ' + transport : ''}
      </SectionLabel>
      <p className="text-sm text-po-dim">{sessions.impact}</p>
      {devices.map((device) => (
        <div
          key={device.id}
          data-testid={`remote-device-${device.id}`}
          className="flex items-center justify-between gap-3 rounded border border-po-border px-2.5 py-1.5"
        >
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-base font-semibold text-po-hi">
              {device.label}
              {device.self ? t('remote.ui.thisDevice', ' · this device') : ''}
            </span>
            <Badge className="self-start">{remoteSessionLabel(device.trustKind, t)}</Badge>
          </span>
          <RevokeDeviceMenu
            label={device.label}
            self={device.self}
            busy={state.busy}
            copy={{
              action: t('remote.ui.endSession', 'End session'),
              title: t('remote.ui.endSessionTitle', 'End session for {device}?', { device: device.label }),
              warning: sessions.impact,
              keep: t('remote.ui.keepSession', 'Keep session'),
            }}
            testId={`remote-revoke-${device.id}`}
            onConfirm={() => revokePairedDevice(device.id, route)}
          />
        </div>
      ))}
    </div>
  );
}
