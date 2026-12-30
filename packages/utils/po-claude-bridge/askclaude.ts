// AskClaude tool: headless delegation to Claude Code from other providers.
// Ported from pi-claude-bridge verbatim, parameterized by BridgeRuntime.

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { StringEnum } from '@earendil-works/pi-ai';
import type { Context } from '@earendil-works/pi-ai';
import type { ExtensionAPI, Theme, ToolRenderResultOptions } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Cause, Data, Effect, Exit, Schedule } from 'effect';
import { Type, type Static } from 'typebox';

import { buildActionSummary, type ToolCallState } from './askclaude-ui.js';
import type { Config } from './config.js';
import { MODELS, claudeCodeModelId, resolveModel } from './models.js';
import type { BridgeRuntime } from './runtime.js';
import { childOptions } from './sdk-options.js';
import { extractSkillsBlock } from './skills.js';
import { logCacheUsage } from './stream-processing.js';
import { REASONING_TO_EFFORT, mapToolName } from './tool-mapping.js';

// Plan-mode/interactive-only tools: AskClaude runs headless with no way to
// surface these to the omp user.
export const ASKCLAUDE_ALWAYS_BLOCKED = [
  'AskUserQuestion',
  'EnterPlanMode',
  'ExitPlanMode',
  'ToolSearch',
  'ScheduleWakeup',
];

export const MODE_DISALLOWED_TOOLS: Record<string, string[]> = {
  full: [...ASKCLAUDE_ALWAYS_BLOCKED],
  read: [
    ...ASKCLAUDE_ALWAYS_BLOCKED,
    'Write',
    'Edit',
    'Bash',
    'NotebookEdit',
    'EnterWorktree',
    'ExitWorktree',
    'CronCreate',
    'CronDelete',
    'TeamCreate',
    'TeamDelete',
  ],
  none: [
    ...ASKCLAUDE_ALWAYS_BLOCKED,
    'Read',
    'Write',
    'Edit',
    'Glob',
    'Grep',
    'Bash',
    'Agent',
    'NotebookEdit',
    'EnterWorktree',
    'ExitWorktree',
    'CronCreate',
    'CronDelete',
    'TeamCreate',
    'TeamDelete',
    'WebFetch',
    'WebSearch',
  ],
};

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    if (typeof obj.error === 'string') return obj.error;
    try {
      return JSON.stringify(err);
    } catch {}
  }
  // oxlint-disable-next-line typescript/no-base-to-string -- Preserve the fallback for non-JSON errors, including circular objects.
  return String(err);
}

export interface PromptAndWaitOptions {
  poBeforeSend?: () => Promise<() => void>;
  systemPrompt?: string;
  appendSkills?: boolean;
  onStreamUpdate?: (responseText: string) => void;
  model?: string;
  thinking?: string;
  isolated?: boolean;
  onProgress?: () => void;
  context?: Context['messages'];
}

class AskClaudeFailure extends Data.TaggedError('AskClaudeFailure')<{ message: string; cause?: unknown }> {}
class AskClaudeCancelled extends Error {}

