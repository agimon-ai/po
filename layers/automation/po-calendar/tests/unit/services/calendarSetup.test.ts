import { describe, expect, it } from 'vitest';

import { calendarSetup } from '../../../src/services/calendarSetup';
import type { CalendarSetupInput } from '../../../src/services/calendarSetup/type';

const input = (): CalendarSetupInput => ({
  runtime: {
    revision: 1,
    selection: {
      profile: 'writer',
      preset: 'default',
      domains: ['writing'],
      activeLayers: ['default'],
      modes: ['calendar'],
    },
    packages: [
      { packageName: 'one', contentRevision: 'revision-one' },
      { packageName: 'two', contentRevision: 'revision-two' },
    ],
    capabilities: [
      { source: 'one', name: 'write', kind: 'tool' },
      { source: 'two', name: 'read', kind: 'tool' },
      { source: 'po/codemode', name: 'mcp', kind: 'namespace', declarations: 'declare const mcp: { read(): void };' },
    ],
    persona: 'Write clearly.',
  },
  profile: { profileName: 'writer', env: { REGION: 'au' } },
  settings: {},
});

describe('calendarSetup', () => {
  it('ignores local revision counters and metadata enumeration order', async () => {
    const first = input();
    const second = input();
    second.runtime = {
      ...second.runtime,
      revision: 99,
      packages: [...second.runtime.packages].reverse(),
      capabilities: [...second.runtime.capabilities].reverse(),
    };
    expect(await calendarSetup(first)).toEqual(await calendarSetup(second));
    expect(await calendarSetup(first)).toMatchObject({
      portable: true,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it.each(['persona', 'implementation', 'env', 'mode', 'configuration', 'capability', 'namespace'])(
    'rejects same-name compatibility when %s differs',
    async (change) => {
      const first = input();
      const second = input();
      if (change === 'persona') second.runtime = { ...second.runtime, persona: 'A different persona.' };
      if (change === 'implementation')
        second.runtime = { ...second.runtime, packages: [{ packageName: 'one', contentRevision: 'different-code' }] };
      if (change === 'env') second.profile = { ...second.profile, env: { REGION: 'other' } };
      if (change === 'mode')
        second.runtime = { ...second.runtime, selection: { ...second.runtime.selection, modes: ['help'] } };
      if (change === 'configuration') second.settings = { profileMemory: { automatic: true } };
      if (change === 'capability') second.runtime = { ...second.runtime, capabilities: [] };
      if (change === 'namespace')
        second.runtime = {
          ...second.runtime,
          capabilities: second.runtime.capabilities.map((entry) =>
            entry.kind === 'namespace' ? { ...entry, declarations: 'declare const mcp: { changed(): void };' } : entry,
          ),
        };
      expect((await calendarSetup(first)).digest).not.toBe((await calendarSetup(second)).digest);
    },
  );

  it('fails closed for unknown loaded implementations and a changed profile', async () => {
    const missing = input();
    missing.runtime = { ...missing.runtime, packages: [{ packageName: 'unknown', contentRevision: null }] };
    await expect(calendarSetup(missing)).rejects.toThrow('implementations');
    const changed = input();
    changed.profile = { profileName: 'another' };
    await expect(calendarSetup(changed)).rejects.toThrow('profile changed');
  });

  it.each(['/Users/person/work', 'C:\\work', '\\\\host\\share', '~/work'])(
    'keeps local-path setup %s pinned',
    async (directory) => {
      const local = input();
      local.profile = { ...local.profile, env: { DIRECTORY: directory } };
      expect(await calendarSetup(local)).toMatchObject({ portable: false });
    },
  );
});
