import type { PoHeadlessExecutionContext, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';

import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import { SUBAGENT_ACTIONS, SubagentToolSchema, type SubagentToolParams } from '../../schemas/subagentTool';
import { STEER_WARNING } from '../../schemas/team/intercom';
import { resolveTrackedRunId } from '../asyncJobTracker';
import type { ExtensionConfig } from '../config';
import { availableModelInfos, teamTierModels } from '../modelInfo';
import { MAIN_AGENT_SENDER } from '../nativeRunCoordinator';
import { createSessionScope } from '../sessionPaths';
import type { SpawnPlanResult } from '../spawnPlan';
import { formatFleetView, formatNativeRunTranscript, formatRunTranscript } from '../statusViews';
import {
  formatAgentDetail,
  formatAgentList,
  publicAgent,
  validateParams as validateSubagentParams,
} from '../subagentTool';
import { createTeamExtensionRuntime } from '../teamRuntime';

const SUBAGENT_DESCRIPTION = 'Discover agents, start and manage persistent background subagent runs.';

/**
 * Every result carries the text the MODEL reads and the structured details the
 * cockpit card reads. The text is always given explicitly: a serialized detail
 * object is not a tool result a model can act on, and the old default made that
 * the easy mistake to make.
 */
function result(text: string, details: unknown, isError = false): PoHeadlessToolResult {
  return { content: [{ type: 'text', text }], details, ...(isError ? { isError: true } : {}) };
}

/** The launch report, worded as the Pi path words it, next step included. */
function formatSpawnPlan(plan: SpawnPlanResult): string {
  const started = plan.outcomes.filter((outcome) => outcome.runId);
  const failed = plan.outcomes.filter((outcome) => !outcome.runId);
  const lines = plan.outcomes.map(
    (outcome) =>
      `- ${outcome.agent}: ${outcome.runId ? outcome.runId : `failed: ${outcome.error ?? 'unknown error'}`}${outcome.warning ? `\n  Warning: ${outcome.warning}` : ''}`,
  );
  const label = plan.outcomes.length === 1 ? 'subagent' : 'subagents';
  const summary =
    failed.length === 0
      ? `Started ${started.length} ${label}:`
      : `Started ${started.length}/${plan.outcomes.length} ${label}; ${failed.length} failed:`;
  const next =
    failed.length === 0
      ? 'Completion will arrive asynchronously. Continue only non-overlapping work, or end your turn.'
      : 'Completion will arrive asynchronously for started runs. Do not resubmit them; retry only corrected failed entries.';
  return [summary, ...lines, '', next].join('\n');
}

function scopeOf(value: string | undefined): 'user' | 'project' | 'both' {
  return value === 'user' || value === 'project' ? value : 'both';
}

export function createHeadlessSubagentTool(
  runtime: ReturnType<typeof createTeamExtensionRuntime>,
  initialExecution: PoHeadlessExecutionContext,
  config: ExtensionConfig,
  modelTiers?: () => Pick<import('@agimon-ai/po-core/modelTiers').ModelTierService, 'resolve'> | undefined,
): PoHeadlessTool<typeof SubagentToolSchema> {
  const scope = createSessionScope(initialExecution.sessionId);
  const jobs = runtime.asyncJobTracker.forSession(initialExecution.sessionId, scope);
  return {
    name: 'subagent',
    effect: 'session',
    label: 'Subagent',
    mainAgentOnly: true,
    description: SUBAGENT_DESCRIPTION,
    parameters: SubagentToolSchema,
    promptSnippet: 'Discover, run, inspect, steer, and stop persistent subagents',
    promptGuidelines: [
      STEER_WARNING,
      'Runs are persistent background work. Do not resubmit a run that already returned an id.',
      'Use status before retrying a failed or interrupted operation.',
      'To continue a finished or timed-out run, steer it with the next step instead of starting a new run.',
    ],
    executionMode: 'serial',
    async execute(_toolCallId, parameters, signal, onUpdate, execution = initialExecution) {
      try {
        signal?.throwIfAborted();
        const params: SubagentToolParams = validateSubagentParams(parameters);
        if (params.action === SUBAGENT_ACTIONS.agents) {
          const scope = scopeOf(params.scope);
          const agents = (await runtime.discovery.discover(params.cwd ?? execution.cwd, scope)).agents;
          const selected = params.name
            ? await runtime.discovery.find(params.cwd ?? execution.cwd, scope, params.name)
            : undefined;
          if (params.name && !selected)
            throw new PoTeamExpectedError({
              code: 'agent_not_found',
              detail: `No executable agent matches '${params.name}'.`,
              retryable: false,
              recovery: 'Call subagent({"action":"agents"}) and retry with an exact agent name.',
            });
          if (selected) return result(formatAgentDetail(selected), { agents: [publicAgent(selected)] });
          return result(formatAgentList(agents), {
            agents: agents.map((agent) => ({
              name: agent.name,
              source: agent.source,
              description: agent.description,
              runtime: agent.runtime ?? 'pi',
            })),
          });
        }
        if (params.action === SUBAGENT_ACTIONS.run) {
          onUpdate?.(
            result(`Starting ${params.requests.length} subagent${params.requests.length === 1 ? '' : 's'}...`, {
              action: params.action,
              partial: true,
            }),
          );
          // An agent whose resolved default context is `fork` needs a parent
          // branch here too, not only on the delegation path. Accessed
          // defensively: a host that cannot offer a branch must degrade to a
          // fresh child, never fail the launch.
          const parentForkSource = await execution.session?.forkSource?.();
          const plan = await runtime.spawnPlanner.spawn(
            {
              tasks: params.requests.map((request) => ({
                agent: request.agent.trim(),
                task: request.task.trim(),
                ...(request.inlineAgent ? { inlineAgent: request.inlineAgent } : {}),
                ...(request.cwd ? { cwd: request.cwd } : {}),
                ...(request.model ? { model: request.model } : {}),
                ...(request.context ? { context: request.context } : {}),
              })),
              cwd: execution.cwd,
              agentScope: scopeOf(params.scope),
              sessionScope: createSessionScope(execution.sessionId),
              environment: execution.environment,
              parentSessionId: execution.sessionId,
              parentSelection: execution.selection,
              ...(signal === undefined ? {} : { signal }),
              ...(params.concurrency === undefined ? {} : { concurrency: params.concurrency }),
              ...(params.artifacts === undefined ? {} : { artifacts: params.artifacts }),
              // Only a run needs the list, and reading it refreshes provider availability.
              availableModels: await availableModelInfos(execution),
              ...(execution.model ? { parentModel: execution.model } : {}),
              ...(parentForkSource ? { parentForkSource } : {}),
              ...(await teamTierModels(modelTiers?.()).then((tierModels) => (tierModels ? { tierModels } : {}))),
            },
            config,
          );
          for (const outcome of plan.outcomes) {
            if (outcome.runId) {
              jobs.track(
                outcome.runId,
                outcome.identity ? { identity: outcome.identity, inline: outcome.inline ?? false } : undefined,
              );
            }
          }
          return result(formatSpawnPlan(plan), plan);
        }
        if (params.action === SUBAGENT_ACTIONS.status) {
          if (!('id' in params)) {
            const runs = jobs.list();
            return result(formatFleetView(runs), { runs });
          }
          const status = runtime.management.statusAsync
            ? await runtime.management.statusAsync(params.id)
            : runtime.management.status(params.id);
          const statusText = status.status
            ? [
                `Run '${status.runId}': ${status.status.state}`,
                status.status.summary ? `Summary: ${status.status.summary}` : undefined,
              ]
                .filter((line): line is string => line !== undefined)
                .join('\n')
            : `Run '${status.runId}' has no status yet.`;
          // A native run has no transcript file; its conversation is read through the child-session service.
          const nativeEntries =
            params.transcriptLines === undefined || status.status?.transcriptPath !== undefined
              ? undefined
              : await runtime.nativeRuns.readTranscript(execution.sessionId, status.runId, params.transcriptLines);
          const transcript =
            params.transcriptLines === undefined
              ? undefined
              : nativeEntries !== undefined
                ? formatNativeRunTranscript(nativeEntries, params.transcriptLines)
                : await formatRunTranscript(runtime.io, status.status, params.transcriptLines);
          return result([statusText, transcript].filter((text): text is string => text !== undefined).join('\n\n'), {
            runId: status.runId,
            status: status.status,
          });
        }
        // A steer may target a finished run the tracker forgot; it resumes by its exact id.
        const id = resolveTrackedRunId(jobs, params.id, params.action === SUBAGENT_ACTIONS.steer);
        if (params.action === SUBAGENT_ACTIONS.stop) {
          const control = await runtime.management.stop(id, params.reason);
          return result(`Stop requested for '${id}'.`, { runId: id, control });
        }
        // A finished run continues on its own conversation instead of being started again.
        const steer = await runtime.management.steerOrResume(
          id,
          { text: params.message, sender: MAIN_AGENT_SENDER },
          signal,
        );
        return result(`Steer request '${steer.requestId}' for '${id}' is ${steer.state}: ${steer.message}`, {
          runId: id,
          steer,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return result(message, message, true);
      }
    },
  };
}
