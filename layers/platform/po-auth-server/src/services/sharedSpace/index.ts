import { PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES, type PoSpaceProvider } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** An org's folder name: the org id hashed, so it never appears in a path. */
async function orgKey(org: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(org));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Where an org's Shared files live: `<spaceRoot>/orgs/<hash(org)>`. A deleted team's purge removes this folder. */
export async function sharedSpaceRoot(spaceRoot: string, org: string, path: Path.Path): Promise<string> {
  return path.join(spaceRoot, 'orgs', await orgKey(org));
}

/**
 * The `shared` space of the org a caller acts in: `<spaceRoot>/orgs/<hash(org)>/`. Membership is checked on every
 * call, so a removed member loses it at once. Only people of this hub's own issuer can belong.
 * ponytail: a local caller (the owner at this computer) names no org, so it sees no Shared; the owner reaches
 * Shared through a signed-in client. A per-person org choice would lift that.
 */
export function createSharedSpaceProvider(options: {
  path: Path.Path;
  issuer: string;
  spaceRoot: string;
  isMember(subject: string, org: string): Promise<boolean>;
}): PoSpaceProvider {
  return {
    id: 'shared',
    label: 'Shared',
    capabilities: {
      ...PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES,
      moveIn: true,
    },
    async resolve({ principal, org }, signal) {
      if (!principal || !org || principal.issuer !== options.issuer) return undefined;
      const member = await options.isMember(principal.subject, org);
      signal.throwIfAborted();
      if (!member) return undefined;
      const root = await sharedSpaceRoot(options.spaceRoot, org, options.path);
      return {
        root,
        capabilities: { ...PO_DEFAULT_PROVIDER_SPACE_CAPABILITIES, moveIn: true },
        coordinatorKey: `node:shared:${root}`,
      };
    },
  };
}
