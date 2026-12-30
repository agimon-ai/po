import { defaultEdgeLogger } from './edgeLogger';
import { CLOUD_PARITY_LEDGER } from './parityPolicy';

export const UNSEEDED_GENERATION = 'unseeded';
// Freeze pre-policy network membership. Future catalog additions require their own admission.
const NETWORK_DEFAULTS = new Set(
  [
    'browse',
    'calendar',
    'spreadsheet',
    'team',
    'workflow',
    'task',
    'routine',
    'web-search',
    'lang-vi',
    'lang-zh',
    'backdrop-bamboo',
    'template-advanced',
    'template-desktop',
    'template-elegant',
  ].map((name) => '@agimon-ai/po-' + name),
);
const PRESENTATION = new Set(['@agimon-ai/po-lang-vi', '@agimon-ai/po-lang-zh', '@agimon-ai/po-backdrop-bamboo']);
// Subagents have neither a Calendar workspace nor their parent's task store.
const PARENT_ONLY: ReadonlySet<string> = new Set(
  CLOUD_PARITY_LEDGER.filter((entry) => entry.target === 'server' && !entry.subagent).map((entry) => entry.packageName),
);

export function sessionPackageAllowed(packageName: string, inactive: ReadonlySet<string>, subagent: boolean): boolean {
  return !inactive.has(packageName) && !(subagent && PARENT_ONLY.has(packageName));
}

export interface PluginAdmission {
  policyVersion: 2;
  configGeneration: string;
  admitted: string[];
  exclusions: string[];
  presentation: string[];
  legacyCompatibility: boolean;
}

export function admissionSnapshot(
  optional: readonly string[],
  active: ReadonlySet<string>,
  configGeneration: string,
  bundled: boolean,
  legacyCompatibility: boolean,
): PluginAdmission {
  const presentation = optional.filter((name) => bundled && PRESENTATION.has(name));
  return {
    policyVersion: 2,
    configGeneration,
    admitted: optional.filter((name) => active.has(name)),
    exclusions: optional.filter((name) => !active.has(name) && !presentation.includes(name)),
    presentation,
    legacyCompatibility,
  };
}

/** The session's own compiled catalog bounds both the policy and diagnostics, even across Worker upgrades. */
export async function sessionAdmission(
  optional: readonly string[],
  read: () => Promise<PluginAdmission>,
  network: boolean,
  enforce: boolean,
  subagent: boolean,
) {
  try {
    const snapshot = await read();
    if (
      snapshot.policyVersion !== 2 ||
      !snapshot.configGeneration ||
      !Array.isArray(snapshot.exclusions) ||
      !Array.isArray(snapshot.admitted)
    )
      throw new Error('Owner policy unavailable');
    const admitted = new Set([...snapshot.admitted, ...snapshot.presentation.filter((name) => PRESENTATION.has(name))]);
    const excluded = new Set(snapshot.exclusions);
    // Without a preset file the owner computed omissions, not saved exclusions.
    const unseeded = network && snapshot.configGeneration === UNSEEDED_GENERATION;
    const proposed = new Set(
      optional.filter((name) => (unseeded ? !NETWORK_DEFAULTS.has(name) : excluded.has(name) || !admitted.has(name))),
    );
    const legacy = new Set(network ? [] : optional.filter((name) => excluded.has(name)));
    // New opt-in packages have no legacy entitlement, even in shadow mode.
    for (const name of proposed) if (!NETWORK_DEFAULTS.has(name)) legacy.add(name);
    const drops = [...proposed].filter((name) => sessionPackageAllowed(name, legacy, subagent));
    if (drops.length)
      defaultEdgeLogger.warn(
        JSON.stringify({
          event: 'session.plugin-admission.delta',
          policyVersion: snapshot.policyVersion,
          configGeneration: snapshot.configGeneration,
          legacyCompatibility: snapshot.legacyCompatibility,
          enforce,
          drops,
        }),
      );
    return { inactive: enforce ? proposed : legacy, unavailable: false };
  } catch (error) {
    const reason = error instanceof Error ? error.name : typeof error;
    defaultEdgeLogger.warn(JSON.stringify({ event: 'session.plugin-admission.unavailable', enforce, network, reason }));
    // Shadow reads must not turn a network owner outage into a change in existing access.
    return {
      inactive: new Set(network && !enforce ? optional.filter((name) => !NETWORK_DEFAULTS.has(name)) : optional),
      unavailable: true,
    };
  }
}
