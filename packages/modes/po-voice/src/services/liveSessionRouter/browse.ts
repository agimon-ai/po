import { observeApprovalSettlement } from '@agimon-ai/po-core/approval';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { LiveBrowseService, LiveDesktopGrantContext } from '@agimon-ai/po-core/liveDesktop';
import { runCleanups } from '@agimon-ai/po-core/pluginAbi';

import { approvalPin } from './guard';
import { settleAction, type LiveFence } from './settlement';

const LIVE_BROWSE_ALLOWLIST = new Set(['snapshot', 'inspect', 'click', 'fill', 'pressKey', 'navigate']);
type Host = Pick<PoHeadlessHostService, 'context' | 'runOperation'>;
type Operation = Parameters<NonNullable<Host['runOperation']>>[0];
type Member = Pick<Operation, 'args' | 'content' | 'facts' | 'recheck' | 'validateArgs'> & {
  name: string;
  redactFeedback?: (text: string) => string;
};
const blocked = (reason: string) => ({ outcome: 'blocked', reason });

/** A single call and its hook retry share the same adapter, scope and expiry. */
function liveBrowseRunAdapter(
  host: Host,
  fence: LiveFence,
  name: string,
  effect: 'read' | 'write',
  approvalScope: string,
) {
  const { liveFenceId, firstDeadlineAt, signal, sessionId } = fence;
  const { interaction, sessionContext } = host.context;
  const presence =
    interaction === 'unattended' ? 'unattended' : (sessionContext?.interaction ?? interaction ?? 'unattended');
  const cleanups: Array<() => void | Promise<void>> = [];
  let terminal: { outcome: string; reason?: string; failure?: string; notes?: readonly string[] } | undefined;
  let called = false;
  return {
    sessionId,
    caller: 'main',
    interaction: presence,
    signal,
    operationSignal: signal,
    toolCallId: liveFenceId,
    onDispose(cleanup: () => void | Promise<void>) {
      cleanups.push(cleanup);
    },
    dispose: () => runCleanups(cleanups.reverse(), 'Live Browse cleanup failed.'),
    result: () => terminal,
    reviewed: () => called,
    async operation<T>(member: Member, perform: (args: readonly unknown[]) => Promise<T>) {
      if (called || !host.runOperation || member.name !== 'browser.' + name)
        throw new Error('unexpected_live_operation');
      called = true;
      const { redactFeedback = () => '[redacted]', args, content, facts, recheck, validateArgs } = member;
      const execute = async (receipt?: object) => {
        if (!(await fence.revalidate())) throw new Error('stale_live_target');
        return host.runOperation!(
          {
            operation: { kind: 'codemode', name: member.name },
            args,
            content,
            facts,
            recheck,
            validateArgs,
            callId: liveFenceId,
            caller: 'main',
            interaction: presence,
            effect,
            liveApproval: { liveFenceId, firstDeadlineAt, approvalScope, receipt },
          },
          async (patched) => {
            if (patched !== args || !(await fence.revalidate())) throw new Error('changed_live_operation');
            return perform(args);
          },
          signal,
        );
      };
      let outcome = await execute();
      if (outcome.status === 'pending' && outcome.liveGrant && fence.service) {
        if (
          outcome.liveGrant.sessionId !== sessionId ||
          outcome.liveGrant.approvalId !== outcome.approvalId ||
          outcome.liveGrant.operationName !== member.name
        )
          throw new Error('invalid_hook_grant');
        const settled = await observeApprovalSettlement({
          ...fence,
          service: fence.service,
          keys: [outcome.liveGrant],
          dispatch: execute,
        });
        if (settled.status !== 'active') {
          terminal = { outcome: settled.status };
          throw new Error('live_hook_not_settled');
        }
        outcome = settled.result;
      }
      const notes = outcome.notes.map(redactFeedback);
      if (outcome.status !== 'executed') {
        terminal = { outcome: outcome.status, reason: redactFeedback(outcome.reason), notes };
        throw new Error('live_hook_not_executed');
      }
      if (outcome.failure !== undefined) {
        terminal = { outcome: 'executed', failure: redactFeedback(outcome.failure), notes };
        throw new Error('live_post_hook_failed');
      }
      return { value: outcome.value, notes };
    },
  };
}

export async function browseAction(
  fence: LiveFence,
  host: Host,
  browse: LiveBrowseService<unknown, unknown> | undefined,
  grant: LiveDesktopGrantContext,
  name: string,
  args: Record<string, unknown>,
) {
  if (!LIVE_BROWSE_ALLOWLIST.has(name)) return blocked('live_browse_member_not_allowed');
  const { pageId } = args;
  if (!browse || !host.runOperation || typeof pageId !== 'string' || !pageId.trim())
    return blocked('unsupported_browse_target_mapping');
  const effect = browse.resolveAccess(name).effect;
  const write = name !== 'snapshot' && name !== 'inspect';
  if (effect !== (write ? 'write' : 'read') || (write && !grant.capabilities.control))
    return blocked('live_browse_control_required');
  let windowId: number | undefined;
  let dispatchStarted = false;
  const check = () => {
    if (fence.signal.aborted || Date.now() >= fence.firstDeadlineAt) throw new Error('expired_live_browse');
  };
  const execution = Object.freeze({
    check,
    markDispatchStarted() {
      check();
      dispatchStarted = true;
    },
    firstDeadlineAt: fence.firstDeadlineAt,
  });
  const revalidate = async (): Promise<boolean> => {
    if (!(await fence.revalidate())) return false;
    const meta = await browse.inspectOwnedPageMeta(run, pageId);
    if (
      !meta ||
      (write && meta.writeQualified !== true) ||
      meta.active !== true ||
      meta.pageId !== pageId ||
      !Number.isSafeInteger(meta.windowId) ||
      meta.windowId <= 0 ||
      (grant.retention === 'ephemeral' && meta.recording !== false)
    )
      return false;
    windowId ??= meta.windowId;
    return meta.windowId === windowId && (await fence.revalidate());
  };
  const scoped = { ...fence, revalidate };
  const approvalScope = await approvalPin([fence.sessionId, fence.liveFenceId, name, args]);
  const adapter = liveBrowseRunAdapter(host, scoped, name, effect, approvalScope);
  const run = {
    ...adapter,
    liveRetention: grant.retention,
    liveBrowse: { control: grant.capabilities.control, verifyWindow: grant.verifyWindow.bind(grant), fence: execution },
  };
  const dispatch = async () => {
    if (!(await revalidate())) return blocked('unsupported_browse_target_mapping');
    const session = browse.bind(run) as Record<string, (input: Record<string, unknown>) => Promise<unknown>>;
    check();
    const value = await session[name]!({ ...args, markRef: false });
    if (!adapter.reviewed() || !(await revalidate()))
      return dispatchStarted ? { outcome: 'uncertain' } : blocked('unsupported_browse_target_mapping');
    return { outcome: 'executed', value };
  };
  try {
    if (!write) return await dispatch();
    if (!(await revalidate())) return blocked('unsupported_browse_target_mapping');
    const settled = await settleAction(scoped, 'browse', name, args, dispatch);
    return adapter.result() ?? (settled.status === 'active' ? settled.result : { outcome: settled.status });
  } catch {
    return (
      adapter.result() ?? (dispatchStarted ? { outcome: 'uncertain' } : blocked('unsupported_browse_target_mapping'))
    );
  } finally {
    await adapter.dispose();
  }
}
