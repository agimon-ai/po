import { getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect, Layer } from 'effect';
/**
 * TriggerService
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

import { WorkflowInterruptedError } from '../../dataTypes/workflowInterruptedErrors';
import type { WorkflowPromptReader, WorkflowSignal } from '../../dataTypes/workflowPlatform';
import type { AgentDecisionTrigger, MatrixEntry, Workflow } from '../../schemas/workflowEngine';
import type { StepRunnerService } from '../StepRunnerService';
import type { Logger, StepRunOptions } from '../workflowEngine/type';
import { dirname, resolve } from '../workflowHost/path';
import { runWorkflowBoundary, type WorkflowInvocation } from '../workflowInvocation';
import { StepRunner, TriggerRunner, WorkflowRuntimeEnv } from '../workflowLayers';
import { createUnmountedWorkflowInvocation } from '../workflowRuntime';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const BLUE = '\x1b[34m';
const INTERRUPT_SIGNAL: WorkflowSignal = 'SIGINT';
const USER_PROMPT_EVENT = 'user_prompt';
const AGENT_DECISION_EVENT = 'agent_decision';
const SEPARATOR_WIDTH = 50;
const PROMPT_PREVIEW_MAX_CHARS = 80;
const DRY_RUN_PROMPT_TEXT = '(dry-run: no prompt collected)';

/**
 * Handles trigger-specific setup before the workflow job graph starts.
 */
export class TriggerService {
  private activePrompt: WorkflowPromptReader | null = null;
  private activePromptSignal: WorkflowSignal | null = null;

  /**
   * Create a trigger handler bound to the step runner used for trigger steps
   * and the workflow logger used for user-facing output.
   */
  constructor(
    readonly runtime: WorkflowRuntimeContext,
    private stepRunner: StepRunnerService,
    private logger: Logger,
    private readonly invocation?: WorkflowInvocation,
  ) {}

