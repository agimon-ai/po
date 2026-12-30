export {
  acquireConfigStore,
  createConfigStore,
  createConfigStoreProxy,
  type AcquireConfigStoreOptions,
  type ConfigStoreOptions,
  type ScopedConfigStore,
} from '../services/configStore';
export type {
  ConfigChange,
  ConfigEdit,
  ConfigEditApproval,
  ConfigEditRequest,
  ConfigEditValue,
  ConfigLayerInfo,
  ConfigResolution,
  ConfigStoreLevel,
  ConfigWriteOptions,
  ConfigWriteRefusal,
  ConfigWriteResult,
  GlobalConfigWriter,
  HierarchicalConfigService,
} from '../services/configStore/type';
export { assertLayerMayDeclare, authorizeConfigEdit } from '../services/configAuthority';
export type { ConfigEditDecision, ConfigEditPolicyRequest } from '../services/configAuthority/type';
export {
  PO_SESSION_CONFIG_ENTRY_TYPE,
  applySessionConfigOverrides,
  editSessionConfigOverrides,
  isSessionConfigOverrides,
  readSessionConfigOverrides,
  writeSessionConfigOverrides,
  type SessionConfigJournal,
  type SessionConfigOverride,
  type SessionConfigOverrides,
} from '../services/sessionConfigLayer';
export {
  PO_GLOBAL_CONFIG_WRITER_CONTRACT,
  PO_HOST_CONFIG_STORE_CONTRACT,
  PO_SESSION_CONFIG_STORE_CONTRACT,
  PO_WORKSPACE_CONFIG_STORE_CONTRACT,
} from '../schemas/configContract';
export { ConfigStoreUnavailableError, PoConfigConflictError } from '../dataTypes/configErrors';
export { CONFIG_LAYER_NAMES, configLayersOf, isSessionConfigKey } from '../services/configPolicy';
export type { ConfigLayerName } from '../types/config';
