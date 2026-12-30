import { useT } from '@agimon-ai/po-core/web';
import { Button, SectionLabel, Spinner } from '@agimon-ai/po-web-components';
import { deviceCategories } from '@agimon-ai/po-web-components/text';
import type { StepUpStatus } from '@agimon-ai/po-web-security/browser';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import type { TrustedDevicePlatform, TrustedDeviceView } from '../../../types/remoteAccess';
import { clearStepUp, remoteAccessStore, revokeTrustedNativeDevice } from '../_lib/remoteAccessStore';
import { RevokeDeviceMenu } from './RevokeDeviceMenu';

const PLATFORM_LABEL: Record<TrustedDevicePlatform, string> = { ios: 'iOS', android: 'Android' };

export interface TrustedDeviceListViewProps {
  devices: TrustedDeviceView[];
  busy?: boolean;
  /** The passkey gesture the last removal asked for, while it runs and after it ends short. */
  stepUp?: StepUpStatus | 'waiting';
  /** Revoking a trusted phone asks for a passkey step-up from a remote caller (P3). */
  onRevoke: (id: string) => Promise<void>;
  onDismissStepUp?: () => void;
}

/** Says why a removal did not happen, calmly: a cancelled gesture is a choice, not a failure. */
function StepUpNotice({
  status,
  onRetry,
  onDismiss,
}: {
  status: StepUpStatus | 'waiting';
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  const t = useT();
  if (status === 'verified') return null;
  if (status === 'waiting')
    return (
      <p role="status" data-testid="remote-step-up-waiting" className="flex items-center gap-2 text-sm text-po-dim">
        <Spinner />
        {t('remote.ui.stepUpWaiting', 'Confirm with your passkey to continue.')}
      </p>
    );
  const message = {
    cancelled: t('remote.ui.stepUpCancelled', 'Passkey check cancelled. Nothing was changed.'),
    failed: t('remote.ui.stepUpFailed', 'The passkey check did not finish. Nothing was changed.'),
    'no-passkey': t(
      'remote.ui.stepUpNoPasskey',
      'Removing a trusted phone from here needs a passkey. Add one at the computer running Po, then try again.',
    ),
    unsupported: t(
      'remote.ui.stepUpUnsupported',
      'This browser cannot use passkeys. Remove the phone from the computer running Po instead.',
    ),
  }[status];
  const retryable = status === 'cancelled' || status === 'failed';
  return (
    <div role="status" data-testid={`remote-step-up-${status}`} className="flex flex-col gap-1.5">
      <p className="text-sm text-po-dim">{message}</p>
      <span className="flex gap-2">
        {retryable && onRetry ? (
          <Button variant="outline" size="sm" data-testid="remote-step-up-retry" onClick={onRetry}>
            {t('remote.ui.tryAgain', 'Try again')}
          </Button>
        ) : null}
        {onDismiss ? (
          <Button variant="ghost" size="sm" data-testid="remote-step-up-dismiss" onClick={onDismiss}>
            {t('remote.ui.dismiss', 'Dismiss')}
          </Button>
        ) : null}
      </span>
    </div>
  );
}

/** Native devices that sign back in with their own key, each with the one way to take that back. */
export function TrustedDeviceListView({
  devices,
  busy = false,
  stepUp,
  onRevoke,
  onDismissStepUp,
}: TrustedDeviceListViewProps) {
  const t = useT();
  const { phones } = deviceCategories(undefined, t);
  const [lastId, setLastId] = useState<string>();
  if (devices.length === 0) return null;
  const revoke = (id: string): Promise<void> => {
    setLastId(id);
    return onRevoke(id);
  };

  return (
    <div className="flex w-full flex-col gap-1.5" data-testid="remote-trusted-devices">
      <SectionLabel>{phones.title}</SectionLabel>
      <p className="text-sm text-po-dim">{phones.impact}</p>
      {stepUp ? (
        <StepUpNotice
          status={stepUp}
          {...(lastId === undefined ? {} : { onRetry: () => void revoke(lastId) })}
          {...(onDismissStepUp ? { onDismiss: onDismissStepUp } : {})}
        />
      ) : null}
      {devices.map((device) => (
        <div
          key={device.id}
          data-testid={`remote-trusted-device-${device.id}`}
          className="flex items-center justify-between gap-3 rounded border border-po-border px-2.5 py-1.5"
        >
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-base font-semibold text-po-hi">
              {device.label}
              {device.self ? t('remote.ui.thisDevice', ' · this device') : ''}
            </span>
            <span className="truncate text-sm text-po-dim">
              {t('remote.ui.trustedSinceDate', '{platform} \u00b7 trusted since {date}', {
                platform: PLATFORM_LABEL[device.platform],
                date: device.createdAt.slice(0, 10),
              })}
            </span>
          </span>
          <RevokeDeviceMenu
            label={device.label}
            self={device.self}
            copy={{
              action: t('remote.ui.revokePhone', 'Revoke phone'),
              title: t('remote.ui.revokePhoneTitle', 'Revoke {device}?', { device: device.label }),
              warning: phones.impact,
              keep: t('remote.ui.keepAccess', 'Keep access'),
            }}
            busy={busy}
            testId={`remote-trusted-revoke-${device.id}`}
            onConfirm={() => revoke(device.id)}
          />
        </div>
      ))}
    </div>
  );
}

/** Reads the hub's trusted devices; revoking from a remote caller asks for a step-up first. */
export function TrustedDeviceList() {
  const state = useStore(remoteAccessStore);
  return (
    <TrustedDeviceListView
      devices={state.view?.trustedDevices ?? []}
      busy={state.busy}
      {...(state.stepUp ? { stepUp: state.stepUp } : {})}
      onRevoke={revokeTrustedNativeDevice}
      onDismissStepUp={clearStepUp}
    />
  );
}
