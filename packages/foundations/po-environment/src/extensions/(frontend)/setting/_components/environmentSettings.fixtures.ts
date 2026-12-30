// Story-only deterministic display data. Never imported by runtime panels.
import type { EnvironmentSettings } from '../../../../types/environmentSettings';
import type { EnvironmentSettingsModel } from './useEnvironmentSettings';

export const DEVELOPMENT = { id: 'env-dev', key: 'development', label: 'Development' };
export const PRODUCTION = { id: 'env-prod', key: 'production', label: 'Production' };
export const STAGING = { id: 'env-staging', key: 'staging', label: 'Staging' };
export const DEFAULTS: EnvironmentSettings = {
  revision: 1,
  defaultId: DEVELOPMENT.id,
  profiles: [DEVELOPMENT, PRODUCTION],
};
export const THREE: EnvironmentSettings = {
  revision: 4,
  defaultId: PRODUCTION.id,
  profiles: [DEVELOPMENT, STAGING, PRODUCTION],
};
export function fixture(
  settings: EnvironmentSettings = DEFAULTS,
  patch: Partial<EnvironmentSettingsModel> = {},
): EnvironmentSettingsModel {
  return {
    state: { status: 'ready', settings },
    notice: undefined,
    busy: undefined,
    newKey: '',
    newLabel: '',
    renaming: undefined,
    confirmDelete: undefined,
    setNewKey: () => undefined,
    setNewLabel: () => undefined,
    setRenaming: () => undefined,
    setConfirmDelete: () => undefined,
    create: async () => true,
    rename: async () => true,
    remove: async () => true,
    makeDefault: async () => true,
    reload: async () => undefined,
    ...patch,
  };
}
