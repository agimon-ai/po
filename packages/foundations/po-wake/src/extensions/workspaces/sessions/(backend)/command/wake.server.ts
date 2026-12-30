import { formatMessage } from '@agimon-ai/po-core/locale';
import { defineServerCommand, PoInvocation, type PathSupplied } from '@agimon-ai/po-core/pluginAbi';
import type { PoPluginCommand } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, Exit, Result } from 'effect';

import { COMMAND_DESCRIPTION } from '../../../../../constants/wake';
import { WakeStateReadError } from '../../../../../dataTypes/wakeCommandErrors';
import wakeSessionRoot from '../root.server';

const WAKE_STATE_READ_FAILURE = 'Wake state read failed.';
/**
 * `/wake`: the standing work every plugin reports for this session, so a person can see why an assistant sleeps.
 * `/wake describe`: when it wakes next and why, plus the last delivery, planner, or evaluator outcome, without nudge text or evaluator prompts.
 */
export default defineServerCommand(
  Effect.gen(function* () {
    const root = yield* wakeSessionRoot.tag;
    const invocation = yield* PoInvocation;
    const command: PathSupplied<PoPluginCommand, 'name'> = {
      kind: 'command',
      description: `${COMMAND_DESCRIPTION} (including the last delivery, planner, or evaluator outcome, never nudge or evaluator text)`,
      async execute(args, execution) {
        const t =
          root.translate ??
          ((_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
            formatMessage(fallback, vars));
        if (!root.isTrustedAssistant()) {
          await execution.notify({
            // po-assistant-terminology: ignore - stable i18n key ID
            body: t('wake.notice.notBot', 'Wake is off: this is not an assistant session.'),
            level: 'info',
          });
          return;
        }
        const exit = await invocation.runExit(
          Effect.tryPromise({
            try: async () =>
              args.trim() === 'describe'
                ? ({ kind: 'describe', value: await root.describe() } as const)
                : ({ kind: 'records', value: await root.read() } as const),
            catch: (cause) => new WakeStateReadError({ cause }),
          }).pipe(Effect.withSpan('po_wake.read_state')),
          { signal: execution.signal },
        );
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterruptsOnly(exit.cause)) return;
          const failure = Cause.findError(exit.cause);
          const cause = Result.isSuccess(failure) ? failure.success.cause : exit.cause;
          if (cause instanceof Error) throw cause;
          throw new Error(WAKE_STATE_READ_FAILURE, { cause });
        }
        if (exit.value.kind === 'describe') {
          const wake = exit.value.value;
          const time = (at: number) => new Date(at).toISOString();
          const lines = [
            t('wake.describe.period', 'Period: {minutes} min ({source})', {
              minutes: Math.round(wake.period.ms / 60_000),
              source: wake.period.source,
            }),
            ...wake.deadlines.map((deadline) =>
              t('wake.describe.deadline', '- {slot} at {at}{origin}', {
                slot: deadline.slot,
                at: time(deadline.at),
                origin: deadline.origin ? ` (${deadline.origin})` : '',
              }),
            ),
            ...(wake.deadlines.length ? [] : [t('wake.describe.none', 'No wake is armed.')]),
            ...(wake.last
              ? [
                  t('wake.describe.last', 'Last: {kind} {status} at {at}', {
                    kind: wake.last.kind,
                    status: wake.last.status,
                    at: time(wake.last.at),
                  }),
                ]
              : []),
          ];
          await execution.notify({ body: lines.join('\n'), level: 'info' });
          return;
        }
        const read = exit.value.value;
        if (read.status !== 'ok') {
          await execution.notify({
            body: t('wake.notice.unavailable', 'Wake records are unavailable: {reason}', { reason: read.reason }),
            level: 'warning',
          });
          return;
        }
        const lines = read.records.map(
          (entry) =>
            `${entry.line ?? `- ${entry.title}`}${entry.covers ? ` [${t('wake.record.covers', 'covers')}]` : ''}${entry.due ? ` [${t('wake.record.due', 'due')}]` : ''}`,
        );
        await execution.notify({
          body: lines.length ? lines.join('\n') : t('wake.notice.empty', 'No standing work.'),
          level: 'info',
        });
      },
    };
    return command;
  }),
);
