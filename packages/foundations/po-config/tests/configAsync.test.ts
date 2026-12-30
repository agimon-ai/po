import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { readAdmittedPoConfig, createHostConfigService, createWorkspaceConfigService } from '../src/exports';
import {
  readPoConfig,
  readPoConfigLayers,
  readPoConfigLenient,
  readWorkspaceDeclarations,
} from '../src/exports/config';
import { makeConfigEngine } from '../src/services/workspaceEngine';
import { testFs, ioContext } from './testFs';

/** The FileSystem readers must agree with the workspace-independent readers on every fixture. */

const temporaries: string[] = [];
afterEach(() => {
  while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
});

function workspace(): { root: string; home: string; repo: string; env: FileSystem } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-config-async-')));
  temporaries.push(root);
  return { root, home: path.join(root, 'home'), repo: path.join(root, 'repo'), env: createNodePlatform().env(root) };
}

function write(filePath: string, yaml: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, yaml);
}

const globalFile = (home: string) => path.join(home, '.po', 'config.yaml');
const repositoryFile = (repo: string) => path.join(repo, '.po', 'config.yaml');
const origins = [['projectTrust'], ['editor', 'command'], ['modes', 'planning', 'main', 'model'], ['computerUse']];

async function expectParity(
  env: FileSystem,
  repo: string | undefined,
  home: string,
  environment: Record<string, string>,
): Promise<void> {
  const options = { path, homeDirectory: home, environment };
  const layers = await readPoConfigLayers(env, repo, context, options);
  const referenceLayers = await readPoConfigLayers(testFs, repo, ioContext, {
    path,
    homeDirectory: home,
    environment: environment,
  });
  expect(layers.globalFile).toEqual(referenceLayers.globalFile);
  expect(layers.repositoryFile).toEqual(referenceLayers.repositoryFile);
  expect(layers.effective).toEqual(referenceLayers.effective);
  for (const keyPath of origins) {
    expect(layers.originOf(keyPath)).toBe(referenceLayers.originOf(keyPath));
    expect(layers.valueAt(keyPath)).toEqual(referenceLayers.valueAt(keyPath));
  }
  if (repo === undefined) return;
  const config = await readPoConfig(env, repo, context, options);
  expect(config).toEqual(
    await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
  );
  expect(config).toEqual(
    await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
  );
  expect(await readPoConfigLenient(env, repo, context, options)).toEqual(
    await readPoConfigLenient(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
  );
}

describe('readWorkspaceDeclarations', () => {
  it('reads only repository declarations, preserving free-form metadata and sibling roots', async () => {
    const { env, home, repo } = workspace();
    write(path.join(home, '.po', 'workspaces.yaml'), 'workspaces: [{name: Personal}]');
    expect(await readWorkspaceDeclarations({ path, fs: env, repositoryRoot: repo, context })).toEqual({
      declarations: [],
      source: undefined,
      notices: [],
    });
    write(
      path.join(repo, '.po', 'workspaces.yaml'),
      `workspaces:
  - name: Agiflow
    path: .
    alias: af
    instructions: Build the product.
    metadata:
      product: agiflow
      nested: {enabled: true, list: [1, null, text]}
  - name: Unsendbox
    path: .
`,
    );
    expect(await readWorkspaceDeclarations({ path, fs: env, repositoryRoot: repo, context })).toEqual({
      declarations: [
        {
          name: 'Agiflow',
          path: '.',
          alias: 'af',
          instructions: 'Build the product.',
          metadata: { product: 'agiflow', nested: { enabled: true, list: [1, null, 'text'] } },
        },
        { name: 'Unsendbox', path: '.' },
      ],
      source: 'workspaces.yaml',
      notices: [],
    });
  });

  it('uses legacy declarations only when the new file is absent, including an empty authoritative list', async () => {
    const { env, repo } = workspace();
    const options = { path, fs: env, repositoryRoot: repo, context };
    write(repositoryFile(repo), 'workspaces: [{name: Legacy, instructions: Keep this}]');
    expect(await readWorkspaceDeclarations(options)).toMatchObject({
      declarations: [{ name: 'Legacy', instructions: 'Keep this' }],
      source: 'config.yaml',
      notices: [expect.stringContaining('deprecated')],
    });
    write(path.join(repo, '.po', 'workspaces.yaml'), 'workspaces: []');
    expect(await readWorkspaceDeclarations(options)).toEqual({
      declarations: [],
      source: 'workspaces.yaml',
      notices: [],
    });
  });

  it('parses a single repository coordinator using exact declaration keys', async () => {
    const { env, repo } = workspace();
    write(
      path.join(repo, '.po', 'workspaces.yaml'),
      'workspaces: [{name: App}, {name: Docs}, {name: Tools}]\ncoordination: { coordinator: App, members: [Docs, Tools] }',
    );
    await expect(readWorkspaceDeclarations({ path, fs: env, repositoryRoot: repo, context })).resolves.toMatchObject({
      coordination: { coordinator: 'App', members: ['Docs', 'Tools'] },
    });
  });

  it.each<[string, string]>([
    ...[
      '{ coordinator: App, members: [] }',
      '{ coordinator: App, members: [Docs, Docs] }',
      '{ coordinator: App, members: [App] }',
      '{ coordinator: App, members: [docs] }',
      '{ coordinator: App, members: [doc] }',
      '{ coordinator: App, members: [Docs], fallback: Home }',
    ].map((block): [string, string] => [
      `workspaces: [{name: App}, {name: Docs, alias: doc}]\ncoordination: ${block}`,
      'Workspace coordination',
    ]),
    ['', 'workspaces list'],
    ['workspaces: [', 'Could not parse'],
    ['workspaces: {}', 'workspaces list'],
    ['workspaces: [{name: A, unknown: true}]', 'contain only'],
    ['workspaces: [{name: A}, {name: a}]', 'duplicate'],
    ['workspaces: [{name: A, alias: af}, {name: B, alias: af}]', 'duplicate alias'],
    ['workspaces: [{name: ../outside}]', '.name'],
    [`workspaces: [{name: "${'a'.repeat(81)}"}]`, '.name'],
    ['workspaces: [{name: A, path: ""}]', '.path'],
    ['workspaces: [{name: A, alias: ""}]', '.alias'],
    ['workspaces: [{name: A, metadata: []}]', '.metadata'],
    ['workspaces: [{name: A, metadata: !!set {value: null}}]', '.metadata'],
    ['workspaces: [{name: A, metadata: {nested: !!set {value: null}}}]', '.metadata'],
    ['workspaces: [{name: A, metadata: {value: .inf}}]', '.metadata'],
    ['workspaces: [{name: A, metadata: &cycle {self: *cycle}}]', '.metadata'],
  ])('rejects invalid new documents without falling back: %s', async (yaml, message) => {
    const { env, repo } = workspace();
    write(repositoryFile(repo), 'workspaces: [{name: Legacy}]');
    write(path.join(repo, '.po', 'workspaces.yaml'), yaml);
    await expect(readWorkspaceDeclarations({ path, fs: env, repositoryRoot: repo, context })).rejects.toThrow(message);
  });
});

describe('readPoConfig over a FileSystem', () => {
  it('reads defaults when neither file nor even the home directory exists, as on a fresh edge filesystem', async () => {
    const { env, home, repo } = workspace();
    expect(await readPoConfig(env, repo, context, { path, homeDirectory: home, environment: {} })).toEqual({
      projectTrust: 'ask',
    });
    await expectParity(env, repo, home, {});
    await expectParity(env, undefined, home, {});
  });

  it('matches the workspace-independent readers for global-only, both, desktop, and home-rooted fixtures', async () => {
    const { env, home, repo } = workspace();
    write(globalFile(home), 'editor:\n  command: vi {file}\nmodes:\n  planning:\n    main:\n      model: openai/g\n');
    await expectParity(env, repo, home, {});
    write(repositoryFile(repo), 'projectTrust: never\nmodes:\n  planning:\n    main:\n      model: openai/r\n');
    await expectParity(env, repo, home, {});
    await expectParity(env, repo, home, { PO_DISTRIBUTION: 'desktop' });
    await expectParity(env, undefined, home, {});
    await expectParity(env, home, home, {});
  });

  it('reports unknown keys leniently and rejects them strictly, like the workspace-independent readers', async () => {
    const { env, home, repo } = workspace();
    // A nested unknown key: root ones only warn in the default form.
    write(repositoryFile(repo), 'projectTrust: ask\nvoice:\n  notAKey: 1\n');
    const options = { path, homeDirectory: home, environment: {} };
    const lenient = await readPoConfigLenient(env, repo, context, options);
    expect(lenient.diagnostics.length).toBeGreaterThan(0);
    expect(lenient).toEqual(
      await readPoConfigLenient(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} }),
    );
    await expect(readPoConfig(env, repo, context, options)).rejects.toThrow('notAKey');
  });
});

