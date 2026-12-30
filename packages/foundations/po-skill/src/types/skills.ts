import type { PoSkillRelation } from '@agimon-ai/po-core/headless';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocationService } from '@agimon-ai/po-core/pluginAbi';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import type { Skill } from '@earendil-works/pi-coding-agent';

export const SKILLS_COMMAND = 'skills';
export const SKILL_INVOCATION_PREFIX = '/skill:';
export const SKILL_COMMAND_PREFIX = 'skill:';

export interface DeferredSkillSnapshot {
  skills: Skill[];
  diagnostics: string[];
}

export interface DeferredSkillLoaderOptions {
  fs?: FileSystem;
  signal?: AbortSignal;
  cwd: string;
  skillPaths: readonly string[];
  agentDir?: string;
  piModuleUrl?: string;
  workerThreads?: PoWorkerThreadsService;
  invocation?: PoInvocationService;
  schedule?: (load: () => void) => void;
  load?: (options: { cwd: string; agentDir: string; skillPaths: string[]; includeDefaults: boolean }) => {
    skills: Skill[];
    diagnostics: Array<{ path?: string; message: string }>;
  };
}

/** One loaded skill and its any-of domain gate, or always-on when absent. */
export interface ServerSkillGroup {
  readonly domains?: readonly string[];
  /** Plugins whose session-only activation also admits it, beside `domains`. */
  readonly plugins?: readonly string[];
  readonly skills: readonly Skill[];
}

export interface ServerSkillInventory {
  /** Every skill any selection can reach, so an activated command can still expand. */
  readonly inventory: DeferredSkillSnapshot;
  readonly groups: readonly ServerSkillGroup[];
  readonly mcpGroups: readonly ServerSkillGroup[];
  readonly catalog: string;
  readonly relations?: Readonly<Record<string, readonly PoSkillRelation[]>>;
}
