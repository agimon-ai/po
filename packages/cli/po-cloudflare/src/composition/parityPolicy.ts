import type { PoApiScope } from '@agimon-ai/po-core/packageApi';

type Delivery =
  | 'native'
  | 'web-only'
  | 'conditional'
  | 'worker-port'
  | 'hybrid-isolated'
  | 'cloud-provider'
  | 'host-only';
interface Policy {
  layer: string | null;
  delivery: Delivery;
  ownerHost: boolean;
  contracts: readonly string[];
  bindings: readonly string[];
  flags: readonly string[];
  oauthScopes: readonly string[];
  /** Package eligibility only. Borrowed tools and capability bindings remain independently restricted. */
  subagent: boolean;
  rollout: 'always' | 'initial' | 'selectable' | 'excluded';
  exception: string | null;
  acceptance: string;
  dependencies: readonly string[];
}

const session = ['session'] as const;
const globalSession = ['host', 'session'] as const;
const workspaceSession = ['host', 'workspace', 'session'] as const;
const connectors = {
  contracts: ['po/codex-backend', 'po/provider-capabilities'],
  oauthScopes: ['api.connectors.read', 'api.connectors.invoke'],
};

// Only Cloud-specific prerequisites belong here. Plugin injection declarations remain authoritative.
function entry<Name extends string, Target extends 'server' | 'web' | 'excluded'>(
  name: Name,
  target: Target,
  profile: 'both' | 'distribution' | 'cloud',
  scopes: readonly PoApiScope[],
  options: Partial<Policy> = {},
) {
  const policy: Policy = {
    layer: null,
    delivery: target === 'web' ? 'web-only' : 'native',
    ownerHost: false,
    contracts: [],
    bindings: [],
    flags: [],
    oauthScopes: [],
    subagent: target === 'server',
    rollout: target === 'excluded' ? 'excluded' : options.layer ? 'selectable' : 'always',
    exception: null,
    acceptance:
      target === 'excluded'
        ? 'presetParity.test.ts'
        : profile === 'both'
          ? 'copilotRuntime.test.ts'
          : 'dependencies.test.ts',
    dependencies: [],
    ...options,
  };
  return { packageName: `@agimon-ai/po-${name}` as const, target, profile, scopes, ...policy };
}

