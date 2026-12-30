import { formatMessage, matchLocale } from '@agimon-ai/po-core/locale';

import type { AuthLanguage, AuthLanguageSource } from './type';

/** A bounded, request-local language choice. Unsupported or excluded preferences fall back to English. */
export function authLanguage(headers?: Headers, source?: AuthLanguageSource): AuthLanguage {
  const lang = source?.();
  const preferences = (headers?.get('accept-language') ?? '')
    .slice(0, 4096)
    .split(',')
    .slice(0, 32)
    .map((entry) => {
      const [tag, ...parameters] = entry.trim().split(';');
      const weight = parameters.find((parameter) => parameter.trim().startsWith('q='));
      const q = weight === undefined ? 1 : Number(weight.trim().slice(2));
      return { tag: tag.trim(), q };
    })
    .filter(({ q }) => Number.isFinite(q) && q > 0 && q <= 1)
    .sort((a, b) => b.q - a.q);
  const locale =
    matchLocale(
      preferences.map(({ tag }) => tag),
      ['en', ...(lang?.locales() ?? [])],
    ) ?? 'en';
  return {
    locale,
    t: (key, fallback, vars) => lang?.t(locale, key, fallback, vars) ?? formatMessage(fallback, vars),
  };
}
