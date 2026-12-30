import { getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
/**
 * WorkflowParserService
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */
import { Effect, Layer } from 'effect';

import { WorkflowConfigurationError } from '../../dataTypes/WorkflowConfigurationError';
import { WorkflowReferenceError } from '../../dataTypes/WorkflowReferenceError';
import type { Job, MatrixEntry, Workflow } from '../../schemas/workflowEngine';
import { renderWorkflowCommandTemplate, workflowCommandTemplateVariables } from '../workflowCommandTemplate';
import { definitionEngine, definitionCall } from '../workflowDefinitions';
import type { InterpolationContext } from '../workflowEngine/type';
import { WorkflowParser, WorkflowRuntimeEnv } from '../workflowLayers';
import { workflowShellOutput } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
export { choiceSettings, commandTemplateOf } from '../workspaceEngine/definitions';
const SKIPPED_ACTIONS = [
  'actions/checkout',
  'actions/setup-node',
  'actions/cache',
  'actions/upload-artifact',
  'actions/download-artifact',
  'pnpm/action-setup',
];

const ADJECTIVES = [
  'bold',
  'calm',
  'cool',
  'dark',
  'deep',
  'fair',
  'fast',
  'free',
  'gold',
  'keen',
  'kind',
  'loud',
  'neat',
  'pure',
  'rare',
  'safe',
  'slim',
  'soft',
  'tall',
  'warm',
  'wild',
  'wise',
  'blue',
  'gray',
  'jade',
  'iron',
  'zinc',
  'ruby',
  'opal',
  'onyx',
];

const NOUNS = [
  'arch',
  'beam',
  'bird',
  'bolt',
  'cape',
  'cove',
  'dawn',
  'dove',
  'echo',
  'fern',
  'flux',
  'gale',
  'hawk',
  'haze',
  'iris',
  'jade',
  'kite',
  'lake',
  'lynx',
  'mesa',
  'moth',
  'node',
  'palm',
  'peak',
  'pine',
  'raft',
  'reef',
  'sage',
  'tide',
  'vale',
];

export class WorkflowParserService {
  private githubSha = 'local';

  constructor(
    readonly runtime: WorkflowRuntimeContext,
    private readonly inspectInterpolation?: (reference: string, value: string | undefined) => void,
  ) {}

  generateHumanReadableId(): string {
    const adj = ADJECTIVES[Math.floor(Math.random() * ADJECTIVES.length)];
    const noun = NOUNS[Math.floor(Math.random() * NOUNS.length)];
    return `${adj}-${noun}`;
  }

  private async resolveGithubSha(): Promise<string> {
    try {
      return (await workflowShellOutput(this.runtime, 'git rev-parse HEAD')).trim();
    } catch {
      this.runtime.workflowSignal?.throwIfAborted();
      this.runtime.ioContext.abortSignal?.throwIfAborted();
      // Workflows also run outside Git or without a shell. Never expose command output or reuse a prior SHA.
      return 'local';
    }
  }

  /**
   * Render a command template into the shell command a step runs.
   *
   * Values enter as data and are never rendered again, so `${{ }}` text a
   * prompt already went through, or Liquid syntax a prompt quotes, stays as it
   * is. Use the `shell` filter to quote a value as one shell word.
   */
  renderCommandTemplate(template: string, values: Record<string, unknown>): string {
    return renderWorkflowCommandTemplate(template, values);
  }

  /** The top-level values a command template reads. */
  templateVariables(template: string): string[] {
    return workflowCommandTemplateVariables(template);
  }

  /** Whether a template passes the system prompt itself; when not, it is folded into the prompt. */
  templateUsesSystemPrompt(template: string): boolean {
    return workflowCommandTemplateVariables(template).includes('systemPrompt');
  }

  private reader() {
    return definitionEngine(this.runtime).reader(
      definitionCall(this.runtime, async () => {
        this.githubSha = await this.resolveGithubSha();
      }),
    );
  }
  parseWorkflowFile(path: string) {
    return this.reader().parseWorkflowFile(path);
  }
  parseWorkflowTemplateFile(path: string) {
    return this.reader().parseWorkflowTemplateFile(path);
  }
  resolveImports(workflow: Workflow, path: string, visited?: Set<string>) {
    return this.reader().resolveImports(workflow, path, visited);
  }
  validateCommandTemplates(workflow: Workflow) {
    this.reader().validateCommandTemplates(workflow);
  }
  selectRunner(workflow: Workflow, runner: string | undefined) {
    return this.reader().selectRunner(workflow, runner);
  }
  resolveExtends(workflow: Workflow) {
    this.reader().resolveExtends(workflow);
  }
  async loadSecrets(secretFile: string): Promise<Map<string, string>> {
    const secrets = new Map<string, string>();
    if (!(await pathExists(this.runtime.fs, secretFile, this.runtime.ioContext))) {
      return secrets;
    }

    const content = getOrThrow(await this.runtime.fs.readTextFile(secretFile, this.runtime.ioContext));
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) continue;
      secrets.set(trimmed.slice(0, eqIdx), trimmed.slice(eqIdx + 1));
    }

    return secrets;
  }

  interpolate(template: string, context: InterpolationContext): string {
    return template.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_match, expr: string) => {
      const parts = expr.trim().split('.');
      const observed = (value: string | undefined): string => {
        this.inspectInterpolation?.(expr.trim(), value);
        return value ?? '';
      };

      if (parts[0] === 'inputs' && parts[1]) {
        return observed(context.inputs.get(parts[1]));
      }
      if (parts[0] === 'matrix' && parts[1]) {
        return observed(context.matrix[parts[1]]);
      }
      if (parts[0] === 'secrets' && parts[1]) {
        return observed(
          context.secrets.get(parts[1]) ||
            this.runtime.baseEnvironment[parts[1]] ||
            (context.secrets.has(parts[1]) ? '' : undefined),
        );
      }
      if (parts[0] === 'env' && parts[1]) {
        return observed(
          context.env[parts[1]] ||
            this.runtime.baseEnvironment[parts[1]] ||
            (Object.hasOwn(context.env, parts[1]) ? '' : undefined),
        );
      }
      if (parts[0] === 'runConfig' && parts[1]) {
        const value = context.runConfig?.[parts[1]];
        // A null setting, such as `profile: null`, reads as unset.
        return observed(Array.isArray(value) ? value.join(',') : (value ?? undefined));
      }
      if (parts[0] === 'runner' && parts[1] === 'os') return observed('macOS');
      if (parts[0] === 'github' && parts[1] === 'sha') {
        return observed(this.githubSha);
      }

      if (expr.includes('hashFiles')) return observed('local');

      this.inspectInterpolation?.(expr.trim(), undefined);
      return `\${{ ${expr} }}`;
    });
  }

  isActionSkipped(uses: string): boolean {
    return SKIPPED_ACTIONS.some((prefix) => uses.startsWith(prefix));
  }

  resolveJobOrder(jobs: Record<string, Job>, targetJob: string | null): string[] {
    const visited = new Set<string>();
    const order: string[] = [];

    const visit = (jobName: string) => {
      if (visited.has(jobName)) return;
      visited.add(jobName);

      const job = jobs[jobName];
      if (!job) {
        throw new WorkflowReferenceError({
          message: `Job not found: ${jobName}`,
          code: 'WORKFLOW_JOB_NOT_FOUND',
          context: { jobName },
        });
      }

      const deps = job.needs ? (Array.isArray(job.needs) ? job.needs : [job.needs]) : [];
      for (const dep of deps) {
        visit(dep);
      }

      order.push(jobName);
    };

    if (targetJob) {
      visit(targetJob);
    } else {
      for (const jobName of Object.keys(jobs)) {
        visit(jobName);
      }
    }

    return order;
  }

  expandMatrix(job: Job): MatrixEntry[] {
    if (!job.strategy?.matrix) return [{}];

    const { include, ...rest } = job.strategy.matrix;

    if (include && include.length > 0) {
      return include;
    }

    const keys = Object.keys(rest).filter((k) => Array.isArray(rest[k]));
    if (keys.length === 0) return [{}];

    let combos: MatrixEntry[] = [{}];
    for (const key of keys) {
      const values = rest[key] as string[];
      const newCombos: MatrixEntry[] = [];
      for (const combo of combos) {
        for (const val of values) {
          newCombos.push({ ...combo, [key]: String(val) });
        }
      }
      combos = newCombos;
    }

    return combos;
  }
}

