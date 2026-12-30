import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { type Model, type Api, type Usage } from '@earendil-works/pi-ai';
import { Effect } from 'effect';

import type {
  PoHeadlessEventName,
  PoHeadlessExecutionContext,
  PoHeadlessModelMetadata,
  PoHeadlessSelection,
  PoHeadlessTool,
  PoHeadlessToolResult,
  PoHeadlessToolContinuation,
} from '../../../exports/headless';
import { dropInvalidImages } from '../../../exports/headless';
import { WORKFLOW_STEP_SESSION_PROVENANCE } from '../../../exports/hubChannel';
import { harnessErrorMessage } from '../../../server/harnessErrorMessage';
import { PO_CONTEXT_ENTRY_TYPE, readProjectedSelection } from '../../../services/contextProjection';
import { runWithHostTelemetry } from '../../../services/hostTelemetry';
import { isBashSequenceEnvelope } from '../../../services/toolContinuation';
import type {
  AgentHarnessResources,
  AgentHarnessTool,
  AgentMessage,
  HookMap,
} from '../../../types/server/directHarnessRuntime';
import type { SessionFrame } from '../../../types/server/session';
import type { SessionToolDescriptor, SessionToolSurface } from '../../../types/server/sessionToolSurface';
import type { ResolvedHeadlessResource } from '../types/headlessHost';
import type { HeadlessSessionHostOptions } from '../types/headlessSessionHost';
import { headlessHarnessSkill } from './headlessHost';

export type AnyRecord = Record<string, unknown>;
export type HeadlessTool = PoHeadlessTool;
export type AfterToolPatch = NonNullable<HookMap['after_tool']['result']>;
export type ToolContent = NonNullable<AfterToolPatch['content']>;
export type CompactResult = NonNullable<NonNullable<HookMap['before_compaction']['result']>['compaction']>;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export const EXTERNAL_OPERATION = 'external';
export const REMOTE_TOOL_WAIT_MS = 30_000;
export const PROMPT_PREPARATION_FAILED_EVENT = 'po_server.system_prompt_preparation_failed';
export const MAX_STORY_AUXILIARY_IMAGES = 8;
export const MAX_STORY_AUXILIARY_TOTAL_BYTES = 24 * 1024 * 1024;
export const MAX_STEP_AUXILIARY_IMAGES = 41;
/** Bounds what auxiliary conversations hold in memory. The caller starts a new one before it reaches this. */
export const MAX_AUXILIARY_CONVERSATIONS = 8;
export const MAX_AUXILIARY_TURNS = 64;
export const MAX_AUXILIARY_IMAGES = 4;
export const MAX_AUXILIARY_IMAGE_BYTES = 5 * 1024 * 1024;
export const AUXILIARY_IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/webp']);

export interface AppliedSessionTool {
  readonly descriptor: SessionToolDescriptor;
  readonly rawTool?: PoHeadlessTool;
  execute(
    toolCallId: string,
    parameters: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: Parameters<SessionToolSurface['invokeTool']>[0]['onUpdate'],
    execution?: PoHeadlessExecutionContext,
    beforeExecute?: () => Promise<void> | void,
  ): Promise<PoHeadlessToolResult>;
}

/** Slash commands renamed away, so they fail with the new name instead of reaching the model as text. */
export const RETIRED_COMMANDS: Readonly<Record<string, string>> = {
  minor: 'mode', // retired-name
};

export function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(harnessErrorMessage(error), { cause: error });
}
export function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A section key for a name, inside pi-durable's `[a-z0-9_-]` key alphabet. Any other character, `_` included,
 * becomes `_<hex>_`, so two names never share a key and kebab-case names stay readable.
 */
export function sectionName(name: string): string {
  return name.replace(/[^a-z0-9-]/gu, (char) => `_${char.codePointAt(0)!.toString(16)}_`);
}

/** The section of one skill, context resource or mode, so one plugin adding or removing it never resends the rest. */
export const promptSection = {
  skill: (name: string) => `po-skill-${sectionName(name)}`,
  context: (name: string) => `po-context-${sectionName(name)}`,
  contextTail: (name: string) => `po-tail-context-${sectionName(name)}`,
  mode: (name: string) => `po-mode-${sectionName(name)}`,
};

export function isTailSection(key: string): boolean {
  return key.startsWith(promptSection.mode('')) || key.startsWith(promptSection.contextTail(''));
}

/**
 * Context resources as prompt sections, in resource order; a name repeated by another package is numbered.
 *
 * Deliberately unwrapped. A generic "this is data, not instructions" fence here would also wrap
 * po/profile-config, which carries the operator's persona and *is* authoritative instruction, and demoting it
 * would be worse than the anonymity it fixes. A resource whose body is untrusted owns its own boundary, the way
 * po-goal fences a user objective in escaped <goal_objective>.
 */
