import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { packageSourceFiles, verifiedPackageSourceRevision } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import ts from 'typescript6';

import sources from '../dist/sources.json' with { type: 'json' };
import pkg from '../package.json' with { type: 'json' };
import { checkVersions } from '../versions.mjs';

const root = path.resolve(import.meta.dirname, '..');
const snapshot = path.join(import.meta.dirname, 'contracts.json');
// Only these methods are extension points. Other protected methods are implementation details.
const overrides = {
  PoSessionObject: [
    'cloudWebEnabled',
    'cloudComputerEnabled',
    'crossPersonChatEnabled',
    'cloudMcpEnabled',
    'sessionSocketAccess',
    'executionGrant',
    'sessionAttentionPush',
    'fetch',
    'sessionOwnerAuthority',
    'sessionApprovalEligible',
    'sessionStarterAuthority',
    'nativeFeedbackAllowed',
    'runtimePlugins',
  ],
  PoOwnerObject: [
    'bundledSelectable',
    'cloudWebEnabled',
    'assertOrgOwner',
    'profileWakeReader',
    'nativeFeedbackVisible',
    'hostedAgentResources',
    'fetch',
    'alarm',
    'memberStorageKey',
  ],
  PoNetworkObject: ['crossPersonChatEnabled'],
};

await test('kit public signatures and supported host overrides are backward compatible', () => {
  const files = Object.entries(pkg.exports)
    .filter(([key]) => key.startsWith('./host') || key === './build' || key === './testing')
    .map(([key, file]) => [key, path.join(root, file.replace(/\.mjs$/, '.d.mts'))]);
  const program = ts.createProgram(
    files.map(([, file]) => file),
    {
      target: ts.ScriptTarget.ES2022,
      configFilePath: path.join(root, 'tsconfig.json'),
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      skipLibCheck: true,
      types: ['node', '@cloudflare/workers-types'],
    },
  );
  const checker = program.getTypeChecker();
  const actual = { ...pkg.exports };
  const signature = (symbol) =>
    checker.typeToString(checker.getTypeOfSymbol(symbol), symbol.valueDeclaration, ts.TypeFormatFlags.NoTruncation);
  for (const [key, file] of files) {
    const source = program.getSourceFile(file);
    for (const item of checker.getExportsOfModule(checker.getSymbolAtLocation(source))) {
      const symbol = item.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(item) : item;
      const id = key + '#' + item.name;
      actual[id] = signature(symbol);
      if (symbol.flags & ts.SymbolFlags.Interface || overrides[item.name]) {
        const type = checker.getDeclaredTypeOfSymbol(symbol);
        for (const field of type.getProperties()) {
          if (overrides[item.name] && !overrides[item.name].includes(field.name)) continue;
          const flags = ts.getCombinedModifierFlags(field.declarations[0]);
          const access =
            flags & ts.ModifierFlags.Private ? 'private ' : flags & ts.ModifierFlags.Protected ? 'protected ' : '';
          actual[id + '.' + field.name] = access + signature(field);
        }
      }
    }
  }
  for (const [name, methods] of Object.entries(overrides))
    for (const method of methods) assert.ok(actual['./host#' + name + '.' + method], method);
  if (process.argv.includes('--write'))
    fs.writeFileSync(snapshot, JSON.stringify(actual, null, 2) + String.fromCharCode(10));
  const expected = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
  for (const [name, contract] of Object.entries(expected)) assert.equal(actual[name], contract, name);
});

await test('a mismatched application pin fails before compiling', () => {
  const dir = fs.mkdtempSync(path.join(root, 'dist', 'pins-'));
  try {
    for (const name of ['jose', 'vite', 'typescript', '@agimon-ai/po-core']) {
      const target = path.join(dir, 'node_modules', name);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name, version: '0.0.0' }));
    }
    assert.throws(() => checkVersions(dir, []), /po-core.*jose.*typescript.*vite/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('assembled sources keep a verifiable runtime identity', async () => {
  const platform = createNodePlatform().env(root);
  const unverified = [];
  let checked = 0;
  for (const [name, relative] of Object.entries(sources)) {
    const dir = path.join(root, 'dist', relative);
    if (!fs.existsSync(path.join(dir, 'dist/po-runtime-identity.json'))) continue;
    checked++;
    const files = await packageSourceFiles(dir, platform);
    if (!(await verifiedPackageSourceRevision({ root: dir, files, source: true }, platform))) unverified.push(name);
  }
  assert.ok(checked > 0);
  assert.deepEqual(unverified, []);
});
