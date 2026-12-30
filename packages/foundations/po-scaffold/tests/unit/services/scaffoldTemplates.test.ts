import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ArtifactAccessError, createArtifactText } from '@agimon-ai/po-artifact/artifactFiles';
import type { PoConfinedWriteService } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import {
  SCAFFOLD_BUILTIN_SET_ID,
  SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY,
  SCAFFOLD_DOCUMENTS_ROOT,
  SCAFFOLD_TEMPLATE_ROOT,
} from '../../../src/constants/scaffold';
import { createScaffoldLibrary } from '../../../src/services/scaffoldLibrary';
import { createScaffoldNamespace } from '../../../src/services/scaffoldNamespace';
import { createScaffoldTemplates, matchScaffoldTemplates } from '../../../src/services/scaffoldTemplates';
import { memoryFs } from '../../helpers/memoryFs';

const testPath = createNodePlatform().path;

const ROOT = '/repo';
const templateRoot = fileURLToPath(new URL(`../../../${SCAFFOLD_TEMPLATE_ROOT}/`, import.meta.url));
const signal = new AbortController().signal;

const readBundled = (file: string) => readFile(path.join(templateRoot, file), 'utf8').catch(() => '');

function setup(failAfter?: number) {
  const memory = memoryFs(failAfter === undefined ? {} : { failAfter });
  memory.mkdir(ROOT);
  const templates = createScaffoldTemplates({
    path: testPath,
    workspaceRoot: ROOT,
    fs: memory.fs,
    confinedWrite: memory.confinedWrite,
    readTemplate: readBundled,
  });
  return { ...memory, templates };
}

/** Each property's example, else its default, else a value every bundled pattern accepts. */
function exampleVariables(schema: Record<string, unknown>): Record<string, unknown> {
  const properties = (schema.properties ?? {}) as Record<string, { example?: unknown; default?: unknown }>;
  return Object.fromEntries(
    Object.entries(properties).map(([name, property]) => [name, property.example ?? property.default ?? 'fixture']),
  );
}

const PACKAGE = {
  boilerplate: 'scaffold-po-extension',
  targetFolder: 'layers/fixture',
  variables: {
    packageName: 'po-fixture',
    packageDescription: 'Inspect fixture data',
    packageKeyword: 'fixture-data',
    commandName: 'po-fixture',
    commandDescription: 'Inspect fixture',
  },
};

