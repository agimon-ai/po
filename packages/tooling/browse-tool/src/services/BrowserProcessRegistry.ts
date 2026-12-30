import type { RegistryClient } from '@agimon-ai/po-registry-client';

import type { BrowserMode } from './BrowserService.js';

export interface BrowserProcessRegistration {
  browserId: string;
  profileName?: string;
  userDataDir: string;
  pid: number;
  serverPid: number;
  mode: BrowserMode;
}

function resource(browserId: string) {
  return { tool: 'browse-tool', resourceKey: 'browser:' + browserId } as const;
}

/** Only the registering runtime holds the release credential. Recovery and signalling stay host-private. */
export class BrowserProcessRegistry {
  private readonly owned = new Map<
    string,
    { leaseId: string; generation: number; leaseToken: string; pid: number; serverPid: number }
  >();
  constructor(private readonly client: RegistryClient) {}

  async registerBrowserProcess({
    browserId,
    pid,
    serverPid,
    profileName,
    userDataDir,
    mode,
  }: BrowserProcessRegistration): Promise<void> {
    const leaseToken = globalThis.crypto.randomUUID();
    const lease = await this.client.request('process/register', {
      ...resource(browserId),
      idempotencyKey: globalThis.crypto.randomUUID(),
      pid,
      leaseToken,
      browser: { ...(profileName ? { profileName } : {}), userDataDir, mode },
    });
    this.owned.set(browserId, { ...lease, leaseToken, pid, serverPid });
  }

  async releaseBrowserProcess(browserId: string, options: { pid?: number } = {}): Promise<void> {
    const lease = this.owned.get(browserId);
    if (!lease || (options.pid !== undefined && options.pid !== lease.pid)) return;
    const { leaseId, generation, leaseToken } = lease;
    await this.client.request('process/release', {
      ...resource(browserId),
      idempotencyKey: globalThis.crypto.randomUUID(),
      leaseId,
      generation,
      leaseToken,
    });
    if (this.owned.get(browserId) === lease) this.owned.delete(browserId);
  }

  async findBrowserProcess(browserId: string) {
    const { browser } = await this.client.request('browser/lookup', resource(browserId));
    if (!browser) return undefined;
    const { pid, leaseId, ...metadata } = browser;
    const owned = this.owned.get(browserId);
    const serverPid = owned?.leaseId === leaseId && owned.pid === pid ? owned.serverPid : undefined;
    return { pid, metadata: { ...metadata, browserId, serverPid } };
  }
}
