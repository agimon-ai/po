/** A BCP 47 language tag such as `en` or `zh-CN`. */
export type LocaleTag = string;

/** Translated messages keyed by stable ids such as `dashboard.settings.title`. */
export type LocaleCatalog = Readonly<Record<string, string>>;

/** One language a pack contributes. */
export interface LocaleContribution {
  readonly name: LocaleTag;
  /** English name, such as `Chinese (Simplified)`. */
  readonly label: string;
  /** The name in its own language, such as `简体中文`. */
  readonly nativeLabel: string;
  readonly messages: LocaleCatalog;
}

export const DEFAULT_LOCALE: LocaleTag = 'en';

/** True for a well-formed language tag this runtime's Intl accepts. */
export function isLocaleTag(value: unknown): value is LocaleTag {
  if (typeof value !== 'string' || value.length === 0 || value.length > 35) return false;
  try {
    return Intl.getCanonicalLocales(value).length === 1;
  } catch {
    return false;
  }
}

/** The canonical form of a tag (`zh-cn` becomes `zh-CN`), or undefined when it is malformed. */
export function canonicalLocale(value: unknown): LocaleTag | undefined {
  return isLocaleTag(value) ? Intl.getCanonicalLocales(value)[0] : undefined;
}

/** Roll up a selected pack's locale from the package roots admitted by the builder. */
export async function aggregateLocale(
  roots: readonly string[],
  tag: LocaleTag,
  readCatalog: (root: string, tag: LocaleTag) => Promise<string | undefined>,
): Promise<LocaleCatalog> {
  if (canonicalLocale(tag) !== tag || language(tag) === DEFAULT_LOCALE) {
    throw new Error(`Invalid translation catalog locale: ${tag}`);
  }
  const messages = new Map<string, string>();
  const owners = new Map<string, string>();
  for (const root of [...new Set(roots)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const text = await readCatalog(root, tag);
    if (text === undefined) continue;
    const source = `${root}/locales/${tag}.json`;
    let catalog: unknown;
    try {
      catalog = JSON.parse(text);
    } catch (cause) {
      throw new Error(`${source}: malformed JSON`, { cause });
    }
    if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) {
      throw new Error(`${source}: expected an object of translations`);
    }
    for (const [key, value] of Object.entries(catalog)) {
      if (!/^[a-z][\w-]*(?:\.[\w-]+)+$/u.test(key) || typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${source}: invalid translation for '${key}'`);
      }
      if (messages.has(key) && messages.get(key) !== value) {
        throw new Error(`${source}: conflicting translation for '${key}' in ${owners.get(key)}`);
      }
      messages.set(key, value);
      if (!owners.has(key)) owners.set(key, source);
    }
  }
  return Object.fromEntries(messages);
}

/** Checked in order, as gettext does: an explicit Po override, then the POSIX locale variables. */
const LOCALE_VARIABLES = ['PO_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG'] as const;

/**
 * The locale a process environment asks for, or undefined for none or the POSIX default.
 * `zh_CN.UTF-8` becomes `zh-CN`; `C` and `POSIX` mean no preference.
 */
export function resolveEnvLocale(environment: Readonly<Record<string, string | undefined>>): LocaleTag | undefined {
  for (const name of LOCALE_VARIABLES) {
    const raw = environment[name]?.trim();
    if (!raw) continue;
    const base = raw.split(/[.@]/u)[0].replace(/_/gu, '-');
    if (base === 'C' || base === 'POSIX') return undefined;
    return canonicalLocale(base);
  }
  return undefined;
}

const language = (tag: LocaleTag): string => tag.split('-')[0].toLowerCase();

/**
 * The first available locale that serves one of the requested tags, in request order: an exact
 * match first, then the same language (`zh-Hans-CN` is served by `zh-CN`). Undefined when none fit.
 */
export function matchLocale(requested: readonly unknown[], available: readonly LocaleTag[]): LocaleTag | undefined {
  for (const raw of requested) {
    const tag = canonicalLocale(raw);
    if (tag === undefined) continue;
    const exact = available.find((candidate) => candidate.toLowerCase() === tag.toLowerCase());
    if (exact !== undefined) return exact;
    const same = available.find((candidate) => language(candidate) === language(tag));
    if (same !== undefined) return same;
  }
  return undefined;
}

/** Replace `{name}` placeholders. Unknown names stay as written so a missing value is visible. */
export function formatMessage(template: string, vars?: Readonly<Record<string, string | number>>): string {
  if (vars === undefined) return template;
  return template.replace(/\{(\w+)\}/gu, (whole, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : whole,
  );
}

/**
 * Look up `key` for `locale` in `catalogs` (keyed by tag), trying the exact tag, then its language,
 * then the inline English `fallback`. English always reads the fallback, so the source stays the truth.
 */
export function translateMessage(
  catalogs: Readonly<Record<LocaleTag, LocaleCatalog>>,
  locale: LocaleTag | undefined,
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
): string {
  let message: string | undefined;
  if (locale !== undefined && language(locale) !== DEFAULT_LOCALE) {
    const tag = matchLocale([locale], Object.keys(catalogs));
    if (tag !== undefined && Object.hasOwn(catalogs[tag], key)) message = catalogs[tag][key];
  }
  return formatMessage(message ?? fallback, vars);
}

/**
 * The system prompt line asking the agent to reply in the person's language. English, or no language at all,
 * adds nothing, so English sessions keep the prompt they always had.
 */
export function personLocaleLine(locale: LocaleTag | undefined): string {
  if (locale === undefined || language(locale) === DEFAULT_LOCALE) return '';
  let name = locale;
  try {
    name = `${new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) ?? locale} (${locale})`;
  } catch {
    // A runtime without DisplayNames still names the tag, which models read fine.
  }
  return `Person's language: ${name}. Reply in this language unless the person writes in another.`;
}
