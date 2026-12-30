import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { BUILTIN_THEMES } from '@agimon-ai/po-theme';
import { afterEach, describe, expect, it } from 'vitest';

import {
  installWebPlugins,
  pluginThemes,
  resetWebPlugins,
  webPluginDiagnostics,
} from '../../src/web/lib/pluginRegistry';
import { collectPluginThemes, isHexTheme } from '../../src/web/lib/pluginThemes';

const palette = { ...BUILTIN_THEMES[0]!.tokens };
const aurora = { name: 'aurora', label: 'Aurora', scheme: 'dark' as const, tokens: palette };

afterEach(() => resetWebPlugins());

describe('plugin themes', () => {
  it('publishes a global theme under its owner and refuses bad or colliding ones', () => {
    const { themes, diagnostics } = collectPluginThemes([
      defineWebPlugin({ id: 'mine', host: { themes: [aurora, aurora, { ...aurora, name: 'broken', tokens: {} }] } }),
      // 'po' + 'nord-dark' would shadow the shipped theme of that name.
      defineWebPlugin({ id: 'po', host: { themes: [{ ...aurora, name: BUILTIN_THEMES[0]!.name.slice(3) }] } }),
      defineWebPlugin({ id: 'local', session: { themes: [aurora] } }),
    ]);
    expect(themes.map(({ pluginId, theme }) => [pluginId, theme.name])).toEqual([['mine', 'mine-aurora']]);
    expect(diagnostics.map((diagnostic) => diagnostic.kind)).toEqual([
      'duplicate-theme',
      'rejected-theme',
      'duplicate-theme',
    ]);
  });

  it('installs with the global plugins and reports what it left out', () => {
    installWebPlugins([
      defineWebPlugin({ id: 'mine', host: { themes: [aurora, { ...aurora, name: 'x', tokens: {} }] } }),
    ]);
    expect(pluginThemes().map(({ theme }) => theme.name)).toEqual(['mine-aurora']);
    expect(webPluginDiagnostics().some((diagnostic) => diagnostic.kind === 'rejected-theme')).toBe(true);
  });

  it('knows which themes the phone can show', () => {
    expect(
      isHexTheme(collectPluginThemes([defineWebPlugin({ id: 'a', host: { themes: [aurora] } })]).themes[0]!.theme),
    ).toBe(true);
    const oklch = { ...aurora, tokens: { ...palette, bg: 'oklch(20% 0 0)' } };
    expect(
      isHexTheme(collectPluginThemes([defineWebPlugin({ id: 'a', host: { themes: [oklch] } })]).themes[0]!.theme),
    ).toBe(false);
  });
});
