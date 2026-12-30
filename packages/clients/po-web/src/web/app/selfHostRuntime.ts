import { t } from '@agimon-ai/po-core/web';
import {
  sessionsStore,
  setDefaultHostId,
  setWorkspaceHostLabel,
  teamPageUrl,
  invalidateAccountRelays,
  webPluginCompositionStore,
  workspacesStore,
  type CloudHub,
  type CloudHubSnapshot,
} from '@agimon-ai/po-web-dashboard';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import { CLOUD_HOST_ID, CLOUD_PROXY_PREFIX, type CloudAccountStatus, type PoDesktopCloud } from '../../types/cloud';
import type { SessionWebComposition } from '../../types/hub';
import { refreshClientDeviceName } from '../lib/clientIdentity';
import { clientLogger } from '../lib/clientLogger';
import { cloudRequest, createProxiedCloudHub, publishToCockpit } from '../lib/cloudPageStore';
import type { WebCompositionSource } from '../lib/pluginRuntime';
import {
  cloudHostRuntime,
  cloudSessionKey,
  isCloudId,
  watchCloudHostEvents,
  watchCloudSessionChannels,
} from './cloudRuntime';
import { startProtocolRuntime, type ProtocolRuntime } from './protocolRuntime';

// Match the sign-in page. A notification never carries an identity or grants access:
// discard the old runtime and bootstrap again from same-origin cookies.
const AUTH_CHANGE = 'po-auth';
let authChannel: BroadcastChannel | undefined;

function notifyIdentityChange() {
  if (typeof window === 'undefined') return;
  try {
    const channel = authChannel ?? new window.BroadcastChannel(AUTH_CHANGE);
    channel.postMessage(1);
    if (!authChannel) channel.close();
  } catch {
    // Storage events also reach tabs where channels are disabled.
  }
  try {
    window.localStorage.setItem(AUTH_CHANGE, '1');
    window.localStorage.removeItem(AUTH_CHANGE);
  } catch {
    // Private browsing may deny storage. Never interrupt sign-out.
  }
}

export function watchIdentityChanges(reload = () => window.location.reload()) {
  if (typeof window === 'undefined') return () => undefined;
  let pending = false;
  const refresh = () => {
    if (pending) return;
    pending = true;
    invalidateAccountRelays();
    reload();
  };
  const storage = (event: StorageEvent) => {
    if (event.key === AUTH_CHANGE && event.newValue === '1') refresh();
  };
  window.addEventListener('storage', storage);
  let channel: BroadcastChannel | undefined;
  try {
    channel = new window.BroadcastChannel(AUTH_CHANGE);
    channel.onmessage = (event) => {
      if (event.data === 1) refresh();
    };
    authChannel = channel;
  } catch {
    // Keep the storage fallback.
  }
  return () => {
    window.removeEventListener('storage', storage);
    channel?.close();
    if (authChannel === channel) authChannel = undefined;
  };
}

/** The marker a self-hosted Po Worker adds to the shell it serves (po-cloudflare `SELF_HOST_META`). */
export const SELF_HOST_META_NAME = 'po-self-host';
/**
 * The `window.poDesktop.platform` this shell sets, so the bundled template (which cannot import po-web) hides
 * remote access, which needs a local hub's tunnel.
 */
export const SELF_HOST_PLATFORM = 'self-host';
/** The sign-in server's bootstrap (po-core `AUTH_BOOTSTRAP_PATH`): who is signed in and the team they act in. */
export const AUTH_BOOTSTRAP_ROUTE = '/api/auth/bootstrap';
/** The Worker's owner sign-in route; GET reports it, DELETE signs out. */
export const OWNER_SESSION_ROUTE = '/api/owner/session';
/**
 * The Worker's sign-in page. Under `/api/` because a paired service worker answers every other navigation
 * (`/sign-in` included) from its verified cache, which would loop back into this shell.
 */
export const SIGN_IN_ROUTE = '/api/owner/sign-in';
/** The static composition the Worker build writes beside its plugin files (po-cloudflare `scripts/buildPlugins.mjs`). */
export const STATIC_COMPOSITIONS_ROUTE = '/plugins/compositions.json';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Whether this page is a self-hosted Worker's shell. A loopback page is always the local cockpit, so a marker
 * there can never switch off its sealed local-hub path.
 */
