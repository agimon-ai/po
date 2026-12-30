import { PO_CODEMODE_CONTRACT, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessCommand,
  PoHeadlessExecutionContext,
  PoHeadlessHook,
  PoHeadlessHostService,
  PoHeadlessResource,
} from '@agimon-ai/po-core/headless';
import {
  PO_HELP_WHEN as HELP_WHEN,
  PO_PACKAGE_HEALTH_CONTRACT,
  PO_SELF_IMPROVE_CONTRACT,
  SessionAdminHost,
  type PoPackageFailureRecord,
  type PoSelfImprove,
  type SessionAdminHostService,
} from '@agimon-ai/po-core/help';
import { PO_INTELLIGENCE_CONTRACT } from '@agimon-ai/po-core/intelligence';
import { PO_LATENT_CATALOG_CONTRACT } from '@agimon-ai/po-core/latentCatalog';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import {
  EMPTY_PACKAGE_RESOURCE,
  PO_FS_CONTRACT,
  PO_ISOLATE_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  type PoPluginTool,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { defineMode, requestModeSwitch, type ModeOwner, type ModeState } from '@agimon-ai/po-mode';
import { PO_MCP_INSPECTOR_CONTRACT } from '@agimon-ai/po-session/mcpOutbound';
import type { Path } from 'effect';
import { Effect, Semaphore } from 'effect';

import {
  HELP_COMMAND_DESCRIPTION,
  HELP_COMMAND_NAME,
  HELP_BRAIN_GUIDANCE,
  HELP_GUIDANCE,
  HELP_RELOAD_GUIDANCE,
  HELP_MODE_ID,
  HELP_PACKAGE_SOURCE,
  HELP_CHATGPT_SKILL,
  HELP_CODEMODE_SKILL,
  HELP_NATIVE_SKILL,
  HELP_DASHBOARD_SKILL,
  HELP_CREATE_TEMPLATE_SKILL,
  HELP_CUSTOMISE_TEMPLATE_SKILL,
  HELP_SELF_IMPROVE_SKILL,
  HELP_SESSION_ADMIN_SKILL,
  HELP_BRAIN_SKILL,
  HELP_SKILL,
} from '../../constants/help';
import { HelpSourceError } from '../../dataTypes/helpSourceError';
import { createBrainNamespace, visibleCodemodeEntries } from '../brain';
import type { Brain, BrainNamespaceOptions } from '../brain/type';
import { runHelp, helpIo, type HelpInvocation } from '../helpEffects';
import { createHelpStatusTool, helpStatusDetail, serverHelpStatus } from '../helpStatus';
import type { ImprovementStore } from '../improvementStore/type';
import { publishHelpLatentOffers, publishIntelligenceLatentOffers } from '../latentCatalog';
import { createSelfImproveNamespace } from '../selfImproveNamespace';
import { sessionAdminNamespace } from '../sessionAdminNamespace';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

/** Names the selected environment and optional checkout; read only from the admitted session. */
function environmentInstanceNote(text: string, environment: PoHeadlessExecutionContext['environment']): string {
  if (!environment.PO_ENVIRONMENT) return text;
  return `${text.trimEnd()}\n\n## This instance\n\nThis instance uses environment \`${environment.PO_ENVIRONMENT}\`.\n\n- Checkout: ${environment.PO_CHECKOUT_ROOT ?? 'bundled runtime'}\n- Po home: ${environment.PO_HOME ?? 'unknown'}\n\nCheck selfImprove.status({ scope }) for the scope that selects the edited packages. If sources drifted, sync first. Reload applies only the last synced builds and never runs po sync. Host sync and reload each require the host owner's approval of the exact revisions.\n`;
}
/** The session root acquires each namespace subscription in its own finalizer. */
export interface HelpServerSession {
  readonly resources: readonly PoHeadlessResource[];
  readonly hooks: readonly PoHeadlessHook[];
  readonly commands: readonly PoHeadlessCommand[];
  readonly tools: readonly PoPluginTool[];
  readonly modes: readonly ModeOwner[];
  readonly subscriptions: readonly (() => () => void)[];
  dispose(): void;
}

/** The scope reads Help needs: optional contracts at use time, and code mode as it comes and goes. */
export type HelpServerScope = Pick<PoServerScopeService, 'resolve' | 'follow'>;

export function createHelpServerSession(
  host: PoHeadlessHostService,
  scope: HelpServerScope,
  packageFailures: () => readonly PoPackageFailureRecord[] = () => [],
  /**
   * The host's package reload: a fixed service (tests), `'follow'` to track the host's live binding so a reloaded
   * host keeps Help's namespace and guide in step, or nothing (edge) for no selfImprove namespace.
   */
  selfImprove?: PoSelfImprove | 'follow',
  brain?: Brain,
  peers?: BrainNamespaceOptions['peers'],
  invocation?: HelpInvocation,
  /** The migrated po/db proposal store, read at use time; absent or unset makes proposals refuse. */
  improvementStore: () => ImprovementStore | undefined = () => undefined,
  path?: Path.Path,
  /**
   * The host's session admin service: a fixed service (tests), `'follow'` to track the host's live binding
   * so Help's namespace and guide appear only on supported hosts, or nothing for no sessionAdmin namespace.
   */
  sessionAdmin?: SessionAdminHostService | 'follow',
): HelpServerSession {
  const packageResource = scope.resolve(PO_PACKAGE_RESOURCE_CONTRACT) ?? EMPTY_PACKAGE_RESOURCE;
  // Read per message: the locale providers may come and go while the session runs.
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars);
  let modeOwner: ModeOwner | undefined;
  let pending: boolean | undefined;
  let failure: string | undefined;
  let generation = 0;
  let disposed = false;
  // Counts mounted selfImprove namespaces; the sync and reload guidance shows only while one is mounted.
  let reloadMounts = 0;
  let brainMounts = 0;
  const active = () => (host.context.selection.state?.['mode'] ?? []).includes(HELP_MODE_ID);
  const inspect = () => {
    const enabled = active();
    return serverHelpStatus(
      host.inspectCapabilities(),
      enabled,
      packageFailures(),
      enabled ? scope.resolve(PO_PACKAGE_HEALTH_CONTRACT)?.diagnostics?.() : undefined,
    );
  };
  const modeState = (): ModeState => {
    const report = inspect();
    return {
      activation: pending === true ? 'activating' : active() ? 'active' : 'inactive',
      condition:
        pending !== undefined || !report.ready
          ? 'queued'
          : failure
            ? 'failed'
            : report.activation === 'degraded'
              ? 'degraded'
              : 'ready',
      ...(pending !== undefined
        ? { detail: 'applying Help capabilities' }
        : failure
          ? { detail: failure }
          : active()
            ? { detail: helpStatusDetail(report) }
            : {}),
      actions: [
        {
          id: 'activate',
          enabled: !active() && pending === undefined,
          ...(!active() && pending === undefined ? {} : { disabledReason: 'Help is active or changing.' }),
        },
        {
          id: 'deactivate',
          enabled: active() || pending === true,
          ...(active() || pending === true ? {} : { disabledReason: 'Help mode is not active.' }),
        },
      ],
    };
  };
  const resources: PoHeadlessResource[] = [
    {
      when: HELP_WHEN,
      ...HELP_SKILL,
      relations: [
        { kind: 'references' as const, skill: 'help-how-to-log', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'help-how-to-create-plugin', evidence: 'declared' as const },
      ],
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-help/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(import.meta.url, 'src/prompts/help-how-to-help/SKILL.md');
        if (!text.trim()) throw new Error('The installed Help skill is missing or unreadable.');
        return text;
      },
    },
    {
      when: HELP_WHEN,
      ...HELP_CHATGPT_SKILL,
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-chatgpt-instructions/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(
          import.meta.url,
          'src/prompts/help-how-to-chatgpt-instructions/SKILL.md',
        );
        if (!text.trim()) throw new Error('The installed ChatGPT instruction skill is missing or unreadable.');
        return text;
      },
    },
    {
      when: HELP_WHEN,
      ...HELP_NATIVE_SKILL,
      relations: [
        { kind: 'references' as const, skill: 'help-how-to-dashboard-extension', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'codemode-how-to-style-system', evidence: 'declared' as const },
      ],
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-native-extension/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(import.meta.url, 'src/prompts/help-how-to-native-extension/SKILL.md');
        if (!text.trim()) throw new Error('The installed native extension skill is missing or unreadable.');
        return text;
      },
    },
    {
      when: HELP_WHEN,
      ...HELP_CODEMODE_SKILL,
      relations: [
        { kind: 'references' as const, skill: 'how-to-codemode', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'codemode-how-to-scaffold', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'codemode-how-to-brain', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'help-how-to-lint', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'help-how-to-create-plugin', evidence: 'declared' as const },
        { kind: 'references' as const, skill: 'help-how-to-tool', evidence: 'declared' as const },
      ],
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-codemode-plugin/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(import.meta.url, 'src/prompts/help-how-to-codemode-plugin/SKILL.md');
        if (!text.trim()) throw new Error('The installed code-mode plugin skill is missing or unreadable.');
        return text;
      },
    },
    {
      when: HELP_WHEN,
      ...HELP_CUSTOMISE_TEMPLATE_SKILL,
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-customise-template/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(import.meta.url, 'src/prompts/help-how-to-customise-template/SKILL.md');
        if (!text.trim()) throw new Error('The installed template customisation skill is missing or unreadable.');
        return text;
      },
    },
    {
      when: HELP_WHEN,
      ...HELP_CREATE_TEMPLATE_SKILL,
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-create-template/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(import.meta.url, 'src/prompts/help-how-to-create-template/SKILL.md');
        if (!text.trim()) throw new Error('The installed template creation skill is missing or unreadable.');
        return text;
      },
    },
    ...(brain
      ? [
          {
            // Brain is read-only and offered in every session, so its guide is pinned without the Help gate.
            ...HELP_BRAIN_SKILL,
            relations: [
              { kind: 'references' as const, skill: 'help-how-to-db-migrations', evidence: 'declared' as const },
              { kind: 'references' as const, skill: 'help-how-to-codemode-plugin', evidence: 'declared' as const },
              { kind: 'references' as const, skill: 'help-how-to-dashboard-extension', evidence: 'declared' as const },
              { kind: 'references' as const, skill: 'help-how-to-native-extension', evidence: 'declared' as const },
              { kind: 'references' as const, skill: 'codemode-how-to-scaffold', evidence: 'declared' as const },
              { kind: 'references' as const, skill: 'codemode-how-to-self-improve', evidence: 'declared' as const },
            ],
            kind: 'skill' as const,
            pinned: true,
            path: packageResource.path(import.meta.url, 'src/prompts/codemode-how-to-brain/SKILL.md'),
            read: () => packageResource.read(import.meta.url, 'src/prompts/codemode-how-to-brain/SKILL.md'),
          },
        ]
      : []),
    // Pinned like every code-mode guide, but listed only where the host can reload and Help is on.
    // A followed service registers its guide inside the follow, so the guide comes and goes with the service.
    ...(selfImprove === undefined || selfImprove === 'follow'
      ? []
      : [
          {
            when: HELP_WHEN,
            ...HELP_SELF_IMPROVE_SKILL,
            kind: 'skill' as const,
            pinned: true,
            path: packageResource.path(import.meta.url, 'src/prompts/codemode-how-to-self-improve/SKILL.md'),
            read: async (execution: PoHeadlessExecutionContext) =>
              environmentInstanceNote(
                await packageResource.read(import.meta.url, 'src/prompts/codemode-how-to-self-improve/SKILL.md'),
                execution.environment,
              ),
          },
        ]),
    {
      when: HELP_WHEN,
      ...HELP_DASHBOARD_SKILL,
      kind: 'skill',
      path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-dashboard-extension/SKILL.md'),
      read: async () => {
        const text = await packageResource.read(
          import.meta.url,
          'src/prompts/help-how-to-dashboard-extension/SKILL.md',
        );
        if (!text.trim()) throw new Error('The installed dashboard extension skill is missing or unreadable.');
        return text;
      },
    },
  ];
  const selection = Semaphore.makeUnsafe(1);
  let current: AbortController | undefined;
  const selectMode = async (enabled: boolean, external?: AbortSignal): Promise<void | string> => {
    if (disposed) throw new Error('Help runtime is disposed.');
    external?.throwIfAborted();
    const admission = requestModeSwitch(
      host,
      HELP_MODE_ID,
      enabled,
      () => selectMode(enabled),
      async () => {
        host.assertActive(HELP_PACKAGE_SOURCE);
        if (disposed) throw new Error('Help runtime is disposed.');
        if (enabled) await resources.find((resource) => resource.name === HELP_SKILL.name)!.read(host.context);
      },
    );
    if (admission) return (await admission).id;
    current?.abort(new Error('Help activation was cancelled.'));
    const controller = new AbortController();
    current = controller;
    const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
    const operation = ++generation;
    pending = enabled;
    failure = undefined;
    modeOwner?.publish();
    const change = Effect.gen(function* () {
      if (enabled)
        yield* helpIo(() =>
          Promise.resolve(resources.find((resource) => resource.name === HELP_SKILL.name)!.read(host.context)),
        );
      // Only serialize the issued write. An older write must finish before a newer choice reads selection.
      yield* selection.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (signal.aborted || operation !== generation || disposed)
              return yield* Effect.fail(new HelpSourceError({ message: 'Help activation was cancelled.' }));
            const modes = (host.context.selection.state?.['mode'] ?? []).filter((mode) => mode !== HELP_MODE_ID);
            yield* helpIo(() =>
              host.changeSelection({ axis: 'state', key: 'mode', values: enabled ? [...modes, HELP_MODE_ID] : modes }),
            );
          }),
        ),
      );
    });
    try {
      await runHelp(invocation, change, signal);
      signal.throwIfAborted();
    } catch (error) {
      // safety-cap: mode status UI failure detail bound
      if (operation === generation) failure = (error instanceof Error ? error.message : String(error)).slice(0, 160);
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    } finally {
      if (operation === generation) {
        current = undefined;
        pending = undefined;
        modeOwner?.publish();
      }
    }
  };
  const command: PoHeadlessCommand = {
    name: HELP_COMMAND_NAME,
    description: HELP_COMMAND_DESCRIPTION,
    async execute(_args, execution) {
      if (await selectMode(!(pending ?? active()))) return;
      await execution.client.notify({
        // no-untranslated-surface-copy: ignore - The localization envelope below supplies translated title and body.
        title: 'Po Help',
        body: active() ? 'Help mode activated.' : 'Help mode deactivated.',
        localization: {
          title: { key: 'help.notification.title', fallback: 'Po Help' },
          body: active()
            ? { key: 'help.mode.activated', fallback: 'Help mode activated.' }
            : { key: 'help.mode.deactivated', fallback: 'Help mode deactivated.' },
        },
        level: 'info',
      });
    },
  };
  modeOwner = defineMode({
    descriptor: {
      source: HELP_PACKAGE_SOURCE,
      id: HELP_MODE_ID,
      label: 'Help',
      labelKey: 'mode.help.help',
      description: 'Package guidance, diagnostics, and approval-gated Help admin and repair tools.',
      descriptionKey: 'mode.help.packageGuidanceAndReadOnlyDiagnosticsForAgentSetupAndDebugging',
      order: 50,
      agentRequestable: true,
      activationSummary: 'Destructive and config writes still ask separately.',
      actions: [
        {
          id: 'activate',
          label: 'Activate',
          labelKey: 'mode.help.activate',
          description: 'Expose Help guidance and diagnostic tools.',
          descriptionKey: 'mode.help.exposeHelpGuidanceAndDiagnosticTools',
          contexts: ['headless'],
          parameters: [],
        },
        {
          id: 'deactivate',
          label: 'Deactivate',
          labelKey: 'mode.help.deactivate',
          description: 'Withdraw Help-only guidance and diagnostic tools.',
          descriptionKey: 'mode.help.withdrawHelpOnlyGuidanceAndDiagnosticTools',
          contexts: ['headless'],
          parameters: [],
        },
      ],
    },
    state: modeState,
    async handleAction(_runtime, actionId, _argumentsValue, { signal }) {
      if (actionId !== 'activate' && actionId !== 'deactivate')
        throw new Error(`Unknown Help mode action: ${actionId}`);
      const switchId = await selectMode(actionId === 'activate', signal);
      if (switchId) return { switchId };
      return {
        message: active()
          ? t('help.mode.activated', 'Help mode activated.')
          : t('help.mode.deactivated', 'Help mode deactivated.'),
      };
    },
  }).createOwner(undefined);
  const assertHelpActive = () => {
    host.assertActive(HELP_PACKAGE_SOURCE);
    if (disposed || !active()) throw new Error('Help mode is not active.');
  };
  // Registered only while Help is on: the activity starts with Help and stops when it is withdrawn.
  const selfImproveService = () =>
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      if (!selfImprove) return undefined;
      if (selfImprove === 'follow')
        return scope.follow(PO_SELF_IMPROVE_CONTRACT, (service) => {
          const stopNamespace = mountSelfImprove(codemode, service);
          const guide = host.registerResource(selfImproveGuide);
          return () => {
            guide.dispose();
            stopNamespace();
          };
        });
      return mountSelfImprove(codemode, selfImprove);
    });
  const selfImproveGuide = {
    when: HELP_WHEN,
    ...HELP_SELF_IMPROVE_SKILL,
    kind: 'skill' as const,
    pinned: true,
    path: packageResource.path(import.meta.url, 'src/prompts/codemode-how-to-self-improve/SKILL.md'),
    read: async (execution: PoHeadlessExecutionContext) =>
      environmentInstanceNote(
        await packageResource.read(import.meta.url, 'src/prompts/codemode-how-to-self-improve/SKILL.md'),
        execution.environment,
      ),
  };
  function mountSelfImprove(codemode: Pick<PoCodemodeService, 'register'>, service: PoSelfImprove): () => void {
    {
      const namespace = createSelfImproveNamespace({
        ...(brain ? { services: () => brain.services() } : {}),
        sessionId: host.context.sessionId,
        service,
        failures: packageFailures,
        operationStore: () => improvementStore()?.operations,
        assertActive: assertHelpActive,
        admitMessage: host.context.session.admitMessage?.bind(host.context.session),
        bindCompletion: host.context.session.bindCompletion?.bind(host.context.session),
        proposals:
          path === undefined
            ? undefined
            : {
                path,
                fs: () => scope.resolve(PO_FS_CONTRACT),
                store: improvementStore,
                configRoot: host.context.configRoot ?? host.context.repoRoot,
                ...((host.context.configHomeDirectory ?? host.context.environment.HOME)
                  ? { homeDirectory: host.context.configHomeDirectory ?? host.context.environment.HOME }
                  : {}),
                ...(host.context.configEnvironment ? { environment: host.context.configEnvironment } : {}),
              },
      });
      // Registered once; the registry turns it on only while Help mode matches and revokes bound members on OFF.
      const registration = codemode.register(HELP_PACKAGE_SOURCE, {
        ...namespace,
        when: HELP_WHEN,
      });
      reloadMounts += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        reloadMounts -= 1;
        registration.dispose();
      };
    }
  }
  const sessionAdminGuide = {
    when: HELP_WHEN,
    ...HELP_SESSION_ADMIN_SKILL,
    kind: 'skill' as const,
    pinned: true,
    path: packageResource.path(import.meta.url, 'src/prompts/codemode-how-to-session-admin/SKILL.md'),
    read: async () => {
      const text = await packageResource.read(import.meta.url, 'src/prompts/codemode-how-to-session-admin/SKILL.md');
      if (!text.trim()) throw new Error('The installed session admin skill is missing or unreadable.');
      return text;
    },
  };
  function mountSessionAdmin(
    codemode: Pick<PoCodemodeService, 'register'>,
    service: SessionAdminHostService,
  ): () => void {
    const namespace = sessionAdminNamespace(service, assertHelpActive, host.context.sessionId);
    const registration = codemode.register(HELP_PACKAGE_SOURCE, {
      ...namespace,
      when: HELP_WHEN,
    });
    const guide = host.registerResource(sessionAdminGuide);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      guide.dispose();
      registration.dispose();
    };
  }
  const sessionAdminService = () =>
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      if (!sessionAdmin) return undefined;
      if (sessionAdmin === 'follow')
        return scope.follow(SessionAdminHost, (service) => mountSessionAdmin(codemode, service));
      return mountSessionAdmin(codemode, sessionAdmin);
    });
  const brainService = () =>
    scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
      if (!brain) return undefined;
      const namespace = createBrainNamespace({
        sessionId: host.context.sessionId,
        service: brain,
        assertActive: () => {
          host.assertActive(HELP_PACKAGE_SOURCE);
          if (disposed) throw new Error('Help runtime is disposed.');
        },
        ...(host.inspectLifecycle ? { lifecycle: () => host.inspectLifecycle!() } : {}),
        peers,
        latent: (signal) => scope.resolve(PO_LATENT_CATALOG_CONTRACT)?.list(signal),
        intelligence: () => scope.resolve(PO_INTELLIGENCE_CONTRACT)?.describe(),
        session: {
          inspectCapabilities: () => host.inspectCapabilities(),
          inspectSessionMcp: () => host.inspectSessionMcp?.(),
          inspectOutboundMcp: () => scope.resolve(PO_MCP_INSPECTOR_CONTRACT)?.readOutboundSnapshot(),
          readOutboundMcpToolDetail: (s, t, r) =>
            scope.resolve(PO_MCP_INSPECTOR_CONTRACT)?.readOutboundToolDetail(s, t, r),
          readToolSurface: () => host.toolSurface?.readSurface(),
          ...(host.inspectPrompt ? { inspectPrompt: () => host.inspectPrompt!() } : {}),
          ...(host.readPromptText ? { readPromptText: (input) => host.readPromptText!(input) } : {}),
          ...(host.previewPrompt ? { previewPrompt: (input) => host.previewPrompt!(input) } : {}),
        },
        namespaces: () =>
          visibleCodemodeEntries(
            codemode,
            scope.resolve(PO_ISOLATE_CONTRACT),
            host.toolSurface?.readSurface().tools ?? [],
          ),
        operations: () => {
          const tools = host.toolSurface?.readSurface().tools ?? [];
          const isolate = tools.some((tool) => tool.name === 'exec') ? scope.resolve(PO_ISOLATE_CONTRACT) : undefined;
          return {
            tools,
            namespaces: isolate
              ? codemode.list().filter((entry) => isolate.liveObjects || entry.portable === true)
              : [],
            host: isolate ? (codemode.operations?.() ?? []) : [],
            ...(codemode.membersOf ? { membersOf: (namespace) => codemode.membersOf!(namespace) } : {}),
          };
        },
      });
      // Always on: Brain is read-only, so it needs neither Help mode nor an activity to start it.
      const registration = codemode.register(HELP_PACKAGE_SOURCE, {
        ...namespace,
        access: { caller: 'any', childScope: 'session-only', effect: 'read' },
      });
      brainMounts += 1;
      return () => {
        brainMounts -= 1;
        registration.dispose();
      };
    });
  // The guide drives scaffold, lint and extensions through exec, so it is listed only while code mode is bound.
  const createPluginGuide = () =>
    scope.follow(PO_CODEMODE_CONTRACT, () => {
      const registration = host.registerResource({
        name: 'help-how-to-create-plugin',
        description:
          'Create my own Po plugin without reading Po source, and learn the dependency injection and lifecycle rules. Scaffold, lint, sync and enable a private pnpm plugin with human approval. Also shows how a plugin measures a number for objectives.',
        when: HELP_WHEN,
        relations: [
          { kind: 'references', skill: 'help-how-to-db-migrations', evidence: 'declared' },
          { kind: 'requires', skill: 'codemode-how-to-scaffold', evidence: 'declared' },
          { kind: 'references', skill: 'codemode-how-to-lint', evidence: 'declared' },
          { kind: 'references', skill: 'codemode-how-to-brain', evidence: 'declared' },
          { kind: 'references', skill: 'codemode-how-to-extensions', evidence: 'declared' },
        ],
        kind: 'skill',
        path: packageResource.path(import.meta.url, 'src/prompts/help-how-to-create-plugin/SKILL.md'),
        read: () => packageResource.read(import.meta.url, 'src/prompts/help-how-to-create-plugin/SKILL.md'),
      });
      return () => registration.dispose();
    });
  // Always on: detached intelligence namespace metadata stays discoverable with Help mode off.
  const intelligenceLatent = () =>
    publishIntelligenceLatentOffers(scope, () => scope.resolve(PO_INTELLIGENCE_CONTRACT) !== undefined);
  return {
    modes: [modeOwner],
    subscriptions: [
      createPluginGuide,
      intelligenceLatent,
      ...(selfImprove ? [selfImproveService, () => publishHelpLatentOffers(scope, active)] : []),
      ...(sessionAdmin ? [sessionAdminService] : []),
      ...(brain ? [brainService] : []),
    ],
    resources,
    hooks: [
      {
        when: HELP_WHEN,
        event: 'before_agent_start',
        // Like Plan: mode text in the request tail, so toggling Help keeps the cached prefix.
        handle: ({ systemPrompt }) => ({
          systemPrompt: `${typeof systemPrompt === 'string' ? systemPrompt : ''}\n\n${HELP_GUIDANCE}${reloadMounts > 0 ? ` ${HELP_RELOAD_GUIDANCE}` : ''}${brainMounts > 0 ? `\n\n${HELP_BRAIN_GUIDANCE}` : ''}`,
        }),
      },
    ],
    commands: [command],
    tools: [
      createHelpStatusTool(inspect, (signal) => {
        signal?.throwIfAborted();
        host.assertActive(HELP_PACKAGE_SOURCE);
        if (disposed || !active()) throw new Error('Help mode is not active.');
        return signal ?? new AbortController().signal;
      }),
    ],
    dispose() {
      disposed = true;
      generation += 1;
      current?.abort(new Error('Help runtime is disposed.'));
    },
  };
}
