import { PO_SAVED_CONFIG_CONTRACT, PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { PO_CONFIG_CONTRACT, type PoConfig } from '@agimon-ai/po-config';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_BACKGROUND_WORK_CONTRACT, PO_IDLE_CHECK_WORK_PROVIDER } from '@agimon-ai/po-core/backgroundWork';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHook, type PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_SESSION_ATTENTION_EVENT, type PoSessionAttention } from '@agimon-ai/po-core/hubChannel';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_MODEL_TIERS_CONTRACT } from '@agimon-ai/po-core/modelTiers';
import { stallEvidenceQuery } from '@agimon-ai/po-core/notification';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_USER_FEEDBACK_CONTRACT } from '@agimon-ai/po-core/userFeedback';
import { Effect, Path } from 'effect';

import { createIdleCheck } from '../../../../../services/idleCheck';
import { createNotificationSettings } from '../../../../../services/notificationSettings';
import type { NotificationSettingsKey } from '../../../../../services/notificationSettings/type';
import { createNotificationSettingsNamespace } from '../../../../../services/notificationSettingsNamespace';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

export interface NotificationRoot {
  readonly hooks: readonly PoHeadlessHook[];
}
const PACKAGE = '@agimon-ai/po-notification';
const helpActive = (selection: PoHeadlessSelection) =>
  selection.state?.['mode']?.includes(PO_HELP_WHEN.state['mode']) === true;
const goalActive = (selection: PoHeadlessSelection) => selection.state?.['mode']?.includes('goal') === true;

/** The idle check, its Help-only setting and their hooks. Hosts without a home directory get none. */
export const buildNotificationRoot = Effect.gen(function* () {
  const invocation = yield* PoInvocation;
  const agent = yield* PoHeadlessHost;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const path = yield* Path.Path;
  const fs = yield* PO_FS_CONTRACT;
  const execution = agent.context;
  // Idle checks may finish after the session scope stops serving its host.
  const context = host.context;
  const homeDirectory = execution?.configHomeDirectory ?? context.homeDirectory;
  const directEvents = context.directEvents;
  const inactive: NotificationRoot = { hooks: [] };
  if (!homeDirectory) return inactive;
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    formatMessage(fallback, vars);

  let configured: (() => PoConfig['notifications']) | undefined;
  const settingsFor = (key: NotificationSettingsKey) =>
    createNotificationSettings({
      invocation,
      hostConfig: () => scope.resolve(PO_SAVED_CONFIG_CONTRACT)?.host ?? scope.resolve(PO_HOST_CONFIG_CONTRACT),
      workspaceConfig: () =>
        scope.resolve(PO_SAVED_CONFIG_CONTRACT)?.workspace ?? scope.resolve(PO_WORKSPACE_CONFIG_CONTRACT),
      path,
      fs,
      ioContext: BACKGROUND_CONTEXT,
      homeDirectory,
      environment: execution.configEnvironment ?? execution.environment,
      workspaceRoot: execution.configRoot ?? execution.sessionContext?.workspaceRoot ?? execution.repoRoot,
      key,
      startValue: () => {
        const notifications = configured?.();
        if (key === 'idleCheck') return notifications?.idleCheck;
        if (key === 'idleCard') return notifications?.idleCard;
        if (key === 'alerts.approvals') return notifications?.alerts?.approvals;
        if (key === 'alerts.input') return notifications?.alerts?.input;
        return notifications?.alerts?.finished;
      },
    });
  const settings = {
    idleCheck: settingsFor('idleCheck'),
    idleCard: settingsFor('idleCard'),
    alerts: {
      approvals: settingsFor('alerts.approvals'),
      input: settingsFor('alerts.input'),
      finished: settingsFor('alerts.finished'),
    },
  };
  const stopConfig = scope.follow(PO_CONFIG_CONTRACT, (service) => {
    const read = () => service.getSnapshot().settings.notifications;
    configured = read;
    return () => {
      if (configured === read) configured = undefined;
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopConfig));

  let hold: { update(): void } | undefined;
  const check = createIdleCheck({
    invocation,
    execution,
    enabled: settings.idleCheck.enabled,
    stalls: async () => {
      const now = Date.now();
      const sources = ['po-task', 'po-blocker'] as const;
      const results = await Promise.allSettled(
        sources.map(async (source) => scope.ask(stallEvidenceQuery(source), now)?.()),
      );
      return results.flatMap((result) => {
        if (result.status === 'fulfilled') return result.value ?? [];
        context.onNotice('Idle check work evidence unavailable.');
        return [];
      });
    },
    model: () => configured?.()?.idleCheckModel,
    thinking: () => configured?.()?.idleCheckThinking,
    modelTiers: () => scope.resolve(PO_MODEL_TIERS_CONTRACT),
    settleMs: () => {
      const seconds = configured?.()?.idleCheckDelaySeconds;
      return seconds === undefined ? undefined : seconds * 1000;
    },
    // ponytail: parent sessions only; a child's questions reach the person through its parent.
    eligible: () =>
      directEvents !== undefined && !execution.sessionContext?.parentSessionId && !goalActive(agent.context.selection),
    // Without idleCard the check still sends "needs your input", just no card.
    feedback: () => {
      if (!settings.idleCard.enabled() || execution.interaction === 'unattended') return undefined;
      const service = scope.resolve(PO_USER_FEEDBACK_CONTRACT);
      return service?.cardsAvailable?.() === false ? undefined : service;
    },
    approvalActive: async () => (await scope.resolve(PO_APPROVAL_CONTRACT)?.active?.()) === true,
    backgroundWork: () => scope.resolve(PO_BACKGROUND_WORK_CONTRACT)?.snapshot(execution.sessionId),
    holdChanged: () => hold?.update(),
    translate: t,
    onError: (error) => context.onNotice(`Idle check failed: ${String(error)}`),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => check.dispose()));
  const stopWork = scope.follow(PO_BACKGROUND_WORK_CONTRACT, (backgroundWork) => {
    const registration = backgroundWork.register({
      provider: PO_IDLE_CHECK_WORK_PROVIDER,
      listActiveWork: () => check.listActiveWork(),
    });
    hold = registration;
    return () => {
      if (hold === registration) hold = undefined;
      registration.dispose();
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopWork));
  const stopAttention = directEvents?.subscribe(PO_SESSION_ATTENTION_EVENT, execution.sessionId, (payload) =>
    check.attention(payload as PoSessionAttention),
  );
  if (stopAttention) yield* Effect.addFinalizer(() => Effect.sync(stopAttention));

  // Registered once; the registry turns it on only while Help mode matches and revokes bound members on OFF and OFF->ON.
  const stopHelp = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    let closed = false;
    const registration = codemode.register(PACKAGE, {
      ...createNotificationSettingsNamespace({
        invocation,
        sessionId: execution.sessionId,
        settings,
        translate: t,
        assertAvailable() {
          agent.assertActive(PACKAGE);
          if (closed || !helpActive(agent.context.selection))
            throw new Error('notificationSettings needs the current Help mode session.');
        },
      }),
      when: PO_HELP_WHEN,
      // reload only refreshes this session's copy; set writes host or workspace config.
      access: { caller: 'main', effect: 'write', members: { read: { effect: 'read' }, reload: { effect: 'session' } } },
    });
    return () => {
      closed = true;
      registration.dispose();
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopHelp));

  const hooks: PoHeadlessHook[] = [
    { event: 'agent_settled', handle: () => check.settled() },
    { event: 'agent_start', handle: () => check.started() },
  ];
  // Routed hook files pick their hook out of the root value.
  const value: NotificationRoot = { hooks };
  return value;
});
