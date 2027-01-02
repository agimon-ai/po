import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMachineApi, serveHeadlessServer } from '@agimon-ai/po-cli/server';
import { PLUGIN_ROOTS_FILE } from '@agimon-ai/po-cli/webBuilder';
import { readPoConfigLayers } from '@agimon-ai/po-config/config';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { PoApprovalRequest } from '@agimon-ai/po-core/approval';
import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import { type PoHubSessionCreateRequest, type PoPendingSessionSetup } from '@agimon-ai/po-core/hubChannel';
import { type ModelSettingsStore, PO_MODEL_SETTINGS_CONTRACT } from '@agimon-ai/po-core/modelGateway';
import { type PackageApiServer, serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { readTranscriptPage, type TranscriptLane } from '@agimon-ai/po-core/piExtensionSupport';
import { PO_SESSION_TEMP_DIR, sessionTempDirectory } from '@agimon-ai/po-core/platform';
import {
  defineEffectServerPlugin,
  defineRoot,
  defineRoute,
  type PoEffectServerPlugin,
} from '@agimon-ai/po-core/pluginAbi';
import { poScopedToWire } from '@agimon-ai/po-core/pluginProtocol';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { createHeadlessHub, type HeadlessSessionHost } from '@agimon-ai/po-core/server';
import {
  declaredServerPackagesOf,
  defineServiceContract,
  type LiveServerPackageEntry,
  loadServerPackages,
  orderServerPackages,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import type { TranscriptPage, TranscriptPageRequest } from '@agimon-ai/po-core/sessionProtocol';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createWebCompositions, type GlobalWebBuild } from '@agimon-ai/po-host-node/webCompositions';
import { test as base } from '@playwright/test';
import { Effect } from 'effect';

import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import { WEB_BUILD_ENV, WEB_BUILD_RECORD } from './bundleSetup';
import { type HeadlessSession, startHeadlessSession } from './headlessSession';
import { pinMigration } from './migrationSnapshot';
import { pluginPackageRoots } from './pluginRoots';
import {
  moveSeededWorkflowRun,
  seedWorkflowRun,
  type WorkflowRunFixture,
  type WorkflowStage,
  type WorkflowStoreHandle,
} from './workflowRuns';
const packageRoot = fileURLToPath(new URL('../../', import.meta.url));
// po-web does not depend on po-db, so its built entry is imported by path, as the fixture loads every server package.
const { serverPlugin: poDbServerPlugin } = (await import(
  pathToFileURL(path.resolve(packageRoot, '../../foundations/po-db/dist/extensions/server.mjs')).href
)) as { serverPlugin: PoEffectServerPlugin };

/** Fixture-scoped stand-in for the production attach token, shared by the hub, the headless server, and the web adapter. */
const E2E_HEADLESS_TOKEN = 'e2e-headless-token';
/** The global presets.yaml bundleSetup writes names every package under `default` in this one preset. */
const E2E_PRESET = 'minimal';
const E2E_WORKSPACE_ID = 'e2e-workspace';

/**
 * The server packages the global build composed, each with the URL a host imports it
 * from. The global presets.yaml selects every package under `default`, so each package
 * is owned by that layer of the fixture's one preset.
 */
async function serverPackageEntries(packageRoots: readonly string[]) {
  // Sync selects the plugins. Run checkout plugins from their built roots, like po-db above:
  // the web runtime copy can omit server entries and their migrations.
  const local = new Map(
    // Wake is a server-only dependency in the synced inventory.
    [...pluginPackageRoots(), { root: path.resolve(packageRoot, '../../foundations/po-wake') }].map(({ root }) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      return [manifest.name, { root, manifest }] as const;
    }),
  );
  const declarations = packageRoots.flatMap((root) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const checkout = local.get(manifest.name);
    return declaredServerPackagesOf(checkout?.root ?? root, checkout?.manifest ?? manifest);
  });
  // Profile is a fixed foundation even when the web selection omits it.
  const profile = local.get('@agimon-ai/po-profile')!;
  if (!declarations.some((entry) => entry.packageName === profile.manifest.name))
    declarations.push(...declaredServerPackagesOf(profile.root, profile.manifest));
  const trustedStorageSources = new Map<string, { module: string; url: string }>();
  const entries: LiveServerPackageEntry[] = await Promise.all(
    orderServerPackages(declarations).map(async (declaration) => {
      const { migrations } = declaration;
      const module = fs.realpathSync(path.resolve(declaration.packageDir, declaration.dist));
      const checkout = local.get(declaration.packageName);
      if (migrations && checkout && module.startsWith(fs.realpathSync(checkout.root) + path.sep))
        trustedStorageSources.set(declaration.packageName, { module, url: pathToFileURL(module).href });
      return {
        packageName: declaration.packageName,
        entry: declaration.entry,
        module,
        url: pathToFileURL(module).href,
        scopes: declaration.scopes,
        ...(migrations && {
          migrations,
          ...(await (migrations.version === 1
            ? pinMigration(declaration.packageDir, module, migrations.dist)
            : pinMigration(
                declaration.packageDir,
                module,
                migrations.dialects.sqlite!.migrations,
                migrations.dialects.sqlite!.models,
              ))),
        }),
        owners: [{ preset: E2E_PRESET, layer: 'default' }],
        required: declaration.required === true,
      };
    }),
  );
  return { entries, trustedStorageSources };
}

const CHECKOUT_PARTICIPANT_ENTRIES = new Map<string, string>([
  ['@agimon-ai/po-codemode', 'packages/foundations/po-codemode/dist/extensions/server.mjs'],
  ['@agimon-ai/po-mode', 'packages/foundations/po-mode/dist/extensions/server.mjs'],
  ['@agimon-ai/po-space', 'packages/default/po-space/dist/extensions/server.mjs'],
  ['@agimon-ai/po-voice', 'packages/modes/po-voice/dist/extensions/server.mjs'],
  ['@agimon-ai/po-help', 'packages/modes/po-help/dist/extensions/server.mjs'],
  ['@agimon-ai/po-workflow', 'layers/automation/po-workflow/dist/extensions/server.mjs'],
]);

