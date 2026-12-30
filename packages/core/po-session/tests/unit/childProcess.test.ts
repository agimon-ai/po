import { describe, expect, it } from 'vitest';

import {
  childProcessContextEnvironment,
  PO_CHILD_PROCESS_CONTEXT_ENV,
  readChildProcessContext,
  resolveRootSessionId,
  SUBAGENT_ROOT_SESSION_ENV,
} from '../../src/exports/childProcess';

describe('childProcess', () => {
  it('resolves inherited root session lineage and falls back to the current session', () => {
    expect(resolveRootSessionId('current-session', { [SUBAGENT_ROOT_SESSION_ENV]: ' inherited-root ' })).toBe(
      'inherited-root',
    );
    expect(resolveRootSessionId(' current-session ', {})).toBe('current-session');
    expect(resolveRootSessionId('current-session', { [SUBAGENT_ROOT_SESSION_ENV]: '   ' })).toBe('current-session');
    expect(() => resolveRootSessionId(' ', {})).toThrow('non-empty current session id');
  });

  it('round-trips and strictly validates child-process context', () => {
    const environment = childProcessContextEnvironment({
      parentSessionId: 'session-1',
      workingDirectory: '/repo',
      mode: 'agiflow-dispatcher',
    });
    expect(readChildProcessContext(environment)).toEqual({
      parentSessionId: 'session-1',
      workingDirectory: '/repo',
      mode: 'agiflow-dispatcher',
    });
    expect(() =>
      readChildProcessContext({
        [PO_CHILD_PROCESS_CONTEXT_ENV]: JSON.stringify({ parentSessionId: 'session-1', unexpected: true }),
      }),
    ).toThrow('Invalid child process context');
  });
});
