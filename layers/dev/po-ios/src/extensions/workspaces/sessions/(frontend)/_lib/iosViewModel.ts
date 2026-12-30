import type { IosDeviceView, IosLifecycle } from '../../../../../types/iosUi';

export const downloadLinkNote = 'Links expire after 10 minutes. Anyone with the link can download.';

export type IosActivityNotice = { text: string; tone: 'info' | 'error' };
export type IosShareReason = 'remote-off' | 'changed' | 'missing' | 'unavailable';

export interface IosActivityViewProps {
  devices: {
    id: string;
    name: string;
    detail: string;
    canView: boolean;
    kind?: IosDeviceView['kind'];
    state?: IosDeviceView['state'];
    /** Distinguisher shown only when two rows in a group share a title. */
    identity?: string;
  }[];
  /** Tab shows the full inventory; card is the compact dock summary. */
  variant?: 'tab' | 'card';
  inventoryNote?: string;
  build?: { name: string; detail: string };
  details: { note: string; action: string; blocked: boolean };
  notice?: IosActivityNotice;
  footer?: string;
  busy?: 'download' | 'copy';
  canOpen?: boolean;
  onView: (id: string) => void;
  onOpenTab?: () => void;
  onDownload: () => void;
  onCopy?: () => void;
  onOpen: () => void;
}

/** Inventory is not permission to capture. Only an owned simulator lease can open. */
export function canViewDevice(device: IosDeviceView): boolean {
  return device.state === 'owned' && !!device.leaseId && device.kind === 'simulator' && device.capture === 'available';
}

const lifecycleLabels = (
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string,
): Record<IosLifecycle, string> => ({
  creating: t('ios.ui.settingUp', 'Setting up'),
  shutdown: t('ios.ui.notRunning', 'Not running'),
  booting: t('ios.ui.starting', 'Starting'),
  booted: t('ios.ui.running', 'Running'),
  shutting_down: t('ios.ui.stopping', 'Stopping'),
  erasing: t('ios.ui.resetting', 'Resetting'),
  unknown: t('ios.ui.statusUnknown', 'Status unknown'),
});

const ownershipLabels = (
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string,
): Record<IosDeviceView['state'], string> => ({
  owned: t('ios.ui.thisSessionText', 'This session'),
  'other-session': t('ios.ui.anotherSession', 'Another session'),
  available: t('ios.ui.free', 'Free'),
  disconnected: t('ios.ui.notConnected', 'Not connected'),
});

export function ownershipLabel(
  state: IosDeviceView['state'],
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match)),
): string {
  return ownershipLabels(t)[state];
}

export function ownershipTone(state: IosDeviceView['state']): 'ok' | 'info' | 'neutral' {
  if (state === 'owned') return 'ok';
  if (state === 'available') return 'info';
  return 'neutral';
}

/** A simulator leads with its model; the pool name moves to `deviceIdentity`. Phones keep the name the person gave them. */
export function deviceTitle(device: IosDeviceView): string {
  return device.kind === 'simulator' && device.model ? device.model : device.name;
}

/** The name under the title, only when the title is something else. */
export function deviceIdentity(device: IosDeviceView): string | undefined {
  return deviceTitle(device) === device.name ? undefined : device.name;
}

export interface DeviceLabel {
  title: string;
  distinguisher?: string;
}

/** Compute row titles and collision-only distinguishers within each device kind. */
export function deviceLabels(devices: readonly IosDeviceView[]): Map<string, DeviceLabel> {
  const result = new Map<string, DeviceLabel>();
  const buckets = new Map<string, IosDeviceView[]>();
  for (const device of devices) {
    const title = deviceTitle(device);
    const key = `${device.kind}:${title}`;
    const list = buckets.get(key);
    if (list) list.push(device);
    else buckets.set(key, [device]);
  }
  for (const group of buckets.values()) {
    if (group.length === 1) {
      const only = group[0]!;
      result.set(only.id, { title: deviceTitle(only) });
      continue;
    }
    const identities = group.map((device) => deviceIdentity(device));
    const distinctIdentities =
      identities.every((value): value is string => value !== undefined) && new Set(identities).size === group.length;
    for (let index = 0; index < group.length; index++) {
      const device = group[index]!;
      result.set(device.id, {
        title: deviceTitle(device),
        distinguisher: distinctIdentities ? identities[index] : device.id.slice(-6),
      });
    }
  }
  return result;
}

