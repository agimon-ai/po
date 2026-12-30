import type { PoModuleLoaderService } from '@agimon-ai/po-contract';
import type { Path } from 'effect';

const decodeVersion = (value: unknown): string => {
  const version = (value as { version?: unknown } | null)?.version;
  return typeof version === 'string' ? version : 'unknown';
};
const PACKAGE_MANIFEST = '@agimon-ai/po-web/package.json';
const WEB_PACKAGE_ROOT_ENV = 'PO_WEB_PACKAGE_ROOT';

/**
 * The version of the package this process is running from.
 *
 * Published on `/api/health` so a second `po-web` start can tell an
 * upgrade apart from a duplicate launch. An upgraded CLI that silently hands
 * back to an older running hub serves the older cockpit forever, because a
 * long-lived process signs its asset directory once and never revisits it.
 *
 * Nothing else may be imported here: `--version` answers from this module
 * before the CLI loads anything that costs a process warning or a socket.
 */
export function packagedVersion(
  environment: Readonly<Record<string, string | undefined>>,
  path: Pick<Path.Path, 'join'>,
  moduleLoader: Pick<PoModuleLoaderService, 'createRequire'>,
): string {
  const configuredRoot = environment[WEB_PACKAGE_ROOT_ENV];
  const manifest =
    configuredRoot !== undefined && configuredRoot !== ''
      ? path.join(configuredRoot, 'package.json')
      : PACKAGE_MANIFEST;
  try {
    return moduleLoader.createRequire(new URL(import.meta.url))(manifest, decodeVersion);
  } catch {
    return 'unknown';
  }
}
