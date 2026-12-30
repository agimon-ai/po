import { Store } from '@tanstack/store';
import { useCallback, useSyncExternalStore } from 'react';

import {
  canonicalLocale,
  DEFAULT_LOCALE,
  type LocaleCatalog,
  type LocaleTag,
  translateMessage,
} from '../../../schemas/locale';

type Vars = Readonly<Record<string, string | number>>;

interface I18nState {
  readonly locale: LocaleTag;
  readonly catalogs: Readonly<Record<LocaleTag, LocaleCatalog>>;
}

const INITIAL: I18nState = { locale: DEFAULT_LOCALE, catalogs: {} };

// One page-wide store: po-core/web and po-core/native are host singletons, so every plugin shares it.
const store = new Store<I18nState>(INITIAL);
const registrations = new Map<LocaleTag, Set<LocaleCatalog>>();
const subscribe = (listener: () => void): (() => void) => store.subscribe(listener).unsubscribe;
const readLocale = (): LocaleTag => store.state.locale;
const readState = (): I18nState => store.state;

export function currentLocale(): LocaleTag {
  return store.state.locale;
}

/** Observe language changes outside React; catalog registration alone does not trigger the listener. */
export function subscribeLocale(listener: () => void): () => void {
  let locale = currentLocale();
  return subscribe(() => {
    const next = currentLocale();
    if (next === locale) return;
    locale = next;
    listener();
  });
}

/** Switch the UI language. A malformed tag falls back to English. */
export function setLocale(tag: unknown): void {
  const locale = canonicalLocale(tag) ?? DEFAULT_LOCALE;
  if (locale !== store.state.locale) store.setState((state) => ({ ...state, locale }));
}

/** Add messages for a locale; later registrations win per key until their own registration is removed. */
export function registerLocaleCatalog(locale: LocaleTag, messages: LocaleCatalog): () => void {
  const tag = canonicalLocale(locale);
  if (tag === undefined) throw new Error(`Invalid locale tag: ${String(locale)}`);
  const catalog = { ...messages };
  const layers = registrations.get(tag) ?? new Set<LocaleCatalog>();
  layers.add(catalog);
  registrations.set(tag, layers);
  store.setState((state) => ({
    ...state,
    catalogs: { ...state.catalogs, [tag]: { ...state.catalogs[tag], ...catalog } },
  }));
  return () => {
    if (registrations.get(tag) !== layers || !layers.delete(catalog)) return;
    if (layers.size === 0) registrations.delete(tag);
    const current = [...layers].reduce<LocaleCatalog>((merged, layer) => ({ ...merged, ...layer }), {});
    store.setState((state) => ({ ...state, catalogs: { ...state.catalogs, [tag]: current } }));
  };
}

/** Translate outside React. Components use `useT` so they rerender when the language changes. */
export function t(key: string, fallback: string, vars?: Vars): string {
  return translateMessage(store.state.catalogs, store.state.locale, key, fallback, vars);
}

export function useLocale(): LocaleTag {
  return useSyncExternalStore(subscribe, readLocale, readLocale);
}

export function useT(): (key: string, fallback: string, vars?: Vars) => string {
  const state = useSyncExternalStore(subscribe, readState, readState);
  return useCallback(
    (key: string, fallback: string, vars?: Vars) => translateMessage(state.catalogs, state.locale, key, fallback, vars),
    [state],
  );
}

export function resetLocaleForTests(): void {
  registrations.clear();
  store.setState(() => INITIAL);
}
