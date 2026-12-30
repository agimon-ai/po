import {
  canonicalLocale,
  DEFAULT_LOCALE,
  type LocaleContribution,
  type LocaleTag,
  matchLocale,
  registerLocaleCatalog,
  setLocale,
} from '@agimon-ai/po-core/web';

import { dashboardLogger } from '../lib/dashboardLogger';
import { allPluginLocales } from '../lib/pluginRegistry';

/** The language the person picked; absent means follow the browser. */
export const LOCALE_STORAGE_KEY = 'po.web.locale';
/** A copy of the picked pack's messages, so the first paint is in that language before plugins load. */
const SNAPSHOT_KEY = `${LOCALE_STORAGE_KEY}.snapshot`;

let removeSnapshot: (() => void) | undefined;

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/** The remembered pick, or undefined when the page follows the browser. */
export function storedLocale(): LocaleTag | undefined {
  try {
    return canonicalLocale(storage()?.getItem(LOCALE_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

/** The snapshot is read back from localStorage, so it is checked like any pack before it is used. */
function readSnapshot(tag: LocaleTag): LocaleContribution | undefined {
  try {
    const raw = storage()?.getItem(SNAPSHOT_KEY);
    const value = raw ? (JSON.parse(raw) as Partial<LocaleContribution>) : undefined;
    if (value?.name !== tag || typeof value.messages !== 'object' || value.messages === null) return undefined;
    if (!Object.values(value.messages).every((message) => typeof message === 'string')) return undefined;
    return value as LocaleContribution;
  } catch {
    return undefined;
  }
}

function remember(locale: LocaleContribution | null): void {
  try {
    if (locale === null) {
      storage()?.removeItem(LOCALE_STORAGE_KEY);
      storage()?.removeItem(SNAPSHOT_KEY);
      return;
    }
    storage()?.setItem(LOCALE_STORAGE_KEY, locale.name);
    storage()?.setItem(SNAPSHOT_KEY, JSON.stringify(locale));
  } catch (error) {
    // Private mode or a full quota: the language still applies now, but the next first paint is English.
    dashboardLogger.warn('Po could not remember the language', { error });
  }
}

function show(tag: LocaleTag): void {
  setLocale(tag);
  document.documentElement.lang = tag;
}

function browserLanguages(): readonly string[] {
  return typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);
}

/** The languages the picker offers: each pack the person's computers contribute. English is always offered beside them. */
export function availableLocales(): readonly LocaleContribution[] {
  return allPluginLocales().map(({ locale }) => locale);
}

/** Puts the remembered language on the page before the first render, from its snapshot. */
export function applyStoredLocale(): void {
  const stored = storedLocale();
  const snapshot = stored === undefined ? undefined : readSnapshot(stored);
  if (snapshot !== undefined) {
    removeSnapshot?.();
    removeSnapshot = registerLocaleCatalog(snapshot.name, snapshot.messages);
  }
  show(snapshot?.name ?? DEFAULT_LOCALE);
}

/**
 * Settles the language once plugins are installed: the picked pack's current messages replace the
 * snapshot, a pack that is gone is forgotten, and with no pick the browser's language is matched.
 */
export function reconcileStoredLocale(): void {
  removeSnapshot?.();
  removeSnapshot = undefined;
  const locales = availableLocales();
  const stored = storedLocale();
  if (stored !== undefined && stored !== DEFAULT_LOCALE) {
    const picked = locales.find((locale) => locale.name === stored);
    remember(picked ?? null);
    if (picked !== undefined) return show(picked.name);
  }
  if (stored === DEFAULT_LOCALE) return show(DEFAULT_LOCALE);
  show(
    matchLocale(
      browserLanguages(),
      locales.map((locale) => locale.name),
    ) ?? DEFAULT_LOCALE,
  );
}

/** Switches the language and remembers it. `null` goes back to following the browser. */
export function selectLocale(tag: LocaleTag | null): void {
  if (tag === null) {
    remember(null);
    return reconcileStoredLocale();
  }
  if (tag === DEFAULT_LOCALE) {
    try {
      storage()?.setItem(LOCALE_STORAGE_KEY, DEFAULT_LOCALE);
      storage()?.removeItem(SNAPSHOT_KEY);
    } catch (error) {
      dashboardLogger.warn('Po could not remember the language', { error });
    }
    return show(DEFAULT_LOCALE);
  }
  const picked = availableLocales().find((locale) => locale.name === canonicalLocale(tag));
  if (picked === undefined) return;
  remember(picked);
  show(picked.name);
}
