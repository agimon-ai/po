import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

function directoriesIn(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(directory, entry.name));
}

/** Every publishable workspace package, sorted by directory: `{ directory, manifestPath, manifest }`. */
export function listPublicPackages(root) {
  const packagesRoot = path.join(root, 'packages');
  const manifestFile = 'package.json';
  const packageDirectories = [
    ...directoriesIn(path.join(packagesRoot, 'cli')),
    ...directoriesIn(path.join(packagesRoot, 'core')),
    ...directoriesIn(path.join(packagesRoot, 'foundations')),
    ...directoriesIn(path.join(packagesRoot, 'default')),
    ...directoriesIn(path.join(packagesRoot, 'modes')),
    ...directoriesIn(path.join(packagesRoot, 'clients')),
    ...directoriesIn(path.join(packagesRoot, 'hosts')),
    ...directoriesIn(path.join(packagesRoot, 'expo')),
    ...directoriesIn(path.join(packagesRoot, 'tooling')),
    ...directoriesIn(path.join(packagesRoot, 'utils')),
    ...directoriesIn(path.join(root, 'layers')).flatMap(directoriesIn),
  ].filter((directory) => fs.existsSync(path.join(directory, manifestFile)));

  return packageDirectories
    .sort((left, right) => left.localeCompare(right))
    .map((directory) => {
      const manifestPath = path.join(directory, manifestFile);
      return { directory, manifestPath, manifest: JSON.parse(fs.readFileSync(manifestPath, 'utf8')) };
    })
    .filter(({ manifest }) => manifest.private !== true);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  for (const { manifestPath, manifest } of listPublicPackages(root)) {
    if (process.argv.includes('--paths')) {
      console.log(path.relative(root, manifestPath));
      continue;
    }
    console.log(`${manifest.name}\t${manifest.version}`);
  }
}
