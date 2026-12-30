import { Value } from 'typebox/value';

import { ApprovalPendingError } from '../../../dataTypes/approvalGateErrors';
import { PO_APPROVAL_CONTRACT } from '../../../exports/approval';
import { PO_CODEMODE_CATALOG_CONTRACT, PO_CODEMODE_SERVICE } from '../../../exports/codemode';
import type { PoHeadlessToolResult } from '../../../exports/headless';
import type { PoMcpSkill, PoMcpUiResource } from '../../../exports/mcpFacet';
import { PO_REMOTE_ISOLATE_CONTRACT } from '../../../schemas/hostServiceContracts';
import { isOwnerSelected } from '../../../schemas/serverBundle';
import { gateApproval } from '../../../services/approvalGate';
import type {
  SessionMcpCapabilitySnapshot,
  SessionSkillDescriptor,
  SessionUiResourceDescriptor,
} from '../../../types/server/sessionToolSurface';
import { HeadlessHost } from './headlessHost';
import { type AppliedSessionTool, normalizeError } from './headlessSessionHostSupport';
import type { SessionServices } from './headlessSessionServices';
import type { HeadlessSessionState } from './headlessSessionState';

/** The remote MCP surface, recomposed after each coherent selection. */
export function createMcpSurfaceClosures(shared: HeadlessSessionState, services: SessionServices) {
  const { options, runtime, reportFailure } = shared;
  const { readMcpContext } = services;
  const scheduleMcpRefresh = (): void => {
    if (shared.mcpRefreshQueued || shared.disposed || !shared.headlessReady) return;
    shared.mcpRefreshQueued = true;
    queueMicrotask(() => {
      shared.mcpRefreshQueued = false;
      // A selection change in flight also recomposes MCP once it is ready again.
      if (shared.disposed || !shared.headlessReady || !shared.headlessHost?.status.ready) return;
      void prepareMcpSurface().catch((error: unknown) => reportFailure('MCP tool refresh failed', error));
    });
  };

  const prepareMcpSurface = async (prepareOptions?: { duringSelection?: boolean }): Promise<void> => {
    if (!shared.headlessHost) throw new Error('Headless capabilities are not installed.');
    const status = shared.headlessHost.status;
    // A newer selection owns the next refresh. Do not publish a superseded tool set.
    if (
      prepareOptions?.duringSelection &&
      status.error === undefined &&
      status.appliedRevision > 0 &&
      status.applyingRevision === status.appliedRevision &&
      status.requestedRevision > status.appliedRevision
    )
      return;
    const committingSelection =
      prepareOptions?.duringSelection === true &&
      status.error === undefined &&
      status.appliedRevision > 0 &&
      status.appliedRevision === status.requestedRevision &&
      status.applyingRevision === status.appliedRevision;
    if (!status.ready && !committingSelection) throw new Error('Headless capabilities are not installed.');
    if (shared.mcpServiceRoot === undefined) throw new Error('MCP session services are not installed.');
    shared.mcpSurfaceReady = false;
    shared.mcpLifecycle.abort();
    const lifecycle = new AbortController();
    shared.mcpLifecycle = lifecycle;
    const basePluginContext = {
      ...(options.platform.path ? { path: options.platform.path } : {}),
      execution: shared.headlessHost.context,
      selection: {
        read: () => shared.headlessHost!.context.selection,
        change: (change: Parameters<HeadlessHost['changeSelection']>[0]) =>
          shared.headlessHost!.changeSelection(change),
      },
      loadContext: () => readMcpContext(lifecycle.signal),
      signal: lifecycle.signal,
      refresh: scheduleMcpRefresh,
    };
    const surfaceActive = (): boolean => !shared.disposed && !lifecycle.signal.aborted;
    const nextTools = new Map<string, AppliedSessionTool>();
    const nextSkills = new Map<string, { descriptor: SessionSkillDescriptor; skill: PoMcpSkill }>();
    const nextUiResources = new Map<string, { descriptor: SessionUiResourceDescriptor; resource: PoMcpUiResource }>();
    const capabilities: SessionMcpCapabilitySnapshot['capabilities'][number][] = [];
    for (const loaded of options.mcpPlugins ?? []) {
      const selection = shared.headlessHost.context.selection;
      const source = loaded.declaration.packageName;
      const selected = loaded.declaration.owners.some((owner) => isOwnerSelected(owner, selection));
      const pluginContext = {
        ...basePluginContext,
        services: {
          get: <T>(name: string): T | undefined =>
            (shared.mcpServiceRoot?.lookup(name) as T | undefined) ??
            (shared.mcpServiceRoot?.resolvePackageHostCapability(source, name, surfaceActive) as T | undefined) ??
            shared.piHost?.getService<T>(name),
        },
      };
      const scope =
        typeof loaded.plugin.session === 'function'
          ? selected
            ? await loaded.plugin.session(pluginContext)
            : undefined
          : loaded.plugin.session;
      lifecycle.signal.throwIfAborted();
      if (!scope) continue;
      for (const { name, description } of scope.tools ?? [])
        capabilities.push({
          kind: 'tool',
          source,
          name,
          description,
          active: selected && shared.headlessHost.allowsTool(name, 'mcp'),
        });
      for (const { name, description, guides } of scope.skills ?? [])
        capabilities.push({
          kind: 'skill',
          source,
          name,
          description,
          active: selected,
          ...(guides ? { guides: [...guides] } : {}),
        });
      if (!selected) continue;
      const resources = scope.uiResources ?? [];
      for (const resource of resources) {
        const uri = new URL(resource.uri);
        if (
          uri.protocol !== 'ui:' ||
          !uri.hostname ||
          uri.username ||
          uri.password ||
          uri.search ||
          uri.hash ||
          uri.href !== resource.uri ||
          resource.mimeType !== 'text/html;profile=mcp-app'
        )
          throw new Error(`Invalid MCP UI resource '${resource.uri}'`);
        if (nextUiResources.has(resource.uri) && nextUiResources.get(resource.uri)!.resource !== resource)
          throw new Error(`Duplicate MCP UI resource '${resource.uri}'`);
        const descriptor: SessionUiResourceDescriptor = {
          uri: resource.uri,
          name: resource.name,
          mimeType: resource.mimeType,
          ...(resource.description === undefined ? {} : { description: resource.description }),
          ...(resource._meta === undefined ? {} : { _meta: resource._meta }),
        };
        nextUiResources.set(resource.uri, { descriptor, resource });
      }
      for (const tool of scope.tools ?? []) {
        if (nextTools.has(tool.name)) throw new Error(`Duplicate MCP tool '${tool.name}'`);
        const resourceUri = tool._meta?.ui?.resourceUri;
        if (resourceUri !== undefined && !resources.some((resource) => resource.uri === resourceUri))
          throw new Error(`MCP tool '${tool.name}' references a UI resource not owned by its plugin`);
        if (!shared.headlessHost!.allowsTool(tool.name, 'mcp')) continue;
        nextTools.set(tool.name, {
          descriptor: {
            name: tool.name,
            label: tool.label ?? tool.name,
            description: tool.description,
            parameters: tool.parameters,
            ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
            ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
            ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
          },
          rawTool: tool,
          execute: async (toolCallId, parameters, signal, onUpdate, execution, beforeExecute) => {
            const activeHost = shared.headlessHost!;
            if (!activeHost.status.ready) throw new Error('Headless capability preparation is not ready.');
            if (signal?.aborted)
              throw Object.assign(
                new Error(`Tool '${tool.name}' was cancelled. Nothing ran.`, { cause: signal.reason }),
                { name: 'AbortError' },
              );
            const resolvedExecution = execution ?? activeHost.context;
            const caller =
              activeHost.context.caller === 'child' || resolvedExecution.caller === 'child'
                ? 'child'
                : (resolvedExecution.caller ?? activeHost.context.caller);
            const trustedAssistant =
              tool.approval?.requirement === 'ask' && (await activeHost.context.isTrustedAssistantSession?.()) === true;
            const interaction =
              trustedAssistant || activeHost.context.interaction === 'unattended'
                ? 'unattended'
                : activeHost.context.sessionContext?.interaction;
            const runTool = async (args: typeof parameters): Promise<PoHeadlessToolResult> => {
              const gate = await gateApproval({
                policy: tool.approval,
                operation: { kind: 'tool', name: tool.name },
                input: args,
                arguments: args,
                sessionId: activeHost.context.sessionId,
                toolCallId,
                ...(caller === undefined ? {} : { caller }),
                ...(interaction === undefined ? {} : { interaction }),
                service: shared.mcpServiceRoot?.resolve(PO_APPROVAL_CONTRACT),
                ...(signal === undefined ? {} : { signal }),
              });
              if (gate.ok === false && gate.pending === true)
                throw new ApprovalPendingError({ approvalId: gate.approvalId, message: gate.reason });
              if (!gate.ok) throw new Error(gate.reason);
              await beforeExecute?.();
              signal?.throwIfAborted();
              return tool.execute(toolCallId, args, signal, onUpdate, {
                ...resolvedExecution,
                ...(caller === undefined ? {} : { caller }),
              });
            };
            let ran: Awaited<ReturnType<typeof activeHost.runOperation<PoHeadlessToolResult>>>;
            try {
              ran = await activeHost.runOperation(
                {
                  operation: { kind: 'tool', name: tool.name },
                  callId: toolCallId,
                  args: [parameters],
                  validateArgs: (args) => {
                    if (args.length !== 1 || !Value.Check(tool.parameters, args[0]))
                      throw new Error('Patched tool arguments do not match its parameter schema. Nothing ran.');
                  },
                  ...(caller === undefined ? {} : { caller }),
                  ...(interaction === undefined ? {} : { interaction }),
                },
                ([patched]) => runTool(patched as typeof parameters),
                signal,
              );
            } catch (error) {
              if (error instanceof ApprovalPendingError)
                return { content: [{ type: 'text', text: error.message }], details: { approvalId: error.approvalId } };
              throw normalizeError(error);
            }
            if (ran.status === 'blocked')
              throw Object.assign(
                new Error(
                  [
                    `[blocked] ${tool.name}${ran.code ? ` (${ran.code})` : ''}: ${ran.reason} Nothing ran.`,
                    ...ran.notes,
                  ].join('\n'),
                ),
                {
                  operation: { kind: 'tool', name: tool.name },
                  code: ran.code,
                  reason: ran.reason,
                  notes: ran.notes,
                  ran: false,
                  phase: 'before',
                  terminate: ran.terminate,
                },
              );
            const notes = ran.notes.map((text) => ({ type: 'text' as const, text }));
            if (ran.status === 'pending')
              return {
                content: [{ type: 'text', text: ran.reason }, ...notes],
                details: { approvalId: ran.approvalId },
              };
            if (ran.failure !== undefined)
              throw Object.assign(
                new Error(
                  [
                    `[failed review] ${tool.name}${ran.failureCode ? ` (${ran.failureCode})` : ''}: ${ran.failure} The call ran; its effects remain.`,
                    ...ran.notes,
                  ].join('\n'),
                ),
                {
                  operation: { kind: 'tool', name: tool.name },
                  code: ran.failureCode,
                  reason: ran.failure,
                  notes: ran.notes,
                  ran: true,
                  phase: 'after',
                  terminate: ran.terminate,
                },
              );
            return notes.length === 0 ? ran.value : { ...ran.value, content: [...ran.value.content, ...notes] };
          },
        });
      }
      for (const skill of scope.skills ?? []) {
        if ([...nextSkills.values()].some((candidate) => candidate.descriptor.name === skill.name))
          throw new Error(`Duplicate MCP skill '${skill.name}'`);
        const uri = `po://session/${encodeURIComponent(runtime.sessionId)}/mcp/skills/${encodeURIComponent(skill.name)}`;
        nextSkills.set(uri, {
          descriptor: { name: skill.name, description: skill.description, uri },
          skill,
        });
      }
    }
    const unavailable: NonNullable<SessionMcpCapabilitySnapshot['unavailable']>[number][] = [];
    const remoteIsolate = shared.mcpServiceRoot?.resolve(PO_REMOTE_ISOLATE_CONTRACT);
    const activeMcpSkillNames = new Set<string>();
    for (const entry of nextSkills.values()) {
      activeMcpSkillNames.add(entry.descriptor.name);
      for (const guide of entry.skill.guides ?? []) activeMcpSkillNames.add(guide);
    }
    for (const cap of shared.headlessHost.inspectCapabilities().capabilities) {
      if (!cap.active) continue;
      if (cap.kind === 'tool') {
        if (cap.name === 'exec_cancel') {
          unavailable.push({
            kind: 'tool',
            source: cap.source,
            name: cap.name,
            reason: 'Remote code mode runs in the foreground only; background exec cancellation is local-only.',
          });
          continue;
        }
        if (cap.name === 'run_script') {
          unavailable.push({
            kind: 'tool',
            source: cap.source,
            name: cap.name,
            reason: 'Saved scripts live in the local session folder; remote code mode runs inline exec only.',
          });
          continue;
        }
        if ((cap.name === 'exec' || cap.name === 'discover') && remoteIsolate === undefined) {
          unavailable.push({
            kind: 'tool',
            source: cap.source,
            name: cap.name,
            reason: 'This host does not provide a bounded QuickJS isolate for remote code mode.',
          });
          continue;
        }
        if (!nextTools.has(cap.name)) {
          unavailable.push({
            kind: 'tool',
            source: cap.source,
            name: cap.name,
            reason: 'Local-only tool with no remote MCP equivalent.',
          });
        }
      } else if (cap.kind === 'skill' && !activeMcpSkillNames.has(cap.name)) {
        unavailable.push({
          kind: 'skill',
          source: cap.source,
          name: cap.name,
          reason: 'Local-only skill with no remote MCP equivalent.',
        });
      }
    }
    if (shared.mcpServiceRoot && nextTools.has('exec') && remoteIsolate !== undefined) {
      for (const namespace of shared.mcpServiceRoot.resolve(PO_CODEMODE_CATALOG_CONTRACT)?.list() ?? []) {
        if (namespace.portable !== true) {
          unavailable.push({
            kind: 'namespace',
            source: PO_CODEMODE_SERVICE,
            name: namespace.name,
            reason: 'Code mode namespace requires local live objects and is not available in remote QuickJS.',
          });
        }
      }
    }
    shared.appliedMcpCapabilities = capabilities;
    shared.appliedMcpUnavailable = unavailable;
    shared.appliedMcpTools = nextTools;
    shared.appliedMcpSkills = nextSkills;
    shared.appliedMcpUiResources = nextUiResources;
    shared.mcpSurfaceRevision += 1;
    shared.mcpSurfaceReady = true;
  };

  return { scheduleMcpRefresh, prepareMcpSurface };
}

export type McpSurfaceClosures = ReturnType<typeof createMcpSurfaceClosures>;
