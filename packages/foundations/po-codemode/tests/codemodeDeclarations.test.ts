import { describe, expect, it } from 'vitest';

import { readCodemodeMembers, resolveCodemodeTypes, stripCodemodeMembers } from '../src/services/codemodeDeclarations';

// Trimmed copies of real declarations, keeping the shapes that broke the old line regex.
const LINT = `
interface LintResult { filesReviewed: string[]; summary: string }
declare const lint: {
 check(input: {files: string[]; mode?: 'rules'|'preflight'|'full'}): Promise<LintResult>;
 patterns(input: {files: string[]}): Promise<Record<string,{name: string}[]>>;
 reviewPending(): Promise<LintResult[]>;
 status(): LintStatus;
 /** Re-reads vibe-lint config and rule plugins from disk now. */
 reload(): Promise<LintStatus>;
};`;

const DYNAMIC_WORKFLOW = `
declare const dynamicWorkflow: {
 resume(recordId: string, options?: { retryUncertain?: boolean }): Promise<{ specifier: string }>;
 createStep<I,O,Id extends string>(options: { id: Id; execute: (params: WorkflowExecute<I>) => O | Promise<O> }): TrackedStep<I,O,Id>;
 /**
  * Main agent only, inside a running createStep execute callback.
  */
 agent(input: {
  task: string;
  systemPrompt?: string;
  /** null opens the child with no profile. */
  profile?: string | null;
  timeoutMs?: number;
 }): Promise<{ sessionId?: string; status: 'completed' | 'failed' | 'stopped'; output: string }>;
 /** Zod 3 API (zod/v3). */
 z: WorkflowZod;
};`;

const MCP = `
declare namespace Mcp {
  interface Result<T = unknown> { text: string }
}
/** Exact session MCP names. */
declare const mcp: {
  call(server: string, tool: string, args?: Record<string, unknown>): Promise<Mcp.Result>;
  readonly "cloudflare-observability": {
    /** cloudflare-observability/workers_list: List all Workers. */ workers_list(args?: {}): Promise<Mcp.Result>;
    /** cloudflare-observability/workers_get_worker: Get a Worker. */ workers_get_worker(args: { scriptName: string }): Promise<Mcp.Result<{ results: ({ url: string })[] }>>;
  };
};`;

const paths = (name: string, declarations: string) =>
  readCodemodeMembers({ name, declarations }).map((member) => member.path);

describe('readCodemodeMembers', () => {
  it('memoizes only the same namespace and declaration text', () => {
    const namespace = { name: 'lint', declarations: LINT };
    const first = readCodemodeMembers(namespace);
    expect(readCodemodeMembers(namespace)).toBe(first);
    expect(readCodemodeMembers({ ...namespace })).not.toBe(first);
    namespace.declarations = 'declare const lint: { updated(): void };';
    expect(readCodemodeMembers(namespace).map(({ path }) => path)).toEqual(['updated']);
  });

  it('reads members at any indent', () => {
    expect(paths('lint', LINT)).toEqual(['check', 'patterns', 'reviewPending', 'status', 'reload']);
    expect(readCodemodeMembers({ name: 'lint', declarations: LINT }).at(-1)).toEqual({
      path: 'reload',
      summary: 'Re-reads vibe-lint config and rule plugins from disk now.',
      signature: 'reload(): Promise<LintStatus>',
      callable: true,
    });
  });

  it('never reads parameter or return-type fields as members', () => {
    const members = readCodemodeMembers({ name: 'dynamicWorkflow', declarations: DYNAMIC_WORKFLOW });
    expect(members.map(({ path, callable }) => [path, callable])).toEqual([
      ['resume', true],
      ['createStep', true],
      ['agent', true],
      ['z', false],
    ]);
    expect(members[2]?.summary).toBe('Main agent only, inside a running createStep execute callback.');
  });

  it('recurses into nested object properties with quoted keys', () => {
    expect(paths('mcp', MCP)).toEqual([
      'call',
      'cloudflare-observability',
      'cloudflare-observability.workers_list',
      'cloudflare-observability.workers_get_worker',
    ]);
    expect(readCodemodeMembers({ name: 'mcp', declarations: MCP })[2]?.summary).toBe(
      'cloudflare-observability/workers_list: List all Workers.',
    );
  });

  it('reads function-typed properties and named interface types', () => {
    const declarations = `interface Api {\n  readonly run: <T>(value: T) => Promise<T>;\n  count: number;\n  pick: (a | b)[];\n}\ndeclare const api: Api;`;
    expect(readCodemodeMembers({ name: 'api', declarations }).map(({ path, callable }) => [path, callable])).toEqual([
      ['run', true],
      ['count', false],
      ['pick', false],
    ]);
  });

  it('summarizes a wrapped doc by its first sentence', () => {
    const declarations =
      'declare const tasks: {\n  /**\n   * Create or change tasks. Never mark one completed while tests fail or the\n   * work is partial.\n   */\n  upsert(tasks: unknown[]): void;\n  /**\n   * Lists tasks without\n   * a full stop\n   *\n   * Second paragraph.\n   */\n  list(): void;\n};';
    expect(readCodemodeMembers({ name: 'tasks', declarations }).map((member) => member.summary)).toEqual([
      'Create or change tasks.',
      'Lists tasks without a full stop',
    ]);
  });

  it('returns nothing when the namespace is not declared', () => {
    expect(paths('other', LINT)).toEqual([]);
  });
});

describe('resolveCodemodeTypes', () => {
  it('follows generic constraints, unions, inheritance and cycles, ignoring keys and local parameters', () => {
    const namespace = {
      name: 'api',
      declarations:
        'type get = never; type T = never; type Label = never; interface Base { back?: Item } interface Item extends Base { Label: string } type Page<T> = T[] | Item; declare const api: { get<T extends Item>(Label: T): Promise<Page<T>>; };',
    };
    expect(resolveCodemodeTypes(namespace, readCodemodeMembers(namespace))).toEqual([
      'interface Base { back?: Item }',
      'interface Item extends Base { Label: string }',
      'type Page<T> = T[] | Item;',
    ]);
  });

  it('resolves qualified Runner types and local references without pulling in unrelated siblings', () => {
    const namespace = {
      name: 'runner',
      declarations:
        'declare namespace Runner { interface Stage { id: string } interface Sequence { stages: Stage[] } interface Logs {} } declare const runner: { list(): Promise<Runner.Sequence[]>; };',
    };
    const definitions = resolveCodemodeTypes(namespace, readCodemodeMembers(namespace));
    expect(definitions).toHaveLength(2);
    expect(definitions[0]).toContain('declare namespace Runner');
    expect(definitions[0]).toContain('interface Stage');
    expect(definitions[1]).toContain('interface Sequence');
  });

  it('indexes repeated const blocks and strips every hidden overload and its exclusive type closure', () => {
    const namespace = {
      name: 'api',
      declarations:
        'interface Shared {} /** hidden type */ type Secret = Shared | Private; interface Private {} interface Api { /** hidden */ run(): Secret; show(): Shared } declare const api: Api; declare const api: { run(id: string): Private; };',
    };
    expect(readCodemodeMembers(namespace).map((m) => m.signature)).toEqual([
      'run(): Secret',
      'show(): Shared',
      'run(id: string): Private',
    ]);
    const projected = { ...namespace, declarations: stripCodemodeMembers(namespace, ['run']) };
    expect(projected.declarations).not.toMatch(/hidden|run|Secret|Private/u);
    expect(resolveCodemodeTypes(projected, readCodemodeMembers(projected))).toEqual(['interface Shared {}']);
  });
});
