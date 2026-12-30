import { expect, it } from 'vitest';

import { deadlineWarning, timedOutResult } from '../../src/services/runDeadline';

it.each([
  [1, 1],
  [40, 13],
  [300_000, 100_000],
  [600_000, 180_000],
  [1_200_000, 180_000],
  [1_800_000, 180_000],
])('warns a %ims run %ims before its deadline: a third of it, at most three minutes', (timeoutMs, leadMs) => {
  expect(deadlineWarning(timeoutMs).leadMs).toBe(leadMs);
});

it('says how long is left', () => {
  expect(deadlineWarning(1).text).toContain('about 1 second.');
  expect(deadlineWarning(1_200_000).text).toContain('about 180 seconds.');
});

it('tells the launcher how to continue the same run, matching how it was launched and what the host can do', () => {
  const awaited = timedOutResult('r1', 5, undefined, { mode: 'awaited', canResume: true });
  expect(awaited).toEqual({ error: expect.stringContaining('team.run({ resumeRunId: "r1"') });
  const background = timedOutResult('r1', 5, undefined, { mode: 'background', canResume: true });
  expect(background.error).toContain('team.steer({ id: "r1"');
  expect(background.error).toContain('subagent({"action":"steer","id":"r1"');
  const refused = timedOutResult('r1', 5, undefined, { mode: 'awaited', canResume: false });
  expect(refused.error).toContain('cannot resume');
  expect(refused.error).not.toContain('r1');
});
