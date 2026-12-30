import { PoHubParentUnavailableError, type PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarLauncher } from '../../../src/services/calendarLauncher';
import type { CalendarLaunchOrigin } from '../../../src/services/calendarLauncher/type';

const personKey = 'a'.repeat(64);
const created = { sessionId: 'child', workspaceId: 'ws', cwd: '/ws' };

function fixture(resolution: unknown = { sessionId: 'creator', live: false, match: 'creator' }) {
  const resolveCreator = vi.fn(async () => (resolution ?? undefined) as never);
  const create = vi.fn(async () => created);
  const revive = vi.fn(async () => undefined);
  const sessions = {
    create,
    resolveCreator,
    revive,
    close: vi.fn(async () => undefined),
    scopes: () => [
      {
        sessionId: 'child',
        cwd: '/ws',
        workspaceId: 'ws',
        parentSessionId: 'creator',
      },
    ],
  } as unknown as PoHubSessionService;
  const validateCwd = vi.fn(async () => undefined);
  const launcher = createCalendarLauncher({
    sessions,
    hostId: () => 'host',
    validateCwd,
  });
  return { launcher, create, resolveCreator, revive, validateCwd, sessions };
}
const request = {
  workspaceId: 'ws',
  cwd: '/ws',
  name: 'Event',
  startedByOf: 'owner',
};
const origin = (extra: Partial<CalendarLaunchOrigin> = {}): CalendarLaunchOrigin => ({
  trusted: true,
  owner: { level: 'session', workspaceId: 'ws', sessionId: 'owner' },
  createdBy: {
    hostId: 'host',
    workspaceId: 'ws',
    sessionId: 'creator',
    profile: 'pm',
    personKey,
  },
  ...extra,
});

describe('calendar launcher', () => {
  it('nests under a trusted creator, dormant included, without waking it or naming a person', async () => {
    const { launcher, create, revive, validateCwd, resolveCreator } = fixture();
    await launcher.launch({ ...request, origin: origin() });
    expect(validateCwd).toHaveBeenCalledWith({ workspaceId: 'ws', cwd: '/ws' });
    expect(resolveCreator).toHaveBeenCalledWith({
      workspaceId: 'ws',
      creatorSessionId: 'creator',
      profile: 'pm',
      personKey,
    });
    expect(create).toHaveBeenCalledWith({
      cwd: '/ws',
      name: 'Event',
      sessionProvenance: 'calendar',
      interaction: 'unattended',
      parentSessionId: 'creator',
      requiredParentWorkspaceId: 'ws',
    });
    expect(revive).not.toHaveBeenCalled();
  });
  it('launches top-level when the host cannot verify the creator, and never asks the host about a claim', async () => {
    const top = {
      cwd: '/ws',
      name: 'Event',
      sessionProvenance: 'calendar',
      interaction: 'unattended',
      workspaceId: 'ws',
      startedByOf: 'owner',
    };
    const cases: [string, CalendarLaunchOrigin, boolean][] = [
      ['untrusted origin', origin({ trusted: false }), false],
      [
        'creator on another host',
        origin({
          createdBy: { hostId: 'elsewhere', workspaceId: 'ws', sessionId: 'c' },
        }),
        false,
      ],
      [
        'creator in another workspace',
        origin({
          createdBy: { hostId: 'host', workspaceId: 'x', sessionId: 'c' },
        }),
        false,
      ],
      ['no creator, global owner', origin({ createdBy: undefined, owner: { level: 'global' } }), false],
      ['no creator, session owner', origin({ createdBy: undefined }), false],
    ];
    for (const [, claim, asked] of cases) {
      const { launcher, create, resolveCreator } = fixture(null);
      await launcher.launch({ ...request, origin: claim });
      expect(resolveCreator).toHaveBeenCalledTimes(asked ? 1 : 0);
      expect(create).toHaveBeenCalledWith(top);
    }
    const gone = fixture(null);
    await gone.launcher.launch({ ...request, origin: origin() });
    expect(gone.create).toHaveBeenCalledWith(top);
    const plain = fixture();
    await plain.launcher.launch(request);
    expect(plain.resolveCreator).not.toHaveBeenCalled();
    expect(plain.create).toHaveBeenCalledWith(top);
  });
  it('does not infer a person from the host when the event has no verified creator fingerprint', async () => {
    const { sessions } = fixture();
    const resolveCreator = vi.fn(async () => undefined);
    const launcher = createCalendarLauncher({
      sessions: { ...sessions, resolveCreator } as never,
      hostId: () => 'host',
      validateCwd: async () => undefined,
    });
    await launcher.launch({
      ...request,
      origin: origin({ createdBy: undefined, owner: { level: 'global' } }),
    });
    expect(resolveCreator).not.toHaveBeenCalled();
    await launcher.launch({
      ...request,
      origin: origin({ createdBy: { hostId: 'host', workspaceId: 'ws', sessionId: 'creator', profile: 'pm' } }),
    });
    expect(resolveCreator).toHaveBeenCalledWith({
      workspaceId: 'ws',
      creatorSessionId: 'creator',
      profile: 'pm',
    });
  });
  it('fails closed to top-level when the explicit directory cannot be verified and refuses a launch that did not attach', async () => {
    const noCheck = fixture();
    const launcher = createCalendarLauncher({
      sessions: noCheck.sessions,
      hostId: () => 'host',
    });
    await launcher.launch({ ...request, origin: origin() });
    expect(noCheck.create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws' }));
    const bad = fixture();
    bad.validateCwd.mockRejectedValueOnce(new Error('outside'));
    await expect(bad.launcher.launch({ ...request, origin: origin() })).rejects.toThrow('outside');
    expect(bad.create).not.toHaveBeenCalled();
    const raced = fixture();
    raced.resolveCreator.mockResolvedValueOnce({
      sessionId: 'creator',
      live: true,
      match: 'creator',
    } as never);
    raced.resolveCreator.mockResolvedValueOnce(undefined as never);
    await raced.launcher.launch({ ...request, origin: origin() });
    expect(raced.create).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: 'ws' }));
    const disappeared = fixture();
    disappeared.create.mockRejectedValueOnce(new PoHubParentUnavailableError());
    await disappeared.launcher.launch({ ...request, origin: origin() });
    expect(disappeared.create).toHaveBeenCalledTimes(2);
    expect(disappeared.create).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'ws' }));
    const detached = fixture();
    detached.create.mockResolvedValueOnce({ ...created, workspaceId: 'other' });
    await expect(detached.launcher.launch({ ...request, origin: origin() })).rejects.toThrow('did not attach');
  });
});
