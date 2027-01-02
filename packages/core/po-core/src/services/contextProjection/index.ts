import { TOKEN_ESTIMATOR } from '@agimon-ai/po-agent/tokenCount';
import { isRecord as isRecordValue } from '@agimon-ai/po-contract/json';
/** What admitted a package into the composition. */
export interface PackageAttribution {
  /** `preset` for a layer package, `domain` for a plugin a domain carries. */
  kind: 'preset' | 'domain';
  /** The preset name, or the domain name. */
  name: string;
  /** The layer the package was listed under; absent for a domain plugin. */
  layer?: string;
}

import type { ContextPromptStage } from '../../types/contextApi';
import { type CountTokens, type ToolCost, type ToolEntry, type ToolSource, tokensForTool } from '../toolInventory';

/**
 * What the session is carrying, and what carrying it costs.
 *
 * Grouped by the mode that admitted each package rather than by where the tool
 * came from, because a mode is the thing a reader can switch off. The mechanism
 * (extension, MCP server, plugin) orders rows inside a group instead, so the
 * expensive thing is still easy to find.
 *
 * Schemas never travel. Only names, kinds, owners and integer counts do, which
 * keeps the payload small enough to republish whenever the composition changes.
 */
export const CONTEXT_PROJECTION_VERSION = 1;

/** Journal entry the cockpit reads; mirrored by CONTEXT_ENTRY_TYPE in po-web. */
export const PO_CONTEXT_ENTRY_TYPE = 'po-context';

/** Only the host journals selections: a package writing one could forge what reopen restores, such as approvals. */
export function assertPackageEntryType(customType: string): void {
  if (customType === PO_CONTEXT_ENTRY_TYPE)
    throw new Error(`Only the Po host may write '${PO_CONTEXT_ENTRY_TYPE}' entries.`);
}

/** Session selection and transition journal identities, not transport channels. */
export const PO_CONFIG_ENTRY_TYPE = 'po:config:v1';
export const PO_CONFIG_TRANSITION_ENTRY_TYPE = 'po:transition:v1';

/** The tokenizer these counts came from, so a reader can judge them. */
export const CONTEXT_PROJECTION_ESTIMATOR = TOKEN_ESTIMATOR;

export type ContextGroupKind = 'preset' | 'mode' | 'domain' | 'shared' | 'core';
export type ContextItemSource = 'extension' | 'mcp' | 'plugin' | 'core';

/** Everything the runtime could not attribute lands here rather than vanishing. */
const CORE_GROUP = 'core';
/** Pi's own tools have no package; the runtime itself is the owner. */
const CORE_OWNER = 'pi';
const MCP_KEY_PREFIX = 'mcp:';

const KIND_ORDER: Record<ContextGroupKind, number> = { preset: 0, mode: 1, domain: 2, shared: 3, core: 4 };
const SOURCE_ORDER: Record<ContextItemSource, number> = { extension: 0, mcp: 1, plugin: 2, core: 3 };

export interface ContextItemProjection {
  readonly name: string;
  readonly itemKind: 'tool' | 'skill';
  readonly source: ContextItemSource;
  /** The package, server, or plugin that registered it. */
  readonly owner: string;
  readonly tokens: number;
  readonly active: boolean;
}

export interface ContextGroupProjection {
  readonly id: string;
  readonly label: string;
  readonly kind: ContextGroupKind;
  readonly items: readonly ContextItemProjection[];
  /** What the group costs now: active items only. */
  readonly tokens: number;
  /** What its gated items would add if switched on. */
  readonly inactiveTokens: number;
}

/**
 * What the assembled system prompt costs, and how complete the figure is.
 *
 * Kept out of `groups` on purpose. Every tool's prose and every skill's listing
 * already count inside the group subtotals, and those are slices of this same
 * text, so folding it into `totalTokens` would bill them twice.
 */
export interface ContextSystemPromptProjection {
  readonly tokens: number;
  readonly stage: ContextPromptStage;
}

export interface ContextProjection {
  readonly version: typeof CONTEXT_PROJECTION_VERSION;
  readonly revision: number;
  /** Selection snapshot used to build this projection, replayable after reconnect. */
  readonly selection: {
    readonly preset: string;
    readonly domains: readonly string[];
    readonly profile?: string;
    /** Requested profile when none is active; null records an explicit None pick. */
    readonly requestedProfile?: string | null;
    /** Feature-owned activation sets, such as modes and approved plugins. */
    readonly state?: Readonly<Record<string, readonly string[]>>;
  };
  readonly groups: readonly ContextGroupProjection[];
  readonly totalTokens: number;
  readonly inactiveTokens: number;
  readonly systemPrompt?: ContextSystemPromptProjection;
  /**
   * Prompt text plus active tool schemas: what one request carries before any
   * messages. The schemas travel beside the prompt, so this is the one figure
   * that counts nothing twice. Absent while there is no prompt.
   */
  readonly requestTokens?: number;
  readonly estimator: typeof CONTEXT_PROJECTION_ESTIMATOR;
}

