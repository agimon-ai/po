import { describe, expect, it, vi } from 'vitest';

import { parsePoConfig } from '../src/services/configPolicy';

const FILE = '/tmp/po-config-lenient/config.yaml';

describe('workspace declarations', () => {
  it.each([false, true])('parses workspace declarations (lenient: %s)', (lenient) => {
    const yaml =
      'workspaces:\n  - name: " Review "\n    instructions: "  Keep context.\\n"\n  - name: Build\n  - name: Empty\n    instructions: ""\n';
    const config = lenient ? parsePoConfig(yaml, FILE, { lenient: true }).config : parsePoConfig(yaml, FILE);
    expect(config.workspaces).toEqual([
      { name: 'Review', instructions: '  Keep context.\n' },
      { name: 'Build' },
      { name: 'Empty', instructions: '' },
    ]);
    expect(parsePoConfig('', FILE).workspaces).toBeUndefined();
    expect(parsePoConfig('workspaces: []\n', FILE).workspaces).toEqual([]);
  });

  it.each([
    ['workspaces: {}', 'workspaces to be a list'],
    ['workspaces: null', 'workspaces to be a list'],
    ['workspaces: [plain]', 'workspaces[0] to be an object'],
    ['workspaces: [[]]', 'workspaces[0] to be an object'],
    ['workspaces: [{}]', 'workspaces[0].name to be a non-empty string'],
    ['workspaces: [{name: "  "}]', 'workspaces[0].name to be a non-empty string'],
    ['workspaces: [{name: 1}]', 'workspaces[0].name to be a non-empty string'],
    ['workspaces: [{name: Review, instructions: 1}]', 'workspaces[0].instructions to be a string'],
    ['workspaces: [{name: Review, instructions: null}]', 'workspaces[0].instructions to be a string'],
    ['workspaces: [{name: Review}, {name: " REVIEW "}]', 'duplicate workspaces[1].name'],
  ])('rejects invalid declarations strictly and diagnoses them leniently: %s', (yaml, message) => {
    expect(() => parsePoConfig(yaml, FILE)).toThrow(message);
    const { config, diagnostics } = parsePoConfig(`projectTrust: always\n${yaml}`, FILE, { lenient: true });
    expect(config.workspaces).toBeUndefined();
    expect(config.projectTrust).toBe('always');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ filePath: FILE, path: 'workspaces', kind: 'invalid-value' });
    expect(diagnostics[0]?.message).toContain(message);
  });

  it('rejects unknown entry keys strictly and diagnoses them leniently', () => {
    const yaml = 'workspaces: [{name: Review, path: elsewhere}]';
    expect(() => parsePoConfig(yaml, FILE)).toThrow('unsupported workspaces[0] field(s): path');
    expect(parsePoConfig(yaml, FILE, { lenient: true })).toMatchObject({
      config: { workspaces: [{ name: 'Review' }] },
      diagnostics: [
        { filePath: FILE, path: 'workspaces[0].path', message: 'unsupported workspaces[0] field', kind: 'unknown-key' },
      ],
    });
  });
});

