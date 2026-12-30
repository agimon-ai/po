import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { EMPTY_PACKAGE_RESOURCE, PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import {
  SCAFFOLD_BUILTIN_SET_ID,
  SCAFFOLD_DOCUMENTS_ROOT,
  SCAFFOLD_DOCUMENTS_SET_ID,
  SCAFFOLD_SOURCE,
  SCAFFOLD_TEMPLATE_ROOT,
  SCAFFOLD_USER_DIRECTORY,
} from '../../constants/scaffold';
import {
  PO_SCAFFOLD_AUTHORITY_CONTRACT,
  SCAFFOLD_REGISTRY_CONTRACT,
  SCAFFOLD_TENANCY_CONTRACT,
} from '../../schemas/contracts';
import type { ScaffoldAuthority, ScaffoldDirectories, ScaffoldIdentity, ScaffoldSetSource } from '../../types/scaffold';
import { createScaffoldLibrary } from '../scaffoldLibrary';
import { createLocalScaffoldAuthority } from '../scaffoldLibrary/localAuthority';
import type { ScaffoldMount, ScaffoldMountOptions, ScaffoldMountPlugin } from './type';

/** A hosted level answers within this long, so one slow membership check cannot hold a listing open. */
const TENANCY_TIMEOUT_MS = 30_000;

const localAuthorities = new Map<string, ScaffoldAuthority>();

async function hashWorkspaceRoot(path: Path.Path, root: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(path.resolve(root)));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * The template sets one mount sees, for `person`. On a computer the host level
 * is the host's home and nobody has a level of their own; a hosted service binds
 * `po/scaffold-tenancy`, which puts the person's org and their own folder there.
 * Workspace sets need a repository root, which only workspace and session mounts have.
 */
export function scaffoldLibraryFor(
  { path, host, scope, invocation }: ScaffoldMountPlugin,
  fs: FileSystem,
  { workspaceRoot, workspaceId, person }: ScaffoldMountOptions = {},
): ScaffoldMount {
  const { homeDirectory, environment = {} } = host.context;
  const poHome = homeDirectory ? poHomeDirectory(homeDirectory, environment, path) : undefined;
  const home: ScaffoldDirectories = poHome ? { host: path.join(poHome, SCAFFOLD_USER_DIRECTORY) } : {};
  const tenancy = scope?.resolve(SCAFFOLD_TENANCY_CONTRACT);
  const boundAuthority = scope?.resolve(PO_SCAFFOLD_AUTHORITY_CONTRACT);

  let authority = boundAuthority;
  if (!authority && poHome) {
    const stateRoot = path.join(poHome, '.po-scaffold-authority');
    authority = localAuthorities.get(stateRoot);
    if (!authority) {
      authority = createLocalScaffoldAuthority({ path, fs, stateRoot });
      localAuthorities.set(stateRoot, authority);
    }
  }

  const packageResource = scope?.resolve(PO_PACKAGE_RESOURCE_CONTRACT) ?? EMPTY_PACKAGE_RESOURCE;
  const builtinSet: ScaffoldSetSource = {
    id: SCAFFOLD_BUILTIN_SET_ID,
    label: 'Po extension',
    description: 'Po plugin packages and the features they add: tools, hooks, APIs, settings, cockpit views.',
    readTemplate: (file) => packageResource.read(import.meta.url, `${SCAFFOLD_TEMPLATE_ROOT}/${file}`),
  };
  const documentsSet: ScaffoldSetSource = {
    id: SCAFFOLD_DOCUMENTS_SET_ID,
    label: 'Documents',
    description: "Reports and decision records. Agents create them with destination: 'artifact'.",
    readTemplate: (file) => packageResource.read(import.meta.url, `${SCAFFOLD_DOCUMENTS_ROOT}/${file}`),
  };

  const library = createScaffoldLibrary({
    path,
    fs,
    ...(invocation ? { invocation } : {}),
    packaged: () => [
      { source: builtinSet, origin: 'builtin', owner: SCAFFOLD_SOURCE },
      { source: documentsSet, origin: 'builtin', owner: SCAFFOLD_SOURCE },
      ...(scope?.resolve(SCAFFOLD_REGISTRY_CONTRACT)?.list() ?? []).map(({ source, owner }) => ({
        source,
        origin: 'plugin' as const,
        owner,
      })),
    ],
    // Asked on every call, so someone who leaves an org loses its sets at once.
    directories: async (signal) =>
      tenancy
        ? ((await tenancy.folders(person, AbortSignal.any([signal, AbortSignal.timeout(TENANCY_TIMEOUT_MS)]))) ?? home)
        : home,
    identity: async (signal): Promise<ScaffoldIdentity | undefined> => {
      const resolvedWorkspaceId =
        workspaceId ?? (workspaceRoot ? await hashWorkspaceRoot(path, workspaceRoot) : undefined);
      if (tenancy?.identity) {
        const hosted = await tenancy.identity(
          person,
          AbortSignal.any([signal, AbortSignal.timeout(TENANCY_TIMEOUT_MS)]),
        );
        return {
          ...hosted,
          ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
        };
      }
      return {
        orgId: 'local-host',
        ...(resolvedWorkspaceId ? { workspaceId: resolvedWorkspaceId } : {}),
      };
    },
    ...(authority ? { authority } : {}),
    registryGeneration: () => scope?.resolve(SCAFFOLD_REGISTRY_CONTRACT)?.generation() ?? 0,
    ...(workspaceRoot ? { workspaceRoot } : {}),
  });
  // A hosted service gives every verified person their own level and an org; anyone else keeps the host's own folder.
  return { library, host: tenancy && person ? 'org' : 'computer' };
}
