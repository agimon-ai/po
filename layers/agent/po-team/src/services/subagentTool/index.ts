import { resolveRootSessionId } from '@agimon-ai/po-session/childProcess';
import type { AgentToolResult } from '@earendil-works/pi-agent-core';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';

import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import {
  normalizeSubagentToolParams,
  SUBAGENT_ACTION_FIELDS,
  SUBAGENT_ACTIONS,
  type SubagentAction,
  type SubagentToolParams,
} from '../../schemas/subagentTool';
import type { AgentConfig, AgentScope, AgentDiscoveryContract } from '../../types/agent';
import { formatAgentIdentity } from '../agentIdentity';
import { agentHasWriteTools } from '../agentMemory';
import type { DiscoveryIo } from '../agentProjectRoot';
import { type AsyncJobTrackerContract, resolveTrackedRunId } from '../asyncJobTracker';
import { loadConfig } from '../config';
import { invalidRequest } from '../errors';
import type { ManagementActionsContract, StatusActionResult } from '../managementActions';
import { normalizeParentModel } from '../modelFallback';
import { authenticatedModelInfos } from '../modelResolution';
import { MAIN_AGENT_SENDER } from '../nativeRunCoordinator';
import { completeOperation, startOperation } from '../operationJournal';
import { isPiRuntime } from '../runtimeRegistry';
import { createSessionScope, type SessionScope } from '../sessionPaths';
import {
  captureSessionForkSource,
  forkRequestFields,
  type SpawnPlannerContract,
  type SpawnPlanRequest,
  type SpawnPlanResult,
} from '../spawnPlan';
import { DEFAULT_TRANSCRIPT_LINES, formatFleetView, formatRunTranscript } from '../statusViews';

export const SUBAGENT_TOOL_NAME = 'subagent';
export const IMPLEMENTED_SUBAGENT_ACTIONS: ReadonlySet<string> = new Set(Object.values(SUBAGENT_ACTIONS));

export type SubagentToolDetails = Record<string, unknown>;

function textResult<T extends SubagentToolDetails>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: 'text', text }], details };
}

function progressResult(text: string, action: SubagentAction): AgentToolResult<SubagentToolDetails> {
  return textResult(text, { action, partial: true });
}

function progressMessage(params: SubagentToolParams): string | undefined {
  switch (params.action) {
    case SUBAGENT_ACTIONS.run:
      return `Starting ${params.requests.length} subagent${params.requests.length === 1 ? '' : 's'}...`;
    case SUBAGENT_ACTIONS.steer:
      return `Steering subagent ${params.id}...`;
    case SUBAGENT_ACTIONS.stop:
      return `Requesting stop for subagent ${params.id}...`;
    default:
      return undefined;
  }
}

function scopeOrDefault(scope: AgentScope | undefined): AgentScope {
  return scope ?? 'both';
}

/** The agent roster, as the model reads it. Shared with the headless tool so both hosts word it alike. */
export function formatAgentList(agents: AgentConfig[]): string {
  return [
    'Executable agents:',
    ...(agents.length
      ? agents
          .toSorted((left, right) => left.name.localeCompare(right.name))
          .map((agent) => `- ${agent.name} (${agent.source}): ${agent.description}`)
      : ['- (none)']),
  ].join('\n');
}

/**
 * The fields of an agent a caller may see. Deliberately not the whole
 * `AgentConfig`: `systemPrompt` and `filePath` are ours, not the model's.
 */
export function publicAgent(agent: AgentConfig): Record<string, unknown> {
  const tools = [...(agent.tools ?? []), ...(agent.mcpDirectTools ?? []).map((tool) => `mcp:${tool}`)];
  return {
    name: agent.name,
    source: agent.source,
    description: agent.description,
    runtime: agent.runtime ?? 'pi',
    writeCapable: agentHasWriteTools(agent),
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.fallbackModels?.length ? { fallbackModels: agent.fallbackModels } : {}),
    ...(tools.length ? { tools } : {}),
  };
}

/** One agent in full, as the model reads it. Shared with the headless tool. */
export function formatAgentDetail(agent: AgentConfig): string {
  const detail = publicAgent(agent);
  return [
    `Agent: ${agent.name} (${agent.source})`,
    `Description: ${agent.description}`,
    `Runtime: ${String(detail.runtime)}`,
    `Write capable: ${detail.writeCapable ? 'yes' : 'no'}`,
    ...(agent.model ? [`Model: ${agent.model}`] : []),
    ...(Array.isArray(detail.tools) ? [`Tools: ${detail.tools.join(', ')}`] : []),
  ].join('\n');
}

