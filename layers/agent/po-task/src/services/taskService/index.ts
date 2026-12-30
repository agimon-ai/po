import type { TaskStore } from '../taskStore';
import { taskPlanner } from '../workspaceEngine';
import type { TaskService } from './type';

export function createTaskService(
  store: TaskStore,
  maxTasks: number,
  available: () => boolean,
  planner = taskPlanner,
): TaskService {
  function check() {
    if (!available()) throw new Error('Task session unavailable.');
  }
  return {
    async inspect() {
      check();
      const document = await store.readFresh();
      check();
      return structuredClone(document.tasks);
    },
    async reconcile(bindings, isCurrent) {
      check();
      const desired = new Map(structuredClone(bindings).map((binding) => [binding.key, binding]));
      if (desired.size !== bindings.length) throw new Error('Duplicate protected task key.');
      const { document } = await store.mutate((current) => {
        check();
        if (!isCurrent()) throw new Error('Task definitions changed. Reconcile again.');
        const { changed, tasks, nextId } = planner.plan(current, desired, maxTasks, new Date().toISOString());
        return { value: undefined, ...(changed ? { document: { ...current, tasks, nextId } } : {}) };
      });
      return structuredClone(document.tasks.filter((task) => task.binding && task.status !== 'deleted'));
    },
    registerCoverageHook(hook) {
      if (store.coverageHook) throw new Error('Task coverage provider already registered.');
      store.coverageHook = hook;
      return () => {
        if (store.coverageHook === hook) store.coverageHook = undefined;
      };
    },
    registerCompletionHook(hook) {
      if (store.completionHook) throw new Error('Task completion reviewer already registered.');
      const registered: typeof hook = async (input) => {
        check();
        const verdict = await hook(input);
        return { ...verdict, isCurrent: () => available() && verdict.isCurrent() };
      };
      store.completionHook = registered;
      return () => {
        if (store.completionHook === registered) store.completionHook = undefined;
      };
    },
  };
}