export async function promptAndWait(
  runtime: BridgeRuntime,
  prompt: string,
  mode: 'full' | 'read' | 'none',
  toolCalls: Map<string, ToolCallState>,
  signal?: AbortSignal,
  options?: PromptAndWaitOptions,
): Promise<{ responseText: string; stopReason: string }> {
  if (signal?.aborted) throw new AskClaudeCancelled('Aborted');
  const abortController = new AbortController();
  const workflow = Effect.gen(function* () {
    if (!Object.hasOwn(MODE_DISALLOWED_TOOLS, mode)) throw new Error('Invalid AskClaude mode');
    const cwd = runtime.host.cwd();
    const requestedModel = options?.model ?? 'opus';
    const model = resolveModel(MODELS, requestedModel);
    const modelId = model?.id ?? requestedModel;
    const cliModel = model ? claudeCodeModelId(model, runtime.longContextSettings) : modelId;

    let resumeSessionId: string | null = null;
    if (!options?.isolated && options?.context?.length) {
      if (runtime.sessions.current) {
        resumeSessionId = runtime.sessions.current.sessionId;
      } else {
        const contextWithPrompt = [
          ...options.context,
          {
            role: 'user' as const,
            content: prompt,
            timestamp: Date.now(),
          },
        ];
        const sync = runtime.sessions.sync(contextWithPrompt as Context['messages'], cwd, undefined, modelId);
        resumeSessionId = sync.sessionId;
      }
    }

    const disallowedTools = MODE_DISALLOWED_TOOLS[mode];

    const skillsBlock =
      options?.appendSkills !== false && options?.systemPrompt ? extractSkillsBlock(options.systemPrompt) : undefined;

    const effort = options?.thinking && options.thinking !== 'off' ? REASONING_TO_EFFORT[options.thinking] : undefined;

    const claudeExecutable = runtime.providerSettings.pathToClaudeCodeExecutable;

    const extraArgs: Record<string, string | null> = {
      'strict-mcp-config': null,
      model: cliModel,
    };
    if (effort) extraArgs['thinking-display'] = 'summarized';

    runtime.logger.debug(
      'askClaude:',
      `mode=${mode} model=${modelId} cliModel=${cliModel} effort=${effort ?? 'default'}`,
      `isolated=${options?.isolated ?? false} resume=${resumeSessionId?.slice(0, 8) ?? 'none'}`,
      `skills=${Boolean(skillsBlock)} promptLen=${prompt.length}`,
    );

    const { child, diagnostics } = childOptions(runtime.host.env(), runtime.providerSettings, true);
    const cacheDiagnostics = {
      queryId: crypto.randomUUID(),
      askClaude: true,
      ...diagnostics,
    };
    const request: Parameters<typeof runtime.queryFn>[0] = {
      prompt,
      options: {
        cwd,
        ...child,
        abortController,
        permissionMode: 'bypassPermissions',
        ...(disallowedTools.length ? { disallowedTools } : {}),
        ...(effort ? { effort } : {}),
        systemPrompt: skillsBlock ? { type: 'preset', preset: 'claude_code', append: skillsBlock } : undefined,
        extraArgs,
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        ...(options?.isolated ? { persistSession: false } : {}),
        ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
        ...runtime.logger.makeCliDebugOptions('askclaude'),
      },
    };
    const guard = options?.poBeforeSend;
    const commit = guard ? yield* Effect.promise(() => guard()) : undefined;
    const sdkQuery = yield* Effect.acquireRelease(
      Effect.sync(() => {
        signal?.throwIfAborted();
        if (guard) commit!();
        return runtime.queryFn(request);
      }),
      (query) =>
        Effect.sync(() => {
          abortController.abort();
          query.close();
        }).pipe(
          Effect.catchCause((cause) => Effect.sync(() => runtime.logger.debug('askClaude: cleanup failed', cause))),
        ),
    );

    if (options?.onProgress) {
      const tick = Effect.sync(options.onProgress).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => runtime.logger.debug('askClaude: progress callback failed', cause)),
        ),
      );
      yield* Effect.forkScoped(
        Effect.sleep('1 second').pipe(Effect.andThen(Effect.repeat(tick, Schedule.spaced('1 second')))),
      );
    }

    let responseText = '';
    let sdkMessageCount = 0;
    let textDeltaCount = 0;
    let resultSubtype: string | undefined;

    // Interrupt the pending read without awaiting iterator.return() on a stalled SDK.
    const iterator = sdkQuery[Symbol.asyncIterator]();
    while (!resultSubtype) {
      const next = yield* Effect.tryPromise({
        try: () => iterator.next(),
        catch: (cause) => new AskClaudeFailure({ message: errorMessage(cause), cause }),
      });
      if (next.done) break;
      const message = next.value;
      sdkMessageCount++;

      switch (message.type) {
        case 'stream_event': {
          const event = (
            message as SDKMessage & {
              event?: {
                type?: string;
                delta?: { type?: string; text?: string };
                content_block?: { type?: string; id?: string; name?: string };
              };
            }
          ).event;
          if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            responseText += event.delta.text;
            textDeltaCount++;
            options?.onStreamUpdate?.(responseText);
          }
          if (event?.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
            runtime.logger.debug(`askClaude: tool_use start: ${event.content_block.name}`);
            toolCalls.set(event.content_block.id!, {
              name: mapToolName(event.content_block.name!),
              status: 'running',
            });
          }
          break;
        }
        case 'assistant': {
          const content = (
            message as unknown as {
              message?: {
                content?: Array<{
                  type: string;
                  id?: string;
                  name?: string;
                  input?: unknown;
                }>;
              };
            }
          ).message?.content;
          for (const block of content ?? []) {
            if (block.type === 'tool_use') {
              toolCalls.set(block.id!, {
                name: mapToolName(block.name!),
                status: 'complete',
                rawInput: block.input,
              });
            }
          }
          break;
        }
        case 'result': {
          resultSubtype = message.subtype;
          if (message.usage) logCacheUsage(message.usage, cacheDiagnostics, runtime.logger);
          if (message.subtype !== 'success' || message.is_error) {
            const detail = message.subtype === 'success' ? message.result : message.errors?.join('; ');
            return yield* new AskClaudeFailure({
              message: `Claude Code error (${message.subtype}): ${detail || 'SDK reported failure'}`,
            });
          }
          if (!responseText && message.result) {
            responseText = message.result;
          }
          break;
        }
      }
    }

    const stopReason = 'stop';
    runtime.logger.debug(
      'askClaude: done',
      `stopReason=${stopReason} resultSubtype=${resultSubtype ?? 'none'}`,
      `sdkMessages=${sdkMessageCount} textDeltas=${textDeltaCount} responseLen=${responseText.length}`,
      `toolCalls=${toolCalls.size}`,
    );
    return { responseText, stopReason };
  });
  const exit = await Effect.runPromiseExit(Effect.scoped(workflow), { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) throw new AskClaudeCancelled('Aborted');
  const error = Cause.squash(exit.cause);
  if (error instanceof Error) throw error;
  throw new Error(errorMessage(error), { cause: error });
}