export function contextSections(resources: readonly ResolvedHeadlessResource[]): (readonly [string, string])[] {
  const seen = new Map<string, number>();
  return resources
    .filter((resource) => resource.kind !== 'skill' && resource.kind !== 'prompt')
    .map((resource) => {
      const count = (seen.get(resource.name) ?? 0) + 1;
      seen.set(resource.name, count);
      // An encoded name never ends in an unclosed `_<digits>`, so the numbered key cannot match another name.
      const key = resource.requestTail
        ? promptSection.contextTail(resource.name)
        : promptSection.context(resource.name);
      return [count === 1 ? key : `${key}_${count}`, resource.text];
    });
}

/**
 * Every committed section the prompt can fill for these resources, base sections first. Listing one that stays empty
 * is harmless: a section with no text is never shown. Tail sections are not listed: they ride each request's tail.
 */
export function systemPromptSectionKeys(resources: readonly ResolvedHeadlessResource[]): string[] {
  return [
    'po',
    'po-tools',
    ...new Set(resources.filter(({ kind }) => kind === 'skill').map(({ name }) => promptSection.skill(name))),
    ...contextSections(resources)
      .map(([key]) => key)
      .filter((key) => !isTailSection(key)),
    'po-session',
    'po-hooks',
  ];
}

/**
 * Restores the last accepted live selection from journal projections, falling back on launch configuration.
 * Saved state keys come back too, such as approved plugins and extensions; a key the launch sets, like `mode`, wins.
 */
export function restoreHeadlessSelection(
  entries: readonly AnyRecord[],
  fallback: PoHeadlessSelection,
): PoHeadlessSelection {
  let projected: Partial<PoHeadlessSelection> | undefined;
  for (let index = entries.length - 1; index >= 0 && projected === undefined; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry) || entry.type !== 'custom' || !isRecord(entry.data)) continue;
    if (projected === undefined && entry.customType === PO_CONTEXT_ENTRY_TYPE) {
      const selection = readProjectedSelection(entry.data);
      if (selection === undefined) continue;
      projected = {
        preset: selection.preset,
        domains: selection.domains,
        profile: selection.profile,
        ...(selection.state === undefined ? {} : { state: { ...selection.state, ...fallback.state } }),
      };
    }
  }
  return { ...fallback, ...projected };
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

export function assertJsonMessageData(value: unknown): void {
  const seen = new Set<object>();
  const visit = (item: unknown, depth: number): void => {
    if (depth > 128) throw new TypeError('Message data is too deeply nested.');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || seen.has(item)) throw new TypeError('Message data must be JSON serializable.');
    seen.add(item);
    for (const child of Object.values(item)) {
      if (child !== undefined) visit(child, depth + 1);
    }
    seen.delete(item);
  };
  visit(value, 0);
}

export const MAX_MESSAGE_CHARACTERS = 16 * 1024 * 1024;
export const MAX_CANONICAL_MESSAGE_CHARACTERS = 256 * 1024 * 1024;

export function boundedJsonCopy(value: unknown, limit = MAX_MESSAGE_CHARACTERS): unknown {
  assertJsonMessageData(value);
  const encoded = JSON.stringify(value);
  if (encoded.length > limit) throw new TypeError('Message data exceeds the serialization limit.');
  return JSON.parse(encoded);
}

export function isSummaryMessage(value: unknown): value is AgentMessage {
  if (!isRecord(value) || typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) return false;
  if (value.role === 'user') return typeof value.content === 'string' || isToolContent(value.content);
  if (value.role === 'custom')
    return (
      typeof value.customType === 'string' &&
      typeof value.display === 'boolean' &&
      (typeof value.content === 'string' || isToolContent(value.content))
    );
  if (value.role === 'compactionSummary')
    return typeof value.summary === 'string' && typeof value.tokensBefore === 'number';
  if (value.role === 'branchSummary')
    return typeof value.summary === 'string' && (value.fromId === null || typeof value.fromId === 'string');
  if (value.role === 'bashExecution')
    return (
      typeof value.command === 'string' &&
      typeof value.output === 'string' &&
      typeof value.cancelled === 'boolean' &&
      typeof value.truncated === 'boolean' &&
      (value.exitCode === undefined || typeof value.exitCode === 'number')
    );
  if (value.role === 'toolResult') return isToolContent(value.content) && isAgentMessage(value);
  return (
    value.role === 'assistant' &&
    Array.isArray(value.content) &&
    value.content.every((part: unknown) => {
      if (!isRecord(part)) return false;
      if (part.type === 'text') return typeof part.text === 'string';
      if (part.type === 'thinking') return typeof part.thinking === 'string';
      return (
        part.type === 'toolCall' &&
        typeof part.id === 'string' &&
        typeof part.name === 'string' &&
        isJsonObject(part.arguments)
      );
    }) &&
    isAgentMessage(value)
  );
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

export function isToolContent(value: unknown): value is ToolContent {
  return (
    Array.isArray(value) &&
    value.every((part: unknown) => {
      if (!isRecord(part)) return false;
      if (part.type === 'text') return typeof part.text === 'string';
      return part.type === 'image' && typeof part.data === 'string' && typeof part.mimeType === 'string';
    })
  );
}

export function isUsage(value: unknown): value is Usage {
  if (!isRecord(value) || !isRecord(value.cost)) return false;
  const cost = value.cost;
  return (
    ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].every(
      (key) => typeof value[key] === 'number' && Number.isFinite(value[key]),
    ) &&
    ['input', 'output', 'cacheRead', 'cacheWrite', 'total'].every(
      (key) => typeof cost[key] === 'number' && Number.isFinite(cost[key]),
    )
  );
}

