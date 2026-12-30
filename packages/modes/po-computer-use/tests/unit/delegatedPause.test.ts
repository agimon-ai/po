import type { ComputerDelegate } from '@agimon-ai/po-core/liveDesktop';
import { expect, it, vi } from 'vitest';

import { createDelegatedComputerNamespace } from '../../src/services/computerNamespace';

type Members = Record<'pause' | 'resume' | 'steer', ((options: unknown) => Promise<unknown>) | undefined>;

function bound(caller: string) {
  const pause = vi.fn(() => ({ accepted: true }));
  const resume = vi.fn(() => ({ accepted: true }));
  const steer = vi.fn(() => ({ accepted: true }));
  const delegate = { steer, decide: vi.fn(), progress: vi.fn(), pause, resume } as unknown as ComputerDelegate;
  const lifetime = new AbortController().signal;
  const namespace = createDelegatedComputerNamespace({
    delegate,
    lifetime,
    sessionId: 'session',
    recording: {},
  } as unknown as Parameters<typeof createDelegatedComputerNamespace>[0]);
  const members = namespace.bind({ sessionId: 'session', caller, signal: lifetime } as never) as unknown as Members;
  return { members, namespace, pause, resume, steer };
}

it('lets the main agent pause Fast and resume it with a plan', async () => {
  const { members, namespace, pause, resume } = bound('main');
  expect(namespace.declarations).toContain('pause(input');
  expect(namespace.declarations).toContain('resume(input');
  await expect(members.pause!({ marker: 3, reason: ' Choosing a page. ' })).resolves.toEqual({ accepted: true });
  expect(pause).toHaveBeenCalledExactlyOnceWith({ marker: 3, reason: 'Choosing a page.' });
  await members.resume!({ marker: 3, direction: ' Open the calendar. ' });
  await members.resume!({ marker: 4 });
  await members.resume!({ marker: 5, issue: 2, direction: 'Open the list.' });
  expect(resume.mock.calls).toEqual([
    [{ marker: 3, direction: 'Open the calendar.' }],
    [{ marker: 4 }],
    [{ marker: 5, issue: 2, direction: 'Open the list.' }],
  ]);
});

it.each([
  ['pause', { marker: 0, reason: 'x' }],
  ['pause', { marker: 3, reason: ' ' }],
  ['pause', { marker: 3 }],
  ['resume', { marker: 'last' }],
  ['resume', { marker: 3, direction: ' ' }],
  ['resume', { marker: 3, issue: 0 }],
  ['resume', { marker: 3, issue: '2' }],
] as const)('refuses %s with %j', async (member, options) => {
  const { members, pause, resume } = bound('main');
  await expect(members[member]!(options)).rejects.toThrow(TypeError);
  expect(pause).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});

it('gives a subagent neither of them', () => {
  const { members } = bound('subagent');
  expect(members.pause).toBeUndefined();
  expect(members.resume).toBeUndefined();
});

const STEP = { do: 'Open the calendar', done: 'The calendar is visible.', owner: 'fast' };

it('hands a plan of steps to Fast, trimmed and in order', async () => {
  const { members, namespace, steer, resume } = bound('main');
  expect(namespace.declarations).toContain('steps?: PlanStep[]');
  const steps = [
    { ...STEP, do: ' Open the calendar ' },
    { ...STEP, owner: 'voice' },
  ];
  await members.steer!({ direction: 'Show the week', marker: 3, steps });
  await members.resume!({ direction: 'Show the week', marker: 4, steps });
  const plan = [STEP, { ...STEP, owner: 'voice' }];
  expect(steer).toHaveBeenCalledExactlyOnceWith({
    direction: 'Show the week',
    from: 'main agent',
    marker: 3,
    steps: plan,
  });
  expect(resume).toHaveBeenCalledExactlyOnceWith({ direction: 'Show the week', marker: 4, steps: plan });
});

it.each([
  ['no steps', []],
  ['too many', Array(41).fill(STEP)],
  ['no proof', [{ do: 'Open the calendar', owner: 'fast' }]],
  ['nobody to do it', [{ ...STEP, owner: 'somebody' }]],
  ['prose', 'Open the calendar, then the week'],
])('refuses a plan Fast cannot act on: %s', async (_name, steps) => {
  const { members, steer, resume } = bound('main');
  await expect(members.steer!({ direction: 'Show the week', steps })).rejects.toThrow(TypeError);
  await expect(members.resume!({ direction: 'Show the week', marker: 3, steps })).rejects.toThrow(TypeError);
  expect(steer).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
});