function requireNonblank(record: Record<string, unknown>, field: string, action: string): void {
  if (typeof record[field] !== 'string' || !record[field].trim()) {
    throw invalidRequest(`action='${action}' requires nonblank '${field}'.`, 'Correct the request and retry.');
  }
}

export function validateParams(input: unknown): SubagentToolParams {
  const raw = normalizeSubagentToolParams(input);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalidRequest('subagent parameters must be an object.', 'Call subagent with one documented action shape.');
  }
  const record = raw as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== 'string' || !IMPLEMENTED_SUBAGENT_ACTIONS.has(action)) {
    throw invalidRequest(
      `Unsupported or missing subagent action ${JSON.stringify(action)}.`,
      `Use one of: ${[...IMPLEMENTED_SUBAGENT_ACTIONS].join(', ')}.`,
    );
  }
  const allowed = SUBAGENT_ACTION_FIELDS[action as SubagentAction] as readonly string[];
  const unknown = Object.keys(record).filter((field) => !allowed.includes(field));
  if (unknown.length) {
    throw invalidRequest(
      `action='${action}' does not accept: ${unknown.join(', ')}.`,
      'Remove unknown fields and retry.',
    );
  }
  if (action === SUBAGENT_ACTIONS.run && (!Array.isArray(record.requests) || record.requests.length === 0)) {
    throw invalidRequest("action='run' requires a nonempty 'requests' array.", 'Add at least one agent and task.');
  }
  if (action === SUBAGENT_ACTIONS.steer) {
    requireNonblank(record, 'id', action);
    requireNonblank(record, 'message', action);
  }
  if (action === SUBAGENT_ACTIONS.stop) requireNonblank(record, 'id', action);
  return raw as SubagentToolParams;
}

export interface SubagentToolContract {
  execute(
    id: string,
    rawParams: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((result: AgentToolResult<SubagentToolDetails>) => void) | undefined,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<SubagentToolDetails>>;
}

export class SubagentToolService implements SubagentToolContract {
  constructor(
    private readonly planner: SpawnPlannerContract,
    private readonly management: ManagementActionsContract,
    private readonly tracker: AsyncJobTrackerContract,
    private readonly discovery: AgentDiscoveryContract,
    private readonly io: DiscoveryIo,
  ) {}

  private sessionScope(ctx: ExtensionContext): SessionScope {
    return createSessionScope(resolveRootSessionId(ctx.sessionManager.getSessionId(), this.io.environment));
  }

  private trackOutcomes(result: SpawnPlanResult, ctx: ExtensionContext): SpawnPlanResult {
    const scope = this.sessionScope(ctx);
    this.management.bindSessionScope(scope);
    const jobs = this.tracker.forSession(ctx.sessionManager.getSessionId(), scope);
    for (const outcome of result.outcomes) {
      if (outcome.runId) {
        jobs.track(
          outcome.runId,
          outcome.identity ? { identity: outcome.identity, inline: outcome.inline ?? false } : undefined,
        );
      }
    }
    return result;
  }

  private async buildSpawnRequest(
    operationId: string,
    params: Extract<SubagentToolParams, { action: 'run' }>,
    ctx: ExtensionContext,
    preallocatedRunIds: string[],
    signal?: AbortSignal,
  ): Promise<SpawnPlanRequest> {
    const tasks = params.requests.map((request) => {
      if (!request.agent.trim() || !request.task.trim()) {
        throw invalidRequest(
          'Every run request requires nonblank agent and task values.',
          'Correct the request and retry.',
        );
      }
      return {
        agent: request.agent.trim(),
        ...(request.inlineAgent ? { inlineAgent: request.inlineAgent } : {}),
        task: request.task.trim(),
        ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(request.context ? { context: request.context } : {}),
      };
    });
    const parentForkSource = await captureSessionForkSource(ctx.sessionManager, 'tool', this.io);
    const parentModel = normalizeParentModel(ctx.model);
    const scope = this.sessionScope(ctx);
    return {
      tasks,
      cwd: ctx.cwd,
      agentScope: scopeOrDefault(params.scope),
      sessionScope: scope,
      parentSessionId: ctx.sessionManager.getSessionId(),
      ...forkRequestFields(parentForkSource),
      ...(params.concurrency !== undefined ? { concurrency: params.concurrency } : {}),
      ...(params.artifacts !== undefined ? { artifacts: params.artifacts } : {}),
      availableModels: authenticatedModelInfos(ctx.modelRegistry),
      ...(parentModel ? { parentModel } : {}),
      operationId,
      preallocatedRunIds,
      ...(signal ? { signal } : {}),
    };
  }

