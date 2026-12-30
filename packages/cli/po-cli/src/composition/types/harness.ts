import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { HeadlessSessionLaunch } from '@agimon-ai/po-core/headlessSessionHost';

export interface HarnessOptions {
  /** The checkout the run executes in. */
  repoRoot: string;
  /**
   * Where modes, domains, profiles, plugins and MCP config are read from. Set when the checkout
   * belongs to a workspace rooted elsewhere, such as a worktree; defaults to repoRoot.
   */
  configRoot?: string;
  /** Injected home root for home-scoped generated artifacts. */
  homeDirectory?: string;
  cwd: string;
  /** Execution environment supplied by the caller; defaults to process.env. */
  environment?: Record<string, string | undefined>;
  /** One persona and its environment defaults from `.po/profiles.yaml`. */
  profile?: string;
  /** Domain names that select plugins, skills, agents, and MCP scope. */
  domains: string[];
  /** One named preset from `.po/presets.yaml`. */
  preset: string;
  /** Mode ids from `--mode` or `PO_MODE`, active when the session starts. */
  modes?: string[];
  /** Print the resolved matrix and exit instead of launching Pi. */
  explain: boolean;
  /** Write the resolved MCP config into this directory and exit. */
  emitMcp?: string;
  /**
   * Stage resources here instead of in a temporary directory.
   *
   * Set by `po sync`, whose output has to survive the process so plain Pi
   * can load it. The caller then owns the directory and its removal.
   */
  resourceDirectory?: string;
  pluginDirectories: string[];
  additionalDirectories: string[];
  allowProtectedWrites: boolean;
  mcp: boolean;
  agents: boolean;
  /** The model and system prompt the session launches with. */
  launch: HeadlessSessionLaunch;
  /** Minimum log level override from `--log-level`. */
  logLevel?: PoLogLevel;
}

export interface ParsedHarnessArgs {
  options: Omit<HarnessOptions, 'repoRoot'>;
  /** Arguments no Po option claimed; a launch rejects them. */
  unknownArgs: string[];
  help: boolean;
  version: boolean;
}
