import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { Effect } from 'effect';

import { TOOLS_COMMAND } from '../../../../../constants/ui';
import { UiOperationError } from '../../../../../dataTypes/UiOperationError';
import { sessionToolNames } from '../../../../../services/sessionToolInventory';

/**
 * The TUI shell itself stays Pi-only. Inventory is the shared part and is exposed
 * from session data rather than silently installing a fake editor/widget host.
 *
 * Inventory is a command, never a context resource. It reports the tools observed
 * in the transcript, which is not the tool surface the current selection exposes:
 * as a prompt section it listed tools the session had since gated out, directly
 * contradicting the `Available tools:` block, and it grew for the whole session.
 */
export function createToolsCommand(t: (key: string, fallback: string) => string) {
  return {
    name: TOOLS_COMMAND,
    description: t(
      'ui.command.toolsDescription',
      'Show tools observed in this headless session. TUI rendering remains unavailable.',
    ),
    execute: (execution: PoHeadlessExecutionContext) =>
      Effect.gen(function* () {
        const names = yield* sessionToolNames(execution.session);
        yield* Effect.tryPromise({
          try: async () =>
            execution.client.notify({
              title: t('ui.notification.tools', 'Po tools'),
              body: names.size
                ? [...names].sort().join('\n')
                : t('ui.notification.noTools', '(no tool calls recorded in this session)'),
              level: 'info',
              localization: {
                title: { key: 'ui.notification.tools', fallback: 'Po tools' },
                ...(names.size
                  ? {}
                  : { body: { key: 'ui.notification.noTools', fallback: '(no tool calls recorded in this session)' } }),
              },
            }),
          catch: (cause) => new UiOperationError({ cause }),
        });
      }),
  };
}
