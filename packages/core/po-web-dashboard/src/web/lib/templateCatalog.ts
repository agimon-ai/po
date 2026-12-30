import {
  t,
  DEFAULT_BACKDROP_ID,
  DEFAULT_TEMPLATE_ID,
  NO_BACKDROP,
  parseNativeTemplate,
  parseWebTemplate,
  type NativeTemplateContribution,
  type WebPluginDefinition,
  type WebPluginScope,
  type WebTemplateContribution,
} from '@agimon-ai/po-core/web';

import { splitHostId } from './hostIdentity';
import { pluginsAtScope } from './pluginScopes';
export interface InstalledWebTemplate extends WebTemplateContribution {
  pluginId: string;
}

export interface WebTemplateDiagnostic {
  kind: 'invalid-template' | 'duplicate-template';
  pluginId: string;
  message: string;
}

export interface WebTemplateCatalog {
  templates: InstalledWebTemplate[];
  diagnostics: WebTemplateDiagnostic[];
}

let bundledTemplates: readonly WebPluginDefinition[] = [];

/** The host supplies its bundled recovery application, avoiding a library-to-template dependency. */
export function bindBundledWebTemplates(plugins: readonly WebPluginDefinition[]): void {
  bundledTemplates = plugins;
}

/**
 * One plugin field of template contributions, parsed entry by entry; the first owner of an id wins.
 * Bundled plugins only fill gaps: an id the host already provides is skipped without a diagnostic.
 */
function collectTemplates<T extends { id: string }>(
  plugins: readonly WebPluginDefinition[],
  field: 'templates' | 'nativeTemplates',
  parse: (value: unknown) => T | undefined,
  bundled: readonly WebPluginDefinition[] = [],
): { templates: (T & { pluginId: string })[]; diagnostics: WebTemplateDiagnostic[] } {
  const templates = new Map<string, T & { pluginId: string }>();
  const diagnostics: WebTemplateDiagnostic[] = [];
  const collect = (plugin: WebPluginDefinition, fillsGaps: boolean): void => {
    let entries: unknown;
    try {
      entries = plugin[field];
    } catch {
      diagnostics.push({
        kind: 'invalid-template',
        pluginId: plugin.id,
        get message() {
          return t('webDashboard.diagnostic.metadata', "Template metadata from '{pluginId}' could not be read.", {
            pluginId: plugin.id,
          });
        },
      });
      return;
    }
    if (entries === undefined) return;
    if (!Array.isArray(entries)) {
      diagnostics.push({
        kind: 'invalid-template',
        pluginId: plugin.id,
        get message() {
          return t('webDashboard.diagnostic.array', "Plugin '{pluginId}' must declare {field} as an array.", {
            pluginId: plugin.id,
            field,
          });
        },
      });
      return;
    }
    for (const entry of entries) {
      let template: T | undefined;
      try {
        template = parse(entry);
      } catch {
        template = undefined;
      }
      if (template === undefined) {
        diagnostics.push({
          kind: 'invalid-template',
          pluginId: plugin.id,
          get message() {
            return t(
              'webDashboard.diagnostic.invalidTemplate',
              "Plugin '{pluginId}' declares an invalid template or an unsupported template contract.",
              { pluginId: plugin.id },
            );
          },
        });
        continue;
      }
      const owner = templates.get(template.id);
      if (owner !== undefined && fillsGaps) continue;
      if (owner !== undefined) {
        diagnostics.push({
          kind: 'duplicate-template',
          pluginId: plugin.id,
          get message() {
            return t(
              'webDashboard.diagnostic.duplicateTemplate',
              "Template '{id}' is already provided by '{owner}'; keeping the first.",
              { id: template.id, owner: owner.pluginId },
            );
          },
        });
        continue;
      }
      templates.set(template.id, { ...template, pluginId: plugin.id });
    }
  };

  for (const plugin of plugins) collect(plugin, false);
  for (const plugin of bundled) collect(plugin, true);
  return { templates: [...templates.values()], diagnostics };
}

/** The core parse, plus `platformNote`: a malformed note is dropped while the layout stays usable. */
function parseCatalogWebTemplate(value: unknown): WebTemplateContribution | undefined {
  const template = parseWebTemplate(value);
  if (template === undefined || template.platformNote === undefined || typeof template.platformNote === 'string')
    return template;
  const { platformNote: _dropped, ...rest } = template;
  return rest;
}

