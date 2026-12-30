import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import agentSettledHook from '../../src/extensions/workspaces/sessions/(backend)/hook/agentSettled.server';
import sessionCompactHook from '../../src/extensions/workspaces/sessions/(backend)/hook/sessionCompact.server';
import sessionTreeHook from '../../src/extensions/workspaces/sessions/(backend)/hook/sessionTree.server';
import teamRoot from '../../src/extensions/workspaces/sessions/(backend)/root.server';
import {
  createTeamRosterDelivery,
  formatTeamRoster,
  TEAM_ROSTER_MESSAGE_TYPE,
  teamRosterNote,
} from '../../src/services/teamRoster';

describe('formatTeamRoster', () => {
  it('renders sorted, single-line stable facts and skips the main member', () => {
    const roster = formatTeamRoster({
      groups: ['zeta', 'alpha', 'alpha'],
      members: [
        { name: 'lead', role: 'main' },
        {
          name: 'scout',
          role: 'subagent',
          agent: 'explorer',
          runId: 'r-1',
          task: { id: 'r-1', subject: 'map the API' },
        },
      ],
    });
    expect(roster).toBe(
      [
        'Your session groups: alpha, zeta.',
        'Active subagents you can message with intercom:',
        '- scout (agent explorer; task: map the API)',
      ].join('\n'),
    );
    expect(roster).not.toContain('r-1');
    expect(roster).not.toContain('Sessions you can message');
  });

  it('keeps reviewers reachable without replaying their prompts after compaction', () => {
    const task = { id: 'review', subject: 'Review these files:\n' + '<source>'.repeat(50000) };
    const members = [{ name: 'scout', role: 'subagent' as const, agent: 'lint', task }];
    const note = teamRosterNote(formatTeamRoster({ groups: [], members }));
    expect(note).toContain('- scout (agent lint)');
    expect(note).not.toContain('Review these files');
    expect(note.length).toBeLessThan(500);
    expect(task.subject.length).toBeGreaterThan(400000);
  });

  it('bounds aggregate labels without dropping members or expanding escaped text beyond budget', () => {
    const members = Array.from({ length: 100 }, (_, i) => ({
      name: 'worker-' + i,
      role: 'subagent' as const,
      task: { id: String(i), subject: i % 2 ? '<<<' : 'review files' },
    }));
    const roster = formatTeamRoster({ groups: [], members });
    expect(roster).toContain('- worker-99');
    expect(roster).toContain('task: review files');
    expect(roster).not.toContain('u003c');
    expect(roster).toBe(formatTeamRoster({ groups: [], members: members.reverse() }));
  });
  it('is empty with no groups or subagents', () => {
    expect(formatTeamRoster({ groups: [], members: [{ name: 'lead', role: 'main' }] })).toBe('');
    expect(teamRosterNote('')).toContain('no session group');
  });
});

describe('createTeamRosterDelivery', () => {
  const session = () => {
    const appendMessage = vi.fn(async (_message: { type: string; text: string }) => 'entry');
    let callback: ((boundary: { appendMessage: typeof appendMessage }) => Promise<void>) | undefined;
    return {
      appendMessage,
      boundary: () => callback!({ appendMessage }),
      session: {
        registerCheckpointBoundary: vi.fn((registered: typeof callback) => {
          callback = registered;
          return { appendMessage, dispose: vi.fn() };
        }),
      } as never,
    };
  };

  it('appends only when the roster changes, and again after a reset', async () => {
    let roster = '';
    const host = session();
    const delivery = createTeamRosterDelivery(() => roster, vi.fn());
    await delivery.sync();
    delivery.attach(host.session);
    await delivery.sync();
    expect(host.appendMessage).not.toHaveBeenCalled();

    roster = 'Your session groups: alpha.';
    await host.boundary();
    await host.boundary();
    await delivery.sync();
    expect(host.appendMessage).toHaveBeenCalledTimes(1);
    expect(host.appendMessage.mock.calls[0]![0]).toMatchObject({
      type: TEAM_ROSTER_MESSAGE_TYPE,
      text: teamRosterNote(roster),
    });

    delivery.reset();
    await delivery.sync();
    expect(host.appendMessage).toHaveBeenCalledTimes(2);

    roster = '';
    await host.boundary();
    expect(host.appendMessage).toHaveBeenCalledTimes(3);
    expect(host.appendMessage.mock.calls[2]![0].text).toContain('no session group');
  });

  it('reports read and write failures and retries at the next boundary', async () => {
    const host = session();
    const onNotice = vi.fn();
    const read = vi
      .fn(() => 'Your session groups: alpha.')
      .mockImplementationOnce(() => {
        throw new Error('unavailable');
      });
    const delivery = createTeamRosterDelivery(read, onNotice);
    delivery.attach(host.session);
    host.appendMessage.mockResolvedValueOnce(undefined as never).mockRejectedValueOnce(new Error('locked'));
    await delivery.sync();
    await delivery.sync();
    await delivery.sync();
    await host.boundary();
    await host.boundary();
    expect(host.appendMessage).toHaveBeenCalledTimes(3);
    expect(onNotice.mock.calls).toEqual([
      ['Team roster delivery failed: Error: unavailable'],
      ['Team roster delivery failed: Error: locked'],
    ]);
  });
});

describe('team lifecycle hooks', () => {
  const makeRoot = () => ({
    publishSummary: vi.fn().mockResolvedValue(undefined),
    roster: {
      reset: vi.fn(),
      sync: vi.fn().mockResolvedValue(undefined),
    },
  });

  it('declares explicit ordering after runner and task hooks', () => {
    const fake = makeRoot();
    const compact = Effect.runSync(Effect.provideService(sessionCompactHook.make, teamRoot.tag, fake as never));
    const tree = Effect.runSync(Effect.provideService(sessionTreeHook.make, teamRoot.tag, fake as never));
    const settled = Effect.runSync(Effect.provideService(agentSettledHook.make, teamRoot.tag, fake as never));
    expect(compact.after).toEqual(['restore-runner-compaction-context', 'task-reset-reminders-after-compaction']);
    expect(tree.after).toEqual(['task-reset-reminders-after-navigation']);
    expect(settled.after).toEqual(['task-sync-due-reminders']);
  });

  it('resets and syncs roster only on completed or legacy statusless navigation', async () => {
    const fake = makeRoot();
    const hook = Effect.runSync(Effect.provideService(sessionTreeHook.make, teamRoot.tag, fake as never));
    const handle = hook.handle as (event?: { status?: 'started' | 'completed' | 'aborted' | 'failed' }) => unknown;
    await handle({ status: 'started' });
    await handle({ status: 'aborted' });
    await handle({ status: 'failed' });
    expect(fake.roster.reset).not.toHaveBeenCalled();
    expect(fake.roster.sync).not.toHaveBeenCalled();
    await handle({ status: 'completed' });
    expect(fake.roster.reset).toHaveBeenCalledTimes(1);
    expect(fake.roster.sync).toHaveBeenCalledTimes(1);
    await handle({});
    expect(fake.roster.reset).toHaveBeenCalledTimes(2);
    expect(fake.roster.sync).toHaveBeenCalledTimes(2);
  });
});
