import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import type { EnvironmentAdministration, EnvironmentSettings } from './environmentSettings';

type Answer = ApiResponseOf<EnvironmentSettings>;

export const routes = {
  settings: { method: 'GET', path: '/', response: undefined as unknown as Answer },
  createProfile: { method: 'POST', path: '/profiles', response: undefined as unknown as Answer },
  updateProfile: { method: 'PATCH', path: '/profiles/:id', response: undefined as unknown as Answer },
  deleteProfile: { method: 'DELETE', path: '/profiles/:id', response: undefined as unknown as Answer },
  setDefault: { method: 'PUT', path: '/default', response: undefined as unknown as Answer },
  listGrants: {
    method: 'GET',
    path: '/grants',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['listGrants']>,
  },
  revokeGrant: {
    method: 'DELETE',
    path: '/grants/:id',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['revokeGrant']>,
  },
  listDeclarations: {
    method: 'GET',
    path: '/settings',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['listDeclarations']>,
  },
  viewVariables: {
    method: 'GET',
    path: '/variables/:id',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['viewVariables']>,
  },
  writeVariables: {
    method: 'PUT',
    path: '/variables/:id',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['writeVariables']>,
  },
  viewSettings: {
    method: 'GET',
    path: '/settings/:id',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['viewSettings']>,
  },
  writeSetting: {
    method: 'PUT',
    path: '/settings/:id',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['writeSetting']>,
  },
  resetSetting: {
    method: 'DELETE',
    path: '/settings/:id',
    response: undefined as unknown as ApiResponseOf<EnvironmentAdministration['resetSetting']>,
  },
} as const satisfies ApiRoutes;
