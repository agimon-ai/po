import type { PoPackageResource } from '@agimon-ai/po-contract';
import { Effect } from 'effect';

import { defineContribution, type PoEffectContribution } from '../../extensions/effectExtensionFile';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '../../schemas/hostServices';
import type { PoServiceIdentity } from '../../schemas/serviceTag';

const BUNDLE_PROTOCOL = 'bundle:';

/** Fallback package resource reader when a host binds no filesystem or bundle map. */
export const EMPTY_PACKAGE_RESOURCE: PoPackageResource = {
  path: () => undefined,
  read: async () => '',
};

/**
 * Package resource reader backed by an in-memory bundle map (`{ '/bundle/<pkg>/<file>': text }`).
 *
 * The Worker build rewrites a composed package's `import.meta.url` to `bundle:///<package>/<path>` and serves its
 * shipped files under `/bundle/<package>/`, so the package root is the URL's first segment.
 */
export function createBundlePackageResource(files: Readonly<Record<string, string>>): PoPackageResource {
  const resolvePath = (moduleUrl: string | URL, file: string): string | undefined => {
    const url = URL.parse(moduleUrl);
    if (url?.protocol !== BUNDLE_PROTOCOL) return undefined;
    const [pkg] = url.pathname.split('/').filter(Boolean);
    if (pkg === undefined) return undefined;
    const segments: string[] = [];
    for (const part of file.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!segments.length) return undefined;
        segments.pop();
      } else segments.push(part);
    }
    const candidate = `/bundle/${pkg}/${segments.join('/')}${file.endsWith('/') ? '/' : ''}`;
    return candidate.startsWith(`/bundle/${pkg}/`) && Object.hasOwn(files, candidate) ? candidate : undefined;
  };
  return {
    path: resolvePath,
    read: async (moduleUrl, file) => {
      const resolved = resolvePath(moduleUrl, file);
      return resolved === undefined ? '' : (files[resolved] ?? '');
    },
  };
}

/** Builds a routed `resource/` contribution with the host-bound `PoPackageResource` reader. */
export function definePackageResource<TDeclaration>(
  build: (resources: PoPackageResource) => TDeclaration,
): PoEffectContribution<'value', TDeclaration, never, PoServiceIdentity<'po/package-resource'>> {
  return defineContribution(Effect.map(PO_PACKAGE_RESOURCE_CONTRACT, build));
}
