import { Store } from '@tanstack/store';

import { readSettingsConfig } from '../services/settingsApi';

/** The config key the web's Background tab writes; the phone draws the same one background. */
export const BACKDROP_KEY = 'web.backdrop';

/**
 * `web.backdrop` on the computer whose template the app draws: `none`, `<pluginId>/<fillId>`, or unset for
 * Po's eucalyptus. Until it is read, the phone draws the default, as the web does before its config loads.
 */
export const backdropChoiceStore = new Store<{ hostId?: string; value?: string }>({});

export function setBackdropChoice(value: string | undefined, hostId?: string): void {
  backdropChoiceStore.setState((state) =>
    state.hostId === hostId && state.value === value
      ? state
      : { ...(hostId === undefined ? {} : { hostId }), ...(value === undefined ? {} : { value }) },
  );
}

/** Reads the host's background choice; an unreadable config keeps whatever the phone draws now. */
export async function loadBackdropChoice(hostId?: string): Promise<void> {
  const read = await readSettingsConfig([BACKDROP_KEY], undefined, hostId).catch(() => undefined);
  if (read !== undefined && 'config' in read) setBackdropChoice(read.config.values[BACKDROP_KEY]?.value, hostId);
}
