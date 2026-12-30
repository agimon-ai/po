import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

export { writeContentProvenance } from '@agimon-ai/po-build/tsdown';

const cliRequire = createRequire(new URL('../../package.json', import.meta.url));

/** @typedef {{ dependencies?: Record<string, string>, files?: string[] }} FixtureManifest */

/** Install real published payloads, not checkout symlinks, into a disposable consumer. */
/** @param {string} consumerRoot */
export function installPoFixturePackages(consumerRoot) {
  const cliManifest = /** @type {FixtureManifest} */ (cliRequire('./package.json'));
  for (const name of Object.keys(cliManifest.dependencies ?? {}).filter((name) => name.startsWith('@agimon-ai/po-'))) {
    const manifestPath = cliRequire.resolve(`${name}/package.json`);
    const source = path.dirname(manifestPath);
    const manifest = /** @type {FixtureManifest} */ (JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
    const target = path.join(consumerRoot, 'node_modules', name);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(manifestPath, path.join(target, 'package.json'));
    for (const relative of manifest.files ?? ['dist']) {
      const payload = path.join(source, relative);
      if (!fs.existsSync(payload)) continue;
      fs.cpSync(payload, path.join(target, relative), { recursive: true, dereference: true });
    }
    // Runtime imports use the isolated checkout's dependencies. Discovery still sees
    // a physical installed package outside that checkout, including its real dist.
    fs.symlinkSync(path.join(source, 'node_modules'), path.join(target, 'node_modules'), 'dir');
  }
}
