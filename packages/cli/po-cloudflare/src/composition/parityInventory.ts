import { CLOUD_PARITY_LEDGER } from './parityPolicy.ts';

export const CLOUD_MODES = ['bearer', 'signed-in', 'hosted'] as const;
export type CloudMode = (typeof CLOUD_MODES)[number];

// Explicitly reviewed packages outside the ordered preset policy. A new manifest
// must not inherit a classification from its directory or its package prefix.
const groups = {
  hardware: ['ios'],
  pending: ['video-editor', 'remote', 'pi-extension'],
  host: ['host-node', 'db-postgres', 'mcp-proxy', 'claude-bridge', 'antigravity-bridge', 'identity', 'deploy'],
  tooling: [
    'cloudflare-kit',
    'runtime-bundle',
    'style-system-tooling',
    'logsink',
    'browse-tool',
    'expo-signing',
    'build',
  ],
  client: ['web', 'native', 'web-dashboard', 'web-components', 'native-dashboard', 'native-components', 'theme'],
  library: [
    'registry-client',
    'web-security',
    'transport',
    'session',
    'reconcile',
    'provider',
    'persist',
    'db-sqlite',
    'di',
    'mesh',
    'core',
    'contract',
    'agent',
    'sparo',
    'hashline',
  ],
  worker: ['cloudflare'],
  binary: ['rmux', 'rtk'].flatMap((tool) =>
    ['linux', 'darwin'].flatMap((os) => ['arm64', 'x64'].map((arch) => 'runner-' + tool + '-' + os + '-' + arch)),
  ),
};

const supplemental = [
  ...Object.entries(groups).flatMap(([role, names]) =>
    names.map((name) => ({ packageName: '@agimon-ai/po-' + name, role })),
  ),
  ...['po', 'po-cli', 'po-registry'].map((name) => ({ packageName: '@agimon-ai/' + name, role: 'host' })),
  ...['web', 'extension', 'core', 'cli'].map((name) => ({
    packageName: '@agimon-ai/vibe-lint-plugin-po-' + name,
    role: 'tooling',
  })),
];

// Required adapter tier, not a blanket restriction on native features. For
// example, remote HTTP MCP remains native; only its stdio bridge needs tier 2.
function adapterTier(packageName: string, role: string) {
  if (role === 'hardware') return null;
  if (
    role === 'binary' ||
    ['git', 'runner', 'workflow', 'mcp', 'remote'].some((name) => packageName === '@agimon-ai/po-' + name)
  )
    return 2;
  if (
    ['lint', 'sandbox', 'style-system', 'video-editor', 'pi-extension'].some(
      (name) => packageName === '@agimon-ai/po-' + name,
    )
  )
    return 3;
  return 1;
}

// Full build, not a reduced selection. Present means projected plugin, mounted
// means a server registration, not admission for any particular tenant. Shared
// scope tests alone cannot verify any deployment mode. No production rollout is inferred.
export function cloudParityInventory(mode: CloudMode) {
  const modeTest =
    mode === 'hosted' ? 'compositionManifest.test.ts' : mode === 'bearer' ? 'selfHost.test.ts' : 'cloud.test.ts';
  return [
    ...CLOUD_PARITY_LEDGER.map((entry) => {
      const { packageName, target, bindings, acceptance } = entry;
      const role =
        target !== 'excluded' ? target : packageName === '@agimon-ai/po-computer-use' ? 'hardware' : 'pending';
      return {
        packageName,
        role,
        mode,
        tier: adapterTier(packageName, role),
        bindings,
        tests: [acceptance, modeTest],
        present: target !== 'excluded',
        mounted: target === 'server',
        verified: false,
        productionEnabled: false,
      };
    }),
    ...supplemental.map(({ packageName, role }) => ({
      packageName,
      role,
      mode,
      tier: adapterTier(packageName, role),
      bindings: [],
      tests: ['presetParity.test.ts', modeTest],
      present: false,
      mounted: false,
      verified: false,
      productionEnabled: false,
    })),
  ];
}
