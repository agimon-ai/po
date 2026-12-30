import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { Effect, Exit, Layer, Scope } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService } from '../../src/schemas/mode';
import type { ModeOwner } from '../../src/services/modeDefinition';
import { serverModes } from '../../src/services/serverRegistration';

/**
 * The generic plugin lifecycle these tests once covered (defineServerPlugin ordering, rollback and
 * abort) moved to po-core's PoServerScope with the Effect cutover; po-mode keeps what it owns: the
 * mode registrations serverModes ties to the enclosing root's scope.
 */
function fixture() {
  const events: string[] = [];
  const handle = {
    publish: vi.fn(),
    getState: vi.fn(),
    dispose() {
      events.push('handle');
    },
  };
  const registerOwner = vi.fn((_owner: Parameters<ModeCatalogService['registerOwner']>[0]) => handle);
  const subscribeSelection = vi.fn((_listener: () => void) => () => {
    events.push('unsubscribe');
  });
  const assertActive = vi.fn();
  const agentContext = { sessionId: 's' };
  const host = { assertActive, subscribeSelection, context: agentContext } as unknown as PoHeadlessHostService;
  const catalog = { registerOwner } as unknown as ModeCatalogService;
  const layer = Layer.mergeAll(Layer.succeed(PoHeadlessHost, host), Layer.succeed(PO_MODE_CATALOG_CONTRACT, catalog));
  return { events, handle, registerOwner, subscribeSelection, assertActive, agentContext, layer };
}

async function mount(effect: Effect.Effect<void, never, Scope.Scope>) {
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(Scope.provide(scope)(effect));
  return () => Effect.runPromise(Scope.close(scope, Exit.void));
}

describe('serverModes', () => {
  it('owns mode handles and detaches the owner on shutdown', async () => {
    const test = fixture();
    const mode = {
      definition: { descriptor: { id: 'trace' }, handleAction: vi.fn() },
      state: vi.fn(),
      attach: vi.fn(),
      publish: vi.fn(),
      detach() {
        test.events.push('detach');
      },
    } as unknown as ModeOwner;
    const close = await mount(Effect.provide(serverModes([mode], 'mode'), test.layer));
    expect(mode.attach).toHaveBeenCalledWith(test.handle);
    test.subscribeSelection.mock.calls[0]![0]();
    expect(mode.publish).toHaveBeenCalledOnce();
    await close();
    expect(test.events).toEqual(['unsubscribe', 'detach', 'handle']);
  });

  it('checks the owning package is active before running a plain mode action', async () => {
    const test = fixture();
    const handleAction = vi.fn();
    const mode = { descriptor: { id: 'plain' }, handleAction } as unknown as Parameters<typeof serverModes>[0][number];
    const close = await mount(Effect.provide(serverModes([mode], '@test/owner'), test.layer));
    const registered = test.registerOwner.mock.calls[0]![0];
    await registered.handleAction('go', { a: 1 }, { operationId: 'op' } as never);
    expect(test.assertActive).toHaveBeenCalledWith('@test/owner');
    expect(handleAction).toHaveBeenCalledWith('go', { a: 1 }, { operationId: 'op', context: test.agentContext });
    expect(test.subscribeSelection).not.toHaveBeenCalled();
    await close();
    expect(test.events).toEqual(['handle']);
  });

  it('refuses a mode action when the owning package is inactive', async () => {
    const test = fixture();
    test.assertActive.mockImplementation(() => {
      throw new Error('inactive');
    });
    const handleAction = vi.fn();
    const mode = { descriptor: { id: 'plain' }, handleAction } as unknown as Parameters<typeof serverModes>[0][number];
    const close = await mount(Effect.provide(serverModes([mode], '@test/owner'), test.layer));
    const registered = test.registerOwner.mock.calls[0]![0];
    expect(() => registered.handleAction('go', {}, {} as never)).toThrow('inactive');
    expect(handleAction).not.toHaveBeenCalled();
    await close();
  });
});