export function isSelfHostPage(
  doc: Pick<Document, 'querySelector'> = document,
  location: Pick<Location, 'hostname'> = window.location,
): boolean {
  if (LOOPBACK_HOSTS.has(location.hostname)) return false;
  return doc.querySelector(`meta[name="${SELF_HOST_META_NAME}"]`) !== null;
}

/**
 * The Cloud page's bridge on a self-hosted Worker. The Worker's own sign-in page already admitted this page,
 * so there is no email step; signing out ends the owner cookie and returns to that page, and a status that
 * reports the page signed out (a cached shell after the cookie ended) goes there too.
 */
export function createSelfHostBridge(
  request: typeof fetch = cloudRequest,
  leave: (path: string) => void = (path) => window.location.assign(path),
): PoDesktopCloud {
  const refuse = () => Promise.reject(new Error('Sign in with the attach token on the sign-in page.'));
  // Hosted shells let the gateway choose its sign-in URL; paired self-hosted shells need the network-only route.
  const signIn = teamPageUrl() ? '/' : SIGN_IN_ROUTE;
  // A cookie change in another tab must not silently retarget this shell's live sockets and HTTP clients.
  let pinnedOrg: string | undefined;
  const admitted = (account: CloudAccountStatus): CloudAccountStatus => {
    if ((pinnedOrg && account.org !== pinnedOrg) || (signIn === '/' && !account.org))
      throw new Error('Po Cloud organization changed or unavailable. Reload to reconnect.');
    pinnedOrg = account.org;
    return account;
  };
  return {
    signIn: refuse,
    openSignIn: refuse,
    waitForSignIn: refuse,
    cancelSignIn: async () => undefined,
    async status() {
      // The sign-in server says who this is and which team they act in. Someone on no team keeps their own
      // Personal space, which the account status below names.
      const bootstrap = await request(AUTH_BOOTSTRAP_ROUTE);
      if (bootstrap.ok && bootstrap.headers.get('content-type')?.includes('json')) {
        const { issuer, session } = (await bootstrap.json()) as {
          issuer?: unknown;
          session?: { userId?: string; email?: string; org?: string | null; orgName?: string | null } | null;
        };
        if (typeof issuer === 'string' && session?.org)
          return admitted({
            signedIn: true,
            issuer,
            ...(typeof session.userId === 'string' ? { subject: session.userId } : {}),
            ...(session.email ? { email: session.email } : {}),
            org: session.org,
            ...(session.orgName ? { team: session.orgName } : {}),
          });
      }
      const account = await request('/api/auth/account-status');
      if (account.ok && account.headers.get('content-type')?.includes('json')) {
        const status = (await account.json()) as CloudAccountStatus;
        if (status.signedIn && typeof status.issuer === 'string') return admitted(status);
      }
      const response = await request(OWNER_SESSION_ROUTE);
      if (!response.ok) throw new Error(`Po answered ${response.status}.`);
      const body = (await response.json()) as { signedIn?: unknown };
      if (body.signedIn !== true) leave(signIn);
      return body.signedIn === true ? admitted({ signedIn: true }) : { signedIn: false };
    },
    async signOut() {
      invalidateAccountRelays();
      const response = await request(OWNER_SESSION_ROUTE, { method: 'DELETE' });
      if (!response.ok) throw new Error(`Po answered ${response.status}.`);
      notifyIdentityChange();
      leave(signIn);
      return { signedIn: false };
    },
  };
}

/** The static `compositions.json` artefact keeps the `/api/compositions` wire key `host` for the host mount. */
type SlotOwnership = {
  packageName: string;
  assetPaths: string[];
  stylePaths: string[];
  channels: string[];
};

type StaticComposition = SessionWebComposition & { slotOwnership?: Record<string, SlotOwnership> };
export type StaticCompositions = Record<'host' | 'workspace' | 'session', StaticComposition>;

/** Only subtract signed-build contributions, never accept asset URLs from the mutable settings APIs. */
function filterStaticComposition(composition: StaticComposition, inactive: ReadonlySet<string>): StaticComposition {
  const removed = new Set(
    Object.entries(composition.slotOwnership ?? {})
      .filter(([, owner]) => inactive.has(owner.packageName))
      .map(([slot]) => slot),
  );
  if (removed.size === 0) return composition;
  const owners = Object.entries(composition.slotOwnership ?? {});
  const keepPaths = (key: 'assetPaths' | 'stylePaths' | 'channels') => {
    const kept = new Set(owners.filter(([slot]) => !removed.has(slot)).flatMap(([, owner]) => owner[key]));
    const dropped = new Set(owners.filter(([slot]) => removed.has(slot)).flatMap(([, owner]) => owner[key]));
    return composition[key].filter((path) => !dropped.has(path) || kept.has(path));
  };
  const plugins = (composition.plugins ?? composition.pluginEntries.map(([slot]) => slot)).filter(
    (slot) => !removed.has(slot),
  );
  return {
    ...composition,
    id: `${composition.id}:active:${JSON.stringify(plugins)}`,
    plugins,
    pluginEntries: composition.pluginEntries.filter(([slot]) => !removed.has(slot)),
    assetPaths: keepPaths('assetPaths'),
    stylePaths: keepPaths('stylePaths'),
    channels: keepPaths('channels'),
  };
}

