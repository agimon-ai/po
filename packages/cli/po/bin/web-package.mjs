import { createRequire } from 'node:module';
import path from 'node:path';

const WEB_MANIFEST = '@agimon-ai/po-web/package.json';
const require = createRequire(import.meta.url);
process.env.PO_DISTRIBUTION_VERSION ??= require('../package.json').version;

/**
 * The CLI cannot depend on po-web, which depends on it, so it looks for po-web beside itself. Strict installers such as
 * pnpm hide it there; only then name the copy this package installed, because child processes inherit the variable.
 */
function webPackageHiddenFromCli() {
  try {
    createRequire(require.resolve('@agimon-ai/po-cli/package.json')).resolve(WEB_MANIFEST);
    return false;
  } catch {
    return true;
  }
}

if (!process.env.PO_WEB_PACKAGE_ROOT && webPackageHiddenFromCli()) {
  try {
    process.env.PO_WEB_PACKAGE_ROOT = path.dirname(require.resolve(WEB_MANIFEST));
  } catch {
    // po-web is gone, for example after `npm uninstall -g @agimon-ai/po-web` removed a copy both packages shared.
    // Every other command still works, and the CLI says how to get it back when something needs it.
  }
}
