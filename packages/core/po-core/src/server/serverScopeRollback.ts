/**
 * Rollback decisions for one package install: which build may mount below its ancestors, how a replaced
 * package's previous build is mounted again, and how a failed install is reported. A failure stays with its
 * package; only a required package that ends with no live build fails the whole install.
 */

import { PluginMountError } from '../dataTypes/effectErrors';
import { type PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoApiScope } from '../schemas/packageApi';
import type { PoServerBundleEntry } from '../schemas/serverBundle';
import type { PoServerInstallOptions } from '../types/server/serverScope';
import { findAncestorBuildConflict, type HeldLevel } from './pluginMount';
import { reloadIdentityOf } from './serverPackages';
import { buildSource, buildOf, type AncestorBuildOwner, type AncestorOwnership } from './serverScopeShare';
import { asError, describe, type Generation, type InstalledPackage } from './serverScopeSupport';

const WAITING_FOR_DEPENDENCY = 'previous build is waiting for a missing dependency';

export interface BuildSelection<TScope> {
  readonly plugin: PoEffectServerPlugin;
  readonly selectedFrom?: TScope;
  readonly requestedDeclaration?: PoServerBundleEntry;
  readonly selectedDeclaration?: PoServerBundleEntry;
  readonly conflict?: AncestorBuildOwner<HeldLevel>;
}

export interface BuildSelectionInput<TScope> {
  readonly plugin: PoEffectServerPlugin;
  readonly declaration?: PoServerBundleEntry | undefined;
  readonly previous: InstalledPackage | undefined;
  readonly level: PoApiScope;
  readonly ownership: (plugin: PoEffectServerPlugin) => AncestorOwnership<HeldLevel>;
  /** Ancestor scopes nearest first, each with the entry it installed under this package's name. */
  readonly ancestors: readonly {
    readonly scope: TScope;
    readonly entry: InstalledPackage | undefined;
  }[];
}

/**
 * A package waiting for dependencies has no running generation to protect. Like a new package,
 * it may borrow a compatible ancestor build. A live replacement must report the conflict instead.
 */
export function selectCompatibleBuild<TScope>(input: BuildSelectionInput<TScope>): BuildSelection<TScope> {
  const { plugin, previous, level, ownership } = input;
  if (previous?.plugin === plugin && previous.generation !== undefined) return { plugin };
  const conflict = findAncestorBuildConflict(plugin, level, ownership(plugin));
  if (conflict === undefined) return { plugin };
  if (previous?.generation === undefined) {
    for (const { scope, entry } of input.ancestors) {
      if (entry !== undefined && findAncestorBuildConflict(entry.plugin, level, ownership(entry.plugin)) === undefined)
        return {
          plugin: entry.plugin,
          selectedFrom: scope,
          ...(input.declaration && { requestedDeclaration: input.declaration }),
          ...(entry.declaration === undefined ? {} : { selectedDeclaration: entry.declaration }),
        };
    }
  }
  buildSource(input.declaration)?.record({ outcome: 'conflict', ancestorBuild: conflict.build });
  return { plugin, conflict };
}

// Only recent build pairs suppress notices. Never retain module exports for repeat accounting.
const repeats = new Map<string, number>();
/** The notice for a scope that mounts an ancestor's build of `name` instead of the requested one. */
export function borrowedBuild(
  entry: BuildSelection<unknown> & { name: string; requestedPlugin: PoEffectServerPlugin },
  label: PoApiScope,
  from: PoApiScope,
  notice: (message: string) => void,
): void {
  const { name, plugin, requestedPlugin: requested } = entry;
  const current = buildSource(entry.requestedDeclaration);
  const other = buildSource(entry.selectedDeclaration)?.source;
  const ancestorBuild = buildOf(plugin);
  const requestedBuild = buildOf(requested);
  const key = JSON.stringify([
    name,
    ancestorBuild,
    reloadIdentityOf(entry.selectedDeclaration),
    requestedBuild,
    reloadIdentityOf(entry.requestedDeclaration),
    current?.source.rootFingerprint,
  ]);
  const repeatCount = repeats.get(key) ?? 0;
  repeats.delete(key);
  repeats.set(key, repeatCount + 1);
  if (repeats.size > 256) repeats.delete(repeats.keys().next().value!);
  current?.record({
    outcome: 'borrowed',
    ancestorBuild,
    repeatCount,
    ...(other && {
      ancestorRoot: other.rootFingerprint,
      ancestorUrl: other.urlFingerprint,
      ancestorGeneration: other.watchGeneration,
    }),
    ...(other?.snapshot && { ancestorSnapshot: other.snapshot }),
    ...(other?.contentHash && { ancestorContentHash: other.contentHash }),
  });
  if (repeatCount > 0) return;
  const root = current?.source.rootFingerprint;
  const attribution = root && /^[a-f0-9]{32}$/.test(root) ? ' Root: ' + root + '.' : '';
  const packageName = /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) ? name : '<invalid>';
  notice(`${label} uses ${ancestorBuild} of '${packageName}' from ${from} instead of ${requestedBuild}.${attribution}`);
}

