import type { Task, TaskBinding } from '../../models/task';
export interface TaskCompletion {
  task: Task;
  binding: TaskBinding;
  startedAt: string;
  evidence: string[];
  note?: string;
  /** Only supplied by the host on approved replay, never from mutation fields. */
  approvedDigest?: string;
}
export type CompletionHook = (input: TaskCompletion) => Promise<{ evidenceIds: string[]; isCurrent: () => boolean }>;
export type CoverageHook = (
  tasks: readonly Task[],
) => { fallbackCovered: boolean; setup?: { key: string; lines: string[] } } | undefined;
export interface TaskService {
  registerCoverageHook(hook: CoverageHook): () => void;
  inspect(): Promise<Task[]>;
  reconcile(bindings: readonly TaskBinding[], isCurrent: () => boolean): Promise<Task[]>;
  registerCompletionHook(hook: CompletionHook): () => void;
}