describe('scaffold templates', () => {
  it('opts into a workspace engine and a distinct session projection', async () => {
    const { files, templates } = setup();
    const { projectPath } = await templates.create(
      { ...PACKAGE, variables: { ...PACKAGE.variables, workspaceBacked: true } },
      signal,
    );
    const base = ROOT + '/' + projectPath + '/';
    expect(JSON.parse(String(files.get(base + 'package.json'))).poServer.scopes).toEqual(['workspace', 'session']);
    expect(files.get(base + 'src/extensions/workspaces/(backend)/root.server.ts')).toContain(
      'defineService(WorkspaceEngine',
    );
    expect(files.get(base + 'src/extensions/workspaces/sessions/(backend)/root.server.ts')).toContain(
      'inject: [WorkspaceEngine]',
    );
    expect(files.get(base + 'src/services/sessionProjection/index.ts')).toContain(
      "projectionOf: 'po/po-fixture/engine'",
    );
    expect(files.get(base + 'src/services/workspaceEngine/type.ts')).toContain('PoInvocationCapabilities');
  });

  it('builds and checks the workspace-backed plugin in an isolated checkout', { timeout: 90000 }, async () => {
    const { files, templates } = setup();
    const { projectPath } = await templates.create(
      { ...PACKAGE, variables: { ...PACKAGE.variables, workspaceBacked: true } },
      signal,
    );
    const checkout = mkdtempSync(path.join(tmpdir(), 'po-workspace-plugin-'));
    const here = fileURLToPath(new URL('../../../', import.meta.url));
    const repo = path.resolve(here, '../../..');
    const cwd = path.join(checkout, projectPath);
    try {
      // Mirror the repository layout and reuse installed tools without a network install.
      symlinkSync(path.join(repo, 'configs'), path.join(checkout, 'configs'), 'dir');
      symlinkSync(path.join(here, 'node_modules'), path.join(checkout, 'node_modules'), 'dir');
      mkdirSync(path.join(cwd, 'node_modules/@agimon-ai'), { recursive: true });
      symlinkSync(
        path.join(repo, 'packages/core/po-contract'),
        path.join(cwd, 'node_modules/@agimon-ai/po-contract'),
        'dir',
      );
      for (const [key, value] of files) {
        const target = path.join(checkout, path.relative(ROOT, key));
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, value);
      }
      const run = (tool: string, ...args: string[]) => {
        const root = tool.startsWith('ox') ? repo : here;
        execFileSync(path.join(root, 'node_modules/.bin', tool), args, { cwd, encoding: 'utf8', timeout: 30000 });
      };
      run('tsdown');
      run('tsc', '--noEmit');
      run('oxfmt', 'src', 'tests', 'tsdown.config.ts', 'vitest.config.ts');
      run('oxlint', 'src', 'tests', 'tsdown.config.ts', 'vitest.config.ts');
      run('oxfmt', 'src', 'tests', 'tsdown.config.ts', 'vitest.config.ts', '--check');
      run('tsdown', '--no-config', 'generated/server.ts', '--platform', 'browser', '--out-dir', 'dist/edge');
      run('vitest', '--run');
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('creates a package, then renders every bundled feature into it strictly', async () => {
    const { files, templates } = setup();
    const preview = await templates.preview(PACKAGE, signal);
    expect(preview).toMatchObject({ projectPath: 'layers/fixture/po-fixture', existingFiles: [] });
    expect(files.size).toBe(0);

    const created = await templates.create(PACKAGE, signal);
    expect(created.createdFiles).toEqual(preview.files);
    const manifest = JSON.parse(String(files.get(`${ROOT}/layers/fixture/po-fixture/package.json`) ?? '{}'));
    expect(manifest.name).toBe('@agimon-ai/po-fixture');
    expect(manifest.poServer.scopes).toEqual(['session']);
    expect(preview.files.some((file) => file.includes('workspaceEngine') || file.endsWith('/root.server.ts'))).toBe(
      false,
    );
    await expect(templates.create(PACKAGE, signal)).rejects.toThrow('already exists');

    const features = (await templates.list()).filter((template) => template.kind === 'feature');
    expect(features.length).toBeGreaterThan(10);
    for (const feature of features) {
      const result = await templates.add(
        {
          feature: feature.name,
          projectPath: created.projectPath,
          variables: exampleVariables(feature.variablesSchema),
        },
        signal,
      );
      expect(result.createdFiles.length + result.skippedFiles.length, feature.name).toBeGreaterThan(0);
    }
  });

  it.each(['scaffold-po-root', 'scaffold-po-effect-service'])(
    'renders session admission guidance for %s',
    async (feature) => {
      const { files, templates } = setup();
      const created = await templates.create(PACKAGE, signal);
      const { projectPath } = created;
      const variables =
        feature === 'scaffold-po-root'
          ? { scope: 'session', rootName: 'reportIndex', rootDescription: 'Index reports' }
          : { scope: 'session', effectServiceName: 'reportIndex', effectServiceDescription: 'Index reports' };
      const added = await templates.add({ feature, projectPath, variables }, signal);
      const read = (file: string) => files.get(ROOT + '/' + projectPath + '/' + file);
      expect(read('po-lint.config.yaml')).toContain('po-extension/recommended');
      const root = read('src/extensions/workspaces/sessions/(backend)/root.server.ts');
      const service = read('src/services/reportIndex/index.ts');
      for (const source of [root, service]) {
        expect(source).not.toMatch(/ManagedRuntime|Effect\.run|Symbol\.for/u);
      }
      if (feature === 'scaffold-po-root') {
        expect(root).toContain('Effect.acquireRelease(');
        expect(root).toContain('Effect.sync(() => value.dispose())');
      } else {
        expect(root).toContain('defineService(ReportIndexService, makeReportIndex)');
        expect(service).toContain('Effect.acquireRelease(');
        const tool = read('src/extensions/workspaces/sessions/(backend)/tool/report-index-read.server.ts');
        expect(tool).toContain('yield* PoInvocation');
        expect(tool).toMatch(/invocation\.runExit\([\s\S]*?\{ signal \}/u);
        expect(tool).not.toMatch(/ManagedRuntime|Effect\.run/u);
      }
      for (const text of [root, read('README.md'), created.instruction, added.instruction]) {
        expect(text).toContain('scope.resolve');
        expect(text).toContain('scope.follow');
        expect(text).toContain('Effect.forkScoped');
        expect(text).toContain('PoInvocation.runExit');
        expect(text).toContain('session.onAdmissionReady?.(drain)');
        expect(text).toContain('unsubscribe in a scope finalizer');
        expect(text).toContain('Never wait for readiness during startup or poll');
        expect(text).toContain('sessions.revive(sessionId, { automatic: true })');
        expect(text).toContain('stable requestId');
        expect(text).toContain('never retry side effects');
      }
    },
  );

  it('renders scaffold-po-effect-service errors into src/dataTypes and scaffolds standalone data types', async () => {
    const { files, templates } = setup();
    const { projectPath } = await templates.create(PACKAGE, signal);

    const effectPreview = await templates.previewFeature(
      {
        feature: 'scaffold-po-effect-service',
        projectPath,
        variables: { scope: 'session', effectServiceName: 'reportIndex', effectServiceDescription: 'Index reports' },
      },
      signal,
    );
    expect(effectPreview.files).toContain(`${projectPath}/src/dataTypes/reportIndexErrors.ts`);

    const effectAdded = await templates.add(
      {
        feature: 'scaffold-po-effect-service',
        projectPath,
        variables: { scope: 'session', effectServiceName: 'reportIndex', effectServiceDescription: 'Index reports' },
      },
      signal,
    );
    const read = (file: string) => String(files.get(`${ROOT}/${projectPath}/${file}`) ?? '');
    const errorsFile = read('src/dataTypes/reportIndexErrors.ts');
    const schemaFile = read('src/schemas/reportIndexService.ts');
    const serviceFile = read('src/services/reportIndex/index.ts');
    const serviceTypeFile = read('src/services/reportIndex/type.ts');
    const serviceTestFile = read('tests/unit/services/reportIndex.test.ts');

    expect(errorsFile).toContain("import { Data } from 'effect';");
    expect(errorsFile).toContain(
      "export class ReportIndexMissingError extends Data.TaggedError('ReportIndexMissingError')",
    );
    expect(schemaFile).toContain("export { ReportIndexMissingError } from '../dataTypes/reportIndexErrors';");
    expect(schemaFile).not.toContain('Data.TaggedError');
    expect(serviceFile).toContain("from '../../dataTypes/reportIndexErrors'");
    expect(serviceTypeFile).toContain("from '../../dataTypes/reportIndexErrors'");
    expect(serviceTestFile).toContain("from '../../../src/dataTypes/reportIndexErrors'");
    expect(effectAdded.instruction).toContain('src/dataTypes');

    const dataTypePreview = await templates.previewFeature(
      {
        feature: 'scaffold-po-data-type',
        projectPath,
        variables: { dataTypeName: 'reportMissing', dataTypeDescription: 'Raised when a report cannot be found' },
      },
      signal,
    );
    expect(dataTypePreview.files).toEqual([`${projectPath}/src/dataTypes/reportMissing.ts`]);

    const dataTypeAdded = await templates.add(
      {
        feature: 'scaffold-po-data-type',
        projectPath,
        variables: { dataTypeName: 'reportMissing', dataTypeDescription: 'Raised when a report cannot be found' },
      },
      signal,
    );
    const dataTypeFile = read('src/dataTypes/reportMissing.ts');
    expect(dataTypeFile).toContain("import { Data } from 'effect';");
    expect(dataTypeFile).toContain("export class ReportMissingError extends Data.TaggedError('ReportMissingError')");
    expect(dataTypeAdded.instruction).toContain('src/dataTypes');

    for (const source of [errorsFile, schemaFile, serviceFile, serviceTypeFile, dataTypeFile]) {
      expect(() => stripTypeScriptTypes(source)).not.toThrow();
    }

    const sets = [
      {
        id: SCAFFOLD_BUILTIN_SET_ID,
        label: 'Po',
        description: 'Po',
        enabled: true,
        origin: 'builtin' as const,
        templates: await templates.list(),
      },
    ];
    const matches = matchScaffoldTemplates(sets, 'packages/foo/src/dataTypes/reportMissing.ts');
    expect(matches.map((m) => m.name)).toEqual(['scaffold-po-data-type']);
  });

  it('renders hook identity without changing event-based paths or service behavior', async () => {
    const { files, templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    const result = await templates.add(
      {
        feature: 'scaffold-po-hook',
        projectPath: created.projectPath,
        variables: {
          eventName: 'agent_settled',
          hookName: 'record-session-metrics',
          hookDescription: 'Record session metrics after the agent settles',
        },
      },
      signal,
    );
    expect(result.createdFiles).toEqual([
      `${created.projectPath}/src/extensions/workspaces/sessions/(backend)/hook/agent-settled.server.ts`,
      `${created.projectPath}/src/services/agentSettledHook/type.ts`,
      `${created.projectPath}/src/services/agentSettledHook/index.ts`,
      `${created.projectPath}/tests/unit/services/agentSettledHook.test.ts`,
    ]);
    const hook = files.get(`${ROOT}/${result.createdFiles[0]}`);
    expect(hook).toContain("export default defineHook<'agent_settled'>({");
    expect(hook).toContain("name: 'record-session-metrics',");
    expect(hook).toContain("description: 'Record session metrics after the agent settles',");
    expect(hook).toContain("event: 'agent_settled',");
    expect(hook).toContain('handle: (_event, context) => handleAgentSettled({ sessionId: context.sessionId })');
    expect(hook).toContain("from '../../../../../services/agentSettledHook'");
    expect(files.get(`${ROOT}/${result.createdFiles[2]}`)).toContain('handleAgentSettled');
    expect(files.get(`${ROOT}/${result.createdFiles[3]}`)).toContain('handleAgentSettled');
  });

  it.each([{}, { savedSession: true }])('only emits a lazy saved GET on opt-in: %j', async (options) => {
    const { files, templates } = setup();
    const { projectPath } = await templates.create(PACKAGE, signal);
    await templates.add(
      {
        feature: 'scaffold-po-package-api',
        projectPath,
        variables: { pluginId: 'runner', topic: 'runner', ...options },
      },
      signal,
    );
    const entry = files.get(ROOT + '/' + projectPath + '/src/exports/apiContracts.ts');
    const contract = files.get(ROOT + '/' + projectPath + '/src/schemas/apiContracts.ts');
    if (!('savedSession' in options)) {
      expect(contract).toBeUndefined();
      expect(entry).toBeUndefined();
      return;
    }
    expect(entry).toContain("export { apiContracts, default } from '../schemas/apiContracts'");
    expect(contract).toContain('export default apiContracts');
    expect(contract).toContain("authentication: 'owner'");
    expect(entry).toContain('export async function loadSavedSessionApi');
    expect(entry).toMatch(
      /request.method !== 'GET'.*405.*pathname !== routes.item.path.*404.*await import\('..\/services\/runnerApi'\)/s,
    );
    expect(entry).not.toContain("from '../services/");
  });

  it('resolves prompt paths and reads through the mounted package resource', async () => {
    const { files, templates } = setup();
    const { projectPath } = await templates.create(PACKAGE, signal);
    const result = await templates.add(
      {
        feature: 'scaffold-po-prompt',
        projectPath,
        variables: { promptName: 'help-how-to-extra', promptDescription: 'Read more' },
      },
      signal,
    );
    const route = files.get(ROOT + '/' + result.createdFiles[1]);
    expect(route).toContain('definePackageResource((resources) =>');
    expect(route).toContain('when: PO_HELP_WHEN');
    expect(route).toContain('read: () => resources.read(');
  });

  it('names the pinned guide skill on a scaffolded namespace', async () => {
    const { files, templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    await templates.add(
      {
        feature: 'scaffold-po-codemode',
        projectPath: created.projectPath,
        variables: {
          namespaceName: 'salesReports',
          namespaceSummary: 'Write reports.',
          skillDescription: 'Write reports.',
          packageName: '@agimon-ai/po-fixture',
        },
      },
      signal,
    );
    const base = `${ROOT}/${created.projectPath}`;
    const root = files.get(base + '/src/extensions/workspaces/sessions/(backend)/root.server.ts');
    expect(root).toContain("from '@agimon-ai/po-core/codemode'");
    expect(root).not.toContain('@agimon-ai/po-codemode');
    expect(root).toMatch(/scope\.follow\(PO_CODEMODE_CONTRACT,[\s\S]*?new AbortController\(\)/u);
    expect(root).toContain('closed.signal.throwIfAborted()');
    expect(root).toMatch(/closed\.abort\(\);\s*registration\.dispose\(\)/u);
    const ns = files.get(`${base}/src/services/salesReportsNamespace/index.ts`);
    expect(ns).toContain("from '@agimon-ai/po-core/codemode'");
    expect(ns).not.toContain('@agimon-ai/po-codemode');
    expect(ns).toContain("access: { caller: 'main', childScope: 'session-only', effect: 'read' },");
    expect(ns).toContain("guide: 'codemode-how-to-sales-reports',");
    const resource = files.get(
      base + '/src/extensions/workspaces/sessions/(backend)/resource/codemode-how-to-sales-reports.server.ts',
    );
    expect(resource).toContain('definePackageResource((resources) =>');
    expect(resource).toContain('pinned: true');
    expect(resource).toContain('read: () => resources.read(');
    const contract = files.get(base + '/tests/unit/services/salesReportsNamespace.test.ts');
    expect(contract).toContain("from '@agimon-ai/po-core/codemode'");
    expect(contract).toContain('assertCodemodeContract({');
    expect(contract).toContain("await salesReports.echo({ text: 'hi' })");
    expect(files.has(`${base}/src/prompts/codemode-how-to-sales-reports/SKILL.md`)).toBe(true);
  });

  it('withdraws superseded direct tools inside scope.follow for scaffold-po-codemode', async () => {
    const { files, templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    const added = await templates.add(
      {
        feature: 'scaffold-po-codemode',
        projectPath: created.projectPath,
        variables: {
          namespaceName: 'salesReports',
          namespaceSummary: 'Write reports.',
          skillDescription: 'Write reports.',
          packageName: '@agimon-ai/po-fixture',
          supersededTools: 'write_report, list_reports',
        },
      },
      signal,
    );
    expect(added.instruction).not.toContain('Add @agimon-ai/po-codemode as a workspace dependency');
    expect(added.instruction).toContain('@agimon-ai/po-core/codemode');
    const root = files.get(
      `${ROOT}/${created.projectPath}/src/extensions/workspaces/sessions/(backend)/root.server.ts`,
    );
    expect(root).toContain('agent.registerToolRestriction({');
    expect(root).toContain("excludedTools: ['write_report', 'list_reports'],");
    expect(root).toContain('restriction.dispose();');
  });

  it('scaffolds a direct tool with forModel, boundToolText, closed schema, and assertToolContract', async () => {
    const { files, templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    await templates.add(
      {
        feature: 'scaffold-po-tool',
        projectPath: created.projectPath,
        variables: {
          toolName: 'write_report',
          toolDescription: 'Write the session report.',
        },
      },
      signal,
    );
    const base = `${ROOT}/${created.projectPath}`;
    const schema = files.get(`${base}/src/schemas/writeReportTool.ts`);
    expect(schema).toContain('additionalProperties: false');
    const service = files.get(`${base}/src/services/writeReportTool/index.ts`);
    expect(service).toContain("from '@agimon-ai/po-core/toolOutput'");
    expect(service).toContain('context: PoHeadlessExecutionContext');
    expect(service).toContain('forModel(context)');
    expect(service).toContain('boundToolText(');
    const testFile = files.get(`${base}/tests/unit/services/writeReportTool.test.ts`);
    expect(testFile).toContain("from '@agimon-ai/po-core/testing'");
    expect(testFile).toContain('assertToolContract(');
  });
  it.each([
    { hookName: undefined },
    { hookDescription: undefined },
    { hookName: '' },
    { hookName: 'Bad-Name' },
    { hookName: 'snake_case' },
    { hookName: '-leading' },
    { hookName: 'trailing-' },
    { hookName: 'double--dash' },
    { hookName: 'a'.repeat(65) },
    { hookDescription: '' },
    { hookDescription: '   ' },
    { hookDescription: 'a'.repeat(241) },
    { hookDescription: 'First line\nSecond line' },
    { hookDescription: 'Trailing newline\n' },
    { hookDescription: 'Carriage\rreturn' },
    { hookDescription: "Unsafe 'quote'" },
    { hookDescription: 'Unsafe "quote"' },
    { hookDescription: 'Unsafe \\backslash' },
    { hookDescription: 'Unsafe */ comment' },
  ])('rejects invalid hook metadata before writing: %j', async (invalid) => {
    const { files, templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    const before = new Map(files);
    const variables: Record<string, unknown> = {
      eventName: 'agent_settled',
      hookName: 'record-session-metrics',
      hookDescription: 'Record session metrics',
      ...invalid,
    };
    // Missing required properties must fail too, not only explicit invalid values.
    for (const name of Object.keys(variables)) if (variables[name] === undefined) delete variables[name];
    await expect(
      templates.add({ feature: 'scaffold-po-hook', projectPath: created.projectPath, variables }, signal),
    ).rejects.toThrow('Invalid variables for scaffold-po-hook');
    expect(files).toEqual(before);
  });

  it('accepts hook metadata at its length limits', async () => {
    const { templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    await expect(
      templates.add(
        {
          feature: 'scaffold-po-hook',
          projectPath: created.projectPath,
          variables: { eventName: 'agent_settled', hookName: 'a'.repeat(64), hookDescription: 'a'.repeat(240) },
        },
        signal,
      ),
    ).resolves.toMatchObject({ skippedFiles: [] });
  });

  it('rejects bad variables and escaping paths before writing anything', async () => {
    const { files, templates } = setup();
    await expect(
      templates.create({ ...PACKAGE, variables: { ...PACKAGE.variables, packageName: 'Bad Name' } }, signal),
    ).rejects.toThrow('Invalid variables for scaffold-po-extension');
    await expect(templates.create({ ...PACKAGE, targetFolder: '../outside' }, signal)).rejects.toThrow(
      'inside the workspace',
    );
    await expect(
      templates.add({ feature: 'scaffold-po-constants', projectPath: 'missing', variables: {} }, signal),
    ).rejects.toThrow('Invalid variables');
    await expect(templates.preview({ ...PACKAGE, boilerplate: 'scaffold-nope' }, signal)).rejects.toThrow(
      'Available: scaffold-po-extension',
    );
    await expect(
      templates.add(
        {
          feature: 'scaffold-po-constants',
          projectPath: 'missing',
          variables: { commandName: 'a', commandDescription: 'b' },
        },
        signal,
      ),
    ).rejects.toThrow('does not exist');
    expect(files.size).toBe(0);
  });

  it('creates the user plugin at a workspace-relative path using its listed variables', async () => {
    const { files, templates } = setup();
    const template = (await templates.list()).find(({ name }) => name === 'scaffold-po-user-plugin');
    expect(template?.kind).toBe('boilerplate');
    const input = { boilerplate: template!.name, variables: exampleVariables(template!.variablesSchema) };
    const preview = await templates.preview(input, signal);
    expect(preview.projectPath).toBe('my-po-plugin');
    const result = await templates.create(input, signal);
    expect(result).toMatchObject({ createdFiles: preview.files, skippedFiles: [], incomplete: false });
    expect(files.has(`${ROOT}/my-po-plugin/.oxlintrc.json`)).toBe(true);
    const tsconfig = JSON.parse(String(files.get(`${ROOT}/my-po-plugin/tsconfig.json`)));
    expect(tsconfig.extends).toBeUndefined();
    expect(tsconfig.compilerOptions.strict).toBe(true);
  });

  it('throws when the default writer fails before any file lands', async () => {
    const { templates } = setup(0);
    await expect(templates.create(PACKAGE, signal)).rejects.toThrow('before writing any files');
  });

  it('reports only newly landed custom targets on partial failure and skips a no-op', async () => {
    const memory = memoryFs();
    memory.put(`${ROOT}/project/old.txt`, 'keep');
    let writes = 0;
    const templates = createScaffoldTemplates({
      path: testPath,
      workspaceRoot: ROOT,
      fs: memory.fs,
      readTemplate: async (file) =>
        file === 'scaffold.yaml'
          ? 'features:\n  - name: example\n    includes: [old.txt, new.txt, last.txt]\n'
          : 'rendered',
      write: async ({ files }) => {
        writes++;
        expect(files.map(({ path }) => path)).toEqual(['project/new.txt', 'project/last.txt']);
        memory.put(`${ROOT}/project/new.txt`, 'custom');
        throw new Error('disk full');
      },
    });
    const input = { feature: 'example', projectPath: 'project', variables: {} };
    await expect(templates.add(input, signal)).resolves.toMatchObject({
      createdFiles: ['project/new.txt'],
      skippedFiles: ['project/old.txt'],
      incomplete: true,
    });
    expect(memory.files.get(`${ROOT}/project/old.txt`)).toBe('keep');
    memory.put(`${ROOT}/project/last.txt`, 'filled');
    await expect(templates.add(input, signal)).resolves.toMatchObject({
      createdFiles: [],
      skippedFiles: ['project/old.txt', 'project/new.txt', 'project/last.txt'],
      incomplete: false,
    });
    expect(writes).toBe(1);
  });

  it('returns the files it wrote when a write fails partway', async () => {
    const { files, templates } = setup(2);
    const result = await templates.create(PACKAGE, signal);
    expect(result).toMatchObject({ incomplete: true, skippedFiles: [] });
    expect(result.createdFiles).toHaveLength(2);
    expect(files.size).toBe(2);
  });

  it('writes to the artifact folder only when asked, and keeps workspace writes out of it', async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'po-scaffold-artifact-')));
    try {
      const repo = path.join(base, 'repo');
      // The pinned artifact folder can sit inside the checkout; a symlink is another spelling of it.
      const artifacts = path.join(repo, '.po/artifacts/s1');
      mkdirSync(artifacts, { recursive: true });
      symlinkSync(artifacts, path.join(repo, 'alias'), 'dir');
      const yaml = [
        'boilerplate:',
        '  - name: report',
        '    includes: ["report.md->reports/{{ title }}.md"]',
        '    variables_schema: { type: object, properties: { title: { type: string } }, required: [title] }',
        '  - name: pair',
        '    includes: ["report.md->reports/{{ title }}.md", "report.md->{{ second }}"]',
        '    variables_schema: { type: object, properties: { title: { type: string }, second: { type: string } }, required: [title, second] }',
        '  - name: race',
        '    includes: [race.md]',
        '    variables_schema: { type: object, properties: { body: { type: string } }, required: [body] }',
      ].join('\n');
      const sources: Record<string, string> = {
        'scaffold.yaml': yaml,
        'report.md': '# {{ title }}',
        'race.md': '{{ body }}',
      };
      const nodeFs = createNodePlatform().env(repo);
      const nodeConfinedWrite: PoConfinedWriteService = {
        async write(targetRoot, relativePath, content) {
          await createArtifactText(testPath, targetRoot, relativePath, content, nodeFs, {
            mode: 0o644,
            dirMode: 0o755,
            createRoot: false,
          });
        },
      };
      const options = {
        fs: nodeFs,
        confinedWrite: nodeConfinedWrite,
        readTemplate: async (file: string) => sources[file] ?? '',
      };
      const templates = createScaffoldTemplates({
        path: testPath,
        ...options,
        workspaceRoot: repo,
        artifactRoot: artifacts,
      });
      const input = { boilerplate: 'report', variables: { title: 'q3' } };

      await expect(templates.preview({ ...input, destination: 'artifact' }, signal)).resolves.toMatchObject({
        destination: 'artifact',
        files: ['artifact:reports/q3.md'],
      });
      await expect(templates.create({ ...input, destination: 'artifact' }, signal)).resolves.toMatchObject({
        destination: 'artifact',
        createdFiles: ['artifact:reports/q3.md'],
        incomplete: false,
      });
      expect(readFileSync(path.join(artifacts, 'reports/q3.md'), 'utf8')).toBe('# q3');
      await expect(templates.create({ ...input, destination: 'artifact' }, signal)).rejects.toThrow('already exist');

      await expect(templates.create({ ...input, targetFolder: 'alias' }, signal)).rejects.toThrow(
        "Use destination: 'artifact'",
      );
      await expect(templates.create({ ...input, targetFolder: '.po/artifacts/s1' }, signal)).rejects.toThrow(
        "Use destination: 'artifact'",
      );
      await expect(
        templates.create({ ...input, destination: 'artifact', targetFolder: '../escape' }, signal),
      ).rejects.toThrow('inside the workspace');
      await expect(templates.create(input, signal)).resolves.toMatchObject({ createdFiles: ['reports/q3.md'] });
      expect(readFileSync(path.join(repo, 'reports/q3.md'), 'utf8')).toBe('# q3');

      // Each destination needs its root; neither falls back to the other.
      await expect(
        createScaffoldTemplates({ path: testPath, ...options, workspaceRoot: repo }).preview(
          { ...input, destination: 'artifact' },
          signal,
        ),
      ).rejects.toThrow('no artifact folder');
      await expect(
        createScaffoldTemplates({ path: testPath, ...options, artifactRoot: artifacts }).preview(input, signal),
      ).rejects.toThrow('no checkout');

      // One bad target refuses the whole batch before anything lands.
      const pair = (second: string) => ({
        boilerplate: 'pair',
        destination: 'artifact' as const,
        variables: { title: 'mixed', second },
      });
      await expect(templates.create(pair('workflow/run.md'), signal)).rejects.toThrow('private');
      await expect(templates.create(pair('a\\b.md'), signal)).rejects.toThrow('forward slashes');
      await expect(templates.create(pair('@space:x.md'), signal)).rejects.toThrow('plain relative path');
      expect(existsSync(path.join(artifacts, 'reports/mixed.md'))).toBe(false);

      // Two creates of one file: exactly one lands and its bytes stay.
      const raced = await Promise.allSettled(
        ['first', 'second'].map((body) =>
          templates.create({ boilerplate: 'race', destination: 'artifact', variables: { body } }, signal),
        ),
      );
      expect(raced.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
      const winner = raced[0]!.status === 'fulfilled' ? 'first' : 'second';
      expect(readFileSync(path.join(artifacts, 'race.md'), 'utf8')).toBe(winner);

      // A set's own writer serves workspace calls as before; artifact calls refuse before reaching it.
      let writes = 0;
      const written = createScaffoldTemplates({
        path: testPath,
        ...options,
        workspaceRoot: repo,
        artifactRoot: artifacts,
        write: async ({ files }) => {
          writes++;
          return files.map(({ path: file }) => file);
        },
      });
      const plugin = { boilerplate: 'report', variables: { title: 'plugin' } };
      await expect(written.create(plugin, signal)).resolves.toMatchObject({ createdFiles: ['reports/plugin.md'] });
      await expect(written.create({ ...plugin, destination: 'artifact' }, signal)).rejects.toThrow('own writer');
      expect(writes).toBe(1);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('reports a host without exclusive artifact creation instead of falling back to a plain write', async () => {
    vi.resetModules();
    vi.doMock('@agimon-ai/po-artifact/artifactFiles', async (actual) => ({
      ...(await actual<object>()),
      createArtifactText: async () => {
        throw new Error('Exclusive artifact creation is unavailable on this host.');
      },
    }));
    try {
      const { createScaffoldTemplates: create } = await import('../../../src/services/scaffoldTemplates');
      const memory = memoryFs();
      const templates = create({
        path: testPath,
        workspaceRoot: ROOT,
        artifactRoot: '/artifacts',
        fs: memory.fs,
        readTemplate: async (file) =>
          file === 'scaffold.yaml' ? 'boilerplate:\n  - name: note\n    includes: [note.md]\n' : '# Note',
      });
      await expect(
        templates.create({ boilerplate: 'note', destination: 'artifact', variables: {} }, signal),
      ).rejects.toThrow('unavailable on this host');
      expect(memory.files.size).toBe(0);
    } finally {
      vi.doUnmock('@agimon-ai/po-artifact/artifactFiles');
    }
  });
});

describe('scaffold namespace', () => {
  const run = (sessionId: string, runSignal = signal) => ({ sessionId, signal: runSignal, onDispose: () => {} });

  function namespaceSetup(assertAvailable = () => {}) {
    const memory = memoryFs();
    memory.mkdir(ROOT);
    const library = createScaffoldLibrary({
      path: testPath,
      fs: memory.fs,
      packaged: () => [
        {
          source: { id: SCAFFOLD_BUILTIN_SET_ID, label: 'Po extension', description: '', readTemplate: readBundled },
          origin: 'builtin',
          owner: 'test',
        },
      ],
      directories: async () => ({ host: '/home/.po/scaffolds' }),
      workspaceRoot: ROOT,
    });
    const namespace = createScaffoldNamespace({
      path: testPath,
      sessionId: 's1',
      signal,
      library,
      workspaceRoot: ROOT,
      fs: memory.fs,
      confinedWrite: memory.confinedWrite,
      assertAvailable,
    });
    return { ...memory, library, namespace };
  }

  it('binds only for its own live session and validates input at the boundary', async () => {
    const { namespace } = namespaceSetup();
    expect(() => namespace.bind(run('s2'))).toThrow('different session');
    expect(() => namespace.bind(run('s1', AbortSignal.abort()))).toThrow();

    const members = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
    expect(Object.keys(members).sort()).toEqual(['add', 'create', 'list', 'preview', 'previewFeature']);
    for (const name of Object.keys(members)) expect(namespace.declarations).toContain(`${name}(`);
    await expect(members.create!({ boilerplate: 'scaffold-po-extension', extra: true })).rejects.toThrow();
    await expect(members.list!()).resolves.toEqual([
      expect.objectContaining({
        id: SCAFFOLD_BUILTIN_SET_ID,
        templates: expect.arrayContaining([expect.objectContaining({ kind: 'feature' })]),
      }),
    ]);
    await expect(members.preview!(PACKAGE)).resolves.toMatchObject({ operation: 'create' });
    await expect(members.previewFeature!({ feature: 'scaffold-nope', projectPath: 'p' })).rejects.toThrow(
      'Unknown feature',
    );
  });

  it('hides a set turned off in Settings and refuses to use it', async () => {
    const { library, namespace } = namespaceSetup();
    await library.setEnabled({ scope: 'host', id: SCAFFOLD_BUILTIN_SET_ID, enabled: false }, signal);
    const members = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
    await expect(members.list!()).resolves.toEqual([]);
    await expect(members.preview!(PACKAGE)).rejects.toThrow('turned off in Settings');
  });

  it('finds the features that create a future path, with the project folder before the match', async () => {
    const { library, namespace } = namespaceSetup();
    const members = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
    const service = (await members.list!({ path: 'packages/x/src/services/foo/index.ts' })) as {
      feature: string;
      projectPath: string;
      set: string;
    }[];
    expect(service.length).toBeGreaterThan(1);
    expect(service).toContainEqual(
      expect.objectContaining({
        set: SCAFFOLD_BUILTIN_SET_ID,
        feature: 'scaffold-po-service',
        projectPath: 'packages/x',
      }),
    );
    // Package-relative: the match covers the whole path, so the project is the workspace root.
    const prompts = (await members.list!({ path: 'src/prompts/guide/SKILL.md' })) as { projectPath: string }[];
    expect(prompts).toContainEqual(expect.objectContaining({ feature: 'scaffold-po-prompt', projectPath: '.' }));
    expect(prompts.every((match) => match.projectPath === '.')).toBe(true);
    await expect(members.list!({ path: '../x/src/services/a.ts' })).rejects.toThrow('inside the workspace');
    // list() without a path keeps its shape: patterns stay internal.
    const [set] = (await members.list!()) as { templates: Record<string, unknown>[] }[];
    expect(set!.templates.some((template) => 'patterns' in template)).toBe(false);

    await library.setEnabled({ scope: 'host', id: SCAFFOLD_BUILTIN_SET_ID, enabled: false }, signal);
    await expect(members.list!({ path: 'packages/x/src/services/foo/index.ts' })).resolves.toEqual([]);
  });

  it('hands rendered files to a plugin set writer instead of writing text', async () => {
    const memory = memoryFs();
    memory.mkdir(ROOT);
    const written: string[] = [];
    const library = createScaffoldLibrary({
      path: testPath,
      fs: memory.fs,
      packaged: () => [
        {
          origin: 'plugin',
          owner: '@acme/slides',
          source: {
            id: 'slides',
            label: 'Slides',
            description: '',
            readTemplate: async (file) =>
              file === 'scaffold.yaml'
                ? 'boilerplate:\n  - name: deck\n    folder: decks\n    includes: [outline.md]\nfeatures:\n  - name: slide\n    includes: ["slide.md->{{ title }}.md"]\n    variables_schema: { type: object, properties: { title: { type: string } }, required: [title] }\n'
                : file.endsWith('.md')
                  ? '# {{ title | upper }}'
                  : '',
            write: async (output) => {
              written.push(...output.files.map((file) => `${output.operation}:${file.path}:${String(file.content)}`));
              return output.files.map((file) => file.path.replace(/\.md$/u, '.pptx'));
            },
          },
        },
      ],
    });
    const namespace = createScaffoldNamespace({
      path: testPath,
      sessionId: 's1',
      signal,
      library,
      workspaceRoot: ROOT,
      fs: memory.fs,
      confinedWrite: memory.confinedWrite,
      assertAvailable: () => {},
    });
    const members = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
    // Liquid is strict: an undefined variable fails the render before anything is written.
    await expect(members.create!({ set: 'slides', boilerplate: 'deck', variables: {} })).rejects.toThrow('title');
    expect(written).toEqual([]);
    memory.put(`${ROOT}/decks/.keep`, '');
    await expect(
      members.previewFeature!({ set: 'slides', feature: 'slide', projectPath: 'decks', variables: { title: 'intro' } }),
    ).resolves.toMatchObject({ files: ['decks/intro.md'] });
    await expect(
      members.add!({ set: 'slides', feature: 'slide', projectPath: 'decks', variables: { title: 'intro' } }),
    ).resolves.toMatchObject({ createdFiles: ['decks/intro.pptx'] });
    expect(written).toEqual(['add:decks/intro.md:# INTRO']);
    expect(memory.files.has(`${ROOT}/decks/intro.md`)).toBe(false);
    await expect(members.create!({ set: 'nope', boilerplate: 'deck', variables: {} })).rejects.toThrow(
      'Unknown template set',
    );
  });

  it('refuses calls once the package is no longer available', async () => {
    let available = true;
    const { namespace } = namespaceSetup(() => {
      if (!available) throw new Error('inactive');
    });
    const members = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
    available = false;
    await expect(members.list!()).rejects.toThrow('inactive');
    await expect(members.add!({ feature: 'x', projectPath: 'p', variables: {} })).rejects.toThrow('inactive');
  });
});

describe('Step 2: confined rendering, confined writes, path matching, and body-validated previews', () => {
  const run = (sessionId: string, runSignal = signal) => ({ sessionId, signal: runSignal, onDispose: () => {} });
  const docsRoot = fileURLToPath(new URL(`../../../${SCAFFOLD_DOCUMENTS_ROOT}/`, import.meta.url));
  const readDocs = (file: string) => readFile(path.join(docsRoot, file), 'utf8').catch(() => '');

  it('matches path probes accurately across features and boilerplates with exact vs candidate distinction', async () => {
    const memory = memoryFs();
    const library = createScaffoldLibrary({
      path: testPath,
      fs: memory.fs,
      packaged: () => [
        {
          origin: 'builtin',
          owner: '@agimon-ai/po-scaffold',
          source: { id: SCAFFOLD_BUILTIN_SET_ID, label: 'Po extension', description: '', readTemplate: readBundled },
        },
        {
          origin: 'builtin',
          owner: '@agimon-ai/po-scaffold',
          source: { id: 'documents', label: 'Documents', description: '', readTemplate: readDocs },
        },
        {
          origin: 'plugin',
          owner: '@agimon-ai/po-style-system',
          source: {
            id: 'style-system',
            label: 'Style System',
            description: '',
            readTemplate: async (file) =>
              file === 'scaffold.yaml'
                ? `boilerplate: []\nfeatures:\n  - name: story\n    description: Add story\n    destinations: [workspace]\n    patterns: ["*.stories.tsx"]\n    variables_schema: { type: object, properties: { name: { type: string } }, required: [name] }\n    includes: ["story.tsx->{{ name }}.stories.tsx"]\n`
                : 'export default {};\n',
          },
        },
        {
          origin: 'plugin',
          owner: '@agimon-ai/po-workflow',
          source: {
            id: 'workflows',
            label: 'Workflows',
            description: '',
            readTemplate: async (file) =>
              file === 'scaffold.yaml'
                ? `boilerplate:\n  - name: dag\n    description: Create a dag workflow.\n    targetFolder: automations\n    patterns: ["**/*.workflow.yaml"]\n    variables_schema: { type: object, properties: { name: { type: string, default: dag } } }\n    includes: ["dag.yaml->{{ name | kebabCase }}.workflow.yaml"]\nfeatures: []\n`
                : 'name: dag\n',
          },
        },
        {
          origin: 'plugin',
          owner: '@agimon-ai/po-spreadsheet',
          source: {
            id: 'spreadsheets',
            label: 'Spreadsheets',
            description: '',
            readTemplate: async (file) =>
              file === 'scaffold.yaml'
                ? `boilerplate:\n  - name: blank-workbook\n    description: Blank workbook\n    destinations: [space, artifact, workspace]\n    patterns: ["**/*.xlsx"]\n    variables_schema: { type: object, properties: { name: { type: string } }, required: [name] }\n    includes: ["blank.xlsx->{{ name | kebabCase }}.xlsx"]\nfeatures: []\n`
                : new Uint8Array([80, 75, 3, 4]),
          },
        },
      ],
      directories: async () => ({ host: '/home/.po/scaffolds' }),
      workspaceRoot: ROOT,
    });

    const sets = (await library.list(signal)).filter((s) => s.enabled && !s.error);

    // Probe 1: style-system/story deepest match -> exact projectPath
    const storyMatches = matchScaffoldTemplates(sets, 'layers/web/po-spreadsheet/src/components/Button.stories.tsx');
    expect(storyMatches).toEqual([
      expect.objectContaining({
        kind: 'feature',
        set: 'style-system',
        feature: 'story',
        projectPath: 'layers/web/po-spreadsheet/src/components',
        matchType: 'exact',
        owner: '@agimon-ai/po-style-system',
      }),
    ]);

    // Probe 2: workflows/deploy.workflow.yaml -> candidate noting automations targetFolder
    const workflowMatches = matchScaffoldTemplates(sets, 'workflows/deploy.workflow.yaml');
    expect(workflowMatches).toEqual([
      expect.objectContaining({
        kind: 'boilerplate',
        set: 'workflows',
        boilerplate: 'dag',
        targetFolder: 'automations',
        matchType: 'candidate',
      }),
    ]);

    // Probe 3: data/budget.xlsx -> spreadsheets/blank-workbook with inferred targetFolder 'data'
    const xlsxMatches = matchScaffoldTemplates(sets, 'data/budget.xlsx');
    expect(xlsxMatches).toEqual([
      expect.objectContaining({
        kind: 'boilerplate',
        set: 'spreadsheets',
        boilerplate: 'blank-workbook',
        targetFolder: 'data',
        matchType: 'exact',
      }),
    ]);

    // Probe 4: docs/notes/decision.md -> documents/report & decision-record as candidate matches
    const docsMatches = matchScaffoldTemplates(sets, 'docs/notes/decision.md');
    expect(docsMatches.map((m) => `${m.set}/${m.name}:${m.matchType}`)).toEqual([
      'documents/report:candidate',
      'documents/decision-record:candidate',
    ]);

    // Probe 5 (exclusive): packages/foo/src/prompts/bar/SKILL.md -> ONLY po-extension/scaffold-po-prompt
    const promptMatches = matchScaffoldTemplates(sets, 'packages/foo/src/prompts/bar/SKILL.md');
    expect(promptMatches.map((m) => `${m.set}/${m.name}`)).toEqual(['po-extension/scaffold-po-prompt']);
    expect(promptMatches[0]).toMatchObject({ kind: 'feature', projectPath: 'packages/foo' });

    // Probe 7: <pkg>/src/services/foo/index.ts -> only features writing src/services/<name>/index.ts (not 9)
    const serviceMatches = matchScaffoldTemplates(sets, 'packages/foo/src/services/foo/index.ts');
    expect(serviceMatches.map((m) => m.name).sort()).toEqual([
      'scaffold-po-effect-service',
      'scaffold-po-provider',
      'scaffold-po-root',
      'scaffold-po-service',
      'scaffold-po-service-implementation',
    ]);

    // kinds filter
    expect(matchScaffoldTemplates(sets, 'data/budget.xlsx', ['feature'])).toEqual([]);
    expect(matchScaffoldTemplates(sets, 'data/budget.xlsx', ['boilerplate'])).toHaveLength(1);
  });

  it('rejects forbidden filesystem-backed Liquid tags (include, render, layout) without calling the writer', async () => {
    for (const tag of ['{% include "secret.txt" %}', '{% render "secret.txt" %}', '{% layout "secret.txt" %}']) {
      const memory = memoryFs();
      memory.mkdir(ROOT);
      const writeSpy = vi.fn(memory.confinedWrite.write);
      const templates = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: ROOT,
        fs: memory.fs,
        confinedWrite: { write: writeSpy },
        readTemplate: async (file) =>
          file === 'scaffold.yaml' ? 'boilerplate:\n  - name: bad\n    includes: [note.md]\nfeatures: []\n' : tag,
      });
      await expect(templates.preview({ boilerplate: 'bad', variables: {} }, signal)).rejects.toThrow(
        'scaffold_render_failed',
      );
      await expect(templates.create({ boilerplate: 'bad', variables: {} }, signal)).rejects.toThrow(
        'scaffold_render_failed',
      );
      expect(writeSpy).not.toHaveBeenCalled();
    }
  });

  it('refuses unbound confinedWrite at Stage 1 with 503 and 0 library.openTemplate calls while artifact destination succeeds', async () => {
    const openTemplate = vi.fn();
    const base = mkdtempSync(path.join(tmpdir(), 'po-scaffold-stage1-'));
    try {
      const artifacts = path.join(base, 'artifacts');
      mkdirSync(artifacts, { recursive: true });
      const nodeFs = createNodePlatform().env(base);
      const library = createScaffoldLibrary({
        path: testPath,
        fs: nodeFs,
        packaged: () => [
          {
            origin: 'builtin',
            owner: '@agimon-ai/po-scaffold',
            source: { id: 'documents', label: 'Documents', description: '', readTemplate: readDocs },
          },
        ],
        directories: async () => ({ host: path.join(base, 'host') }),
        workspaceRoot: base,
      });
      const spyLibrary = {
        ...library,
        openTemplate: (...args: Parameters<typeof library.openTemplate>) => {
          openTemplate(...args);
          return library.openTemplate(...args);
        },
      };
      const namespace = createScaffoldNamespace({
        path: testPath,
        sessionId: 's1',
        signal,
        library: spyLibrary,
        workspaceRoot: base,
        artifactRoot: artifacts,
        fs: nodeFs,
        assertAvailable: () => {},
      });
      const members = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
      const docInput = { set: 'documents', boilerplate: 'report', variables: { title: 'Q4', question: 'Why?' } };
      for (const call of [
        () => members.preview!(docInput),
        () => members.create!(docInput),
        () => members.previewFeature!({ set: 'documents', feature: 'x', projectPath: 'p', variables: {} }),
        () => members.add!({ set: 'documents', feature: 'x', projectPath: 'p', variables: {} }),
      ]) {
        await expect(call()).rejects.toThrow('scaffold_destination_unavailable');
        await expect(call()).rejects.toThrow(SCAFFOLD_DESTINATION_UNAVAILABLE_RECOVERY);
      }
      expect(openTemplate).not.toHaveBeenCalled();

      // Artifact destination still succeeds without confinedWrite.
      await expect(members.create!({ ...docInput, destination: 'artifact' })).resolves.toMatchObject({
        destination: 'artifact',
        createdFiles: ['artifact:documents/q4.md'],
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('handles symlinked checkout root, rejects nonexistent checkout root without creating it, and enforces Stage-2 preflight & status mapping', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'po-scaffold-confined-'));
    try {
      const realRepo = path.join(base, 'real-repo');
      const linkRepo = path.join(base, 'link-repo');
      const missingRepo = path.join(base, 'missing-repo');
      mkdirSync(realRepo, { recursive: true });
      symlinkSync(realRepo, linkRepo);

      const nodeFs = createNodePlatform().env(base);
      const realConfinedWrite: PoConfinedWriteService = {
        async write(targetRoot, relativePath, content) {
          await createArtifactText(testPath, targetRoot, relativePath, content, nodeFs, {
            mode: 0o644,
            dirMode: 0o755,
            createRoot: false,
          });
        },
      };
      const readSimple = async (file: string) =>
        file === 'scaffold.yaml'
          ? 'boilerplate:\n  - name: note\n    includes: ["note.md->sub/note.md"]\nfeatures:\n  - name: empty\n    includes: ["a.md->a.md?flag=yes"]\n    variables_schema: { type: object, properties: { flag: { type: string } } }\n'
          : '# Hello\n';

      // Symlinked checkout root succeeds
      const viaLink = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: linkRepo,
        fs: nodeFs,
        confinedWrite: realConfinedWrite,
        readTemplate: readSimple,
      });
      await expect(viaLink.create({ boilerplate: 'note', variables: {} }, signal)).resolves.toMatchObject({
        createdFiles: ['sub/note.md'],
      });
      expect(readFileSync(path.join(realRepo, 'sub/note.md'), 'utf8')).toBe('# Hello\n');

      // Nonexistent checkout root fails with scaffold_path_invalid on both preview and create and stays absent
      const missingTemplates = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: missingRepo,
        fs: nodeFs,
        confinedWrite: realConfinedWrite,
        readTemplate: readSimple,
      });
      await expect(missingTemplates.preview({ boilerplate: 'note', variables: {} }, signal)).rejects.toThrow(
        'scaffold_path_invalid',
      );
      await expect(missingTemplates.create({ boilerplate: 'note', variables: {} }, signal)).rejects.toThrow(
        'scaffold_path_invalid',
      );
      expect(existsSync(missingRepo)).toBe(false);

      // Stage-2 preflight includes projectPath even with zero selected files and runs before canonical/exists
      const seenTargets: string[][] = [];
      const orderTemplates = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: realRepo,
        fs: nodeFs,
        confinedWrite: {
          preflight(_root, targets) {
            seenTargets.push([...(targets ?? [])]);
            throw new ArtifactAccessError({ message: 'Dangling symlink', status: 403 });
          },
          write: realConfinedWrite.write,
        },
        readTemplate: readSimple,
      });
      await expect(
        orderTemplates.previewFeature(
          { feature: 'empty', projectPath: 'nested/dir', variables: { flag: 'no' } },
          signal,
        ),
      ).rejects.toThrow('scaffold_path_invalid');
      expect(seenTargets).toEqual([[path.join(realRepo, 'nested/dir')]]);

      // Status mappings: 403 -> scaffold_path_invalid, 409 -> scaffold_target_exists, 503 -> scaffold_destination_unavailable
      for (const [status, expectedCode] of [
        [403, 'scaffold_path_invalid'],
        [404, 'scaffold_path_invalid'],
        [409, 'scaffold_target_exists'],
        [503, 'scaffold_destination_unavailable'],
      ] as const) {
        const mappedTemplates = createScaffoldTemplates({
          path: testPath,
          workspaceRoot: realRepo,
          fs: nodeFs,
          confinedWrite: {
            async write() {
              throw new ArtifactAccessError({ message: `boom ${status}`, status: status });
            },
          },
          readTemplate: async (file) =>
            file === 'scaffold.yaml'
              ? 'boilerplate:\n  - name: fresh\n    includes: ["note.md->fresh.md"]\nfeatures: []\n'
              : '# Fresh\n',
        });
        await expect(mappedTemplates.create({ boilerplate: 'fresh', variables: {} }, signal)).rejects.toThrow(
          expectedCode,
        );
      }

      // Ancestor symlink swapped between preview and write is refused by confinedWrite
      const swapRepo = path.join(base, 'swap-repo');
      const outside = path.join(base, 'outside');
      mkdirSync(swapRepo, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const swapTemplates = createScaffoldTemplates({
        path: testPath,
        workspaceRoot: swapRepo,
        fs: nodeFs,
        confinedWrite: realConfinedWrite,
        readTemplate: readSimple,
      });
      await expect(swapTemplates.preview({ boilerplate: 'note', variables: {} }, signal)).resolves.toMatchObject({
        files: ['sub/note.md'],
      });
      symlinkSync(outside, path.join(swapRepo, 'sub'));
      await expect(swapTemplates.create({ boilerplate: 'note', variables: {} }, signal)).rejects.toThrow(
        'scaffold_path_invalid',
      );
      expect(existsSync(path.join(outside, 'note.md'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('validates template bodies and directory preconditions on preview (including ordinary-file projectPath with 0 files)', async () => {
    const memory = memoryFs();
    memory.mkdir(ROOT);
    memory.put(`${ROOT}/not-a-dir`, 'plain file');
    memory.mkdir(`${ROOT}/existing-folder`);
    const writeSpy = vi.fn(memory.confinedWrite.write);
    const templates = createScaffoldTemplates({
      path: testPath,
      workspaceRoot: ROOT,
      fs: memory.fs,
      confinedWrite: { write: writeSpy },
      readTemplate: async (file) => {
        if (file === 'scaffold.yaml') {
          return [
            'boilerplate:',
            '  - name: broken',
            '    includes: [broken.md]',
            '  - name: owned',
            '    folder: existing-folder',
            '    includes: [ok.md]',
            'features:',
            '  - name: optional',
            '    includes: ["ok.md->ok.md?flag=yes"]',
            '    variables_schema: { type: object, properties: { flag: { type: string } } }',
          ].join('\n');
        }
        if (file === 'broken.md') return '{{ missing_var }}';
        if (file === 'ok.md') return '# ok';
        return '';
      },
    });

    // Broken Liquid body fails on preview with zero writes
    await expect(templates.preview({ boilerplate: 'broken', variables: {} }, signal)).rejects.toThrow('missing_var');
    // Existing ownFolder fails on preview
    await expect(templates.preview({ boilerplate: 'owned', variables: {} }, signal)).rejects.toThrow(
      'scaffold_target_exists',
    );
    // Ordinary-file projectPath with zero selected files fails on both previewFeature and add
    await expect(
      templates.previewFeature({ feature: 'optional', projectPath: 'not-a-dir', variables: { flag: 'no' } }, signal),
    ).rejects.toThrow('scaffold_project_missing');
    await expect(
      templates.add({ feature: 'optional', projectPath: 'not-a-dir', variables: { flag: 'no' } }, signal),
    ).rejects.toThrow('scaffold_project_missing');
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('scaffolds a contributor template set with host-gated registration, extends support, and path discovery', async () => {
    const { files, templates } = setup();
    const created = await templates.create(PACKAGE, signal);
    const matched = matchScaffoldTemplates(
      [
        {
          id: 'po-extension',
          label: 'Po extension',
          description: '',
          origin: 'builtin',
          enabled: true,
          templates: await templates.list(),
        },
      ],
      `${created.projectPath}/templates/custom-docs/scaffold.yaml`,
    );
    expect(matched.map((m) => m.name)).toContain('scaffold-po-template-set');

    const added = await templates.add(
      {
        feature: 'scaffold-po-template-set',
        projectPath: created.projectPath,
        variables: {
          setId: 'custom-docs',
          setLabel: 'Custom docs',
          setDescription: 'Extra document templates',
          templateName: 'brief',
          extendsSet: 'documents',
          packageName: '@agimon-ai/po-fixture',
        },
      },
      signal,
    );
    expect(added.createdFiles).toEqual([
      `${created.projectPath}/templates/custom-docs/scaffold.yaml`,
      `${created.projectPath}/templates/custom-docs/README.md.liquid`,
      `${created.projectPath}/src/services/scaffoldTemplates/index.ts`,
      `${created.projectPath}/src/extensions/(backend)/root.server.ts`,
      `${created.projectPath}/tests/unit/services/scaffoldTemplates.test.ts`,
    ]);
    const yaml = String(files.get(`${ROOT}/${added.createdFiles[0]}`));
    expect(yaml).toContain('extends: documents');
    expect(yaml).toContain('name: brief');
    expect(yaml).toContain("folder: '{{ title | kebabCase }}'");
    const starter = String(files.get(`${ROOT}/${added.createdFiles[1]}`));
    expect(starter).toContain('# {{ title }}');
    const rootFile = String(files.get(`${ROOT}/${added.createdFiles[3]}`));
    expect(rootFile).toContain("if (host.scope !== 'host') return;");
    expect(rootFile).toContain('scope.follow(SCAFFOLD_REGISTRY_CONTRACT,');
    expect(rootFile).toContain('return () => registration.dispose()');
  });
});