// --- Tool registration ---

const DEFAULT_TOOL_DESCRIPTION_FULL =
  'Delegate to Claude Code for a second opinion or analysis (code review, architecture questions, debugging theories), or to autonomously handle a task. Defaults to read-only mode. Use full mode when the user wants to delegate a task that requires changes. Prefer to handle straightforward tasks yourself.';
const DEFAULT_TOOL_DESCRIPTION =
  'Delegate to Claude Code for a second opinion or analysis (code review, architecture questions, debugging theories). Read-only. Claude Code can explore the codebase but not make changes. Prefer to handle straightforward tasks yourself.';

const PREVIEW_MAX_CHARS = 1000;
const PREVIEW_MAX_LINES = 6;
const MS_PER_SECOND = 1000;

interface AskClaudeDetails {
  prompt?: string;
  executionTime?: number;
  actions?: string;
  error?: boolean;
  cancelled?: boolean;
}

export function registerAskClaudeTool(pi: ExtensionAPI, runtime: BridgeRuntime, config: Config): void {
  const askConf = config.askClaude;
  const allowFull = askConf?.allowFullMode !== false;
  const defaultMode = askConf?.defaultMode ?? 'read';
  const defaultIsolated = askConf?.defaultIsolated ?? false;

  const modeValues = allowFull ? (['read', 'full', 'none'] as const) : (['read', 'none'] as const);
  let modeDesc = `"read" (default): questions about the codebase. Review, analyze, or explain. "none": general knowledge only (no file access).`;
  if (allowFull) modeDesc += ` "full": allows writing and Bash execution (careful: runs without feedback to Pi).`;

  const askClaudeParams = Type.Object({
    prompt: Type.String({
      description:
        'The question or task for Claude Code. Include relevant context. Pi conversation history is not forwarded.',
    }),
    // StringEnum returns a pi-schema Schema; Type.Unsafe keeps its JSON shape and types it for the typebox ToolDefinition.
    mode: Type.Optional(Type.Unsafe<string>(StringEnum(modeValues, { description: modeDesc }))),
    model: Type.Optional(
      Type.String({
        description: 'Claude model (e.g. "opus", "sonnet", "haiku", or full ID). Defaults to "opus".',
      }),
    ),
    thinking: Type.Optional(
      Type.Unsafe<'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'>(
        StringEnum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const, {
          description: "Thinking effort level. Omit to use Claude Code's default.",
        }),
      ),
    ),
    isolated: Type.Optional(
      Type.Boolean({
        description: 'When true, do not persist the Claude Code session.',
      }),
    ),
  });
  type AskClaudeParams = Static<typeof askClaudeParams>;

  // Get keyHint for renderResult. Try pi-utils import path pattern.
  let hint: ((id: string, label: string) => string) | undefined;
  try {
    const piUtils = (
      pi as unknown as {
        pi?: { keyHint?: (id: string, label: string) => string };
      }
    ).pi;
    hint = piUtils?.keyHint;
  } catch {
    // Optional host integration: render the plain expansion label without a key hint.
    hint = undefined;
  }

  pi.registerTool<typeof askClaudeParams, AskClaudeDetails>({
    name: askConf?.name ?? 'AskClaude',
    label: askConf?.label ?? 'Ask Claude Code',
    description: askConf?.description ?? (allowFull ? DEFAULT_TOOL_DESCRIPTION_FULL : DEFAULT_TOOL_DESCRIPTION),
    parameters: askClaudeParams,
    renderCall(args: AskClaudeParams, theme: Theme) {
      let text = theme.fg('mdLink', theme.bold('AskClaude '));
      const mode = args.mode ?? defaultMode;
      const tags: string[] = [];
      if (mode !== defaultMode) tags.push(`mode=${mode}`);
      if (args.model) tags.push(`model=${args.model}`);
      if (args.thinking) tags.push(`thinking=${args.thinking}`);
      if (args.isolated) tags.push('isolated');
      if (tags.length) text += `${theme.fg('accent', `[${tags.join(', ')}]`)} `;
      const truncated =
        args.prompt.length > PREVIEW_MAX_CHARS ? args.prompt.substring(0, PREVIEW_MAX_CHARS) : args.prompt;
      const lines = truncated.split('\n').slice(0, PREVIEW_MAX_LINES);
      text += theme.fg('muted', `"${lines.join('\n')}"`);
      if (args.prompt.length > PREVIEW_MAX_CHARS || args.prompt.split('\n').length > PREVIEW_MAX_LINES)
        text += theme.fg('dim', ' …');
      return new Text(text, 0, 0);
    },
    renderResult(result, { expanded, isPartial }: ToolRenderResultOptions, theme: Theme) {
      if (isPartial) {
        const status = result.content[0]?.type === 'text' ? result.content[0].text : 'Working...';
        return new Text(theme.fg('mdLink', '◉ Claude Code ') + theme.fg('muted', status), 0, 0);
      }

      const details = result.details;
      const body = result.content[0]?.type === 'text' ? result.content[0].text : '';

      let text = details?.cancelled
        ? theme.fg('muted', 'Claude Code cancelled')
        : details?.error
          ? theme.fg('error', '✗ Claude Code error')
          : theme.fg('mdLink', '✓ Claude Code');

      if (details?.executionTime)
        text += ` ${theme.fg('dim', `${(details.executionTime / MS_PER_SECOND).toFixed(1)}s`)}`;
      if (details?.actions) text += ` ${theme.fg('muted', details.actions)}`;

      if (expanded) {
        if (details?.prompt) text += `\n${theme.fg('dim', `Prompt: ${details.prompt}`)}`;
        if (details?.prompt && body) text += `\n${theme.fg('dim', '─'.repeat(40))}`;
        if (body) text += `\n${theme.fg('toolOutput', body)}`;
      } else {
        const truncated = body.length > PREVIEW_MAX_CHARS ? body.substring(0, PREVIEW_MAX_CHARS) : body;
        const lines = truncated.split('\n').slice(0, PREVIEW_MAX_LINES);
        if (lines.length) text += `\n${theme.fg('toolOutput', lines.join('\n'))}`;
        if (body.length > PREVIEW_MAX_CHARS || body.split('\n').length > PREVIEW_MAX_LINES)
          text += `\n${theme.fg('dim', `… (${hint ? hint('app.tools.expand', 'to expand') : 'to expand'})`)}`;
      }

      return new Text(text, 0, 0);
    },
    async execute(_id, params, signal, onUpdate, ctx) {
      const cancelled = () => ({
        content: [{ type: 'text' as const, text: 'Cancelled' }],
        details: { cancelled: true, prompt: params.prompt },
      });
      if (signal?.aborted) return cancelled();
      // Guard: circular delegation
      if (ctx.model?.baseUrl === 'claude-bridge') {
        runtime.logger.debug('askClaude: blocked circular delegation (active provider is claude-bridge)');
        return {
          content: [
            {
              type: 'text' as const,
              text: "Error: AskClaude cannot be used when the active provider is claude-bridge. You're already running through Claude Code.",
            },
          ],
          details: { error: true },
        };
      }

      const mode = params.mode === undefined ? defaultMode : params.mode;
      if ((mode !== 'read' && mode !== 'none' && mode !== 'full') || (mode === 'full' && !allowFull))
        throw new Error('Invalid or disallowed AskClaude mode');
      const isolated = params.isolated ?? defaultIsolated;
      const toolCalls = new Map<string, ToolCallState>();
      const start = Date.now();

      const onProgress = () => {
        const elapsed = ((Date.now() - start) / MS_PER_SECOND).toFixed(0);
        const summary = buildActionSummary(toolCalls, runtime.host.cwd());
        const status = summary ? `${elapsed}s. ${summary}` : `${elapsed}s. Working...`;
        onUpdate?.({
          content: [{ type: 'text', text: status }],
          details: {
            prompt: params.prompt,
            executionTime: Date.now() - start,
          },
        });
      };

      try {
        // oh-my-pi: always isolated. CustomToolContext lacks getSystemPrompt
        // and SessionEntry[] → Message[] conversion is non-trivial.
        // Context is always undefined. isolated param still controls persistSession.
        const systemPromptStr = runtime.cachedSystemPrompt.join('\n\n');
        const result = await promptAndWait(runtime, params.prompt, mode, toolCalls, signal, {
          systemPrompt: systemPromptStr,
          appendSkills: askConf?.appendSkills,
          model: params.model,
          thinking: params.thinking,
          isolated,
          context: undefined,
          onProgress: onUpdate ? onProgress : undefined,
        });
        try {
          onUpdate?.({ content: [{ type: 'text', text: '' }], details: {} });
        } catch (error) {
          runtime.logger.debug('askClaude: progress reset failed', error);
        }
        const executionTime = Date.now() - start;
        const actions = buildActionSummary(toolCalls, runtime.host.cwd());

        const text = actions ? `${result.responseText}\n\n[Claude Code actions: ${actions}]` : result.responseText;
        return {
          content: [{ type: 'text' as const, text }],
          details: {
            prompt: params.prompt,
            executionTime,
            actions,
          },
        };
      } catch (err) {
        if (err instanceof AskClaudeCancelled) return cancelled();
        runtime.logger.debug(
          `askClaude error: mode=${mode}, model=${params.model ?? 'default'}, isolated=${isolated}, elapsed=${((Date.now() - start) / MS_PER_SECOND).toFixed(1)}s, error=`,
          err,
        );
        const msg = errorMessage(err);
        return {
          content: [{ type: 'text' as const, text: `Error: ${msg}` }],
          details: {
            prompt: params.prompt,
            executionTime: Date.now() - start,
            error: true,
          },
        };
      }
    },
  });
}
