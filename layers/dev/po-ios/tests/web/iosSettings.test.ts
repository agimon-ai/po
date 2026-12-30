import { describe, expect, it, vi } from 'vitest';

import {
  emptyDraft,
  parseSettingsStatus,
  pendingActivation,
  readSettings,
  rebaseDraft,
  sameSetting,
  settingsEdits,
} from '../../src/extensions/(frontend)/setting/_lib/settingsModel';
import type { IosSettingsStatus } from '../../src/types/iosSettings';

const udid = '00008110-001A000000000001';

describe('host iOS settings model and sealed transport', () => {
  it('reads scalar values and hashes through the supplied transport, never a local fetch', async () => {
    const request = vi.fn(async (_input: string) =>
      Response.json({
        hashes: { host: 'file-hash' },
        values: {
          'ios.device.developmentTeam': { value: 'ABCDE12345', origin: 'host' },
          [`ios.device.availability.${udid}`]: { value: 'excluded', origin: 'host' },
          'ios.pool.deviceType': { value: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16', origin: 'host' },
        },
      }),
    );
    const result = await readSettings(request, [udid, '__proto__']);
    expect(result.hash).toBe('file-hash');
    expect(result.draft).toMatchObject({
      teamId: 'ABCDE12345',
      availability: { [udid]: 'excluded' },
      model: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
    });
    const url = new URL(request.mock.calls[0]![0] as string, 'https://host.test');
    expect(url.pathname).toBe('/api/settings');
    expect(url.searchParams.get('repoRoot')).toBe('');
    expect(url.searchParams.getAll('key')).not.toContain('ios.device.availability.__proto__');
  });

  it('builds only changed host scalar edits and validates the draft before any write', () => {
    const saved = emptyDraft();
    const draft = { ...saved, teamId: 'ABCDE12345', maxRunning: '3', availability: { [udid]: 'excluded' as const } };
    expect(settingsEdits(draft, saved)).toEqual([
      { keyPath: ['ios', 'device', 'developmentTeam'], value: 'ABCDE12345' },
      { keyPath: ['ios', 'pool', 'maxBooted'], value: 3 },
      { keyPath: ['ios', 'device', 'availability', udid], value: 'excluded' },
    ]);
    expect(() => settingsEdits({ ...draft, maxRunning: '5' }, saved)).toThrow('running limit');
    expect(() => settingsEdits({ ...draft, maxRunning: '' }, saved)).toThrow('whole number');
    expect(() => settingsEdits({ ...draft, teamId: 'wrong' }, saved)).toThrow('Team ID');
    expect(() => settingsEdits({ ...draft, availability: { 'bad.key': 'excluded' } }, saved)).toThrow('availability');
    expect(settingsEdits(saved, { ...saved, teamId: 'ABCDE12345' })).toEqual([
      { keyPath: ['ios', 'device', 'developmentTeam'], value: null },
    ]);
  });

  it('distinguishes saved configuration from activation-time values without applying it', () => {
    const saved = emptyDraft();
    const active: IosSettingsStatus = {
      active: true,
      configFile: '/isolated/config.yaml',
      phones: [],
      runtimes: [],
      applied: {
        pool: { minBooted: 0, maxBooted: 2, maxDevices: 4, idleShutdownMinutes: 10, waitTimeoutSeconds: 120 },
        availability: {},
      },
    };
    expect(pendingActivation(saved, active)).toBe(false);
    expect(pendingActivation({ ...saved, availability: { [udid]: 'excluded' } }, active)).toBe(true);
    expect(pendingActivation({ ...saved, teamId: 'ABCDE12345' }, active)).toBe(true);
    expect(pendingActivation(saved, undefined)).toBe(true);
    expect(active.applied?.availability).toEqual({});
  });
  it('rejects malformed settings reads and defaults absent scalar and availability values', async () => {
    for (const body of [
      null,
      [],
      {},
      { values: null, hashes: {} },
      { values: {}, hashes: null },
      { values: {}, hashes: { host: 1 } },
    ]) {
      await expect(readSettings(async () => Response.json(body), [udid])).rejects.toThrow('Could not read');
    }
    await expect(readSettings(async () => Response.json({}, { status: 503 }), [])).rejects.toThrow('Could not read');
    const result = await readSettings(
      async () =>
        Response.json({
          hashes: { host: 'fresh' },
          values: { 'ios.device.developmentTeam': { value: 1 }, 'ios.pool.runtime': null },
        }),
      [udid],
    );
    expect(result).toEqual({ draft: { ...emptyDraft(), availability: { [udid]: 'available' } }, hash: 'fresh' });
  });

  it('validates integer limits, availability values and the complete edit count', () => {
    const saved = emptyDraft();
    expect(settingsEdits(saved, saved)).toEqual([]);
    for (const maxRunning of ['0', '-1', '1.5', '9007199254740992']) {
      expect(() => settingsEdits({ ...saved, maxRunning }, saved)).toThrow('whole number');
    }
    expect(() => settingsEdits({ ...saved, warmCount: '3' }, saved)).toThrow('Keep warm');
    expect(() =>
      settingsEdits({ ...saved, availability: { [udid]: 'invalid' } } as unknown as typeof saved, saved),
    ).toThrow('availability');
    expect(settingsEdits({ ...saved, availability: { [udid]: 'available' } }, saved)).toEqual([]);
    const availability = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [
        `00008110-${index.toString(16).padStart(16, '0')}`,
        'excluded' as const,
      ]),
    );
    expect(() => settingsEdits({ ...saved, availability }, saved)).toThrow('at most 100');
  });

  it('admits complete status DTOs and rejects malformed inventory and applied settings', () => {
    const phone = { udid, name: 'Phone', paired: true, connected: true, leased: false, availability: 'available' };
    const runtime = {
      identifier: 'ios-26',
      name: 'iOS 26',
      isAvailable: true,
      models: [{ identifier: 'phone', name: 'iPhone' }],
    };
    const applied = {
      developmentTeam: 'ABCDE12345',
      pool: {
        minBooted: 0,
        maxBooted: 2,
        maxDevices: 4,
        idleShutdownMinutes: 10,
        waitTimeoutSeconds: 120,
        deviceType: 'phone',
        runtime: 'ios-26',
      },
      availability: { [udid]: 'excluded' },
    };
    const status = { active: true, configFile: '/isolated/config.yaml', phones: [phone], runtimes: [runtime], applied };
    expect(parseSettingsStatus(status)).toEqual(status);
    expect(
      parseSettingsStatus({ ...status, applied: undefined, inventoryError: 'Offline', runtimeError: 'Unavailable' }),
    ).toMatchObject({ inventoryError: 'Offline', runtimeError: 'Unavailable' });
    const invalid: unknown[] = [
      null,
      [],
      { ...status, active: 1 },
      { ...status, configFile: null },
      { ...status, phones: null },
      { ...status, runtimes: null },
      { ...status, inventoryError: 1 },
      { ...status, runtimeError: 1 },
      ...['udid', 'name', 'paired', 'connected', 'leased', 'availability'].map((key) => ({
        ...status,
        phones: [{ ...phone, [key]: null }],
      })),
      { ...status, phones: [null] },
      ...['identifier', 'name', 'isAvailable', 'models'].map((key) => ({
        ...status,
        runtimes: [{ ...runtime, [key]: null }],
      })),
      { ...status, runtimes: [null] },
      { ...status, runtimes: [{ ...runtime, models: [null] }] },
      { ...status, applied: null },
      { ...status, applied: { ...applied, pool: null } },
      { ...status, applied: { ...applied, availability: null } },
      ...['maxBooted', 'deviceType', 'runtime'].map((key) => ({
        ...status,
        applied: { ...applied, pool: { ...applied.pool, [key]: null } },
      })),
      { ...status, applied: { ...applied, developmentTeam: 1 } },
      { ...status, applied: { ...applied, availability: { invalid: 'excluded' } } },
      { ...status, applied: { ...applied, availability: { [udid]: 'invalid' } } },
    ];
    for (const value of invalid) expect(parseSettingsStatus(value)).toBeUndefined();
  });

  it('compares numeric pool fields by numeric value and rebases independent vs overlapping edits', () => {
    expect(sameSetting('maxRunning', '02', '2')).toBe(true);
    expect(sameSetting('maxRunning', '02', '3')).toBe(false);
    expect(sameSetting('maxRunning', 'abc', 'abc')).toBe(true);
    expect(sameSetting('teamId', '02', '2')).toBe(false);

    const before = emptyDraft();
    const mine = { ...before, teamId: 'ABCDE12345', availability: { [udid]: 'excluded' as const } };
    const fresh = { ...before, maxRunning: '3', availability: { [udid]: 'available' as const } };
    const rebased = rebaseDraft(before, mine, fresh);
    expect(rebased.draft.teamId).toBe('ABCDE12345');
    expect(rebased.draft.maxRunning).toBe('3');
    expect(rebased.draft.availability[udid]).toBe('excluded');
    expect(rebased.hostChanged).toEqual(['maxRunning']);
    expect(settingsEdits(rebased.draft, fresh)).toEqual([
      { keyPath: ['ios', 'device', 'developmentTeam'], value: 'ABCDE12345' },
      { keyPath: ['ios', 'device', 'availability', udid], value: 'excluded' },
    ]);

    const overlapFresh = { ...before, teamId: 'ZZZZZ99999' };
    const overlap = rebaseDraft(before, mine, overlapFresh);
    expect(overlap.draft.teamId).toBe('ABCDE12345');
    expect(overlap.hostChanged).toEqual(['teamId']);

    const unchanged = rebaseDraft(before, mine, before);
    expect(unchanged.hostChanged).toEqual([]);
    expect(unchanged.draft).toEqual(mine);
  });
});
