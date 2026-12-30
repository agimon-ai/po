import { t, canonicalLocale, type LocaleContribution, type WebPluginDefinition } from '@agimon-ai/po-core/web';

import type { InstallDiagnostic } from './pluginRegistry';

/** A language a host plugin contributes, validated, with its canonical tag. */
export interface InstalledPluginLocale {
  pluginId: string;
  locale: LocaleContribution;
}

function isMessages(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((message) => typeof message === 'string')
  );
}

/**
 * The languages the host plugins contribute. A pack that fails validation is reported, never thrown:
 * one bad catalog must not keep the cockpit from starting. Two packs for one tag both stay; their
 * messages merge, later keys winning, so a pack can extend another.
 */
export function collectPluginLocales(plugins: readonly WebPluginDefinition[]): {
  locales: InstalledPluginLocale[];
  diagnostics: InstallDiagnostic[];
} {
  const locales: InstalledPluginLocale[] = [];
  const diagnostics: InstallDiagnostic[] = [];
  for (const plugin of plugins) {
    for (const contribution of plugin.host?.locales ?? []) {
      const name = canonicalLocale(contribution.name);
      if (
        name === undefined ||
        typeof contribution.label !== 'string' ||
        typeof contribution.nativeLabel !== 'string' ||
        !isMessages(contribution.messages)
      ) {
        diagnostics.push({
          pluginId: plugin.id,
          kind: 'rejected-locale',
          get message() {
            return t(
              'webDashboard.diagnostic.locale',
              "Web plugin '{pluginId}' locale '{name}' is not a valid language pack; it is left out.",
              { pluginId: plugin.id, name: String(contribution.name) },
            );
          },
        });
        continue;
      }
      locales.push({ pluginId: plugin.id, locale: { ...contribution, name } });
    }
  }
  return { locales, diagnostics };
}
