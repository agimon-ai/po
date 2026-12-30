import type { z } from 'zod/v3';

/** Portable workflow executor. This function has no module captures so builds can embed it in QuickJS. */
export function createMastraSubset(hooks?: {
  start(graph: unknown, runId: string, settings: Record<string, unknown>, inputData: unknown): Promise<void>;
  step(runId: string, stepId: string, inputData: unknown): Promise<{ cached: boolean; output?: unknown }>;
  output(runId: string, stepId: string, outcome: { output?: unknown; error?: { message: string } }): Promise<void>;
  foreach(runId: string, stepId: string, inputData: unknown): Promise<void>;
  finish(runId: string, result: unknown): Promise<void>;
  cancel(runId: string): Promise<void>;
}) {
  type Params = { inputData: unknown; runId: string; abortSignal: AbortSignal; getInitData: () => unknown };
  type Step = { id: string; inputSchema: z.ZodTypeAny; execute: (params: Params) => unknown };
  type Result = { status: string; result?: unknown; error?: unknown; steps: Record<string, unknown> };
  type Node = {
    kind: 'then' | 'parallel' | 'branch' | 'foreach';
    steps: Step[];
    predicates?: ((p: Params) => unknown)[];
    concurrency?: number | ((p: Params) => number);
  };
  let serial = 0;
  const graphs = new WeakMap<object, () => unknown>();
  const graph = (step: Step): unknown => graphs.get(step)?.() ?? { id: step.id, kind: 'step' };
  const unsupported = (name: string): never => {
    throw new Error(
      `${name} is not supported by the edge workflow subset. Use then, parallel, branch, bounded foreach, commit, createRun/start and cancel.`,
    );
  };
  const check = (value: Record<string, unknown>, keys: string[], name: string) => {
    for (const key of Object.keys(value)) if (!keys.includes(key)) unsupported(`${name}.${key}`);
  };
  const createStep = (options: Record<string, unknown>): Step => {
    check(options, ['id', 'description', 'inputSchema', 'outputSchema', 'execute'], 'createStep');
    return options as unknown as Step;
  };
  const createWorkflow = (options: Record<string, unknown>) => {
    check(options, ['id', 'description', 'inputSchema', 'outputSchema'], 'createWorkflow');
    const nodes: Node[] = [];
    let committed = false;
    const mutable = () => {
      if (committed) throw new Error('Workflow is already committed.');
    };
    const workflow = {
      id: String(options.id),
      inputSchema: options.inputSchema as z.ZodTypeAny,
      execute: () => unsupported('workflow.execute'),
      // oxlint-disable-next-line unicorn/no-thenable
      then(step: Step) {
        mutable();
        nodes.push({ kind: 'then', steps: [step] });
        return workflow;
      },
      parallel(steps: Step[]) {
        mutable();
        nodes.push({ kind: 'parallel', steps });
        return workflow;
      },
      branch(pairs: [(p: Params) => unknown, Step][]) {
        mutable();
        nodes.push({ kind: 'branch', steps: pairs.map((p) => p[1]), predicates: pairs.map((p) => p[0]) });
        return workflow;
      },
      foreach(step: Step, settings: { concurrency: number | ((p: Params) => number) }) {
        mutable();
        nodes.push({ kind: 'foreach', steps: [step], concurrency: settings.concurrency });
        return workflow;
      },
      commit() {
        mutable();
        committed = true;
        return workflow;
      },
      async createRun(settings: Record<string, unknown> = {}) {
        if (!committed) throw new Error('Commit the workflow before creating a run.');
        check(settings, ['parentWorkflow', 'runId'], 'createRun');
        const runId = typeof settings.runId === 'string' ? settings.runId : `edge-run-${++serial}`;
        const listeners = new Set<() => void>();
        const fallback = {
          signal: {
            aborted: false,
            reason: undefined as unknown,
            throwIfAborted() {
              if (this.aborted) throw this.reason;
            },
            addEventListener(_type: string, listener: () => void, _options?: { once?: boolean }) {
              listeners.add(listener);
            },
            removeEventListener(_type: string, listener: () => void) {
              listeners.delete(listener);
            },
          },
          abort(reason: Error) {
            if (this.signal.aborted) return;
            this.signal.aborted = true;
            this.signal.reason = reason;
            for (const listener of listeners) listener();
            listeners.clear();
          },
        };
        const controller = typeof AbortController === 'undefined' ? fallback : new AbortController();
        const wait = <T>(operation: () => T | Promise<T>): Promise<T> =>
          new Promise((resolve, reject) => {
            const aborted = () => reject(controller.signal.reason);
            controller.signal.addEventListener('abort', aborted, { once: true });
            Promise.resolve()
              .then(() => {
                controller.signal.throwIfAborted();
                return operation();
              })
              .then(resolve, reject)
              .finally(() => controller.signal.removeEventListener('abort', aborted));
          });
        let started = false;
        let hostStarted = false;
        const children = new Set<{ cancel(): Promise<void> }>();
        const run = {
          runId,
          async cancel() {
            if (controller.signal.aborted) return;
            controller.abort(new Error('Workflow run cancelled.'));
            await Promise.all([...children].map((child) => child.cancel()));
            if (hostStarted) await hooks?.cancel(runId);
          },
          async start(startOptions: Record<string, unknown>): Promise<Result> {
            check(startOptions, ['inputData', 'initialState'], 'start');
            if (started) throw new Error('Workflow runs can only start once.');
            started = true;
            const steps: Record<string, unknown> = {};
            const init = startOptions.inputData;
            await hooks?.start(graph(workflow), runId, settings, init);
            hostStarted = true;
            if (controller.signal.aborted) await hooks?.cancel(runId);
            const params = (inputData: unknown): Params => ({
              inputData,
              runId,
              abortSignal: controller.signal as AbortSignal,
              getInitData: () => init,
            });
            const invoke = async (step: Step, inputData: unknown, foreachIndex?: number): Promise<unknown> => {
              controller.signal.throwIfAborted();
              const startedAt = Date.now();
              try {
                const parsed = step.inputSchema.safeParse(inputData);
                if (!parsed.success)
                  throw new Error(`Step ${step.id} input validation failed: ${parsed.error.message}`);
                let output: unknown;
                if ('createRun' in step && typeof step.createRun === 'function') {
                  const child = (await step.createRun({
                    parentWorkflow: { runId, stepId: step.id, ...(foreachIndex === undefined ? {} : { foreachIndex }) },
                  })) as { start(options: Record<string, unknown>): Promise<Result>; cancel(): Promise<void> };
                  children.add(child);
                  try {
                    const result = await child.start({ inputData: parsed.data });
                    if (result.status !== 'success')
                      throw result.error instanceof Error
                        ? result.error
                        : new Error(typeof result.error === 'string' ? result.error : 'Nested workflow failed.', {
                            cause: result.error,
                          });
                    output = result.result;
                  } finally {
                    children.delete(child);
                  }
                } else {
                  const replay = await hooks?.step(runId, step.id, parsed.data);
                  if (replay?.cached) output = replay.output;
                  else {
                    try {
                      output = await wait(() => step.execute(params(parsed.data)));
                      if (output === undefined)
                        throw new Error('Tracked callback returned undefined. Return null for empty output.');
                    } catch (error) {
                      if (!controller.signal.aborted)
                        await hooks?.output(runId, step.id, {
                          error: { message: error instanceof Error ? error.message : String(error) },
                        });
                      throw error;
                    }
                    await hooks?.output(runId, step.id, { output });
                  }
                }
                controller.signal.throwIfAborted();
                steps[step.id] = { status: 'success', output, startedAt, endedAt: Date.now() };
                return output;
              } catch (error) {
                steps[step.id] = { status: 'failed', error, startedAt, endedAt: Date.now() };
                throw error;
              }
            };
            let input: unknown = init;
            try {
              for (const node of nodes) {
                controller.signal.throwIfAborted();
                if (node.kind === 'then') input = await invoke(node.steps[0]!, input);
                else if (node.kind === 'foreach') {
                  if (!Array.isArray(input)) throw new Error('foreach requires array input.');
                  const items = input;
                  const concurrency =
                    typeof node.concurrency === 'function' ? node.concurrency(params(input)) : node.concurrency;
                  if (!Number.isSafeInteger(concurrency) || Number(concurrency) < 1)
                    throw new Error('foreach.concurrency must be a positive integer.');
                  await hooks?.foreach(runId, node.steps[0]!.id, items);
                  const output: unknown[] = Array.from({ length: items.length });
                  let next = 0;
                  let failure: { error: unknown } | undefined;
                  await Promise.all(
                    Array.from({ length: Math.min(Number(concurrency), items.length) }, async () => {
                      while (!failure && next < items.length && !controller.signal.aborted) {
                        const index = next++;
                        try {
                          output[index] = await invoke(node.steps[0]!, items[index], index);
                        } catch (error) {
                          failure ??= { error };
                        }
                      }
                    }),
                  );
                  if (failure) throw failure.error;
                  input = output;
                } else {
                  const previous = input;
                  const selected =
                    node.kind === 'parallel'
                      ? node.steps.map(() => true)
                      : await Promise.all(
                          node.steps.map(async (_step, index) => {
                            // Mastra treats predicate exceptions as a non-matching branch. The tracker surfaces boundary failures.
                            try {
                              return await node.predicates![index]!(params(previous));
                            } catch (error) {
                              if (hooks) throw error;
                              return false;
                            }
                          }),
                        );
                  const outputs = await Promise.allSettled(
                    node.steps.map(async (step, index) => {
                      if (!selected[index]) {
                        steps[step.id] = { status: 'skipped' };
                        return undefined;
                      }
                      return [step.id, await invoke(step, previous)] as const;
                    }),
                  );
                  const failed = outputs.find((result) => result.status === 'rejected');
                  if (failed?.status === 'rejected') throw failed.reason;
                  input = Object.fromEntries(
                    outputs.flatMap((result) => (result.status === 'fulfilled' && result.value ? [result.value] : [])),
                  );
                }
              }
              controller.signal.throwIfAborted();
              const result = { status: 'success', result: input, steps };
              await hooks?.finish(runId, result);
              return result;
            } catch (error) {
              const result = { status: controller.signal.aborted ? 'canceled' : 'failed', error, steps };
              if (!controller.signal.aborted) await hooks?.finish(runId, result);
              return result;
            }
          },
        };
        return run;
      },
    };
    graphs.set(workflow, () => ({
      id: workflow.id,
      kind: 'workflow',
      nodes: nodes.map((node) => ({
        kind: node.kind,
        steps: node.steps.map(graph),
        ...(node.kind === 'foreach' ? { concurrency: node.concurrency } : {}),
      })),
    }));
    return workflow;
  };
  return { createStep, createWorkflow };
}
