import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { containerDomains, containerPresets } from '../../../src/services/containerConfig';
import { path } from '../../hostPath';

const catalog: Record<string, string> = {
  '../../packages/modes/po-help': '@agimon-ai/po-help',
  '/abs/po-task': '@agimon-ai/po-task',
};
const packageName = async (specifier: string) => catalog[specifier];

describe('containerPresets', () => {
  it('names local catalog packages, keeps their configuration, and leaves out other local paths', async () => {
    const result = await containerPresets(
      path,
      [
        'default:',
        '  packages: ["../../packages/modes/po-help", "@agimon-ai/po-help", "@agimon-ai/po-read"]',
        'layers:',
        '  task:',
        '    packages:',
        '      - { name: /abs/po-task, optional: true, config: { limit: 3 } }',
        '      - ./not-in-catalog',
        '    extensions: [./script.ts, built-in]',
        '    hookGroups: [guard]',
        'defaultPreset: copilot',
        'preset: { copilot: { description: All, layers: [task] } }',
      ].join('\n'),
      packageName,
    );
    expect(parse(result.text)).toEqual({
      default: { packages: ['@agimon-ai/po-help', '@agimon-ai/po-read'] },
      layers: {
        task: {
          packages: [{ name: '@agimon-ai/po-task', optional: true, config: { limit: 3 } }],
          extensions: ['built-in'],
          hookGroups: ['guard'],
        },
      },
      defaultPreset: 'copilot',
      preset: { copilot: { description: 'All', layers: ['task'] } },
    });
    expect(result.dropped).toEqual(['./not-in-catalog', './script.ts']);
  });

  it('returns text without a local path unchanged, comments and all', async () => {
    const text = '# published packages\ndefault:\n  packages: ["@agimon-ai/po-help"]\n';
    expect(await containerPresets(path, text, packageName)).toEqual({ text, dropped: [] });
    expect(await containerPresets(path, '', packageName)).toEqual({ text: '', dropped: [] });
  });
});

describe('containerDomains', () => {
  it('leaves out plugin roots and local plugins, with every domain reference to them', () => {
    const result = containerDomains(
      [
        'defaultDomains: [default]',
        'plugins:',
        '  roots: [plugins]',
        '  entries:',
        '    development: { source: local, path: plugins/development }',
        '    published: { source: npm, package: "@acme/review", version: 1.2.0 }',
        'domains:',
        '  default:',
        '    description: Shared',
        '    plugins: [development, { name: published, skills: [ts] }, { name: development, hooks: false }]',
      ].join('\n'),
    );
    expect(parse(result.text)).toEqual({
      defaultDomains: ['default'],
      plugins: { roots: [], entries: { published: { source: 'npm', package: '@acme/review', version: '1.2.0' } } },
      domains: { default: { description: 'Shared', plugins: [{ name: 'published', skills: ['ts'] }] } },
    });
    expect(result.dropped).toEqual(['plugins', 'plugins/development']);
  });

  it('returns a domains file without host paths unchanged', () => {
    const text = 'defaultDomains: []\nplugins:\n  roots: []\ndomains: {}\n';
    expect(containerDomains(text)).toEqual({ text, dropped: [] });
  });
});
