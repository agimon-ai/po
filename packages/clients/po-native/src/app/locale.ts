import { DEFAULT_LOCALE, type LocaleTag, canonicalLocale, matchLocale, setLocale } from '@agimon-ai/po-core/native';
import { allPluginLocales, subscribeWebPluginRegistry } from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';

const LOCALE_KEY = 'po.locale';

/** The language the person picked on this phone; `undefined` follows the device. */
export const localeStore = new Store<LocaleTag | undefined>(undefined);

function deviceLanguages(): readonly string[] {
  return [Intl.DateTimeFormat().resolvedOptions().locale];
}

/** The language packs the person's computers contribute. English is always offered beside them. */
export function nativeLocales(): readonly { readonly name: LocaleTag; readonly nativeLabel: string }[] {
  return allPluginLocales().map(({ locale }) => locale);
}

/** A pick whose pack has not arrived yet shows English until its computer connects; the pick is kept. */
function apply(pick: LocaleTag | undefined): void {
  const available = nativeLocales().map((locale) => locale.name);
  setLocale(pick === undefined ? (matchLocale(deviceLanguages(), available) ?? DEFAULT_LOCALE) : pick);
}

let watching = false;

export function loadLocale(): void {
  if (!watching) {
    watching = true;
    // Computers connect after launch, so a pack applies once its plugin arrives.
    subscribeWebPluginRegistry(() => apply(localeStore.state));
  }
  apply(localeStore.state);
  SecureStore.getItemAsync(LOCALE_KEY).then(
    (value) => {
      const pick = canonicalLocale(value);
      if (pick === undefined) return;
      localeStore.setState(() => pick);
      apply(pick);
    },
    // Unreadable means following the device, as the app does by default.
    () => undefined,
  );
}

export function setLocalePick(pick: LocaleTag | undefined): void {
  localeStore.setState(() => pick);
  apply(pick);
  const saved =
    pick === undefined ? SecureStore.deleteItemAsync(LOCALE_KEY) : SecureStore.setItemAsync(LOCALE_KEY, pick);
  saved.then(
    () => undefined,
    // Applied for this run; an unsaved pick only falls back to following the device next launch.
    () => undefined,
  );
}
