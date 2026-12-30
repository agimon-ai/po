import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { catalogPackages } from './po-package-catalog.mjs';

/** The CLI ships the package catalogue, so it must release whenever a pinned package does. */
const CATALOG_OWNER = '@agimon-ai/po-cli';
/** The package people install. It pins the CLI and the web console, so it must release whenever either does. */
const DISTRIBUTION = '@agimon-ai/po';
const DISTRIBUTED = [CATALOG_OWNER, '@agimon-ai/po-web'];

const root = process.cwd();
const nxConfig = JSON.parse(fs.readFileSync(path.join(root, 'nx.json'), 'utf8'));
const releaseProjects = nxConfig.release.groups.alpha.projects;

const [affectedFile] = process.argv.slice(2);
if (!affectedFile || affectedFile === '--all') {
  console.log(releaseProjects.join(','));
  process.exit(0);
}

const affected = new Set(JSON.parse(fs.readFileSync(affectedFile, 'utf8')));
// `updateDependents: never` would otherwise leave the CLI's catalogue pinned to stale versions.
if (catalogPackages(root).some(({ name }) => affected.has(name) && releaseProjects.includes(name))) {
  affected.add(CATALOG_OWNER);
}
if (DISTRIBUTED.some((name) => affected.has(name))) affected.add(DISTRIBUTION);
console.log(releaseProjects.filter((project) => affected.has(project)).join(','));
