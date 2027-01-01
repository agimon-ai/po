import { Effect } from 'effect';
import { expect, it } from 'vitest';

import { makeWorkspaceEngine } from '../src/services/workspaceEngine';

it('keeps logbook routing ahead of the queue without retaining the last lane', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  expect(engine.route('blocked', 'queue')).toBe('wake');
  expect(engine.route('settled', undefined)).toBe('wake');
  expect(engine.route('note', 'queue')).toBe('store');
  expect(engine.route(undefined, 'queue')).toBe('digest');
  expect(engine.route(undefined, 'urgent')).toBe('prompt');
  expect(engine.route(undefined, undefined)).toBe('prompt');
});

it('isolates labels and parse failures across callers and workspace instances', () => {
  const engine = Effect.runSync(makeWorkspaceEngine);
  const other = Effect.runSync(makeWorkspaceEngine);
  const groups = ['private'];
  const details = engine.displayDetails('{}', groups);
  expect(engine.taggedPrompt('hello', groups)).toBe('[groups: "private"] hello');
  groups.length = 0;
  expect(details).toEqual({ sharedGroups: ['private'] });
  expect(() => engine.displayDetails('{', groups)).toThrow(SyntaxError);
  for (const caller of [engine, other]) {
    expect(caller.taggedPrompt('hello', [])).toBe('hello');
    expect(caller.displayDetails('{}', [])).toEqual({});
    expect(caller.displayDetails('[]', ['other'])).toEqual([]);
  }
});
