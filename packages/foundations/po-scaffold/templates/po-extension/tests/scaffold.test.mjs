import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse as parseYaml } from 'yaml';

// Use the scaffold tool's own template dependencies and strict rendering.
const require = createRequire(import.meta.resolve('@agiflowai/scaffold-mcp'));
const { Liquid } = require('liquidjs');
const root = fileURLToPath(new URL('../', import.meta.url));
const config = parseYaml(await readFile(path.join(root, 'scaffold.yaml'), 'utf8'));
const engine = new Liquid({ strictVariables: true, strictFilters: true });
const words = (value) =>
  String(value)
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .split(/[^a-zA-Z0-9]+/u)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
const capitalize = (value) => value.charAt(0).toUpperCase() + value.slice(1);
for (const [name, filter] of Object.entries({
  camelCase: (value) =>
    words(value)
      .map((word, index) => (index ? capitalize(word) : word))
      .join(''),
  pascalCase: (value) => words(value).map(capitalize).join(''),
  kebabCase: (value) => words(value).join('-'),
  snakeCase: (value) => words(value).join('_'),
  upperCase: (value) => words(value).join('_').toUpperCase(),
  upper: (value) => String(value).toUpperCase(),
}))
  engine.registerFilter(name, filter);

const variables = {
  storeName: 'fixture',
  sessionPurge: true,
  database: false,
  sqliteOnly: false,
  workspaceBacked: false,
  supersededTools: '',
  poVersion: '0.1.0',
  pnpmVersion: '12.15.0',
  packageName: 'po-fixture',
  packageDescription: 'Inspect fixture data',
  packageKeyword: 'fixture-data',
  commandName: 'po-fixture',
  commandDescription: 'Inspect fixture',
  author: 'Test Author',
  copyrightYear: '2026',
  methodName: 'readSelection',
  serviceName: 'fixturePolicy',
  scope: 'session',
  promptName: 'help-how-to-fixture-extra',
  promptDescription: 'Use fixture extra',
  serviceDescription: 'Read fixture',
  effectServiceName: 'fixtureStore',
  effectServiceDescription: 'Keep fixture entries',
  dataTypeName: 'fixtureMissing',
  dataTypeDescription: 'Raised when a requested fixture entry cannot be found',
  restrictionName: 'fixtureMode',
  restrictionDescription: 'Hide writes',
  apiName: 'fixture',
  apiModule: '../../../../../../services/fixtureApi',
  scopeReason: 'the data belongs to the session',
  providerName: 'fixture-metrics',
  providerDescription: 'Publish metrics',
  capabilityName: 'clock',
  implementationName: 'system',
  capabilityDescription: 'Read clock',
  pluginId: 'fixture',
  topic: 'fixture',
  channelName: 'fixture_items',
  toolName: 'fixture_read',
  toolSummary: 'Read fixture',
  toolDescription: 'Read fixture',
  rootName: 'fixtureState',
  rootDescription: 'Fixture state',
  eventName: 'agent_settled',
  hookName: 'record-fixture-metrics',
  hookDescription: 'Record fixture metrics after the agent settles',
  settingName: 'fixture-options',
  settingLabel: 'Fixture',
  settingDetail: 'Fixture options',
  panelName: 'fixture-library',
  panelLabel: 'Fixture library',
  panelDetail: 'Fixture templates',
  groupName: 'fixture-runs',
  groupKeys: 'f r',
  fillName: 'fixture-badge',
  slot: 'rail',
  dockName: 'fixture-dock',
  dockLabel: 'Fixture',
  contractName: 'fixture-index',
  contractDescription: 'List fixtures',
  namespaceName: 'fixture',
  namespaceSummary: 'Read fixtures.',
  skillDescription: 'Read fixtures through the fixture namespace.',
  setId: 'fixture-set',
  setLabel: 'Fixture set',
  setDescription: 'Fixture templates',
  templateName: 'fixture-template',
  extendsSet: 'none',
  contributorName: 'projectSignals',
  contributorLabel: 'Project signals',
  contributorDescription: 'Emits bounded project readiness signals for the authorized session partition.',
};

