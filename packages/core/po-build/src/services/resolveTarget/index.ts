import { MODEL_SURFACE } from '../../constants/contributions';
import {
  ACTION_FIELDS,
  MCP_FIELDS,
  NATIVE_ACTION_FIELDS,
  NATIVE_FIELDS,
  NOT_A_CONTRIBUTION,
  SERVER_FIELDS,
  SETTING_FIELDS,
  WEB_FIELDS,
} from '../../constants/contributions';
import { CONTRACT_SURFACE, NATIVE_PLATFORM } from '../../constants/layout';
import type { ExtensionEntry, ExtensionGraph, ExtensionNotice, ExtensionSide } from '../../types/extensionGraph';
import type { BuildTarget, FrontendTarget, ResolvedContribution, TargetResolution } from './type';

/** Nesting order, so roots compose outermost first. */
const SCOPE_DEPTH: Readonly<Record<string, number>> = { host: 0, workspace: 1, session: 2 };

/** Whether a host draws presentation: the cockpit and the native app do, the server and MCP hosts run logic. */
export function isFrontendTarget(target: BuildTarget): target is FrontendTarget {
  return target === 'web' || target === NATIVE_PLATFORM;
}

/** Which side a host reads. */
function drawsFrom(entry: ExtensionEntry, target: BuildTarget): boolean {
  return isFrontendTarget(target) ? entry.side === 'frontend' : entry.side === 'backend';
}

/**
 * Whether a file's platform suffix lets it reach a host.
 *
 * MCP and native take only files that name them: an unsuffixed backend file may
 * touch the whole server, and an unsuffixed frontend file may touch the DOM.
 * The server and the cockpit still accept an unsuffixed sibling as a fallback.
 */
function servesPlatform(entry: ExtensionEntry, target: BuildTarget): boolean {
  if (target === 'mcp' || target === NATIVE_PLATFORM) return entry.platform === target;
  return entry.platform === undefined || entry.platform === target;
}

const FIELDS_OF: Readonly<Record<BuildTarget, Readonly<Record<ExtensionSide, Readonly<Record<string, string>>>>>> = {
  server: { backend: SERVER_FIELDS, frontend: {} },
  web: { backend: {}, frontend: WEB_FIELDS },
  native: { backend: {}, frontend: NATIVE_FIELDS },
  mcp: { backend: MCP_FIELDS, frontend: {} },
};

/** Everything but the platform: two files sharing this are the same contribution. */
function logicalKey(entry: ExtensionEntry): string {
  const gates = entry.gates.map((gate) => `${gate.kind}:${gate.id}`).join('/');
  const route = entry.route
    .map((segment) => ('literal' in segment ? segment.literal : `[${segment.param.name}]`))
    .join('/');
  // The side is part of it, so a tool's logic and its cockpit renderer never
  // look like one contribution overriding the other.
  return [entry.side, entry.scope, gates, entry.surface ?? '', route, entry.name, entry.target ?? ''].join('|');
}

/** Resolves the field for a surface whose filename target picks between two shapes. */
function variantField(
  table: Readonly<Record<string, string>>,
  fallback: string,
  entryTarget: string | undefined,
): string {
  if (entryTarget === undefined) return fallback;
  return table[entryTarget] ?? fallback;
}

function fieldFor(entry: ExtensionEntry, target: BuildTarget): string | undefined {
  const surface = entry.surface;
  if (surface === undefined) return undefined;

  const declared = FIELDS_OF[target][entry.side][surface];
  if (declared === undefined || declared === NOT_A_CONTRIBUTION) return undefined;

  // A provider wraps the whole app; a theme and a language belong to the person: none has a narrower home.
  if (
    isFrontendTarget(target) &&
    (surface === 'provider' || surface === 'theme' || surface === 'locale') &&
    entry.scope !== 'host'
  )
    return undefined;
  if (isFrontendTarget(target) && surface === 'lifecycle' && entry.name !== 'start') return undefined;
  if (isFrontendTarget(target) && surface === 'setting') return variantField(SETTING_FIELDS, declared, entry.target);
  if (target === 'web' && surface === 'action') return variantField(ACTION_FIELDS, declared, entry.target);
  // No fallback shape: an unnamed or context action is reported, never routed.
  if (target === NATIVE_PLATFORM && surface === 'action') {
    return entry.target === undefined ? undefined : NATIVE_ACTION_FIELDS[entry.target];
  }
  return declared;
}

