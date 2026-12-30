vi.mock('@agimon-ai/po-core/web', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/web')>()),
  useT: () => t,
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (value: unknown) => [value, () => undefined],
  useEffect: () => undefined,
  useRef: (value: unknown) => ({ current: value }),
}));
import { isPoEffectServerPlugin } from '@agimon-ai/po-core/pluginAbi';
import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { vi } from 'vitest';
import { expect, it } from 'vitest';

import serverPlugin, { serverPlugin as skillServerPlugin } from '../generated/server';

it('exposes the server plugin through the loader default export', () => {
  expect(serverPlugin).toBe(skillServerPlugin);
  expect(isPoEffectServerPlugin(serverPlugin)).toBe(true);
});

it('renders skill widgets in English and Chinese while keeping user values', async () => {
  const loadSkillWidget = (
    await import(['../src/extensions/workspaces/sessions/(frontend)/tool/', 'load_skill.mcp.tsx'].join(''))
  ).default;
  const searchSkillsWidget = (
    await import(['../src/extensions/workspaces/sessions/(frontend)/tool/', 'search_skills.mcp.tsx'].join(''))
  ).default;
  resetLocaleForTests();
  const release = registerLocaleCatalog('zh-CN', {
    'skill.mcp.loadSkill': '加载技能',
    'skill.mcp.searchSkills': '搜索技能',
  });
  try {
    for (const locale of ['en', 'zh-CN', 'en']) {
      setLocale(locale);
      for (const [widget, english, chinese] of [
        [loadSkillWidget, 'Load skill', '加载技能'],
        [searchSkillsWidget, 'Search skills', '搜索技能'],
      ] as const) {
        const html = JSON.stringify(
          widget({ args: { name: 'user-value', query: 'user-value' }, result: null, phase: 'running' }),
        );
        expect(html).toContain(locale === 'zh-CN' ? chinese : english);
        expect(html).toContain('user-value');
      }
    }
  } finally {
    release();
    resetLocaleForTests();
  }
});
