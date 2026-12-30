import { canonicalLocale, formatMessage, PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

type Vars = Readonly<Record<string, string | number>>;

/** Translates through po/lang when present, in the person's locale or the environment's PO_LANG. */
export function createGitTranslator(scope: Pick<PoServerScopeService, 'resolve'>) {
  return (
    environment: Readonly<Record<string, string | undefined>> | undefined,
    key: string,
    fallback: string,
    vars?: Vars,
  ): string =>
    scope
      .resolve(PO_LANG_CONTRACT)
      ?.t(
        scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read() ?? canonicalLocale(environment?.PO_LANG),
        key,
        fallback,
        vars,
      ) ?? formatMessage(fallback, vars);
}
