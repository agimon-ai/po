export { PO_GIT_ENGINE_SERVICE, createGitEngineService } from '../services/gitEngineService.js';
export type { GitEngineService, GitEngineOperation } from '../services/gitEngineService.js';
export { createSparoEngine } from '../services/createSparoEngine.js';
export type { SparoCapabilities } from '../services/createSparoEngine.js';
export { createPoFsAdapter } from '../services/fileSystem.js';
export type { SparoFileSystem, PoFileSystem } from '../services/fileSystem.js';
export { SparsePolicy, ProfileName } from '../schemas/SparsePolicy.js';
export type { SparsePolicyType } from '../schemas/SparsePolicy.js';
export { ConeFolder, SparseProfile } from '../schemas/SparseProfile.js';
export { SparoEngine } from '../services/SparoEngine.js';
export { GitClient } from '../services/GitClient.js';
export { ProfileService, profilePath, buildCone } from '../services/ProfileService.js';
export { WorktreeStateStore } from '../services/WorktreeStateStore.js';
export { LockfilePruner } from '../services/LockfilePruner.js';
export { SparoError, CommandFailedError, isSparoError } from '../dataTypes/sparoErrors.js';
export type {
  ICommandRunner,
  CommandOptions,
  CommandResult,
  CreateWorktreeInput,
  WorktreeStatus,
  SparoPlan,
} from '../types/index.js';
export type { Logger } from '../types/logging/logger.js';
