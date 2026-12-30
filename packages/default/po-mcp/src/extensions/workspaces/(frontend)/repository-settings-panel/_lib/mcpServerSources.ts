import { t } from '@agimon-ai/po-core/web';

import type {
  McpServerManagement,
  McpServerSource,
  McpServerTarget,
  McpServerTargetOption,
} from '../../../../../types/webMcp';

const REPOSITORY_TARGET: McpServerTargetOption = { kind: 'repository' };
const REPOSITORY_TARGET_KEY = 'repository';
const PLUGIN_TARGET_PREFIX = 'plugin:';

/** Where a saved definition lives, in the words the workspace panel uses. */
export function mcpServerSourceLabel(source: McpServerSource): string {
  switch (source.kind) {
    case 'repository':
      return t('mcp.ui.workspaceMcpJson', 'Workspace (.mcp.json)');
    case 'host':
      return t('mcp.ui.yourPersonalConfigPoMcpJson', 'Your personal config (~/.po/mcp.json)');
    case 'plugin':
      return t('mcp.ui.pluginMcpJson', 'Plugin {pluginName} (.mcp.json)', { pluginName: source.pluginName });
    case 'upstream':
      return t('mcp.ui.upstreamMcpConfigYaml', 'Upstream (mcp-config.yaml)');
  }
}

/** One sentence for a server row: where it is defined and, when it cannot be changed here, why. */
export function mcpServerSourceSummary(management: McpServerManagement | undefined): string | undefined {
  if (!management?.source) return undefined;
  const label = mcpServerSourceLabel(management.source);
  if (management.owner !== 'read-only') return `${label}.`;
  return management.readOnlyReason
    ? t('mcp.ui.readOnly', '{label}, read-only: {readOnlyReason}', {
        label: label,
        readOnlyReason: management.readOnlyReason,
      })
    : t('mcp.ui.readOnlyLabel', '{label}, read-only.', { label: label });
}

/** The workspace first, then each writable plugin. A catalog without targets still offers the workspace. */
export function mcpTargetOptions(targets: readonly McpServerTargetOption[] | undefined): McpServerTargetOption[] {
  const plugins = (targets ?? []).filter((target) => target.kind === 'plugin');
  return [REPOSITORY_TARGET, ...plugins];
}

export function mcpTargetLabel(option: McpServerTargetOption): string {
  return option.kind === 'repository'
    ? t('mcp.ui.thisWorkspaceMcpJson', 'This workspace (.mcp.json)')
    : t('mcp.ui.pluginMcpJson', 'Plugin {pluginName} (.mcp.json)', { pluginName: option.pluginName });
}

/** A select value for one target. Only ids, never paths. */
export function mcpTargetKey(target: McpServerTarget): string {
  return target.kind === 'repository' ? REPOSITORY_TARGET_KEY : `${PLUGIN_TARGET_PREFIX}${target.pluginId}`;
}

/** The target a select value names, limited to the offered options. */
export function mcpTargetFromKey(
  options: readonly McpServerTargetOption[],
  key: string,
): McpServerTargetOption | undefined {
  return options.find((option) => mcpTargetKey(option) === key);
}

/** The write target a saved definition's owner implies, for edit and remove. */
export function mcpTargetOfManagement(management: McpServerManagement): McpServerTarget | undefined {
  return management.owner === 'plugin' && management.source?.kind === 'plugin'
    ? { kind: 'plugin', pluginId: management.source.pluginId }
    : undefined;
}