  private async executeRun(
    operationId: string,
    params: Extract<SubagentToolParams, { action: 'run' }>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<SubagentToolDetails>> {
    const scope = this.sessionScope(ctx);
    this.management.bindSessionScope(scope);
    const operation = await startOperation<AgentToolResult<SubagentToolDetails>>(
      this.io,
      scope,
      operationId,
      params,
      params.requests.map(() => crypto.randomUUID()),
    );
    if (operation.kind === 'replay') {
      if (operation.record.state === 'completed' && operation.record.result) return operation.record.result;
      throw new PoTeamExpectedError({
        code: 'delivery_unconfirmed',
        detail: `Operation '${operationId}' is already pending for runs: ${operation.record.runIds.join(', ')}.`,
        retryable: true,
        recovery: 'Call subagent({"action":"status"}) and do not submit the run again.',
      });
    }
    const result = this.trackOutcomes(
      await this.planner.spawn(
        await this.buildSpawnRequest(operationId, params, ctx, operation.record.runIds, signal),
        (await loadConfig(this.io)).config,
      ),
      ctx,
    );
    const started = result.outcomes.filter((outcome) => outcome.runId);
    const failed = result.outcomes.filter((outcome) => !outcome.runId);
    const outcomeLines = result.outcomes.map((outcome) => {
      const label = formatAgentIdentity(outcome.identity, outcome.inline) ?? outcome.agent;
      const result = outcome.runId ? outcome.runId : `failed: ${outcome.error ?? 'unknown error'}`;
      return `- ${label}: ${result}${outcome.warning ? `\n  Warning: ${outcome.warning}` : ''}`;
    });
    if (started.length === 0 && failed.length > 0) {
      throw new PoTeamExpectedError({
        code: 'runtime_unavailable',
        detail: `No requested subagent started.\n${outcomeLines.join('\n')}`,
        retryable: true,
        recovery:
          'Correct the reported launch failures. If an agent name is uncertain, call subagent({"action":"agents"}) before retrying only corrected requests.',
      });
    }
    const subagentLabel = result.outcomes.length === 1 ? 'subagent' : 'subagents';
    const summary =
      failed.length === 0
        ? `Started ${started.length} ${subagentLabel}:`
        : `Started ${started.length}/${result.outcomes.length} ${subagentLabel}; ${failed.length} failed:`;
    const next =
      failed.length === 0
        ? 'Completion will arrive asynchronously. Continue only non-overlapping work, or end your turn.'
        : 'Completion will arrive asynchronously for started runs. Do not resubmit them; retry only corrected failed entries.';
    const response = textResult([summary, ...outcomeLines, '', next].join('\n'), {
      spawn: result,
      started: started.length,
      failed: failed.length,
    });
    await completeOperation(this.io, scope, operationId, operation.record, response);
    return response;
  }

  private async executeAgents(
    params: Extract<SubagentToolParams, { action: 'agents' }>,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<SubagentToolDetails>> {
    const cwd = params.cwd ?? ctx.cwd;
    const scope = scopeOrDefault(params.scope);
    if (!params.name) {
      const result = await this.discovery.discover(cwd, scope);
      return textResult(formatAgentList(result.agents), { agents: result.agents.map(publicAgent) });
    }
    const agent = await this.discovery.find(cwd, scope, params.name);
    if (!agent) {
      const candidates = (await this.discovery.discover(cwd, scope)).agents
        .map((candidate) => candidate.name)
        .toSorted();
      throw new PoTeamExpectedError({
        code: 'agent_not_found',
        detail: `No executable agent matches '${params.name}'.${candidates.length ? ` Available: ${candidates.join(', ')}.` : ''}`,
        retryable: false,
        recovery: 'Call subagent({"action":"agents"}) and retry with an exact name.',
      });
    }
    return textResult(formatAgentDetail(agent), { agent: publicAgent(agent) });
  }

  private async executeManagement(
    params: Exclude<SubagentToolParams, { action: 'run' } | { action: 'agents' }>,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<AgentToolResult<SubagentToolDetails>> {
    const scope = this.sessionScope(ctx);
    this.management.bindSessionScope(scope);
    const jobs = this.tracker.forSession(ctx.sessionManager.getSessionId(), scope);
    switch (params.action) {
      case SUBAGENT_ACTIONS.status: {
        if (!('id' in params)) {
          if ('transcriptLines' in params && params.transcriptLines !== undefined) {
            throw invalidRequest(
              'transcriptLines requires a run id.',
              'Add id or omit transcriptLines for fleet status.',
            );
          }
          const runs = jobs.list();
          return textResult(formatFleetView(runs, Date.now()), { fleet: runs });
        }
        const runId = params.id;
        if (!runId) {
          throw invalidRequest(
            'transcriptLines requires a run id.',
            'Add id or omit transcriptLines for fleet status.',
          );
        }
        const result: StatusActionResult = this.management.status(runId);
        if (!result.status && !result.runDir && !result.resultPath) {
          throw new PoTeamExpectedError({
            code: 'run_not_found',
            detail: `No run matches '${runId}'.`,
            retryable: false,
            recovery: 'Call subagent({"action":"status"}) and retry with an exact id.',
          });
        }
        if (params.transcriptLines !== undefined) {
          return textResult(
            await formatRunTranscript(this.io, result.status, params.transcriptLines ?? DEFAULT_TRANSCRIPT_LINES),
            {
              transcript: { runId: result.runId },
            },
          );
        }
        return textResult(
          result.status ? `Run '${result.runId}': ${result.status.state}` : `Run '${result.runId}' has no status yet.`,
          { status: result },
        );
      }
      case SUBAGENT_ACTIONS.stop: {
        const id = resolveTrackedRunId(jobs, params.id);
        const result = await this.management.stop(id, params.reason);
        return textResult(`Stop requested for '${id}'.`, { control: result });
      }
      case SUBAGENT_ACTIONS.steer: {
        // A steer may target a finished run the tracker forgot; it resumes by its exact id.
        const id = resolveTrackedRunId(jobs, params.id, true);
        const runtime = jobs.get(id)?.runtime;
        if (runtime && !isPiRuntime(runtime)) {
          throw new PoTeamExpectedError({
            code: 'unsupported_operation',
            detail: `Run '${id}' uses '${runtime}', which does not support steering.`,
            retryable: false,
            recovery: `Use subagent({"action":"stop","id":"${id}"}) to terminate it.`,
          });
        }
        const message = { text: params.message, sender: MAIN_AGENT_SENDER };
        // A finished run continues on its own conversation instead of being started again.
        const result = await (this.management.steerOrResume?.(id, message, signal) ??
          this.management.steer(id, message, undefined, signal));
        return textResult(`Steer request '${result.requestId}' for '${id}' is ${result.state}: ${result.message}`, {
          steer: result,
        });
      }
    }
  }

  async execute(
    id: string,
    rawParams: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((result: AgentToolResult<SubagentToolDetails>) => void) | undefined,
    ctx: ExtensionContext,
  ): Promise<AgentToolResult<SubagentToolDetails>> {
    const params = validateParams(rawParams);
    const progress = progressMessage(params);
    if (progress) onUpdate?.(progressResult(progress, params.action));
    if (params.action === SUBAGENT_ACTIONS.run) return this.executeRun(id, params, ctx, signal);
    if (params.action === SUBAGENT_ACTIONS.agents) return this.executeAgents(params, ctx);
    const journaled = params.action === SUBAGENT_ACTIONS.steer || params.action === SUBAGENT_ACTIONS.stop;
    if (!journaled) return this.executeManagement(params, ctx, signal);

    const scope = this.sessionScope(ctx);
    this.management.bindSessionScope(scope);
    const operation = await startOperation<AgentToolResult<SubagentToolDetails>>(this.io, scope, id, params, []);
    if (operation.kind === 'replay') {
      if (operation.record.state === 'completed' && operation.record.result) return operation.record.result;
      throw new PoTeamExpectedError({
        code: 'delivery_unconfirmed',
        detail: `Operation '${id}' is already pending.`,
        retryable: true,
        recovery: 'Inspect run status before retrying this control operation.',
      });
    }
    const response = await this.executeManagement(params, ctx, signal);
    await completeOperation(this.io, scope, id, operation.record, response);
    return response;
  }
}
