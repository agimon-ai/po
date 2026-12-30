import type { CloudMode } from './parityInventory';
import type { StorageLayout } from './storageLayout';

export function r2Id(id: string): string {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) throw new Error('Invalid R2 identifier');
  return id;
}

export function r2Leaf(name: string): string {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\x2f\x5c\0\uD800-\uDFFF]/u.test(name))
    throw new Error('Invalid R2 path component');
  return name;
}

export function r2Path(relative: string): string {
  return relative.split('/').map(r2Leaf).join('/');
}

export function mountedKey(root: string, prefix: string, target: string): string {
  if (target === root) return prefix.slice(0, -1);
  if (!target.startsWith(root + '/')) throw new Error('Outside R2 mount');
  return prefix + r2Path(target.slice(root.length + 1));
}

export function orgShelfPrefix(org: string): string {
  return 'v2/orgs/' + r2Id(org) + '/shared/shelf/';
}

export function orgSpaceManifest(org: string, space: string): string {
  return 'v2/orgs/' + r2Id(org) + '/shared/spaces-meta/' + r2Id(space) + '/manifest.json';
}

export function workspaceBlobKey(org: string, workspace: string, blobId: string): string {
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(r2Id(blobId)))
    throw new Error('Invalid workspace blob UUID');
  return 'v2/orgs/' + r2Id(org) + '/workspaces/' + r2Id(workspace) + '/blobs/' + blobId;
}

export function workspaceCachePrefix(org: string, workspace: string): string {
  return 'v2/orgs/' + r2Id(org) + '/workspaces/' + r2Id(workspace) + '/cache/v1/';
}

export function workspaceCacheObjectKey(org: string, workspace: string, digest: string): string {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest)) throw new Error('Invalid workspace cache digest');
  return (
    workspaceCachePrefix(org, workspace) + 'objects/' + digest.slice(0, 2) + '/' + digest.slice(2, 4) + '/' + digest
  );
}

export function hostedSessionKeys(org: string, workspace: string, session: string) {
  const base = 'v2/orgs/' + r2Id(org) + '/workspaces/' + r2Id(workspace) + '/sessions/' + r2Id(session) + '/';
  return {
    shelf: orgShelfPrefix(org),
    artifacts: base + 'artifacts/',
    logs: base + 'runner-logs/',
    workflowAssets: base + 'workflow-assets/',
    attachment: (id: string, name: string) => base + 'attachments/' + r2Id(id) + '/' + r2Leaf(name),
  };
}

/** Derive ownership only from the structural prefix, never from user-controlled file names. */
export async function r2WriteMetadata(key: string, bytes: ArrayBuffer | Uint8Array) {
  if (!key.startsWith('v2/')) return undefined;
  const input = bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytes;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  return r2StreamMetadata(key, Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''));
}

export function r2StreamMetadata(key: string, sha256: string) {
  if (!key.startsWith('v2/')) return undefined;
  const [, domain, owner, area, child, collection, item] = key.split('/');
  const scope: Record<string, string> = {};
  if (domain === 'accounts') {
    scope.personKey = r2Id(owner);
    scope.ledgerScope = 'account';
  } else if (domain === 'orgs') {
    scope.orgId = r2Id(owner);
    scope.ledgerScope = 'org';
    if (area === 'members') {
      if (collection !== 'incarnations' || !/^[1-9][0-9]*$/.test(item)) throw new Error('Invalid R2 member scope');
      scope.memberId = r2Id(child);
      scope.incarnation = item;
      scope.ledgerScope = 'member';
    } else if (area === 'workspaces') {
      scope.workspaceId = r2Id(child);
      scope.ledgerScope = 'workspace';
      if (collection === 'sessions') {
        scope.sessionId = r2Id(item);
        scope.ledgerScope = 'session';
      }
    }
  } else throw new Error('Invalid hosted R2 scope');
  scope.sha256 = sha256;
  scope.opId = crypto.randomUUID();
  scope.mutationGen = crypto.randomUUID();
  return scope;
}

export interface PurgeTarget {
  orgId?: string;
  ownerDoId?: string;
  workspaceId?: string;
  sessionId?: string;
  memberId?: string;
  incarnation?: number;
  personKey?: string;
}

export type PurgeScope = 'org' | 'account' | 'member' | 'workspace' | 'session';
export type PurgePrefix = { bucket: 'PO_ARTIFACTS' | 'PO_REGISTRIES'; prefix: string };

/** Call once per verified account key or retired incarnation. Never widen to a parent prefix. */
export function purgePrefixesFor(
  layout: StorageLayout,
  mode: CloudMode,
  scope: PurgeScope,
  target: PurgeTarget,
): PurgePrefix[] {
  if (!(layout === 'v2' && mode === 'hosted') && !(layout === 'v1' && (mode === 'signed-in' || mode === 'bearer')))
    throw new Error('Invalid purge storage mode');
  const artifact = (prefix: string): PurgePrefix => ({ bucket: 'PO_ARTIFACTS', prefix });
  const registry = (prefix: string): PurgePrefix => ({ bucket: 'PO_REGISTRIES', prefix });
  if (scope === 'account') {
    if (mode === 'bearer') throw new Error('No bearer account scope');
    const key = r2Id(target.personKey!) + '/';
    return layout === 'v2'
      ? [artifact('v2/accounts/' + key)]
      : [artifact('space/users/' + key), artifact('space/users/.meta/' + key), artifact('scaffolds/people/' + key)];
  }
  const owner = mode === 'bearer' ? r2Id(target.ownerDoId!) + '/' : 'orgs/' + r2Id(target.orgId!) + '/';
  const org = 'v2/' + owner;
  switch (scope) {
    case 'org':
      if (layout === 'v2') return [artifact(org), registry(org + 'plugins/'), registry(org + 'members/')];
      if (mode === 'signed-in')
        return [artifact(owner), artifact('runner-logs/' + owner), artifact('scaffolds/' + owner)];
      return [
        artifact(owner + 'shelf/'),
        artifact(owner + 'sessions/'),
        artifact('runner-logs/' + owner),
        artifact('scaffolds/'),
        artifact('space/'),
      ];
    case 'member': {
      const { incarnation } = target;
      if (layout !== 'v2' || !Number.isSafeInteger(incarnation) || incarnation! < 1)
        throw new Error('Invalid purge incarnation');
      const member = org + 'members/' + r2Id(target.memberId!) + '/incarnations/' + incarnation + '/';
      return [artifact(member), registry(member)];
    }
    case 'workspace': {
      const workspace = r2Id(target.workspaceId!);
      // v1 has no workspace mount. Its child sessions must be drained individually.
      return layout === 'v2' ? [artifact(org + 'workspaces/' + workspace + '/')] : [];
    }
    case 'session': {
      const session = r2Id(target.sessionId!) + '/';
      return layout === 'v2'
        ? [artifact(org + 'workspaces/' + r2Id(target.workspaceId!) + '/sessions/' + session)]
        : [artifact(owner + 'sessions/' + session), artifact('runner-logs/' + owner + session)];
    }
    default:
      throw new Error('Invalid purge scope');
  }
}
