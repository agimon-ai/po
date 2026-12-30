import { t } from '@agimon-ai/po-core/web';
import type { WebPluginContributions, WebPluginDefinition } from '@agimon-ai/po-core/web';

import type { PluginDiagnostic } from '../../types/plugins';

function contributionSets(definition: WebPluginDefinition): readonly WebPluginContributions[] {
  const sets: WebPluginContributions[] = [definition];
  if (definition.host !== undefined) sets.push(definition.host);
  if (definition.workspace !== undefined) sets.push(definition.workspace);
  if (definition.session !== undefined) sets.push(definition.session);
  return sets;
}

/**
 * Summarize runtime web contributions across mounted definitions (host, workspace, and session).
 * Returns deduplicated human-readable lines; returns an empty list when no web UI contributions exist.
 */
export function summarizePluginCapabilities(definitions: readonly WebPluginDefinition[]): string[] {
  const items = new Set<string>();
  const add = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed !== '') items.add(trimmed);
  };

  for (const definition of definitions) {
    for (const set of contributionSets(definition)) {
      for (const tab of set.tabs ?? []) {
        add(t('webDashboard.plugins.capability.tab', 'Tab: {label}', { label: tab.label }));
      }
      for (const face of set.dockFaces ?? []) {
        const label = face.translateLabel?.(t) ?? face.label;
        add(t('webDashboard.plugins.capability.dockFace', 'Dock panel: {label}', { label }));
      }
      for (const command of set.paletteCommands ?? []) {
        add(t('webDashboard.plugins.capability.command', 'Command: {title}', { title: command.title }));
      }
      for (const mode of set.modes ?? []) {
        add(t('webDashboard.plugins.capability.mode', 'Mode: {name}', { name: mode.name }));
      }
      for (const theme of set.themes ?? []) {
        add(t('webDashboard.plugins.capability.theme', 'Theme: {label}', { label: theme.label }));
      }
      for (const locale of set.locales ?? []) {
        add(t('webDashboard.plugins.capability.locale', 'Language: {label}', { label: locale.label }));
      }
      for (const template of set.templates ?? []) {
        const label = template.translateCopy?.(t).label ?? template.label;
        add(t('webDashboard.plugins.capability.template', 'Layout: {label}', { label }));
      }
      for (const renderer of set.toolRenderers ?? []) {
        for (const tool of renderer.tools) {
          add(t('webDashboard.plugins.capability.tool', 'Tool view: {name}', { name: tool }));
        }
      }
      for (const section of set.settingsSections ?? []) {
        const label = section.translateCopy?.(t).label ?? section.label;
        add(t('webDashboard.plugins.capability.settings', 'Settings: {label}', { label }));
      }
      for (const panel of set.settingsPanels ?? []) {
        add(t('webDashboard.plugins.capability.settings', 'Settings: {label}', { label: panel.label }));
      }
      if (set.repositorySettingsPanel !== undefined) {
        add(
          t('webDashboard.plugins.capability.repoSettings', 'Repository settings: {label}', {
            label: set.repositorySettingsPanel.label,
          }),
        );
      }
    }
  }

  return [...items];
}

/**
 * Filter web plugin diagnostics matching any resolved plugin ID, package name, or layer ID.
 * Deduplicates identical entries across scopes.
 */
export function matchPluginDiagnostics(
  diagnostics: readonly PluginDiagnostic[],
  ids: ReadonlySet<string>,
): PluginDiagnostic[] {
  if (ids.size === 0) return [];
  const seen = new Set<string>();
  const matched: PluginDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    if (!ids.has(diagnostic.pluginId)) continue;
    const key = `${diagnostic.kind}:${diagnostic.pluginId}:${diagnostic.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push(diagnostic);
  }
  return matched;
}
