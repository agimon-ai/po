import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import { admissionSnapshot, sessionAdmission, sessionPackageAllowed } from '../src/composition/pluginAdmission';

const calendar = '@agimon-ai/po-calendar';
const task = '@agimon-ai/po-task';
const routine = '@agimon-ai/po-routine';
const search = '@agimon-ai/po-web-search';
const template = '@agimon-ai/po-template-elegant';
const packs = ['@agimon-ai/po-lang-vi', '@agimon-ai/po-lang-zh', '@agimon-ai/po-backdrop-bamboo'];
const omitted = [task, routine, search, template, ...packs];
const optional = [calendar, ...omitted];
const saved = new Set([calendar, '@agimon-ai/po-core']);
const snapshot = admissionSnapshot(optional, saved, 'generation', false, true);

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([true, false])('requires explicit admission for new optional packages (network=%s)', async (network) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const added = '@agimon-ai/po-future-layer';
  const compiled = [...optional, added];
  const unavailable = async () => {
    throw new Error('offline');
  };
  const admitted = async () => admissionSnapshot(compiled, new Set([added]), 'next', false, false);
  for (const enforce of [true, false]) {
    for (const read of [async () => snapshot, unavailable]) {
      expect((await sessionAdmission(compiled, read, network, enforce, false)).inactive.has(added)).toBe(true);
    }
    expect((await sessionAdmission(compiled, admitted, network, enforce, false)).inactive.has(added)).toBe(false);
  }
});
it('audits all legacy omissions without dropping network access in shadow mode', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(snapshot).toEqual({
    policyVersion: 2,
    configGeneration: 'generation',
    admitted: [calendar],
    exclusions: omitted,
    presentation: [],
    legacyCompatibility: true,
  });
  const read = async () => snapshot;
  expect((await sessionAdmission(optional, read, true, false, false)).inactive.size).toBe(0);
  expect(JSON.parse(warn.mock.calls[0]![0])).toMatchObject({
    event: 'session.plugin-admission.delta',
    enforce: false,
    drops: omitted,
  });
  expect((await sessionAdmission(optional, read, false, false, false)).inactive).toEqual(new Set(omitted));
  expect(warn).toHaveBeenCalledTimes(1);
});

it('limits selectable exceptions to presentation, never mutates presets, and respects exclusions', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const policy = admissionSnapshot(optional, saved, 'next', true, false);
  expect(policy.presentation).toEqual(packs);
  expect([...saved]).toEqual([calendar, '@agimon-ai/po-core']);
  const read = async () => ({
    ...policy,
    admitted: [...policy.admitted, search],
    presentation: [...packs, task],
    exclusions: [search],
  });
  const result = await sessionAdmission(optional, read, true, true, true);
  expect(result.inactive).toEqual(new Set([task, routine, search, template]));
  expect(JSON.parse(warn.mock.calls[0]![0]).drops).toEqual([search, template]);
  for (const name of [calendar, task, routine, '@agimon-ai/po-wake', '@agimon-ai/po-runner'])
    expect(sessionPackageAllowed(name, new Set(), true)).toBe(false);
});

it('keeps foundations, redacts failures and reads again after an owner outage', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const read = vi.fn(async () => snapshot).mockRejectedValueOnce(new Error('private owner context'));
  const failed = await sessionAdmission(optional, read, true, true, false);
  expect(failed).toEqual({ inactive: new Set(optional), unavailable: true });
  expect(sessionPackageAllowed('@agimon-ai/po-core', failed.inactive, false)).toBe(true);
  expect(warn.mock.calls.flat().join()).not.toContain('private owner context');
  const recovered = await sessionAdmission(optional, read, true, true, false);
  expect(recovered.inactive.has(calendar)).toBe(false);
  expect(recovered.unavailable).toBe(false);
  const offline = async () => {
    throw new Error('offline');
  };
  expect((await sessionAdmission(optional, offline, false, false, false)).inactive).toEqual(new Set(optional));
  expect((await sessionAdmission(optional, offline, true, false, false)).inactive.size).toBe(0);
});

vi.mock('virtual:po-plugin-catalog', () => ({
  default: {
    layers: [
      { id: 'task', packages: ['@agimon-ai/po-task', '@agimon-ai/po-routine'] },
      { id: 'lang', packages: ['@agimon-ai/po-lang-vi', '@agimon-ai/po-lang-zh'] },
      { id: 'web-search', packages: ['@agimon-ai/po-web-search'] },
    ],
  },
}));
vi.mock('@agimon-ai/po-config/presets', () => ({
  readPresetsView: async () => ({
    defaultPreset: 'selected',
    hash: 'owner-hash',
    alwaysIncluded: [search],
    presets: [
      { name: 'other', layers: [{ packages: [routine] }] },
      { name: 'selected', layers: [{ packages: [task, 'not-compiled'] }] },
    ],
  }),
}));

it('reads only the owner default and always-included packages, without writing exceptions', async () => {
  const { pluginAdmissionSnapshot } = await import('../src/composition/pluginActivation');
  const policy = await pluginAdmissionSnapshot({} as FileSystem, '/home', createNodePlatform().path, true, false);
  expect(policy.configGeneration).toBe('owner-hash');
  expect(policy.admitted).toEqual([task, search]);
  expect(policy.presentation).toEqual(packs.slice(0, 2));
  expect(policy.exclusions).toEqual([routine]);
});

it('bounds a skewed owner snapshot to compiled optionals and audits newly composed packages', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const read = async () => ({ ...snapshot, exclusions: ['@agimon-ai/po-core'] });
  const shadow = await sessionAdmission(optional, read, false, false, false);
  expect(shadow.inactive.size).toBe(0);
  expect(JSON.parse(warn.mock.calls[0]![0]).drops).toEqual(omitted);
  const enforced = await sessionAdmission(optional, read, false, true, false);
  expect(enforced.inactive).toEqual(new Set(omitted));
});

it('preserves the 13 available network defaults only while the preset file is absent', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const defaults = [
    ...optional,
    ...['spreadsheet', 'team', 'workflow', 'template-advanced', 'template-desktop'].map((id) => '@agimon-ai/po-' + id),
  ];
  const optIns = [
    '@agimon-ai/po-model-guidance',
    '@agimon-ai/po-user-feedback',
    '@agimon-ai/po-image-gen',
    '@agimon-ai/po-style-system',
  ];
  const compiled = [...defaults, ...optIns];
  const read = async () => admissionSnapshot(compiled, new Set(), 'unseeded', false, true);
  for (const enforce of [false, true]) {
    expect((await sessionAdmission(compiled, read, true, enforce, false)).inactive).toEqual(new Set(optIns));
    expect((await sessionAdmission(compiled, read, false, enforce, false)).inactive).toEqual(new Set(compiled));
  }
  expect(warn).not.toHaveBeenCalled();
  const empty = async () => admissionSnapshot(compiled, new Set(), 'saved-empty', false, true);
  expect((await sessionAdmission(compiled, empty, true, true, false)).inactive).toEqual(new Set(compiled));
  expect(JSON.parse(warn.mock.calls[0]![0]).drops).toEqual(defaults);
});
