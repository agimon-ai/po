import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';

import type { DomainPluginSummary } from '../../types/webDomainSettings';
import type { PluginSettingsHost } from '../pluginSettings/type';

export interface PluginNamespaceOptions {
  sessionId: string;
  host: PluginSettingsHost;
  /** Read live on every call, so a `/domains` switch shows up without rebinding. */
  agent: Pick<PoHeadlessHostService, 'context' | 'changeSelection'>;
}

export type PluginSearchResult = Pick<
  DomainPluginSummary,
  'name' | 'description' | 'version' | 'skills' | 'mcpServers' | 'hooks' | 'domains' | 'enabled' | 'missing'
> & {
  /** Loads in this session now: enabled and standalone, in a selected domain, or turned on for this session. */
  active: boolean;
  /** False when plugins.enable would refuse before asking: not installed, or turned off by the person. */
  approvable: boolean;
  /** Set when approvable is false: why, and what the person can do. */
  unavailableReason?: string;
};

/** What the person approves: the plugin and the version they saw. */
export interface PluginEnableInput {
  name: string;
  version?: string;
}
