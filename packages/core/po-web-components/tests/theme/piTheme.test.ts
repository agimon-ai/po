import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { themeFromPiTheme } from '@agimon-ai/po-theme';
import { describe, expect, it } from 'vitest';

const TUI_THEME = fileURLToPath(new URL('../../../../foundations/po-ui/themes/po-dark.json', import.meta.url));

describe('themeFromPiTheme', () => {
  it('preserves the shipped TUI palette while deriving web surfaces', () => {
    const pi: unknown = JSON.parse(fs.readFileSync(TUI_THEME, 'utf8'));
    const theme = themeFromPiTheme(pi);
    expect(theme).not.toBeNull();
    expect(theme?.name).toBe('po-dark');
    expect(theme?.scheme).toBe('dark');
    // The terminal shares Po Jade's calm surfaces and semantic accent palette.
    expect(theme?.tokens).toMatchObject({
      bg: '#1c1c1c',
      rail: '#171717',
      text: '#dedede',
      dim: '#b0b0b0',
      faint: '#a4a4a4',
      blue: '#8cb5cc',
      green: '#81cca3',
      yellow: '#d6be82',
      red: '#e99185',
      magenta: '#c19aae',
      violet: '#b0a0ce',
      cyan: '#8fc8c7',
      border: '#343434',
      selected: '#284b64',
    });
    expect(theme?.tokens.deep).toContain('color-mix');
  });

  it('infers a light scheme from a bright background and honours overrides', () => {
    const theme = themeFromPiTheme(
      { name: 'paper', vars: { bg: '#fafafa', fg: '#383a42' } },
      { label: 'Paper', name: 'paper-light' },
    );
    expect(theme?.scheme).toBe('light');
    expect(theme?.label).toBe('Paper');
    expect(theme?.name).toBe('paper-light');
    expect(themeFromPiTheme({ vars: { bg: '#000' } }, { scheme: 'light' })).toBeNull();
    expect(themeFromPiTheme('nope')).toBeNull();
    expect(themeFromPiTheme({ vars: { bg: '#000000', fg: '#ffffff' } })?.scheme).toBe('dark');
  });
});
