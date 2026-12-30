export const dynamicWorkflowDeclarations = `
interface WorkflowSchema<T> {
 readonly _output: T;
 parse(value: unknown): T;
 optional(): WorkflowSchema<T | undefined>;
 nullable(): WorkflowSchema<T | null>;
 default(value: T): WorkflowSchema<T>;
 array(): WorkflowSchema<T[]>;
 describe(text: string): WorkflowSchema<T>;
 min(value: number): WorkflowSchema<T>;
 max(value: number): WorkflowSchema<T>;
 int(): WorkflowSchema<T>;
 positive(): WorkflowSchema<T>;
 nonnegative(): WorkflowSchema<T>;
 trim(): WorkflowSchema<T>;
}
type WorkflowSchemaOutput<S> = S extends WorkflowSchema<infer T> ? T : never;
type WorkflowObject<S extends Record<string, WorkflowSchema<unknown>>> =
 { [K in keyof S as undefined extends WorkflowSchemaOutput<S[K]> ? never : K]: WorkflowSchemaOutput<S[K]> } &
 { [K in keyof S as undefined extends WorkflowSchemaOutput<S[K]> ? K : never]?: WorkflowSchemaOutput<S[K]> };
interface WorkflowZod {
 string(): WorkflowSchema<string>;
 number(): WorkflowSchema<number>;
 boolean(): WorkflowSchema<boolean>;
 null(): WorkflowSchema<null>;
 unknown(): WorkflowSchema<unknown>;
 any(): WorkflowSchema<unknown>;
 literal<T extends string | number | boolean | null>(value: T): WorkflowSchema<T>;
 enum<T extends string>(values: readonly [T, ...T[]]): WorkflowSchema<T>;
 object<S extends Record<string, WorkflowSchema<unknown>>>(shape: S): WorkflowSchema<WorkflowObject<S>>;
 array<T>(item: WorkflowSchema<T>): WorkflowSchema<T[]>;
 record<T>(item: WorkflowSchema<T>): WorkflowSchema<Record<string,T>>;
 union<S extends readonly [WorkflowSchema<unknown>, WorkflowSchema<unknown>, ...WorkflowSchema<unknown>[]]>(schemas: S): WorkflowSchema<WorkflowSchemaOutput<S[number]>>;
}
interface WorkflowExecute<I> {
 inputData: I;
 runId: string;
 abortSignal?: AbortSignal;
 getInitData?(): unknown;
}
interface TrackedStep<I = unknown, O = unknown, Id extends string = string> {
 readonly id: Id;
 readonly __input?: I;
 readonly __output?: O;
}
interface TrackedRun<I, O> {
 readonly runId: string;
 start(options: { inputData: I }): Promise<{ status: string; result?: O; error?: unknown }>;
 cancel(): Promise<void>;
}
interface TrackedWorkflow<I, O, Current = I> extends TrackedStep<I,O> {
 then<T>(step: TrackedStep<Current,T>): TrackedWorkflow<I,O,T>;
 parallel<T extends readonly TrackedStep<Current,unknown>[]>(steps: T): TrackedWorkflow<I,O,Record<T[number]['id'],T[number] extends TrackedStep<Current,infer Out> ? Out : never>>;
 branch(choices: [((params: WorkflowExecute<Current>) => boolean | Promise<boolean>), TrackedStep<Current,unknown>][]): TrackedWorkflow<I,O,Record<string,unknown>>;
 foreach<T, U, C>(item: TrackedWorkflow<T,U,C>, options?: { concurrency?: number }): TrackedWorkflow<I,O,U[]>;
 commit(): TrackedWorkflow<I,O,Current>;
 createRun(): Promise<TrackedRun<I,O>>;
}
declare const dynamicWorkflow: {
 resume(recordId: string, options?: { retryUncertain?: boolean }): Promise<{ specifier: string }>;
 createStep<I,O,Id extends string>(options: { id: Id; description?: string; inputSchema: WorkflowSchema<I>; outputSchema: WorkflowSchema<O>; execute: (params: WorkflowExecute<I>) => O | Promise<O> }): TrackedStep<I,O,Id>;
 createWorkflow<I,O>(options: { id: string; description?: string; inputSchema: WorkflowSchema<I>; outputSchema: WorkflowSchema<O> }): TrackedWorkflow<I,O>;
 /**
  * Main agent only, inside a running createStep execute callback: runs the task in an unattended child session
  * with its own selection and returns its final reply. Never rejects once the child starts; check status.
  */
 agent(input: {
  task: string;
  systemPrompt?: string;
  preset?: string;
  modes?: string[];
  /** null opens the child with no profile. */
  profile?: string | null;
  domains?: string[];
  model?: string;
  thinking?: string;
  cwd?: string;
  /** Default 600000 (10 minutes), at most 7200000. */
  timeoutMs?: number;
 }): Promise<{ sessionId?: string; status: 'completed' | 'failed' | 'stopped'; output: string; error?: string }>;
 /** Zod 3 API (zod/v3). Common constructors are declared here; runtime supplies the real z object. */
 z: WorkflowZod;
};`;