export function formatDeviceLabel(label: DeviceLabel): string {
  return label.distinguisher ? `${label.title} (${label.distinguisher})` : label.title;
}

/** Runtime and readable lifecycle. Ownership is shown in a StatusBadge; capture support is a permission, not row text. */
export function deviceDetail(
  device: IosDeviceView,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match)),
): string {
  if (device.kind === 'device' && (device.model || device.runtime))
    return [device.model, device.runtime].filter(Boolean).join(' · ');
  if (device.kind === 'simulator' && device.lifecycle)
    return [device.runtime, lifecycleLabels(t)[device.lifecycle]].filter(Boolean).join(' · ');
  return device.detail;
}

/** Counts of all devices; simulators say how many are free to lease. */
export function inventorySummary(
  devices: IosActivityViewProps['devices'],
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match)),
  variant: IosActivityViewProps['variant'] = 'tab',
): string {
  if (variant === 'card') {
    return t('ios.ui.ownedAvailable', '{owned} owned · {available} available', {
      owned: devices.filter((device) => device.state === 'owned').length,
      available: devices.filter((device) => device.state === 'available').length,
    });
  }
  const simulators = devices.filter((device) => device.kind === 'simulator');
  const phones = devices.filter((device) => device.kind === 'device');
  const free = simulators.filter((device) => device.state === 'available').length;
  const parts: string[] = [];
  if (simulators.length > 0) {
    parts.push(
      free === simulators.length
        ? free === 1
          ? t('ios.ui.simulatorFreeOne', '{count} simulator free', { count: free })
          : t('ios.ui.simulatorsFree', '{count} simulators free', { count: free })
        : simulators.length === 1
          ? t('ios.ui.simulatorAvailableOne', '{free} of {count} simulator free', { free, count: simulators.length })
          : t('ios.ui.simulatorsAvailable', '{free} of {count} simulators free', { free, count: simulators.length }),
    );
  }
  if (phones.length > 0) {
    parts.push(
      phones.length === 1
        ? t('ios.ui.phoneCountOne', '{count} iPhone', { count: phones.length })
        : t('ios.ui.phoneCountMany', '{count} iPhones', { count: phones.length }),
    );
  }
  return parts.join(' · ');
}

export function shareFailureNotice(
  reason: IosShareReason,
  canOpen: boolean,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match)),
): string {
  if (reason === 'missing') {
    return t('ios.ui.buildMissing', 'This build is no longer registered in this session. Ask Po to register it again.');
  }
  if (reason === 'changed') {
    return t('ios.ui.buildChanged', 'This build changed or can no longer be opened. Ask Po to register it again.');
  }
  const base =
    reason === 'remote-off'
      ? t(
          'ios.ui.remoteOffShare',
          'Remote access is off for this computer. Turn it on in Settings to share build links.',
        )
      : t('ios.ui.shareUnavailable', 'Po could not prepare a link on this computer.');
  return canOpen ? `${base} ${t('ios.ui.orOpenInPo', 'You can still open it in Po.')}` : base;
}

/** Po-owned pool status only. Provider errors remain verbatim. */
export function inventoryError(
  error: string | undefined,
  t: (key: string, fallback: string) => string,
): string | undefined {
  return error === 'The iOS pool is not running on this host.'
    ? t('ios.ui.poolNotRunning', 'The iOS pool is not running on this host.')
    : error === undefined
      ? undefined
      : t('ios.ui.inventoryUnavailable', 'iOS device inventory is unavailable.');
}

export function buildSize(size: number, locale: string): string {
  return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(size / 1024 / 1024)} MB`;
}
