import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import {
  parseSessionPeerConfig,
  readSessionPeerConfigAsync,
  sessionPeerConfigPath,
} from '../../../src/services/peerTransport';
import { createSessionPeers } from '../../../src/services/sessionPeers';

const testPath = createNodePlatform().path;

const platform = createNodePlatform();
const homes: string[] = [];
const peer = {
  hostId: 'other',
  url: 'https://other.example',
  secret: 's'.repeat(43),
  linkGeneration: 'generation',
  allowedSessionIds: [],
  allowedVoiceSessionIds: [],
};
async function open() {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-links-store-'));
  homes.push(homeDirectory);
  return {
    homeDirectory,
    peers: await createSessionPeers({ path: testPath, fs: platform.env(homeDirectory), homeDirectory }),
  };
}
afterEach(() => {
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe('sessionPeers', () => {
  it('loads once, atomically writes private compatible JSON and serializes concurrent updates', async () => {
    const { peers, homeDirectory } = await open();
    expect(peers.current()).toBeUndefined();
    await Promise.all([peers.link(peer), peers.link({ ...peer, hostId: 'third' })]);
    const file = sessionPeerConfigPath(testPath, homeDirectory);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['peers.json']);
    expect(
      await readSessionPeerConfigAsync(
        testPath,
        platform.env(homeDirectory),
        homeDirectory,
        BACKGROUND_CONTEXT,
        undefined,
        platform.hostProcess,
      ),
    ).toEqual(peers.current());
    const config = peers.current()!;
    expect(config.peers).toHaveLength(2);
    const detached = peers.current()!;
    (detached.peers as unknown[]).pop();
    expect(peers.current()!.peers).toHaveLength(2);
    expect(await peers.identity()).toEqual(config);
    fs.writeFileSync(file, 'invalid');
    expect(peers.current()).toEqual(config);
    await expect(
      createSessionPeers({ path: testPath, fs: platform.env(homeDirectory), homeDirectory }),
    ).rejects.toThrow('Refusing to replace');
  });

  it('persists tombstones and excludes a resurrected generation without blocking a new link', async () => {
    const { peers, homeDirectory } = await open();
    await peers.link(peer);
    await peers.unlink(peer.hostId);
    const config = peers.current()!;
    expect(config.revoked).toEqual([{ hostId: 'other', linkGeneration: 'generation' }]);
    expect(parseSessionPeerConfig(JSON.stringify({ ...config, peers: [peer] }))!.peers).toEqual([]);
    await expect(peers.link(peer)).rejects.toThrow('revoked');
    await peers.link({ ...peer, linkGeneration: 'new-generation' });
    await peers.unlink(peer.hostId, 'generation');
    expect(peers.current()!.peers).toHaveLength(1);
    const reopened = await createSessionPeers({ path: testPath, fs: platform.env(homeDirectory), homeDirectory });
    expect(reopened.current()).toEqual(peers.current());
  });

  it('accepts only newer own-peer URL generations and increments local announcements once', async () => {
    const { peers } = await open();
    await peers.link(peer);
    expect(await peers.rebind('unknown', 'https://new.example', 1)).toBe(false);
    expect(await peers.rebind(peer.hostId, 'https://new.example', 1)).toBe(true);
    expect(await peers.rebind(peer.hostId, 'https://old.example', 1)).toBe(false);
    await expect(peers.rebind(peer.hostId, 'http://insecure.example', 2)).rejects.toThrow('HTTPS');
    await expect(peers.rebind(peer.hostId, 'https://valid.example/path', 2)).rejects.toThrow('origin');
    expect((await peers.announce('https://self.example')).self?.urlGeneration).toBe(1);
    expect((await peers.announce('https://self.example')).self?.urlGeneration).toBe(1);
    expect((await peers.announce('https://rotated.example')).self?.urlGeneration).toBe(2);
  });
});
