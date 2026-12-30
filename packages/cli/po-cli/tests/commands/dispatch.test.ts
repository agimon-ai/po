import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { EmitMcpCommand } from '../../src/cli/commands/emit-mcp';
import { ExplainCommand, explainMatrix } from '../../src/cli/commands/explain';
import type { HarnessOptions } from '../../src/composition/types/harness';
import { CliApp } from '../../src/exports/cliApp';

function options(overrides: Partial<HarnessOptions> = {}): HarnessOptions {
  return {
    repoRoot: '/repo',
    cwd: '/repo',
    domains: [],
    preset: 'copilot',
    explain: false,
    pluginDirectories: [],
    additionalDirectories: [],
    allowProtectedWrites: false,
    mcp: true,
    agents: true,
    launch: {},
    ...overrides,
  };
}

describe('CliApp command dispatch', () => {
  const app = new CliApp();

  // Bare `po` runs po-web before any harness command is selected, so selection
  // without a diagnostic flag has nothing to return.
  it('rejects selection when no diagnostic flag is set', async () => {
    await expect(app.selectCommand(options())).rejects.toThrow('No harness command selected');
  });

  it('explains when --explain is set', async () => {
    await expect(app.selectCommand(options({ explain: true }))).resolves.toBeInstanceOf(ExplainCommand);
  });

  it('emits mcp when --emit-mcp is set', async () => {
    await expect(app.selectCommand(options({ emitMcp: '/tmp/out' }))).resolves.toBeInstanceOf(EmitMcpCommand);
  });

  it('prefers the diagnostic command when both would match', async () => {
    await expect(app.selectCommand(options({ explain: true, emitMcp: '/tmp/out' }))).resolves.toBeInstanceOf(
      EmitMcpCommand,
    );
  });
});

describe('matrix explanation', () => {
  it('reports the selected preset without target or delta terminology', () => {
    const output = explainMatrix({
      preset: 'dev',
      domains: ['default'],
      plugins: [],
      layers: ['guardrails', 'plan-mode'],
      skillDirectories: [],
      skillCount: 0,
      agentCount: 0,
      agentDirectories: [],
      mcpServers: [],
      mcpFiltered: false,
    });

    expect(output).toContain('preset: dev');
    expect(output).not.toContain('target:');
    expect(output).not.toContain('deltas applied');
  });
});

describe('retired CLI surfaces', () => {
  it('retired commands unavailable', async () => {
    const app = new CliApp();
    for (const args of [
      ['compat'],
      ['compat', 'claude'],
      ['compat', 'codex'],
      ['compat', 'antigravity'],
      ['compat', '--help'],
    ]) {
      await expect(app.run(args)).rejects.toThrow('po compat has been retired');
    }
  });

  it('packed exports omit retired surfaces', () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const retired = [
      'compatibility',
      'compatibilityCommand',
      'compatibilityContext',
      'compatibilityOptions',
      'antigravity',
      'codex',
      'process',
    ];
    for (const name of retired) {
      expect(manifest.exports).not.toHaveProperty(`./${name}`);
      expect(fs.existsSync(new URL(`../../src/exports/${name}.ts`, import.meta.url))).toBe(false);
    }
    for (const name of ['index', 'cli', 'commands', 'services', 'shared']) {
      expect(fs.readFileSync(new URL(`../../src/exports/${name}.ts`, import.meta.url), 'utf8')).not.toContain(
        '/compat',
      );
    }
    for (const name of ['initCommand', 'emitMcpCommand', 'explainCommand', 'webBuilder']) {
      expect(manifest.exports).toHaveProperty(`./${name}`);
    }
  });
});
