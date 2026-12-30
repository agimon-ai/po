import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  PoHubChannelConnection,
  PoHubChannelHost,
  PoHubMediaRegistration,
  PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LIVE_VIEW_CLIENT_EVENT } from '../../../src/constants/poBrowse';
import {
  ACK_TIMEOUT_MS,
  createBrowseLiveFrameChannel,
  MAX_VIEWERS_PER_HOST,
} from '../../../src/extensions/workspaces/sessions/(backend)/channel/_lib/browse-live-frame.server';
import { createBrowseManager } from '../../../src/services/browseManager';
import { serveBrowseProfiles } from '../../../src/services/browseProfiles';
import type { DaemonClient } from '../../../src/services/daemonClient';
import { hostPaths } from '../../fixtures/hostPaths';

const run = <A, E>(program: Effect.Effect<A, E>, options?: Effect.RunOptions) => Effect.runPromise(program, options);

const LOCAL_HEADERS = {
  'x-po-api-caller-locality': 'local',
  'x-po-api-caller-step-up': 'not-required',
};

function makeFakeBacking(key: string) {
  let activeViews = 0;
  const close = vi.fn(async () => undefined);
  const backing = {
    key,
    get views() {
      return activeViews;
    },
    tabs: 0,
    view(viewOptions: { onDispose?: (outcome: Promise<void>) => void }) {
      activeViews += 1;
      let disposed = false;
      const dispose = vi.fn(async () => {
        if (disposed) return;
        disposed = true;
        activeViews -= 1;
        const outcome = Promise.resolve();
        viewOptions.onDispose?.(outcome);
        await outcome;
      });
      return {
        tools: [],
        execute: vi.fn(async () => ({ content: [{ type: 'text' as const, text: key }] })),
        dispose,
      };
    },
    close,
  };
  return { backing, close };
}

function makeRegistration(connId: string): PoHubMediaRegistration {
  return {
    verifiedPrincipal: JSON.stringify(['host_owner', 'h1']),
    originHostId: 'h1',
    registrationId: `reg-${connId}`,
    registrationGeneration: 1,
    logicalDeviceId: `dev-${connId}`,
    instanceId: `inst-${connId}`,
    hubConnectionId: connId,
    mediaConnectionId: `media-${connId}`,
  };
}

function makeConnection(connId: string): PoHubChannelConnection {
  return {
    connectionId: connId,
    mediaRegistration: makeRegistration(connId),
    canInteract: () => true,
  };
}

