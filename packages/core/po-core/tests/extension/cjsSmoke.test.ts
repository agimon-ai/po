import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const packageDirectory = path.resolve(import.meta.dirname, '../..');

// CJS callers load the ESM-only runtime through Node 24 `require(esm)`, sharing the instance `import()` gets.
// Every probed export must exist, so a wrong specifier cannot pass as `undefined === undefined`.
const PROBES: Record<string, readonly string[]> = {
  '@agimon-ai/po-agent': ['Harness', 'StorageRequestError'],
  '@agimon-ai/po-agent/sessionFormat': ['convertToLlm', 'projectDurableEntries'],
  '@agimon-ai/po-persist': ['SessionIdentityDoc'],
  '@agimon-ai/po-host-node': ['createNodePlatform'],
  '@agimon-ai/po-contract': ['Sqlite', 'contractFingerprint'],
  '@agimon-ai/po-contract/context': ['BACKGROUND_CONTEXT', 'withSpan', 'validatedTraceContext'],
};

// po-contract ships a separate CJS build by design; packages/core/po-contract/tests/cjsSmoke.test.ts proves the copies interoperate.
const SEPARATE_CJS = new Set(['@agimon-ai/po-contract', '@agimon-ai/po-contract/context']);

const SCRIPT = `
const probes = ${JSON.stringify(PROBES)};
Promise.all(Object.entries(probes).map(async ([specifier, names]) => {
  const cjs = require(specifier);
  const esm = await import(specifier);
  return names.map((name) => ({
    name: specifier + '#' + name,
    defined: cjs[name] !== undefined,
    same: cjs[name] === esm[name],
  }));
})).then((results) => console.log(JSON.stringify(results.flat())));
`;

describe('CommonJS callers', () => {
  it('require po-agent, po-persist, po-host-node and po-contract without async-module errors, sharing require(esm) instances', () => {
    const result = spawnSync(process.execPath, ['-e', SCRIPT], { cwd: packageDirectory, encoding: 'utf8' });
    expect(result.stderr).not.toMatch(/ERR_REQUIRE_ASYNC_MODULE|ERR_PACKAGE_PATH_NOT_EXPORTED/u);
    expect(result.status).toBe(0);
    const expected = Object.entries(PROBES).flatMap(([specifier, names]) =>
      names.map((name) => ({ name: `${specifier}#${name}`, defined: true, same: !SEPARATE_CJS.has(specifier) })),
    );
    expect(JSON.parse(result.stdout.trim())).toEqual(expected);
  });
});
