import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createOrgPluginLibrary,
  type OrgLibraryRelease,
  type OrgLibrarySnapshot,
} from '../../src/composition/orgPluginLibrary';
import { createPluginMarketplace } from '../../src/composition/pluginMarketplace';

const directories: string[] = [];
afterEach(async () => {
  for (const dir of directories.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
const bytes = new TextEncoder().encode('independently verified exact archive');
function release(version = '1.0.0'): OrgLibraryRelease {
  return {
    issuer: 'https://cloud.example',
    org: 'org-a',
    name: '@private/test',
    version,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    integrity: `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`,
    size: bytes.length,
    kind: 'agent',
    removed: false,
  };
}
function pin(value: OrgLibraryRelease) {
  const { issuer, org, name, version, sha256, integrity } = value;
  return { issuer, org, name, version, sha256, integrity };
}
async function home() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-org-library-'));
  directories.push(directory);
  let status: {
    signedIn: boolean;
    issuer: string;
    org: string;
    subject?: string;
    verified?: boolean;
    offline?: boolean;
  } = { signedIn: true, issuer: 'https://cloud.example', org: 'org-a' };
  let snapshot: OrgLibrarySnapshot = { origin: status.issuer, org: status.org, releases: [release()] };
  const activation = {
    activate: vi.fn(async (_release: OrgLibraryRelease, _bytes: Uint8Array, commit: () => Promise<void>) => {
      await commit();
    }),
    deactivate: vi.fn(async () => {}),
  };
  const account = {
    status: vi.fn(async () => status),
    list: vi.fn(async () => snapshot),
    download: vi.fn(async () => bytes),
  };
  const options = { fs: createNodePlatform().env(directory), directory, account, activation };
  return {
    service: createOrgPluginLibrary(options),
    options,
    account,
    activation,
    status: (next: typeof status) => {
      status = next;
    },
    releases: (releases: OrgLibraryRelease[]) => {
      snapshot = { ...snapshot, releases };
    },
  };
}
describe('desktop exact org library choices', () => {
  it.each([{ subject: 'bob' }, { offline: true }, { verified: false }, { signedIn: false }])(
    'isolates personal receipts on %o',
    async (change) => {
      const h = await home();
      const personal = { ...release(), personalOwner: 'alice' };
      const status = { signedIn: true, verified: true, issuer: personal.issuer, org: personal.org, subject: 'alice' };
      h.status(status);
      h.releases([personal]);
      await expect(h.service.enable(pin(personal))).rejects.toThrow('not available');
      await h.service.enable({ ...pin(personal), personalOwner: 'alice' });
      expect(h.account.download).toHaveBeenCalledWith(personal);
      expect(await fs.readFile(path.join(h.options.directory, 'org-library-catalog.json'), 'utf8')).not.toContain(
        'alice',
      );
      h.status({ ...status, ...change });
      expect(await h.service.sync()).toMatchObject({ pins: [], releases: [] });
      expect(h.activation.deactivate).toHaveBeenCalledWith(personal);
    },
  );
  it('keeps identical org and personal pins distinct and checks the subject at publication', async () => {
    const h = await home();
    const status = { signedIn: true, verified: true, issuer: release().issuer, org: release().org, subject: 'alice' };
    h.status(status);
    const personal = { ...pin(release()), personalOwner: 'alice' };
    h.releases([release(), { ...release(), ...personal }]);
    await h.service.enable(pin(release()));
    await expect(h.service.enable(personal)).rejects.toThrow('same-named');
    expect((await h.service.disable(personal)).pins[0]?.enabled).toBe(true);
    await h.service.disable(pin(release()));
    h.activation.activate.mockImplementationOnce(async (_release, _bytes, commit) => {
      h.status({ ...status, subject: 'bob' });
      await commit();
    });
    await expect(h.service.enable(personal)).rejects.toThrow('Account changed');
  });
  it('admits only server-stamped local callers on the existing authenticated marketplace handler', async () => {
    const host = await home();
    const handler = createPluginMarketplace({
      fs: host.options.fs,
      homeDirectory: host.options.directory,
      environment: {},
      globalRoot: host.options.directory,
      workspaces: () => [],
      commit: async () => Response.json({}),
      reconcile: async () => {},
      signal: new AbortController().signal,
      orgLibrary: host.service,
    });
    const request = (headers: Record<string, string>, method = 'GET', route = '/org-library', body?: unknown) =>
      handler.fetch(
        new Request(`http://host${route}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    expect((await request({})).status).toBe(401);
    expect(
      (
        await request({
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-device-id': 'phone',
          'x-po-api-caller-step-up': 'verified',
        })
      ).status,
    ).toBe(403);
    const local = {
      'x-po-api-caller-locality': 'local',
      'x-po-api-caller-step-up': 'not-required',
      'content-type': 'application/json',
    };
    expect((await request(local)).status).toBe(200);
    expect((await request(local, 'POST', '/org-library/enable', pin(release()))).status).toBe(200);
    expect((await request(local, 'POST', '/org-library/disable', pin(release()))).status).toBe(200);
  });
  it('responds to inherited account lifecycle invalidation and stops watching at shutdown', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    let changed = () => {};
    const remove = vi.fn();
    Object.assign(host.account, {
      onChanged: (callback: () => void) => {
        changed = callback;
        return remove;
      },
    });
    const controller = new AbortController();
    host.service.start(controller.signal, () => {});
    host.status({ signedIn: false, issuer: 'https://cloud.example', org: 'org-a' });
    changed();
    await vi.waitFor(() => expect(host.activation.deactivate).toHaveBeenCalled());
    controller.abort();
    expect(remove).toHaveBeenCalled();
    expect((await host.service.sync()).pins[0]?.enabled).toBe(false);
  });
  it('keeps previous receipts when staging or reconciliation fails during an explicit update', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.releases([release(), release('2.0.0')]);
    host.activation.activate.mockRejectedValueOnce(new Error('stage failed'));
    await expect(host.service.enable(pin(release('2.0.0')))).rejects.toThrow('stage failed');
    expect((await host.service.sync()).pins[0]?.pin.version).toBe('1.0.0');
    host.activation.activate.mockImplementationOnce(async (_release, _bytes, commit) => {
      await commit();
      throw new Error('reconcile failed');
    });
    await expect(host.service.enable(pin(release('2.0.0')))).rejects.toThrow('reconcile failed');
    expect((await host.service.sync()).pins[0]?.pin.version).toBe('1.0.0');
  });
  it('refuses account changes during publication and requires the activation seam to commit', async () => {
    const host = await home();
    host.activation.activate.mockImplementationOnce(async (_release, _bytes, commit) => {
      host.status({ signedIn: false, issuer: 'https://cloud.example', org: 'org-a' });
      await commit();
    });
    await expect(host.service.enable(pin(release()))).rejects.toThrow('Account changed');
    host.status({ signedIn: true, issuer: 'https://cloud.example', org: 'org-a' });
    host.activation.activate.mockImplementationOnce(async () => {});
    await expect(host.service.enable(pin(release()))).rejects.toThrow('did not commit');
    expect((await host.service.sync()).pins).toEqual([]);
  });
  it('two independent homes see releases disabled and keep local choices separate', async () => {
    const left = await home();
    const right = await home();
    expect((await left.service.sync()).pins).toEqual([]);
    expect((await right.service.sync()).releases).toHaveLength(1);
    await left.service.enable(pin(release()));
    expect((await right.service.sync()).pins).toEqual([]);
    expect((await createOrgPluginLibrary(left.options).sync()).pins[0]?.enabled).toBe(true);
    expect(right.activation.activate).not.toHaveBeenCalled();
  });
  it('retains an exact accepted pin until an explicit update, including restart and offline', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.releases([release(), release('2.0.0')]);
    expect((await host.service.sync()).pins[0]?.pin.version).toBe('1.0.0');
    host.account.list.mockRejectedValueOnce(new TypeError('offline'));
    const offline = await createOrgPluginLibrary(host.options).sync();
    expect(offline.offline).toBe(true);
    expect(offline.pins[0]?.enabled).toBe(true);
    expect(offline.releases).toHaveLength(2);
    await host.service.enable(pin(release('2.0.0')));
    expect((await host.service.sync()).pins.map(({ pin }) => pin.version)).toEqual(['2.0.0']);
  });
  it.each([429, 500, 503])('keeps verified choices during transient service failure %s', async (status) => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.account.list.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status }));
    const state = await host.service.sync();
    expect(state.offline).toBe(true);
    expect(state.pins[0]?.enabled).toBe(true);
  });
  it('marks missing active memberships off after crash recovery rather than treating cached pins as enabled', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    const retain = vi.fn(async () => []);
    Object.assign(host.options.activation, { retain });
    const state = await createOrgPluginLibrary(host.options).sync();
    expect(retain).toHaveBeenCalledWith([release()]);
    expect(state.pins[0]?.enabled).toBe(false);
  });
  it.each([401, 403])('deactivates definitive authority denial %s without treating it as offline', async (status) => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.account.list.mockRejectedValueOnce(Object.assign(new Error('denied'), { status }));
    const result = await host.service.sync();
    expect(result.offline).toBe(false);
    expect(result.pins[0]?.enabled).toBe(false);
    expect(host.activation.deactivate).toHaveBeenCalledWith(release());
  });
  it('deactivates removed releases and replays revocation after restart', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.releases([{ ...release(), removed: true }]);
    expect((await host.service.sync()).pins[0]?.enabled).toBe(false);
    host.activation.deactivate.mockClear();
    await createOrgPluginLibrary(host.options).sync();
    expect(host.activation.deactivate).toHaveBeenCalled();
  });
  it('deactivates sign-out and changed org without contacting a foreign catalog', async () => {
    for (const next of [
      { signedIn: false, issuer: 'https://cloud.example', org: 'org-a' },
      { signedIn: true, issuer: 'https://cloud.example', org: 'org-b' },
    ]) {
      const host = await home();
      await host.service.enable(pin(release()));
      host.status(next);
      if (next.signedIn) host.account.list.mockRejectedValueOnce(new TypeError('offline'));
      expect((await host.service.sync()).pins[0]?.enabled).toBe(false);
    }
  });
  it('refuses unpinned bytes, changed authority and arbitrary request fields before activation', async () => {
    const host = await home();
    await expect(host.service.enable({ ...pin(release()), path: '/tmp/evil' })).rejects.toThrow('only');
    await expect(host.service.enable({ ...pin(release()), org: 'foreign' })).rejects.toThrow('not available');
    host.account.download.mockResolvedValueOnce(new Uint8Array(bytes.length));
    await expect(host.service.enable(pin(release()))).rejects.toThrow('integrity mismatch');
    expect(host.activation.activate).not.toHaveBeenCalled();
    expect((await host.service.sync()).pins).toEqual([]);
  });
  it('cannot enable a cached release offline, even when previously verified', async () => {
    const host = await home();
    await expect(host.service.sync()).resolves.toMatchObject({ releases: [release()] });
    host.account.list.mockRejectedValueOnce(new TypeError('offline'));
    await expect(host.service.enable(pin(release()))).rejects.toThrow('Reconnect to verify');
    expect(host.account.download).not.toHaveBeenCalled();
    expect(host.activation.activate).not.toHaveBeenCalled();
  });

  it('reports an empty offline catalog on first use', async () => {
    const host = await home();
    host.account.list.mockRejectedValueOnce(new TypeError('offline'));
    await expect(host.service.sync()).resolves.toMatchObject({
      releases: [],
      pins: [],
      offline: true,
      signedIn: true,
      verified: false,
      unavailable: false,
    });
  });

  it('rejects a snapshot for another organization instead of replacing the verified cache', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.account.list.mockResolvedValueOnce({ origin: release().issuer, org: 'foreign', releases: [] });
    await expect(host.service.sync()).rejects.toThrow('Organization authority changed');
    host.account.list.mockRejectedValueOnce(new TypeError('offline'));
    await expect(host.service.sync()).resolves.toMatchObject({
      releases: [release()],
      pins: [{ pin: release(), enabled: true }],
      offline: true,
      signedIn: true,
      verified: false,
      unavailable: false,
    });
    expect(host.activation.deactivate).not.toHaveBeenCalled();
  });

  it('rechecks account authority after download, before any staging or provenance write', async () => {
    const host = await home();
    host.account.download.mockImplementationOnce(async () => {
      host.status({ signedIn: true, issuer: release().issuer, org: 'foreign' });
      return bytes;
    });
    await expect(host.service.enable(pin(release()))).rejects.toThrow('Account changed while enabling');
    expect(host.activation.activate).not.toHaveBeenCalled();
    await expect(fs.readFile(path.join(host.options.directory, 'org-library-pins.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('round-trips admitted release metadata through cached catalogs and receipts', async () => {
    const host = await home();
    const desktop: OrgLibraryRelease = {
      ...release(),
      compiledWasm: ['dist/plugin.wasm'],
      uploader: 'maintainer',
      cloud: { status: 'desktop-only', reason: 'Requires desktop runtime' },
    };
    const ready: OrgLibraryRelease = { ...release('2.0.0'), cloud: { status: 'ready' } };
    host.releases([desktop, ready]);
    await host.service.enable(pin(desktop));
    host.account.list.mockRejectedValueOnce(new TypeError('offline'));
    await expect(createOrgPluginLibrary(host.options).sync()).resolves.toMatchObject({
      releases: [desktop, ready],
      pins: [{ pin: desktop, enabled: true }],
      offline: true,
      signedIn: true,
      verified: false,
      unavailable: false,
    });
  });

  it.each([
    { label: 'a non-list', compiledWasm: 'plugin.wasm' },
    { label: 'too many entries', compiledWasm: Array.from({ length: 33 }, (_, i) => `${i}.wasm`) },
    { label: 'a non-Wasm entry', compiledWasm: ['plugin.js'] },
  ])('rejects compiled Wasm metadata with $label before downloading', async ({ compiledWasm }) => {
    const host = await home();
    // The account's transport can return malformed data despite its static type.
    host.releases([Object.assign(release(), { compiledWasm })]);
    await expect(host.service.enable(pin(release()))).rejects.toThrow('Invalid organization release');
    expect(host.account.download).not.toHaveBeenCalled();
    expect(host.activation.activate).not.toHaveBeenCalled();
  });

  it.each([
    { version: 2, receipts: [] },
    { version: 1, receipts: [{ pin: release(), enabled: 'true' }] },
  ])('fails closed on invalid persisted provenance: %j', async (provenance) => {
    const host = await home();
    await fs.writeFile(path.join(host.options.directory, 'org-library-pins.json'), JSON.stringify(provenance));
    await expect(host.service.sync()).rejects.toThrow('Invalid local plugin provenance');
    expect(host.account.list).not.toHaveBeenCalled();
    expect(host.activation.activate).not.toHaveBeenCalled();
  });

  it('does not discard a pin or treat malformed server metadata as offline', async () => {
    const host = await home();
    await host.service.enable(pin(release()));
    host.releases([{ ...release(), sha256: 'invalid' }]);
    await expect(host.service.sync()).rejects.toThrow('Invalid exact plugin pin');
    host.releases([release()]);
    expect((await host.service.sync()).pins[0]?.enabled).toBe(true);
  });

  it('treats a 404 list response as nonfatal unavailable and blocks enable', async () => {
    const host = await home();
    host.account.list.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    await expect(host.service.sync()).resolves.toMatchObject({
      releases: [],
      pins: [],
      offline: false,
      signedIn: true,
      verified: true,
      unavailable: true,
    });
    await expect(host.service.enable(pin(release()))).rejects.toMatchObject({ status: 503, unavailable: true });
  });

  it('fences out a child commit when broker.lock generation advances before commit', async () => {
    const { acquireBrokerLock, BrokerLockLostError } = await import('@agimon-ai/po-host-node');
    const host = await home();
    const alive = new Set<number>([3001, 3002]);
    const isProcessAlive = (pid: number) => alive.has(pid);
    const oldLock = await acquireBrokerLock(host.options.directory, { parentPid: 3001, isProcessAlive });
    expect(oldLock).toBeDefined();

    const guarded = createOrgPluginLibrary({
      ...host.options,
      brokerLock: oldLock,
      activation: {
        ...host.activation,
        activate: async (_release, _bytes, commit) => {
          // Simulate old parent dying and successor advancing broker.lock generation while child is paused at commit.
          alive.delete(3001);
          const successor = await acquireBrokerLock(host.options.directory, { parentPid: 3002, isProcessAlive });
          expect(successor?.generation).toBe(2);
          await commit();
        },
      },
    });
    await expect(guarded.enable(pin(release()))).rejects.toBeInstanceOf(BrokerLockLostError);
    await expect(fs.readFile(path.join(host.options.directory, 'org-library-pins.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('rejects enable when unverified, offline after download, or offline at commit, and rolls back on post-commit error', async () => {
    const host = await home();
    await host.service.enable(pin(release()));

    // Offline status on sync returns cached releases without calling list().
    host.status({ signedIn: true, issuer: release().issuer, org: release().org, offline: true } as never);
    await expect(host.service.sync()).resolves.toMatchObject({
      offline: true,
      signedIn: true,
      verified: false,
      unavailable: false,
    });
    await expect(host.service.enable(pin(release()))).rejects.toMatchObject({ status: 503, offline: true });

    // Unverified account blocks enable with 401.
    host.status({ signedIn: true, issuer: release().issuer, org: release().org, verified: false } as never);
    await expect(host.service.enable(pin(release()))).rejects.toMatchObject({ status: 401 });

    // Offline transition after download blocks activation with 503.
    host.status({ signedIn: true, issuer: release().issuer, org: release().org });
    host.account.download.mockImplementationOnce(async () => {
      host.status({ signedIn: true, issuer: release().issuer, org: release().org, offline: true } as never);
      return bytes;
    });
    await expect(host.service.enable(pin(release()))).rejects.toMatchObject({ status: 503, offline: true });

    // Offline transition inside commit blocks commit with 503.
    host.status({ signedIn: true, issuer: release().issuer, org: release().org });
    host.activation.activate.mockImplementationOnce(async (_release, _bytes, commit) => {
      host.status({ signedIn: true, issuer: release().issuer, org: release().org, offline: true } as never);
      await commit();
    });
    await expect(host.service.enable(pin(release()))).rejects.toMatchObject({ status: 503, offline: true });

    // Post-commit activation failure rolls back persisted pins to previous state.
    host.status({ signedIn: true, issuer: release().issuer, org: release().org });
    const v2 = release('2.0.0');
    host.releases([release(), v2]);
    host.activation.activate.mockImplementationOnce(async (_release, _bytes, commit) => {
      await commit();
      throw new Error('post-commit failure');
    });
    await expect(host.service.enable(pin(v2))).rejects.toThrow('post-commit failure');
    expect((await host.service.sync()).pins.map(({ pin: p }) => p.version)).toEqual(['1.0.0']);
  });

  it('preserves cached releases on transient list errors, rethrows non-transient errors, and handles start notices and pre-aborted signals', async () => {
    const host = await home();
    await host.service.sync();

    const timeoutError = new Error('request timed out');
    timeoutError.name = 'TimeoutError';
    for (const err of [
      new TypeError('network down'),
      timeoutError,
      Object.assign(new Error('rate limited'), { status: 429 }),
      Object.assign(new Error('upstream down'), { status: 503 }),
    ]) {
      host.account.list.mockRejectedValueOnce(err);
      const state = await host.service.sync();
      expect(state.offline).toBe(true);
      expect(state.verified).toBe(false);
    }

    host.account.list.mockRejectedValueOnce(Object.assign(new Error('bad request'), { status: 400 }));
    await expect(host.service.sync()).rejects.toThrow('bad request');

    const notices: string[] = [];
    host.account.list.mockRejectedValueOnce(Object.assign(new Error('fatal sync failure'), { status: 400 }));
    const controller = new AbortController();
    const stop = host.service.start(controller.signal, (msg) => notices.push(msg));
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    expect(notices.some((msg) => msg.includes('fatal sync failure'))).toBe(true);

    const aborted = new AbortController();
    aborted.abort();
    const stopAborted = host.service.start(aborted.signal, () => {});
    stopAborted();
  });
});
