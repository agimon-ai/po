import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { canonicalContractJson, parseApiContract } from '@agimon-ai/po-core/apiContracts';
import { expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../../../../..', import.meta.url));
const PACKAGE_GROUPS = ['packages/cli', 'packages/core', 'packages/foundations', 'packages/default', 'packages/modes'];

/** Every workspace package directory that declares `poServer.contracts`, with its contract entry. */
async function contractPackages(): Promise<{ name: string; entry: string }[]> {
  const layerGroups = (await fs.readdir(path.join(repositoryRoot, 'layers'))).map((group) => `layers/${group}`);
  const found: { name: string; entry: string }[] = [];
  for (const group of [...PACKAGE_GROUPS, ...layerGroups]) {
    const directory = path.join(repositoryRoot, group);
    for (const child of await fs.readdir(directory).catch(() => [])) {
      const manifest = await fs
        .readFile(path.join(directory, child, 'package.json'), 'utf8')
        .then((text) => JSON.parse(text) as { name: string; poServer?: { contracts?: { entry?: string } } })
        .catch(() => undefined);
      const entry = manifest?.poServer?.contracts?.entry;
      if (manifest && entry) found.push({ name: manifest.name, entry: path.join(directory, child, entry) });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

it(
  'keeps every package HTTP and socket API contract identical to the Phase 0 baseline',
  { timeout: 120_000 },
  async () => {
    const documents: Record<string, string> = {};
    for (const { name, entry } of await contractPackages()) {
      const contract = parseApiContract((await import(pathToFileURL(entry).href)).default);
      documents[name] = crypto.createHash('sha256').update(canonicalContractJson(contract)).digest('hex');
    }
    expect(Object.keys(documents).length).toBeGreaterThan(40);
    await expect(`${JSON.stringify(documents, null, 2)}\n`).toMatchFileSnapshot('../fixtures/packageApiBaseline.json');
  },
);
