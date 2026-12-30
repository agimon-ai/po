import { describe, expect, it, vi } from 'vitest';

import { followOptional, isMissingPackage } from '../../../src/services/optionalPackage';

const contract = { name: 'po/example' } as never;
const missing = (name: string) =>
  Object.assign(new Error(`Cannot find package '${name}' imported from here`), { code: 'ERR_MODULE_NOT_FOUND' });

describe('followOptional', () => {
  it('follows the contract once the optional package loads', async () => {
    const stopFollow = vi.fn();
    const follow = vi.fn(() => stopFollow);
    const stop = followOptional({
      scope: { follow },
      packageName: '@x/opt',
      load: async () => ({ contract }),
      contract: (module) => module.contract,
      attach: () => undefined,
      onError: () => undefined,
    });
    await vi.waitFor(() => expect(follow).toHaveBeenCalledWith(contract, expect.any(Function)));
    stop();
    expect(stopFollow).toHaveBeenCalled();
  });

  it('attaches nothing and reports nothing when the package is not installed', async () => {
    const follow = vi.fn();
    const onError = vi.fn();
    followOptional({
      scope: { follow },
      packageName: '@x/opt',
      load: () => Promise.reject(missing('@x/opt')),
      contract: () => contract,
      attach: () => undefined,
      onError,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(follow).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports a broken install instead of treating it as absent', async () => {
    const onError = vi.fn();
    followOptional({
      scope: { follow: vi.fn() },
      packageName: '@x/opt',
      // A dependency of the optional package is missing, not the package itself.
      load: () => Promise.reject(missing('@x/inner')),
      contract: () => contract,
      attach: () => undefined,
      onError,
    });
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
  });

  it('does not follow after an early stop', async () => {
    const follow = vi.fn();
    const stop = followOptional({
      scope: { follow },
      packageName: '@x/opt',
      load: async () => ({ contract }),
      contract: (module) => module.contract,
      attach: () => undefined,
      onError: () => undefined,
    });
    stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(follow).not.toHaveBeenCalled();
  });

  it('recognises only module-not-found for the named package', () => {
    expect(isMissingPackage(missing('@x/opt'), '@x/opt')).toBe(true);
    expect(isMissingPackage(missing('@x/other'), '@x/opt')).toBe(false);
    expect(isMissingPackage(new Error('@x/opt exploded'), '@x/opt')).toBe(false);
  });
});
