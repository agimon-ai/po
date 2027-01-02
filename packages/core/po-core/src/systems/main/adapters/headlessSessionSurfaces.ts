import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import { Deferred, Effect, Exit } from 'effect';
import { Value } from 'typebox/value';

import { poBoundaryFailure, runPoBoundaryPromise } from '../../../schemas/effectBoundary';
import { validationDetails } from '../../../schemas/protocol';
import { generationContext } from '../../../server/generationGate';
import { removeContextDetail } from '../../../services/contextDetailStore';
import { createToolContinuation } from '../../../services/toolContinuation';
import type { SessionToolSurface } from '../../../types/server/sessionToolSurface';
import type { HeadlessSessionHost } from '../types/headlessSessionHost';
import { createShutdownTiming } from './headlessSelectionTelemetry';
import {
  type JsonValue,
  EXTERNAL_OPERATION,
  REMOTE_TOOL_WAIT_MS,
  type AppliedSessionTool,
  isJsonValue,
  isJsonObject,
} from './headlessSessionHostSupport';
import { runBeforeDispose } from './headlessSessionLifecycle';
import type { PromptClosures } from './headlessSessionPrompt';
import type { SessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';

/** Session disposal and the tool and MCP surfaces it exposes. */
export function createSessionSurfaces(shared: HeadlessSessionState, prompt: PromptClosures, services: SessionServices) {
  const {
    options,
    runtime,
    chatgptLifecycle,
    backgroundWorkListeners,
    childSessionProvider,
    ephemeralForkService,
    unsubscribePresentation,
    unsubscribeEvents,
    releaseEnvironment,
    reportFailure,
  } = shared;
  const { beforeTool, afterTool } = prompt;
  const { emitFrame } = services;
  const timed = createShutdownTiming(options.telemetry, runtime.sessionId);
  let quiescing: Promise<void> | undefined;
  const stopPluginWork = async (failedMount: boolean): Promise<void> => {
    const wasReady = shared.headlessReady;
    shared.disposed = true;
    if (shared.preparation.phase !== 'ready') {
      shared.preparation.dispose();
      // The harness must still own storage while rejected readiness settles accepted input.
      await shared.preparation.drainFailedOpening();
    } else shared.preparation.dispose();
    shared.headlessReady = false;
    shared.admissionListeners.clear();
    shared.admissionLifecycle.abort();
    shared.mcpSurfaceReady = false;
    const failures: unknown[] = [];
    const attempt = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    // Failed mounts must fence selection and contribution removals synchronously. Normal
    // manager shutdown keeps the host alive to dispatch session_shutdown first.
    const closing = failedMount ? attempt(() => shared.headlessHost?.close()) : undefined;
    shared.mcpLifecycle.abort();
    chatgptLifecycle.abort();
    backgroundWorkListeners.clear();
    const detached = [attempt(() => shared.backgroundWorkBinding?.dispose())];
    if (failedMount) detached.push(attempt(unsubscribePresentation), attempt(unsubscribeEvents));
    await timed('before_dispose', async () => failures.push(...(await runBeforeDispose(shared))));
    await timed('background_work', () => Promise.all(detached));
    await attempt(() => timed('interrupt', () => runtime.interrupt()));
    await attempt(() => timed('switch_binding', () => shared.switchBinding.close()));
    if (wasReady && shared.headlessHost?.status.ready)
      await attempt(() => timed('shutdown_hooks', () => shared.headlessHost?.dispatchHook('session_shutdown', {})));
    await closing;
    // The caller that queued a tool update owns any rejection.
    await timed('tool_updates', () => shared.toolLine.catch(() => undefined));
    if (failures.length) throw new AggregateError(failures, 'Headless session quiescence failed');
  };
  const quiesce = (): Promise<void> => {
    if (quiescing) return quiescing;
    if (shared.disposePromise) return shared.disposePromise;
    // Publish the promise before abort listeners can re-enter shutdown.
    const start = Deferred.makeUnsafe<void>();
    quiescing = runPoBoundaryPromise(
      Deferred.await(start).pipe(
        Effect.andThen(Effect.tryPromise({ try: () => stopPluginWork(true), catch: poBoundaryFailure })),
      ),
    );
    Deferred.doneUnsafe(start, Exit.void);
    return quiescing;
  };
  const dispose: HeadlessSessionHost['dispose'] = (closeOptions): Promise<void> => {
    if (shared.disposePromise === undefined) shared.closeReason = closeOptions?.reason;
    // The session owns teardown even if the initiating request ends before session_shutdown.
    shared.disposePromise ??= generationContext.run(undefined, async () => {
      const failures: unknown[] = [];
      // A failed mount already reports quiescence errors through package teardown.
      if (quiescing) await quiescing.catch(() => undefined);
      else await stopPluginWork(false).catch((error: unknown) => failures.push(error));
      removeContextDetail(shared.platform, runtime.sessionId, options.environment);
      // Child lanes detach before their Harness closes; their children resume with it next time.
      try {
        await timed('child_sessions', () => childSessionProvider.close());
      } catch (error) {
        failures.push(error);
      }
      try {
        await timed('ephemeral_forks', () => ephemeralForkService.close());
      } catch (error) {
        failures.push(error);
      }
      // Native close seals late model/tool effects while their extension hosts still exist.
      try {
        await timed('runtime_dispose', () => runtime.dispose());
      } catch (error) {
        failures.push(error);
      }
      try {
        await timed('pi_host', () => shared.piHost?.shutdown());
      } catch (error) {
        failures.push(error);
      }
      try {
        await timed('host_close', () => shared.headlessHost?.close());
      } catch (error) {
        failures.push(error);
      }
      // Activity cleanup still needs its client to clear status during host close.
      shared.client?.dispose();
      if (!quiescing) {
        unsubscribePresentation();
        unsubscribeEvents();
      }
      // A retired host may still be referenced by a reader. Drop the session-owned surfaces after shutdown hooks.
      shared.listeners.clear();
      shared.selectionListeners.clear();
      shared.reportedToolErrors.clear();
      shared.appliedSessionTools.clear();
      shared.appliedDescriptions.clear();
      shared.appliedSkills.clear();
      shared.appliedMcpTools.clear();
      shared.appliedMcpSkills.clear();
      shared.appliedMcpUiResources.clear();
      shared.auxiliaryConversations?.clear();
      shared.appliedPackageTools = [];
      shared.appliedChildTools = [];
      shared.admittedTools = { packages: new Map(), pi: [] };
      releaseEnvironment();
      if (failures.length) throw new AggregateError(failures, 'Headless session shutdown failed');
    });
    return shared.disposePromise;
  };
  const stop = (): void => {
    void dispose().catch((error: unknown) => reportFailure('Headless session shutdown failed', error));
  };

  const invokeSurfaceTool = async (
    invocation: Parameters<SessionToolSurface['invokeTool']>[0],
    readRevision: () => number,
    readTools: () => Map<string, AppliedSessionTool>,
    ready: () => boolean,
    lifecycleSignal?: AbortSignal,
    waitMs?: number,
  ): Promise<import('../../../exports/headless').PoHeadlessToolResult> => {
    if (shared.disposed || !shared.headlessReady || !ready() || !shared.headlessHost?.status.ready)
      throw new Error('Headless capability preparation is not ready. Retry in a few seconds.');
    if (invocation.revision !== readRevision()) throw new Error('The session tool surface has changed');
    if (!isJsonObject(invocation.arguments)) throw new Error('Tool arguments must be a JSON object');
    const applied = readTools().get(invocation.name);
    if (applied === undefined) throw new Error(`Tool '${invocation.name}' is not active`);
    if (!Value.Check(applied.descriptor.parameters, invocation.arguments))
      throw new Error(
        `Invalid arguments for tool '${invocation.name}': ${validationDetails(applied.descriptor.parameters, invocation.arguments)}`,
      );
    const signals = [invocation.signal, lifecycleSignal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const admissionSignal = signals.length === 0 ? undefined : AbortSignal.any(signals);
    admissionSignal?.throwIfAborted();
    return runtime.runExternalOperation(
      async (operationSignal) => {
        // The runtime's abort() (the UI Abort control) reaches the tool through operationSignal.
        const signal = AbortSignal.any([...signals, operationSignal]);
        signal.throwIfAborted();
        await invocation.authorize?.();
        signal.throwIfAborted();
        if (shared.disposed || !shared.headlessReady || !ready() || !shared.headlessHost?.status.ready)
          throw new Error('Headless capability preparation is not ready. Retry in a few seconds.');
        if (invocation.revision !== readRevision() || readTools().get(invocation.name) !== applied)
          throw new Error(`Tool '${invocation.name}' is no longer active`);
        const toolCallId = `external-${crypto.randomUUID()}`;
        const before = await beforeTool(
          {
            toolCallId,
            toolName: invocation.name,
            args: invocation.arguments as Record<string, JsonValue>,
          },
          withAbortSignal(signal, BACKGROUND_CONTEXT),
        );
        if (before?.block !== undefined)
          return {
            content: [{ type: 'text', text: before.block.reason }],
            isError: true,
          };
        const args = before?.args ?? (invocation.arguments as Record<string, JsonValue>);
        if (!Value.Check(applied.descriptor.parameters, args))
          throw new Error(
            `A tool hook produced invalid arguments for '${invocation.name}': ${validationDetails(applied.descriptor.parameters, args)}`,
          );
        await invocation.authorize?.();
        signal.throwIfAborted();
        if (shared.disposed || !shared.headlessReady || !ready() || !shared.headlessHost?.status.ready)
          throw new Error('Headless capability preparation is not ready. Retry in a few seconds.');
        if (invocation.revision !== readRevision() || readTools().get(invocation.name) !== applied)
          throw new Error(`Tool '${invocation.name}' is no longer active`);
        const assertAvailable = (): void => {
          if (
            shared.disposed ||
            !shared.headlessReady ||
            !ready() ||
            !shared.headlessHost?.status.ready ||
            invocation.revision !== readRevision() ||
            readTools().get(invocation.name) !== applied
          )
            throw new Error(`Tool '${invocation.name}' is no longer active`);
        };
        const recheckBeforeExecute = async (): Promise<void> => {
          await invocation.authorize?.();
          signal.throwIfAborted();
          assertAvailable();
        };
        const startEvent = {
          type: 'tool_execution_start',
          runId: EXTERNAL_OPERATION,
          turnId: EXTERNAL_OPERATION,
          toolCallId,
          toolName: invocation.name,
          args,
        };
        emitFrame(startEvent);
        // External calls bypass the harness event stream. Deliver the same lifecycle
        // to package hooks as native tools, not just to presentation subscribers.
        await shared.headlessHost.dispatchHook('tool_execution_start', startEvent);
        await recheckBeforeExecute();
        let result;
        try {
          result = await applied.execute(
            toolCallId,
            args,
            signal,
            (partial) => {
              emitFrame({
                type: 'tool_execution_update',
                runId: EXTERNAL_OPERATION,
                turnId: EXTERNAL_OPERATION,
                toolCallId,
                toolName: invocation.name,
                partialResult: partial,
              });
              invocation.onUpdate?.(partial);
            },
            {
              ...shared.headlessHost.context,
              ...(invocation.mcpSkills === undefined ? {} : { mcpSkills: invocation.mcpSkills }),
              toolContinuation: createToolContinuation({
                toolName: invocation.name,
                parameters: applied.descriptor.parameters,
                beforeTool,
                afterTool,
                authorize: invocation.authorize,
                lifecycleSignal,
                assertAvailable,
              }),
            },
            recheckBeforeExecute,
          );
        } catch (error) {
          result = {
            content: [
              {
                type: 'text' as const,
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          };
        }
        // A caller-cancelled tool can still settle normally. Do not begin post hooks
        // for that cancelled operation or replace its already-settled result.
        const patch = signal.aborted
          ? undefined
          : await afterTool(
              {
                toolCallId,
                toolName: invocation.name,
                args,
                content: result.content,
                ...(isJsonValue(result.details) ? { details: result.details } : {}),
                isError: result.isError === true,
              },
              withAbortSignal(signal, BACKGROUND_CONTEXT),
            );
        const patched = {
          content: patch?.content ?? result.content,
          // A hook that rewrites a result must not leave the original payload available remotely.
          ...(patch?.content !== undefined || patch?.isError !== undefined || result.structuredContent === undefined
            ? {}
            : { structuredContent: result.structuredContent }),
          ...(patch?.content !== undefined ||
          patch?.isError !== undefined ||
          patch?.details !== undefined ||
          result._meta === undefined
            ? {}
            : { _meta: result._meta }),
          ...(patch?.details !== undefined
            ? { details: patch.details }
            : result.details === undefined
              ? {}
              : { details: result.details }),
          isError: patch?.isError ?? result.isError ?? false,
        };
        const endEvent = {
          type: 'tool_execution_end',
          runId: EXTERNAL_OPERATION,
          turnId: EXTERNAL_OPERATION,
          toolCallId,
          toolName: invocation.name,
          result: patched,
          isError: patched.isError,
          terminate: patch?.terminate ?? false,
        };
        emitFrame(endEvent);
        await shared.headlessHost.dispatchHook('tool_execution_end', endEvent);
        return patched;
      },
      { signal: admissionSignal, waitMs },
    );
  };

  const toolSurface: SessionToolSurface = {
    readSurface() {
      if (
        shared.disposed ||
        !shared.headlessReady ||
        !shared.toolSurfaceReady ||
        (!shared.headlessHost?.status.ready && !shared.readingSelectionDescriptions)
      )
        throw new Error('Headless capability preparation is not ready.');
      return {
        revision: shared.surfaceRevision,
        tools: [...shared.appliedSessionTools.values()].map((tool) => tool.descriptor),
        skills: [...shared.appliedSkills.values()].map((skill) => skill.descriptor),
      };
    },
    invokeTool: (invocation) =>
      invokeSurfaceTool(
        invocation,
        () => shared.surfaceRevision,
        () => shared.appliedSessionTools,
        () => shared.toolSurfaceReady,
      ),
    readSkill(revision, uri) {
      if (shared.disposed || !shared.headlessReady || !shared.toolSurfaceReady || !shared.headlessHost?.status.ready)
        throw new Error('Headless capability preparation is not ready.');
      if (revision !== shared.surfaceRevision) throw new Error('The session skill surface has changed');
      const skill = shared.appliedSkills.get(uri);
      if (skill === undefined) throw new Error('The session skill is not active');
      return skill.content;
    },
  };

  const mcpSurface: SessionToolSurface = {
    readSurface() {
      if (shared.disposed || !shared.headlessReady || !shared.mcpSurfaceReady || !shared.headlessHost?.status.ready)
        throw new Error('MCP capability preparation is not ready.');
      return {
        revision: shared.mcpSurfaceRevision,
        tools: [...shared.appliedMcpTools.values()].map((tool) => tool.descriptor),
        skills: [...shared.appliedMcpSkills.values()].map((skill) => skill.descriptor),
        uiResources: [...shared.appliedMcpUiResources.values()].map((resource) => resource.descriptor),
      };
    },
    invokeTool: (invocation) =>
      invokeSurfaceTool(
        invocation,
        () => shared.mcpSurfaceRevision,
        () => shared.appliedMcpTools,
        () => shared.mcpSurfaceReady,
        shared.mcpLifecycle.signal,
        REMOTE_TOOL_WAIT_MS,
      ),
    async readUiResource(revision, uri) {
      if (shared.disposed || !shared.headlessReady || !shared.mcpSurfaceReady || !shared.headlessHost?.status.ready)
        throw new Error('MCP capability preparation is not ready.');
      if (revision !== shared.mcpSurfaceRevision) throw new Error('The session MCP surface has changed');
      const resource = shared.appliedMcpUiResources.get(uri)?.resource;
      if (resource === undefined) throw new Error('The session MCP UI resource is not active');
      const text = await resource.read();
      if (shared.disposed || !shared.headlessReady || !shared.mcpSurfaceReady || !shared.headlessHost?.status.ready)
        throw new Error('MCP capability preparation is not ready.');
      if (revision !== shared.mcpSurfaceRevision || shared.appliedMcpUiResources.get(uri)?.resource !== resource)
        throw new Error('The session MCP surface has changed');
      return text;
    },
    async readSkill(revision, uri) {
      if (shared.disposed || !shared.headlessReady || !shared.mcpSurfaceReady || !shared.headlessHost?.status.ready)
        throw new Error('MCP capability preparation is not ready.');
      if (revision !== shared.mcpSurfaceRevision) throw new Error('The session MCP surface has changed');
      const skill = shared.appliedMcpSkills.get(uri)?.skill;
      if (skill === undefined) throw new Error('The session MCP skill is not active');
      const text = await skill.read(shared.headlessHost.context);
      if (shared.disposed || !shared.headlessReady || !shared.mcpSurfaceReady || !shared.headlessHost?.status.ready)
        throw new Error('MCP capability preparation is not ready.');
      if (revision !== shared.mcpSurfaceRevision || shared.appliedMcpSkills.get(uri)?.skill !== skill)
        throw new Error('The session MCP surface has changed');
      return text;
    },
  };

  return { quiesce, dispose, stop, invokeSurfaceTool, toolSurface, mcpSurface };
}

export type SessionSurfaces = ReturnType<typeof createSessionSurfaces>;
