import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  poExtensionSideBoundary,
  poLegacySourceRoot,
  poRoutedFileContract,
  poRoutedFilePosition,
} from '../../src/rules/extensionLayout.js';

describe('extension side boundary', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-extension-layout-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function check(relativePath: string, source: string): string | null {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
    return poExtensionSideBoundary.check?.(filePath, root) ?? null;
  }

  it('rejects retired CLI commands crossing into frontend overlays', () => {
    expect(
      check(
        'src/extensions/workspaces/sessions/(backend)/command/subagents-fleet.cli.ts',
        "import { openSubagentFleet } from '../../(frontend)/overlay/fleet.cli';",
      ),
    ).toMatch(/frontend code/u);
  });

  it('rejects retired CLI roots crossing into private frontend presentation', () => {
    expect(
      check(
        'src/extensions/workspaces/sessions/(backend)/root.cli.ts',
        "import { createAgentStatus } from '../(frontend)/overlay/_lib/contributions';",
      ),
    ).toMatch(/frontend code/u);
    expect(
      check(
        'src/extensions/workspaces/sessions/(backend)/command/subagents-list.cli.ts',
        "import { buildAgentCatalogEntries } from '../../(frontend)/overlay/_lib/agentResourceProjection';",
      ),
    ).toMatch(/frontend code/u);
  });

  it('rejects other backend imports of frontend code', () => {
    expect(
      check(
        'src/extensions/workspaces/sessions/(backend)/tool/subagent.cli.ts',
        "import { createAgentStatus } from '../../(frontend)/overlay/_lib/contributions';",
      ),
    ).toMatch(/frontend code/u);
  });

  it('rejects frontend imports of backend code', () => {
    expect(
      check(
        'src/extensions/workspaces/sessions/(frontend)/overlay/fleet.cli.ts',
        "import { createFleetCommand } from '../../(backend)/command/subagents-fleet.cli';",
      ),
    ).toMatch(/backend code/u);
  });
});

