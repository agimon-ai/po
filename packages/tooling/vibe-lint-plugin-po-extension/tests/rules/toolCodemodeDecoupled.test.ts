import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { toolCodemodeDecoupled } from '../../src/rules/toolCodemodeDecoupled.js';

const roots: string[] = [];

function fixture(content: string, relative: string): { file: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-codemode-decoupled-'));
  roots.push(root);
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return { file, root };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('tool-codemode-decoupled', () => {
  const sample = 'packages/modes/po-sample/src/services/sampleNamespace/index.ts';
  // The retired subpath, spelled in two parts so repository-wide greps for it stay empty.
  const retiredSubpath = ['@agimon-ai/po-codemode', 'codemodeContract'].join('/');
  const tool = 'packages/modes/po-sample/src/extensions/workspaces/sessions/(backend)/tool/sample.server.ts';
  const check = (content: string, relative: string) => {
    const { file, root } = fixture(content, relative);
    return toolCodemodeDecoupled.check?.(file, root);
  };

  it('allows po-core code-mode, shell and toolOutput contracts in namespace factories and session roots', () => {
    expect(
      check("import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';\nexport const x = 1;\n", sample),
    ).toBeNull();
    expect(
      check(
        "import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';\nimport { PO_SHELL_VARIABLES_CONTRACT } from '@agimon-ai/po-core/shell';\nexport { PO_CODEMODE_CONTRACT, PO_SHELL_VARIABLES_CONTRACT };\n",
        'packages/modes/po-sample/src/extensions/workspaces/sessions/(backend)/root.server.ts',
      ),
    ).toBeNull();
  });

  it('flags every @agimon-ai/po-codemode import in src/**, type-only included', () => {
    expect(
      check("import { createCodemode } from '@agimon-ai/po-codemode';\nexport { createCodemode };\n", sample),
    ).toContain('@agimon-ai/po-codemode');
    expect(
      check(
        `import type { PoCodemodeNamespace } from '${retiredSubpath}';\nexport type T = PoCodemodeNamespace;\n`,
        sample,
      ),
    ).toContain('@agimon-ai/po-core/codemode');
    expect(
      check(
        "import { createTestCodemode } from '@agimon-ai/po-codemode/testing';\nexport { createTestCodemode };\n",
        sample,
      ),
    ).toContain('@agimon-ai/po-codemode/testing');
  });

  it('forbids value imports of po-core contracts in direct tool modules but allows import type', () => {
    expect(
      check(
        "import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';\nexport const x = PO_CODEMODE_CONTRACT;\n",
        tool,
      ),
    ).toContain('Direct tool module value-imports PO_CODEMODE_CONTRACT');
    expect(
      check(
        "import { PO_SUPERVISED_SHELL_CONTRACT } from '@agimon-ai/po-core/shell';\nexport const x = PO_SUPERVISED_SHELL_CONTRACT;\n",
        tool,
      ),
    ).toContain('PO_SUPERVISED_SHELL_CONTRACT');
    expect(
      check(
        "import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';\nexport type T = PoCodemodeRun;\n",
        tool,
      ),
    ).toBeNull();
    expect(
      check(
        "import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';\nimport { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';\nexport { defineServerTool, codemodeToolContext };\n",
        'packages/modes/po-sample/src/services/sampleTool/index.ts',
      ),
    ).toBeNull();
  });

  it('flags runtime dependencies and non-optional peerDependencies on @agimon-ai/po-codemode in package.json', () => {
    const manifest = 'packages/modes/po-sample/package.json';
    const json = (value: unknown) => JSON.stringify({ name: '@agimon-ai/po-sample', ...(value as object) });
    expect(check(json({ dependencies: { '@agimon-ai/po-codemode': 'workspace:*' } }), manifest)).toContain(
      'runtime dependencies',
    );
    expect(check(json({ peerDependencies: { '@agimon-ai/po-codemode': 'workspace:*' } }), manifest)).toContain(
      'optional = true',
    );
    expect(
      check(
        json({
          devDependencies: { '@agimon-ai/po-codemode': 'workspace:*' },
          peerDependencies: { '@agimon-ai/po-codemode': 'workspace:*' },
          peerDependenciesMeta: { '@agimon-ai/po-codemode': { optional: true } },
        }),
        manifest,
      ),
    ).toBeNull();
  });

  it('keeps po-core code-mode and shell contract files pure', () => {
    const schema = 'packages/core/po-core/src/schemas/codemode.ts';
    expect(
      check(
        [
          "import type { Effect } from 'effect';",
          "import type { PoHeadlessTool } from './headlessSession';",
          "import { defineServiceContract } from './serverScope';",
          "export const PO_CODEMODE_SERVICE = 'po/codemode';",
          'export interface PoCodemodeService { list(): readonly unknown[]; tool?: PoHeadlessTool; run?: Effect.Effect<void> }',
          'export type PoCodemodeEffect = "read" | "write";',
          "export const PO_CODEMODE_CONTRACT = defineServiceContract<PoCodemodeService>()(PO_CODEMODE_SERVICE, { scope: 'session' });",
          '',
        ].join('\n'),
        schema,
      ),
    ).toBeNull();
    expect(
      check(
        "export { PO_SHELL_VARIABLES_CONTRACT, type PoShellVariables } from '../schemas/shell';\n",
        'packages/core/po-core/src/exports/shell.ts',
      ),
    ).toBeNull();
    expect(check('export function codemodeGuide(name: string): string { return name; }\n', schema)).toContain(
      'declares function codemodeGuide',
    );
    expect(check("export const PO_CODEMODE_RESERVED_NAMES = ['console'];\n", schema)).toContain(
      'PO_CODEMODE_RESERVED_NAMES',
    );
    expect(check('export class Registry {}\n', schema)).toContain('declares class Registry');
    expect(check("import { readFileSync } from 'node:fs';\nexport type T = typeof readFileSync;\n", schema)).toContain(
      'node:fs',
    );
    expect(check("import type { X } from '@agimon-ai/po-core/serverPlugin';\nexport type T = X;\n", schema)).toContain(
      'relative path',
    );
    expect(
      check(
        "import type { X } from '@agimon-ai/po-codemode';\nexport type T = X;\n",
        'packages/core/po-core/src/schemas/shell.ts',
      ),
    ).toContain('@agimon-ai/po-codemode');
  });

  it('forbids po-codemode exports from re-exporting po-core', () => {
    expect(
      check(
        "export { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';\n",
        'packages/foundations/po-codemode/src/exports/codemodeContract.ts',
      ),
    ).toContain('re-export @agimon-ai/po-core/codemode');
    expect(
      check(
        "export { createCodemodeRegistry } from '../services/codemodeRegistry';\n",
        'packages/foundations/po-codemode/src/exports/index.ts',
      ),
    ).toBeNull();
  });

  it('allows devDependencies and tests/** imports of @agimon-ai/po-codemode', () => {
    expect(
      check(
        JSON.stringify({ name: '@agimon-ai/po-sample', devDependencies: { '@agimon-ai/po-codemode': 'workspace:*' } }),
        'packages/modes/po-sample/package.json',
      ),
    ).toBeNull();
    expect(
      check(
        "import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';\nexport { assertCodemodeContract };\n",
        'packages/modes/po-sample/tests/unit/sample.test.ts',
      ),
    ).toBeNull();
  });

  it('exempts packages/foundations/po-codemode internals and packages/cli/*', () => {
    expect(
      check(
        "import { x } from '@agimon-ai/po-codemode';\nexport { x };\n",
        'packages/foundations/po-codemode/src/services/other/index.ts',
      ),
    ).toBeNull();
    expect(
      check(
        JSON.stringify({ name: '@agimon-ai/po-cli', dependencies: { '@agimon-ai/po-codemode': 'workspace:*' } }),
        'packages/cli/po-cli/package.json',
      ),
    ).toBeNull();
  });
});
