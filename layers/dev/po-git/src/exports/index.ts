// @scaffold-generated
export { DefaultGitExtensionService } from '../services/extensionService';
export { createGitDependencies } from '../services/gitDependencies';
export { importSparoWorktrees } from '../services/paths';
export type { SparoImportOptions, SparoImportResult } from '../services/sparoRegistryImport/type';
export type { GitExtensionDependencies, GitExtensionResult, GitExtensionService } from '../types/extension';
export { GIT_ENGINE_CONTRACT } from '../schemas/gitEngine';
export { PO_GIT_WORKFLOWS_SERVICE, GIT_WORKFLOWS_CONTRACT } from '../schemas/worktreeWorkflows';
export type {
  WorktreeWorkflows,
  WorktreeWorkflowStart,
  WorktreeWorkflowStartInput,
} from '../services/worktreeWorkflows/type';
export { PO_GIT_ENGINE_SERVICE } from '@agimon-ai/po-sparo';
export type { GitEngineService, GitEngineOperation } from '@agimon-ai/po-sparo';
