import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import { MANAGEMENT_PLAYBOOK_PATH, MANAGEMENT_SCRIPTS_PATH } from '../constants/profileManagement';
import type { CloudCredentialsSnapshot } from './cloudCredentials';
import type { PersonProfile } from './personProfile';
import type {
  ManagementCatalog,
  ManagementMemoryEntry,
  ManagementMemoryPage,
  ManagementPlaybook,
  ManagementProfileDetail,
  ManagementProfileStatus,
  ManagementScriptList,
  ManagementScriptPromotion,
  ManagementScriptSource,
} from './profileManagement';

export const routes = {
  profileCredentials: {
    method: 'GET',
    path: '/management/credentials',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<CloudCredentialsSnapshot>,
  },
  editProfileCredentials: {
    method: 'PUT',
    path: '/management/credentials',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<{ revision: number }>,
  },
  me: {
    method: 'GET',
    path: '/me',
    response: undefined as unknown as ApiResponseOf<PersonProfile>,
  },
  updateMe: {
    method: 'PUT',
    path: '/me',
    response: undefined as unknown as ApiResponseOf<PersonProfile>,
  },
  myAvatar: {
    method: 'GET',
    path: '/me/avatar',
    response: undefined as unknown as ApiResponseOf<{ avatar: string | null; revision: number }>,
  },
  updateMyAvatar: {
    method: 'PUT',
    path: '/me/avatar',
    response: undefined as unknown as ApiResponseOf<PersonProfile>,
  },
  management: {
    method: 'GET',
    path: '/management',
    query: ['scope'],
    response: undefined as unknown as ApiResponseOf<ManagementCatalog>,
  },
  managementProfile: {
    method: 'GET',
    path: '/management/profile',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<ManagementProfileDetail>,
  },
  editProfile: {
    method: 'PUT',
    path: '/management/profile',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<{ revision: string }>,
  },
  /** Several sections at once: all saved, or none. Body `{ edits }`. */
  editProfileSections: {
    method: 'PUT',
    path: '/management/profile',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<{ revisions: Partial<Record<string, string>> }>,
  },
  editDefault: {
    method: 'PUT',
    path: '/management/default',
    query: ['scope'],
    response: undefined as unknown as ApiResponseOf<{ revision: string }>,
  },
  deleteProfile: {
    method: 'DELETE',
    path: '/management/profile',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<undefined>,
  },
  profileStatus: {
    method: 'GET',
    path: '/management/status',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<ManagementProfileStatus>,
  },
  memory: {
    method: 'GET',
    path: '/management/memory',
    query: ['name', 'query', 'cursor'],
    response: undefined as unknown as ApiResponseOf<ManagementMemoryPage>,
  },
  writeMemory: {
    method: 'POST',
    path: '/management/memory',
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<ManagementMemoryEntry>,
  },
  forgetMemory: {
    method: 'DELETE',
    path: '/management/memory',
    query: ['name', 'id', 'revision'],
    response: undefined as unknown as ApiResponseOf<undefined>,
  },
  playbook: {
    method: 'GET',
    path: MANAGEMENT_PLAYBOOK_PATH,
    query: ['name', 'reference'],
    response: undefined as unknown as ApiResponseOf<ManagementPlaybook>,
  },
  writePlaybook: {
    method: 'PUT',
    path: MANAGEMENT_PLAYBOOK_PATH,
    query: ['name', 'reference'],
    response: undefined as unknown as ApiResponseOf<{ revision: string }>,
  },
  scripts: {
    method: 'GET',
    path: MANAGEMENT_SCRIPTS_PATH,
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<ManagementScriptList>,
  },
  scriptSource: {
    method: 'GET',
    path: MANAGEMENT_SCRIPTS_PATH,
    query: ['name', 'script', 'session'],
    response: undefined as unknown as ApiResponseOf<ManagementScriptSource>,
  },
  promoteScript: {
    method: 'POST',
    path: MANAGEMENT_SCRIPTS_PATH,
    query: ['name', 'scope'],
    response: undefined as unknown as ApiResponseOf<ManagementScriptPromotion>,
  },
  removeScript: {
    method: 'DELETE',
    path: MANAGEMENT_SCRIPTS_PATH,
    query: ['name', 'script', 'session', 'revision'],
    response: undefined as unknown as ApiResponseOf<undefined>,
  },
  create: {
    method: 'POST',
    path: '/profiles',
    query: ['scope'],
    response: undefined as unknown as ApiResponseOf<{ name: string }>,
  },
} as const satisfies ApiRoutes;
