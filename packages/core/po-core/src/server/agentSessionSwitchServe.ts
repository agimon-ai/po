import { poForbidden, PoProtocolError, type PoServeSelf } from '@agimon-ai/po-contract';
import type { PoProtocolServer } from '@agimon-ai/po-transport';

import { PoSessionSwitchContract } from '../exports/sessionProtocol';
import type { SessionSwitchAdmission } from '../schemas/sessionSwitch';
import { promptReceipt, requireAssistant, requireManager, requireQueueAuthor } from './agentSessionAccess';
import { isSelectionCommand } from './agentSessionRuntimeSupport';
import type { AgentSessionRuntime, AgentSessionRuntimeOptions } from './agentSessionRuntimeSupport';
import type { AgentSessionBinding, contextOf as toContext } from './agentSessionServe';
import { modelCapabilities, switchModelSettings } from './sessionModelSwitch';

/** The sidecar shares one session generation and never grants a capability on a methods-only route. */
export function serveSessionSwitch<P extends Record<string, unknown>>(
  server: PoProtocolServer<P>,
  resolve: (sessionId: string, principal: P) => AgentSessionBinding | undefined,
  openSidecarCore: (
    self: PoServeSelf,
    sessionId: string,
    role: string,
    binding: AgentSessionBinding,
    options: AgentSessionRuntimeOptions,
  ) => { readonly value: { runtime: AgentSessionRuntime } },
  contextOf: typeof toContext,
) {
  server.serve(PoSessionSwitchContract, ({ sessionId }, principal, self) => {
    const binding = resolve(sessionId, principal);
    if (!binding) throw poForbidden('No session ' + sessionId);
    const optionsForSession = binding.options;
    const direct = optionsForSession?.runtime;
    const coordinator = direct?.settingsSwitch;
    if (
      binding.forward ||
      binding.methods ||
      !optionsForSession ||
      !direct ||
      !coordinator?.outcome ||
      !coordinator.revisions
    ) {
      binding.onRelease?.();
      throw new PoProtocolError({ code: 'not_found', message: 'Session settings switches unavailable on this route.' });
    }
    self.open(
      async () => binding,
      (held) => held.onRelease?.(),
    );
    const opened = openSidecarCore(self, sessionId, 'settings', binding, optionsForSession);
    const guard = (write = true) => {
      if (!binding.permitted()) throw poForbidden('This session is no longer available.');
      if (write && binding.interactive?.() === false)
        throw poForbidden('You can view this session, but not act in it.');
    };
    const person = (text: string) => {
      guard();
      binding.onPersonMessage?.(text);
      return opened.value.runtime;
    };
    const revisions = () => coordinator.revisions!();
    // Only public setting errors may cross the transport; internal exceptions remain private.
    const respond = async <T>(result: Promise<T>): Promise<T> => {
      try {
        return await result;
      } catch (error) {
        if (error instanceof PoProtocolError) throw error;
        const allowed = [
          'Missing model settings.',
          'Requested model is unavailable.',
          'Fast mode requires an OpenAI Codex model',
          'Unsupported thinking level.',
          'Settings changed again',
          'Waiting message unavailable',
          'Stale switch.',
          'Stale switch. Select settings again.',
        ];
        const reason =
          error instanceof Error && allowed.includes(error.message) ? error.message : 'Settings request was rejected.';
        throw new PoProtocolError({ code: 'failed', message: reason, reason: 'settings_rejected' });
      }
    };
    const ack = (result: Pick<SessionSwitchAdmission, 'id' | 'status' | 'disposition' | 'winners'> | void) => {
      if (!result) throw new Error('Missing settings acknowledgement.');
      const { id, status, winners, disposition } = result;
      return {
        id,
        status,
        winners,
        disposition: disposition ?? (status === 'unchanged' ? ('unchanged' as const) : ('started' as const)),
        revisions: revisions(),
      };
    };
    return {
      revisions: async () => {
        guard(false);
        return revisions();
      },
      modelCapabilities: (model) => {
        guard(false);
        return respond(modelCapabilities(direct, model));
      },
      outcome: async ({ requestId }) => {
        guard(false);
        return coordinator.outcome!(requestId) ?? null;
      },
      async setModelSettings({ requestId, ...change }) {
        await requireManager(binding);
        await requireAssistant(direct);
        guard();
        return ack(
          await respond(switchModelSettings(direct, change, 'session.setModelSettings', guard, false, requestId)),
        );
      },
      async retry({ id, requestId, withoutCompaction }) {
        await requireManager(binding);
        await requireAssistant(direct);
        guard();
        return ack(
          await respond(
            withoutCompaction === true ? coordinator.retry(id, requestId, true) : coordinator.retry(id, requestId),
          ),
        );
      },
      async dismiss({ id, requestId }) {
        await requireManager(binding);
        guard();
        if (!coordinator.dismiss) throw new Error('Cannot dismiss this switch.');
        await respond(Promise.resolve(coordinator.dismiss(id, requestId)));
        const unchanged = coordinator.outcome?.(requestId)?.status === 'unchanged';
        return ack({
          id,
          status: unchanged ? 'unchanged' : 'accepted',
          disposition: unchanged ? 'unchanged' : 'started',
          winners: coordinator.current()?.winners,
        });
      },
      prompt: async (args, ctx) => {
        const command = args.text.trimStart();
        if (isSelectionCommand(command)) await requireManager(binding, command);
        const receipt = await promptReceipt(binding, args);
        return person(args.text).prompt(args, contextOf(ctx), binding.client, binding.humanActor, undefined, receipt);
      },
      steer: (args, ctx) => person(args.text).steer(args, contextOf(ctx), binding.humanActor),
      followUp: (args, ctx) => person(args.text).followUp(args, contextOf(ctx), binding.humanActor),
      enqueueAutomatic: (args, ctx) => person(args.text).enqueueAutomatic(args, contextOf(ctx), binding.humanActor),
      promoteQueued: async (args, ctx) => {
        guard();
        await requireQueueAuthor(binding, direct, args.id, args.operationId);
        guard();
        return opened.value.runtime.promoteQueued(args, contextOf(ctx));
      },
      confirmQueued: async ({ id, displayedRevisions }) => {
        guard();
        await requireQueueAuthor(binding, direct, id);
        await requireAssistant(direct);
        guard();
        if (!direct.confirmQueued) throw new Error('Queue confirmation unavailable.');
        await respond(direct.confirmQueued(id, displayedRevisions));
      },
    };
  });
}