/** `source->target?key=value`: an include renders only when its conditions match the variables. */
async function render(feature, inputs = variables) {
  const result = new Map();
  for (const mapping of feature.includes) {
    const [paths, query = ''] = mapping.split('?');
    const conditions = query
      .split('&')
      .filter(Boolean)
      .map((pair) => pair.split('='));
    if (conditions.some(([key, value]) => String(inputs[key]) !== value)) continue;
    const [source, target = source] = paths.split('->');
    const filename = path.join(root, source);
    const template = await readFile(filename, 'utf8').catch(() => readFile(`${filename}.liquid`, 'utf8'));
    result.set(await engine.parseAndRender(target, inputs), await engine.parseAndRender(template, inputs));
  }
  return result;
}

await test('every scaffold renders and all source imports resolve across the composed features', async () => {
  const files = new Map();
  for (const feature of [config.boilerplate[0], ...config.features]) {
    for (const [filename, content] of await render(feature)) {
      assert.doesNotMatch(filename, /^src\/(?:adapters|containers?|commands|controllers|providers|tools)\//u);
      assert.doesNotMatch(filename, /^src\/exports\/[^/]+\//u);
      assert.doesNotMatch(filename, /\/extra\.(?:cli|server|web)\.[^.]+$/u);
      assert.doesNotMatch(filename, /\/(?:[^/]+-(?:catalog|optional)|tool-collection)\//u);
      assert.doesNotMatch(filename, /\.cli\.tsx?$/u);
      assert.doesNotMatch(
        content,
        /po-core\/piExtension|definePiExtension|defineCli(?:Tool|Command|Hook)|withPiRenderers|piToolContributions|generated\/pi|extensions\/pi|root\.cli/u,
      );
      files.set(filename, content);
    }
  }
  for (const [filename, content] of files) {
    if (!/\.tsx?$/u.test(filename)) continue;
    for (const match of content.matchAll(/from\s+['"](?<specifier>\.[^'"]+)['"]/gu)) {
      const specifier = match.groups.specifier;
      assert.doesNotMatch(specifier, /(?:\/index|\.tsx?)$/u, filename);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(filename), specifier));
      // generated/ is written by the build, not by the scaffold, so a test
      // importing a host entry has nothing to resolve against here.
      if (target.startsWith('generated/')) continue;
      assert.ok(
        [`${target}.ts`, `${target}.tsx`, `${target}/index.ts`].some((candidate) => files.has(candidate)),
        `${filename} imports missing ${specifier}`,
      );
    }
    if (filename.startsWith('src/exports/')) {
      assert.doesNotMatch(content, /from ['"][^'"]*\/extensions\//u);
      assert.doesNotMatch(content, /\b(?:function|class|const|let)\b/u);
    }
    if (filename.startsWith('src/extensions/')) {
      assert.doesNotMatch(content, /\b(?:setup|teardown)\s*[:(]/u);
      assert.doesNotMatch(
        content,
        /\b(?:registerTool|registerCommand|registerHook|registerApi|registerChannel|registerMethod|connectPoExtensionRunnerHost)\s*\(/u,
      );
      assert.doesNotMatch(content, /\b(?:setInterval|setTimeout)\s*\(/u, filename);
      const privateFile = filename.split('/').some((segment) => segment.startsWith('_'));
      const colocatedApiFile = filename.includes('/api/') && !/\/route(?:\.[^.]+)?\.tsx?$/u.test(filename);
      if (/\.tsx?$/u.test(filename) && !privateFile && !colocatedApiFile) {
        // Every public routed file names its platform. There is no neutral
        // file, so nothing is read off a missing suffix.
        assert.match(filename, /\.(?:server|web|mcp)\.tsx?$/u, filename);
        if (filename.includes('/model/')) assert.match(content, /export default schema;/u, filename);
        else assert.match(content, /\bexport\s+default\s+define[A-Z][A-Za-z0-9]*\s*(?:<[^>]*>)?\s*\(/u, filename);
        assert.doesNotMatch(content, /\bexport\s+(?!default\b)/u, filename);
      }
    }
  }
});

await test('database dependencies are opt-in', async () => {
  const plain = JSON.parse((await render(config.boilerplate[0])).get('package.json'));
  assert.equal(plain.dependencies['@agimon-ai/po-db'], undefined);
});

for (const options of [{ sessionPurge: true }, { sessionPurge: false }, { sessionPurge: true, sqliteOnly: true }]) {
  await test('database ' + JSON.stringify(options), async () => {
    const { generateExtension } = await import('@agimon-ai/po-build');
    const feature = config.features.find((entry) => entry.name === 'scaffold-po-database');
    const inputs = { ...variables, database: true, storeName: 'task_notes', ...options };
    const files = new Map([...(await render(config.boilerplate[0], inputs)), ...(await render(feature, inputs))]);
    const manifest = JSON.parse(files.get('package.json'));
    assert.deepEqual(manifest.poServer.scopes, ['host', 'session']);
    assert.equal(manifest.dependencies['@agimon-ai/po-db'], 'workspace:*');
    assert.equal(manifest.devDependencies['@agimon-ai/po-db-sqlite'], 'workspace:*');
    if (inputs.sqliteOnly) assert.doesNotMatch(JSON.stringify([...files]), /postgres|pglite|pg-core/iu);
    else assert.equal(manifest.devDependencies['@agimon-ai/po-db-postgres'], 'workspace:*');
    const store = files.get('src/services/taskNotesStore/index.ts');
    assert.equal(store.includes('onSessionRemoved'), inputs.sessionPurge);
    assert.doesNotMatch(store, /dialect/u);
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'po-scaffold-db-'));
    try {
      for (const [filename, source] of files) {
        await mkdir(path.dirname(path.join(cwd, filename)), { recursive: true });
        await writeFile(path.join(cwd, filename), source);
      }
      // Reuse installed workspace dependencies without installing into the fixture.
      const modules = path.resolve(root, '../../node_modules');
      const sources = {
        hono: '../../../../core/po-core/node_modules/hono',
        '@electric-sql/pglite': '../../../../hosts/po-db-postgres/node_modules/@electric-sql/pglite',
        'drizzle-orm': '../../../po-db/node_modules/drizzle-orm',
        '@agimon-ai/po-contract': '../../../../core/po-contract',
        '@agimon-ai/po-db': '../../../po-db',
        '@agimon-ai/po-db-sqlite': '../../../../hosts/po-db-sqlite',
        '@agimon-ai/po-db-postgres': '../../../../hosts/po-db-postgres',
      };
      for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
        const link = path.join(cwd, 'node_modules', name);
        await mkdir(path.dirname(link), { recursive: true });
        await symlink(path.resolve(root, sources[name] ?? path.join(modules, name)), link, 'dir');
      }
      const result = generateExtension({ packageDir: cwd });
      assert.deepEqual(result.database.dialects, inputs.sqliteOnly ? ['sqlite'] : ['sqlite', 'postgres']);
      execFileSync(path.join(modules, '.bin/tsc'), ['--noEmit'], { cwd, stdio: 'inherit' });
      execFileSync(
        path.join(modules, '.bin/vitest'),
        ['run', '--coverage.enabled=false', 'tests/integration/taskNotesStore.test.ts'],
        { cwd, stdio: 'inherit' },
      );
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

await test('the base package routes its contributions and generates its host entries', async () => {
  const files = await render(config.boilerplate[0]);
  const manifest = JSON.parse(files.get('package.json'));
  assert.equal(manifest.pi, undefined);
  assert.deepEqual(manifest.poServer, {
    entry: './generated/server.ts',
    dist: './dist/extensions/server.mjs',
    scopes: ['session'],
  });
  assert.ok(!Object.keys(manifest.exports).includes('./extensions/pi'));
  assert.ok(Object.keys(manifest.exports).includes('./extensions/server'));
  assert.equal(
    manifest.peerDependencies['@earendil-works/pi-coding-agent'],
    manifest.devDependencies['@earendil-works/pi-coding-agent'],
  );

  // No hand-written host entry: the build writes native entries into generated/,
  // which the package gitignores.
  assert.ok(!files.has('src/extensions/pi.ts'));
  assert.match(files.get('.gitignore'), /^\/generated$/mu);
  assert.match(files.get('tsdown.config.ts'), /poExtension\(\)/u);
  assert.equal(manifest.devDependencies['@agimon-ai/po-build'], 'workspace:*');

  // The command is a routed file: its folder is the surface, its name is the
  // command, and it declares itself through the typed helper.
  const routed = [...files.keys()].find((name) => name.includes('(backend)/command/'));
  assert.ok(routed, 'expected a routed command file');
  assert.match(files.get(routed), /defineCommand\(/u);
  assert.match(files.get(routed), /@agimon-ai\/po-core\/pluginAbi/u);

  assert.ok(files.has('src/services/extensionService/index.ts'));
  assert.ok(files.has('src/services/extensionService/type.ts'));
  // src/tools is no longer a root; platform shape lives in the routed file.
  assert.ok(![...files.keys()].some((name) => name.startsWith('src/tools/')));
});

await test('rendered base and feature commands execute through the native authoring contract', async () => {
  // po-core's built helper, through po-scaffold's own dependency on it: the source now imports siblings.
  const poCoreUrl = new URL('../../../node_modules/@agimon-ai/po-core/', import.meta.url);
  const helperUrl = new URL('dist/pluginAbi.mjs', poCoreUrl).href;
  // po-core's own effect, so the rendered file and the helper share one copy.
  const effectUrl = pathToFileURL(createRequire(new URL('package.json', poCoreUrl)).resolve('effect')).href;
  const { Effect } = await import(effectUrl);
  for (const feature of [
    config.boilerplate[0],
    config.features.find((entry) => entry.name === 'scaffold-po-command'),
  ]) {
    const files = await render(feature);
    const moduleUrl = (filename) => {
      let source = stripTypeScriptTypes(files.get(filename));
      source = source.replace(/from\s+['"]([^'"]+)['"]/gu, (_match, specifier) => {
        if (specifier === '@agimon-ai/po-core/pluginAbi') return `from '${helperUrl}'`;
        if (specifier === 'effect') return `from '${effectUrl}'`;
        assert.ok(specifier.startsWith('.'), `unexpected runtime dependency ${specifier}`);
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(filename), specifier));
        const resolved = [`${target}.ts`, `${target}/index.ts`].find((candidate) => files.has(candidate));
        assert.ok(resolved, `${filename} imports missing ${specifier}`);
        return `from '${moduleUrl(resolved)}'`;
      });
      return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
    };
    const filename = [...files.keys()].find((entry) => /\/command\/.*\.server\.ts$/u.test(entry));
    const { default: declaration } = await import(moduleUrl(filename));
    // A routed file exports a contribution; the host builds its declaration from `make`.
    const command = Effect.runSync(declaration.make);
    assert.equal(command.kind, 'command');
    assert.equal(command.description, variables.commandDescription);
    const notifications = [];
    await command.execute('', {
      cwd: '/repo',
      signal: new AbortController().signal,
      notify: (request) => notifications.push(request),
    });
    assert.deepEqual(notifications, [{ body: variables.commandDescription, level: 'info' }]);
  }
});

await test('rendered Effect service generates a gated entry that typechecks and passes its unit test', async () => {
  // Exercise the same built po-build and po-core exports that a plugin consumes.
  const repo = fileURLToPath(new URL('../../../../../../', import.meta.url));
  const poCore = path.join(repo, 'packages/core/po-core');
  const { generateExtension } = await import(path.join(repo, 'packages/core/po-build/dist/index.mjs'));
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execute = promisify(execFile);
  const files = await render(config.features.find((entry) => entry.name === 'scaffold-po-effect-service'));
  const hostRoot = config.features.find((entry) => entry.name === 'scaffold-po-root');
  for (const [name, source] of await render(hostRoot, { ...variables, scope: 'host' })) files.set(name, source);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'po-effect-scaffold-'));
  try {
    files.set('package.json', JSON.stringify({ name: '@acme/po-fixture', type: 'module' }));
    files.set(
      'tsconfig.json',
      JSON.stringify({
        extends: path.join(repo, 'tsconfig.effect.json'),
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2023', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noUnusedLocals: true,
          skipLibCheck: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          types: [],
        },
        include: ['src', 'generated', 'tests'],
      }),
    );
    for (const [file, content] of files) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    // po-core's own copies, so the fixture and po-core share one `effect`; the unit test runs built po-core.
    const { realpath, symlink } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'node_modules/@agimon-ai'), { recursive: true });
    await symlink(poCore, path.join(dir, 'node_modules/@agimon-ai/po-core'));
    await symlink(
      path.join(repo, 'packages/hosts/po-host-node'),
      path.join(dir, 'node_modules/@agimon-ai/po-host-node'),
    );
    for (const name of ['effect', 'typebox', 'vitest']) {
      await symlink(await realpath(path.join(poCore, 'node_modules', name)), path.join(dir, 'node_modules', name));
    }
    generateExtension({ packageDir: dir, target: 'server' });
    const entry = await readFile(path.join(dir, 'generated/server.ts'), 'utf8');
    assert.match(
      entry,
      /gateProvides<PoRootGrants<typeof rootHost, 'host'> \| PoRootGrants<typeof rootSession, 'session'>>\(\)\(contractFixtureStore\)/u,
    );

    // Check the generated entry and the unit test with Effect diagnostics enabled.
    await execute(
      path.join(repo, 'node_modules/.bin/effect-tsgo'),
      ['tsc', '-p', 'tsconfig.json', '--pretty', 'false'],
      { cwd: dir },
    );
    await execute(
      path.join(poCore, 'node_modules/.bin/vitest'),
      ['run', '--root', dir, '--coverage.enabled=false', 'tests/unit'],
      { cwd: dir },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
await test('private plugin renders and passes Po Lint outside the repository', async () => {
  const boilerplate = config.boilerplate.find((entry) => entry.name === 'scaffold-po-user-plugin');
  assert.ok(boilerplate);
  const files = await render(boilerplate);
  const manifest = JSON.parse(files.get('package.json'));
  assert.equal(manifest.name, variables.packageName);
  assert.equal(manifest.private, true);
  assert.equal(manifest.packageManager, `pnpm@${variables.pnpmVersion}`);
  assert.equal(manifest.dependencies['@agimon-ai/po-core'], variables.poVersion);
  assert.equal(manifest.devDependencies['@agimon-ai/po-build'], variables.poVersion);
  assert.ok(!('author' in manifest));
  assert.ok(!files.has('project.json'));
  assert.match(boilerplate.instruction, /help-how-to-create-plugin/u);
  for (const content of files.values()) assert.doesNotMatch(content, /workspace:\*|\.\.\/\.\.\/\.\.\/|Vuong Ngo/u);

  // Use the built Po Lint runtime and its own copy of the rule plugin, not the fixture's dependencies.
  const { createLintCore } = await import('../../../../../../layers/dev/po-lint/dist/index.mjs');
  const { makePlatform } = await import('@agimon-ai/po-core/platform');
  const { createNodePlatformLayer } = await import('@agimon-ai/po-host-node');
  const { Effect } = await import('effect');
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'po-user-plugin-'));
  try {
    for (const [file, content] of files) {
      const target = path.join(workspaceRoot, file);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    }
    const platform = Effect.runSync(Effect.provide(makePlatform, createNodePlatformLayer()));
    const lint = createLintCore({
      fs: platform.env(workspaceRoot),
      path: platform.path,
      moduleLoader: platform.moduleLoader,
      workspaceRoot,
      homeDirectory: workspaceRoot,
    });
    const sources = [...files.keys()].filter((file) => file.endsWith('.ts'));
    const config = await lint.load(sources[0]);
    assert.ok(config.plugins.some((plugin) => plugin.name === 'po-extension'));
    assert.ok(config.rules.has('no-ambient-host-access'));
    const result = await lint.check(sources, { mode: 'preflight' });
    assert.notEqual(result.degraded, true, result.degradedReason);
    assert.equal(result.filesReviewed.length, sources.length);
    assert.deepEqual(result.violations, []);
  } finally {
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

await test('hook, API, root, and effect-service scaffolds use declarative framework dispatch and readiness', async () => {
  const hookFeature = config.features.find((entry) => entry.name === 'scaffold-po-hook');
  const apiFeature = config.features.find((entry) => entry.name === 'scaffold-po-package-api');
  const rootFeature = config.features.find((entry) => entry.name === 'scaffold-po-root');
  const effectFeature = config.features.find((entry) => entry.name === 'scaffold-po-effect-service');
  assert.ok(hookFeature && apiFeature && rootFeature && effectFeature);

  const hookFiles = await render(hookFeature);
  const hookSource = hookFiles.get('src/extensions/workspaces/sessions/(backend)/hook/agent-settled.server.ts');
  assert.ok(hookSource);
  assert.match(hookSource, /export default defineHook<'agent_settled'>\(/u);
  assert.match(hookSource, /name: 'record-fixture-metrics'/u);
  assert.match(hookSource, /description: 'Record fixture metrics after the agent settles'/u);
  assert.match(hookSource, /event: 'agent_settled'/u);
  assert.doesNotMatch(hookSource, /\b(?:registerHook|setInterval|setTimeout)\s*\(/u);
  assert.doesNotMatch(hookSource, /^\s*(?:stage|before|after|concurrent|failure)\s*:/mu);
  assert.match(hookSource, /stage: 'normal'/u);
  assert.match(hookSource, /before.*after/u);
  assert.match(hookSource, /observer-only `concurrent: true`/u);
  assert.match(hookFeature.instruction, /defineHook/u);
  assert.match(hookFeature.instruction, /never call imperative registerHook/u);
  assert.match(hookFeature.instruction, /'guard', 'prepare', 'normal', 'settle', or 'finalize'/u);
  assert.match(hookFeature.instruction, /before\/after/u);
  assert.match(hookFeature.instruction, /concurrent is observer-only/u);
  assert.match(hookFeature.instruction, /failure 'block' is valid only on operation_before/u);

  const apiFiles = await render(apiFeature);
  const apiSource = apiFiles.get('src/extensions/workspaces/sessions/(backend)/api/fixture/route.server.ts');
  assert.ok(apiSource);
  assert.match(apiSource, /export default defineRoute\(api\);/u);
  assert.doesNotMatch(apiSource, /\b(?:registerApi|setInterval|setTimeout)\s*\(/u);
  assert.match(apiFeature.instruction, /defineRoute/u);
  assert.match(apiFeature.instruction, /Do not call imperative registerApi/u);

  const rootFiles = await render(rootFeature);
  const rootSource = rootFiles.get('src/extensions/workspaces/sessions/(backend)/root.server.ts');
  assert.ok(rootSource);
  assert.match(rootSource, /export default defineRoot\(/u);
  assert.doesNotMatch(
    rootSource,
    /\b(?:registerTool|registerCommand|registerHook|registerApi|registerChannel|registerMethod|setInterval|setTimeout)\s*\(/u,
  );
  assert.match(rootSource, /Never wait for readiness during startup or poll/u);

  const effectFiles = await render(effectFeature);
  const effectRootSource = effectFiles.get('src/extensions/workspaces/sessions/(backend)/root.server.ts');
  assert.ok(effectRootSource);
  assert.match(effectRootSource, /defineReadinessContract\(/u);
  assert.match(effectRootSource, /readiness:\s*\[/u);
  assert.match(effectRootSource, /defineService\(/u);
  assert.doesNotMatch(
    effectRootSource,
    /\b(?:registerTool|registerCommand|registerHook|registerApi|registerChannel|registerMethod|setInterval|setTimeout)\s*\(/u,
  );
  assert.match(effectRootSource, /Never wait for readiness during startup or poll/u);
});

await test('scaffold-po-intelligence-contributor generates typed contributor, session root disposal, and safety tests', async () => {
  const repo = fileURLToPath(new URL('../../../../../../', import.meta.url));
  const poCore = path.join(repo, 'packages/core/po-core');
  const poIntelligence = path.join(repo, 'packages/foundations/po-intelligence');
  const { generateExtension } = await import(path.join(repo, 'packages/core/po-build/dist/index.mjs'));
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { realpath, symlink } = await import('node:fs/promises');
  const execute = promisify(execFile);

  const feature = config.features.find((entry) => entry.name === 'scaffold-po-intelligence-contributor');
  assert.ok(feature);
  const rendered = await render(feature);
  const contributor = rendered.get('src/services/intelligenceContribution/index.ts');
  const rootFile = rendered.get('src/extensions/workspaces/sessions/(backend)/root.server.ts');
  const unitTest = rendered.get('tests/unit/intelligenceContribution.test.ts');
  assert.ok(contributor && rootFile && unitTest);

  assert.match(contributor, /defineIntelligenceContributor\(/u);
  assert.match(contributor, /validateIntelligenceDeltaBatch\(/u);
  assert.match(contributor, /@agimon-ai\/po-core\/intelligence/u);
  assert.doesNotMatch(contributor, /@agimon-ai\/po-help/u);
  assert.doesNotMatch(contributor, /@agimon-ai\/po-intelligence/u);

  assert.match(rootFile, /PO_INTELLIGENCE_CONTRACT/u);
  assert.match(rootFile, /scope\.follow\(/u);
  assert.match(rootFile, /registration\.dispose\(\)/u);

  assert.match(unitTest, /stale/u);
  assert.match(unitTest, /suppression/u);
  assert.match(unitTest, /partition/u);
  assert.match(unitTest, /aborts/u);
  assert.match(unitTest, /maxItems/u);

  const dir = await mkdtemp(path.join(os.tmpdir(), 'po-intelligence-scaffold-'));
  try {
    rendered.set('package.json', JSON.stringify({ name: '@acme/po-fixture', type: 'module' }));
    rendered.set(
      'tsconfig.json',
      JSON.stringify({
        extends: path.join(repo, 'tsconfig.effect.json'),
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2023', 'DOM'],
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noUnusedLocals: true,
          skipLibCheck: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          types: [],
        },
        include: ['src', 'generated', 'tests'],
      }),
    );
    for (const [file, content] of rendered) {
      await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await writeFile(path.join(dir, file), content);
    }
    await mkdir(path.join(dir, 'node_modules/@agimon-ai'), { recursive: true });
    await symlink(poCore, path.join(dir, 'node_modules/@agimon-ai/po-core'));
    for (const name of ['effect', 'typebox', 'vitest']) {
      await symlink(await realpath(path.join(poCore, 'node_modules', name)), path.join(dir, 'node_modules', name));
    }

    generateExtension({ packageDir: dir, target: 'server' });

    await execute(
      path.join(repo, 'node_modules/.bin/effect-tsgo'),
      ['tsc', '-p', 'tsconfig.json', '--pretty', 'false'],
      { cwd: dir },
    );

    const registryTestPath = path.join(dir, 'tests/unit/registryIntegration.test.ts');
    const poIntelligenceDist = pathToFileURL(path.join(poIntelligence, 'dist/index.mjs')).href;
    await writeFile(
      registryTestPath,
      [
        "import { PO_INTELLIGENCE_CONTRACT, validateIntelligenceDeltaBatch } from '@agimon-ai/po-core/intelligence';",
        "import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';",
        "import { Effect, Layer } from 'effect';",
        "import { describe, expect, it } from 'vitest';",
        `import { createContributorRegistry } from '${poIntelligenceDist}';`,
        "import rootDefault from '../../src/extensions/workspaces/sessions/(backend)/root.server';",
        "import { createProjectSignalsContributor, PROJECT_SIGNALS_CONTRIBUTOR_ID } from '../../src/services/intelligenceContribution';",
        '',
        "const NOW = '2026-06-01T12:00:00.000Z';",
        "const FUTURE = '2026-06-01T12:10:00.000Z';",
        "const PAST = '2026-06-01T11:50:00.000Z';",
        '',
        'const authority = {',
        "  principalIssuer: 'local',",
        "  principalSubject: 'owner',",
        "  identityKind: 'local-owner' as const,",
        "  constituency: 'personal' as const,",
        "  lane: 'private' as const,",
        "  partitionKey: 'partition-a',",
        "  sessionId: 'session-1',",
        "  sessionGeneration: 'gen-1',",
        '  trustedAssistant: false,',
        "  grants: ['intelligence:read'],",
        "  permittedDestinations: ['session-1'],",
        "  authorityFingerprint: 'fp-partition-a',",
        '};',
        '',
        "describe('generated contributor via real registry', () => {",
        "  it('registers, contributes validated signal & suppression items, and exposes detached public metadata', async () => {",
        "    const registry = createContributorRegistry({ generation: 'gen-1' });",
        '    const contributor = createProjectSignalsContributor({',
        '      loadRecords: () => [',
        "        { id: 's-fresh', revision: 'r1', signalType: 'project-signals.update', state: 'open', summary: 'Fresh signal', observedAt: NOW, expiresAt: FUTURE, partitionKey: 'partition-a' },",
        "        { id: 's-stale', revision: 'r1', signalType: 'project-signals.update', state: 'open', summary: 'Stale signal', observedAt: NOW, expiresAt: PAST, partitionKey: 'partition-a' },",
        "        { id: 's-sup', revision: 'r1', signalType: 'project-signals.update', state: 'open', summary: 'Suppressed signal', observedAt: NOW, expiresAt: FUTURE, partitionKey: 'partition-a', suppressed: true, suppressionReason: 'snoozed' },",
        "        { id: 's-foreign', revision: 'r1', signalType: 'project-signals.update', state: 'open', summary: 'Foreign', observedAt: NOW, expiresAt: FUTURE, partitionKey: 'partition-b' },",
        '      ],',
        '    });',
        '',
        '    const reg = registry.register(contributor);',
        '    const descriptors = registry.describe();',
        '    expect(descriptors).toHaveLength(1);',
        '    expect(descriptors[0]?.id).toBe(PROJECT_SIGNALS_CONTRIBUTOR_ID);',
        "    expect(descriptors[0]?.families).toEqual(['signal', 'suppression']);",
        "    expect(Object.keys(descriptors[0] ?? {})).not.toContain('collect');",
        '',
        '    const entry = registry.get(PROJECT_SIGNALS_CONTRIBUTOR_ID);',
        '    expect(entry).toBeDefined();',
        '    const signal = registry.createCollectionSignal(reg.id, reg.generation);',
        '    const batch = await entry!.definition.collect({ authority, now: NOW, signal });',
        '    const checked = validateIntelligenceDeltaBatch(batch);',
        '    expect(checked.ok).toBe(true);',
        "    expect(batch.items.map((item) => [item.id, item.kind])).toEqual([['s-fresh', 'signal'], ['s-sup:suppressed', 'suppression']]);",
        '    reg.dispose();',
        '    expect(registry.describe()).toHaveLength(0);',
        '    expect(registry.isActive(reg.id, reg.generation)).toBe(false);',
        '    expect(signal.aborted).toBe(true);',
        '    registry.dispose();',
        '  });',
        '',
        "  it('degrades cleanly when loadRecords throws without breaking the registry and keeps disposal identity-safe', async () => {",
        "    const registry = createContributorRegistry({ generation: 'gen-1' });",
        '    const failing = createProjectSignalsContributor({',
        "      loadRecords: () => { throw new Error('boom'); },",
        '    });',
        '    const first = registry.register(failing);',
        '    const entry = registry.get(first.id);',
        '    const signal = registry.createCollectionSignal(first.id, first.generation);',
        "    await expect(entry!.definition.collect({ authority, now: NOW, signal })).rejects.toThrow('boom');",
        '    expect(registry.isActive(first.id, first.generation)).toBe(true);',
        '',
        "    registry.reload('gen-2');",
        '    const second = registry.register(createProjectSignalsContributor({ loadRecords: () => [] }));',
        '    first.dispose();',
        '    expect(registry.isActive(second.id, second.generation)).toBe(true);',
        '    expect(registry.describe()).toHaveLength(1);',
        '    second.dispose();',
        '    expect(registry.describe()).toHaveLength(0);',
        '    registry.dispose();',
        '  });',
        '',
        "  it('mounts generated session root, registers on PO_INTELLIGENCE_CONTRACT follow, and disposes on scope close', async () => {",
        "    const registry = createContributorRegistry({ generation: 'gen-root' });",
        '    const intelligenceService = {',
        '      get generation() { return registry.generation; },',
        '      register: registry.register,',
        '      describe: registry.describe,',
        '    };',
        '    const cleanups: Array<() => void> = [];',
        '    const fakeScope = {',
        '      follow(contract: { key: string }, onBind: (value: unknown) => (() => void) | void) {',
        '        if (contract.key === PO_INTELLIGENCE_CONTRACT.key) {',
        '          const cleanup = onBind(intelligenceService);',
        '          if (cleanup) cleanups.push(cleanup);',
        '        }',
        '        return () => {',
        '          while (cleanups.length > 0) cleanups.pop()?.();',
        '        };',
        '      },',
        '    };',
        '    await Effect.runPromise(',
        '      Effect.scoped(',
        '        Effect.gen(function* () {',
        '          yield* Layer.build(rootDefault.layer);',
        '          expect(registry.describe().map((d) => d.id)).toEqual([PROJECT_SIGNALS_CONTRIBUTOR_ID]);',
        '        }),',
        '      ).pipe(Effect.provide(Layer.succeed(PO_SERVER_SCOPE_CONTRACT, fakeScope as never))),',
        '    );',
        '    expect(registry.describe()).toHaveLength(0);',
        '    registry.dispose();',
        '  });',
        '});',
      ].join('\n'),
    );

    await execute(
      path.join(poCore, 'node_modules/.bin/vitest'),
      ['run', '--root', dir, '--coverage.enabled=false', 'tests/unit'],
      { cwd: dir },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
