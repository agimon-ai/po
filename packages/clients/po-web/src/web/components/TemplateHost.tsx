import {
  HOST_SLOTS,
  PO_REGIONS,
  t,
  useT,
  type WebPluginMount,
  type WebTemplateContribution,
} from '@agimon-ai/po-core/web';
import { createTeamClient, teamRequestOver } from '@agimon-ai/po-identity/team';
import {
  Button,
  CheckIcon,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  EmptyState,
  GlobeIcon,
  LoadingState,
  Label,
  SettingsPage,
  SettingsHeader,
  SettingsTitle,
  SettingsDescription,
} from '@agimon-ai/po-web-components';
import {
  backdropId,
  accountStore,
  sessionsStore,
  dashboardStateFor,
  setShellAccountBootstrap,
  resetShellAccountBootstrap,
  bindBrowserAccount,
  bindTeam,
  isSelfHostShell,
  teamPageUrl,
  hostWebTemplateCatalog,
  webPluginCompositionStore,
  webPluginMountState,
  reloadWebTemplateDecision,
  retryWebPluginCompositions,
  type InstalledWebTemplate,
  resolveBackdrop,
  resolveWebTemplate,
  refreshTemplateConfiguration,
  saveTemplateDefault,
  runningTemplateStore,
  useTemplateGraphics,
  useTemplateSaveOwner,
  usePluginSlotProps,
  firstRun,
  useTemplateConfiguration,
  useWebPluginRegistry,
  traceProfilerRender,
  hostSlotFills,
} from '@agimon-ai/po-web-dashboard';
import {
  CoordinationHostInventory,
  OrganizationNavigation,
  PluginSurface,
  ToolRendererBoundary,
} from '@agimon-ai/po-web-dashboard/views';
import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { FetchHttpClient } from 'effect/http';
import {
  Component,
  Profiler,
  type ComponentProps,
  type ReactNode,
  useMemo,
  type ChangeEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { CLOUD_PAGE_ROUTE, type CloudAccountStatus } from '../../types/cloud';
import { defaultWebLogger, type WebLogger } from '../../types/logger';
import { browserAccountClient } from '../lib/browserRegistration';
import { cloudRequest } from '../lib/cloudPageStore';
import { readGlobalSettingsForm, setGlobalSettingsField, setGlobalSettingsModes } from '../lib/globalSettingsYaml';
import {
  WebPluginPackagesContext,
  admittedHomeHosts,
  retryHostInventory,
  hostDirectory,
  focusWebPluginStyles,
} from '../lib/pluginRuntime';
import { getShellCloud, getShellPlatform } from '../lib/shellContext';

const HOST_MOUNT = { scope: 'host' } as const;
class TemplateBoundary extends Component<{ children: ReactNode; onFailure(): void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(): void {
    this.props.onFailure();
  }
  render(): ReactNode {
    if (this.state.failed) return null;
    // React times the template app; reports only in dev and profiling builds.
    return (
      <Profiler id="webTemplate" onRender={traceProfilerRender}>
        {this.props.children}
      </Profiler>
    );
  }
}

/**
 * What a person's own package adds to every template: one backdrop behind the app and ambient
 * fills, such as music, that stay mounted across routes and template changes. Global fills only,
 * so switching sessions never restarts them. Only the chosen backdrop renders: installing a package
 * never switches the background on its own.
 */
function HostLayers({ choice }: { choice: string | undefined }) {
  useWebPluginRegistry();
  const props = usePluginSlotProps(null);
  const fill = resolveBackdrop(
    hostSlotFills(HOST_SLOTS.backdrop).filter((candidate) => candidate.component !== undefined),
    choice,
  );
  const Backdrop = fill?.component;
  // Templates read this to let the backdrop show through their main surfaces.
  useLayoutEffect(() => {
    if (!Backdrop) return;
    document.documentElement.dataset.poBackdrop = 'on';
    return () => {
      delete document.documentElement.dataset.poBackdrop;
    };
  }, [Backdrop]);
  return (
    <>
      {fill && Backdrop ? (
        <div
          aria-hidden
          data-po-region={PO_REGIONS.backdrop}
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
        >
          <ToolRendererBoundary key={backdropId(fill)} toolName={backdropId(fill)}>
            {(failed) => (failed ? null : <Backdrop {...props} />)}
          </ToolRendererBoundary>
        </div>
      ) : null}
      <div hidden data-testid="ambient">
        <PluginSurface slot={HOST_SLOTS.ambient} sessionId={null} />
      </div>
    </>
  );
}

type AppProps = ComponentProps<WebTemplateContribution['app']>;

function useHostInventory() {
  const packages = useContext(WebPluginPackagesContext);
  const directory = useStore(hostDirectory);
  const worker = isSelfHostShell();
  useLayoutEffect(() => {
    if (worker || hostDirectory.state.refresh) return;
    hostDirectory.setState((state) => ({ ...state, status: 'loading' }));
    retryHostInventory();
  }, [worker]);
  const inventory = useMemo<NonNullable<AppProps['hostInventory']>>(
    () => ({
      status: worker ? 'available' : directory.status,
      hosts: admittedHomeHosts(worker ? [] : directory.hosts, packages).map((host) => ({
        ...host,
        connectivity: directory.connectivity.get(host.id) ?? 'offline',
      })),
      retry: directory.refresh ?? retryHostInventory,
    }),
    [worker, directory, packages],
  );
  useLayoutEffect(() => {
    const store = dashboardStateFor<AppProps['hostInventory']>('hosts/inventory', undefined);
    store.setState(() => inventory);
  }, [inventory]);
  return inventory;
}

/** Only the complete app is replaced. Runtime, routing and durable state remain above it. */
export function TemplateHost({
  mount = HOST_MOUNT,
  orgChart = false,
  missingSessionNotice,
  logger = defaultWebLogger,
}: {
  mount?: WebPluginMount;
  orgChart?: boolean;
  missingSessionNotice?: AppProps['missingSessionNotice'];
  logger?: WebLogger;
}) {
  const t = useT();
  const revision = useWebPluginRegistry();
  // Selected field by field: another mount's phase change must not re-render the whole app.
  const decision = useStore(webPluginCompositionStore, (state) => state.template);
  const templateError = useStore(webPluginCompositionStore, (state) => state.templateError);
  // The server choice survives navigation and reconnects; the route only scopes contributions and styles.
  const templateMount = decision?.mount ?? HOST_MOUNT;
  const workspaceId = templateMount.scope === 'workspace' ? templateMount.workspaceId : undefined;
  const readiness = {
    phase: useStore(webPluginCompositionStore, (state) => webPluginMountState(templateMount, state).phase),
    error: useStore(webPluginCompositionStore, (state) => webPluginMountState(templateMount, state).error),
  };
  const [failures, setFailures] = useState<WebTemplateContribution[]>([]);
  // Selection is host-only; workspaces only contribute templates to the host list.
  const catalog = hostWebTemplateCatalog(workspaceId);
  const failed = catalog.templates
    .filter((entry) => failures.some((failure) => failure.id === entry.id && failure.app === entry.app))
    .map((entry) => entry.id);
  const hostInventory = useHostInventory();
  const homeHosts = hostInventory.hosts;
  const hostManagement = isSelfHostShell() || hostInventory.status === 'error' ? 'unavailable' : hostInventory.status;
  // Po Desktop's window controller is the account's one reader and pushes it to the store, so Settings and the rail
  // match; elsewhere (a self-hosted Worker's shell) this watches its own bridge.
  const desktop = getShellPlatform() === 'desktop' && getShellCloud() !== undefined;
  const pushed = useStore(accountStore, (state) => state.account);
  const checked = useStore(accountStore, (state) => state.checked);
  const [ownSettled, setOwnSettled] = useState(() => getShellCloud() === undefined);
  const [own, setOwn] = useState<CloudAccountStatus>({ signedIn: false });
  const account = desktop ? (pushed ?? { signedIn: false }) : own;
  const accountSettled = desktop ? checked : ownSettled;
  const epochs = useStore(sessionsStore, (state) => state.hostAuthOwnerEpochs);
  const email = account.email?.trim();
  const ownerSignal = useMemo<NonNullable<AppProps['ownerSignal']>>(() => {
    const authGeneration = JSON.stringify(epochs ?? {});
    if (accountSettled && account.signedIn && email && email !== 'signed-in') {
      return {
        status: 'verified-account',
        ownerKey: JSON.stringify([account.issuer, account.org, account.team, email]),
        authGeneration,
      };
    }
    const local =
      getShellPlatform() === undefined &&
      getShellCloud() === undefined &&
      ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
    return { status: local ? 'local-only' : 'unresolved', authGeneration };
  }, [accountSettled, account.signedIn, account.issuer, account.org, account.team, email, epochs]);
  const { template: requested, warning } = resolveWebTemplate(catalog.templates, decision?.id, failed);
  const [selected, setSelected] = useState<{ revision: number; template?: InstalledWebTemplate }>({ revision: 0 });
  const selectedTemplate = selected.template;
  const selectedFailed =
    selectedTemplate !== undefined &&
    failures.some((failure) => failure.id === selectedTemplate.id && failure.app === selectedTemplate.app);
  const loadError = templateError ?? readiness.error;
  const hasLoadError = readiness.phase === 'error' || loadError !== undefined;
  // A verified scope must wait for healthy bootstrap, but an error can immediately
  // render the bundled fallback while the failed request is retried.
  const loading =
    !hasLoadError && (decision === undefined || readiness.phase === 'idle' || readiness.phase === 'loading');
  const checkOwner = useMemo(() => ({ decision, ownerSignal }), [decision, ownerSignal]);
  // Session slot revisions are not new launches. Keep the admitted WebGL check
  // tied to the launch and owner; the hook also keys on app, plugin and profile.
  const launch = useMemo(
    () => ({ ownerSignal, workspaceId, id: decision?.id }),
    [ownerSignal, workspaceId, decision?.id],
  );
  const graphics = useTemplateGraphics(loading ? undefined : requested, launch, 0, true);
  const checking = !!requested?.graphics && (graphics.status === 'idle' || graphics.status === 'checking');
  const unavailable = !!requested?.graphics && !checking && graphics.status !== 'ready';
  const waiting = loading || checking;
  const retained = catalog.templates.find(
    (entry) =>
      entry.id === selectedTemplate?.id &&
      entry.pluginId === selectedTemplate.pluginId &&
      entry.app === selectedTemplate.app &&
      entry.graphics === selectedTemplate.graphics &&
      !(unavailable && entry.graphics === requested?.graphics) &&
      !selectedFailed,
  );
  const template = checking
    ? retained
    : unavailable
      ? (retained ??
        resolveWebTemplate(
          catalog.templates.filter((entry) => !entry.graphics),
          undefined,
          failed,
        ).template)
      : requested;
  const graphicsNotice =
    !loading && requested && (checking || unavailable)
      ? t('web.templateHost.compatibility', 'Configured: {configured}. Running: {running}. {status}', {
          configured: requested.translateCopy?.(t).label ?? requested.label,
          running:
            selectedTemplate?.translateCopy?.(t).label ?? selectedTemplate?.label ?? t('web.templateHost.none', 'none'),
          status: checking
            ? t('web.templateHost.checking', 'Checking compatibility…')
            : graphics.status === 'timeout'
              ? t('web.templateHost.timeout', 'The graphics check timed out.')
              : t('web.templateHost.graphicsUnavailable', 'WebGL2 graphics are unavailable in this browser.'),
        })
      : undefined;
  useLayoutEffect(() => {
    runningTemplateStore.setState(() => ({ template: selectedTemplate, owner: checkOwner }));
    return () => runningTemplateStore.setState(() => undefined);
  }, [selectedTemplate, checkOwner]);
  useLayoutEffect(() => {
    if (!waiting) focusWebPluginStyles(mount, templateMount);
  }, [mount, templateMount, waiting]);
  const pending = selectedTemplate === undefined && waiting;
  if (
    !loading &&
    ((template === undefined && selectedTemplate !== undefined) ||
      (template !== undefined &&
        (selectedTemplate === undefined ||
          selectedTemplate.id !== template.id ||
          selectedTemplate.pluginId !== template.pluginId ||
          selectedTemplate.app !== template.app ||
          selectedTemplate.graphics !== template.graphics ||
          selectedFailed)))
  )
    setSelected({ revision: selected.revision + 1, template });
  const diagnostic =
    loadError ?? graphicsNotice ?? (waiting ? undefined : (warning ?? catalog.diagnostics[0]?.message));
  const App = selectedTemplate?.app;
  useLayoutEffect(() => {
    const policy = dashboardStateFor<boolean | undefined>('navigation/workspaceFallback', undefined);
    policy.setState(() => (pending ? undefined : selectedTemplate?.workspaceFallback === true));
    return () => policy.setState(() => undefined);
  }, [pending, selectedTemplate]);
  const issuer = accountSettled && account.signedIn ? account.issuer : undefined;
  const orgName = account.team ?? account.org;
  useLayoutEffect(() => {
    setShellAccountBootstrap({ settled: accountSettled, orgName, issuer });
  }, [accountSettled, orgName, issuer]);
  useLayoutEffect(() => resetShellAccountBootstrap, []);
  useEffect(() => {
    if (desktop) return undefined;
    const bridge = getShellCloud();
    if (!bridge) return undefined;
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      setOwnSettled(false);
      setOwn({ signedIn: false });
      void bridge
        .status()
        .then((status) => {
          if (generation === request) setOwn(status);
        })
        .catch((error: unknown) => logger.warn('Account status unavailable.', error))
        .finally(() => {
          if (generation === request) setOwnSettled(true);
        });
    };
    refresh();
    const unsubscribe = bridge.onChange?.(refresh);
    return () => {
      generation++;
      unsubscribe?.();
    };
  }, [desktop, logger]);
  // Po Cloud's Team pages: Po Desktop's main process holds its session; Po Cloud's own web app uses the browser's.
  useEffect(() => {
    const desktopTeam = getShellPlatform() === 'desktop' ? getShellCloud()?.team : undefined;
    const request = desktopTeam
      ? (call: unknown) => desktopTeam(call)
      : teamPageUrl()
        ? teamRequestOver(
            (input, init) => FetchHttpClient.Fetch.defaultValue()(input, { ...init, credentials: 'same-origin' }),
            '',
          )
        : undefined;
    return bindTeam(request ? createTeamClient(request) : undefined);
  }, []);
  useEffect(() => bindBrowserAccount(browserAccountClient), []);
  // First run is the host's, full window, so every template gets it; Settings stays reachable. It shows
  // whenever there are no sessions yet, and the first Po's session ends it.
  const noSessions = useStore(sessionsStore, firstRun);
  const onSettings = useRouterState({ select: (state) => state.location.pathname.startsWith('/settings') });
  const isSignedInWorkerOrigin = signedInWorkerOrigin(account, window.location.origin);
  return (
    <div
      data-template={selectedTemplate?.id ?? (pending ? 'loading' : 'recovery')}
      className="relative isolate flex h-full min-w-0 flex-col overflow-hidden"
    >
      <HostLayers choice={decision?.backdrop} />
      {noSessions && !onSettings && missingSessionNotice ? (
        <output className="shrink-0 border-b border-po-border bg-po-panel px-3 py-2 text-sm text-po-hi">
          {missingSessionNotice.name
            ? t('web.templateHost.sessionRemoved', 'Session {name} was removed', { name: missingSessionNotice.name })
            : t('web.templateHost.sessionNotFound', 'Session not found')}
        </output>
      ) : null}
      {diagnostic ? (
        <output
          data-testid="template-diagnostic"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-po-border bg-po-panel px-3 py-2 text-sm text-po-dim"
        >
          <span className="flex-1">{diagnostic}</span>
          <Link to="/settings/$section" params={{ section: 'appearance' }} search={{}}>
            {t('web.templateHost.settings', 'Template settings')}
          </Link>
          {loadError ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                if (templateError) void reloadWebTemplateDecision();
                if (readiness.error) {
                  void retryWebPluginCompositions().catch((error: unknown) => {
                    logger.warn('Web plugin composition retry failed.', error);
                  });
                }
              }}
            >
              {t('web.templateHost.retryTemplates', 'Retry templates')}
            </Button>
          ) : unavailable ? (
            <Button size="xs" variant="ghost" onClick={graphics.check}>
              {t('web.templateHost.retry', 'Retry')}
            </Button>
          ) : failed.length > 0 ? (
            <Button size="xs" variant="ghost" onClick={() => setFailures([])}>
              {t('web.templateHost.retry', 'Retry')}
            </Button>
          ) : null}
        </output>
      ) : null}
      <div className="min-h-0 min-w-0 flex-1">
        {orgChart ? (
          <CoordinationHostInventory value={homeHosts}>
            <OrganizationNavigation>
              <Outlet />
            </OrganizationNavigation>
          </CoordinationHostInventory>
        ) : App && selectedTemplate ? (
          <TemplateBoundary
            key={selected.revision}
            onFailure={() => setFailures((state) => [...state, selectedTemplate])}
          >
            <CoordinationHostInventory value={homeHosts}>
              <OrganizationNavigation>
                <App
                  ownerSignal={ownerSignal}
                  hostInventory={hostInventory}
                  missingSessionNotice={missingSessionNotice}
                  homeHosts={homeHosts}
                  isSignedInWorkerOrigin={isSignedInWorkerOrigin}
                  hostManagement={hostManagement}
                  accountSettings={
                    <AccountPreferences
                      key={`${account.issuer}:${account.org}:${account.signedIn}`}
                      account={account}
                      editable={isSignedInWorkerOrigin}
                    />
                  }
                />
              </OrganizationNavigation>
            </CoordinationHostInventory>
          </TemplateBoundary>
        ) : pending ? (
          <output
            data-testid="template-loading"
            className="flex h-full items-center justify-center text-sm text-po-dim"
          >
            {t('web.template.loading', 'loading web template…')}
          </output>
        ) : (
          <main data-testid="template-recovery" className="flex h-full flex-col gap-3 overflow-y-auto p-5 text-base">
            <h1 className="font-bold text-po-hi">
              {loadError
                ? t('web.template.loadFailed', 'Web template failed to load')
                : t('web.template.unavailable', 'Web template unavailable')}
            </h1>
            <p>
              {t('web.template.recoveryHint', 'Retry loading the template, or choose an installed dashboard below.')}
            </p>
            <RecoveryChoices
              templates={catalog.templates}
              owner={checkOwner}
              revision={revision}
              onSaved={() => {
                setFailures([]);
                void reloadWebTemplateDecision();
              }}
            />
            <p className="text-sm text-po-dim">
              {t('web.template.sessionsContinue', 'Your sessions continue running independently of this view.')}
            </p>
          </main>
        )}
      </div>
    </div>
  );
}

