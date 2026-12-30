import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { recommended } from '../../src/configs/recommended.js';
import { assistantTerminology } from '../../src/rules/assistantTerminology.js';
import { rules } from '../../src/rules/registry.js';

const PACKAGE = 'packages/foundations/po-example';
const roots: string[] = [];

function workspace(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-terminology-'));
  roots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

const manifest = (description = 'Example package') => JSON.stringify({ name: '@agimon-ai/po-example', description });
const check = (root: string, relative: string, configRoot = root) =>
  assistantTerminology.check?.(path.join(root, relative), configRoot);

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('po-assistant-terminology', () => {
  it('is registered and errors in the recommended preset', () => {
    expect(rules['po-assistant-terminology']).toBe(assistantTerminology);
    expect(recommended.rules?.['po-assistant-terminology']).toBe('error');
  });

  it('flags a TS description and JSX copy', () => {
    const root = workspace({
      [`${PACKAGE}/src/services/example/index.ts`]: "export const description = 'Wake the bot on schedule';",
      [`${PACKAGE}/src/extensions/view/(frontend)/panel/_components/Badge.tsx`]:
        'export const Badge = () => <span>Bots</span>;',
      [`${PACKAGE}/src/services/template/index.ts`]: 'export const t = (n: string) => `${n} bots idle`;',
    });
    expect(check(root, `${PACKAGE}/src/services/example/index.ts`)).toContain('Wake the bot');
    expect(check(root, `${PACKAGE}/src/extensions/view/(frontend)/panel/_components/Badge.tsx`)).toContain('Bots');
    expect(check(root, `${PACKAGE}/src/services/template/index.ts`)).toContain('bots idle');
  });

  it('ignores similar words, inline-ignored text, imports, tests and stories', () => {
    const root = workspace({
      [`${PACKAGE}/src/services/example/index.ts`]: [
        "export const words = ['bottom', 'both', 'robot', 'bottleneck', 'reboot', 'button', 'dependabot'];",
        '// po-assistant-terminology: ignore - browse-tool anti-bot detection is an external term',
        "export const detection = 'anti-bot detection';",
        "export const alarm = 'bot-wake'; // po-assistant-terminology: ignore - persisted alarm name",
        '// A comment that says bot is not copy.',
      ].join('\n'),
      [`${PACKAGE}/src/services/example/index.test.ts`]: "const name = 'bot';",
      [`${PACKAGE}/src/extensions/view/Badge.stories.tsx`]: "const name = 'bot';",
    });
    expect(check(root, `${PACKAGE}/src/services/example/index.ts`)).toBeNull();
    expect(check(root, `${PACKAGE}/src/services/example/index.test.ts`)).toBeNull();
    expect(check(root, `${PACKAGE}/src/extensions/view/Badge.stories.tsx`)).toBeNull();
  });

  it('scans SKILL.md, llms.txt, README, description and locales from package.json under any config root', () => {
    const root = workspace({
      [`${PACKAGE}/package.json`]: manifest('Wake planner for every bot'),
      [`${PACKAGE}/src/prompts/help-how-to-example/SKILL.md`]: '---\nname: help-how-to-example\n---\nAsk the bot.\n',
      [`${PACKAGE}/llms.txt`]: 'Example bots\n',
      [`${PACKAGE}/README.md`]: '# Example\n\nRuns at the bottom.\n',
      [`${PACKAGE}/locales/vi.json`]: JSON.stringify({ help: { badge: 'Bot' } }),
      [`${PACKAGE}/locales/zh-CN.json`]: JSON.stringify({ help: { badge: '机器人' } }),
    });
    for (const configRoot of [root, path.join(root, PACKAGE)]) {
      const result = check(root, `${PACKAGE}/package.json`, configRoot);
      expect(result).toContain('package.json description');
      expect(result).toContain('src/prompts/help-how-to-example/SKILL.md:4');
      expect(result).toContain('llms.txt:1');
      expect(result).toContain('locales/vi.json help.badge');
      expect(result).toContain('locales/zh-CN.json help.badge');
      expect(result).not.toContain('README.md');
    }
  });

  it('accepts assistant wording, inline-ignored markdown and English bot in zh-CN keys', () => {
    const root = workspace({
      [`${PACKAGE}/package.json`]: manifest('Wake planner for every assistant'),
      [`${PACKAGE}/README.md`]: '<!-- po-assistant-terminology: ignore - dependabot config name -->\nThe bot config.\n',
      [`${PACKAGE}/locales/zh-CN.json`]: JSON.stringify({ badge: '助手' }),
      [`${PACKAGE}/locales/vi.json`]: JSON.stringify({ badge: 'Trợ lý' }),
    });
    expect(check(root, `${PACKAGE}/package.json`)).toBeNull();
  });

  it('parses a .ts file as TypeScript, so a cast is not read as JSX copy', () => {
    const root = workspace({
      [`${PACKAGE}/src/services/cast/index.ts`]: [
        'const read = (value: unknown) => <{ bot?: true }>value;',
        'export const marker = read({}).bot; // a field name, not copy',
        'export const later = <T,>(v: T) => v;',
      ].join('\n'),
    });
    expect(check(root, `${PACKAGE}/src/services/cast/index.ts`)).toBeNull();
  });
  it('ignores package.json files outside Po package roots', () => {
    const root = workspace({ 'package.json': manifest('A bot') });
    expect(check(root, 'package.json')).toBeNull();
  });
});
