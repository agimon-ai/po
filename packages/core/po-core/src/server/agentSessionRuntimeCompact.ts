import { createPoNotificationEntryData, PO_NOTIFICATION_ENTRY_TYPE } from '../schemas/notification';
import { observe } from '../services/serverTelemetry';
import type { ManualCompactionOutcome } from '../types/server/directHarnessRuntime';
import { requireAssistant } from './agentSessionAccess';
import { type AgentSessionRuntimeState, type AgentSessionPublisher } from './agentSessionRuntimeLive';
import { type AgentSessionRuntime } from './agentSessionRuntimeSupport';

export function createAgentSessionCompactMethods(
  ctx: AgentSessionRuntimeState,
  publisher: AgentSessionPublisher,
): Pick<AgentSessionRuntime, 'compact'> {
  const { options } = ctx;
  const { guardContext } = publisher;
  return {
    async compact(args, context) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      const clear = args.clear === true;
      const t = options.translate ?? ((_key: string, fallback: string) => fallback);
      if (clear) {
        await options.runtime.compact(args.customInstructions, true);
        // The transcript stays after a clear, so a journaled notice marks where the model's memory now starts.
        await options.runtime.appendCustomEntry(
          PO_NOTIFICATION_ENTRY_TYPE,
          createPoNotificationEntryData({
            body: t('core.notifications.contextCleared', 'Context cleared. Po starts fresh from here.'),
          }),
        );
        return null;
      }
      const commandId = typeof args.commandId === 'string' && args.commandId.trim() ? args.commandId.trim() : undefined;
      const appendManualNotice = async (outcome: ManualCompactionOutcome) => {
        try {
          const notice =
            outcome.status === 'completed'
              ? createPoNotificationEntryData({
                  body: t('core.notifications.contextCompacted', 'Conversation context compacted.'),
                })
              : outcome.status === 'nothing_to_compact'
                ? createPoNotificationEntryData({
                    body: t('core.notifications.nothingToCompact', 'Nothing new to compact.'),
                  })
                : outcome.status === 'cancelled'
                  ? createPoNotificationEntryData({
                      body: t('core.notifications.compactionCancelled', 'Compaction cancelled.'),
                    })
                  : createPoNotificationEntryData({
                      body: `${t('core.notifications.compactionFailed', 'Compaction failed:')} ${outcome.error}`,
                      level: 'error',
                    });
          await options.runtime.appendCustomEntry(PO_NOTIFICATION_ENTRY_TYPE, notice);
          return true;
        } catch (error) {
          // Compaction itself has already settled; record the notice failure and return false as an explicit fallback.
          if (options.telemetry) {
            observe(
              Promise.resolve().then(() =>
                options.telemetry!.recordEvent('po_server.compact_notice_failed', {
                  session_id: options.sessionId,
                  outcome: outcome.status,
                  error: error instanceof Error ? error.message : String(error),
                }),
              ),
            );
          }
          return false;
        }
      };
      if (args.waitFor === 'accepted') {
        const admitted = await options.runtime.admitCompact(args.customInstructions, {
          clear: false,
          ...(commandId === undefined ? {} : { commandId }),
        });
        if (options.telemetry) {
          observe(
            Promise.resolve().then(() =>
              options.telemetry!.recordEvent('po_server.compact_admitted', {
                session_id: options.sessionId,
                status: admitted.status,
                ...(admitted.status === 'accepted' ? { task_id: admitted.taskId } : {}),
                ...(commandId === undefined ? {} : { command_id: commandId }),
              }),
            ),
          );
        }
        if (admitted.status === 'noop') {
          await appendManualNotice({ status: 'nothing_to_compact' });
          if (options.telemetry) {
            observe(
              Promise.resolve().then(() =>
                options.telemetry!.recordEvent('po_server.compact_completed', {
                  session_id: options.sessionId,
                  outcome: 'nothing_to_compact',
                  ...(commandId === undefined ? {} : { command_id: commandId }),
                }),
              ),
            );
          }
          return { status: 'noop', reason: 'nothing_to_compact' } as { [key: string]: string };
        }
        observe(
          admitted.settled.then(async (outcome) => {
            await appendManualNotice(outcome);
            if (options.telemetry) {
              observe(
                Promise.resolve().then(() =>
                  options.telemetry!.recordEvent('po_server.compact_completed', {
                    session_id: options.sessionId,
                    outcome: outcome.status,
                    task_id: admitted.taskId,
                    ...(commandId === undefined ? {} : { command_id: commandId }),
                  }),
                ),
              );
            }
          }),
        );
        return { status: 'accepted', taskId: admitted.taskId } as { [key: string]: string };
      }
      await options.runtime.compact(args.customInstructions, false);
      return null;
    },
  };
}