/** Owns the config read, so a normal page load never fetches template settings. */
function RecoveryChoices({
  owner,
  revision,
  templates,
  onSaved,
}: {
  owner: object;
  revision: number;
  templates: readonly InstalledWebTemplate[];
  onSaved: () => void;
}) {
  const t = useT();
  const configuration = useTemplateConfiguration();
  const current = useTemplateSaveOwner(owner, revision, false);
  return (
    <>
      {configuration.error ? (
        <p role="alert" data-testid="template-recovery-error" className="text-sm text-po-red">
          {configuration.error}{' '}
          <Button size="xs" variant="ghost" onClick={() => void refreshTemplateConfiguration()}>
            {t('web.template.reloadConfiguration', 'Reload configuration')}
          </Button>
        </p>
      ) : null}
      {templates.map((entry) => (
        <Button
          key={entry.id}
          variant="outline"
          disabled={configuration.saving || configuration.config === undefined}
          onClick={() => {
            void (entry.graphics ? saveTemplateDefault(entry.id, current) : saveTemplateDefault(entry.id)).then(
              (saved) => {
                if (saved) onSaved();
              },
            );
          }}
        >
          {t('web.template.use', 'Use {label}', {
            label: t(`plugin.${entry.pluginId}.templates.${entry.id}.label`, entry.label),
          })}
        </Button>
      ))}
    </>
  );
}

