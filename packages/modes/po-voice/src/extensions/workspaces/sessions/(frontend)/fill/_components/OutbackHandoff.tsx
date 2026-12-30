import { useT } from '@agimon-ai/po-core/web';
import { AudioLinesIcon, Button, RadioGroup, RadioGroupCard } from '@agimon-ai/po-web-components';

import type { VoiceHandoff } from '../../_lib/voiceHandoff';

interface Props {
  children?: React.ReactNode;
  handoff: VoiceHandoff;
  source: string;
  destination: string;
  deviceName?: string;
  hostLabel?: string;
  moveDailyWorkHere?: () => void;
  routeLiveHere?: () => void;
  sessions?: readonly { id: string; name: string }[];
  sessionId?: string;
  openSession?: (id: string) => void;
}

export function OutbackHandoff({
  handoff,
  source,
  destination,
  deviceName,
  hostLabel,
  moveDailyWorkHere,
  routeLiveHere,
  sessions,
  sessionId,
  openSession,
  children,
}: Props) {
  const t = useT();
  const { devices, selected, pending, transfer, muted } = handoff;
  const target = devices.find(
    (d) =>
      d.registrationId === selected?.registrationId &&
      d.registrationGeneration === selected.registrationGeneration &&
      d.logicalDeviceId === selected.logicalDeviceId &&
      d.deviceCatalogRevision === selected.deviceCatalogRevision,
  );
  const owner = deviceName ? t('voice.outback.owner', '{source} on {device}', { source, device: deviceName }) : source;
  const moving = transfer?.terminalOutcome === null;
  const mode = handoff.mode === 'live' ? t('voice.ui.live', 'Live') : t('voice.outback.daily', 'Daily Work');
  return (
    <>
      <section
        aria-label={t('voice.outback.handoff', 'Voice handoff')}
        className="flex w-full max-w-sm flex-col gap-3 rounded-2xl border border-po-border bg-po-panel p-4 break-words"
      >
        <h2 className="flex items-center gap-2 text-base font-semibold">
          <AudioLinesIcon aria-hidden className="size-5 shrink-0 text-po-green" />
          {moving
            ? t('voice.outback.moving', 'Moving from {source} to {destination}', { source, destination })
            : muted
              ? t('voice.outback.muted', '{mode} muted in {source}', { mode, source })
              : t('voice.outback.move', 'Move voice to {destination}', { destination })}
        </h2>
        {moving ? (
          <OutbackProgress handoff={handoff} source={source} destination={destination} />
        ) : muted ? (
          <p>
            {t('voice.outback.browsing', 'Viewing {destination}. Switching sessions keeps voice in {owner}.', {
              destination,
              owner,
            })}
          </p>
        ) : (
          <>
            <p>{t('voice.outback.current', 'Voice is in {owner}.', { owner })}</p>
            {(devices.length > 1 || (devices.length === 1 && !target)) && (
              <>
                <h3 className="font-semibold">
                  {hostLabel
                    ? t('voice.outback.devicesOnHost', 'Authorized devices · {host} host', { host: hostLabel })
                    : t('voice.devices.authorizedDevices', 'Authorized devices')}
                </h3>
                <p className="text-po-dim">
                  {moveDailyWorkHere && routeLiveHere
                    ? t('voice.outback.online', 'Host online · Daily Work and Live available')
                    : t('voice.devices.connected', 'Host connected')}
                </p>
                <RadioGroup
                  aria-label={t('voice.devices.authorizedDevices', 'Authorized devices')}
                  disabled={pending}
                  value={target?.registrationId ?? ''}
                  onValueChange={(id) => {
                    const device = devices.find((d) => d.registrationId === id);
                    if (device) handoff.select(device);
                  }}
                >
                  {devices.map((device) => (
                    <RadioGroupCard
                      key={device.registrationId}
                      value={device.registrationId}
                      className="flex min-h-11 items-center justify-between gap-2 px-3"
                    >
                      <span className="font-medium">{device.label}</span>
                      <span>
                        {device === target
                          ? t('voice.outback.selected', 'Selected')
                          : device.logicalDeviceId === handoff.localDeviceId
                            ? t('voice.ui.thisDevice', 'This device')
                            : t('voice.outback.deviceOnline', 'Online')}
                      </span>
                    </RadioGroupCard>
                  ))}
                </RadioGroup>
              </>
            )}
            <div className="flex flex-col gap-2">
              {moveDailyWorkHere && (
                <Button
                  className="min-h-11"
                  variant="primary"
                  disabled={pending || !target}
                  onClick={moveDailyWorkHere}
                >
                  {target
                    ? t('voice.devices.moveDaily', 'Move Daily Work to {device}', { device: target.label })
                    : t('voice.devices.choose', 'Choose a device')}
                </Button>
              )}
              {routeLiveHere && (
                <Button
                  className="min-h-11"
                  variant={moveDailyWorkHere ? 'outline' : 'primary'}
                  disabled={pending || !target}
                  onClick={routeLiveHere}
                >
                  {target
                    ? t('voice.outback.route', 'Route Live to {device}', { device: target.label })
                    : t('voice.devices.choose', 'Choose a device')}
                </Button>
              )}
            </div>
          </>
        )}
        {children}
        {handoff.error && (
          <p role="alert">{t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.')}</p>
        )}
      </section>
      {muted && !moving && openSession && !!sessions?.length && (
        <nav aria-label={t('voice.outback.browse', 'Browse sessions')} className="flex flex-wrap gap-2">
          {sessions.map(({ id, name }) => (
            <Button
              key={id}
              className="min-h-11"
              aria-current={id === sessionId ? 'page' : undefined}
              variant={id === sessionId ? 'primary' : 'outline'}
              onClick={() => openSession(id)}
            >
              {name}
            </Button>
          ))}
        </nav>
      )}
    </>
  );
}

export function OutbackProgress({ handoff, source, destination }: Pick<Props, 'handoff' | 'source' | 'destination'>) {
  const t = useT();
  const { transfer, secondsLeft, pending, cancel, moveNow } = handoff;
  if (!transfer) return null;
  if (transfer.mode === 'live')
    return (
      <div className="flex flex-col gap-1 border-t border-po-border pt-3">
        <h3 className="font-semibold">
          {t('voice.outback.held', 'Live · {count} of 16 requests held', { count: transfer.heldCount })}
        </h3>
        <p>
          {transfer.heldBytes !== undefined &&
            t('voice.outback.bytes', '{used} of 64 KiB used.', { used: Math.ceil(transfer.heldBytes / 1024) })}{' '}
          {t(
            'voice.outback.resume',
            'Requests resume in {destination} when connected, or in {source} if the move fails.',
            { destination, source },
          )}
        </p>
        {cancel && (
          <Button className="min-h-11" disabled={pending || !secondsLeft} onClick={cancel}>
            {t('voice.outback.cancel', 'Cancel')}
          </Button>
        )}
      </div>
    );
  if (transfer.phase !== 'waiting') return <output>{t('voice.outback.preparing', 'Preparing Daily Work')}</output>;
  return (
    <div className="flex flex-col gap-1">
      <h3 className="font-semibold">{t('voice.outback.waiting', 'Daily Work · Waiting for the final reply')}</h3>
      <p>
        {t(
          'voice.outback.remaining',
          '{seconds} seconds left. If the reply isn’t ready, voice stays in {source}. Moving now skips the reply but keeps tools running.',
          { seconds: secondsLeft, source },
        )}
      </p>
      <div className="mt-2 flex justify-end gap-2">
        <Button className="min-h-11" disabled={pending || !cancel || !secondsLeft} onClick={cancel}>
          {t('voice.outback.cancel', 'Cancel')}
        </Button>
        <Button className="min-h-11" variant="primary" disabled={pending || !moveNow || !secondsLeft} onClick={moveNow}>
          {t('voice.outback.now', 'Move now')}
        </Button>
      </div>
    </div>
  );
}
