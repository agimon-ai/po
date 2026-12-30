import type { HostConfigService, WorkspaceConfigService } from '@agimon-ai/po-config';

import type { AgentDiscoveryContract, AgentScope } from '../../types/agent';
import type { DiscoveryIo } from '../agentProjectRoot';
import type { AvailableModelInfo } from '../modelFallback';
import type { TeamAgentConfig } from '../teamAgentConfig';

/** Where an agent file lives: the person's home, or this workspace. */
export type TeamAgentScope = 'user' | 'workspace';

/** Which config.yaml layer Team settings go to. Global belongs to the person's account: a host only drafts it. */
export type TeamSettingsScope = 'host' | 'workspace' | 'global';

export interface TeamConfigOptions {
  readonly hostConfig: () => HostConfigService | undefined;
  readonly workspaceConfig: () => WorkspaceConfigService | undefined;
  /** Member checkouts keep their agent folders but edit the admitted configuration. */
  readonly configRoot?: string;
  readonly configEnvironment?: Readonly<Record<string, string | undefined>>;
  readonly configHomeDirectory?: string;
  readonly io: DiscoveryIo;
  readonly discovery: Pick<AgentDiscoveryContract, 'discover' | 'invalidate'>;
  readonly cwd: string;
  /** Which agent folders to list: a host settings page has no repository, so it reads user agents only. */
  readonly agentScope?: AgentScope;
  /** The repository whose `.po/config.yaml` and agent folder are the workspace layer. */
  readonly workspaceRoot: string | undefined;
  /** This session's loaded Team settings, which include the person's granted Global settings. */
  readonly effective: () => Promise<TeamAgentConfig | undefined>;
  /** Models this host is signed in to now; absent where the host cannot list them. */
  readonly availableModels?: () => Promise<AvailableModelInfo[] | undefined>;
}

export interface TeamAgentSummary {
  name: string;
  description: string;
  source: 'plugin' | 'user' | 'project';
  path: string;
  /** User and workspace files can be saved and removed; plugin agents are read-only. */
  editable: boolean;
  model?: string;
  modelFrom?: 'agent file' | 'agent setting' | 'team default' | 'pi settings';
  /** False when this host is not signed in to `model`: runs skip it for the next model down the list. */
  available?: false;
  thinking?: string;
  tools?: string[];
}

export interface TeamAgentDetail extends TeamAgentSummary {
  /** The whole markdown file, frontmatter included. */
  content: string;
}

export interface TeamAgentRef {
  scope: TeamAgentScope;
  name: string;
}

export interface TeamAgentWriteResult {
  scope: TeamAgentScope;
  name: string;
  path: string;
  /** False when another definition still shadows this file, so sessions keep using that one. */
  visible: boolean;
}

export interface TeamAgentModel {
  model?: string;
  thinking?: string;
}

export interface TeamSettingsValues {
  model?: string;
  thinking?: string;
  fallbackModels?: string[];
  excludeTools?: string[];
  agents?: Record<string, TeamAgentModel>;
}

export interface TeamSettingsView {
  /** What this session runs with: Global, then host, then workspace. */
  effective: TeamSettingsValues;
  host: { path: string; values: TeamSettingsValues };
  workspace?: { path: string; values: TeamSettingsValues };
}

/** `null` clears a key; an omitted key is left alone. */
export interface TeamDefaultsEdit {
  scope: TeamSettingsScope;
  model?: string | null;
  thinking?: string | null;
  fallbackModels?: string[] | null;
  excludeTools?: string[] | null;
}

/** `null` clears a key; an omitted key is left alone. */
export interface TeamAgentModelEdit {
  scope: TeamSettingsScope;
  agent: string;
  model?: string | null;
  thinking?: string | null;
}

export interface TeamSettingsWriteResult {
  scope: 'host' | 'workspace';
  path: string;
  values: TeamSettingsValues;
  /** Sessions read config.yaml when they start. */
  appliesTo: 'new sessions';
}

/** A Global change a host cannot write: YAML for the person to paste where they are signed in. */
export interface TeamGlobalDraft {
  scope: 'global';
  applied: false;
  /** Keys to add or change, as a YAML document. Empty when the change only removes keys. */
  yaml: string;
  /** Dotted keys to delete from the Global settings. */
  remove: string[];
  where: string;
}