export function isAgentMessage(value: unknown): value is AgentMessage {
  if (!isRecord(value) || typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) return false;
  if (value.role === 'user') return typeof value.content === 'string' || Array.isArray(value.content);
  if (!Array.isArray(value.content)) return false;
  if (value.role === 'assistant') {
    return (
      typeof value.api === 'string' &&
      typeof value.provider === 'string' &&
      typeof value.model === 'string' &&
      typeof value.stopReason === 'string' &&
      isUsage(value.usage)
    );
  }
  return (
    value.role === 'toolResult' &&
    typeof value.toolCallId === 'string' &&
    typeof value.toolName === 'string' &&
    typeof value.isError === 'boolean'
  );
}

export function isCompactResult(value: unknown): value is CompactResult {
  return (
    isRecord(value) &&
    typeof value.summary === 'string' &&
    typeof value.tokensBefore === 'number' &&
    Number.isFinite(value.tokensBefore) &&
    Array.isArray(value.retainedTail) &&
    value.retainedTail.every(isAgentMessage) &&
    (value.usage === undefined || isUsage(value.usage)) &&
    (value.details === undefined || isJsonValue(value.details)) &&
    (value.model === undefined || typeof value.model === 'string') &&
    (value.source === undefined || typeof value.source === 'string')
  );
}

export function modelIdentity(model: Model<Api>): { provider: string; id: string } {
  return { provider: model.provider, id: model.id };
}

export function modelMetadata(model: Model<Api>): PoHeadlessModelMetadata {
  const compat: Record<string, boolean | string> = {};
  const source = (model as unknown as { compat?: Record<string, unknown> }).compat;
  for (const key of [
    'supportsStore',
    'supportsDeveloperRole',
    'supportsReasoningEffort',
    'supportsUsageInStreaming',
    'supportsStrictMode',
    'maxTokensField',
    'sendSessionAffinityHeaders',
    'sessionAffinityFormat',
    'supportsLongCacheRetention',
    'thinkingFormat',
    'requiresReasoningContentOnAssistantMessages',
    'cacheControlFormat',
    'forceAdaptiveThinking',
    'allowEmptySignature',
    'supportsMidConvoSystemMessages',
  ]) {
    const value = source?.[key];
    if (typeof value === 'boolean' || typeof value === 'string') compat[key] = value;
  }
  let baseUrl: string | undefined;
  try {
    const url = new URL(model.baseUrl);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    baseUrl = url.toString();
  } catch {
    // Invalid endpoints cannot safely be exposed to packages or diagnostics.
    baseUrl = undefined;
  }
  return Object.freeze({
    provider: model.provider,
    id: model.id,
    api: model.api,
    name: model.name,
    ...(baseUrl ? { baseUrl } : {}),
    compat: Object.freeze(compat),
    maxTokens: model.maxTokens,
    input: Object.freeze([...model.input]),
  });
}

export function mapResources(resources: readonly ResolvedHeadlessResource[]): AgentHarnessResources {
  const skills: NonNullable<AgentHarnessResources['skills']> = [];
  const promptTemplates: NonNullable<AgentHarnessResources['promptTemplates']> = [];
  for (const resource of resources) {
    if (resource.kind === 'skill') skills.push(headlessHarnessSkill(resource));
    else if (resource.kind === 'prompt') promptTemplates.push({ name: resource.name, content: resource.text });
  }
  return { skills, promptTemplates };
}

