import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { DomainPluginSummary } from '../../types/webDomainSettings';
import { readPluginSettings, type PluginSettingsHost } from '../pluginSettings';
import type { PluginEnableInput, PluginNamespaceOptions, PluginSearchResult } from './type';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export type { PluginEnableInput, PluginNamespaceOptions, PluginSearchResult } from './type';

export const PLUGIN_NAMESPACE_SOURCE = '@agimon-ai/po-domain';
// ponytail: a fixed cap keeps one broad search from flooding the context; add paging if catalogs outgrow it.
const MAX_RESULTS = 50;
const MAX_DETAIL = 300;
/** The selection `state` key po-domain owns: plugins turned on for this session only. po-skill and po-mcp read it. */
export const SESSION_PLUGINS_STATE = 'plugins';

function queryOf(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  const query = typeof input === 'object' && input !== null ? (input as { query?: unknown }).query : 0;
  if (query === undefined || typeof query === 'string') return query;
  throw new Error('Pass { query?: string }.');
}

function enableInput(input: unknown): PluginEnableInput {
  const { name, version } = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  if (typeof name !== 'string' || name.trim() === '')
    throw new Error('Pass { name: string }, a name from plugins.search.');
  if (version !== undefined && typeof version !== 'string') throw new Error('version must be a string.');
  return { name, ...(version === undefined ? {} : { version }) };
}

const sessionPlugins = (selection: PoHeadlessSelection): readonly string[] =>
  selection.state?.[SESSION_PLUGINS_STATE] ?? [];

function isActive(plugin: DomainPluginSummary, selection: PoHeadlessSelection): boolean {
  if (!plugin.enabled) return false;
  return (
    plugin.domains.length === 0 ||
    plugin.domains.some((domain) => selection.domains.includes(domain)) ||
    sessionPlugins(selection).includes(plugin.name)
  );
}

async function findPlugin(host: PluginSettingsHost, name: string): Promise<DomainPluginSummary> {
  const plugin = (await readPluginSettings(host)).plugins.find((entry) => entry.name === name);
  if (!plugin) throw new Error(`No plugin named ${name}. Use plugins.search to find one.`);
  return plugin;
}

const missingReason = (name: string) =>
  `${name} is not installed, so it cannot be turned on. Ask the person to install it in Plugins settings.`;

/** Why the agent cannot ask to turn this plugin on, or undefined when it can. */
function unavailableReason(plugin: DomainPluginSummary): string | undefined {
  if (plugin.missing) return missingReason(plugin.name);
  if (!plugin.enabled)
    return plugin.domains.length === 0
      ? `${plugin.name} is in no domain, so its skills are not indexed. Ask the person to add it in Plugins settings.`
      : `The person turned ${plugin.name} off. Only they can turn it back on, in Plugins settings.`;
  return undefined;
}

/** Only a plugin some domain already lists can be turned on per session: its skills are indexed and the person kept it on. */
async function enablePlugin(host: PluginSettingsHost, name: string): Promise<DomainPluginSummary> {
  const plugin = await findPlugin(host, name);
  if (plugin.missing) throw new Error(missingReason(name));
  if (plugin.domains.length === 0 && !plugin.enabled)
    throw new Error(
      `${name} is in no domain, so its skills are not indexed. Ask the person to add it in Plugins settings.`,
    );
  if (!plugin.enabled)
    throw new Error(`The person turned ${name} off. Only they can turn it back on, in Plugins settings.`);
  return plugin;
}

const listed = (names: readonly string[]) => {
  const text = names.join(', ') || 'None';
  // safety-cap: approval card UI detail field bound
  return text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text;
};

function createEnableApproval(options: PluginNamespaceOptions): PoApprovalPolicy {
  return {
    requirement: 'human',
    // An already active plugin needs no change, so nothing to approve.
    async applies(input) {
      return !isActive(await findPlugin(options.host, enableInput(input).name), options.agent.context.selection);
    },
    // Pin the version the person sees, so a plugin updated before they answer is refused rather than loaded.
    async resolve([input]) {
      const plugin = await enablePlugin(options.host, enableInput(input).name);
      return [{ name: plugin.name, ...(plugin.version ? { version: plugin.version } : {}) }];
    },
    async describe(input) {
      const plugin = await enablePlugin(options.host, enableInput(input).name);
      return {
        source: 'Plugins',
        title: 'Turn on a plugin for this session',
        summary: `Make ${plugin.name} available in this session only, without selecting its domain. Other sessions and domains.yaml do not change, and it can be turned off again.`,
        details: [
          { label: 'Plugin', value: plugin.version ? `${plugin.name} ${plugin.version}` : plugin.name },
          { label: 'In domains', value: listed(plugin.domains) },
          { label: 'Skills', value: listed(plugin.skills) },
          { label: 'MCP servers', value: listed(plugin.mcpServers) },
          ...(plugin.hooks > 0
            ? [{ label: 'Hooks', value: `${plugin.hooks} declared; Po does not run plugin hooks` }]
            : []),
        ],
      };
    },
  };
}

