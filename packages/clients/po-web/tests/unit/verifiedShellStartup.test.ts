// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import { needsVerifiedShellReload } from '../../src/web/lib/pluginRuntime';

const mocks = vi.hoisted(() => ({ activate: vi.fn(), compositions: vi.fn() }));
vi.mock('../../src/pwa/workerClient', () => ({ activateVerifiedBundle: mocks.activate }));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/sealedSession', () => ({
  sealedHttpSession: { fetch: mocks.compositions },
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function coldPage(revision: number) {
  const entry = document.createElement('script');
  entry.type = 'module';
  entry.src = '/assets/shell-packaged.js';
  document.body.append(entry);
  const worker = { register: vi.fn(), controller: null as object | null };
  vi.stubGlobal('navigator', { serviceWorker: worker });
  mocks.compositions.mockResolvedValue(Response.json({ shell: { publicKey: 'local', revision }, workspaces: [] }));
  mocks.activate.mockImplementation(async () => {
    worker.controller = {};
    return { ok: true, revision };
  });
  return worker;
}

describe('local shell startup', () => {
  it.each(['compositions', 'index'])('aborts a stalled %s request and allows a fresh startup', async (stage) => {
    coldPage(7);
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const stalled = (_url: string, init: RequestInit) => {
      expect(init.signal).toBe(deadline.signal);
      const pending = new Promise<never>((_, reject) => {
        deadline.signal.addEventListener('abort', () => reject(deadline.signal.reason), { once: true });
      });
      deadline.abort(new DOMException('Startup timed out', 'TimeoutError'));
      return pending;
    };
    const index = vi.fn();
    vi.stubGlobal('fetch', index);
    if (stage === 'compositions') mocks.compositions.mockImplementationOnce(stalled);
    else index.mockImplementationOnce(stalled);
    try {
      await expect(needsVerifiedShellReload()).rejects.toMatchObject({ name: 'TimeoutError' });
      if (stage === 'compositions') {
        expect(mocks.activate).not.toHaveBeenCalled();
        expect(index).not.toHaveBeenCalled();
      }
    } finally {
      timeout.mockRestore();
    }
    coldPage(8);
    index.mockResolvedValueOnce(new Response('<script type="module" src="/assets/shell-packaged.js"></script>'));
    expect(await needsVerifiedShellReload()).toBe(false);
  });
  it.each([
    ['signed', true, 1],
    ['packaged', false, 2],
  ] as const)('compares the %s entry only after activation', async (name, reload, revision) => {
    const worker = coldPage(revision);
    vi.stubGlobal('fetch', async (url: string) => {
      expect(worker.controller).not.toBeNull();
      expect(url).toBe('/index.html');
      return new Response('<script type="module" crossorigin src="/assets/shell-' + name + '.js"></script>');
    });
    expect(await needsVerifiedShellReload()).toBe(reload);
    expect(mocks.activate).toHaveBeenCalledWith({ publicKey: 'local', minimumRevision: revision });
    expect(await needsVerifiedShellReload()).toBe(false);
    expect(mocks.compositions).toHaveBeenCalledTimes(1);
  });

  it('checks a controlled page served from the previous build before importing new plugins', async () => {
    const worker = coldPage(4);
    worker.controller = {};
    vi.stubGlobal('fetch', async () => new Response('<script type="module" src="/assets/shell-new.js"></script>'));
    expect(await needsVerifiedShellReload()).toBe(true);
    expect(mocks.activate).toHaveBeenCalledWith({ publicKey: 'local', minimumRevision: 4 });
  });
  it('does not read an unverified index after refusal', async () => {
    coldPage(3);
    mocks.activate.mockResolvedValueOnce({ ok: false, code: 'invalid', message: 'invalid' });
    const fetchIndex = vi.fn();
    vi.stubGlobal('fetch', fetchIndex);
    await expect(needsVerifiedShellReload()).rejects.toThrow('refused');
    expect(fetchIndex).not.toHaveBeenCalled();
  });
});