/** Matches production participantAdmissions: admit only built checkout participant packages by canonical path. */
function trustedParticipantSourcesOf(
  entries: readonly LiveServerPackageEntry[],
  workspaceRoot: string,
): ReadonlyMap<string, { readonly module: string; readonly url: string }> {
  const admitted = new Map<string, { readonly module: string; readonly url: string }>();
  for (const entry of entries) {
    const relative = CHECKOUT_PARTICIPANT_ENTRIES.get(entry.packageName);
    if (relative === undefined) continue;
    const expected = path.resolve(workspaceRoot, relative);
    if (!fs.existsSync(expected)) continue;
    if (fs.realpathSync(expected) === entry.module) {
      admitted.set(entry.packageName, { module: entry.module, url: entry.url });
    }
  }
  return admitted;
}

// Resolve the installed queues by contract, just like the workflow store below.
interface FeedbackQueue {
  ask(
    sessionId: string,
    toolCallId: string,
    params: {
      questions: {
        question: string;
        header: string;
        multiSelect: boolean;
        options: { label: string; description: string }[];
      }[];
    },
  ): Promise<{ id: string; expiresAt: number }>;
  cards(sessionId: string): Promise<{ id: string }[]>;
}
interface ApprovalQueue {
  submit(request: PoApprovalRequest): Promise<{ id: string }>;
  open(sessionId: string): Promise<{ id: string; state: string }[]>;
}
const feedbackContract = defineServiceContract<FeedbackQueue>()('po/feedback-root', {
  scope: 'host',
  description: 'Browser fixture feedback queue',
});
const approvalContract = defineServiceContract<ApprovalQueue>()('po/approval-root', {
  scope: 'host',
  description: 'Browser fixture approval queue',
});

export interface CockpitFixture {
  readonly feedback: FeedbackQueue;
  readonly approvals: ApprovalQueue;
  /** Every headless session, in registration order. */
  sessions: HeadlessSession[];
  workspaces: { id: string; root: string }[];
  /** Host config file (`$PO_HOME/config.yaml`), where host-only settings such as `web.template` live. */
  hostConfigFile: string;
  /** Holds the next verified manifest request for a session until explicitly released. */
  holdSessionComposition(sessionId: string): { requested: Promise<void>; release(): void };
  /** The first session, which the cockpit auto-focuses. */
  session: HeadlessSession;
  /** Isolated workflow-mcp home used by filesystem-backed plugin fixtures. */
  workflowHome: string;
  /** Seeds a workflow run into the host's bound `po/db` workflow store and run directory. */
  seedWorkflowRun(fixture: WorkflowRunFixture): Promise<{ runId: string; record: Record<string, unknown> }>;
  /** Moves a seeded workflow run between stage buckets in both disk and `po/db`. */
  moveWorkflowRun(
    fixture: Pick<WorkflowRunFixture, 'workspace' | 'runKey'>,
    from: WorkflowStage,
    to: WorkflowStage,
    recordPatch?: Record<string, unknown>,
  ): Promise<void>;
  /** Lists seeded runs in the host's bound `po/db` workflow store for fixture verification. */
  listSeededWorkflowRuns(workspace?: string): Promise<Array<{ runId: string; runKey: string }>>;
  /** Isolated po-runner store used by the runner package API fixture. */
  runnerStore: string;
  /** Isolated Pi agent directory used by settings and agent fixtures. */
  agentDir: string;
  /** Isolated temporary root shared by filesystem-backed plugin fixtures. */
  teamTemp: string;
  /** Publishes fixture-owned session channel state through the hub event bus. */
  publishSessionEvent(type: string, sessionId: string, payload: unknown): void;
  notifyRemoteChange(): void;
  publishPendingSetups(sessionId: string, pending: readonly PoPendingSessionSetup[]): void;
  /** Publishes a plugin's per-source asks on the session summary, as PoApiContext.publishAsks does. */
  publishAsks(sessionId: string, count: number, source: string): void;
  channels: readonly string[];
  /** Number of plugin styles the global build loads for the focused session. */
  pluginStyleCount: number;
  /** Publishes the current shell bytes under a fresh build key. */
  republishShell(): Promise<void>;
  url: string;
  /** The first session's page; `/` is Home, so specs that need a conversation start here. */
  sessionUrl: string;
}

interface CockpitOptions {
  sessionCount: number;
  sessionProfiles: { name: string; profile: string }[];
  /** Give this session its own signed manifest so launch mounts cannot warm its cache. */
  isolatedSessionId: string | null;
  workspaceCount: number;
  /** Recorded sessions the fixture offers as dormant, as a restarted server would. */
  dormantSessionCount: number;
  assets: 'packaged' | 'synced';
  assetPackageRoot: string | null;
  backlogLimit: number;
  /** Makes the workspace a git repository with a local branch and a remote-only branch. */
  gitWorkspace: boolean;
  /** Pins the host `web.template`, for specs that drive one template's surfaces. */
  template: string | null;
  /** Zero-based session indices registered with `coordinator: true`. */
  coordinatorSessionIndices: number[];
  /** Opts scripted sessions into direct PoSessionSwitchContract negotiation. */
  directSettingsSwitch: boolean;
  /** Seeds durable workflow runs into `po/db` and `workflowHome` before sessions attach to the hub. */
  seedWorkflows: {
    run(ctx: {
      workflowHome: string;
      seedWorkflowRun(fixture: WorkflowRunFixture): Promise<{ runId: string; record: Record<string, unknown> }>;
    }): void | Promise<void>;
  } | null;
}