describe('parsePoConfig lenient mode', () => {
  it('warns once about an unknown root key in the default form and keeps the rest of the config', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const yaml = 'projectTrust: always\nexperimentalOnce: true\n';
      expect(parsePoConfig(yaml, FILE).projectTrust).toBe('always');
      parsePoConfig(yaml, FILE);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/unsupported root field\(s\): experimentalOnce/);
    } finally {
      warn.mockRestore();
    }
  });

  it('still throws on an unknown nested key in the default form', () => {
    expect(() => parsePoConfig('voice:\n  typoField: 1\n', FILE)).toThrow(/unsupported voice field\(s\): typoField/);
  });

  it('collects an unknown root key instead of throwing', () => {
    const { config, diagnostics } = parsePoConfig('projectTrust: always\nexperimental: true\n', FILE, {
      lenient: true,
    });
    expect(config.projectTrust).toBe('always');
    expect(diagnostics).toEqual([
      { filePath: FILE, path: 'experimental', message: 'unsupported root field', kind: 'unknown-key' },
    ]);
  });

  it('reports a nested unknown key with its dotted path', () => {
    const { diagnostics } = parsePoConfig('voice:\n  engine: auto\n  typoField: 1\n', FILE, { lenient: true });
    expect(diagnostics).toEqual([
      { filePath: FILE, path: 'voice.typoField', message: 'unsupported voice field', kind: 'unknown-key' },
    ]);
  });

  it('keeps the surrounding known values usable when a sibling is unknown', () => {
    const { config } = parsePoConfig('voice:\n  engine: auto\n  typoField: 1\n', FILE, { lenient: true });
    expect(config.voice?.engine).toBe('auto');
  });

  // A build must not break over one bad value: the lenient form drops only that field and reports it, while the
  // strict form every running session uses still refuses it.
  it('drops an invalid value for a known key leniently and still throws strictly', () => {
    expect(() => parsePoConfig('projectTrust: bogus\n', FILE)).toThrow(/projectTrust must be ask, always, or never/);
    const { config, diagnostics } = parsePoConfig('projectTrust: bogus\n', FILE, { lenient: true });
    expect(config.projectTrust).toBe('ask');
    expect(diagnostics).toEqual([
      expect.objectContaining({ filePath: FILE, path: 'projectTrust', kind: 'invalid-value' }),
    ]);
  });

  it('keeps valid sibling fields when one field in a section is invalid', () => {
    const yaml = [
      'models:',
      '  default: sonnet',
      '  defaultTier: strong',
      '  tiers:',
      '    fast:',
      '      models: [a/fast]',
      'notifications:',
      '  idleCheck: true',
      '  idleCheckModel: not-a-model',
      'subagents:',
      '  model: local',
      '  thinking: loud',
      'review:',
      '  timeoutMs: 0',
      '  model: gpt-5',
      '',
    ].join('\n');
    expect(() => parsePoConfig(yaml, FILE)).toThrow();
    const { config, diagnostics } = parsePoConfig(yaml, FILE, { lenient: true });
    expect(config.models).toEqual({ defaultTier: 'strong', tiers: { fast: { models: ['a/fast'] } } });
    expect(config.notifications).toEqual({ idleCheck: true });
    expect(config.subagents).toEqual({ model: 'local' });
    expect(config.review).toEqual({ model: 'gpt-5' });
    expect(diagnostics.map(({ path, kind }) => [path, kind])).toEqual([
      ['models.default', 'invalid-value'],
      ['review.timeoutMs', 'invalid-value'],
      ['subagents.thinking', 'invalid-value'],
      ['notifications.idleCheckModel', 'invalid-value'],
    ]);
  });

  it('keeps one review feature when its sibling is invalid', () => {
    const yaml = 'review:\n  features:\n    code:\n      models: [fast]\n    story:\n      models: [a, b]\n';
    const { config, diagnostics } = parsePoConfig(yaml, FILE, { lenient: true });
    expect(config.review?.features).toEqual({ code: { models: ['fast'] } });
    expect(diagnostics).toEqual([expect.objectContaining({ path: 'review.features.story', kind: 'invalid-value' })]);
  });

  it('reports malformed YAML as one root diagnostic and loads defaults', () => {
    const { config, diagnostics } = parsePoConfig('a: [\n', FILE, { lenient: true });
    expect(config).toEqual({ projectTrust: 'ask' });
    expect(diagnostics).toEqual([expect.objectContaining({ path: '<root>', kind: 'invalid-value' })]);
    expect(() => parsePoConfig('a: [\n', FILE)).toThrow(/Could not parse Po config/);
  });

  it('keeps concurrent lenient parses apart', async () => {
    const results = await Promise.all(
      ['voice:\n  typoA: 1\n', 'voice:\n  typoB: 1\n'].map(async (yaml) =>
        parsePoConfig(yaml, FILE, { lenient: true }),
      ),
    );
    expect(results.map(({ diagnostics }) => diagnostics.map(({ path }) => path))).toEqual([
      ['voice.typoA'],
      ['voice.typoB'],
    ]);
  });

  it('leaves the default path unaffected after a lenient parse', () => {
    parsePoConfig('voice:\n  typoField: 1\n', FILE, { lenient: true });
    expect(() => parsePoConfig('voice:\n  typoField: 1\n', FILE)).toThrow(/unsupported voice field/);
  });
});
