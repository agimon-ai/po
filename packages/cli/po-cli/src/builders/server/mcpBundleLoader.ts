import type {
  LoadedMcpPlugin,
  McpPluginDeclaration,
  PoMcpPluginDefinition,
  PoMcpUiResource,
} from '@agimon-ai/po-core/mcpFacet';
import { guardedImport, LIVE_FACTORY_TIMEOUT_MS, type LiveImportGuard, withTimeout } from '@agimon-ai/po-core/server';
import { isOwnerSelected } from '@agimon-ai/po-core/serverPlugin';

export type { LoadedMcpPlugin, McpPluginDeclaration };

function isMcpPlugin(value: unknown): value is PoMcpPluginDefinition {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<PoMcpPluginDefinition>;
  return (
    typeof candidate.name === 'string' &&
    (typeof candidate.session === 'function' || typeof candidate.session === 'object')
  );
}

/** Points a package's widget-tagged tools at the composed UI resource and serves it with them. */
function withPackageWidgets(
  original: PoMcpPluginDefinition,
  widgets: readonly string[] | undefined,
  ui: PoMcpUiResource | undefined,
): PoMcpPluginDefinition {
  const allowedWidgets = new Set(widgets ?? []);
  if (ui === undefined || allowedWidgets.size === 0) return original;
  return {
    ...original,
    async session(context) {
      const scope = typeof original.session === 'function' ? await original.session(context) : original.session;
      const { tools: contributedTools, uiResources: contributedResources, ...rest } = scope;
      let usesWidget = false;
      const tools = contributedTools?.map((tool) => {
        const widget = tool._meta?.['po/widget'];
        if (widget === undefined) return tool;
        if (typeof widget !== 'string' || !allowedWidgets.has(widget))
          throw new Error(`MCP tool '${tool.name}' references a widget not owned by its package`);
        usesWidget = true;
        return {
          ...tool,
          _meta: {
            ...tool._meta,
            ui: { ...tool._meta?.ui, resourceUri: ui.uri, visibility: tool._meta?.ui?.visibility ?? ['model'] },
            'openai/outputTemplate': ui.uri,
          },
        };
      });
      return {
        ...rest,
        ...(tools === undefined ? {} : { tools }),
        uiResources: [...(contributedResources ?? []), ...(usesWidget ? [ui] : [])],
      };
    },
  };
}

/** The served MCP App resource for composed package widget HTML. */
export function mcpUiResource(html: string | PoMcpUiResource['read'], identity: string): PoMcpUiResource {
  return {
    uri: `ui://po/tools/${identity}/index.html`,
    name: 'po-tool-widgets',
    description: 'Package-owned tool widgets composed by po.',
    mimeType: 'text/html;profile=mcp-app',
    _meta: {
      ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true },
      'openai/widgetPrefersBorder': true,
      'openai/widgetCSP': { connect_domains: [], resource_domains: [] },
    },
    read: typeof html === 'string' ? () => html : html,
  };
}

/** One live MCP plugin: its declaration plus the URL its package module imports from. */
export interface LiveMcpPluginEntry extends McpPluginDeclaration {
  /** Content-addressed import URL for `module`, see the po server's `packageUrl`. */
  readonly url: string;
  /** Published content revision, when the package has one; local workspace packages have none. */
  readonly contentRevision?: string | null;
}

/** A loaded MCP plugin tagged with the canonical identity of the generation it was imported from. */
export interface LiveLoadedMcpPlugin extends LoadedMcpPlugin {
  /**
   * `contentRevision ?? url`, the same canonical reload identity server packages use. A
   * reloaded package imports from a new URL, so its identity changes and a stateless
   * `tools/list` built from these plugins reflects the new generation. `loadMcpPlugins` sets it
   * on every plugin it loads; only hand-built test doubles omit it.
   */
  readonly reloadIdentity?: string;
}

/** The canonical reload identity of one live MCP entry: its content revision, else its snapshot URL. */
export function mcpReloadIdentityOf(entry: Pick<LiveMcpPluginEntry, 'url' | 'contentRevision'>): string {
  return typeof entry.contentRevision === 'string' && entry.contentRevision !== '' ? entry.contentRevision : entry.url;
}

export interface LoadMcpPluginsOptions extends LiveImportGuard {
  readonly entries: readonly LiveMcpPluginEntry[];
  readonly preset: string;
  readonly activeLayers: readonly string[];
  readonly onNotice?: (message: string) => void;
  /** Retain admitted candidates so a live session can follow selection changes. */
  readonly retainCandidates?: boolean;
  /** Composed package widget UI, served by tools whose package owns the widget. */
  readonly uiResource?: PoMcpUiResource;
  /** Test seam; defaults to native `import()`. */
  readonly importer?: (url: string) => Promise<unknown>;
}

export interface LoadedMcpPlugins {
  readonly plugins: readonly LiveLoadedMcpPlugin[];
}

/**
 * Live reader: imports each package's built MCP entry from its content-addressed URL.
 *
 * Same eligibility rules as `loadMcpBundle`: an ineligible candidate is kept only with
 * `retainCandidates`, and a failure is fatal only for an eligible plugin. Package widgets
 * resolve to `uiResource`, which the po server builds per content key. Each import
 * is bounded and poisoned on failure (see `guardedImport`), and each `session` factory call
 * is bounded by `factoryTimeoutMs`.
 */
export async function loadMcpPlugins(options: LoadMcpPluginsOptions): Promise<LoadedMcpPlugins> {
  const importer = options.importer ?? ((url: string) => import(url));
  const factoryTimeoutMs = options.factoryTimeoutMs ?? LIVE_FACTORY_TIMEOUT_MS;
  const plugins: LiveLoadedMcpPlugin[] = [];
  for (const { url, contentRevision, ...declaration } of options.entries) {
    const reloadIdentity = mcpReloadIdentityOf({ url, contentRevision });
    const eligible = declaration.owners.some((owner) => isOwnerSelected(owner, options));
    if (!eligible && options.retainCandidates !== true) continue;
    try {
      const imported = (await guardedImport(url, importer, options)) as { default?: unknown } | undefined;
      if (!isMcpPlugin(imported?.default)) throw new Error('default export is not an MCP plugin');
      const original = withPackageWidgets(imported.default, declaration.widgets, options.uiResource);
      const session = original.session;
      const label = `MCP plugin '${declaration.packageName}' session`;
      plugins.push({
        declaration,
        reloadIdentity,
        plugin:
          typeof session === 'function'
            ? {
                ...original,
                session: (context) =>
                  withTimeout(
                    Promise.resolve().then(() => session.call(original, context)),
                    factoryTimeoutMs,
                    label,
                  ),
              }
            : original,
      });
    } catch (error) {
      const message = `MCP plugin '${declaration.packageName}' could not load (${error instanceof Error ? error.message : String(error)})`;
      if (eligible) throw new Error(message, { cause: error });
      options.onNotice?.(message);
    }
  }
  return { plugins };
}