/** A repository on main with `feature/existing`, and an origin holding the remote-only branch `remote-only`. */
function initializeGitWorkspace(root: string, workRoot: string): void {
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
  };
  git(workRoot, 'init', '-q', '-b', 'main');
  git(workRoot, 'config', 'user.email', 'e2e@example.com');
  git(workRoot, 'config', 'user.name', 'E2E');
  git(workRoot, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(workRoot, 'README.md'), '# e2e\n');
  git(workRoot, 'add', 'README.md');
  git(workRoot, 'commit', '-q', '-m', 'init');
  git(workRoot, 'branch', 'feature/existing');
  const origin = path.join(root, 'origin.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(workRoot, 'remote', 'add', 'origin', origin);
  git(workRoot, 'push', '-q', 'origin', 'main');
  git(workRoot, 'push', '-q', 'origin', 'main:remote-only');
  git(workRoot, 'fetch', '-q', 'origin');
  git(workRoot, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
}

export const test = base.extend<CockpitOptions & { cockpit: CockpitFixture }>({
  isolatedSessionId: [null, { option: true }],
  sessionCount: [1, { option: true }],
  sessionProfiles: [[], { option: true }],
  workspaceCount: [1, { option: true }],
  dormantSessionCount: [0, { option: true }],
  assets: ['packaged', { option: true }],
  assetPackageRoot: [null, { option: true }],
  backlogLimit: [512, { option: true }],
  gitWorkspace: [false, { option: true }],
  template: [null, { option: true }],
  coordinatorSessionIndices: [[], { option: true }],
  directSettingsSwitch: [false, { option: true }],
  seedWorkflows: [null, { option: true }],
  page: async ({ page, cockpit, assets }, use) => {
    // Specs drive a person who keeps Activity open. A calm template (Elegant) hides it until
    // that choice exists, so seed it once and let a spec's own open or close survive reloads.
    await page.addInitScript(() => {
      try {
        if (localStorage.getItem('po.web.dock') === null) localStorage.setItem('po.web.dock', 'open');
      } catch (error) {
        // Opaque origins and blocked storage cannot keep a dock preference.
        if (error instanceof DOMException && error.name === 'SecurityError') return false;
        throw error instanceof Error ? error : new Error('Could not seed the dock preference.', { cause: error });
      }
      return true;
    });
    if (assets === 'synced') {
      await page.addInitScript(() => {
        const releaseWhenReady = (): boolean => {
          const root = document.documentElement;
          if (!root) return false;
          if (root.style.pointerEvents !== 'none') root.style.pointerEvents = 'none';
          // Background mounts stay loaded but no longer apply their CSS to this view.
          const styles = document.querySelectorAll<HTMLLinkElement>('link[data-po-plugin-composition][media="all"]');
          if (
            !document.querySelector('[data-template]:not([data-template="loading"])') ||
            styles.length === 0 ||
            Array.from(styles).some((style) => style.sheet === null)
          )
            return false;
          root.style.removeProperty('pointer-events');
          return true;
        };
        if (!releaseWhenReady()) {
          const check = () => {
            if (!releaseWhenReady()) return;
            observer.disconnect();
            document.removeEventListener('load', check, true);
          };
          const observer = new MutationObserver(check);
          document.addEventListener('load', check, true);
          observer.observe(document, { attributes: true, childList: true, subtree: true });
        }
      });
    }
    for (const session of cockpit.sessions) {
      const waitForAttach = session.waitForAttach.bind(session);
      session.waitForAttach = async (timeoutMs = 5000): Promise<void> => {
        await waitForAttach(timeoutMs);
        if (assets === 'synced') {
          await page.waitForFunction(
            () => {
              const styles = document.querySelectorAll<HTMLLinkElement>(
                'link[data-po-plugin-composition][media="all"]',
              );
              return styles.length > 0 && Array.from(styles).every((style) => style.sheet !== null);
            },
            undefined,
            { timeout: timeoutMs },
          );
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
          );
        }
        await page.locator('[data-testid="composer-input"]:not([disabled])').waitFor({ timeout: timeoutMs });
      };
    }
    try {
      await use(page);
    } finally {
      await page.close();
    }
  },
  cockpit: async (
    {
      context,
      sessionCount,
      sessionProfiles,
      isolatedSessionId,
      workspaceCount,
      dormantSessionCount,
      assets,
      assetPackageRoot,
      gitWorkspace,
      template,
      coordinatorSessionIndices,
      directSettingsSwitch,
      seedWorkflows,
    },
    use,
  ) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-e2e-')));
    const buildDirectory = process.env[WEB_BUILD_ENV];
    if (buildDirectory === undefined || buildDirectory === '')
      throw new Error('global setup did not publish the global web build');

    const poHome = path.join(root, '.po');
    const agentDir = path.join(root, 'pi-agent');
    const workflowHome = path.join(agentDir, 'po-artifacts', 's1', 'workflow');
    const teamTemp = path.join(root, 'tmp');
    const workRoot = path.join(root, 'workspaces');
    fs.mkdirSync(workRoot, { recursive: true });
    if (gitWorkspace) initializeGitWorkspace(root, workRoot);
    fs.mkdirSync(teamTemp, { recursive: true });
    fs.mkdirSync(agentDir, { recursive: true });

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousWorkflowHome = process.env.WORKFLOW_MCP_HOME;
    const previousHome = process.env.HOME;
    const previousPoHome = process.env.PO_HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.WORKFLOW_MCP_HOME = workflowHome;
    process.env.HOME = root;
    process.env.PO_HOME = poHome;
    process.env.USERPROFILE = root;

    const assetsDir =
      assets === 'synced'
        ? path.join(buildDirectory, 'web')
        : path.join(assetPackageRoot ?? packageRoot, 'dist', 'web');
    const workspaceRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
    const workspaceId = E2E_WORKSPACE_ID;
    const workspaces: { id: string; root: string; kind?: 'session' }[] = Array.from(
      { length: workspaceCount },
      (_, index) => ({
        id: index === 0 ? workspaceId : `${workspaceId}-${index + 1}`,
        root: index === 0 ? workRoot : path.join(root, `workspace-${index + 1}`),
      }),
    );
    for (const workspace of workspaces) fs.mkdirSync(workspace.root, { recursive: true });
    const hostConfigFile = path.join(poHome, 'config.yaml');
    if (template !== null) {
      fs.mkdirSync(poHome, { recursive: true });
      fs.writeFileSync(hostConfigFile, `web:\n  template: ${template}\n`);
    }
    const webCompositions = createWebCompositions(path.join(root, 'web-compositions'), (message) => {
      Effect.runSync(Effect.logWarning(`[cockpit fixture] ${message}`));
    });
    // The global build is one shared build: every mount runs all of its plugins.
    const buildRecord = JSON.parse(fs.readFileSync(path.join(buildDirectory, WEB_BUILD_RECORD), 'utf8')) as Omit<
      GlobalWebBuild,
      'webDirectory' | 'pluginsDirectory'
    >;
    const packageRoots = JSON.parse(fs.readFileSync(path.join(buildDirectory, PLUGIN_ROOTS_FILE), 'utf8')) as string[];
    const slots = buildRecord.plugins.map((plugin) => plugin.slot);
    const webBuild: GlobalWebBuild = {
      key: buildRecord.key,
      webDirectory: assetsDir,
      pluginsDirectory: path.join(buildDirectory, 'plugins'),
      plugins: buildRecord.plugins,
      pluginStyles: buildRecord.pluginStyles,
      ...(buildRecord.baseStyle === undefined ? {} : { baseStyle: buildRecord.baseStyle }),
    };
    await webCompositions.prepare(webBuild);
    const isolatedBuild = { ...webBuild, key: `${webBuild.key}-isolated` };
    if (isolatedSessionId !== null) await webCompositions.prepare(isolatedBuild);
    let shellGeneration = 0;
    const republishShell = async (): Promise<void> => {
      shellGeneration += 1;
      await webCompositions.prepare({ ...webBuild, key: `${webBuild.key}-e2e-${String(shellGeneration)}` });
    };
    await republishShell();
    const sessionApis = new Map<string, PackageApiServer>();
    const fixtureRunPages = new Map<string, unknown>();
    const hosts = new Map<string, HeadlessSessionHost>();
    let createSession = async (_request: PoHubSessionCreateRequest): Promise<{ sessionId: string; cwd: string }> => {
      throw new Error('The Playwright headless fixture is not ready to create sessions.');
    };
    let createGeneralSession = async (_request: {
      name?: string;
      profile?: string;
      selection?: { profile?: string | null };
      coordinator?: boolean;
    }): Promise<{ sessionId: string }> => {
      throw new Error('The Playwright headless fixture is not ready to create workspace-free sessions.');
    };
    let homeCoordinatorSessionId: string | undefined;
    const ensureHomeCoordinator = async (request: {
      profile: string;
      model?: string;
      name: string;
    }): Promise<{ sessionId: string; created: boolean }> => {
      if (homeCoordinatorSessionId !== undefined) return { sessionId: homeCoordinatorSessionId, created: false };
      const { sessionId } = await createGeneralSession({
        name: request.name,
        profile: request.profile,
        coordinator: true,
      });
      homeCoordinatorSessionId = sessionId;
      return { sessionId, created: true };
    };
    const dormantRecords: OpenSessionRecord[] = [];
    // The HTTP transcript reader also needs a saved record for a running session.
    const liveRecords = new Map<string, OpenSessionRecord>();
    const savedSessions = () => [...dormantRecords, ...liveRecords.values()];
    const dormantTranscriptEntries = new Map<string, TranscriptPage['entries']>();
    let readDormantTranscript = async (
      record: OpenSessionRecord,
      request: TranscriptPageRequest,
    ): Promise<TranscriptPage> => {
      const runtime = hosts.get(record.sessionId)?.runtime;
      if (runtime) {
        // The in-memory fixture implements findEntries but does not persist identities.
        const lane = runtime.lane as unknown as Pick<TranscriptLane, 'findEntries'>;
        const reader = {
          sessionId: record.sessionId,
          laneName: runtime.laneName,
          lane: { findEntries: lane.findEntries, readIdentities: async () => undefined },
        };
        return { ...(await readTranscriptPage(reader, request, 0, BACKGROUND_CONTEXT)), revision: 0 };
      }
      return {
        entries: dormantTranscriptEntries.get(record.sessionId) ?? [],
        startCursor: null,
        endCursor: null,
        olderCursor: null,
        newerCursor: null,
        generation: 0,
        revision: 0,
        context: [],
      };
    };
    let reviveSession = async (_record: OpenSessionRecord): Promise<void> => {
      throw new Error('The Playwright headless fixture is not ready to revive sessions.');
    };
    const manager = {
      async create(): Promise<HeadlessSessionHost> {
        throw new Error('The Playwright headless fixture does not create sessions through HTTP.');
      },
      get: (id: string) => hosts.get(id),
      sessions: () => [...hosts.values()],
      async closeSession(id: string): Promise<void> {
        await sessionApis.get(id)?.close();
        sessionApis.delete(id);
        await hosts.get(id)?.dispose();
        hosts.delete(id);
      },
      async close(): Promise<void> {
        for (const host of hosts.values()) await host.dispose();
        hosts.clear();
        liveRecords.clear();
      },
    };
    const platform = createNodePlatform({
      homeDirectory: root,
      temporaryDirectory: teamTemp,
      sessionsRoot: path.join(agentDir, 'sessions'),
    });
    const hub = createHeadlessHub({
      platform,
      manager,
      dormantSessions: savedSessions,
      reviveSession: async (sessionId) => {
        const record = dormantRecords.find((entry) => entry.sessionId === sessionId);
        if (!record) throw new Error('Unknown dormant fixture session: ' + sessionId);
        await reviveSession(record);
      },
      createSession: (request) => createSession(request),
      admitWorkspace: async ({ name }) => ({ id: workspaceId, root: workRoot, ...(name ? { name } : {}) }),
      hubToken: () => E2E_HEADLESS_TOKEN,
      requestSessionApi: async (scope, request) => {
        const server = sessionApis.get(scope.sessionId);
        if (server === undefined) return Response.json({ error: 'Session API unavailable.' }, { status: 404 });
        const fixtureRuns = fixtureRunPages.get(scope.sessionId);
        // The panel reads its runs over HTTP as well as from events, so both must report the published fleet.
        if (fixtureRuns && request.method === 'GET' && request.basePath === 'team' && request.path === '/runs')
          return Response.json(fixtureRuns);
        const body = request.body === undefined || request.body === null ? undefined : request.body;
        return server.request(
          new Request(`http://session.local/api/plugins/${request.basePath}${request.path}`, {
            method: request.method,
            headers: request.headers,
            ...(body === undefined ? {} : { body }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          }),
        );
      },
    });
    // The real team package can publish its own empty run list after a test has published runs for the same
    // session. It must not replace them.
    const publishDirectEvent = hub.directEvents.publish;
    hub.directEvents.publish = (type, id, payload, options) => {
      if (type === 'subagent_runs' && fixtureRunPages.has(id)) return;
      publishDirectEvent(type, id, payload, options);
    };
    // Update saved membership before subscribers rebuild their lists, not in deferred manager cleanup.
    hub.onEvent((event) => {
      if (event.kind === 'removed' && !event.dormant) liveRecords.delete(event.sessionId);
    });
    // Load the backend of every composed package, so browser tests exercise it and not only its UI bundle.
    const { entries, trustedStorageSources } = await serverPackageEntries(packageRoots);
    const trustedParticipantSources = trustedParticipantSourcesOf(entries, workspaceRoot);
    const loadOptions = {
      entries,
      preset: E2E_PRESET,
      activeLayers: [],
      trustedStorageSources,
      trustedParticipantSources,
    };
    const [globalBundle, workspaceBundle, sessionBundle] = await Promise.all([
      loadServerPackages('host', loadOptions),
      loadServerPackages('workspace', loadOptions),
      loadServerPackages('session', loadOptions),
    ]);
    // Mirror bundleSetup: strip inherited Po session env so PO_STATE/PO_LAYERS/PO_PRESET/PO_ROOT cannot leak into the fixture.
    const inheritedPrefixes = ['AGENT_HARNESS_', 'PO_', 'PO_PI_', 'PI_SUBAGENT_'];
    const environment = Object.freeze({
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !inheritedPrefixes.some((prefix) => key.startsWith(prefix))),
      ),
      HOME: root,
      PO_HOME: poHome,
      USERPROFILE: root,
      PI_CODING_AGENT_DIR: agentDir,
      WORKFLOW_MCP_HOME: workflowHome,
      [PO_SESSION_TEMP_DIR]: teamTemp,
    });
    const repositories = () =>
      hub
        .workspaces()
        .filter((workspace) => workspace.kind !== 'session')
        .map((workspace) => ({
          id: workspace.id,
          path: workspace.root,
          name: path.basename(workspace.root),
          active: hub.snapshot().some((session) => session.workspaceId === workspace.id),
        }));
    let defaultModel: string | undefined;
    let pinnedModels: string[] = [];
    let defaultThinking: Awaited<ReturnType<ModelSettingsStore['read']>>['thinking'];
    const modelSettings: ModelSettingsStore = {
      read: async () => ({
        ...(defaultModel === undefined ? {} : { default: defaultModel }),
        ...(pinnedModels.length === 0 ? {} : { pinned: [...pinnedModels] }),
        ...(defaultThinking === undefined ? {} : { thinking: defaultThinking }),
      }),
      writeDefault: async (reference) => {
        defaultModel = reference;
      },
      writePinned: async (references) => {
        pinnedModels = [...references];
      },
      writeThinking: async (level) => {
        defaultThinking = level as Awaited<ReturnType<ModelSettingsStore['read']>>['thinking'];
      },
    };
    const machineApiPlugin = defineEffectServerPlugin({
      name: '@agimon-ai/po-web-e2e-machine-api',
      host: {
        roots: [],
        contributions: { api: [defineRoute(createMachineApi({ modelSettings, files: platform.env(root) }))] },
      },
    });
    let resolveFeedback: () => FeedbackQueue | undefined = () => undefined;
    let resolveApprovals: () => ApprovalQueue | undefined = () => undefined;
    let workflowStore: WorkflowStoreHandle | undefined;
    let resolveWorkflowStore: ((store: WorkflowStoreHandle) => void) | undefined;
    const workflowStoreReady = new Promise<WorkflowStoreHandle>((resolve) => {
      resolveWorkflowStore = resolve;
    });
    const bindWorkflowStore = (store: WorkflowStoreHandle | undefined) => {
      if (store === undefined) return;
      workflowStore = store;
      resolveWorkflowStore?.(store);
    };
    // po-workflow binds its host store under this id; the tap follows it by the same literal contract.
    const workflowStoreContract = defineServiceContract<WorkflowStoreHandle>()('po/workflow-store', {
      scope: 'host',
      description: 'The host-opened workflow store, tapped by the cockpit fixture.',
    });
    const workflowStoreTapPlugin = defineEffectServerPlugin({
      name: '@agimon-ai/po-web-e2e-workflow-store-tap',
      host: {
        roots: [
          defineRoot(
            Effect.gen(function* () {
              const scope = yield* PO_SERVER_SCOPE_CONTRACT;
              resolveFeedback = () => scope.resolve(feedbackContract);
              resolveApprovals = () => scope.resolve(approvalContract);
              bindWorkflowStore(scope.resolve(workflowStoreContract));
              const stop = scope.follow(workflowStoreContract, (store) => {
                bindWorkflowStore(store);
                return () => {
                  if (workflowStore === store) workflowStore = undefined;
                };
              });
              yield* Effect.addFinalizer(() => Effect.sync(stop));
            }),
          ),
        ],
        contributions: {},
      },
    });
    const requireWorkflowStore = async (): Promise<WorkflowStoreHandle> => {
      if (workflowStore !== undefined) return workflowStore;
      if (assets !== 'synced')
        throw new Error('po/workflow-store was not bound in this cockpit fixture (requires assets: "synced").');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          workflowStoreReady,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('po/workflow-store did not bind in time in this synced cockpit fixture.')),
              5000,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    const hostScope = await hub.sessionParentScope(undefined);
    await hostScope.bind(PO_MODEL_SETTINGS_CONTRACT, modelSettings);
    await hub.serveScope(
      {
        scope: 'host',
        homeDirectory: root,
        environment,
        sessionService: hub.sessionService,
        directEvents: hub.directEvents,
        repositories,
        resolveRepository: (id) => hub.workspaces().find((workspace) => workspace.id === id)?.root,
        onNotice: (message) => Effect.runSync(Effect.logError(`[global] ${message}`)),
      },
      // po-db mounts its root only at host scope: the real host binds that host-scope po/db as a fixed foundation,
      // and po-workflow refuses to start without it.
      [poDbServerPlugin, machineApiPlugin, ...globalBundle.packages, workflowStoreTapPlugin],
    );
    if (seedWorkflows !== null) {
      const store = await requireWorkflowStore();
      await seedWorkflows.run({
        workflowHome,
        seedWorkflowRun: (fixture) => seedWorkflowRun(store, workflowHome, fixture),
      });
    }
    for (const workspace of workspaces)
      await hub.serveScope(
        {
          scope: 'workspace',
          workspaceId: workspace.id,
          workspaceRoot: workspace.root,
          cwd: workspace.root,
          homeDirectory: root,
          environment,
          sessionService: hub.sessionService,
          directEvents: hub.directEvents,
          repositories,
          resolveRepository: (id) => workspaces.find((workspace) => workspace.id === id)?.root,
          onNotice: (message) => Effect.runSync(Effect.logError(`[workspace] ${message}`)),
        },
        workspaceBundle.packages,
      );
    const channels = hub.channelTypes();
    const hostComposition = webCompositions.publish({ scope: 'host' }, webBuild, channels, slots).composition;
    const workspaceCompositions = workspaces.map((workspace) => ({
      ...workspace,
      webComposition: webCompositions.publish(
        { scope: 'workspace', workspaceId: workspace.id },
        webBuild,
        channels,
        slots,
      ).composition,
    }));
    if (
      hostComposition === undefined ||
      workspaceCompositions.some((workspace) => workspace.webComposition === undefined)
    )
      throw new Error('global setup did not publish the E2E web compositions');
    let pluginStyleCount =
      hostComposition.stylePaths.length +
      workspaceCompositions.reduce((count, workspace) => count + (workspace.webComposition?.stylePaths.length ?? 0), 0);
    const sessionManifestUrls = new Map<string, string>();
    const manifestGates = new Map<string, { notify(): void; pending: Promise<void> }>();
    const holdSessionComposition = (sessionId: string): { requested: Promise<void>; release(): void } => {
      const manifestUrl = sessionManifestUrls.get(sessionId);
      if (manifestUrl === undefined) throw new Error(`Unknown fixture session '${sessionId}'.`);
      let notify!: () => void;
      let release!: () => void;
      const requested = new Promise<void>((resolve) => {
        notify = resolve;
      });
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      manifestGates.set(manifestUrl, { notify, pending });
      return {
        requested,
        release: () => {
          manifestGates.delete(manifestUrl);
          release();
        },
      };
    };
    const requestAsset = async (request: Request): Promise<Response | undefined> => {
      const gate = manifestGates.get(new URL(request.url).pathname);
      if (gate) {
        gate.notify();
        await gate.pending;
      }
      return await webCompositions.request(request);
    };

    const templateDecision = async () => {
      const launch = workspaces.find((workspace) => workspace.kind !== 'session');
      if (launch === undefined) return { mount: { scope: 'host' as const } };
      const layers = await readPoConfigLayers(platform.env(launch.root), launch.root, BACKGROUND_CONTEXT, {
        homeDirectory: root,
        environment,
        path: platform.path,
      });
      const id = layers.valueAt(['web', 'template']);
      return {
        ...(typeof id === 'string' ? { id } : {}),
        mount: { scope: 'workspace' as const, workspaceId: launch.id },
      };
    };
    const workspaceCoordination = async () => ({ reviews: [], declarationErrors: new Map<string, string>() });
    const directories = { files: platform.env(process.cwd()), homeDirectory: root };
    const readDormantSidebar = async ({ sessionId }: OpenSessionRecord) => {
      const saved = webCompositions.publish({ scope: 'session', sessionId }, webBuild, channels, slots).composition;
      return saved && poScopedToWire(saved);
    };
    type HeadlessCollaboration = NonNullable<Parameters<typeof serveHeadlessServer>[0]['collaboration']>;
    const unavailableCollaboration = async (): Promise<never> => {
      throw new Error('The Playwright headless fixture does not support this collaboration method.');
    };
    const selectionCollaboration: HeadlessCollaboration | undefined = directSettingsSwitch
      ? {
          durable: true,
          data: {
            readRoom: async (_args, { principal }) => ({
              state: 'on',
              participationRevision: 1,
              audienceRevision: 1,
              actorId:
                principal.humanActor.kind === 'host'
                  ? 'host:owner'
                  : JSON.stringify([principal.humanActor.issuer, principal.humanActor.subject]),
              canInteract: principal.canOwnSession || principal.canHostOwner,
              canOwnSession: principal.canOwnSession,
            }),
            stageHumanAttachment: unavailableCollaboration,
            cancelHumanAttachment: unavailableCollaboration,
            readHumanAttachment: unavailableCollaboration,
          },
          room: {
            setAssistantParticipation: unavailableCollaboration,
            readPeopleJournalPage: async () => ({ events: [] }),
            lookupMessageWindow: unavailableCollaboration,
            decideApproval: unavailableCollaboration,
            updateReadWatermark: unavailableCollaboration,
            ackMention: unavailableCollaboration,
            heartbeatPresenceLease: async () => ({ expiresAt: Date.now() + 30_000 }),
          },
          delivery: {
            postHumanMessage: unavailableCollaboration,
            submitArbitrated: unavailableCollaboration,
            mutateQueued: unavailableCollaboration,
            abortScoped: unavailableCollaboration,
            shareHumanMessageWithAssistant: unavailableCollaboration,
            lookupReceipt: unavailableCollaboration,
          },
        }
      : undefined;
    let headless = await serveHeadlessServer({
      protocol: poProtocol,
      headlessHub: hub,
      ...(selectionCollaboration ? { collaboration: selectionCollaboration } : {}),
      workspaceCoordination,
      directories,
      ...(platform.attachmentFiles === undefined ? {} : { attachmentFiles: platform.attachmentFiles }),
      port: 0,
      token: E2E_HEADLESS_TOKEN,
      originHostId: 'e2e-host',
      requestAsset,
      dormantSessions: savedSessions,
      readDormantSidebar,
      readDormantTranscript: (record, request) => readDormantTranscript(record, request),
      reviveSession: (record) => reviveSession(record),
      onNotice: (message) => Effect.runSync(Effect.logError(`[headless] ${message}`)),
      createGeneralSession: (request) => createGeneralSession(request),
      ensureHomeCoordinator,
      compositions: async () => ({
        host: hostComposition,
        publicKey: webCompositions.publicKey(),
        shell: webCompositions.shellTrust(),
        template: await templateDecision(),
        workspaces: workspaceCompositions,
      }),
    });
    const headlessUrl = (): string => headless.url;
    const restartHeadless = async (): Promise<void> => {
      const port = Number(new URL(headless.url).port);
      await headless.close();
      headless = await serveHeadlessServer({
        protocol: poProtocol,
        headlessHub: hub,
        ...(selectionCollaboration ? { collaboration: selectionCollaboration } : {}),
        workspaceCoordination,
        directories,
        ...(platform.attachmentFiles === undefined ? {} : { attachmentFiles: platform.attachmentFiles }),
        port,
        token: E2E_HEADLESS_TOKEN,
        originHostId: 'e2e-host',
        requestAsset,
        dormantSessions: savedSessions,
        readDormantSidebar,
        readDormantTranscript: (record, request) => readDormantTranscript(record, request),
        reviveSession: (record) => reviveSession(record),
        onNotice: (message) => Effect.runSync(Effect.logError(`[headless] ${message}`)),
        createGeneralSession: (request) => createGeneralSession(request),
        ensureHomeCoordinator,
        compositions: async () => ({
          host: hostComposition,
          publicKey: webCompositions.publicKey(),
          shell: webCompositions.shellTrust(),
          template: await templateDecision(),
          workspaces: workspaceCompositions,
        }),
      });
    };

    const sessions: HeadlessSession[] = [];
    const registerFixtureSession = async (
      id: string,
      name: string,
      cwd: string,
      countPluginStyles: boolean,
      workspace = workspaces[0]!,
      options?: { profile?: string; coordinator?: boolean; createdAt?: string },
    ): Promise<HeadlessSession> => {
      fs.mkdirSync(cwd, { recursive: true });
      const webComposition = webCompositions.publish(
        { scope: 'session', sessionId: id },
        id === isolatedSessionId ? isolatedBuild : webBuild,
        channels,
        slots,
      ).composition;
      if (webComposition === undefined) throw new Error(`global setup did not publish the '${id}' web composition`);
      sessionManifestUrls.set(id, webComposition.manifestUrl);
      if (countPluginStyles) pluginStyleCount += webComposition.stylePaths.length;
      const session = await startHeadlessSession({
        id,
        name,
        ...(options?.profile ? { profile: options.profile } : {}),
        ...(options?.coordinator ? { coordinator: true } : {}),
        ...(directSettingsSwitch ? { directSettingsSwitch: true } : {}),
        cwd,
        repoRoot: workspaceRoot,
        environment,
        workspaceId: workspace.id,
        webComposition,
        hub,
        headlessUrl,
        restartHeadless,
        createdAt: options?.createdAt,
        onHost: (sessionId, host) => hosts.set(sessionId, host),
      });
      liveRecords.set(id, {
        sessionId: id,
        workspaceId: workspace.id,
        cwd: session.cwd,
        name,
        createdAt: options?.createdAt ?? new Date().toISOString(),
      });
      sessions.push(session);
      const host = hosts.get(id);
      if (host === undefined) throw new Error(`The '${id}' fixture host was not registered.`);
      sessionApis.set(
        id,
        await serveSessionApis({
          platform,
          sessionId: id,
          // As the real server does, so session packages see host services such as po/db.
          parentScope: await hub.sessionParentScope(workspace.id),
          workspaceId: workspace.id,
          workspaceRoot: workspace.root,
          homeDirectory: root,
          cwd: session.cwd,
          environment,
          directEvents: hub.directEvents,
          hubToken: E2E_HEADLESS_TOKEN,
          sessionService: hub.sessionService,
          publishActivity: (activity) => hub.setSessionActivity?.(id, activity),
          publishAsks: (count, source) => hub.setSessionPendingAsks?.(id, count, source),
          pluginRegistry: hub.pluginRegistry,
          apis: [],
          // Isolate browser scaling from per-session plugin startup, measured by the production host suite.
          packages:
            process.env.PO_PERFORMANCE_CREATE && process.env.PO_PERFORMANCE_REDUCED === '1'
              ? []
              : sessionBundle.packages,
          mountChannel: (channel) => {
            const dispose = hub.registerChannel(channel, { scope: 'session', sessionId: id });
            return { mounted: true, dispose };
          },
          preparePackages: host.preparePackages,
          activatePackages: host.activatePackages,
          canDispatch: host.canDispatch,
          onNotice: (message) => Effect.runSync(Effect.logError(`[session] ${message}`)),
        }),
      );
      return session;
    };
    createSession = async (request) => {
      const sessionId = crypto.randomUUID();
      await registerFixtureSession(sessionId, request.name, request.cwd, false);
      return { sessionId, cwd: request.cwd };
    };
    let generalWorkspaceReady: Promise<(typeof workspaces)[number]> | undefined;
    createGeneralSession = async ({ name, profile, selection, coordinator }) => {
      generalWorkspaceReady ??= (async () => {
        const workspace = {
          id: 'e2e-session-workspace',
          root: path.join(root, 'session-workspace'),
          kind: 'session' as const,
        };
        fs.mkdirSync(path.join(workspace.root, '.po'), { recursive: true });
        await hub.serveScope(
          {
            scope: 'workspace',
            workspaceId: workspace.id,
            workspaceRoot: workspace.root,
            cwd: workspace.root,
            homeDirectory: root,
            environment,
            sessionService: hub.sessionService,
            directEvents: hub.directEvents,
            repositories,
            resolveRepository: (id) => hub.workspaces().find((entry) => entry.id === id)?.root,
            onNotice: (message) => Effect.runSync(Effect.logError(`[workspace-free] ${message}`)),
          },
          workspaceBundle.packages,
        );
        const webComposition = webCompositions.publish(
          { scope: 'workspace', workspaceId: workspace.id },
          webBuild,
          channels,
          slots,
        ).composition;
        if (webComposition === undefined) throw new Error('The workspace-free fixture composition was not published.');
        workspaces.push(workspace);
        workspaceCompositions.push({ ...workspace, webComposition });
        hub.registerWorkspace({ ...workspace, available: true });
        return workspace;
      })();
      const workspace = await generalWorkspaceReady;
      const cwd = fs.mkdtempSync(path.join(workspace.root, 'session-'));
      const sessionId = crypto.randomUUID();
      const resolvedProfile = profile ?? (typeof selection?.profile === 'string' ? selection.profile : undefined);
      await registerFixtureSession(sessionId, name || 'Untitled', cwd, false, workspace, {
        ...(resolvedProfile ? { profile: resolvedProfile } : {}),
        ...(coordinator ? { coordinator } : {}),
      });
      return { sessionId };
    };
    // A revived record becomes an ordinary fixture session, which is what the
    // real server does: it reopens the journal the record names.
    reviveSession = async (record) => {
      const at = dormantRecords.findIndex((held) => held.sessionId === record.sessionId);
      if (at >= 0) dormantRecords.splice(at, 1);
      await registerFixtureSession(
        record.sessionId,
        record.name,
        record.cwd,
        false,
        workspaces.find((w) => w.id === record.workspaceId),
        { createdAt: record.createdAt },
      );
    };
    for (let index = 0; index < sessionCount; index += 1) {
      await registerFixtureSession(
        `s${index + 1}`,
        sessionProfiles[index]?.name ?? `session-${index + 1}`,
        path.join(workspaces[index % workspaces.length]!.root, `s${index + 1}`),
        index === 0,
        workspaces[index % workspaces.length],
        {
          ...(coordinatorSessionIndices.includes(index) ? { coordinator: true } : {}),
          ...(sessionProfiles[index] ? { profile: sessionProfiles[index].profile } : {}),
        },
      );
    }
    for (let index = 0; index < dormantSessionCount; index += 1) {
      const id = `d${index + 1}`;
      dormantTranscriptEntries.set(id, [
        {
          type: 'message',
          id: `${id}-user`,
          message: { role: 'user', content: `resume ${id} from the saved thread` },
        },
        {
          type: 'message',
          id: `${id}-assistant`,
          message: { role: 'assistant', content: `saved history for ${id}` },
        },
      ]);
      dormantRecords.push({
        sessionId: id,
        workspaceId: workspaces[index % workspaces.length]!.id,
        cwd: path.join(workspaces[index % workspaces.length]!.root, id),
        name: `dormant-${index + 1}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      });
    }

    const web = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: headless.url,
      headlessToken: E2E_HEADLESS_TOKEN,
      webHost: createNodeWebServerHost(),
    });

    try {
      await use({
        sessions,
        workspaces,
        hostConfigFile,
        holdSessionComposition,
        session: sessions[0]!,
        workflowHome,
        get feedback() {
          const feedback = resolveFeedback();
          if (!feedback) throw new Error('po/feedback-root not bound in browser fixture');
          return feedback;
        },
        get approvals() {
          const approvals = resolveApprovals();
          if (!approvals) throw new Error('po/approval-root not bound in browser fixture');
          return approvals;
        },
        seedWorkflowRun: async (fixture) => seedWorkflowRun(await requireWorkflowStore(), workflowHome, fixture),
        moveWorkflowRun: async (fixture, from, to, recordPatch) =>
          moveSeededWorkflowRun(await requireWorkflowStore(), workflowHome, fixture, from, to, recordPatch),
        listSeededWorkflowRuns: async (workspace) =>
          (await requireWorkflowStore()).listRuns({
            authorityId: workflowHome,
            ...(workspace !== undefined ? { workspaceId: workspace } : {}),
          }),
        runnerStore: path.join(
          sessionTempDirectory({
            path,
            sessionId: 's1',
            homeDirectory: root,
            environment,
            temporaryDirectory: fs.realpathSync(teamTemp),
          }),
          'po-runner',
        ),
        agentDir,
        teamTemp,
        publishSessionEvent: (type, sessionId, payload) => {
          if (type === 'subagent_runs') fixtureRunPages.set(sessionId, payload);
          publishDirectEvent(type, sessionId, payload);
        },
        notifyRemoteChange: () => hub.bumpRevision?.('host:remote'),
        publishPendingSetups: (sessionId, pending) => hub.setPendingSessionSetups?.(sessionId, pending),
        publishAsks: (sessionId, count, source) => hub.setSessionPendingAsks?.(sessionId, count, source),
        channels,
        pluginStyleCount,
        republishShell,
        url: web.url,
        sessionUrl: sessions[0] === undefined ? web.url : `${web.url}/session/${sessions[0].id}`,
      });
    } finally {
      // Close pages opened through context.newPage() before stopping their HTTP server.
      for (const page of context.pages()) await page.close();
      await web.close();
      for (const server of sessionApis.values()) await server.close();
      await headless.close();
      for (const session of sessions) await session.close();
      await webCompositions.close();
      fs.rmSync(root, { recursive: true, force: true });
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousWorkflowHome === undefined) delete process.env.WORKFLOW_MCP_HOME;
      else process.env.WORKFLOW_MCP_HOME = previousWorkflowHome;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousPoHome === undefined) delete process.env.PO_HOME;
      else process.env.PO_HOME = previousPoHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  },
});

export { expect } from '@playwright/test';
