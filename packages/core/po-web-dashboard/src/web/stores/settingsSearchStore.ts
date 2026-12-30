import { Store } from '@tanstack/store';

/** The Settings search typed in the top bar, read by the section menu beside the page. */
export const settingsSearchStore = new Store<{ search: string }>({ search: '' });

export function setSettingsSearch(search: string): void {
  settingsSearchStore.setState(() => ({ search }));
}
