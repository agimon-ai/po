import { globSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it, vi } from 'vitest';

import { assertCodemodeContract } from '../contractGuard';

const root = fileURLToPath(new URL('../../../../..', import.meta.url));

// Indirect registrations: the registering file doesn't call the namespace factory itself.
const indirect: Record<string, string> = {
  'po-profile': 'createProfileAdminNamespace',
  'po-calendar': 'createCalendarAdminNamespace',
  'po-wake': 'createWakeAdminNamespace',
};

// One registration site that a shared registrar uses for several namespaces.
const registrars: Record<string, readonly string[]> = {
  registerModelTiers: ['createModelTiersNamespace', 'createModelTierAdminNamespace'],
  registerPrompts: ['createPromptsNamespace', 'createPromptAdminNamespace'],
};

// These integration tests assert the mounted namespace rather than constructing it directly.
const mounted: Record<string, string> = {
  goal: "namespaces.get('goal')",
  createComputerNamespace: 'test.registered.at(-1)',
};

function registrationTargets(source: string, pkg: string) {
  const targets = new Set(
    Array.from(
      source.matchAll(/\b((?:create\w+|portableDesign|objective|sessionAdmin)Namespace)\s*\(/gu),
      (m) => m[1]!,
    ),
  );
  if (indirect[pkg]) targets.add(indirect[pkg]);
  // Files registers itself, unlike shell, llm and the conditional page namespace.
  if (source.includes('createShellNamespace(')) targets.delete('createFilesNamespace');
  if (source.includes('tools.namespace')) targets.add('loadJobTools');
  if (source.includes('tracker.namespace(')) targets.add('createWorkflowTracker'); // dynamicWorkflow
  // Node and edge share createMcpNamespace; only Node adds the Help-only mcpTest.
  if (source.includes('runtime.testServerNamespace')) targets.add('createSessionServers');
  return targets;
}

it('pairs every repository namespace registration with a factory-specific discovery contract', async () => {
  const missing: string[] = [];
  const contributors = new Set<string>();
  const packages = globSync(['packages/*/*/package.json', 'layers/*/*/package.json'], { cwd: root });
  for (const manifest of packages) {
    const dir = join(root, dirname(manifest));
    const pkg = basename(dir);
    const required = new Set<string>();
    for (const file of globSync('src/**/*.ts', { cwd: dir })) {
      // Documentation examples are not registrations or factory calls.
      const source = readFileSync(join(dir, file), 'utf8').replace(/^[ \t]*(?:\/\/.*|\/\*[\s\S]*?\*\/)/gmu, '');
      const registrations = source.match(
        pkg === 'po-codemode' ? /\bregistry\.register\s*\(/gu : /\bcodemode\.register\s*\(/gu,
      );
      if (!registrations) continue;
      const targets = registrationTargets(source, pkg);
      const shared = Object.keys(registrars).filter((name) => source.includes(name + '('));
      // One computer registration selects either the direct or delegated factory.
      const delegated =
        pkg === 'po-computer-use' &&
        targets.has('createComputerNamespace') &&
        targets.has('createDelegatedComputerNamespace');
      if (targets.size + shared.length !== registrations.length + Number(delegated))
        missing.push(pkg + '/' + file + ': map each registration to a namespace factory');
      for (const name of shared) for (const target of registrars[name]!) targets.add(target);
      for (const target of targets) required.add(target);
    }
    if (!required.size) continue;
    contributors.add(pkg);
    // Goal and its Help admin namespace share one bindDeclaredNamespace registration site.
    if (pkg === 'po-goal') required.add('goal');
    if (pkg === 'po-computer-use' && required.has('createDelegatedComputerNamespace')) {
      const { createDelegatedComputerNamespace } = await import(join(dir, 'src/services/computerNamespace/index.ts'));
      const run = {
        sessionId: 'session',
        caller: 'main' as const,
        signal: new AbortController().signal,
        onDispose: vi.fn(),
      };
      assertCodemodeContract({
        namespace: createDelegatedComputerNamespace({
          sessionId: run.sessionId,
          lifetime: run.signal,
          delegate: { steer: vi.fn(), progress: vi.fn() },
          recording: {
            startPolicy: { message: () => 'Start recording?' },
            finishPolicy: { message: () => 'Stop recording?' },
            status: vi.fn(),
            start: vi.fn(),
            finish: vi.fn(),
          },
        }),
        run,
        examples: `computer.steer({ direction: 'Continue' });
(await computer.progress()).notes[0].name.toUpperCase();
// @ts-expect-error steering requires a direction
computer.steer({});`,
      });
      required.delete('createDelegatedComputerNamespace');
    }
    if (pkg === 'po-intelligence' && required.has('createIntelligenceDoctorNamespace')) {
      const { createIntelligenceDoctorNamespace } = await import(
        join(dir, 'src/services/intelligenceDoctorNamespace/index.ts')
      );
      const run = {
        sessionId: 'session',
        caller: 'main' as const,
        signal: new AbortController().signal,
        onDispose: vi.fn(),
      };
      assertCodemodeContract({
        namespace: createIntelligenceDoctorNamespace({
          sessionId: run.sessionId,
          resolve: vi.fn(),
          connection: vi.fn(),
          chart: vi.fn(),
        }),
        run,
        examples: `(await intelligenceDoctor.scan({ scope: 'self' })).issues.map(issue => issue.id);
// @ts-expect-error scan requires an explicit scope
intelligenceDoctor.scan({});`,
      });
      required.delete('createIntelligenceDoctorNamespace');
    }
    const allTargets = [...required];
    for (const file of globSync('tests/**/*.test.ts', { cwd: dir })) {
      const test = readFileSync(join(dir, file), 'utf8');
      if (!test.includes('@agimon-ai/po-codemode/testing')) continue;
      // Single-factory suites may construct the namespace in a shared fixture.
      const factories = allTargets.filter((target) => test.includes(mounted[target] ?? target + '('));
      const blocks = factories.length === 1 ? [test] : test.split(/^\s*(?:it|test)\s*\(/mu);
      for (const block of blocks) {
        if (!/\bassertCodemodeContract\s*\(/u.test(block)) continue;
        for (const target of factories) {
          if (block.includes(mounted[target] ?? target + '(')) required.delete(target);
        }
      }
    }
    for (const target of required) missing.push(pkg + ': assertCodemodeContract for ' + target);
  }
  expect([...contributors]).toEqual(
    expect.arrayContaining(['po-codemode', 'po-workflow', 'po-mcp', 'po-intelligence', 'po-space']),
  );
  expect(missing).toEqual([]);
}, 30_000);
