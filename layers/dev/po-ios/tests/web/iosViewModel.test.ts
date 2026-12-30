import { describe, expect, it } from 'vitest';

import {
  buildSize,
  deviceDetail,
  deviceIdentity,
  deviceLabels,
  deviceTitle,
  formatDeviceLabel,
  inventoryError,
  inventorySummary,
  ownershipLabel,
  ownershipTone,
  shareFailureNotice,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosViewModel';
import type { IosDeviceView } from '../../src/types/iosUi';

const simulator: IosDeviceView = {
  id: 'sim',
  name: 'po-pool-2abe9e54',
  kind: 'simulator',
  detail: 'shutdown',
  model: 'iPhone 16 Pro',
  runtime: 'iOS 18.5',
  lifecycle: 'shutdown',
  state: 'available',
  capture: 'available',
};
const phone: IosDeviceView = {
  id: 'phone',
  name: 'Tess’s iPhone',
  kind: 'device',
  detail: 'iPhone 11 Pro Max · 26.5',
  model: 'iPhone 11 Pro Max',
  runtime: 'iOS 26.5',
  state: 'disconnected',
  capture: 'unsupported',
};

describe('iOS device rows', () => {
  it('leads a simulator with its model and keeps runtime and lifecycle in detail', () => {
    expect(deviceTitle(simulator)).toBe('iPhone 16 Pro');
    expect(deviceIdentity(simulator)).toBe('po-pool-2abe9e54');
    expect(deviceDetail(simulator)).toBe('iOS 18.5 · Not running');
    expect(ownershipLabel(simulator.state)).toBe('Free');
    expect(ownershipTone(simulator.state)).toBe('info');
  });

  it('words every lifecycle and ownership readably without duplicating ownership in detail', () => {
    const rows = (['creating', 'booting', 'booted', 'shutting_down', 'erasing', 'unknown'] as const).map((lifecycle) =>
      deviceDetail({ ...simulator, lifecycle, state: 'owned' }),
    );
    expect(rows).toEqual([
      'iOS 18.5 · Setting up',
      'iOS 18.5 · Starting',
      'iOS 18.5 · Running',
      'iOS 18.5 · Stopping',
      'iOS 18.5 · Resetting',
      'iOS 18.5 · Status unknown',
    ]);
    expect(ownershipLabel('owned')).toBe('This session');
    expect(ownershipTone('owned')).toBe('ok');
    expect(ownershipLabel('other-session')).toBe('Another session');
    expect(ownershipTone('other-session')).toBe('neutral');
    expect(ownershipLabel('disconnected')).toBe('Not connected');
    expect(ownershipTone('disconnected')).toBe('neutral');
  });

  it('keeps a phone name, drops ownership from detail, and drops the capture note', () => {
    expect(deviceTitle(phone)).toBe('Tess’s iPhone');
    expect(deviceIdentity(phone)).toBeUndefined();
    expect(deviceDetail(phone)).toBe('iPhone 11 Pro Max · iOS 26.5');
    expect(deviceDetail({ ...phone, state: 'available' })).not.toContain('capture');
  });

  it('falls back to the raw detail and name when an older payload has no metadata', () => {
    const { model: _model, runtime: _runtime, lifecycle: _lifecycle, ...legacy } = simulator;
    expect(deviceTitle(legacy)).toBe('po-pool-2abe9e54');
    expect(deviceIdentity(legacy)).toBeUndefined();
    expect(deviceDetail(legacy)).toBe('shutdown');
  });

  it('computes collision-only distinguishers with identity or id-tail fallback', () => {
    const unique = deviceLabels([simulator, phone]);
    expect(unique.get(simulator.id)).toEqual({ title: 'iPhone 16 Pro' });
    expect(unique.get(phone.id)).toEqual({ title: 'Tess’s iPhone' });

    const distinctIdentity = deviceLabels([
      { ...simulator, id: 'sim-aaaa1111', name: 'po-pool-a1b2' },
      { ...simulator, id: 'sim-bbbb2222', name: 'po-pool-g7h8' },
    ]);
    expect(distinctIdentity.get('sim-aaaa1111')).toEqual({ title: 'iPhone 16 Pro', distinguisher: 'po-pool-a1b2' });
    expect(distinctIdentity.get('sim-bbbb2222')).toEqual({ title: 'iPhone 16 Pro', distinguisher: 'po-pool-g7h8' });

    const missingIdentity = deviceLabels([
      { ...simulator, id: 'udid-0000-3F9A21', name: 'iPhone 16 Pro' },
      { ...simulator, id: 'udid-0000-B07C5E', name: 'iPhone 16 Pro' },
    ]);
    expect(formatDeviceLabel(missingIdentity.get('udid-0000-3F9A21')!)).toBe('iPhone 16 Pro (3F9A21)');
    expect(formatDeviceLabel(missingIdentity.get('udid-0000-B07C5E')!)).toBe('iPhone 16 Pro (B07C5E)');

    const equalIdentity = deviceLabels([
      { ...simulator, id: 'udid-0000-111111', name: 'same-pool-name' },
      { ...simulator, id: 'udid-0000-222222', name: 'same-pool-name' },
    ]);
    expect(equalIdentity.get('udid-0000-111111')).toEqual({ title: 'iPhone 16 Pro', distinguisher: '111111' });
    expect(equalIdentity.get('udid-0000-222222')).toEqual({ title: 'iPhone 16 Pro', distinguisher: '222222' });
  });

  it('uses plural keys for iPhones in inventorySummary', () => {
    const seenKeys: string[] = [];
    const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => {
      seenKeys.push(key);
      return fallback.replace(/\{(\w+)\}/g, (match, k: string) => String(vars?.[k] ?? match));
    };
    const p = {
      id: 'p1',
      name: 'Phone',
      detail: '',
      canView: false,
      kind: 'device' as const,
      state: 'available' as const,
    };
    expect(inventorySummary([p], t)).toBe('1 iPhone');
    expect(seenKeys).toContain('ios.ui.phoneCountOne');
    expect(inventorySummary([p, { ...p, id: 'p2' }], t)).toBe('2 iPhones');
    expect(seenKeys).toContain('ios.ui.phoneCountMany');
  });

  it('maps share failure reasons and appends Open in Po only when canOpen', () => {
    expect(shareFailureNotice('missing', true)).toContain('Ask Po to register it again');
    expect(shareFailureNotice('missing', true)).not.toContain('open it in Po');
    expect(shareFailureNotice('changed', true)).toContain('changed or can no longer be opened');
    expect(shareFailureNotice('changed', true)).not.toContain('open it in Po');
    expect(shareFailureNotice('remote-off', false)).toContain('Turn it on in Settings');
    expect(shareFailureNotice('remote-off', false)).not.toContain('open it in Po');
    expect(shareFailureNotice('remote-off', true)).toContain('You can still open it in Po.');
    expect(shareFailureNotice('unavailable', false)).toContain('could not prepare a link');
    expect(shareFailureNotice('unavailable', false)).not.toContain('open it in Po');
    expect(shareFailureNotice('unavailable', true)).toContain('You can still open it in Po.');
  });
  it('summarizes the inventory', () => {
    const row = (device: IosDeviceView) => ({
      id: device.id,
      name: device.name,
      detail: '',
      canView: false,
      kind: device.kind,
      state: device.state,
    });
    const free = [row(simulator), row({ ...simulator, id: 'sim2' }), row(phone), row({ ...phone, id: 'p2' })];
    expect(inventorySummary(free)).toBe('2 simulators free · 2 iPhones');
    expect(inventorySummary([row(simulator), row({ ...simulator, id: 'b', state: 'owned' })])).toBe(
      '1 of 2 simulators free',
    );
    expect(inventorySummary([row({ ...simulator, state: 'owned' }), row(phone)])).toBe(
      '0 of 1 simulator free · 1 iPhone',
    );
    expect(inventorySummary([])).toBe('');
  });
});

it('localizes the owned pool error without rewriting provider errors', () => {
  const en = (_key: string, fallback: string) => fallback;
  const zh = (key: string, fallback: string) =>
    key === 'ios.ui.poolNotRunning' ? '此主机上的 iOS 池未运行。' : fallback;
  expect(inventoryError('The iOS pool is not running on this host.', en)).toBe(
    'The iOS pool is not running on this host.',
  );
  expect(inventoryError('The iOS pool is not running on this host.', zh)).toBe('此主机上的 iOS 池未运行。');
  expect(inventoryError('provider detail', zh)).toBe('iOS device inventory is unavailable.');
  expect(inventoryError(undefined, zh)).toBeUndefined();
});
it('formats build sizes with the selected locale rather than the device default', () => {
  expect(buildSize(1234.5 * 1024 * 1024, 'en')).toBe('1,234.5 MB');
  expect(buildSize(1234.5 * 1024 * 1024, 'zh-CN')).toBe('1,234.5 MB');
  expect(buildSize(1234.5 * 1024 * 1024, 'de')).toBe('1.234,5 MB');
});

it('counts only owned and available devices in the Activity card summary', () => {
  expect(
    inventorySummary(
      [
        { ...simulator, state: 'owned', canView: true },
        { ...simulator, canView: false },
        { ...phone, canView: false },
      ],
      undefined,
      'card',
    ),
  ).toBe('1 owned · 1 available');
});
