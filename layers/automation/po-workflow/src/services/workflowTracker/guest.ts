import { z } from 'zod/v3';

import { createMastraSubset } from './mastraSubset';

/** Bundled into a trusted per-run initializer, never evaluated on the cloud host. */
export function createGuestFacade(host: Record<string, (value: unknown) => Promise<unknown>>) {
  const call = (name: string, value: unknown) => host[name]!(value);
  const engine = createMastraSubset({
    start: async (graph, runId, settings, inputData) => {
      await call('start', {
        graph,
        runId,
        inputData,
        ...(settings.parentWorkflow === undefined ? {} : { parent: settings.parentWorkflow }),
      });
    },
    step: async (runId, stepId, inputData) =>
      (await call('step', { runId, stepId, inputData })) as { cached: boolean; output?: unknown },
    output: async (runId, stepId, outcome) => {
      await call('output', { runId, stepId, ...outcome });
    },
    foreach: async (runId, stepId, inputData) => {
      await call('foreach', { runId, stepId, inputData });
    },
    cancel: async (runId) => {
      await call('cancel', { runId });
    },
    finish: async (runId, result) => {
      const json = JSON.stringify(result, (_key, value: unknown) =>
        value instanceof Error ? { message: value.message } : value,
      );
      await call('finish', { runId, result: JSON.parse(json) as unknown });
    },
  });
  type Step = ReturnType<typeof engine.createStep>;
  type Workflow = ReturnType<typeof engine.createWorkflow>;
  const handles = new WeakMap<object, { raw: Step | Workflow; committed: boolean }>();
  const fail = (name: string): never => {
    throw new Error(
      `${name} is not supported by tracked edge workflows. Supported: createStep, createWorkflow, then, parallel, branch, foreach with integer concurrency, commit, createRun/start/cancel, resume, agent and zod/v3.`,
    );
  };
  const opts = (value: unknown, keys: string[], name: string): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object.`);
    for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${name}.${key}`);
    return value as Record<string, unknown>;
  };
  const definition = (value: unknown, step: boolean) => {
    const options = opts(
      value,
      step
        ? ['id', 'description', 'inputSchema', 'outputSchema', 'execute']
        : ['id', 'description', 'inputSchema', 'outputSchema'],
      step ? 'createStep' : 'createWorkflow',
    );
    if (typeof options.id !== 'string' || !options.id.trim() || options.id.length > 160)
      throw new Error('Workflow and step ids must be non-empty strings of at most 160 characters.');
    if (
      options.description !== undefined &&
      (typeof options.description !== 'string' || options.description.length > 500)
    )
      throw new Error('description must be a string of at most 500 characters.');
    for (const key of ['inputSchema', 'outputSchema'])
      if (!(options[key] instanceof z.ZodType)) throw new Error(`${key} must be a Zod schema.`);
    if (step && typeof options.execute !== 'function') throw new Error('createStep.execute must be a function.');
    return options;
  };
  const get = (value: unknown) => {
    const entry = value && typeof value === 'object' ? handles.get(value) : undefined;
    if (!entry) throw new Error('Only steps and workflows created by this dynamicWorkflow execution are supported.');
    if ('createRun' in entry.raw && !entry.committed) throw new Error('Commit nested workflows before composing them.');
    return entry;
  };
  const guard = <T extends object>(target: T): T =>
    new Proxy(Object.freeze(target), {
      get: (object, key, receiver) => {
        if (typeof key === 'string' && !Reflect.has(object, key) && !['toJSON', 'then'].includes(key)) return fail(key);
        return Reflect.get(object, key, receiver) as unknown;
      },
    });
  return Object.freeze({
    z,
    resume: (recordId: string, options?: { retryUncertain?: boolean }) =>
      call('resume', options === undefined ? recordId : { recordId, options }),
    agent: (input: unknown) => call('agent', input),
    createStep(value: unknown) {
      const raw = engine.createStep(definition(value, true));
      const handle = guard({ id: raw.id });
      handles.set(handle, { raw, committed: true });
      return handle;
    },
    createWorkflow(value: unknown) {
      const raw = engine.createWorkflow(definition(value, false));
      const entry = { raw, committed: false };
      const ids = new Set<string>();
      const mutable = () => {
        if (entry.committed) throw new Error('Tracked workflow is already committed.');
      };
      const claim = (values: unknown[]) => {
        mutable();
        const targets = values.map(get);
        const next = new Set<string>();
        for (const target of targets) {
          if (ids.has(target.raw.id) || next.has(target.raw.id) || target.raw.id === raw.id)
            throw new Error('Use distinct step ids within a tracked workflow.');
          next.add(target.raw.id);
        }
        for (const id of next) ids.add(id);
        return targets.map((target) => target.raw);
      };
      const handle = guard({
        id: raw.id,
        // oxlint-disable-next-line unicorn/no-thenable
        then(value: unknown) {
          raw.then(claim([value])[0]!);
          return handle;
        },
        parallel(values: unknown) {
          if (!Array.isArray(values) || !values.length)
            throw new Error('parallel requires a non-empty array of tracked steps.');
          raw.parallel(claim(values));
          return handle;
        },
        branch(values: unknown) {
          if (!Array.isArray(values) || !values.length) throw new Error('branch requires predicate/step pairs.');
          for (const pair of values)
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'function')
              throw new Error('branch requires [predicate, tracked step] pairs.');
          const targets = claim(values.map((pair) => pair[1]));
          raw.branch(
            values.map((pair, index) => [
              async (params) => {
                const answer: unknown = await pair[0](params);
                if (typeof answer !== 'boolean') throw new Error('Tracked branch predicates must return a boolean.');
                return answer;
              },
              targets[index]!,
            ]),
          );
          return handle;
        },
        foreach(value: unknown, settings: unknown) {
          const { concurrency: requested = 1 } = opts(
            settings === undefined ? {} : settings,
            ['concurrency'],
            'foreach',
          );
          if (!Number.isSafeInteger(requested) || Number(requested) < 1)
            throw new Error('foreach.concurrency must be a positive integer.');
          const target = get(value);
          if (!('createRun' in target.raw))
            throw new Error('foreach requires a committed tracked item workflow, not a bare step.');
          raw.foreach(claim([value])[0]!, { concurrency: Number(requested) });
          return handle;
        },
        commit() {
          mutable();
          raw.commit();
          entry.committed = true;
          return handle;
        },
        async createRun(value?: unknown) {
          if (value !== undefined) opts(value, [], 'createRun');
          const run = await raw.createRun();
          return guard({
            runId: run.runId,
            start: (value: unknown) => run.start(opts(value, ['inputData'], 'start')),
            cancel: () => run.cancel(),
          });
        },
      });
      handles.set(handle, entry);
      return handle;
    },
  });
}