export type WorkflowParserError = WorkflowConfigurationError | WorkflowReferenceError;

function toParserError(operation: string, cause: unknown): WorkflowParserError {
  if (cause instanceof WorkflowConfigurationError || cause instanceof WorkflowReferenceError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new WorkflowConfigurationError({
    message,
    code: 'WORKFLOW_PARSE_FAILED',
    context: { operation },
    cause,
  });
}

export interface WorkflowParserEffect {
  parseWorkflowFile(workflowPath: string): Effect.Effect<Workflow, WorkflowParserError>;
  parseWorkflowTemplateFile(workflowPath: string): Effect.Effect<Record<string, unknown>, WorkflowParserError>;
  resolveImports(
    workflow: Workflow,
    workflowPath: string,
    visited?: Set<string>,
  ): Effect.Effect<void, WorkflowParserError>;
  loadSecrets(secretFile: string): Effect.Effect<Map<string, string>, WorkflowParserError>;
}

export function makeWorkflowParserEffect(service: WorkflowParserService): WorkflowParserEffect {
  const wrap = <A>(operation: string, run: () => Promise<A>): Effect.Effect<A, WorkflowParserError> =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => toParserError(operation, cause),
    });

  return {
    parseWorkflowFile: (workflowPath) => wrap('parseWorkflowFile', () => service.parseWorkflowFile(workflowPath)),
    parseWorkflowTemplateFile: (workflowPath) =>
      wrap('parseWorkflowTemplateFile', () => service.parseWorkflowTemplateFile(workflowPath)),
    resolveImports: (workflow, workflowPath, visited) =>
      wrap('resolveImports', () => service.resolveImports(workflow, workflowPath, visited)),
    loadSecrets: (secretFile) => wrap('loadSecrets', () => service.loadSecrets(secretFile)),
  };
}

export function WorkflowParserLayer(
  runtime: WorkflowRuntimeContext,
  inspectInterpolation?: (reference: string, value: string | undefined) => void,
): Layer.Layer<WorkflowParser> {
  return Layer.effect(
    WorkflowParser,
    Effect.sync(() => new WorkflowParserService(runtime, inspectInterpolation)),
  );
}

export const WorkflowParserLive: Layer.Layer<WorkflowParser, never, WorkflowRuntimeEnv> = Layer.effect(
  WorkflowParser,
  Effect.gen(function* () {
    const runtime = yield* WorkflowRuntimeEnv;
    return new WorkflowParserService(runtime);
  }),
);