export function toolAdapter(
  tool: HeadlessTool,
  executionContext: () => PoHeadlessExecutionContext,
  reportedErrors: Set<string>,
): AgentHarnessTool<object | undefined> {
  return {
    name: tool.name,
    label: tool.label ?? tool.name,
    description: tool.providerDescription ?? tool.description,
    parameters: tool.parameters,
    ...(tool.promptSnippet === undefined ? {} : { promptSnippet: tool.promptSnippet }),
    ...(tool.promptGuidelines === undefined ? {} : { promptGuidelines: tool.promptGuidelines }),
    ...(tool.executionMode === undefined
      ? {}
      : {
          executionMode: tool.executionMode === 'parallel' ? 'parallel' : 'sequential',
        }),
    async execute(toolCallId, parameters, onUpdate, _toolContext, _invocation, context) {
      const continuation = (_invocation as typeof _invocation & { toolContinuation?: PoHeadlessToolContinuation })
        ?.toolContinuation;
      const result = await tool.execute(
        toolCallId,
        parameters,
        context.abortSignal,
        (partial) => onUpdate({ content: partial.content, details: partial.details }),
        { ...executionContext(), ...(continuation ? { toolContinuation: continuation } : {}) },
      );
      const sequence = isBashSequenceEnvelope(tool.name, parameters);
      if (result.isError === true && !sequence) reportedErrors.add(toolCallId);
      // One undecodable image fails the whole turn, and every later one that replays it from history.
      return {
        content: dropInvalidImages(result.content),
        details: result.details,
        ...(sequence && result.isError === true ? { isError: true } : {}),
      };
    },
  };
}

export function eventHook(event: string): PoHeadlessEventName | undefined {
  const hooks: Record<string, PoHeadlessEventName> = {
    run_start: 'agent_start',
    run_resume: 'agent_start',
    run_end: 'agent_settled',
    turn_start: 'turn_start',
    turn_end: 'turn_end',
    message_start: 'message_start',
    message_update: 'message_update',
    message_end: 'message_end',
    tool_execution_start: 'tool_execution_start',
    tool_execution_update: 'tool_execution_update',
    tool_execution_end: 'tool_execution_end',
    compaction_end: 'session_compact',
    navigation_start: 'session_tree',
    navigation_end: 'session_tree',
  };
  return hooks[event];
}

export function emitTo(
  listeners: Set<(frame: SessionFrame) => void>,
  frame: SessionFrame,
  onError: (error: unknown) => void,
): void {
  // Observers added by a listener begin with the next frame.
  const snapshot = [...listeners];
  for (const listener of snapshot) {
    try {
      listener(frame);
    } catch (error) {
      onError(error);
    }
  }
}

const THINKING_LEVELS: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function validateHeadlessLaunch(options: HeadlessSessionHostOptions): void {
  if (
    options.workflowContext !== undefined &&
    (options.parentSessionId !== options.workflowContext.run.ownerSessionId ||
      options.sessionProvenance !== WORKFLOW_STEP_SESSION_PROVENANCE)
  ) {
    throw new Error('Workflow context requires a step session owned by its workflow session.');
  }
  // The creation-only context is not persisted: a step session resumes only when its owner hands it a fresh one.
  if (
    options.resume === true &&
    options.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE &&
    options.workflowContext === undefined
  ) {
    throw new Error('Workflow step sessions cannot be resumed without their creation-only workflow context.');
  }
  const thinking = options.launch?.thinking;
  if (thinking !== undefined && !THINKING_LEVELS.has(thinking))
    throw new Error(`Unsupported thinking level: ${String(thinking)}.`);
}

export function summaryError(message: string, code: string, cause?: unknown, unavailable?: boolean) {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    code,
    ...(unavailable === undefined ? {} : { unavailable }),
  });
}

export function summaryProviderError(summaryFailure: unknown, fallback: unknown) {
  const unavailable =
    typeof summaryFailure === 'object' &&
    summaryFailure !== null &&
    'status' in summaryFailure &&
    [502, 503, 504].includes(Number(summaryFailure.status));
  return summaryError('Summary provider failed.', 'SUMMARY_PROVIDER_ERROR', summaryFailure ?? fallback, unavailable);
}

export function createFailureReporter(
  onNotice: ((message: string) => void) | undefined,
  telemetry?: PoHostTelemetryService,
) {
  return (message: string, error: unknown): void => {
    const notice = `${message}: ${harnessErrorMessage(error)}`;
    const warn = (text: string): void => {
      if (onNotice) onNotice(text);
      // Startup can fail before the session reports anywhere else.
      else runWithHostTelemetry(telemetry, Effect.logWarning(text));
    };
    if (onNotice) {
      try {
        onNotice(notice);
        return;
      } catch (noticeError) {
        warn(`Session notice callback failed: ${harnessErrorMessage(noticeError)}`);
      }
    }
    warn(notice);
  };
}
