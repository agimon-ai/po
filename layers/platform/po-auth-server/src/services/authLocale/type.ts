import type { PoLangService } from '@agimon-ai/po-core/locale';

export type AuthTranslate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export interface AuthLanguage {
  locale: string;
  t: AuthTranslate;
}

/** Read the currently bound catalogs, rather than retaining a disposed service. */
export type AuthLanguageSource = () => Pick<PoLangService, 'locales' | 't'> | undefined;
