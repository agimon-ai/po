import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { selectSessionProfile } from '../../src/extensions/workspaces/sessions/(backend)/_lib/profileApi';

it('admits a pick of the committed profile while another request is pending', async () => {
  const changeSelection = vi.fn<PoHeadlessHostService['changeSelection']>(async (_, options) => {
    options?.onAdmission?.({ id: 'switch', status: 'accepted', disposition: 'joined', settled: new Promise(() => {}) });
  });
  const agent = {
    context: {
      environment: { HOME: '/home' },
      selection: { profile: 'dev' },
      session: { settingsSwitch: { hasActive: () => true } },
    },
    inspectCapabilities: () => ({ ready: true }),
    changeSelection,
  } as unknown as PoHeadlessHostService;
  const input = {
    agent,
    path: createNodePlatform().path,
    fs: {} as FileSystem,
    sources: undefined,
    scope: undefined,
    signal: new AbortController().signal,
  };
  const response = await selectSessionProfile(
    input,
    new Request('http://localhost/pick', {
      method: 'POST',
      body: JSON.stringify({ profile: 'dev', requestId: 'req' }),
    }),
  );
  expect(vi.mocked(loadProfilesAsync).mock.calls[0]?.[5]).toBe(input.path);
  expect(await response.json()).toEqual({ id: 'switch', status: 'accepted', disposition: 'joined' });
  expect(changeSelection).toHaveBeenCalledWith(
    { axis: 'profile', profile: 'dev' },
    expect.objectContaining({ requestId: 'req' }),
  );
});
vi.mock('@agimon-ai/po-config/profiles', () => ({ loadProfilesAsync: vi.fn(async () => [{ name: 'dev' }]) }));
