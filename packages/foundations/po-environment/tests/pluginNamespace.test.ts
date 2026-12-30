import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { EnvironmentStatus, PoEnvironmentService } from '../src/exports/contract';
import { createEnvironmentNamespace } from '../src/services/environmentNamespace';

const DEVELOPMENT = { id: 'dev-id', key: 'development', label: 'Development' };
const PRODUCTION = { id: 'prod-id', key: 'production', label: 'Production' };

function fixture(environment?: PoEnvironmentService) {
  const lifetime = new AbortController();
  const request = new AbortController();
  const available = vi.fn();
  let dispose: () => void | Promise<void> = () => undefined;
  const service = environment ?? {
    resolve: vi.fn(async () => ({ profile: { ...PRODUCTION }, source: 'session' as const, generation: 7 })),
    snapshot: vi.fn(async () => ({
      revision: 3,
      default: { ...DEVELOPMENT },
      profiles: [{ ...DEVELOPMENT }, { ...PRODUCTION }],
      deleted: [],
    })),
    subscribe: vi.fn(() => () => undefined),
  };
  const run: PoCodemodeRun = {
    sessionId: 'session',
    signal: request.signal,
    onDispose(fn) {
      dispose = fn;
    },
  };
  let bound: PoEnvironmentService | undefined = service;
  const namespace = createEnvironmentNamespace({
    invocation: { runExit: Effect.runPromiseExit },
    sessionId: 'session',
    signal: lifetime.signal,
    environment: () => bound,
    assertAvailable: available,
  });
  const bind = () => namespace.bind(run) as { status(input?: unknown): Promise<EnvironmentStatus> };
  return {
    namespace,
    run,
    bind,
    service,
    available,
    lifetime,
    request,
    dispose: () => dispose(),
    unbind: () => {
      bound = undefined;
    },
  };
}

describe('environment namespace', () => {
  it('advertises exactly the read member and reports the session profile without ids', async () => {
    const f = fixture();
    const members = f.bind();
    expect(Object.getPrototypeOf(members)).toBeNull();
    expect(Object.keys(members)).toEqual(['status']);
    expect(f.namespace.declarations).toContain('status(');
    const status = await members.status();
    expect(status).toEqual({
      sessionId: 'session',
      active: { key: 'production', label: 'Production' },
      source: 'session',
      generation: 7,
      default: { key: 'development', label: 'Development' },
      profiles: [
        { key: 'development', label: 'Development' },
        { key: 'production', label: 'Production' },
      ],
    });
    expect(f.service.resolve).toHaveBeenCalledWith('session', expect.any(AbortSignal));
  });

  it('refuses a foreign session before work', () => {
    const f = fixture();
    expect(() => f.namespace.bind({ ...f.run, sessionId: 'other' })).toThrow(/session/);
    expect(f.service.resolve).not.toHaveBeenCalled();
  });

  it('validates arguments before calling the service', async () => {
    const f = fixture();
    await expect(f.bind().status({ unexpected: true })).rejects.toThrow(/arguments/);
    expect(f.service.resolve).not.toHaveBeenCalled();
  });

  it('says po-environment is unavailable instead of guessing a profile', async () => {
    const f = fixture();
    f.unbind();
    await expect(f.bind().status()).rejects.toThrow(/po-environment is unavailable/);
  });

  it('refuses disposed runs', async () => {
    const f = fixture();
    const members = f.bind();
    await f.dispose();
    await expect(members.status()).rejects.toThrow(/disposed/);
  });

  it.each(['lifetime', 'request'] as const)('honours %s cancellation before and after binding', async (key) => {
    const f = fixture();
    const members = f.bind();
    f[key].abort(new Error('cancelled'));
    await expect(members.status()).rejects.toThrow('cancelled');
    expect(() => f.bind()).toThrow('cancelled');
  });

  it('interrupts an in-flight read when the run is disposed', async () => {
    const f = fixture();
    const resolve = vi.mocked(f.service.resolve).mockImplementation(() => new Promise(() => {}));
    const reading = f.bind().status();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    await f.dispose();
    await expect(reading).rejects.toThrow(/disposed/);
    expect(resolve.mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it('rechecks availability after the read', async () => {
    const f = fixture();
    vi.mocked(f.service.snapshot).mockImplementationOnce(async () => {
      f.available.mockImplementation(() => {
        throw new Error('unavailable');
      });
      return { revision: 1, default: { ...DEVELOPMENT }, profiles: [{ ...DEVELOPMENT }], deleted: [] };
    });
    await expect(f.bind().status()).rejects.toThrow('unavailable');
  });
});