export interface ContextConditionalAttribution {
  readonly kind: 'mode' | 'domain' | 'shared';
  readonly name: string;
  readonly label?: string;
}

export interface ContextToolInventory extends ToolEntry {
  /** A contribution-level gate is more specific than its package's preset owner. */
  readonly contextAttribution?: ContextConditionalAttribution;
}

export interface ContextToolSource extends Omit<ToolSource, 'tools'> {
  readonly tools: readonly ContextToolInventory[];
}

/** Skill fields needed to project cost and serve detail. Virtual resources may not have a filesystem path. */
export interface ContextSkillInventory {
  readonly name: string;
  readonly description: string;
  readonly group: 'extensions' | 'help' | 'plugins' | 'default';
  readonly owner: string;
  readonly modelInvocable: boolean;
  readonly promptTokens?: number;
  readonly filePath?: string;
  /** The skill's instructions, when the host holds them; read only when a reader opens the row. */
  readonly body?: string;
  readonly contextAttribution?: ContextConditionalAttribution;
}

export interface ContextProjectionInput {
  readonly revision: number;
  readonly preset: string;
  readonly profile?: string;
  readonly requestedProfile?: string | null;
  readonly state?: Readonly<Record<string, readonly string[]>>;
  /** Additional groups supplied by the composition owner, in display order. */
  readonly groups: readonly { readonly id: string; readonly label: string; readonly kind: ContextGroupKind }[];
  /** Domains the composition resolved under, whether or not they carried a plugin. */
  readonly domains: readonly string[];
  readonly sources: readonly ContextToolSource[];
  readonly skills: readonly ContextSkillInventory[];
  /**
   * Owner identifier to the mode that admitted it.
   *
   * Keys are package names for extensions and layer packages, and plugin or
   * server names for anything a domain carries. The caller owns this join
   * because only it knows how a given deployment resolved its plugins.
   */
  readonly attribution: Readonly<Record<string, PackageAttribution>>;
  readonly countTokens: CountTokens;
  readonly toolCosts?: ReadonlyMap<ToolEntry, ToolCost>;
  /** Absent until the session has a prompt to report. */
  readonly systemPrompt?: ContextSystemPromptProjection;
}

/** Reads only replayable selection fields from a context projection record. */
export function readProjectedSelection(data: unknown): ContextProjection['selection'] | undefined {
  if (typeof data !== 'object' || data === null || Array.isArray(data) || !('selection' in data)) return undefined;
  const selection = data.selection;
  if (typeof selection !== 'object' || selection === null || Array.isArray(selection)) return undefined;
  if (!('preset' in selection) || typeof selection.preset !== 'string') return undefined;
  if (
    !('domains' in selection) ||
    !Array.isArray(selection.domains) ||
    !selection.domains.every((domain) => typeof domain === 'string')
  )
    return undefined;
  const profile = 'profile' in selection ? selection.profile : undefined;
  if (profile !== undefined && typeof profile !== 'string') return undefined;
  const requestedProfile = 'requestedProfile' in selection ? selection.requestedProfile : undefined;
  const state = 'state' in selection ? readState(selection.state) : undefined;
  return {
    preset: selection.preset,
    domains: [...selection.domains],
    profile,
    ...(typeof requestedProfile === 'string' || requestedProfile === null ? { requestedProfile } : {}),
    ...(state === undefined ? {} : { state }),
  };
}

/** A saved state map with only string-list values; anything else is dropped rather than restored. */
function readState(value: unknown): Record<string, string[]> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, values]) =>
      Array.isArray(values) && values.every((item) => typeof item === 'string') ? [[key, [...values]]] : [],
    ),
  );
}

/** The notice for a session whose saved selection predates the preset and mode rename. */
export const RETIRED_SESSION_NOTICE =
  'This session was saved by an older Po. Its preset and modes were not restored. Choose them again with /preset and /mode.';

/**
 * Whether the newest saved selection was written before the rename, so it could not be restored.
 * The host journals a selection for every session, so this one entry is the only trigger; old saved
 * modes are lost with it. Pure over journal entries: the caller decides how to tell the person.
 */
export function findRetiredSessionEntries(entries: readonly unknown[]): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecordValue(entry) || entry.type !== 'custom' || entry.customType !== PO_CONTEXT_ENTRY_TYPE) continue;
    if (readProjectedSelection(entry.data) !== undefined) return false;
    const selection = isRecordValue(entry.data) ? entry.data.selection : undefined;
    return isRecordValue(selection) && Object.hasOwn(selection, 'majorMode'); // retired-name
  }
  return false;
}

interface Bucket {
  kind: ContextGroupKind;
  label: string;
  items: ContextItemProjection[];
}

