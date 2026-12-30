import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { defineServerCommand } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { COMMAND_NAME } from '../../../../../constants/task';
import { reducerAction } from '../../../../../services/taskTool';
import root from '../root.server';

export default defineServerCommand(
  Effect.gen(function* () {
    const task = yield* root.tag;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return {
      name: COMMAND_NAME,
      description: 'List or clear the persistent task graph.',
      async execute(args: string, commandContext: PoHeadlessExecutionContext) {
        const action = args.trim() === 'clear' ? 'clear' : 'list';
        // The person typed /tasks clear, so unfinished work goes too. The counts come from
        // the locked mutation, so a write landing between a read and the clear cannot skew them.
        const result =
          action === 'clear'
            ? await reducerAction(task.store, action, { action, force: true }, task.maxTasks)
            : undefined;
        const cleared = (result?.details as { clear?: { count: number; kept: number } } | undefined)?.clear;
        // readFresh never refreshes task.store.snapshot, so list renders from the document it returns.
        const doc = action === 'list' ? await task.store.readFresh() : undefined;
        const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
          scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
          formatMessage(fallback, vars);
        const tasks = (doc?.tasks ?? []).filter((task) => task.status !== 'deleted');
        const statuses: Record<string, string> = {
          pending: t('task.command.pending', 'pending'),
          in_progress: t('task.command.inProgress', 'in progress'),
          completed: t('task.command.completed', 'completed'),
          failed: t('task.command.failed', 'failed'),
        };
        const body =
          action === 'clear'
            ? t('task.command.cleared', 'Closed task list. Cleared: {cleared}. Standing tasks kept: {count}.', {
                cleared: cleared?.count ?? 0,
                count: cleared?.kept ?? 0,
              })
            : tasks.length === 0
              ? t('task.command.empty', 'No tasks')
              : tasks
                  .map((task) => {
                    const form = task.status === 'in_progress' && task.activeForm ? ` (${task.activeForm})` : '';
                    const agent =
                      task.delegation && task.delegation.state !== 'cancelled' ? ` [${task.delegation.agent}]` : '';
                    const blocked = task.blockedBy?.length
                      ? ` ⛓ ${task.blockedBy.map((id) => `#${id}`).join(',')}`
                      : '';
                    const box = task.timebox;
                    const timebox = box
                      ? ` (${
                          box.target === undefined
                            ? t('task.command.timebox', 'timebox {window}', { window: box.window })
                            : t('task.command.standing', 'standing {target} per {window}', {
                                target: box.target,
                                window: box.window,
                              })
                        }${box.shift ? t('task.command.shift', ', shift {shift}', { shift: box.shift }) : ''}${box.target === undefined ? '' : task.runs ? t('task.command.runs', ', {count} runs, last {at}', { count: task.runs.total, at: task.runs.lastDoneAt }) : t('task.command.noRuns', ', no runs yet')})`
                      : '';
                    return `[${statuses[task.status] ?? task.status}] #${task.id} ${task.subject}${form}${agent}${timebox}${blocked}`;
                  })
                  .join('\n');
        await commandContext.client.notify({ body, level: 'info' });
      },
    };
  }),
);
