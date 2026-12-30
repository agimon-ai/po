import { definePromptTemplate } from '@agimon-ai/po-config/inputTemplate';
import type {
  PoCodemodeFilesService,
  PoCodemodeNamespaceAccess,
  PoCodemodeRegistration,
  PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService, PoHeadlessTool, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { FileError } from '@agimon-ai/po-core/platform';
import { EMPTY_PACKAGE_RESOURCE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { Check, Errors } from 'typebox/value';

import { FILE_FAILURES } from '../../constants/fileFailures';
import { createArgumentWarningReporter, stripUnknownReadKeys, trimTrailingUndefinedArgs } from '../argumentRecovery';
import type { ArgumentWarningInput } from '../argumentRecovery/type';
import { createWorkspaceEngine, inspectObjectSchema } from '../workspaceEngine';
export { filesDeclarations, formatTypeBoxObjectMembers } from '../workspaceEngine';
const renderMembers = definePromptTemplate('In exec: {{ members }}.', ['members'] as const);

/** Reads stay read-only; write and edit change the file named by `path`. */
const FILES_ACCESS: PoCodemodeNamespaceAccess = {
  caller: 'any',
  childScope: 'honors-run-child',
  effect: 'read',
  members: {
    read: { effect: 'read', forkReadonly: true },
    grep: { effect: 'read', forkReadonly: true },
    find: { effect: 'read', forkReadonly: true },
    ls: { effect: 'read', forkReadonly: true },
    write: { effect: 'write', outputs: [{ key: 'path' }] },
    edit: { effect: 'write', outputs: [{ key: 'path' }] },
  },
};

function invalidFilesArgs(message: string): Error {
  return Object.assign(new Error(message), { code: 'member/invalid_args', ran: false });
}

export interface FilesNamespaceCommittedReport {
  readonly path: string;
  readonly action: 'update';
  readonly producer: string;
  readonly mutationKey: string;
}

export function createFilesNamespace(
  registry: PoCodemodeService,
  host: PoHeadlessHostService,
  cleanups: (() => void)[],
  resources: PoPackageResource = EMPTY_PACKAGE_RESOURCE,
  onCommitted?: (report: FilesNamespaceCommittedReport) => void | Promise<void>,
  descriptors = createWorkspaceEngine(),
): PoCodemodeFilesService & { isolate(ready: boolean): void } {
  const members = new Map<string, { source: string; tool: PoHeadlessTool; promptGuideline?: string }>();
  let registration: PoCodemodeRegistration | undefined;
  let restriction: PoCodemodeRegistration | undefined;
  let guide: PoCodemodeRegistration | undefined;
  let ready = false;
  const eligible = (source: string, name: string) =>
    ready && host.isSourceActive(source) && host.allowsToolCapability('exec') && host.allowsToolCapability(name);
  let published: PoHeadlessTool[] = [];
  function refresh() {
    const active = [...members].filter(([name, { source }]) => eligible(source, name));
    // Registering restrictions can itself cause selection to be applied again.
    if (published.length === active.length && active.every(([, member], i) => published[i] === member.tool)) return;
    published = active.map(([, member]) => member.tool);
    registration?.dispose();
    registration = undefined;
    restriction?.dispose();
    restriction = undefined;
    if (!active.length) {
      guide?.dispose();
      guide = undefined;
      return;
    }
    const catalog = renderMembers({
      members: active
        .map(([name]) => `files.${name}`)
        .sort()
        .join(', '),
    });
    registration = registry.register('@agimon-ai/po-codemode', {
      name: 'files',
      get childTools() {
        return active.flatMap(([name, member]) =>
          !member.tool.mainAgentOnly &&
          !(FILES_ACCESS.members?.[name]?.forkReadonly && member.tool.effect && member.tool.effect !== 'read') &&
          members.get(name) === member &&
          eligible(member.source, name)
            ? [name]
            : [],
        );
      },
      portable: true,
      access: FILES_ACCESS,
      safeParseArgs(member, args) {
        if (member !== 'edit' && member !== 'read') return { success: true, args };
        const raw = args[0];
        if (member === 'read' && typeof raw === 'string' && raw && args.length === 1)
          return { success: true, args: [{ path: raw }], warnings: ['wrapped the path. Use files.read({ path }).'] };
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || args.slice(1).some((value) => value !== undefined))
          return { success: false, hint: 'Pass one options object with a path, not positional parameters.' };
        const input: Record<string, unknown> = { ...raw };
        if (typeof input.path !== 'string' || !input.path)
          return { success: false, hint: 'Set path to a nonempty file path.' };
        if (member === 'read') {
          if ('start' in input || 'end' in input)
            return { success: false, hint: 'Use offset (1-based) and limit (line count), not start/end.' };
          for (const key of ['offset', 'limit']) {
            const value = input[key];
            if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1))
              return { success: false, hint: `${key} must be a positive integer. Lines start at 1.` };
          }
          return { success: true, args };
        }
        if (Object.keys(input).some((key) => !['path', 'hash', 'edits'].includes(key)))
          return {
            success: false,
            hint: 'Only path, hash and edits are supported. Remove unsupported options before editing.',
          };
        if (typeof input.hash !== 'string' || !input.hash)
          return {
            success: false,
            hint: 'Read the file and copy the @file hash and line anchors from that same snapshot.',
          };
        const warnings: string[] = [];
        if (args.length > 1) warnings.push('ignored trailing undefined arguments. Pass one options object.');
        const edits = Array.isArray(input.edits) ? input.edits : [input.edits];
        if (!edits.length) return { success: false, hint: 'Provide at least one edit with from and to anchors.' };
        for (const edit of edits) {
          if (
            !edit ||
            typeof edit !== 'object' ||
            Array.isArray(edit) ||
            typeof edit.from !== 'string' ||
            typeof edit.to !== 'string' ||
            !edit.from ||
            !edit.to
          )
            return { success: false, hint: 'Each edit needs from and to line anchors from files.read, e.g. 5#abc.' };
          if (
            Object.keys(edit).some((key) => !['from', 'to', 'content'].includes(key)) ||
            (edit.content != null && typeof edit.content !== 'string')
          )
            return {
              success: false,
              hint: 'Use only from, to and content. Supply replacement text as content; omission deletes the range.',
            };
        }
        if (!Array.isArray(input.edits)) warnings.push('wrapped one edit. Use edits: [{ from, to, content }].');
        return { success: true, args: [{ ...input, edits }], warnings };
      },
      summary: 'Workspace file operations with hashline anchors.',
      promptPriority: 10,
      memberGuidance: active.flatMap(([member, { source, promptGuideline }]) => [
        { source, member, text: catalog },
        ...(member === 'read'
          ? [
              {
                source,
                member,
                text: 'files.read({ path, offset, limit }) returns an object, not a string. Use result.content[0]?.text for text. offset is 1-based; limit counts lines.',
              },
            ]
          : []),
        ...(promptGuideline ? [{ source, member, text: promptGuideline }] : []),
      ]),
      declarations: descriptors.filesDeclarations(
        active.map(([name]) => name),
        new Map(active.map(([name, { tool }]) => [name, tool.parameters])),
      ),
      approval: Object.fromEntries(
        active.flatMap(([name, { tool }]) => (tool.approval ? [[name, tool.approval]] : [])),
      ),
      bind(run) {
        if (run.sessionId !== host.context.sessionId) throw new Error('Files belong to another session.');
        const reporter = createArgumentWarningReporter((message) => run.note?.(message));
        const forkReadonly = run.caller === 'fork-readonly';
        const allowsFork = (name: string, tool: PoHeadlessTool) =>
          FILES_ACCESS.members?.[name]?.forkReadonly === true &&
          !tool.mainAgentOnly &&
          !tool.approval &&
          (tool.effect === undefined || tool.effect === 'read');
        return Object.fromEntries(
          active
            .filter(([name, member]) => !forkReadonly || allowsFork(name, member.tool))
            .map(([name, member]) => [
              name,
              async (...rawArgs: unknown[]) => {
                const { source, tool } = member;
                const assertAvailable = () => {
                  if (
                    members.get(name) !== member ||
                    run.child?.allows?.(name) === false ||
                    !eligible(source, name) ||
                    (run.callerToolNames && !run.callerToolNames.includes(name)) ||
                    (forkReadonly && !allowsFork(name, tool)) ||
                    (tool.mainAgentOnly && run.caller !== 'main')
                  )
                    throw new Error(`files.${name} unavailable.`);
                };
                assertAvailable();
                const isMutating = name === 'edit' || name === 'write';
                const schemaInfo = inspectObjectSchema(tool.parameters);
                const canonicalInput = descriptors.inputSignature(name, tool.parameters);
                const signature = `files.${name}({ ${canonicalInput} })`;
                const pendingWarnings: ArgumentWarningInput[] = [];

                let rawInput: unknown;
                if (isMutating) {
                  if (rawArgs.length !== 1) {
                    throw invalidFilesArgs(`Invalid files.${name} arguments: expected one input object.`);
                  }
                  rawInput = rawArgs[0];
                } else {
                  const { args, trimmed } = trimTrailingUndefinedArgs(rawArgs, 1);
                  if (args.length > 1) {
                    throw invalidFilesArgs(`Invalid files.${name} arguments: expected one input object.`);
                  }
                  if (trimmed > 0) {
                    pendingWarnings.push({
                      member: `files.${name}`,
                      detail: `ignored ${trimmed} trailing undefined argument${trimmed === 1 ? '' : 's'}`,
                      signature,
                    });
                  }
                  if (args.length === 0 || args[0] === undefined) {
                    if (schemaInfo && schemaInfo.required.size === 0) {
                      rawInput = {};
                      pendingWarnings.push({
                        member: `files.${name}`,
                        detail: 'called without an options object (applied {})',
                        signature,
                      });
                    } else {
                      throw invalidFilesArgs(`Invalid files.${name} arguments: expected one input object.`);
                    }
                  } else {
                    rawInput = args[0];
                  }
                }

                let input: unknown = rawInput;
                if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
                  let record: Record<string, unknown> = { ...(rawInput as Record<string, unknown>) };
                  if (name === 'read' && ('start' in record || 'end' in record)) {
                    throw invalidFilesArgs(
                      'Invalid files.read range: use offset (1-based) and limit (line count), not start/end.',
                    );
                  }
                  if (
                    name === 'find' &&
                    (!Object.prototype.hasOwnProperty.call(record, 'pattern') || record.pattern === undefined)
                  ) {
                    record.pattern = '**/*';
                    pendingWarnings.push({
                      member: 'files.find',
                      detail: 'requires "pattern" (defaulted to "**/*")',
                      signature,
                    });
                  }
                  if (schemaInfo) {
                    const allowedKeys = new Set(Object.keys(schemaInfo.properties));
                    if (isMutating) {
                      const unknownKeys = Object.keys(record).filter((key) => !allowedKeys.has(key));
                      if (unknownKeys.length > 0) {
                        throw invalidFilesArgs(
                          `Invalid files.${name} arguments: unsupported field${unknownKeys.length === 1 ? '' : 's'} (${unknownKeys.join(', ')}). Accepted fields: ${[...allowedKeys].join(', ')}.`,
                        );
                      }
                    } else {
                      const stripped = stripUnknownReadKeys(record, allowedKeys);
                      if (!stripped.ok) throw invalidFilesArgs(stripped.reason);
                      record = stripped.record;
                      if (stripped.ignoredKeys.length > 0) {
                        const listed = stripped.ignoredKeys.slice(0, 5).join(', ');
                        const more =
                          stripped.ignoredKeys.length > 5 ? ` (+${stripped.ignoredKeys.length - 5} more)` : '';
                        pendingWarnings.push({
                          member: `files.${name}`,
                          detail: `ignored unrecognized field${stripped.ignoredKeys.length === 1 ? '' : 's'} (${listed}${more})`,
                          signature,
                        });
                      }
                    }
                  }
                  input = record;
                }

                if (!Check(tool.parameters, input)) {
                  const [first] = Errors(tool.parameters, input);
                  const detail = first ? ` at ${first.instancePath || '/'}: ${first.message}` : '';
                  throw invalidFilesArgs(`Invalid files.${name} arguments${detail}.`);
                }
                const start = Date.now();
                const call = { name: `files.${name}`, tool: name, args: input as Record<string, unknown> };
                const signal = run.signal;
                signal.throwIfAborted();
                for (const warning of pendingWarnings) reporter.warn(warning);
                // The session owner view forwards dispatchHook. Nested file mutations bypass
                // the harness, so bracket only admitted calls, not the outer exec or reads.
                const dispatch =
                  (name === 'edit' || name === 'write') &&
                  'dispatchHook' in host &&
                  typeof host.dispatchHook === 'function'
                    ? host.dispatchHook.bind(host)
                    : undefined;
                const toolCallId = dispatch ? crypto.randomUUID() : (run.toolCallId ?? call.name);
                const event = { toolCallId, toolName: name, parentToolCallId: run.toolCallId };
                let result: PoHeadlessToolResult | undefined;
                try {
                  if (dispatch) {
                    await dispatch('tool_execution_start', {
                      ...event,
                      type: 'tool_execution_start',
                      args: { path: call.args.path },
                    });
                    signal.throwIfAborted();
                  }
                  if (run.child?.verify && !(await run.child.verify(name)))
                    throw new Error('Parent permission revoked for files.' + name);
                  assertAvailable();
                  result = await tool.execute(
                    toolCallId,
                    input,
                    signal,
                    undefined,
                    codemodeToolContext(
                      run.child
                        ? {
                            ...host.context,
                            caller: 'child',
                            ...(forkReadonly ? { forkReadonly: true } : {}),
                            cwd: run.child.cwd,
                            environment: run.child.environment,
                          }
                        : host.context,
                    ),
                  );
                } catch (error) {
                  run.record?.({ ...call, ms: Date.now() - start, ok: false });
                  if (error instanceof FileError && error.code === 'not_found') {
                    const hint = 'lookupHint' in error && typeof error.lookupHint === 'string' ? error.lookupHint : '';
                    run.note?.('files.' + name + ': path not found.' + hint);
                  } else if (error instanceof FileError && error.code === 'permission_denied')
                    run.note?.('files.' + name + ': access denied.');
                  throw error;
                } finally {
                  if (dispatch) {
                    try {
                      await dispatch('tool_execution_end', {
                        ...event,
                        type: 'tool_execution_end',
                        result,
                        isError: !result || !!result.isError,
                      });
                    } catch {
                      // A committed mutation must not look retryable when the host tears down.
                      run.note?.(
                        `Could not deliver the files.${name} completion event. Check file history before retrying.`,
                      );
                    }
                  }
                }
                if (result.isError) {
                  run.record?.({ ...call, ms: Date.now() - start, ok: false });
                  const details = result.details as { failure?: { kind?: unknown; reason?: unknown } } | undefined;
                  const failure = details?.failure;
                  const { kind, reason, message, code } =
                    FILE_FAILURES.find((entry) => entry.kind === failure?.kind && entry.reason === failure.reason) ??
                    FILE_FAILURES.find((entry) => entry.reason === 'file_error')!;
                  throw Object.assign(new Error(message), { code, failure: { kind, reason } });
                }
                run.record?.({ ...call, ms: Date.now() - start, ok: true, result });
                if (!dispatch && onCommitted && (name === 'write' || name === 'edit')) {
                  const isNoop = result.content.some(
                    (c) => c.type === 'text' && c.text.startsWith('No changes needed'),
                  );
                  if (!isNoop && typeof call.args.path === 'string' && call.args.path.length > 0) {
                    try {
                      await onCommitted({
                        path: call.args.path,
                        action: 'update',
                        producer: `po-codemode:files.${name}`,
                        mutationKey: toolCallId,
                      });
                    } catch {
                      // Audit failures must never fail a committed file mutation.
                    }
                  }
                }
                for (const block of result.content)
                  if (block.type === 'image') {
                    const emitted = run.emitImage?.(block);
                    if (emitted && !emitted.emitted) run.note?.(emitted.warning);
                  }
                return JSON.parse(
                  JSON.stringify({
                    content: result.content.filter((c) => c.type !== 'image'),
                    details: result.details,
                  }),
                );
              },
            ]),
        );
      },
    });
    const file = 'src/prompts/codemode-how-to-files/SKILL.md';
    guide ??= host.registerResource({
      name: 'codemode-how-to-files',
      description: 'Use files in exec for hashline reads, searches and edits.',
      kind: 'skill',
      pinned: true,
      relations: [{ kind: 'references', skill: 'help-how-to-tool', evidence: 'declared', conditional: true }],
      path: resources.path(import.meta.url, file),
      read: () => resources.read(import.meta.url, file),
    });
    restriction = host.registerToolRestriction({
      excludedTools: active.map(([name]) => name),
      reason: 'superseded',
      localOnly: true,
    });
  }
  cleanups.push(() => {
    ready = false;
    members.clear();
    restriction?.dispose();
    guide?.dispose();
    registration?.dispose();
  }, host.subscribeSelection(refresh));
  return {
    isolate(value) {
      ready = value;
      refresh();
    },
    register(source, tool, promptGuideline) {
      const { name } = tool;
      if (!descriptors.hasMember(name) || members.has(name)) throw new Error(`Invalid or duplicate files.${name}`);
      const member = { source, tool, promptGuideline };
      members.set(name, member);
      refresh();
      return {
        dispose() {
          if (members.get(name) === member) {
            members.delete(name);
            refresh();
          }
        },
      };
    },
  };
}
