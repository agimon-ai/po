import fs from 'node:fs';

import { sessionPeerConfigPath, type SessionPeerConfig, type SessionPeerReplayGuardAsync } from '@agimon-ai/po-network';
import type { Path } from 'effect';

/** Stand-in for one host's network service. The repository's durability is tested in po-network. */
export function peerReplay(): () => SessionPeerReplayGuardAsync {
  const signatures = new Set<string>();
  return () => ({
    async admitResult(request: Request) {
      return (await this.admit(request)) ? 'accepted' : 'replayed';
    },
    async admit(request) {
      const signature = request.headers.get('x-po-session-signature');
      if (!signature || signatures.has(signature)) return false;
      signatures.add(signature);
      return true;
    },
  });
}

/** Test-only synchronous reader for fixture peers.json files written by unit tests. */
export function readTestPeerConfig(hostPath: Path.Path): (homeDirectory: string) => SessionPeerConfig | undefined {
  return (homeDirectory: string) => {
    try {
      const file = sessionPeerConfigPath(hostPath, homeDirectory);
      if ((fs.statSync(file).mode & 0o077) !== 0) return undefined;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as SessionPeerConfig;
      if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.peers)) {
        return undefined;
      }
      return parsed;
    } catch {
      return undefined;
    }
  };
}
