/** Host settings wire serialization. */

import type {
  RepositorySelectionValue,
  RepositorySettingsView,
  SettingsConfigView,
  SettingsFileScope,
  SettingsWireConfigView,
  SettingsWireOrigin,
} from '../../types/settings';

/** Host settings wire serialization. */
export type SettingsWireValue<T extends string> = T;

/** A repository view as the wire sends it, with each selection origin in wire spelling. */
export type RepositorySettingsWireView = Omit<RepositorySettingsView, 'selection'> & {
  selection: {
    [K in keyof RepositorySettingsView['selection']]: Omit<RepositorySettingsView['selection'][K], 'origin'> & {
      origin: SettingsWireOrigin;
    };
  };
};

/** The host settings API uses host scope in both directions. */
export function settingsScopeToWire<T extends string>(value: T): SettingsWireValue<T> {
  return value;
}

/** Only host and repository name files on this host. */
export function settingsScopeFromWire(value: unknown): SettingsFileScope | undefined {
  return value === 'host' || value === 'repository' ? value : undefined;
}

/** Host settings wire serialization. */
export function settingsConfigViewToWire(view: SettingsConfigView): SettingsWireConfigView {
  const values: SettingsWireConfigView['values'] = {};
  for (const [key, entry] of Object.entries(view.values)) {
    values[key] = {
      ...(entry.value === undefined ? {} : { value: entry.value }),
      origin: settingsScopeToWire(entry.origin),
      ...(entry.fromGlobal === true ? { fromGlobal: true as const } : {}),
      scope: settingsScopeToWire(entry.scope),
    };
  }
  return {
    repoRoot: view.repoRoot,
    values,
    hashes: {
      host: view.hashes.host,
      repository: view.hashes.repository,
    },
  };
}

function selectionToWire<T>(value: RepositorySelectionValue<T>): Omit<RepositorySelectionValue<T>, 'origin'> & {
  origin: SettingsWireOrigin;
} {
  return { ...value, origin: settingsScopeToWire(value.origin) };
}

/** The repository routes' response body, with selection origins in wire spelling. */
export function repositorySettingsViewToWire(view: RepositorySettingsView): RepositorySettingsWireView {
  return {
    ...view,
    selection: {
      preset: selectionToWire(view.selection.preset),
      domains: selectionToWire(view.selection.domains),
      profile: selectionToWire(view.selection.profile),
    },
  };
}
