import { writePrivateAtomicJsonAsync } from '@agimon-ai/po-config/atomicJson';
import type { PoHostProcessService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, createSerialRunner, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { type Path, Effect, Semaphore } from 'effect';

import {
  parseSessionPeerConfig,
  readSessionPeerConfigAsync,
  sessionPeerConfigPath,
  type SessionPeerConfig,
} from '../peerTransport';
import type { SessionPeers } from './type';

export const PO_SESSION_PEERS_SERVICE = 'po/session-peers';
export const PO_SESSION_PEERS_CONTRACT = defineServiceContract<SessionPeers>()('po/session-peers', {
  scope: 'host',
  description: 'Host links: this host identity and the linked peer hosts sessions may reach.',
});

/** Link URLs are routing hints, never identity or authorization. */
export function peerOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new TypeError('Host links require an HTTPS origin.');
  return url.origin;
}

/** One host-owned snapshot, updated only after its private atomic write succeeds. */
export async function createSessionPeers(options: {
  path: Path.Path;
  fs: FileSystem;
  homeDirectory: string;
  environment?: Readonly<Record<string, string | undefined>>;
  runWrite?: <A>(work: Effect.Effect<A>) => Promise<A>;
  hostProcess?: Pick<PoHostProcessService, 'fileMode'>;
}): Promise<SessionPeers & { close(): Promise<void> }> {
  let current = await readSessionPeerConfigAsync(
    options.path,
    options.fs,
    options.homeDirectory,
    BACKGROUND_CONTEXT,
    options.environment,
    options.hostProcess,
  );
  if (
    !current &&
    getOrThrow(
      await options.fs.exists(
        sessionPeerConfigPath(options.path, options.homeDirectory, options.environment),
        BACKGROUND_CONTEXT,
      ),
    )
  )
    throw new Error('Existing peer configuration is invalid or not private. Refusing to replace it.');
  const lane = Semaphore.makeUnsafe(1);
  const fallback = createSerialRunner().forKey('peers');
  const pending = new Set<Promise<unknown>>();
  const listeners = new Set<() => void>();
  let closed = false;
  const update = async <A>(run: () => Promise<A>): Promise<A> => {
    const write = async () => {
      if (closed) throw new Error('Host links are closed.');
      return await run();
    };
    const work = options.runWrite
      ? options.runWrite(lane.withPermits(1)(Effect.promise(write).pipe(Effect.uninterruptible)))
      : fallback(write);
    pending.add(work);
    try {
      return await work;
    } finally {
      pending.delete(work);
    }
  };
  const initial = (): SessionPeerConfig => current ?? { version: 1, hostId: crypto.randomUUID(), peers: [] };
  const write = async (next: SessionPeerConfig): Promise<void> => {
    const validated = parseSessionPeerConfig(JSON.stringify(next));
    if (!validated) throw new TypeError('Invalid host link configuration.');
    await writePrivateAtomicJsonAsync(
      options.fs,
      sessionPeerConfigPath(options.path, options.homeDirectory, options.environment),
      validated,
      BACKGROUND_CONTEXT,
      options.path,
    );
    current = validated;
    for (const listener of listeners) listener();
  };
  return {
    current: () => (current === undefined ? undefined : structuredClone(current)),
    identity: () =>
      update(async () => {
        if (!current) await write(initial());
        return structuredClone(current!);
      }),
    link: (peer) =>
      update(async () => {
        const config = initial();
        if (
          config.revoked?.some((entry) => entry.hostId === peer.hostId && entry.linkGeneration === peer.linkGeneration)
        )
          throw new Error('This link was revoked.');
        if (config.peers.some((entry) => entry.hostId === peer.hostId)) throw new Error('Host is already linked.');
        await write({ ...config, peers: [...config.peers, { ...peer, url: peerOrigin(peer.url) }] });
      }),
    unlink: (hostId, generation) =>
      update(async () => {
        const config = initial();
        const peer = config.peers.find((entry) => entry.hostId === hostId);
        if (generation !== undefined && peer?.linkGeneration !== generation) return;
        const linkGeneration = peer?.linkGeneration ?? generation ?? 'legacy';
        await write({
          ...config,
          peers: config.peers.filter((entry) => entry.hostId !== hostId),
          revoked: [
            ...(config.revoked ?? []).filter(
              (entry) => entry.hostId !== hostId || entry.linkGeneration !== linkGeneration,
            ),
            { hostId, linkGeneration },
          ],
        });
      }),
    rebind: (hostId, url, urlGeneration) =>
      update(async () => {
        const config = initial();
        const peer = config.peers.find((entry) => entry.hostId === hostId);
        if (!peer || !Number.isSafeInteger(urlGeneration) || urlGeneration <= (peer.urlGeneration ?? 0)) return false;
        const origin = peerOrigin(url);
        await write({
          ...config,
          peers: config.peers.map((entry) => (entry === peer ? { ...peer, url: origin, urlGeneration } : entry)),
        });
        return true;
      }),
    announce: (url) =>
      update(async () => {
        const config = initial();
        const announcedUrl = peerOrigin(url);
        if (config.self?.announcedUrl !== announcedUrl)
          await write({ ...config, self: { announcedUrl, urlGeneration: (config.self?.urlGeneration ?? 0) + 1 } });
        return structuredClone(current!);
      }),
    async close() {
      closed = true;
      listeners.clear();
      await Promise.allSettled(pending);
    },
    subscribe(listener) {
      if (closed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type { SessionPeers } from './type';
