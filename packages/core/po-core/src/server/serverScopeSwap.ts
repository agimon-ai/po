/**
 * How one package replacement swaps generations at a scope level.
 *
 * DESIGN PATTERNS:
 * - Two-phase by default: the candidate mounts beside the running generation (its bindings and surfaces stack
 *   over the previous ones of the same package) and the previous one retires only after the candidate is live,
 *   so no caller ever sees a gap, and a failed candidate leaves the running generation untouched.
 * - Stop-first is the one documented exception: an exclusive root that cannot run twice
 *   (`defineRoot({ exclusive: true })`), a forward migration, a trust downgrade, or the operator's `replace`
 *   switch. Legacy channel and migrating packages require bilateral overlap consent.
 *
 * AVOID:
 * - Naming packages here: exclusivity is declared by the package's own roots.
 */

import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoApiScope } from '../schemas/packageApi';
import type { PoServerInstallOptions } from '../types/server/serverScope';

export interface PoSwapPolicyInput {
  readonly level: PoApiScope;
  readonly plugin: PoEffectServerPlugin;
  /** The running build; undefined when nothing runs yet. */
  readonly previous: PoEffectServerPlugin | undefined;
  readonly swap: PoServerInstallOptions['swap'];
  /** The candidate adds migration contributions the running build lacked. */
  readonly forwardMigration: boolean;
  /** The running build was a verified storage import and the candidate is not. */
  readonly trustDowngrade: boolean;
  /** Either declaration includes migrations, even if none are new. */
  readonly hasMigrations?: boolean;
  /** The running generation registered a channel dynamically. */
  readonly previousRegisteredChannel?: boolean;
}

function rootHandoffModeAt(plugin: PoEffectServerPlugin, level: PoApiScope) {
  const roots = plugin[level]?.roots ?? [];
  if (roots.some((root) => root.exclusive === true || root.handoffMode === 'exclusive')) return 'exclusive';
  if (roots.length > 0 && roots.every((root) => root.handoffMode === 'overlap')) return 'overlap';
  return 'legacy-implicit';
}

/** Package roots only: elected host offers have their own handoff policy. */
export function resolvePackageSwapPolicy(input: PoSwapPolicyInput) {
  const { previous, plugin, level } = input;
  if (previous === undefined) return { stopFirst: false, reason: 'first_install' } as const;
  if (input.swap === 'replace') return { stopFirst: true, reason: 'replace_switch' } as const;
  if (input.forwardMigration) return { stopFirst: true, reason: 'forward_migration' } as const;
  if (input.trustDowngrade) return { stopFirst: true, reason: 'trust_downgrade' } as const;

  const outgoing = rootHandoffModeAt(previous, level);
  const incoming = rootHandoffModeAt(plugin, level);
  if (outgoing === 'exclusive' || incoming === 'exclusive') {
    return { stopFirst: true, reason: 'explicit_exclusive_root' } as const;
  }
  if (outgoing === 'overlap' && incoming === 'overlap') {
    return { stopFirst: false, reason: 'explicit_overlap' } as const;
  }
  if (
    input.hasMigrations ||
    input.previousRegisteredChannel ||
    previous[level]?.contributions.channels?.length ||
    plugin[level]?.contributions.channels?.length
  ) {
    return { stopFirst: true, reason: 'legacy_stateful_default_stop_first' } as const;
  }
  return { stopFirst: false, reason: 'default_two_phase_stateless' } as const;
}

export function stopsFirst(input: PoSwapPolicyInput): boolean {
  return resolvePackageSwapPolicy(input).stopFirst;
}
