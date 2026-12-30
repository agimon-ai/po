import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { emptyDocument } from '../src/models/task';
import { makeWorkspaceEngine } from '../src/services/workspaceEngine';

it('isolates same-key task definitions and limits across calls and workspaces', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const other = Effect.runSync(makeWorkspaceEngine);
  expect(other).not.toBe(engine);
  const now = '2026-01-01T00:00:00Z';
  const bindings = (subject: string) =>
    new Map([['x', { key: 'x', definition: subject, subject, description: '', target: 1, timezone: 'UTC' }]]);
  const first = engine.plan(emptyDocument(), bindings('one'), 1, now);
  expect(() => engine.plan(emptyDocument(), bindings('two'), 0, now)).toThrow('Standing task limit');
  expect(engine.plan(emptyDocument(), bindings('two'), 1, now).tasks[0].subject).toBe('two');
  expect(other.plan(emptyDocument(), bindings('one'), 1, now)).toEqual(first);
  expect(first.tasks[0].subject).toBe('one');
});
