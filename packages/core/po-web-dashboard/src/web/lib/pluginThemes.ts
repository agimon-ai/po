import { t } from '@agimon-ai/po-core/web';
import type { WebPluginDefinition } from '@agimon-ai/po-core/web';
import { BUILTIN_THEMES, PALETTE_TOKENS, parseThemeConfig, type ThemeConfig } from '@agimon-ai/po-theme';

import type { InstallDiagnostic } from './pluginRegistry';

/** A theme a global plugin contributes, validated and published under its owner's name. */
export interface InstalledPluginTheme {
  pluginId: string;
  theme: ThemeConfig;
}

/**
 * The themes the person's global plugins contribute to Appearance.
 *
 * Each is validated like a theme file and published as `<pluginId>-<name>`, so two packages
 * never collide and none can shadow a shipped theme. A theme that fails is reported, never
 * thrown: one bad colour must not keep the cockpit from starting.
 */
export function collectPluginThemes(plugins: readonly WebPluginDefinition[]): {
  themes: InstalledPluginTheme[];
  diagnostics: InstallDiagnostic[];
} {
  const taken = new Set(BUILTIN_THEMES.map((theme) => theme.name));
  const themes: InstalledPluginTheme[] = [];
  const diagnostics: InstallDiagnostic[] = [];
  for (const plugin of plugins) {
    for (const contribution of plugin.host?.themes ?? []) {
      const theme = parseThemeConfig({ ...contribution, name: `${plugin.id}-${contribution.name}` });
      if (theme === null) {
        diagnostics.push({
          pluginId: plugin.id,
          kind: 'rejected-theme',
          get message() {
            return t(
              'webDashboard.diagnostic.rejectedTheme',
              "Web plugin '{pluginId}' theme '{name}' is not a valid theme; Appearance leaves it out.",
              { pluginId: plugin.id, name: contribution.name },
            );
          },
        });
        continue;
      }
      if (taken.has(theme.name)) {
        diagnostics.push({
          pluginId: plugin.id,
          kind: 'duplicate-theme',
          get message() {
            return t(
              'webDashboard.diagnostic.duplicateTheme',
              "Web plugin '{pluginId}' theme '{name}' is already taken; the first one stays.",
              { pluginId: plugin.id, name: theme.name },
            );
          },
        });
        continue;
      }
      taken.add(theme.name);
      themes.push({ pluginId: plugin.id, theme });
    }
  }
  return { themes, diagnostics };
}

/** Whether the phone can show a theme: it derives the rest from the palette, which must be hex. */
export function isHexTheme(theme: ThemeConfig): boolean {
  return PALETTE_TOKENS.every((token) => /^#[0-9a-f]{3,8}$/i.test(theme.tokens[token]));
}
