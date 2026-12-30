import { useT } from '@agimon-ai/po-core/web';
import { Button, Dot, RadioGroup, RadioGroupCard } from '@agimon-ai/po-web-components';

import type { VoiceReceiptKind } from '../../../../../../types/voiceReceipt';
import type { VoiceHandoff } from '../../_lib/voiceHandoff';
import { VoiceReceipt } from './VoiceReceipt';

export interface VoiceOwnershipViewProps {
  receipt?: VoiceReceiptKind;
  state: { kind: 'conflict' | 'stale' | 'standby' | 'deviceLive'; ownerName?: string; deviceName?: string };
  takeOver?: () => void;
  retry?: () => void;
  mute?: () => void;
  end?: () => void;
  pending?: boolean;
  error?: string | null;
}

/** Approved ownership face, shared by the deterministic target and the activity card. */
export function VoiceOwnershipView(props: VoiceOwnershipViewProps) {
  return (
    <>
      <VoiceOwnershipViewBody {...props} />
      {props.receipt && props.state.kind === 'deviceLive' && <VoiceReceipt kind={props.receipt} />}
    </>
  );
}

function VoiceOwnershipViewBody({ state, takeOver, retry, mute, end, pending, error }: VoiceOwnershipViewProps) {
  const t = useT();
  const live = state.kind === 'deviceLive';
  const standby = state.kind === 'standby';
  const owner = state.ownerName ?? t('voice.ui.anotherDevice', 'another device');
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Dot tone={live ? 'cyan' : standby ? 'muted' : 'magenta'} />
        <span className="text-base font-semibold text-po-hi">
          {standby
            ? t('voice.ui.voiceIsOnStandby', 'Voice is on standby')
            : live
              ? t('voice.ui.liveOnThisDevice', 'Live on this device')
              : t('voice.ui.voiceOwner', 'Voice is active on {owner}', {
                  owner: owner ?? t('voice.ui.anotherDevice', 'another device'),
                })}
        </span>
      </div>
      <p className="text-sm leading-relaxed text-po-dim">
        {standby
          ? t(
              'voice.ui.anotherWindowOnThisDeviceIsUsingVoiceThisWindowIsNotListening',
              'Another window on this device is using voice. This window is not listening.',
            )
          : live
            ? t(
                'voice.ui.deviceMicrophoneLive',
                '{device} · Microphone live. Other devices can run their own Live conversations separately.',
                { device: state.deviceName ?? t('voice.ui.thisDevice', 'This device') },
              )
            : state.kind === 'stale'
              ? t(
                  'voice.ui.voiceMoved',
                  'Voice moved since you last checked. Take over from {owner} whenever you are ready.',
                  { owner: owner ?? t('voice.ui.anotherDevice', 'another device') },
                )
              : t(
                  'voice.ui.thisDeviceIsNotListeningYouCanMoveThisSessionSVoiceHereWheneverYouAreReady',
                  'This device is not listening. You can move this session’s voice here whenever you are ready.',
                )}
      </p>
      {(state.kind === 'conflict' || state.kind === 'stale') && takeOver ? (
        <div>
          <Button variant="secondary" disabled={pending} onClick={takeOver}>
            {t('voice.ui.takeOver', 'Take over')}
          </Button>
        </div>
      ) : live ? (
        <div className="flex gap-2">
          <Button variant="subtle" disabled={pending || !mute} onClick={mute}>
            {t('voice.ui.mute', 'Mute')}
          </Button>
          <Button variant="subtle" disabled={pending || !end} onClick={end}>
            {t('voice.ui.endLiveOnThisDevice', 'End Live on this device')}
          </Button>
        </div>
      ) : null}
      {live ? (
        <p className="text-sm text-po-dim">
          {t(
            'voice.ui.eachDeviceSLiveConversationIsBilledSeparately',
            'Each device’s Live conversation is billed separately.',
          )}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-po-red">
          {t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.')}
        </p>
      ) : null}
      {error && retry ? (
        <div>
          <Button variant="subtle" disabled={pending} onClick={retry}>
            {t('voice.ui.tryAgain', 'Try again')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function VoiceDeviceSelector({
  handoff,
  deviceName,
  hostLabel,
}: {
  handoff: VoiceHandoff;
  deviceName?: string;
  hostLabel?: string;
}) {
  const t = useT();
  const { devices, selected: target, pending, move } = handoff;
  const device = deviceName ?? t('voice.ui.thisDevice', 'This device');
  const live = handoff.mode === 'live';
  return (
    <>
      <h2 className="text-base font-semibold text-po-hi">
        {live
          ? t('voice.devices.liveOn', 'Live on {device}', { device })
          : t('voice.devices.dailyOn', 'Daily Work on {device}', { device })}
      </h2>
      <p>
        {[
          handoff.sourceLabel,
          hostLabel
            ? t('voice.devices.connectedHost', '{host} host connected', { host: hostLabel })
            : t('voice.devices.connected', 'Host connected'),
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      <RadioGroup
        aria-label={t('voice.devices.authorizedDevices', 'Authorized devices')}
        value={target?.registrationId ?? ''}
        onValueChange={(id) => {
          const endpoint = devices.find((entry) => entry.registrationId === id);
          if (endpoint) handoff.select(endpoint);
        }}
        disabled={pending}
        className="grid gap-2"
      >
        {devices.map((entry) => (
          <RadioGroupCard
            key={entry.registrationId}
            value={entry.registrationId}
            className="flex items-center justify-between gap-2 p-3"
          >
            <span className="font-medium text-po-hi">{entry.label}</span>
            <span>{t('voice.devices.authorized', 'Authorized')}</span>
          </RadioGroupCard>
        ))}
      </RadioGroup>
      {target && !move ? (
        <p className="text-po-dim">{t('voice.devices.destination', 'Open a different session to move Voice.')}</p>
      ) : (
        <Button variant="primary" disabled={pending || !target || !move} onClick={move}>
          {!target
            ? t('voice.devices.choose', 'Choose a device')
            : live
              ? t('voice.devices.moveLive', 'Move Live to {device}', { device: target.label })
              : t('voice.devices.moveDaily', 'Move Daily Work to {device}', { device: target.label })}
        </Button>
      )}
    </>
  );
}