/** The session's catalog view: the person's domains.yaml with this workspace's file over it. Reads only. */
export async function searchPlugins(
  host: PluginSettingsHost,
  selection: PoHeadlessSelection,
  query?: string,
): Promise<PluginSearchResult[]> {
  const needle = query?.trim().toLocaleLowerCase();
  const { plugins } = await readPluginSettings(host);
  const matches = plugins.filter(
    ({ name, description, skills }) =>
      !needle || [name, description ?? '', ...skills].join('\n').toLocaleLowerCase().includes(needle),
  );
  return matches.slice(0, MAX_RESULTS).map((plugin) => {
    const { name, description, version, skills, mcpServers, hooks, domains, enabled, missing } = plugin;
    const reason = unavailableReason(plugin);
    return {
      name,
      ...(description ? { description } : {}),
      ...(version ? { version } : {}),
      skills: [...skills],
      mcpServers: [...mcpServers],
      hooks,
      domains: [...domains],
      enabled,
      active: isActive(plugin, selection),
      approvable: reason === undefined,
      ...(reason === undefined ? {} : { unavailableReason: reason }),
      ...(missing ? { missing } : {}),
    };
  });
}

export function createPluginNamespace(options: PluginNamespaceOptions, lifetime?: AbortSignal): PoCodemodeNamespace {
  const setSessionPlugins = (values: readonly string[]) =>
    options.agent.changeSelection({ axis: 'state', key: SESSION_PLUGINS_STATE, values });
  return {
    name: 'plugins',
    // enable and disable change only this session's selection.
    access: {
      effect: 'session',
      members: {
        search: { effect: 'read' },
      },
    },
    summary:
      'Search the plugin catalog, and turn a plugin on for this session only, with the person approving. Never edits domains.yaml.',
    declarations: `declare const plugins: {
  /** Matches name, description and skill names; at most ${MAX_RESULTS}. active means it loads in this session now. */
  search(input?: { query?: string }): Promise<{
    name: string; description?: string; version?: string;
    skills: string[]; mcpServers: string[]; hooks: number;
    domains: string[]; enabled: boolean; active: boolean; missing?: true;
    /** False when plugins.enable would refuse; unavailableReason says what the person must do. */
    approvable: boolean; unavailableReason?: string;
  }[]>;
  /** Asks the person, then turns the plugin's skills and MCP servers on for this session only. Main agent only. */
  enable(input: { name: string }): Promise<{ name: string; active: boolean }>;
  /** Turns off a plugin this session turned on. No approval. */
  disable(input: { name: string }): Promise<{ name: string; active: boolean }>;
};`,
    approval: { enable: createEnableApproval(options) },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Plugins namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        if (disposed) throw new Error('Plugins namespace run is disposed.');
        run.signal.throwIfAborted();
        lifetime?.throwIfAborted();
      };
      const selection = () => options.agent.context.selection;
      return {
        async search(input?: unknown): Promise<PluginSearchResult[]> {
          const query = queryOf(input);
          check();
          const found = await searchPlugins(options.host, selection(), query);
          check();
          return found;
        },
        async enable(input: unknown) {
          if (run.caller !== 'main') throw new Error('Only the main agent can turn on a plugin.');
          const pinned = enableInput(input);
          check();
          const plugin = await enablePlugin(options.host, pinned.name);
          if (isActive(plugin, selection())) return { name: plugin.name, active: true };
          if (pinned.version !== plugin.version)
            throw new Error(
              `${plugin.name} changed since it was approved. Ask again so the person sees the new version.`,
            );
          check();
          await setSessionPlugins([...sessionPlugins(selection()), plugin.name]);
          return { name: plugin.name, active: isActive(plugin, selection()) };
        },
        async disable(input: unknown) {
          const { name } = enableInput(input);
          check();
          const current = sessionPlugins(selection());
          if (current.includes(name)) await setSessionPlugins(current.filter((entry) => entry !== name));
          const plugin = (await readPluginSettings(options.host)).plugins.find((entry) => entry.name === name);
          return { name, active: plugin ? isActive(plugin, selection()) : false };
        },
      };
    },
  };
}

/** Registers the `plugins` namespace while code mode is bound; returns the stop. */
export function mountPluginNamespace(options: PluginNamespaceOptions) {
  return (scope: Pick<PoServerScopeService, 'follow'>): (() => void) =>
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      const lifetime = new AbortController();
      const registration = codemode.register(PLUGIN_NAMESPACE_SOURCE, createPluginNamespace(options, lifetime.signal));
      return () => {
        lifetime.abort();
        registration.dispose();
      };
    });
}