it('keeps saved sources independent, previews one replacement, and never caches a saved revision', async () => {
  const { home, repo, env } = workspace();
  const options = { path, fs: env, homeDirectory: home, environment: {} };
  const host = createHostConfigService(options);
  const project = createWorkspaceConfigService({ ...options, workspaceRoot: repo });
  expect((await host.read()).text).toBeUndefined();
  const text = 'editor: {command: owner}';
  write(host.path, text);
  write(project.path, 'projectTrust: never');
  expect(await host.read()).toMatchObject({ path: globalFile(home), text, settings: { editor: { command: 'owner' } } });
  expect((await project.read()).settings.editor).toBeUndefined();
  expect(await project.merged()).toEqual(await readPoConfig(env, repo, context, options));
  expect(await project.merged({ scope: 'workspace', text: 'projectTrust: always' })).toMatchObject({
    projectTrust: 'always',
    editor: { command: 'owner' },
  });
  expect(await project.merged({ scope: 'host', text: 'editor: {command: preview}' })).toMatchObject({
    projectTrust: 'never',
    editor: { command: 'preview' },
  });
  expect((await host.read()).text).toBe(text);
  write(project.path, 'voice: {futureKey: 1}');
  await expect(project.read()).rejects.toThrow();
  expect((await project.read({ lenient: true })).text).toBe('voice: {futureKey: 1}');
  write(project.path, 'projectTrust: invalid');
  await expect(project.read()).rejects.toThrow();
  // Lenient reads drop the one rejected value and keep the file's text for the editor.
  expect(await project.read({ lenient: true })).toMatchObject({
    text: 'projectTrust: invalid',
    settings: { projectTrust: 'ask' },
  });
  expect((await host.read()).text).toBe(text);
  const same = createWorkspaceConfigService({ ...options, workspaceRoot: home });
  expect((await same.read()).text).toBeUndefined();
});

