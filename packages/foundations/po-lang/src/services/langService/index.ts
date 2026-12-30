import { canonicalLocale, type LocaleCatalog, type LocaleTag, translateMessage } from '@agimon-ai/po-core/locale';
import type { PoLangService } from '@agimon-ai/po-core/locale';

/**
 * The host's `po/lang`: every language pack registers its catalog here and server code translates
 * through it. Several packs may extend one locale; later registrations win on the same key.
 */
export function createLangService(
  readComposition: () => Readonly<Record<LocaleTag, LocaleCatalog>> = () => ({}),
): PoLangService {
  const registrations = new Map<LocaleTag, LocaleCatalog[]>();
  let composition: Readonly<Record<LocaleTag, LocaleCatalog>> | undefined;
  let merged: Record<LocaleTag, LocaleCatalog> | undefined;

  const catalogs = () => {
    const current = readComposition();
    if (current !== composition) {
      composition = current;
      merged = undefined;
    }
    merged ??= {
      ...current,
      ...Object.fromEntries(
        [...registrations].map(([locale, parts]) => [locale, Object.assign({}, current[locale], ...parts)]),
      ),
    };
    return merged;
  };

  return {
    locales: () => Object.keys(catalogs()),
    register(locale, messages) {
      const tag = canonicalLocale(locale);
      if (tag === undefined) throw new Error(`Invalid locale tag: ${locale}`);
      const parts = registrations.get(tag) ?? [];
      parts.push(messages);
      registrations.set(tag, parts);
      merged = undefined;
      return () => {
        const index = parts.indexOf(messages);
        if (index === -1) return;
        parts.splice(index, 1);
        if (parts.length === 0) registrations.delete(tag);
        merged = undefined;
      };
    },
    t: (locale, key, fallback, vars) => translateMessage(catalogs(), locale, key, fallback, vars),
  };
}
