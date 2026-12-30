import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { codemodeNamespaceAccess, codemodeNamespaceWhen } from '../../src/rules/codemodeNamespace.js';

const roots: string[] = [];
function fixture(source: string, relative = 'packages/modes/po-sample/src/services/sampleSession/index.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codemode-namespace-'));
  roots.push(root);
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const modeLoop = [
  'let registration: { dispose(): void } | undefined;',
  'host.subscribeSelection((selection) => {',
  "  if (selection.mode === 'plan') registration ??= codemode.register('@agimon-ai/po-sample', { name: 'sample', access: {} });",
  '  else { registration?.dispose(); registration = undefined; }',
  '});',
].join('\n');

describe('codemode-namespace-when', () => {
  it('flags a subscribeSelection callback that registers and disposes a namespace', () => {
    expect(codemodeNamespaceWhen.check?.(fixture(modeLoop), '/')).toContain('declare when');
  });

  it('allows a declarative when namespace', () => {
    const source = "codemode.register('@agimon-ai/po-sample', { name: 'sample', when: PO_PLAN_WHEN, access: {} });";
    expect(codemodeNamespaceWhen.check?.(fixture(source), '/')).toBeNull();
  });

  it('allows documented non-mode reconcilers by path or comment', () => {
    expect(
      codemodeNamespaceWhen.check?.(
        fixture(modeLoop, 'packages/foundations/po-codemode/src/services/filesNamespace/index.ts'),
        '/',
      ),
    ).toBeNull();
    expect(
      codemodeNamespaceWhen.check?.(
        fixture(modeLoop, 'packages/modes/po-computer-use/src/services/computerUseServer/index.ts'),
        '/',
      ),
    ).toBeNull();
    const commented = `// po-lint-allow codemode-namespace-when: reacts to cwd, not mode\n${modeLoop}`;
    expect(codemodeNamespaceWhen.check?.(fixture(commented), '/')).toBeNull();
  });
});

describe('codemode-namespace-access', () => {
  it('checks named factory imports through aliases and directory indexes', () => {
    const file = fixture(
      "import { make as create } from './factory'; codemode.register('demo', create());",
      'src/root.ts',
    );
    const directory = path.join(path.dirname(file), 'factory');
    fs.mkdirSync(directory);
    const moduleFile = path.join(directory, 'index.ts');
    fs.writeFileSync(moduleFile, "export function make() { return { name: 'demo' }; }");
    expect(codemodeNamespaceAccess.check?.(file, roots[0]!)).toContain('without access');
    fs.writeFileSync(moduleFile, "export const make = () => ({ name: 'demo', access: { caller: 'main' } });");
    expect(codemodeNamespaceAccess.check?.(file, roots[0]!)).toBeNull();
  });
  it('warns when an inline namespace omits access', () => {
    const source = "codemode.register('@agimon-ai/po-sample', { name: 'sample', members: {} });";
    expect(codemodeNamespaceAccess.check?.(fixture(source), '/')).toContain('without access at line 1');
  });

  it('follows a local object literal binding', () => {
    const source = "const namespace = { name: 'sample' };\ncodemode.register('@agimon-ai/po-sample', namespace);";
    expect(codemodeNamespaceAccess.check?.(fixture(source), '/')).toContain('line 2');
  });

  it('accepts declared access, spreads, and unresolved factories', () => {
    for (const source of [
      "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: SAMPLE_ACCESS });",
      "codemode.register('@agimon-ai/po-sample', { ...base, name: 'sample' });",
      "codemode.register('@agimon-ai/po-sample', createSampleNamespace());",
    ])
      expect(codemodeNamespaceAccess.check?.(fixture(source), '/'), source).toBeNull();
  });

  it('requires literal caller in access', () => {
    const empty = "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: {} });";
    expect(codemodeNamespaceAccess.check?.(fixture(empty), '/')).toContain('access.caller');

    const dynamic =
      "const c = 'main'; codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: c } });";
    expect(codemodeNamespaceAccess.check?.(fixture(dynamic), '/')).toContain('access.caller');

    const mainOnly = "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: 'main' } });";
    expect(codemodeNamespaceAccess.check?.(fixture(mainOnly), '/')).toBeNull();

    const fork = "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: 'fork-readonly' } });";
    expect(codemodeNamespaceAccess.check?.(fixture(fork), '/')).toBeNull();
  });

  it('requires literal childScope when child-visible', () => {
    const missingScope = "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: 'any' } });";
    expect(codemodeNamespaceAccess.check?.(fixture(missingScope), '/')).toContain('childScope');

    const memberChildVisible =
      "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: 'main', members: { read: { caller: 'any' } } } });";
    expect(codemodeNamespaceAccess.check?.(fixture(memberChildVisible), '/')).toContain('childScope');

    const validChild =
      "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: 'any', childScope: 'honors-run-child' } });";
    expect(codemodeNamespaceAccess.check?.(fixture(validChild), '/')).toBeNull();

    const sessionOnly =
      "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { caller: 'any', childScope: 'session-only' } });";
    expect(codemodeNamespaceAccess.check?.(fixture(sessionOnly), '/')).toBeNull();
  });

  it('rejects un-allowlisted spreads in access', () => {
    const spreadAccess =
      "codemode.register('@agimon-ai/po-sample', { name: 'sample', access: { ...baseAccess, caller: 'main' } });";
    expect(codemodeNamespaceAccess.check?.(fixture(spreadAccess), '/')).toContain('spread in access');
  });

  it('validates imported access constants', () => {
    const file = fixture(
      "import { ACCESS } from './access'; codemode.register('@agimon-ai/po-sample', { name: 'sample', access: ACCESS });",
      'src/root.ts',
    );
    const accessFile = path.join(path.dirname(file), 'access.ts');
    fs.writeFileSync(accessFile, "export const ACCESS = { caller: 'any' } as const;");
    expect(codemodeNamespaceAccess.check?.(file, roots[0]!)).toContain('childScope');

    fs.writeFileSync(accessFile, "export const ACCESS = { caller: 'any', childScope: 'session-only' } as const;");
    expect(codemodeNamespaceAccess.check?.(file, roots[0]!)).toBeNull();
  });
});