/** Missing, malformed, and non-HTTP issuers fail closed. */
export function signedInWorkerOrigin(account: CloudAccountStatus, pageOrigin: string): boolean {
  if (!account.signedIn || !account.issuer) return false;
  try {
    const issuer = new URL(account.issuer);
    return (issuer.protocol === 'https:' || issuer.protocol === 'http:') && issuer.origin === pageOrigin;
  } catch {
    return false;
  }
}

type MemberSettings = { yaml: string; hash: string; memberId: string };

/** Reads the member's account settings document; a refused read throws the message to show. */
async function readMemberSettings(path: string): Promise<MemberSettings> {
  const response = await cloudRequest(path);
  if (!response.ok)
    throw new Error(
      t('web.account.settingsAnswered', 'Account settings answered {status}.', { status: response.status }),
    );
  return (await response.json()) as MemberSettings;
}

/** The host supplies this slot so templates never own issuer credentials or account writes. */
export function AccountPreferences({
  account,
  editable,
  logger = defaultWebLogger,
}: {
  account: CloudAccountStatus;
  editable: boolean;
  logger?: WebLogger;
}) {
  return (
    <AccountPreferencesEditor
      key={`${account.issuer}:${account.org}:${account.email}:${account.signedIn}`}
      account={account}
      editable={editable}
      logger={logger}
    />
  );
}