it('admits host features only while retaining workspace Automatic policy', async () => {
  const { env, home, repo } = workspace();
  write(globalFile(home), 'review: {features: {code: {enabled: false}}}');
  write(
    repositoryFile(repo),
    'review: {model: local, features: {code: {enabled: true, models: [p/m]}, goal: {enabled: true}}}',
  );
  const config = await readAdmittedPoConfig(env, { cwd: repo, environment: { HOME: home } }, repo, context, path);
  expect(config.review).toEqual({ model: 'local', features: { code: { enabled: false } } });
  const source = createWorkspaceConfigService({
    path,
    fs: env,
    workspaceRoot: repo,
    homeDirectory: home,
    environment: {},
    reviewFeaturesTrusted: true,
  });
  expect(source.reviewFeaturesTrusted).toBe(true);
  expect((await source.merged()).review?.features?.code).toEqual({ enabled: true, models: ['p/m'] });
});

it('rechecks admitted layers across concurrent checkouts, environment changes, edits and deletion', async () => {
  const { repo, home, env } = workspace();
  const other = path.join(repo, 'other');
  write(repositoryFile(repo), 'projectTrust: never');
  write(repositoryFile(other), 'projectTrust: always');
  write(path.join(repo, '.po', 'dev', 'config.yaml'), 'projectTrust: always');
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeConfigEngine;
        yield* Effect.promise(async () => {
          const read = (cwd: string, PO_ENVIRONMENT?: string) =>
            readAdmittedPoConfig(
              env,
              { cwd, environment: { HOME: home, PO_ENVIRONMENT } },
              undefined,
              context,
              path,
              engine,
            );
          const results = await Promise.all([read(repo), read(other), read(repo, 'dev')]);
          expect(results.map((x) => x.projectTrust)).toEqual(['never', 'always', 'always']);
          results[0]!.projectTrust = 'always';
          expect((await read(repo)).projectTrust).toBe('never');
          write(repositoryFile(repo), 'projectTrust: invalid');
          await expect(read(repo)).rejects.toThrow('projectTrust');
          write(repositoryFile(repo), 'projectTrust: always');
          expect((await read(repo)).projectTrust).toBe('always');
          fs.unlinkSync(repositoryFile(repo));
          expect((await read(repo)).projectTrust).toBe('ask');
        });
      }),
    ).pipe(Effect.provide(Path.layer)),
  );
});

