import { expect, it } from 'vitest';

import { createCalendarPlanner } from '../../../src/services/workspaceEngine';

it('plans plugin targets independently across sessions and workspaces', () => {
  const left = createCalendarPlanner('left');
  const right = createCalendarPlanner('right');
  const existing = { target: { kind: 'existingSession' } };
  const fresh = { target: { kind: 'newSession', cwd: '/repo' } };
  expect(left.target(existing, 'a')).toEqual({ kind: 'existingSession', sessionId: 'a' });
  expect(() => left.target({ target: { ...existing.target, sessionId: 'a' } }, 'b')).toThrow();
  expect(left.target(existing, 'b')).toEqual({ kind: 'existingSession', sessionId: 'b' });
  expect(right.target(fresh, 'a')).toEqual({ ...fresh.target, workspaceId: 'right' });
  expect(left.target(fresh, 'a')).toEqual({ ...fresh.target, workspaceId: 'left' });
});