/** Order is observable by the server loader, prompt bundler and web shell. */
export const CLOUD_PARITY_LEDGER = [
  entry('approval', 'server', 'cloud', globalSession),
  entry('artifact', 'server', 'cloud', session, { ownerHost: true }),
  entry('audit-trail', 'server', 'cloud', session, { acceptance: 'auditTrailParity.test.ts' }),
  entry('autocompact', 'server', 'cloud', session, { acceptance: 'copilotRuntime.test.ts' }),
  entry('autostop', 'server', 'cloud', session),
  entry('blocker', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('browse', 'server', 'both', session, {
    layer: 'browser',
    ownerHost: true,
    rollout: 'initial',
    delivery: 'conditional',
    flags: ['PO_CLOUD_WEB'],
    bindings: ['BROWSER'],
    contracts: ['po/browser'],
  }),
  entry('cache', 'server', 'cloud', session),
  entry('calendar', 'server', 'both', globalSession, {
    layer: 'calendar',
    ownerHost: true,
    rollout: 'initial',
    subagent: false,
  }),
  entry('codemode', 'server', 'both', globalSession, { acceptance: 'cloudScopeMounts.test.ts' }),
  entry('config', 'server', 'cloud', session, { ownerHost: true }),
  entry('db', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('domain', 'server', 'cloud', session, { ownerHost: true }),
  entry('environment', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('edit', 'server', 'both', session),
  entry('file-edit', 'server', 'both', globalSession),
  entry('scaffold', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('intelligence', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('grep', 'server', 'both', session),
  entry('home', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('lang', 'server', 'cloud', globalSession),
  entry('lang-vi', 'server', 'distribution', globalSession, { layer: 'lang' }),
  entry('lang-zh', 'server', 'distribution', globalSession, { layer: 'lang' }),
  entry('log', 'server', 'both', globalSession, { ownerHost: true }),
  entry('preset', 'server', 'cloud', session),
  entry('mcp', 'server', 'both', session, {
    ownerHost: true,
    exception: 'Remote servers only; Workers cannot launch stdio processes.',
  }),
  entry('mode', 'server', 'cloud', session),
  entry('notification', 'server', 'cloud', session),
  entry('profile', 'server', 'cloud', globalSession, { ownerHost: true }),
  entry('prompt', 'server', 'both', globalSession),
  entry('read', 'server', 'both', session),
  entry('runner', 'server', 'both', globalSession, {
    subagent: false,
    delivery: 'conditional',
    flags: ['PO_CLOUD_COMPUTER'],
    bindings: ['container'],
  }),
  entry('network', 'server', 'cloud', session, {
    flags: ['PO_MESH_CALLER_FILTERED_DISCOVERY', 'PO_MESH_SAME_OWNER_EXECUTION'],
  }),
  entry('session-mcp', 'server', 'cloud', session),
  entry('federation', 'server', 'cloud', session, {
    flags: ['PO_MESH_SEALED_RELAY_RPC', 'PO_MESH_CROSS_PERSON_CHAT'],
  }),
  entry('skill', 'server', 'cloud', session),
  entry('space', 'server', 'both', globalSession, { ownerHost: true }),
  entry('spreadsheet', 'server', 'distribution', session, {
    layer: 'spreadsheet',
    rollout: 'initial',
    bindings: ['PO_SPREADSHEETS'],
  }),
  entry('task', 'server', 'both', globalSession, { layer: 'task', subagent: false }),
  entry('review', 'server', 'cloud', session, { acceptance: 'routineReview.test.ts' }),
  entry('routine', 'server', 'both', session, {
    layer: 'task',
    subagent: false,
    contracts: ['po/task', 'po/review'],
    dependencies: ['@agimon-ai/po-review'],
    acceptance: 'routineReview.test.ts',
  }),
  entry('team', 'server', 'both', workspaceSession, {
    layer: 'team',
    ownerHost: true,
    rollout: 'initial',
    acceptance: 'cloudScopeMounts.test.ts',
  }),
  entry('ui', 'server', 'cloud', session),
  entry('builtin-tools', 'server', 'cloud', session),
  entry('vault', 'server', 'cloud', session),
  entry('help', 'server', 'both', workspaceSession, { acceptance: 'cloudScopeMounts.test.ts' }),
  entry('goal', 'server', 'both', session),
  entry('plan', 'server', 'both', globalSession, { ownerHost: true, acceptance: 'cloudScopeMounts.test.ts' }),
  entry('author', 'server', 'cloud', session),
  entry('infinite-canvas', 'server', 'cloud', session),
  entry('voice', 'server', 'both', globalSession, {
    delivery: 'conditional',
    flags: ['PO_CLOUD_VOICE'],
    bindings: ['AI'],
  }),
  entry('wake', 'server', 'cloud', globalSession, { subagent: false }),
  entry('workflow', 'server', 'distribution', globalSession, { layer: 'workflow', rollout: 'initial' }),
  entry('web-search', 'server', 'both', session, {
    layer: 'web-search',
    ...connectors,
    acceptance: 'cloudFeatureAuth.test.ts',
  }),
  entry('backdrop-bamboo', 'web', 'both', [], { layer: 'template' }),
  entry('template-3d', 'web', 'cloud', [], { layer: 'template-3d' }),
  entry('template-advanced', 'web', 'both', [], { layer: 'template' }),
  entry('template-desktop', 'web', 'both', [], { layer: 'template' }),
  entry('template-elegant', 'web', 'both', [], { layer: 'template' }),
  entry('model-guidance', 'server', 'both', session, {
    layer: 'model-guidance',
    delivery: 'conditional',
    flags: ['PO_MODEL_GUIDANCE'],
    bindings: ['po/model-guidance-trust'],
    acceptance: 'modelGuidanceRuntime.test.ts',
  }),
  entry('user-feedback', 'server', 'both', globalSession, {
    layer: 'ask-user',
    delivery: 'conditional',
    subagent: false,
    flags: ['PO_NATIVE_FEEDBACK'],
    bindings: ['po/sqlite'],
    acceptance: 'nativeFeedback.test.ts',
  }),
  entry('image-gen', 'server', 'both', session, {
    layer: 'image-gen',
    delivery: 'worker-port',
    ...connectors,
    subagent: false,
    flags: ['PO_CLOUD_IMAGES'],
    acceptance: 'imageGenerationRuntime.test.ts',
  }),
  entry('style-system', 'server', 'both', session, {
    layer: 'design',
    delivery: 'hybrid-isolated',
    subagent: false,
    flags: ['PO_CLOUD_DESIGN'],
    acceptance: 'portableDesignRuntime.test.ts',
  }),
  entry('lint', 'excluded', 'both', [], {
    layer: 'coding',
    delivery: 'hybrid-isolated',
    exception: 'Node lint plugins require isolation; review is independent.',
  }),
  entry('sandbox', 'excluded', 'both', [], {
    layer: 'sandbox',
    delivery: 'cloud-provider',
    exception: 'Needs disposable jobs separate from the session shell.',
  }),
  entry('computer-use', 'excluded', 'both', [], {
    delivery: 'host-only',
    exception: 'Desktop control requires a native host.',
  }),
  entry('auth-server', 'excluded', 'distribution', [], {
    layer: 'identity',
    delivery: 'host-only',
    exception: 'Cloud owns authentication and owner-scoped provider access.',
  }),
  entry('gateway', 'excluded', 'distribution', [], {
    layer: 'llm',
    delivery: 'host-only',
    exception: 'Cloud owns gateway routing.',
  }),
  entry('git', 'excluded', 'distribution', [], {
    layer: 'source-control',
    delivery: 'host-only',
    exception: 'Local Git worktrees require a host checkout; Cloud source control needs a separate contract.',
  }),
] as const;
export type CloudParityEntry = (typeof CLOUD_PARITY_LEDGER)[number];