  /**
   * Check whether a path exists without throwing when it is absent.
   */
  private async pathExists(path: string): Promise<boolean> {
    try {
      getOrThrow(await this.runtime.fs.fileInfo(path, this.runtime.ioContext));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Clear the cancellation state retained from a previous workflow run.
   */
  resetInterruption(): void {
    this.activePromptSignal = null;
  }

  /**
   * Abort an active interactive prompt so the workflow can unwind quickly.
   */
  abortActivePrompt(signal: WorkflowSignal): void {
    this.activePromptSignal = signal;
    this.activePrompt?.close();
  }

  /**
   * Collect an interactive multi-line prompt as an Effect that closes readline cleanly once.
   */
  readonly readPromptEffect: Effect.Effect<string, WorkflowInterruptedError> = Effect.acquireUseRelease(
    Effect.sync(() => {
      const rl = this.runtime.workflowHost.createPrompt();
      let closed = false;
      const closeOnce = (): void => {
        if (closed) return;
        closed = true;
        if (this.activePrompt === rl) {
          this.activePrompt = null;
        }
        rl.close();
      };
      this.activePrompt = rl;
      return { rl, closeOnce };
    }),
    ({ rl, closeOnce }) =>
      Effect.callback<string, WorkflowInterruptedError>((resume) => {
        const lines: string[] = [];
        let settled = false;
        const finish = (outcome: Effect.Effect<string, WorkflowInterruptedError>): void => {
          if (settled) return;
          settled = true;
          if (this.activePrompt === rl) {
            this.activePrompt = null;
          }
          resume(outcome);
        };

        rl.on('line', (line) => {
          if (line === '' && lines.length > 0 && lines[lines.length - 1] === '') {
            closeOnce();
          } else {
            lines.push(line);
          }
        });

        rl.on('SIGINT', () => {
          this.activePromptSignal = INTERRUPT_SIGNAL;
          closeOnce();
        });

        rl.on('close', () => {
          const signal = this.activePromptSignal;
          this.activePromptSignal = null;
          if (signal) {
            finish(Effect.fail(new WorkflowInterruptedError({ signal })));
            return;
          }
          if (lines.length > 0 && lines[lines.length - 1] === '') {
            lines.pop();
          }
          finish(Effect.succeed(lines.join('\n')));
        });

        if (this.activePromptSignal) {
          closeOnce();
        }

        return Effect.sync(() => {
          settled = true;
          closeOnce();
        });
      }),
    ({ closeOnce }) => Effect.sync(closeOnce),
  );

  /**
   * Collect prompt context for workflows triggered by `user_prompt`.
   *
   * Writes the final prompt to `workflowEnv.USER_PROMPT`; the run record keeps it, and a resumed run passes it
   * back as `cliPrompt`, so the context export is never read back.
   */
  async handleUserPrompt(
    workflow: Workflow,
    cliPrompt: string | null,
    workflowEnv: Record<string, string>,
    dryRun: boolean,
  ): Promise<boolean> {
    if (!workflow.on || !(USER_PROMPT_EVENT in workflow.on)) return true;

    this.logger.info(`\n  ${BLUE}${BOLD}trigger${RESET} ${BOLD}user_prompt${RESET}`);
    this.logger.info(`  ${'─'.repeat(SEPARATOR_WIDTH)}`);

    let userInput = cliPrompt;

    if (!userInput) {
      if (dryRun) {
        this.logger.info(`    ${CYAN}dry ${RESET}  Would prompt user for input`);
        userInput = DRY_RUN_PROMPT_TEXT;
      } else {
        this.logger.info(`    ${CYAN}input${RESET} Enter your prompt (press Enter twice to finish):\n`);
        userInput = await runWorkflowBoundary(
          this.invocation ?? this.runtime.invocation ?? createUnmountedWorkflowInvocation(),
          'trigger.user_prompt',
          this.readPromptEffect,
        );
      }
    }

    if (!userInput) {
      this.logger.error(`    ${RED}fail${RESET}  No prompt provided. Aborting.`);
      return false;
    }
    workflowEnv.USER_PROMPT = userInput;

    this.logger.info(
      `    ${DIM}prompt${RESET} ${userInput.split('\n')[0].slice(0, PROMPT_PREVIEW_MAX_CHARS)}${userInput.includes('\n') ? '...' : ''}`,
    );
    return true;
  }

  /**
   * Execute `agent_decision` steps that decide whether the workflow should proceed.
   *
   * The decision steps write the prompt to `workflowEnv.CONTEXT_FILE`; it becomes `workflowEnv.USER_PROMPT`,
   * which the run record then keeps. Copies CLI prompt content into `workflowEnv.HEARTBEAT_PROMPT` when supplied.
   */
  async handleAgentDecision(
    workflow: Workflow,
    workflowEnv: Record<string, string>,
    inputs: Map<string, string>,
    secrets: Map<string, string>,
    options: StepRunOptions,
    prompt: string | null,
  ): Promise<boolean> {
    const trigger = workflow.on?.[AGENT_DECISION_EVENT] as AgentDecisionTrigger | undefined;
    if (!trigger?.steps) return true;

    this.logger.info(`\n  ${BLUE}${BOLD}trigger${RESET} ${BOLD}agent_decision${RESET}`);
    this.logger.info(`  ${'─'.repeat(SEPARATOR_WIDTH)}`);

    if (prompt) {
      workflowEnv.HEARTBEAT_PROMPT = prompt;
      this.logger.info(
        `    ${DIM}prompt${RESET} ${prompt.split('\n')[0].slice(0, PROMPT_PREVIEW_MAX_CHARS)}${prompt.includes('\n') ? '...' : ''}`,
      );
    }

    // Ensure context dir exists
    const contextFile = workflowEnv.CONTEXT_FILE;
    if (contextFile) {
      const contextDir = dirname(resolve(options.workflowDir, contextFile));
      getOrThrow(await this.runtime.fs.createDir(contextDir, { recursive: true }, this.runtime.ioContext));
    }

    const stepContext = {
      inputs,
      matrix: {} as MatrixEntry,
      secrets,
      env: workflowEnv,
    };

    for (const [index, step] of trigger.steps.entries()) {
      const stepName = step.name ?? `step ${index + 1}`;
      await options.onStepStarted?.(stepName, index, trigger.steps.length);
      const ok = await this.stepRunner.runStep(step, stepContext, options);
      if (!ok) {
        this.logger.error(`\n  ${RED}Agent decision aborted workflow${RESET}`);
        return false;
      }
    }

    // The decision's file is its output: its text becomes the run's prompt.
    if (contextFile && !options.dryRun) {
      const contextPath = resolve(options.workflowDir, contextFile);
      if (!(await this.pathExists(contextPath))) {
        this.logger.error(`    ${RED}fail${RESET}  Context file not created: ${contextFile}`);
        return false;
      }
      const content = getOrThrow(await this.runtime.fs.readTextFile(contextPath, this.runtime.ioContext)).trim();
      if (!content) {
        this.logger.error(`    ${RED}fail${RESET}  Context file is empty: ${contextFile}`);
        return false;
      }
      workflowEnv.USER_PROMPT = content;
      this.logger.info(`    ${GREEN}ready${RESET} context has ${content.split('\n').length} line(s)`);
    }

    return true;
  }
}

export const TriggerRunnerLayer = (logger: Logger, invocation?: WorkflowInvocation) =>
  Layer.effect(
    TriggerRunner,
    Effect.gen(function* () {
      return new TriggerService(yield* WorkflowRuntimeEnv, yield* StepRunner, logger, invocation);
    }),
  );
