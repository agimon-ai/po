import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import {
  PO_LOOP_LAUNCHERS_CONTRACT,
  PO_LOOP_LAUNCHERS_SERVICE,
  type PoLoopLaunchersService,
} from '../src/exports/loopLaunchers';

function service(): PoLoopLaunchersService {
  return {
    generation: 'loop-launchers-test',
    register: vi.fn(),
    listLaunchers: vi.fn(() => []),
    listInstances: vi.fn(() => []),
    subscribe: vi.fn(() => vi.fn()),
    launch: vi.fn(),
    stop: vi.fn(),
    stopAll: vi.fn(),
    dispose: vi.fn(),
    validateAction: vi.fn(),
    runOnce: vi.fn(),
  };
}

describe('po/loop-launchers contract', () => {
  it('keys the provider-owned service by its canonical session-scoped id', () => {
    expect(PO_LOOP_LAUNCHERS_CONTRACT.key).toBe(PO_LOOP_LAUNCHERS_SERVICE);
    expect(PO_LOOP_LAUNCHERS_CONTRACT.po).toMatchObject({ id: PO_LOOP_LAUNCHERS_SERVICE, scope: 'session' });
  });

  it('resolves the bound service and nothing once it is released', async () => {
    const scope = await PoServerScope.open('session');
    const launchers = service();
    expect(scope.resolve(PO_LOOP_LAUNCHERS_CONTRACT)).toBeUndefined();
    const release = await scope.bind(PO_LOOP_LAUNCHERS_CONTRACT, launchers);
    expect(scope.resolve(PO_LOOP_LAUNCHERS_CONTRACT)).toBe(launchers);
    await release();
    expect(scope.resolve(PO_LOOP_LAUNCHERS_CONTRACT)).toBeUndefined();
    await scope.dispose();
  });
});
