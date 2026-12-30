// sync: ownEntry implements po-config's synchronous LayerResolvers contract.
import { PO_CLI_PACKAGE_NAME } from '@agimon-ai/po-core/poPackage';

import { cliHost, fileURLToPath } from '../../bin/hostBootstrap';

const { manifestName } = cliHost.drivers;
const { existsSync, realpathSync } = cliHost.compositionFiles;

/** Resolve from the installed module, including when staged for desktop. */
function moduleDirectory(): string {
  const directory = cliHost.path.dirname(fileURLToPath(import.meta.url));
  try {
    return realpathSync(directory);
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') throw error;
    return directory;
  }
}

/** Installed package root for the source or compiled module executing sync. */
export function poPackageRoot(): string {
  const start = moduleDirectory();
  let directory = cliHost.path.resolve(start);
  while (manifestName(directory) !== PO_CLI_PACKAGE_NAME) {
    const parent = cliHost.path.dirname(directory);
    if (parent === directory) {
      throw new Error(`Could not locate installed ${PO_CLI_PACKAGE_NAME} package from ${start}`);
    }
    directory = parent;
  }
  return directory;
}

/** Installed Po lives at <payload>/node_modules/@agimon-ai/po-cli, or at the payload root itself. */
export function installedPayloadRoot(packageRoot: string): string {
  const { path } = cliHost;
  return path.basename(path.dirname(path.dirname(packageRoot))) === 'node_modules'
    ? path.resolve(packageRoot, '../../..')
    : packageRoot;
}
/** Distribution entries must resolve relative to po, never a dependency's installation. */
export function ownEntry(name: string): string {
  let directory = moduleDirectory();
  while (!existsSync(cliHost.path.join(directory, 'package.json'))) {
    const parent = cliHost.path.dirname(directory);
    if (parent === directory) throw new Error('Cannot locate the Po distribution');
    directory = parent;
  }
  const source = import.meta.url.endsWith('.ts');
  return cliHost.path.join(directory, source ? 'src' : 'dist', 'extensions', `${name}.${source ? 'ts' : 'mjs'}`);
}