function AccountPreferencesEditor({
  account,
  editable,
  logger,
}: {
  account: CloudAccountStatus;
  editable: boolean;
  logger: WebLogger;
}) {
  const t = useT();
  const [document, setDocument] = useState<MemberSettings>();
  const [yaml, setYaml] = useState('');
  const [state, setState] = useState<'loading' | 'ready' | 'saved' | 'conflict' | 'error'>('loading');
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const identity = `${account.issuer}:${account.org}:${account.email}:${account.signedIn}`;
  const activeIdentity = useRef(identity);
  useLayoutEffect(() => {
    activeIdentity.current = identity;
    return () => {
      activeIdentity.current = '';
    };
  }, [identity]);
  const path =
    account.issuer && URL.canParse(account.issuer) && account.org
      ? new URL(`/api/account/settings?org=${encodeURIComponent(account.org)}`, account.issuer).href
      : undefined;
  useEffect(() => {
    if (!account.signedIn || !path) return;
    let cancelled = false;
    void readMemberSettings(path)
      .then((value) => {
        if (!cancelled) {
          setDocument(value);
          setYaml(value.yaml);
          setState('ready');
        }
      })
      .catch((error: unknown) => {
        logger.warn('Member settings load failed.', error);
        if (!cancelled) setState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [identity, path, reload, account.signedIn, logger]);
  const canSave = editable && signedInWorkerOrigin(account, window.location.origin);
  const dirty = document !== undefined && yaml !== document.yaml;
  async function save() {
    if (!canSave || !path || !document || !dirty || saving || state === 'conflict') return;
    const started = identity;
    const draft = yaml;
    setSaving(true);
    try {
      const current = await getShellCloud()?.status();
      if (activeIdentity.current !== started) return;
      if (
        !current ||
        !signedInWorkerOrigin(current, window.location.origin) ||
        current.org !== account.org ||
        current.issuer !== account.issuer ||
        current.email !== account.email
      ) {
        setState('conflict');
        return;
      }
      const response = await cloudRequest(
        `${path}&expectedHash=${encodeURIComponent(document.hash)}&expectedMemberId=${encodeURIComponent(document.memberId)}`,
        {
          method: 'PUT',
          body: draft,
          headers: { 'content-type': 'text/yaml' },
        },
      );
      if (activeIdentity.current !== started) return;
      if (!response.ok) {
        setState(response.status === 409 ? 'conflict' : 'error');
        return;
      }
      const saved = (await response.json()) as Pick<MemberSettings, 'hash'>;
      if (activeIdentity.current !== started) return;
      setDocument({ ...document, yaml: draft, hash: saved.hash });
      setState('saved');
    } catch (error) {
      logger.warn('Member settings save failed.', error instanceof Error ? error.name : typeof error);
      if (activeIdentity.current === started) setState('error');
    } finally {
      if (activeIdentity.current === started) setSaving(false);
    }
  }
  const form = readGlobalSettingsForm(yaml);
  const locked = !canSave || saving || !document;
  const desktop = getShellPlatform() === 'desktop';
  const edit = (next: string) => {
    setYaml(next);
    if (state !== 'conflict') setState('ready');
  };
  const modeChoices = [...new Set([...DEFAULT_MODE_CHOICES, ...form.modes])];
  const languageChoices =
    form.language && !LANGUAGE_CHOICES.some((choice) => choice.tag === form.language)
      ? [...LANGUAGE_CHOICES, { tag: form.language, label: form.language }]
      : LANGUAGE_CHOICES;
  const status = saving
    ? t('cloudSettings.global.saving', 'Saving…')
    : state === 'saved'
      ? t('cloudSettings.global.saved', 'Saved. Changes reach new sessions.')
      : state === 'conflict'
        ? t(
            'cloudSettings.global.conflict',
            'Another tab saved first. Your draft is kept. Reload to review the latest version before replacing your draft.',
          )
        : state === 'error' && document
          ? t(
              'cloudSettings.global.saveError',
              "Couldn't save settings. Check the allowed keys, values and 16 KiB limit. Your draft is kept.",
            )
          : '';
  return (
    <SettingsPage>
      <SettingsHeader>
        <p className="text-sm text-po-dim">
          {t('cloudSettings.global.eyebrow', 'Global · Follows your account across computers')}
        </p>
        <SettingsTitle>{t('cloudSettings.global.heading', 'Account & preferences')}</SettingsTitle>
        <SettingsDescription>
          {t(
            'cloudSettings.global.lede',
            'Shared defaults for every computer signed into your account. Any host or workspace can override them.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      {!canSave ? (
        <output className="block text-sm text-po-dim">
          {desktop
            ? t(
                'cloudSettings.global.readOnlyForm',
                'Read-only on this computer. Change these on the web while signed in to Po; Manage sign-in opens it.',
              )
            : t('web.account.readOnly', 'Read-only here. Edit these preferences on your signed-in Worker.')}
        </output>
      ) : null}
      {!account.signedIn || !path ? (
        <p className="text-sm text-po-dim">
          {t('web.account.signInToView', 'Sign in to view your account preferences.')}
        </p>
      ) : null}
      {account.signedIn && path && state === 'loading' ? (
        <LoadingState size="compact" label={t('cloudSettings.global.loading', 'Loading account settings…')} />
      ) : null}
      {state === 'error' && !document ? (
        <EmptyState
          size="compact"
          tone="error"
          icon={<GlobeIcon />}
          title={t('cloudSettings.global.loadError', "Couldn't load account settings.")}
          description={t('cloudSettings.global.retryHelp', 'Try again to load your settings.')}
          action={{
            label: t('cloudSettings.global.tryAgain', 'Try again'),
            onAction: () => {
              setState('loading');
              setReload((n) => n + 1);
            },
          }}
        />
      ) : null}
      <div className="rounded-lg border border-po-border bg-po-panel">
        {document ? (
          <>
            <GlobalFormRow
              label={t('cloudSettings.global.name', 'Name')}
              help={t('cloudSettings.global.nameHelp', 'How Po refers to you in new conversations.')}
            >
              <Input
                aria-label={t('cloudSettings.global.name', 'Name')}
                value={form.name}
                readOnly={locked}
                className="w-full"
                onChange={(event: ChangeEvent<HTMLInputElement>) =>
                  edit(setGlobalSettingsField(yaml, 'person', 'name', event.target.value))
                }
              />
            </GlobalFormRow>
            <GlobalFormRow
              label={t('cloudSettings.global.voice', 'Voice language')}
              help={t('cloudSettings.global.voiceHelp', 'Default spoken and transcription language on every computer.')}
            >
              <Select
                value={form.language}
                disabled={locked}
                onValueChange={(value: string) => edit(setGlobalSettingsField(yaml, 'voice', 'language', value))}
              >
                <SelectTrigger
                  aria-label={t('cloudSettings.global.voice', 'Voice language')}
                  aria-invalid={state === 'error' && document !== undefined}
                  className="w-full"
                >
                  <SelectValue placeholder={t('cloudSettings.global.notSet', 'Not set')} />
                </SelectTrigger>
                <SelectContent>
                  {languageChoices.map((choice) => (
                    <SelectItem key={choice.tag} value={choice.tag}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </GlobalFormRow>
            <GlobalFormRow
              label={t('cloudSettings.global.modes', 'Default modes')}
              help={t('cloudSettings.global.modesHelp', 'Modes enabled when a host or workspace does not set its own.')}
              wrap
            >
              {modeChoices.map((mode) => {
                const on = form.modes.includes(mode);
                return (
                  <Button
                    key={mode}
                    variant="outline"
                    size="sm"
                    aria-pressed={on}
                    disabled={locked}
                    className="min-h-11 gap-1 rounded-full aria-pressed:border-po-edge-green aria-pressed:bg-po-tint-green aria-pressed:text-po-green sm:min-h-8"
                    onClick={() =>
                      edit(
                        setGlobalSettingsModes(
                          yaml,
                          on ? form.modes.filter((item) => item !== mode) : [...form.modes, mode],
                        ),
                      )
                    }
                  >
                    {on ? <CheckIcon aria-hidden className="size-3.5" /> : null}
                    {t(`cloudSettings.global.mode.${mode}`, mode.charAt(0).toUpperCase() + mode.slice(1))}
                  </Button>
                );
              })}
            </GlobalFormRow>
          </>
        ) : null}
        <GlobalFormRow
          label={t('cloudSettings.global.signIn', 'Account sign-in')}
          help={
            account.signedIn
              ? account.email
                ? t('web.account.signedInAs', 'Signed in with Po as {email}.', { email: account.email })
                : t('web.account.signedIn', 'Signed in with Po.')
              : t('web.account.signInPrompt', 'Sign in with Po to use your Po Cloud team here.')
          }
        >
          {desktop ? (
            <div data-testid="account-po-sign-in">
              <Button asChild size="sm" variant="outline" className="w-full">
                <Link to={CLOUD_PAGE_ROUTE}>
                  {account.signedIn
                    ? t('web.account.manageSignIn', 'Manage sign-in')
                    : t('web.cloud.signIn.submit', 'Sign in with Po')}
                </Link>
              </Button>
            </div>
          ) : null}
        </GlobalFormRow>
      </div>
      <p
        id="global-status"
        role={state === 'error' && document ? 'alert' : 'status'}
        data-invalid={state === 'error' && document !== undefined}
        className="text-sm text-po-dim data-[invalid=true]:text-po-red"
      >
        {status}
      </p>
      {canSave && document ? (
        <div className="flex flex-wrap gap-3">
          <Button variant="primary" disabled={!dirty || saving || state === 'conflict'} onClick={() => void save()}>
            {saving
              ? t('cloudSettings.global.saving', 'Saving…')
              : t('cloudSettings.global.savePrefs', 'Save preferences')}
          </Button>
          {state === 'conflict' ? (
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => {
                if (
                  !dirty ||
                  window.confirm(t('cloudSettings.global.confirmReload', 'Reload and replace your unsaved draft?'))
                ) {
                  setDocument(undefined);
                  setState('loading');
                  setReload((n) => n + 1);
                }
              }}
            >
              {t('cloudSettings.global.reload', 'Reload')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {document ? (
        <details open={state === 'error' || undefined} className="text-sm text-po-dim">
          <summary className="cursor-pointer select-none">
            {t('cloudSettings.global.advanced', 'Advanced: edit as YAML')}
          </summary>
          <div className="mt-3 flex flex-col gap-2">
            <Label htmlFor="global-yaml">{t('cloudSettings.global.yaml', 'Settings YAML')}</Label>
            <Textarea
              id="global-yaml"
              className="min-h-40 font-mono"
              aria-label={t('web.account.yaml', 'Global settings YAML')}
              aria-describedby="global-status"
              aria-invalid={state === 'error'}
              value={yaml}
              readOnly={locked}
              onChange={(event: ChangeEvent<HTMLTextAreaElement>) => edit(event.target.value)}
            />
            <p>
              {t(
                'cloudSettings.global.keys',
                'Allowed keys: modes, subagents, web, native, person, and voice.language.',
              )}
            </p>
          </div>
        </details>
      ) : null}
    </SettingsPage>
  );
}

const DEFAULT_MODE_CHOICES = ['plan', 'code', 'help'] as const;
// Language names are shown in their own language, so they are not translated.
const LANGUAGE_CHOICES: readonly { tag: string; label: string }[] = [
  { tag: 'en', label: 'English (en)' },
  { tag: 'vi', label: 'Tiếng Việt (vi)' },
  { tag: 'zh-CN', label: '中文 (zh-CN)' },
];

function GlobalFormRow({
  label,
  help,
  children,
  wrap,
}: {
  label: string;
  help: string;
  children: ReactNode;
  wrap?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-po-border-soft px-5 py-4 last:border-b-0">
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-base font-semibold text-po-hi">{label}</span>
        <span className="text-sm text-po-dim">{help}</span>
      </div>
      <div className={wrap ? 'flex basis-full flex-wrap gap-2' : 'w-56'}>{children}</div>
    </div>
  );
}
