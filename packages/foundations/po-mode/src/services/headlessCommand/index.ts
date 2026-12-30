import type { PoHeadlessCommand } from '@agimon-ai/po-core/headless';
import { formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { ModeCatalogService } from '../../schemas/mode';
import { executeModeCommand, MODE_COMMAND, MODE_COMMAND_DESCRIPTION } from '../command';
export function headlessModeCommand(
  catalog: ModeCatalogService,
  scope?: Pick<PoServerScopeService, 'resolve'>,
): PoHeadlessCommand {
  return {
    name: MODE_COMMAND,
    description: MODE_COMMAND_DESCRIPTION,
    async execute(args, execution) {
      const executionClient = execution.client;
      await executeModeCommand(args, {
        catalog,
        kind: 'headless',
        t: (key, fallback, vars) =>
          scope?.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
          formatMessage(fallback, vars),
        ...(execution.mediaRegistration === undefined ? {} : { mediaRegistration: execution.mediaRegistration }),
        ...(execution.clientMetadata === undefined ? {} : { clientMetadata: execution.clientMetadata }),
        ui: {
          async select(title, options) {
            const selected = await executionClient.request({
              kind: 'select',
              title,
              options: options.map((label) => ({ label, value: label })),
            });
            return typeof selected === 'string' ? selected : undefined;
          },
          async input(title, message) {
            const entered = await executionClient.request({ kind: 'input', title, message });
            return typeof entered === 'string' ? entered : undefined;
          },
          async confirm(title, message) {
            const confirmed = await executionClient.request({ kind: 'confirm', title, message });
            return typeof confirmed === 'boolean' ? confirmed : undefined;
          },
          notify: (message, level) => executionClient.notify({ body: message, level }),
        },
      });
    },
  };
}