describe('Phase 8 adversarial stress tests (po-browse)', () => {
  let tempRoot: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it('isolates 100 concurrent sessions across environment partitions and survives profile-delete races without readable orphan credential dirs', async () => {
    vi.useRealTimers();
    tempRoot = await mkdtemp(join(tmpdir(), 'po-browse-phase8-partitions-'));
    const environments = Array.from({ length: 10 }, (_, idx) => `env-${idx}`);
    const profileNames = ['work', 'personal'] as const;
    const createdBackings = new Map<string, ReturnType<typeof makeFakeBacking>>();
    const activeCounts = new Map<string, number>();

    // Seed private credential directories per environment/profile.
    const credentialDirFor = (envId: string, profileName: string) => join(tempRoot!, envId, profileName);
    for (const envId of environments) {
      for (const profileName of profileNames) {
        const dir = credentialDirFor(envId, profileName);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700);
        await writeFile(join(dir, 'cookies.json'), JSON.stringify({ envId, profileName }), { mode: 0o600 });
      }
    }

    const manager = createBrowseManager(hostPaths, run, {
      canonicalDirectory: async (dir) => dir,
      hubProfilesDirectory: () => join(tempRoot!, 'hub-forbidden'),
      createBacking: async (opts) => {
        const partitionKey = `${opts.profilesDirectory}::${opts.environmentId ?? 'default'}::${opts.profileName}`;
        const fake = makeFakeBacking(partitionKey);
        createdBackings.set(partitionKey, fake);
        return fake.backing;
      },
    });

    const profileStore = {
      list: vi.fn(async () => []),
      delete: vi.fn(async (name: string) => {
        const [envId, profileName] = name.split('--');
        if (!envId || !profileName) {
          throw new Error(`Profile "${name}" not found`);
        }
        const key = `${envId}::${profileName}`;
        if ((activeCounts.get(key) ?? 0) > 0) {
          throw new Error('Cannot delete an active browser profile');
        }
        await rm(credentialDirFor(envId, profileName), { recursive: true, force: true });
      }),
    } as unknown as Parameters<typeof serveBrowseProfiles>[0] & { delete: ReturnType<typeof vi.fn> };

    // Mount and bind 100 concurrent sessions across 10 environments x 2 profiles.
    const leases = await Promise.all(
      Array.from({ length: 100 }, async (_, idx) => {
        const sessionId = `s-${idx}`;
        const envId = environments[idx % environments.length]!;
        const profileName = profileNames[Math.floor(idx / environments.length) % profileNames.length]!;
        const key = `${envId}::${profileName}`;
        const gen = manager.mountSession(sessionId);
        const view = await manager.createBoundBrowser(
          sessionId,
          {
            profileName,
            profilesDirectory: tempRoot!,
            environmentId: envId,
            allowedOrigins: ['https://example.test'],
            resolveSecret: async () => `secret-${envId}-${profileName}`,
          },
          gen,
        );
        activeCounts.set(key, (activeCounts.get(key) ?? 0) + 1);
        const result = await view.execute('echo', {});
        const text = result.content[0] && 'text' in result.content[0] ? result.content[0].text : '';
        return { sessionId, gen, envId, profileName, key, view, text };
      }),
    );

    // Exactly 20 isolated partition backings (10 environments x 2 profiles).
    expect(createdBackings.size).toBe(20);
    // Zero cross-owner/cross-environment leakage in executed outputs.
    for (const lease of leases) {
      expect(lease.text).toContain(lease.envId);
      expect(lease.text).toContain(lease.profileName);
      expect(lease.text.endsWith(`::${lease.envId}::${lease.profileName}`)).toBe(true);
    }

    // Race profile deletions while all 100 sessions are active: every delete must fail with 409.
    const raceResponses = await Promise.all(
      environments.flatMap((envId) =>
        profileNames.map((profileName) =>
          serveBrowseProfiles(
            profileStore,
            new Request(`http://po.local/profiles/${envId}--${profileName}`, {
              method: 'DELETE',
              headers: LOCAL_HEADERS,
            }),
          ),
        ),
      ),
    );
    expect(raceResponses).toHaveLength(20);
    for (const response of raceResponses) {
      expect(response?.status).toBe(409);
    }

    // Dispose all 100 sessions and verify backing counts return to zero.
    for (const lease of leases) {
      await lease.view.dispose();
      activeCounts.set(lease.key, (activeCounts.get(lease.key) ?? 1) - 1);
      await manager.releaseSession(lease.sessionId, lease.gen);
    }
    await manager.dispose();
    for (const fake of createdBackings.values()) {
      expect(fake.backing.views).toBe(0);
    }

    // After release, deletes succeed and leave zero readable orphan credential dirs.
    const cleanupResponses = await Promise.all(
      environments.flatMap((envId) =>
        profileNames.map((profileName) =>
          serveBrowseProfiles(
            profileStore,
            new Request(`http://po.local/profiles/${envId}--${profileName}`, {
              method: 'DELETE',
              headers: LOCAL_HEADERS,
            }),
          ),
        ),
      ),
    );
    for (const response of cleanupResponses) {
      expect(response?.status).toBe(200);
    }
    for (const envId of environments) {
      for (const profileName of profileNames) {
        await expect(access(credentialDirFor(envId, profileName))).rejects.toThrow();
      }
    }
  });

  it('survives 10,000 live-viewer subscribe/unsubscribe cycles with bounded relay, stable listeners, and slow-consumer close', async () => {
    const scope = { sessionId: 's-stress', cwd: '/repo' } as PoHubSessionScope;
    const connections = new Map<string, PoHubChannelConnection>();
    const directListeners = new Map<string, Set<(value: unknown) => void>>();
    let maxDirectListeners = 0;
    let activeCaptures = 0;
    let peakActiveCaptures = 0;
    let totalCaptures = 0;
    let abortedCaptures = 0;
    let clock = 1_000_000;
    let publishOk = true;

    const client: DaemonClient = {
      contained: false,
      listBrowsers: vi.fn(async () => []),
      fetchFrame: vi.fn(),
      closePage: vi.fn(),
      interact: vi.fn(),
      subscribeFrames: vi.fn((_owner, _pageId, signal, offer) => {
        totalCaptures += 1;
        activeCaptures += 1;
        peakActiveCaptures = Math.max(peakActiveCaptures, activeCaptures);
        // Immediately offer one frame to exercise the relay/credit path.
        offer(1, () => new Uint8Array([1, 2, 3]));
        return new Promise<void>((resolve) => {
          const done = () => {
            abortedCaptures += 1;
            activeCaptures -= 1;
            resolve();
          };
          if (signal.aborted) {
            done();
            return;
          }
          signal.addEventListener('abort', done, { once: true });
        });
      }),
    };

    const host = {
      publish: vi.fn(),
      publishToConnection: vi.fn(() => publishOk),
      onNotice: vi.fn(),
      mediaConnection: (registration: PoHubMediaRegistration) => {
        const conn = connections.get(registration.hubConnectionId);
        if (!conn?.mediaRegistration) return undefined;
        if (conn.mediaRegistration.registrationId !== registration.registrationId) return undefined;
        if (conn.mediaRegistration.registrationGeneration !== registration.registrationGeneration) return undefined;
        return conn;
      },
      directEvents: {
        subscribe: (type: string, sessionId: string, listener: (value: unknown) => void) => {
          const key = `${type}:${sessionId}`;
          let set = directListeners.get(key);
          if (!set) {
            set = new Set();
            directListeners.set(key, set);
          }
          set.add(listener);
          maxDirectListeners = Math.max(maxDirectListeners, set.size);
          return () => {
            set.delete(listener);
            if (set.size === 0) directListeners.delete(key);
          };
        },
      },
    } as unknown as PoHubChannelHost;

    const channel = createBrowseLiveFrameChannel({ now: () => clock });
    const source = channel.start(host);
    source.sessionAdded!(scope);

    const listenerKey = `${LIVE_VIEW_CLIENT_EVENT}:${scope.sessionId}`;
    expect(directListeners.get(listenerKey)?.size).toBe(1);
    for (const listener of directListeners.get(listenerKey) ?? []) {
      listener(client);
    }
    const cycles = 10_000;
    for (let i = 0; i < cycles; i += 1) {
      const connId = `c-${i % 8}`;
      const pageId = `p-${i % 4}`;
      const viewerId = `v-${i}`;
      const conn = makeConnection(connId);
      connections.set(connId, conn);

      const mode = i % 500 === 0 ? 'slow' : i % 3;
      if (mode === 2) {
        publishOk = false;
      }

      channel.receive!(scope, { v: 1, action: 'subscribe', pageId, viewerId }, conn);

      if (mode === 'slow') {
        clock += ACK_TIMEOUT_MS;
        await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS);
      } else if (mode === 0) {
        channel.receive!(scope, { v: 1, action: 'unsubscribe', pageId, viewerId }, conn);
      } else if (mode === 1) {
        channel.disconnected!(conn);
      } else {
        publishOk = true;
      }

      connections.delete(connId);
    }

    expect(totalCaptures).toBe(cycles);
    expect(abortedCaptures).toBe(cycles);
    expect(activeCaptures).toBe(0);
    expect(peakActiveCaptures).toBeLessThanOrEqual(MAX_VIEWERS_PER_HOST);
    expect(maxDirectListeners).toBe(1);

    source.sessionRemoved!(scope.sessionId);
    expect(directListeners.size).toBe(0);
    source.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