function emptyCompositions(): StaticCompositions {
  const empty: SessionWebComposition = {
    id: 'none',
    revision: 1,
    manifestUrl: STATIC_COMPOSITIONS_ROUTE,
    rawAssetBaseUrl: '/plugins',
    verifiedAssetBaseUrl: '/plugins',
    pluginEntries: [],
    assetPaths: [],
    stylePaths: [],
    channels: [],
    plugins: [],
  };
  return { host: empty, workspace: empty, session: empty };
}

/**
 * The Worker's plugin composition, read once per page and again after a failed read. A build without one answers
 * with the single-page fallback (HTML, not JSON) or a 404, so the shell runs with no plugins instead of failing.
 */
export function createStaticCompositions(request: typeof fetch = cloudRequest): () => Promise<StaticCompositions> {
  let pending: Promise<StaticCompositions> | undefined;
  let mutable = false;
  const read = async (): Promise<StaticCompositions> => {
    const response = await request(STATIC_COMPOSITIONS_ROUTE, { credentials: 'same-origin', cache: 'no-store' });
    if (response.status === 404 || !response.headers.get('content-type')?.includes('json')) return emptyCompositions();
    if (!response.ok) throw new Error(`Po answered ${response.status} for its web plugins.`);
    const value = (await response.json()) as
      | (Partial<StaticCompositions> & {
          localePacks?: Record<string, string>;
          packageLocales?: Record<string, NonNullable<SessionWebComposition['localeCatalogs']>>;
        })
      | null;
    if (value && 'global' in value) throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
    if (!value?.host || !value.workspace || !value.session) throw new Error('Invalid web plugin composition.');
    const selectLocales = (host: StaticComposition, inactive: ReadonlySet<string>): StaticComposition => {
      if (value.localePacks === undefined || value.packageLocales === undefined) return host;
      const tags = new Set(
        Object.entries(value.localePacks).flatMap(([name, tag]) => (inactive.has(name) ? [] : [tag])),
      );
      const catalogs = Object.entries(value.packageLocales).filter(([name]) => !inactive.has(name));
      return {
        ...host,
        localeCatalogs: Object.fromEntries(
          [...tags].map((tag) => [tag, Object.assign({}, ...catalogs.map(([, byTag]) => byTag[tag]))]),
        ),
      };
    };
    const compositions = {
      host: selectLocales(value.host, new Set()),
      workspace: value.workspace,
      session: value.session,
    };
    if (!Object.values(compositions).some((composition) => composition.slotOwnership)) return compositions;
    const get = async (path: string) => {
      const result = await request(`${CLOUD_PROXY_PREFIX}/api/${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!result.ok) throw new Error(`Po answered ${result.status} for plugin activation.`);
      return result.json();
    };
    const catalog = (await get('plugins/marketplace/catalog')) as {
      supportedScopes?: string[];
      layers: { tier: string; packages: string[] }[];
      nativeFeedbackAllowed?: boolean;
      reviewedRuntimeWeb?: { organization: string };
    };
    const feedback = '@agimon-ai/po-user-feedback';
    const denied = new Set([feedback]);
    // Older catalogs describe installation, not host activation.
    if (catalog.supportedScopes?.length !== 1 || catalog.supportedScopes[0] !== 'host')
      return {
        host: filterStaticComposition(compositions.host, denied),
        workspace: filterStaticComposition(compositions.workspace, denied),
        session: filterStaticComposition(compositions.session, denied),
      };
    const presets = (await get('settings/presets')) as {
      defaultPreset: string;
      alwaysIncluded: string[];
      presets: { name: string; layers: { packages: string[] }[] }[];
    };
    const active = new Set([
      ...presets.alwaysIncluded,
      ...(presets.presets
        .find(({ name }) => name === presets.defaultPreset)
        ?.layers.flatMap(({ packages }) => packages) ?? []),
      ...catalog.layers
        .filter(({ tier }) => tier === 'foundation' || tier === 'core')
        .flatMap(({ packages }) => packages),
    ]);
    const inactive = new Set(catalog.layers.flatMap(({ packages }) => packages).filter((name) => !active.has(name)));
    if (catalog.nativeFeedbackAllowed !== true || !active.has(feedback)) inactive.add(feedback);
    if (catalog.nativeFeedbackAllowed !== undefined) mutable = true;
    const filtered = {
      host: selectLocales(filterStaticComposition(value.host, inactive), inactive),
      workspace: filterStaticComposition(value.workspace, inactive),
      session: filterStaticComposition(value.session, inactive),
    };
    if (catalog.nativeFeedbackAllowed === true || catalog.reviewedRuntimeWeb === undefined) return filtered;
    mutable = true;
    const organization = catalog.reviewedRuntimeWeb.organization;
    if (typeof organization !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(organization))
      throw new Error('Invalid reviewed plugin organization.');
    const web = (await get('settings/reviewed-runtime-plugins/web')) as {
      organization?: unknown;
      plugins?: { release: string; packageName: string; sha256: string }[];
    };
    if (
      web.organization !== organization ||
      !Array.isArray(web.plugins) ||
      web.plugins.length > 1 ||
      web.plugins.some(
        (plugin) =>
          !/^[a-f0-9]{64}$/.test(plugin.release) ||
          !/^[a-f0-9]{64}$/.test(plugin.sha256) ||
          plugin.packageName !== '@agimon-ai/po-user-feedback',
      )
    )
      throw new Error('Invalid reviewed plugin composition.');
    if (web.plugins.length === 0) return filtered;
    const reviewed = web.plugins.map((plugin) => ({
      slot: `reviewed-feedback:${plugin.release}`,
      entry: `${CLOUD_PROXY_PREFIX}/api/settings/reviewed-runtime-plugins/assets/${encodeURIComponent(organization)}/${plugin.release}.js`,
    }));
    const merge = (composition: SessionWebComposition): SessionWebComposition => {
      const absolute = (path: string) => `${composition.verifiedAssetBaseUrl}${path}`;
      return {
        ...composition,
        id: `${composition.id}:reviewed:${organization}:${reviewed.map(({ slot }) => slot).join(',')}`,
        rawAssetBaseUrl: '',
        verifiedAssetBaseUrl: '',
        plugins: [...(composition.plugins ?? []), ...reviewed.map(({ slot }) => slot)],
        pluginEntries: [
          ...composition.pluginEntries.map(([slot, entry]): [string, string] => [slot, absolute(entry)]),
          ...reviewed.map(({ slot, entry }): [string, string] => [slot, entry]),
        ],
        assetPaths: [...composition.assetPaths.map(absolute), ...reviewed.map(({ entry }) => entry)],
        stylePaths: composition.stylePaths.map(absolute),
      };
    };
    return { host: merge(filtered.host), workspace: merge(filtered.workspace), session: merge(filtered.session) };
  };
  return () => {
    pending ??= read().then(
      (value) => {
        // Installed reviewed releases can change without rebuilding the static shell.
        if (mutable) pending = undefined;
        return value;
      },
      (error: unknown) => {
        pending = undefined;
        throw error instanceof Error ? error : new Error(String(error));
      },
    );
    return pending;
  };
}

/** Resolves once the rail holds its first workspace list. */
function workspacesListed(): Promise<void> {
  if (workspacesStore.state.hydrated) return Promise.resolve();
  return Effect.runPromise(
    Effect.callback<void>((resume) => {
      if (workspacesStore.state.hydrated) {
        resume(Effect.void);
        return;
      }
      const subscription = workspacesStore.subscribe(() => {
        if (!workspacesStore.state.hydrated) return;
        subscription.unsubscribe();
        resume(Effect.void);
      });
      return Effect.sync(() => subscription.unsubscribe());
    }),
  );
}

/** The host's saved `web.template` and `web.backdrop`, which a hub would put in its template decision. */
export type HostWebChoice = { id?: string; backdrop?: string };

const HOST_WEB_CHOICE_ROUTE = `${CLOUD_PROXY_PREFIX}/api/settings?repoRoot=&key=web.template&key=web.backdrop`;

/**
 * Reads the Worker's saved layout and background. A failed read keeps the default layout instead of failing the
 * plugin runtime. ponytail: host scope only; a per-workspace layout needs the hub's server-side decision.
 */
export async function readHostWebChoice(request: typeof fetch = cloudRequest): Promise<HostWebChoice> {
  try {
    const response = await request(HOST_WEB_CHOICE_ROUTE);
    if (!response.ok) throw new Error(`Po answered ${response.status}.`);
    const body = (await response.json()) as { values?: Record<string, { value?: unknown } | undefined> };
    const id = body.values?.['web.template']?.value;
    const backdrop = body.values?.['web.backdrop']?.value;
    return {
      ...(typeof id === 'string' && id.length > 0 ? { id } : {}),
      ...(typeof backdrop === 'string' && backdrop.length > 0 ? { backdrop } : {}),
    };
  } catch (error) {
    clientLogger.warn('Po layout choice unavailable; using the default layout.', error);
    return {};
  }
}

/**
 * The Worker's composition for the plugin runtime: the host mount, one mount per listed workspace, and the saved
 * layout. The first read waits for the first list: a session focus joins a read already in flight, and a read taken
 * before the list would leave the session's workspace unmounted.
 */
export function selfHostCompositionSource(
  compositions: () => Promise<StaticCompositions>,
  readChoice: () => Promise<HostWebChoice> = readHostWebChoice,
): WebCompositionSource {
  return {
    sameOrigin: true,
    async read() {
      const [{ host, workspace }, choice] = await Promise.all([compositions(), readChoice(), workspacesListed()]);
      return {
        host,
        workspaces: workspacesStore.state.order.map((id) => ({ id, webComposition: workspace })),
        template: { ...choice, mount: { scope: 'host' } },
      };
    },
  };
}
/**
 * Hub requests over the Worker's `/hosts/cloud` routes: same-origin, with the owner cookie and the CSRF header.
 * Paths only; the hub client never sends another origin's URL through here.
 */
const workerHubTransport = {
  active: () => false,
  fetch: (input: string, init?: RequestInit) =>
    cloudRequest(input.startsWith('/') ? `${CLOUD_PROXY_PREFIX}${input}` : input, init),
};

type AttentionSeen = ReadonlyMap<string, { approvals: number; awaiting: boolean }>;

/**
 * Browser alerts for a new list: a session whose open approvals grew, or which began waiting on a dialog. The
 * Worker sends no per-session alerts to a page that is not watching that session, so the polled list is the
 * source. The first list only records what is already waiting, and `watching` (the session the person is
 * looking at) never alerts.
 */
export function attentionAlerts(
  seen: AttentionSeen | undefined,
  sessions: CloudHubSnapshot['sessions'],
  watching: string | undefined,
): {
  seen: AttentionSeen;
  alerts: { sessionId: string; entryId: string; title: string; body: string; name: string }[];
} {
  const next = new Map<string, { approvals: number; awaiting: boolean }>();
  const alerts: { sessionId: string; entryId: string; title: string; body: string; name: string }[] = [];
  for (const session of sessions) {
    const now = { approvals: session.pendingApprovalCount ?? 0, awaiting: session.awaitingInput === true };
    next.set(session.id, now);
    const before = seen?.get(session.id) ?? { approvals: 0, awaiting: false };
    if (seen === undefined || session.id === watching) continue;
    if (now.approvals > before.approvals)
      alerts.push({
        sessionId: session.id,
        entryId: `approval:${now.approvals}`,
        title: t('webClient.attention.approvalTitle', 'Approval needed'),
        body:
          now.approvals === 1
            ? t('webClient.attention.approvalOne', 'A request is waiting for your approval.')
            : t('webClient.attention.approvalOther', '{count} requests are waiting for your approval.', {
                count: now.approvals,
              }),
        name: session.name,
      });
    if (now.awaiting && !before.awaiting)
      alerts.push({
        sessionId: session.id,
        entryId: 'input',
        title: t('webClient.attention.inputTitle', 'Input needed'),
        body: t('webClient.attention.inputBody', 'The agent is waiting for your answer.'),
        name: session.name,
      });
  }
  return { seen: next, alerts };
}
/**
 * The self-hosted cockpit. The Worker is the only host: hub requests (create, delete, list) go to its
 * `/hosts/cloud` routes, the cloud list feeds the rail, and the focused cloud session gets its own protocol
 * runtime. With `plugins`, the page's plugin runtime mounts the focused session; without, no plugins load and the
 * bundled template renders without a server composition.
 */
export function startSelfHostRuntime(
  options: {
    hub?: CloudHub;
    publish?: (snapshot: CloudHubSnapshot) => void;
    focusRuntime?: (workspaceId: string, sessionId: string) => ProtocolRuntime;
    plugins?: { focus: (sessionId: string | null, workspaceId?: string) => void };
  } = {},
): () => void {
  const hub = options.hub ?? createProxiedCloudHub(window.location);
  const publish = options.publish ?? publishToCockpit;
  const focusRuntime =
    options.focusRuntime ??
    ((workspaceId: string, sessionId: string): ProtocolRuntime => {
      const runtime = startProtocolRuntime(
        window.location,
        undefined,
        undefined,
        cloudHostRuntime(window.location, workspaceId, sessionId),
      );
      // The session's extension channels, such as the Agents tab's runs, come over the same connection.
      const stopChannels = watchCloudSessionChannels(runtime.client, sessionId);
      return {
        ...runtime,
        stop() {
          stopChannels();
          runtime.stop();
        },
      };
    });
  // Host-less creations (the + menu, the add-workspace dialog) belong to the Worker, like the listed entries.
  setDefaultHostId(CLOUD_HOST_ID);
  setWorkspaceHostLabel(CLOUD_HOST_ID, 'This Worker');
  const unbindDefault = bindBrowserTransport(workerHubTransport);
  const unbindCloud = bindBrowserTransport(workerHubTransport, CLOUD_HOST_ID);
  const ready = { phase: 'ready' as const };
  const { plugins } = options;
  if (plugins === undefined)
    webPluginCompositionStore.setState(() => ({
      ...ready,
      mounts: { host: ready },
      template: { mount: { scope: 'host' } },
    }));
  let focused: { key: string; runtime: ProtocolRuntime } | undefined;
  const sync = (): void => {
    const { activeId, byId } = sessionsStore.state;
    const target = activeId !== null && isCloudId(activeId) ? byId[activeId] : undefined;
    if (
      target?.summary.workspaceId !== undefined &&
      focused?.key === cloudSessionKey(target.summary.workspaceId, target.summary.id)
    )
      return;
    focused?.runtime.stop();
    focused = undefined;
    // Before the list names its workspace the socket has no address; the next snapshot binds it.
    if (target?.summary.workspaceId === undefined) {
      plugins?.focus(null);
      return;
    }
    const { workspaceId, id } = target.summary;
    if (plugins !== undefined) plugins.focus(id, workspaceId);
    // No plugins load, so the focused session's workspace and session scopes are ready as they are;
    // left unset, the session view reads them as a missing composition and reports activity as failed.
    else
      webPluginCompositionStore.setState((state) => ({
        ...state,
        mounts: { ...state.mounts, [`workspace:${workspaceId}`]: ready, [`session:${id}`]: ready },
      }));
    const runtime = focusRuntime(workspaceId, id);
    focused = { key: cloudSessionKey(workspaceId, id), runtime };
    runtime.focus(id);
  };
  let seen: AttentionSeen | undefined;
  const stopPolling = hub.poll({
    onSnapshot(snapshot) {
      // A refreshed host list also refreshes the local device's canonical display name.
      void refreshClientDeviceName(() => cloudRequest(`${CLOUD_PROXY_PREFIX}/api/client-devices`)).catch(
        (error: unknown) => clientLogger.warn('Optional device-name refresh failed.', error),
      );
      // Count-only summary snapshots update badges only (via publish); never raise alerts without an identified event.
      const looking =
        typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus()
          ? (sessionsStore.state.activeId ?? undefined)
          : undefined;
      const result = attentionAlerts(seen, snapshot.sessions, looking);
      seen = result.seen;
      publish(snapshot);
      sync();
    },
    onError: (error) => clientLogger.error('Po list failed.', error),
    // The Worker says when the list changed; polling stays as the fallback.
    subscribe: (refresh) => watchCloudHostEvents(window.location, refresh),
  });
  const stopIdentity = watchIdentityChanges();
  const subscription = sessionsStore.subscribe(sync);
  return () => {
    stopIdentity();
    stopPolling();
    subscription.unsubscribe();
    unbindCloud();
    unbindDefault();
    setDefaultHostId(undefined);
    setWorkspaceHostLabel(CLOUD_HOST_ID, undefined);
    focused?.runtime.stop();
    focused = undefined;
  };
}