describe('canonical routed layout', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-extension-layout-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source = 'export default {};\n'): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
    return filePath;
  }

  it('reserves model declarations for the host backend', () => {
    const source = 'export default schema;';
    const check = (route: string) =>
      poRoutedFilePosition.check?.(write('src/extensions/' + route + '/store.sqlite.server.ts', source), root);
    expect(check('(backend)/model')).toBeNull();
    for (const route of [
      'workspaces/(backend)/model',
      'workspaces/sessions/(backend)/model',
      '(backend)/domain/example/model',
      '(backend)/mode/example/model',
      '(backend)/model/nested',
      '(backend)/migration',
    ])
      expect(check(route), route).toBeTruthy();
  });

  it('requires a single build-only model declaration over a local service schema', () => {
    const file = 'src/extensions/(backend)/model/store.sqlite.server.ts';
    const valid = "import { schema } from '../../../services/store/schema.sqlite'; export default schema;";
    const check = (source: string) => poRoutedFileContract.check?.(write(file, source), root);
    expect(check(valid)).toBeNull();
    for (const source of [
      valid.replace('sqlite', 'postgres'),
      valid.replace('import', 'import type'),
      valid.replace('default schema', 'default defineDbModel(schema)'),
      valid + 'openDb();',
      valid.replace('../../../services', '@other'),
    ])
      expect(check(source)).toContain('schema');
  });

  it.each(['src/controllers/feature.ts', 'src/tools/feature.ts'])('rejects legacy source root %s', (relativePath) => {
    expect(poLegacySourceRoot.check?.(write(relativePath), root)).toMatch(/named routed file/u);
  });

  // po-folder-layout lets a pure re-export through, so src/web only stays
  // retired if this rule catches the barrel too.
  it.each(['src/web/DemoPanel.tsx', 'src/web/index.ts'])('rejects retired src/web file %s', (relativePath) => {
    expect(poLegacySourceRoot.check?.(write(relativePath, "export * from './DemoPanel';\n"), root)).toMatch(
      /\(frontend\)\/_components/u,
    );
  });

  it.each(['src/extensions/(backend)/extra.server.ts', 'src/extensions/(frontend)/extra.web.ts'])(
    'rejects catch-all route %s',
    (relativePath) => {
      expect(poRoutedFilePosition.check?.(write(relativePath), root)).toMatch(/named surface folder/u);
    },
  );

  it('rejects a routed file naming the retired terminal platform', () => {
    expect(poRoutedFilePosition.check?.(write('src/extensions/(backend)/tool/grep.cli.ts'), root)).toMatch(
      /\.cli platform is retired/u,
    );
  });

  it('requires the define helper to come from the plugin ABI and a root to use defineRoot', () => {
    const retired = write(
      'src/extensions/(backend)/resource/help.server.ts',
      "import { defineContribution } from '@agimon-ai/po-core/extensionFile';\nexport default defineContribution({});\n",
    );
    expect(poRoutedFileContract.check?.(retired, root)).toContain('@agimon-ai/po-core/pluginAbi');

    const aliased = write(
      'src/extensions/(backend)/resource/help.server.ts',
      "import { type PoAuthored, defineContribution } from '@agimon-ai/po-core/pluginAbi';\nexport default defineContribution({});\n",
    );
    expect(poRoutedFileContract.check?.(aliased, root)).toBeNull();

    const wrongRoot = write(
      'src/extensions/workspaces/sessions/(backend)/root.server.ts',
      "import { defineContribution } from '@agimon-ai/po-core/pluginAbi';\nexport default defineContribution({});\n",
    );
    expect(poRoutedFileContract.check?.(wrongRoot, root)).toContain('defineRoot');
  });

  it('requires an MCP declaration to import its helper from the MCP facet', () => {
    const skill = (from: string) =>
      write(
        'src/extensions/workspaces/sessions/(backend)/skill/help.mcp.ts',
        `import { defineMcpSkill } from '${from}';\nexport default defineMcpSkill({});\n`,
      );
    expect(poRoutedFileContract.check?.(skill('@agimon-ai/po-core/mcpFacet'), root)).toBeNull();
    expect(poRoutedFileContract.check?.(skill('@agimon-ai/po-core/pluginAbi'), root)).toContain(
      '@agimon-ai/po-core/mcpFacet',
    );
  });

  it.each(['native', 'web'])('requires %s fills to use their client ABI', (platform) => {
    const fill = (from: string) =>
      write(
        `src/extensions/(frontend)/fill/Example.help.guides.${platform}.ts`,
        `import { defineFill } from '${from}';\nexport default defineFill({});\n`,
      );
    const abi = `@agimon-ai/po-core/${platform}`;
    expect(poRoutedFileContract.check?.(fill(abi), root)).toBeNull();
    expect(poRoutedFileContract.check?.(fill('@agimon-ai/po-core/pluginAbi'), root)).toContain(abi);
  });
  it('accepts a surface helper that names its type argument', () => {
    const hook = write(
      'src/extensions/(backend)/hook/before-agent-start.server.ts',
      `import { defineHook } from '@agimon-ai/po-core/pluginAbi';
export default defineHook<'before_agent_start'>({
        event: 'before_agent_start',
        name: 'fixture-before-agent-start',
        description: 'Declares the before-agent-start hook for the layout fixture.',
      });\n`,
    );
    expect(poRoutedFileContract.check?.(hook, root)).toBeNull();
  });

  it('accepts nested type arguments', () => {
    const hook = write(
      'src/extensions/(backend)/hook/agent-start.server.ts',
      `import { defineHook, type PoRootIdentity } from '@agimon-ai/po-core/pluginAbi';
export default defineHook<'agent_start', never, PoRootIdentity<'@demo/session'>>(Effect.succeed({}));\n`,
    );
    expect(poRoutedFileContract.check?.(hook, root)).toBeNull();
  });

  it('accepts a root bound to a local const so its activities can read its tag', () => {
    const file = write(
      'src/extensions/workspaces/sessions/(backend)/root.server.ts',
      `import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
const sessionRoot = defineRoot(Effect.succeed({}), { id: '@demo/session' });
export default sessionRoot;\n`,
    );
    expect(poRoutedFileContract.check?.(file, root)).toBeNull();

    const notDefine = write(
      'src/extensions/workspaces/sessions/(backend)/root.server.ts',
      `import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
const sessionRoot = makeRoot();
export default sessionRoot;\n`,
    );
    expect(poRoutedFileContract.check?.(notDefine, root)).toContain('directly through its surface define helper');
  });
});
