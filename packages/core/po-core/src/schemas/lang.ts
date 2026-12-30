import type { LocaleCatalog, LocaleTag } from './locale';
import { defineServiceContract } from './serverScope';

export const PO_LANG_SERVICE = 'po/lang';
export const PO_PERSON_LOCALE_SERVICE = 'po/person-locale';
export const PO_COMPOSITION_LOCALES_CONTRACT = defineServiceContract<
  () => Readonly<Record<LocaleTag, LocaleCatalog>>
>()('po/composition-locales', { scope: 'host', description: 'Read the catalogs prepared for the host composition.' });

/**
 * Server-side translation for text Po renders outside a client: notifications, push bodies and CLI
 * output. Language packs register their catalogs; callers pass the English text inline as the fallback.
 */
export interface PoLangService {
  /** Locales with a registered catalog. English is implicit and never listed. */
  locales(): readonly LocaleTag[];
  /** Add or extend a locale's catalog. The returned function removes this registration. */
  register(locale: LocaleTag, messages: LocaleCatalog): () => void;
  t(
    locale: LocaleTag | undefined,
    key: string,
    fallback: string,
    vars?: Readonly<Record<string, string | number>>,
  ): string;
}

export const PO_LANG_CONTRACT = defineServiceContract<PoLangService>()(PO_LANG_SERVICE, {
  scope: 'host',
  description: 'Translate server-rendered text through the catalogs language packs register.',
});

/** The language the person's device last sent with a message, for text one session renders, such as approval notices. */
export interface PoPersonLocale {
  read(): LocaleTag | undefined;
}

export const PO_PERSON_LOCALE_CONTRACT = defineServiceContract<PoPersonLocale>()(PO_PERSON_LOCALE_SERVICE, {
  scope: 'session',
  description: "Read the language of the person's device for text a session renders.",
});