/** The tagged error for a build refused before anything was torn down. */
export function preflightConflict(
  name: string,
  level: PoApiScope,
  plugin: PoEffectServerPlugin,
  conflict: AncestorBuildOwner<HeldLevel>,
): PluginMountError {
  return new PluginMountError({
    pluginId: name,
    scope: level,
    phase: 'preflight',
    cause: new Error(
      `cannot mount ${buildOf(plugin)} of '${name}' at ${level} while ${conflict.ancestor.label} runs ${conflict.build}`,
    ),
  });
}

/** What a package refused at preflight keeps running, and what its notice adds. */
export function keptAfterPreflight(previous: InstalledPackage | undefined): [PackageFailureInput['previous'], string] {
  if (previous === undefined) return ['none', ''];
  if (previous.generation !== undefined) return ['restored', '; its previous build remains active.'];
  return ['waiting', '; its previous build is still waiting for a missing dependency.'];
}

export type RestoreResult = { readonly restored: true } | { readonly restored: false; readonly rollbackError: unknown };

/** Mounts a replaced package's previous build again after its new build failed; restored only when live. */
export async function restorePrevious(input: {
  readonly name: string;
  readonly level: PoApiScope;
  readonly message: string;
  readonly notice: (message: string) => void;
  readonly mount: () => Promise<Generation | undefined>;
  readonly keep: (generation: Generation | undefined) => void;
}): Promise<RestoreResult> {
  const { name, level, message, notice } = input;
  try {
    const generation = await input.mount();
    input.keep(generation);
    if (generation !== undefined) {
      notice(`${message}; its previous build is restored.`);
      return { restored: true };
    }
    const rollbackError = new PluginMountError({
      pluginId: name,
      scope: level,
      phase: 'restore',
      cause: new Error(WAITING_FOR_DEPENDENCY),
    });
    notice(`${message}; its previous build could not be restored (${describe(rollbackError)}).`);
    return { restored: false, rollbackError };
  } catch (rollbackError) {
    notice(`${message}; its previous build could not be restored (${describe(rollbackError)}).`);
    return { restored: false, rollbackError };
  }
}

export interface PackageFailureInput {
  readonly name: string;
  readonly error: unknown;
  /** Whether this install must fail when the package is left with no live build. */
  readonly required: boolean;
  readonly options: PoServerInstallOptions;
  readonly notice: (message: string) => void;
  /** What runs now: the previous build, nothing, or a previous build that could not come back. */
  readonly previous: 'restored' | 'none' | 'waiting' | { readonly rollbackError: unknown };
  /** Appended to the install message when the failure is noticed; omitted when the caller already said it. */
  readonly noticeSuffix?: string;
}

/** Reports one failed install to the host, and throws only when a required package is left with no live build. */
export function reportPackageFailure(input: PackageFailureInput): void {
  const { name, error, options, previous } = input;
  const reason = describe(error);
  const message = `server package '${name}' did not install (${reason})`;
  if (previous === 'restored' || previous === 'none') {
    options.onPackageFailed?.({ packageName: name, reason, previous });
    if (previous === 'none' && input.required) throw new Error(message, { cause: error });
  } else {
    const rollbackError = previous === 'waiting' ? undefined : previous.rollbackError;
    const rollbackReason = rollbackError === undefined ? WAITING_FOR_DEPENDENCY : describe(rollbackError);
    options.onPackageFailed?.({
      packageName: name,
      reason,
      previous: 'lost',
      rollbackReason,
    });
    if (input.required) {
      throw new Error(`${message}; its previous build could not be restored (${rollbackReason})`, {
        cause:
          rollbackError === undefined
            ? error
            : new AggregateError(
                [asError(error), asError(rollbackError)],
                `server package '${name}' failed to install and failed to restore`,
              ),
      });
    }
  }
  if (input.noticeSuffix !== undefined) input.notice(`${message}${input.noticeSuffix}`);
}