function skillSource(group: ContextSkillInventory['group']): ContextItemSource {
  if (group === 'plugins') return 'plugin';
  if (group === 'extensions') return 'extension';
  return 'core';
}

function byRow(left: ContextItemProjection, right: ContextItemProjection): number {
  return SOURCE_ORDER[left.source] - SOURCE_ORDER[right.source] || left.name.localeCompare(right.name);
}

export function projectContext(input: ContextProjectionInput): ContextProjection {
  const buckets = new Map<string, Bucket>();

  // Declared before anything is placed, so a mode with nothing attributed to it
  // still appears. An empty group is a fact worth showing: it says the mode is
  // on and cheap, not that the runtime forgot about it.
  const declare = (id: string, label: string, kind: ContextGroupKind): void => {
    if (!buckets.has(id)) buckets.set(id, { kind, label, items: [] });
  };
  if (input.preset) declare(input.preset, input.preset, 'preset');
  for (const group of input.groups) declare(group.id, group.label, group.kind);
  // A domain that contributed no plugin is still part of what the session is
  // running under, and a reader comparing the panel against the footer would
  // otherwise read its absence as the panel being out of date.
  for (const domain of input.domains) declare(domain, domain, 'domain');

  const place = (owner: string, item: ContextItemProjection, conditional?: ContextConditionalAttribution): void => {
    const attributed = conditional ?? input.attribution[owner];
    const id = attributed?.name ?? CORE_GROUP;
    const kind = attributed?.kind ?? 'core';
    declare(id, attributed && 'label' in attributed ? (attributed.label ?? id) : id, kind);
    buckets.get(id)?.items.push(item);
  };

  let activeSchemaTokens = 0;
  for (const source of input.sources) {
    // An extension is owned by its package, an MCP tool by the server that
    // advertised it. `label` is display text like `scaffold · mcp`, so the
    // identifier comes from the key instead: an owner is joined on, not read.
    const owner =
      source.kind === 'extension'
        ? (source.packageName ?? source.key)
        : source.kind === 'mcp'
          ? source.key.slice(MCP_KEY_PREFIX.length)
          : CORE_OWNER;
    for (const tool of source.tools) {
      const cost = input.toolCosts?.get(tool) ?? tokensForTool(tool, input.countTokens);
      if (tool.active) activeSchemaTokens += cost.schemaTokens;
      const item: ContextItemProjection = {
        name: tool.name,
        itemKind: 'tool',
        source: source.kind === 'core' ? 'core' : source.kind,
        owner,
        tokens: cost.totalTokens,
        active: tool.active,
      };
      if (source.kind === 'core') {
        declare(CORE_GROUP, CORE_GROUP, 'core');
        buckets.get(CORE_GROUP)?.items.push(item);
      } else {
        place(owner, item, tool.contextAttribution);
      }
    }
  }

  for (const skill of input.skills) {
    place(
      skill.owner,
      {
        name: skill.name,
        itemKind: 'skill',
        source: skillSource(skill.group),
        owner: skill.owner,
        tokens: skill.promptTokens ?? 0,
        // A skill is always offered to the model; there is no inactive state for
        // it the way there is for a tool Pi has filtered out.
        active: true,
      },
      skill.contextAttribution,
    );
  }

  const groups: ContextGroupProjection[] = [...buckets.entries()]
    .map(([id, bucket]) => {
      const items = [...bucket.items].sort(byRow);
      // Only what is actually sent counts. Pi builds the prompt from its
      // active tools, so a gated one costs nothing until it is switched on,
      // and folding it into the total would overstate the bill by a third.
      return {
        id,
        label: bucket.label,
        kind: bucket.kind,
        items,
        tokens: items.reduce((total, item) => total + (item.active ? item.tokens : 0), 0),
        inactiveTokens: items.reduce((total, item) => total + (item.active ? 0 : item.tokens), 0),
      };
    })
    .sort((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind] || left.label.localeCompare(right.label));

  return {
    version: CONTEXT_PROJECTION_VERSION,
    revision: input.revision,
    selection: {
      preset: input.preset,
      domains: [...input.domains],
      ...(input.profile === undefined ? {} : { profile: input.profile }),
      ...(input.requestedProfile === undefined ? {} : { requestedProfile: input.requestedProfile }),
      ...(input.state === undefined ? {} : { state: structuredClone(input.state) }),
    },
    groups,
    totalTokens: groups.reduce((total, group) => total + group.tokens, 0),
    inactiveTokens: groups.reduce((total, group) => total + group.inactiveTokens, 0),
    ...(input.systemPrompt === undefined
      ? {}
      : { systemPrompt: input.systemPrompt, requestTokens: input.systemPrompt.tokens + activeSchemaTokens }),
    estimator: CONTEXT_PROJECTION_ESTIMATOR,
  };
}
