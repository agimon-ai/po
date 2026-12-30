import { PO_BACKGROUND_WORK_CHANGED_EVENT, PO_BACKGROUND_WORK_CONTRACT } from '@agimon-ai/po-core/backgroundWork';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it } from 'vitest';

import { createBackgroundWorkService, provideBackgroundWorkService } from '../src/services/backgroundWorkService';

const scopes: PoServerScope[] = [];

async function openSession(): Promise<PoServerScope> {
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  return scope;
}

afterEach(async () => {
  await Promise.allSettled(scopes.splice(0).map((scope) => scope.dispose()));
});

describe('background-work service', () => {
  it('replaces providers by name and makes stale handles harmless', async () => {
    const scope = await openSession();
    const changed: string[] = [];
    scope.on(PO_BACKGROUND_WORK_CHANGED_EVENT, (event) => changed.push(event.kind));
    const service = createBackgroundWorkService(scope.service());
    const first = service.register({
      provider: 'task',
      listActiveWork: () => [{ id: 'old', sessionId: 'session-1' }],
    });
    const second = service.register({
      provider: 'task',
      listActiveWork: () => [{ id: 'new', sessionId: 'session-1' }],
    });

    first.dispose();
    second.update();
    expect(service.snapshot('session-1')).toEqual({
      items: [{ provider: 'task', id: 'new', sessionId: 'session-1' }],
      errors: [],
    });
    expect(changed).toEqual(['registered', 'registered', 'updated']);

    second.dispose();
    expect(service.snapshot()).toEqual({ items: [], errors: [] });
    expect(changed.at(-1)).toBe('unregistered');
  });

  it('isolates invalid provider snapshots as named errors', async () => {
    const scope = await openSession();
    const service = createBackgroundWorkService(scope.service());
    service.register({ provider: 'broken', listActiveWork: () => [{ id: '', sessionId: 'session-1' }] });

    expect(service.snapshot()).toEqual({
      items: [],
      errors: [{ provider: 'broken', message: 'listActiveWork() returned an invalid item.' }],
    });
  });

  it('binds the coordinator at the session scope under the shared Core contract until released', async () => {
    const scope = await openSession();
    const release = await provideBackgroundWorkService(scope.service());
    expect(scope.resolve(PO_BACKGROUND_WORK_CONTRACT)?.generation).toMatch(/^po-background-work:/u);
    await release();
    expect(scope.resolve(PO_BACKGROUND_WORK_CONTRACT)).toBeUndefined();
  });
});
