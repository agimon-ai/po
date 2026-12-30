import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sessionSelectionArgs } from '../../src/builders/server/sessionArguments';
import { parseHarnessArgs } from '../../src/exports/options';

describe('parseHarnessArgs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the default domain with no profile and reads the model into the launch', () => {
    const result = parseHarnessArgs(['--model', 'openai-codex/gpt-5.6-terra', 'fix this'], {}, '/repo');

    expect(result.options.domains).toEqual(['default']);
    expect(result.options.profile).toBeUndefined();
    expect(result.options.launch).toEqual({ model: 'openai-codex/gpt-5.6-terra' });
    expect(result.unknownArgs).toEqual(['fix this']);
    expect(result.options.cwd).toBe('/repo');
    expect(result.options.allowProtectedWrites).toBe(false);
    expect(result.options.preset).toBe('copilot');
  });

  it('uses the configured default preset when no stronger selection exists', () => {
    const result = parseHarnessArgs([], {}, '/repo', 'marketing');

    expect(result.options.preset).toBe('marketing');
    expect(result.options.domains).toEqual(['marketing']);
  });

  it('uses multiple configured default domains after environment and flags', () => {
    const configured = parseHarnessArgs([], {}, '/repo', 'marketing', ['development', 'qa']);
    const none = parseHarnessArgs([], {}, '/repo', 'minimal', []);
    const inherited = parseHarnessArgs([], { PO_DOMAINS: 'marketing' }, '/repo', 'minimal', ['development', 'qa']);
    const explicit = parseHarnessArgs(['--domains', 'product,pm'], { PO_DOMAINS: 'marketing' }, '/repo', 'minimal', [
      'development',
      'qa',
    ]);

    expect(configured.options.domains).toEqual(['development', 'qa']);
    expect(none.options.domains).toEqual([]);
    expect(inherited.options.domains).toEqual(['marketing']);
    expect(explicit.options.domains).toEqual(['product', 'pm']);
  });

  it('uses the dev base when its layer is selected', () => {
    const result = parseHarnessArgs(['--preset', 'dev', 'implement the task'], {}, '/repo', 'minimal');

    expect(result.options.domains).toEqual(['default']);
    expect(result.options.preset).toBe('dev');
    expect(result.unknownArgs).toEqual(['implement the task']);
  });

  it('uses the marketing domain when the marketing preset is selected inline', () => {
    const result = parseHarnessArgs(['--preset=marketing', 'write campaign copy'], {}, '/repo');

    expect(result.options.domains).toEqual(['marketing']);
    expect(result.options.profile).toBeUndefined();
    expect(result.options.preset).toBe('marketing');
    expect(result.unknownArgs).toEqual(['write campaign copy']);
  });

  it('inherits the preset for spawned harness sessions', () => {
    const result = parseHarnessArgs(['write campaign copy'], { PO_PRESET: 'marketing' }, '/repo');

    expect(result.options.domains).toEqual(['marketing']);
    expect(result.options.preset).toBe('marketing');
  });

  it('lets the CLI override the inherited preset', () => {
    const result = parseHarnessArgs(['--preset', 'dev'], { PO_PRESET: 'marketing' }, '/repo');

    expect(result.options.preset).toBe('dev');
    expect(result.options.domains).toEqual(['default']);
  });

  it('rejects a leftover variable from the retired AGENT_HARNESS namespace', () => {
    expect(() => parseHarnessArgs([], { AGENT_HARNESS_PRESET: 'dev' }, '/repo')).toThrow(
      'AGENT_HARNESS_PRESET -> PO_PRESET',
    );
  });

  it('rejects a retired variable even when the flag would have won anyway', () => {
    expect(() => parseHarnessArgs(['--preset', 'dev'], { AGENT_HARNESS_TEMP_DIR: '/tmp/x' }, '/repo')).toThrow(
      'AGENT_HARNESS_TEMP_DIR -> PO_TEMP_DIR',
    );
  });

  it('reads profile, domains, and preset defaults from Po environment variables', () => {
    const result = parseHarnessArgs(
      [],
      {
        PO_PROFILE: 'marketing-agiflow',
        PO_DOMAINS: 'development,qa',
        PO_PRESET: 'dev',
      },
      '/repo',
    );

    expect(result.options.profile).toBe('marketing-agiflow');
    expect(result.options.domains).toEqual(['development', 'qa']);
    expect(result.options.preset).toBe('dev');
  });

  it('lets an explicit profile override PO_PROFILE', () => {
    const result = parseHarnessArgs(['--profile', 'product-agiflow'], { PO_PROFILE: 'marketing-agiflow' }, '/repo');
    expect(result.options.profile).toBe('product-agiflow');
  });

  it('leaves the removed automation flag unclaimed', () => {
    const result = parseHarnessArgs(['--automation', 'run'], {}, '/repo');

    expect(result.unknownArgs).toEqual(['--automation', 'run']);
    expect(result.options).not.toHaveProperty('automation');
  });

  it('permits an explicitly empty domain set', () => {
    const result = parseHarnessArgs(['--no-domains', '--preset', 'dev'], {}, '/repo');

    expect(result.options.domains).toEqual([]);
    expect(result.options.preset).toBe('dev');
    expect(result.options.launch).toEqual({});
    expect(result.unknownArgs).toEqual([]);
  });
  it('enables protected writes as a harness flag', () => {
    const result = parseHarnessArgs(['--allow-protected-writes', 'run'], {}, '/repo');

    expect(result.options.allowProtectedWrites).toBe(true);
    expect(result.unknownArgs).toEqual(['run']);
  });

  it('consumes and deduplicates additional directories', () => {
    const result = parseHarnessArgs(
      ['--add-dir', './workflow-run', '--add-dir', '/shared', '--add-dir', './workflow-run', 'run'],
      { PO_ADDITIONAL_DIRS: '/inherited' },
      '/repo',
    );

    expect(result.options.additionalDirectories).toEqual(['/inherited', '/repo/workflow-run', '/shared']);
    expect(result.unknownArgs).toEqual(['run']);
  });

  it('translates Claude compatibility flags', () => {
    const result = parseHarnessArgs(['--effort', 'high', '--verbose', '--dangerously-skip-permissions'], {}, '/repo');

    expect(result.options.launch).toEqual({ thinking: 'high' });
    expect(result.unknownArgs).toEqual([]);
  });

  it('reads launch selection and prompts in order, taking prompt text verbatim', () => {
    const result = parseHarnessArgs(
      [
        '--provider=fake',
        '--model',
        'echo',
        '--thinking',
        'low',
        '--system-prompt',
        '--base',
        '--append-system-prompt',
        'one',
        '--append-system-prompt=two',
      ],
      {},
      '/repo',
    );

    expect(result.options.launch).toEqual({
      provider: 'fake',
      model: 'echo',
      thinking: 'low',
      systemPrompt: '--base',
      appendSystemPrompt: ['one', 'two'],
    });
    expect(result.unknownArgs).toEqual([]);
    expect(() => parseHarnessArgs(['--append-system-prompt'], {}, '/repo')).toThrow(
      '--append-system-prompt requires a value',
    );
  });
  it('parses harness toggles, paths, inline compatibility flags, a profile, and domains', () => {
    const result = parseHarnessArgs(
      [
        '--profile',
        'marketing-agiflow',
        '--domains',
        'qa,development',
        '--plugin-dir',
        './plugin',
        '--cwd',
        './worktree',
        '--no-mcp',
        '--no-agents',
        '--effort=low',
        '--model=openai-codex/gpt-5.6-terra',
      ],
      {},
      '/repo',
    );

    expect(result.options).toMatchObject({
      cwd: '/repo/worktree',
      profile: 'marketing-agiflow',
      domains: ['qa', 'development'],
      pluginDirectories: ['/repo/plugin'],
      mcp: false,
      agents: false,
      launch: { thinking: 'low', model: 'openai-codex/gpt-5.6-terra' },
    });
  });

  it('reports help and version without resolving the matrix', () => {
    const result = parseHarnessArgs(
      ['--hooks', '--mcp', '--agents', '--help', '--version'],
      { PO_DOMAINS: 'qa,development' },
      '/repo',
    );

    expect(result.help).toBe(true);
    expect(result.version).toBe(true);
  });

  it('answers help even when a retired variable would otherwise throw', () => {
    const result = parseHarnessArgs(['--help'], { AGENT_HARNESS_PRESET: 'dev' }, '/repo');

    expect(result.help).toBe(true);
  });

  it('supports explicit enable flags', () => {
    const result = parseHarnessArgs(['--mcp', '--agents'], {}, '/repo');

    expect(result.options.mcp).toBe(true);
    expect(result.options.agents).toBe(true);
  });

  it('accepts inline matrix options', () => {
    const result = parseHarnessArgs(
      ['--profile=product-agiflow', '--domains=qa,development', '--domain=pm', 'run'],
      {},
      '/repo',
    );

    expect(result.options.profile).toBe('product-agiflow');
    expect(result.options.domains).toEqual(['qa', 'development', 'pm']);
    expect(result.unknownArgs).toEqual(['run']);
  });

  it('accepts inline directory and emit-mcp options', () => {
    const result = parseHarnessArgs(
      ['--plugin-dir=./plugin', '--add-dir=./shared', '--cwd=./worktree', '--emit-mcp=./out'],
      {},
      '/repo',
    );

    expect(result.options.pluginDirectories).toEqual(['/repo/plugin']);
    expect(result.options.additionalDirectories).toEqual(['/repo/shared']);
    expect(result.options.cwd).toBe('/repo/worktree');
    expect(result.options.emitMcp).toBe('/repo/out');
    expect(result.options.launch).toEqual({});
  });

  it('resolves directory options against the invocation directory whatever the flag order', () => {
    const pluginFirst = parseHarnessArgs(['--plugin-dir', './plugin', '--cwd', './worktree'], {}, '/repo');
    const cwdFirst = parseHarnessArgs(['--cwd', './worktree', '--plugin-dir', './plugin'], {}, '/repo');

    expect(pluginFirst.options.pluginDirectories).toEqual(['/repo/plugin']);
    expect(cwdFirst.options.pluginDirectories).toEqual(pluginFirst.options.pluginDirectories);
    expect(cwdFirst.options.cwd).toBe('/repo/worktree');
    expect(pluginFirst.options.cwd).toBe(cwdFirst.options.cwd);
  });

  it('refuses an option value that is another flag or only whitespace', () => {
    expect(() => parseHarnessArgs(['--profile', '--explain'], {}, '/repo')).toThrow('--profile requires a value');
    expect(() => parseHarnessArgs(['--preset', '--explain'], {}, '/repo')).toThrow('--preset requires a value');
    expect(() => parseHarnessArgs(['--profile', ' '], {}, '/repo')).toThrow('--profile requires a value');
    expect(() => parseHarnessArgs(['--preset', ' '], {}, '/repo')).toThrow('--preset requires a value');
    expect(() => parseHarnessArgs(['--profile='], {}, '/repo')).toThrow('--profile requires a value');
    expect(() => parseHarnessArgs(['--domains='], {}, '/repo')).toThrow('--domains requires a value');
    expect(() => parseHarnessArgs(['--profiles=qa'], {}, '/repo')).toThrow('--profiles was replaced by --domains');
  });

  it('rejects invalid singular preset input and removed flags', () => {
    expect(() => parseHarnessArgs(['--profile'], {}, '/repo')).toThrow('--profile requires a value');
    expect(() => parseHarnessArgs(['--profiles', 'qa'], {}, '/repo')).toThrow('--profiles was replaced by --domains');
    expect(() => parseHarnessArgs(['--profile', 'one,two'], {}, '/repo')).toThrow('accepts one profile name');
    expect(() => parseHarnessArgs([], { PO_PROFILE: 'one,two' }, '/repo')).toThrow(
      'PO_PROFILE accepts one profile name',
    );
    expect(() => parseHarnessArgs(['--profile', 'one', '--profile', 'two'], {}, '/repo')).toThrow(
      'can only be provided once',
    );
    expect(() => parseHarnessArgs(['--add-dir'], {}, '/repo')).toThrow('--add-dir requires a value');
    expect(() => parseHarnessArgs(['--preset'], {}, '/repo')).toThrow('--preset requires a value');
    expect(() => parseHarnessArgs(['--preset='], {}, '/repo')).toThrow('--preset requires a value');
    expect(() => parseHarnessArgs(['--preset', 'dev', '--preset', 'marketing'], {}, '/repo')).toThrow(
      '--preset can only be provided once',
    );
    expect(() => parseHarnessArgs(['--preset=dev,marketing'], {}, '/repo')).toThrow('--preset accepts one preset name');
    expect(() => parseHarnessArgs(['--target=dev'], {}, '/repo')).toThrow('--target was replaced by --preset');
    expect(() => parseHarnessArgs(['--layers', '-goal'], {}, '/repo')).toThrow('--layers was removed');
    expect(() => parseHarnessArgs(['--domains', 'qa', '--no-domains'], {}, '/repo')).toThrow(
      '--no-domains cannot be combined with --domains',
    );
  });

  it('reads --mode as Po modes, not a launch setting', () => {
    const { options } = parseHarnessArgs(['--mode', 'plan,help'], {}, '/repo');
    expect(options.modes).toEqual(['plan', 'help']);
    expect(options.launch).toEqual({});
    expect(parseHarnessArgs([], { PO_MODE: 'goal' }, '/repo').options.modes).toEqual(['goal']);
    expect(parseHarnessArgs(['--mode', 'plan'], { PO_MODE: 'goal' }, '/repo').options.modes).toEqual(['plan']);
    expect(parseHarnessArgs([], {}, '/repo').options.modes).toBeUndefined();
    expect(() => parseHarnessArgs(['--mode', 'Bad_Id'], {}, '/repo')).toThrow('not a mode id');
  });

  it('accepts every mode id the mode catalog accepts, including from a created session', () => {
    const ids = ['acme:review', 'my_mode', 'v2.plan', '3d'];
    expect(parseHarnessArgs(['--mode', ids.join(',')], {}, '/repo').options.modes).toEqual(ids);
    const { args } = sessionSelectionArgs({ selection: { preset: 'copilot', modes: ids } });
    expect(parseHarnessArgs(args, {}, '/repo').options.modes).toEqual(ids);
  });
});
