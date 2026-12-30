import { useT } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button, EmptyState, StatusBadge } from '@agimon-ai/po-web-components';

import { inventorySummary, ownershipLabel, ownershipTone, type IosActivityViewProps } from '../_lib/iosViewModel';

export function IosActivityView({
  devices,
  variant = 'tab',
  inventoryNote,
  build,
  details,
  notice,
  footer,
  busy,
  canOpen = false,
  onView,
  onOpenTab,
  onDownload,
  onCopy,
  onOpen,
}: IosActivityViewProps) {
  const t = useT();
  const tab = variant === 'tab';
  const groups = tab
    ? [
        {
          key: 'simulator',
          kind: 'simulator' as const,
          title: t('ios.ui.simulators', 'Simulators'),
          rows: devices.filter((device) => device.kind === 'simulator'),
        },
        {
          key: 'device',
          kind: 'device' as const,
          title: t('ios.ui.iphones', 'iPhones'),
          rows: devices.filter((device) => device.kind === 'device'),
        },
      ]
    : [{ key: 'owned', kind: 'owned' as const, title: '', rows: devices.filter((device) => device.state === 'owned') }];
  const shareDisabled = details.blocked || !!busy;
  return (
    <section
      aria-label={t('ios.ui.iOSActivity', 'iOS Activity')}
      className={
        tab
          ? 'flex min-h-0 min-w-0 flex-1 flex-col gap-6 overflow-y-auto px-6 py-4 text-base text-po-text'
          : 'flex min-w-0 flex-col gap-1 text-base text-po-text'
      }
    >
      {inventoryNote === undefined && devices.length === 0 ? (
        <EmptyState
          data-testid="ios-devices-empty"
          size="inline"
          title={t('ios.ui.noIOSDevicesFound', 'No iOS devices found')}
          description={t(
            'ios.ui.poStartsASimulatorWhenItNeeds',
            'Po starts a simulator when it needs to run your app. Simulators installed with Xcode on this host, and connected iPhones, appear here.',
          )}
        />
      ) : (
        <p className={tab ? 'text-sm text-po-dim' : 'px-1 text-sm text-po-dim'}>
          {inventoryNote ?? inventorySummary(devices, t, variant)}
        </p>
      )}
      {groups.map(
        ({ key, kind, title, rows }) =>
          rows.length > 0 && (
            <section key={key} className={tab ? 'space-y-3' : 'space-y-3 px-1'}>
              {title && <h2 className="text-lg font-semibold text-po-hi">{title}</h2>}
              {kind === 'device' && (
                <p className="text-sm text-po-dim">
                  {t('ios.ui.screenViewIsAvailableForSimulatorsOnly', 'Screen view is available for simulators only.')}
                </p>
              )}
              <ul className="divide-y divide-po-border">
                {rows.map((device) => {
                  const accessibleName = device.identity ? `${device.name} (${device.identity})` : device.name;
                  return (
                    <li key={device.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                      <div className="min-w-0 space-y-1 break-words">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-semibold">{device.name}</p>
                          {device.state && (
                            <StatusBadge tone={ownershipTone(device.state)}>
                              {ownershipLabel(device.state, t)}
                            </StatusBadge>
                          )}
                        </div>
                        <p className="text-sm text-po-dim">{device.detail}</p>
                        {device.identity && <p className="break-all text-sm text-po-dim">{device.identity}</p>}
                      </div>
                      {device.canView && (
                        <Button
                          size="sm"
                          aria-label={t('ios.ui.viewDeviceScreen', 'View screen: {name}', { name: accessibleName })}
                          onClick={() => onView(device.id)}
                        >
                          {t('ios.ui.viewScreen', 'View screen')}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ),
      )}
      {!tab && build && (
        <p className="truncate px-1 text-sm text-po-dim">
          {t('ios.ui.latestBuildSummary', 'Latest build: {name}', { name: build.name })}
        </p>
      )}
      {!tab && onOpenTab && (
        // The dock draws the card and heading; the body lines up with them as Git does.
        <Button size="sm" variant="link" className="h-auto self-start gap-1 px-1 text-po-green" onClick={onOpenTab}>
          {t('ios.ui.openIos', 'Open iOS')}
          <ArrowRightIcon aria-hidden className="size-3.5" />
        </Button>
      )}
      {tab && build && (
        <div className="space-y-3 border-t border-po-border pt-4">
          <div>
            <h3 className="font-semibold text-po-hi">{t('ios.ui.latestBuild', 'Latest build')}</h3>
            <p className="mt-2 break-all font-mono">{build.name}</p>
            <p className="text-sm text-po-dim">{build.detail}</p>
          </div>
          {details.blocked ? (
            <p className="text-sm text-po-dim">{details.note}</p>
          ) : (
            <p className="text-sm text-po-dim">
              {t(
                'ios.ui.linksExpireAfter10MinutesAnyoneWith',
                'Links expire after 10 minutes. Anyone with the link can download.',
              )}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={shareDisabled} loading={busy === 'download'} onClick={onDownload}>
              {busy === 'download' ? t('ios.ui.preparingLink', 'Preparing link') : details.action}
            </Button>
            {onCopy && (
              <Button size="sm" variant="outline" disabled={shareDisabled} loading={busy === 'copy'} onClick={onCopy}>
                {busy === 'copy'
                  ? t('ios.ui.preparingLink', 'Preparing link')
                  : t('ios.ui.copyDownloadLink', 'Copy download link')}
              </Button>
            )}
            {canOpen && (
              <Button size="sm" variant="link" onClick={onOpen}>
                {t('ios.ui.openInPo', 'Open in Po')}
              </Button>
            )}
          </div>
        </div>
      )}
      {tab && notice && (
        <p role="status" className={notice.tone === 'error' ? 'text-sm text-po-red' : 'text-sm text-po-blue'}>
          {notice.text}
        </p>
      )}
      {tab && footer && <p className="text-sm text-po-dim">{footer}</p>}
    </section>
  );
}