/**
 * Picks the winning file per logical contribution for one host.
 *
 * Metro and Expo semantics: a file naming this platform replaces a sibling
 * that names none, and a file naming none serves the server or the cockpit
 * when it has no more specific sibling. The scan reports the unnamed one, so
 * this is a fallback rather than a supported way to author. MCP and native
 * have no fallback at all: they read only the files that name them. Two files
 * naming the same platform for the same contribution is an authoring mistake,
 * so the first wins and the second becomes a notice rather than silently
 * disappearing.
 */
export function resolveTarget(graph: ExtensionGraph, target: BuildTarget): TargetResolution {
  const notices: ExtensionNotice[] = [];
  const escapeHatches: ExtensionEntry[] = [];
  const roots: ExtensionEntry[] = [];
  const models: ExtensionEntry[] = [];
  const contracts: ExtensionEntry[] = [];
  const winners = new Map<string, ExtensionEntry>();

  for (const entry of graph.entries) {
    if (!drawsFrom(entry, target)) continue;
    if (!servesPlatform(entry, target)) continue;
    if (entry.role === 'escape-hatch') {
      escapeHatches.push(entry);
      continue;
    }

    if (entry.role === 'root') {
      // Backend only. A root is constructed from a mount context, and the
      // cockpit has none: it builds its plugin definition as data and starts
      // it separately, so there is nothing for a frontend root to receive.
      if (entry.side === 'frontend') {
        notices.push({ path: entry.file, message: 'a scope root is a backend file; the cockpit has no mount context' });
        continue;
      }
      roots.push(entry);
      continue;
    }

    if (entry.surface === MODEL_SURFACE) {
      models.push(entry);
      continue;
    }
    if (entry.surface === CONTRACT_SURFACE) {
      // What a level provides is fixed for the package, so no mode can switch a contract off.
      if (entry.gates.length > 0) {
        notices.push({ path: entry.file, message: 'a contract belongs to its level and cannot sit under a gate' });
        continue;
      }
      contracts.push(entry);
      continue;
    }
    // The server entry carries no folder gate, so a gated server file would mount for every session.
    if (target === 'server' && entry.gates.length > 0) {
      const folders = entry.gates.map((gate) => `${gate.kind}/${gate.id}/`).join('');
      notices.push({
        path: entry.file,
        message: `the server mounts this for every session; ${folders} does not gate it`,
      });
    }
    const key = logicalKey(entry);
    const held = winners.get(key);
    if (held === undefined) {
      winners.set(key, entry);
      continue;
    }
    if (held.platform === entry.platform) {
      notices.push({ path: entry.file, message: `duplicates ${held.file} for ${target}; the first one wins` });
      continue;
    }
    // A platform file always beats the unsuffixed sibling it overrides.
    if (entry.platform !== undefined) winners.set(key, entry);
  }

  const contributions: ResolvedContribution[] = [];
  for (const entry of winners.values()) {
    const field = fieldFor(entry, target);
    if (field === undefined) {
      if (
        target === NATIVE_PLATFORM &&
        entry.surface !== undefined &&
        NATIVE_FIELDS[entry.surface] !== NOT_A_CONTRIBUTION
      ) {
        notices.push({
          path: entry.file,
          message: `${entry.surface}/${entry.name} is not supported by the native host`,
        });
      }
      continue;
    }
    contributions.push({ entry, field });
  }

  return {
    target,
    contributions,
    escapeHatches,
    roots: roots.sort((left, right) => SCOPE_DEPTH[left.scope] - SCOPE_DEPTH[right.scope]),
    models: models.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)),
    contracts: contracts.sort((left, right) => left.file.localeCompare(right.file)),
    notices,
  };
}