/** Read scoped templates, then add any bundled template the scope does not provide. */
export function collectWebTemplates(
  plugins: readonly WebPluginDefinition[],
  scope?: WebPluginScope,
): WebTemplateCatalog {
  return collectTemplates(
    plugins,
    'templates',
    parseCatalogWebTemplate,
    scope === undefined ? [] : pluginsAtScope(bundledTemplates, scope),
  );
}

export interface InstalledNativeTemplate extends NativeTemplateContribution {
  pluginId: string;
}

export interface NativeTemplateCatalog {
  templates: InstalledNativeTemplate[];
  diagnostics: WebTemplateDiagnostic[];
}

let bundledNativeTemplates: readonly WebPluginDefinition[] = [];

/** The phone app's bundled default layout, bound by the host exactly as the cockpit binds its own. */
export function bindBundledNativeTemplates(plugins: readonly WebPluginDefinition[]): void {
  bundledNativeTemplates = plugins;
}

/** Phone layouts from `nativeTemplates`, then any bundled layout the scope does not provide. */
export function collectNativeTemplates(
  plugins: readonly WebPluginDefinition[],
  scope?: WebPluginScope,
): NativeTemplateCatalog {
  return collectTemplates(
    plugins,
    'nativeTemplates',
    parseNativeTemplate,
    scope === undefined ? [] : pluginsAtScope(bundledNativeTemplates, scope),
  );
}

/** The phone app's own copy of a bundled layout, valid at the global scope, for screens no host owns. */
export function bundledNativeTemplate(id: string): NativeTemplateContribution | undefined {
  return collectTemplates(
    [],
    'nativeTemplates',
    parseNativeTemplate,
    pluginsAtScope(bundledNativeTemplates, 'host'),
  ).templates.find((template) => template.id === id);
}

/** The cockpit's choice rule for the phone: configured, then the default, then the first by id. */
export function resolveNativeTemplate(
  templates: readonly InstalledNativeTemplate[],
  configured: string | undefined,
  failed: readonly string[] = [],
): InstalledNativeTemplate | undefined {
  const available = templates.filter((template) => !failed.includes(template.id));
  return (
    available.find((template) => template.id === configured) ??
    available.find((template) => template.id === DEFAULT_TEMPLATE_ID) ??
    [...available].sort((left, right) => left.id.localeCompare(right.id))[0]
  );
}

/** A missing default stays in config, since another workspace may still provide it. */
export function resolveWebTemplate(
  templates: readonly InstalledWebTemplate[],
  configured: string | undefined,
  failed: readonly string[] = [],
): { template: InstalledWebTemplate | undefined; warning: string | undefined } {
  const available = templates.filter((template) => !failed.includes(template.id));
  const preferred = available.find((template) => template.id === configured);
  const template =
    preferred ??
    available.find((candidate) => candidate.id === DEFAULT_TEMPLATE_ID) ??
    [...available].sort((left, right) => left.id.localeCompare(right.id))[0];
  if (!template)
    return {
      template: undefined,
      warning: 'No compatible web template is available. Add a template package to presets.yaml and run po sync.',
    };
  if (configured && !preferred)
    return { template, warning: `Configured template '${configured}' is unavailable; showing '${template.label}'.` };
  if (failed.length > 0)
    return { template, warning: 'A template could not render. A different available template is being shown.' };
  return { template, warning: undefined };
}

/**
 * A background's `web.backdrop` value: the `<pluginId>/<fillId>` of its `backdrop` fill. A cloud host's registry
 * prefixes plugin ids with its host id; config never carries that runtime prefix.
 */
export function backdropId(fill: { pluginId: string; id: string }): string {
  return `${splitHostId(fill.pluginId)?.localId ?? fill.pluginId}/${fill.id}`;
}

/**
 * The one background to show, never a stack: the configured fill, else Po's bamboo, else none; `none` shows
 * none. A configured fill that is not installed stays in config, since another workspace may still provide it.
 */
export function resolveBackdrop<Fill extends { pluginId: string; id: string }>(
  fills: readonly Fill[],
  configured: string | undefined,
): Fill | undefined {
  if (configured === NO_BACKDROP) return undefined;
  return (
    fills.find((fill) => backdropId(fill) === configured) ??
    fills.find((fill) => backdropId(fill) === DEFAULT_BACKDROP_ID)
  );
}