it('shares only frozen MCP metadata across siblings and keys all source and staging inputs', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeConfigEngine;
        const other = yield* makeConfigEngine;
        const projection = {
          version: 1,
          enabled: true,
          fingerprint: 'same',
          repoRoot: '/repo',
          stagingDirectory: '/run',
          sources: [
            { sourceId: 'user', owner: 'user', format: 'native', configPath: '/home/mcp.json', contentDigest: 'a' },
          ],
        } as const;
        const input = { sessionId: 'one', generation: 'a', projection };
        const first = engine.projection(input).getSnapshot();
        const sibling = engine.projection({ ...input, sessionId: 'two', generation: 'b' });
        expect(sibling).toMatchObject({ sessionId: 'two', generation: 'b' });
        expect(sibling.getSnapshot()).toBe(first);
        expect(first).not.toBe(projection);
        expect(Object.isFrozen(first.sources[0])).toBe(true);
        expect(other.projection(input).getSnapshot()).not.toBe(first);
        expect(
          engine.projection({ ...input, projection: { ...projection, stagingDirectory: '/other' } }).getSnapshot(),
        ).not.toBe(first);
        expect(
          engine
            .projection({
              ...input,
              projection: { ...projection, sources: [{ ...projection.sources[0], contentDigest: 'b' }] },
            })
            .getSnapshot(),
        ).not.toBe(first);
        expect(() => engine.projection({ ...input, projection: { ...projection, repoRoot: '' } })).toThrow();
        expect(engine.projection(input).getSnapshot()).toBe(first);
      }),
    ).pipe(Effect.provide(Path.layer)),
  );
});

it('isolates sibling review results and prompt contexts and recovers from invalid input', async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeConfigEngine;
        yield* Effect.promise(async () => {
          const read = (model: string) =>
            engine.parseReview('/review.yaml', 'llm: {providers: [{model: ' + model + '}]}');
          const first = await read('one');
          first!.pop();
          expect(await read('one')).toMatchObject([{ model: 'one' }]);
          await expect(read('[')).rejects.toThrow('Invalid review policy');
          expect(await read('two')).toMatchObject([{ model: 'two' }]);
          const validate = engine.templates.validatePromptTemplate;
          expect(validate('{{ name }}', ['name'], { name: 'a' }).ok).toBe(true);
          expect(validate('{{ name }}', [], {}).ok).toBe(false);
          expect(validate('{{ other }}', ['name'], { name: 'b' }).ok).toBe(false);
          expect(validate('{{ name }}', ['name'], { name: 'b' }).ok).toBe(true);
        });
      }),
    ).pipe(Effect.provide(Path.layer)),
  );
});
