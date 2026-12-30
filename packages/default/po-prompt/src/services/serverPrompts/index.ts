import type { PoHeadlessCommand } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, translateMessage } from '@agimon-ai/po-core/locale';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { COMMAND_NAME, SERVER_COMMAND_DESCRIPTION } from '../../constants/prompts';
import type { SavedPromptStore } from '../../types/prompt';

/** `localization` is read on each message, so a language pack bound later is picked up. */
export function createServerPromptCommand(
  store: SavedPromptStore,
  localization?: Pick<PoServerScopeService, 'resolve'>,
): PoHeadlessCommand {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    localization
      ?.resolve(PO_LANG_CONTRACT)
      ?.t(localization.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    translateMessage({}, undefined, key, fallback, vars);

  return {
    name: COMMAND_NAME,
    description: SERVER_COMMAND_DESCRIPTION,
    async execute(args, execution) {
      const prompts = await store.list();
      const requested = args.trim();
      if (!requested) {
        await execution.client.notify({
          title: t('prompt.notice.title', 'Po prompts'),
          localization: {
            title: { key: 'prompt.notice.title', fallback: 'Po prompts' },
            ...(!prompts.length ? { body: { key: 'prompt.notice.empty', fallback: '(no saved prompts)' } } : {}),
          },
          body:
            prompts.map((prompt) => `/${prompt.name}: ${prompt.description}`).join('\n') ||
            t('prompt.notice.empty', '(no saved prompts)'),
          level: 'info',
        });
        return;
      }
      const prompt = prompts.find((candidate) => candidate.name === requested);
      if (!prompt) {
        await execution.client.notify({
          body: t('prompt.notice.notFound', 'Saved prompt not found: {name}', { name: requested }),
          level: 'warning',
          localization: {
            body: {
              key: 'prompt.notice.notFound',
              fallback: 'Saved prompt not found: {name}',
              vars: { name: requested },
            },
          },
        });
        return;
      }
      await execution.session.prompt(prompt.text);
    },
  };
}
