import path from 'node:path';

import { vi, type Mock } from 'vitest';

import { CalendarRequestError } from '../../../src/dataTypes/calendarScopeErrors';
import { createCalendarExecutors } from '../../../src/services/calendarExecutor';
import type { CalendarExecutors } from '../../../src/services/calendarExecutor/type';
import type { CalendarRoot } from '../../../src/services/calendarRoot/type';
import { calendarVisible, createCalendarScope } from '../../../src/services/calendarScope';
import type { CalendarScope, CalendarScopeOptions } from '../../../src/services/calendarScope/type';
import type { CalendarAction, CalendarOwner } from '../../../src/types/calendar';
import { fixtureStore } from './calendarTestSupport';

export const draft = {
  title: 'Check',
  prompt: 'Check status',
  schedule: { kind: 'interval' as const, seconds: 30 },
  target: { kind: 'existingSession' as const, sessionId: 'session' },
};
interface ScopeFixture extends Awaited<ReturnType<typeof fixtureStore>> {
  scheduler: { changed: Mock<() => void>; runNow: Mock<(id: string) => Promise<{ state: string }>> };
  abort: Mock<(eventId: string) => void>;
  startChange: Mock<NonNullable<CalendarScopeOptions['startChange']>>;
  executors: CalendarExecutors;
  scope(
    owner: CalendarOwner,
    validateAction?: (action: CalendarAction) => Promise<void>,
    creator?: CalendarScopeOptions['creator'],
  ): CalendarScope;
  root: CalendarRoot;
  global: CalendarScope;
  workspace: CalendarScope;
  session: CalendarScope;
}
export async function scopeFixture(central?: CalendarScopeOptions['central']): Promise<ScopeFixture> {
  const fixture = await fixtureStore();
  const scheduler = {
    changed: vi.fn<() => void>(),
    runNow: vi.fn<(id: string) => Promise<{ state: string }>>(async () => ({ state: 'queued' })),
  };
  const abort = vi.fn<(eventId: string) => void>();
  const startChange = vi.fn<NonNullable<CalendarScopeOptions['startChange']>>(async () => ({ sessionId: 'change' }));
  const executors = createCalendarExecutors();
  const directory = {
    workspaces: () => [
      { id: 'workspace', name: 'Workspace', path: '/repo', active: true },
      { id: 'other', name: 'Other', path: '/other', active: true },
      { id: 'inactive', name: 'Inactive', path: '/inactive', active: false },
    ],
    sessions: () => [
      { sessionId: 'session', workspaceId: 'workspace', cwd: '/repo', name: 'Live planning session' },
      { sessionId: 'sibling', workspaceId: 'workspace', cwd: '/checkout' },
      { sessionId: 'foreign', workspaceId: 'other', cwd: '/other' },
    ],
    dormant: () => [
      { sessionId: 'sleeping', workspaceId: 'workspace', name: 'Sleeping' },
      { sessionId: 'session', workspaceId: 'workspace', name: 'Previously sleeping' },
    ],
    validateCwd: async (target: { workspaceId: string; cwd: string }) => {
      const root = target.workspaceId === 'workspace' ? '/repo' : '/other';
      const cwd = target.cwd === '/repo/escape' ? '/outside' : path.resolve(target.cwd);
      const relative = path.relative(root, cwd);
      if (
        !path.isAbsolute(target.cwd) ||
        (cwd !== '/checkout' &&
          (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)))
      )
        throw new CalendarRequestError({
          message: 'The new session directory is outside this workspace.',
          status: 403,
        });
    },
    canonicalPath: async (path: string) => (path === '/repo/escape' ? '/outside' : path),
  };
  const scope = (
    owner: CalendarOwner,
    validateAction?: (action: CalendarAction) => Promise<void>,
    creator?: CalendarScopeOptions['creator'],
  ) =>
    createCalendarScope({
      owner,
      store: fixture.store,
      scheduler,
      directory,
      validateAction,
      creator,
      abort,
      startChange,
      central,
    });
  const forOwner: CalendarRoot['forOwner'] = (owner, options = {}) => ({
    scope: scope(owner, options.validateAction, options.creator),
    api: { fetch: vi.fn() } as unknown as CalendarRoot['api'],
    executors,
    store: fixture.store,
    forOwner,
    coordinationOwner: () => undefined,
    // Mirrors the host root: the live role first, then the catalogue's visibility rule, then the saved owner's scope.
    async coordinated(session, eventId) {
      const coordinator = this.coordinationOwner?.(session);
      const event = coordinator && (await fixture.store.get(eventId));
      if (!coordinator || !event || !calendarVisible(coordinator, event)) return undefined;
      return { event, scope: forOwner(event.owner).scope };
    },
    changeScope: async () => undefined,
  });
  return {
    ...fixture,
    scheduler,
    abort,
    startChange,
    executors,
    scope,
    root: forOwner({ level: 'global' }),
    global: scope({ level: 'global' }),
    workspace: scope({ level: 'workspace', workspaceId: 'workspace' }),
    session: scope({ level: 'session', workspaceId: 'workspace', sessionId: 'session' }),
  };
}
