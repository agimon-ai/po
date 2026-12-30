import type { PoChildSessionHooks } from '@agimon-ai/po-core/childSession';
import type { PoHeadlessContent, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { PoEditPresence } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { AuditActorRef, AuditEntry, AuditTrailService } from '@agimon-ai/po-core/serverPlugin';
import { parseFileHeader } from '@agimon-ai/po-hashline';
import {
  computeFileTag,
  displayPath,
  resolveInputPath,
  resolveReadInputPath,
  type FileTagCrypto,
  type ResolveInputPathOptions,
} from '@agimon-ai/po-hashline/files';
import { Effect, Option, type Path } from 'effect';

import { PRESENCE_NOTE_GUIDANCE, PRESENCE_NOTE_TITLE } from '../../constants/editPresence';
import type { PresenceFiles } from '../../types/presenceFiles';
import { runFileEdit } from '../fileEditIo';
import type { PresenceAgent, PresenceContent, PresenceNote, PresenceToolCall } from './type';

function isEditTool(name: string): boolean {
  return name === 'edit' || name === 'write';
}
const MAX_GREP_FILES = 50;
const NOTICE_BUDGET_MS = 15;
const MAX_SEEN_NOTICES = 256;
const MAX_EDITORS_PER_FILE = 3;
const MAX_NOTE_LINES = 10;
const MINUTE_MS = 60_000;
const SHORT_ID_LENGTH = 8;
/** Pi's built-in grep prints match rows as `relative/path:line: text`. */
const PI_GREP_ROW = /^(.+?):(\d+): /u;

function stringArg(args: unknown, key: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function textOf(content: readonly PresenceContent[]): string {
  return content
    .map((part) => (part.type === 'text' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
    .join('\n');
}

async function grepFiles(
  path: Path.Path,
  call: PresenceToolCall<PresenceContent>,
  files: PresenceFiles,
  hostRuntime?: ResolveInputPathOptions,
): Promise<string[]> {
  const lines = textOf(call.content).split('\n');
  // po-grep groups rows under `@file <path relative to cwd>#<tag>` headers.
  const headers = lines.flatMap((line) => {
    const header = parseFileHeader(line);
    return header === undefined ? [] : [resolveInputPath(header.path, call.cwd, path, hostRuntime)];
  });
  if (headers.length > 0) return [...new Set(headers)].slice(0, MAX_GREP_FILES);
  // ponytail: Pi grep rows are parsed with a lazy `path:line: ` match, so a path containing `:<digits>: `
  // is misread. Upgrade path: ask Pi for structured match details.
  const rows = lines.flatMap((line) => {
    const match = PI_GREP_ROW.exec(line)?.[1];
    return match === undefined ? [] : [match];
  });
  if (rows.length === 0) return [];
  const searchPath = resolveInputPath(stringArg(call.args, 'path') ?? '.', call.cwd, path, hostRuntime);
  // A single-file search prints only the basename, so the searched path is the file.
  if (await files.isFile(searchPath)) return [searchPath];
  return [...new Set(rows.map((row) => path.resolve(searchPath, row)))].slice(0, MAX_GREP_FILES);
}

async function touchedFiles(
  path: Path.Path,
  call: PresenceToolCall<PresenceContent>,
  files: PresenceFiles,
  hostRuntime?: ResolveInputPathOptions,
): Promise<string[]> {
  if (['read', 'edit', 'write'].includes(call.toolName)) {
    const input = stringArg(call.args, 'path');
    return input === undefined
      ? []
      : [
          await resolveReadInputPath(input, call.cwd, path, {
            homeDirectory: hostRuntime?.homeDirectory,
            exists: async (candidate) => (await files.realpath(candidate)) !== undefined,
          }),
        ];
  }
  return call.toolName === 'grep' ? grepFiles(path, call, files, hostRuntime) : [];
}

function ago(elapsed: number): string {
  const minutes = Math.floor(elapsed / MINUTE_MS);
  return minutes < 1 ? 'under 1m ago' : `${minutes}m ago`;
}

function renderNote(lines: readonly string[]): string {
  const shown = lines.slice(0, MAX_NOTE_LINES);
  const more = lines.length - shown.length;
  return [PRESENCE_NOTE_TITLE, ...shown, ...(more > 0 ? [`- and ${more} more`] : []), PRESENCE_NOTE_GUIDANCE].join(
    '\n',
  );
}

function formatAuditActor(actor: AuditActorRef): string {
  switch (actor.kind) {
    case 'assistant':
      return actor.runId
        ? `${actor.agent ?? 'subagent'} (run ${actor.runId.slice(0, SHORT_ID_LENGTH)})`
        : `session ${actor.sessionId}`;
    case 'human':
      return `human ${actor.profileId}`;
    case 'system':
      return `system ${actor.service}`;
    case 'unknown':
      return 'unknown editor';
  }
}

function actorIdentityKey(actor: AuditActorRef): string {
  switch (actor.kind) {
    case 'assistant':
      return actor.runId ? `run:${actor.runId}` : `session:${actor.sessionId}`;
    case 'human':
      return `human:${actor.profileId}`;
    case 'system':
      return `system:${actor.service}`;
    case 'unknown':
      return 'unknown';
  }
}

/** Only one optional lookup per session may outlive the notice budget. Never cache access decisions. */
async function recentEditors(
  pendingNotices: WeakSet<AuditTrailService>,
  audit: AuditTrailService,
  path: string,
  onError?: (error: unknown) => void,
  invocation?: PoInvocation['Service'],
): Promise<readonly AuditEntry[]> {
  if (!audit.recent || pendingNotices.has(audit)) return [];
  const recent = audit.recent.bind(audit);
  pendingNotices.add(audit);
  const lookup = (async () => {
    try {
      const page = await recent({ kind: 'file', path });
      return page.entries;
    } catch (error) {
      // Preserve live presence without disclosing file paths in the session notice.
      onError?.(new Error('Recent editor history is unavailable.', { cause: error }));
      return [];
    } finally {
      pendingNotices.delete(audit);
    }
  })();
  return runFileEdit(
    invocation,
    Effect.promise(() => lookup).pipe(
      Effect.timeoutOption(NOTICE_BUDGET_MS),
      Effect.map((outcome) => (Option.isSome(outcome) ? outcome.value : [])),
    ),
  );
}

function groupHistoryEntries(entries: readonly AuditEntry[]): {
  readonly shown: readonly AuditEntry[];
  readonly remaining: number;
  readonly latestKey: string | undefined;
} {
  const byActor = new Map<string, AuditEntry>();
  for (const entry of entries) {
    const key = actorIdentityKey(entry.actor);
    if (!byActor.has(key)) byActor.set(key, entry);
  }
  const unique = [...byActor.values()];
  return {
    shown: unique.slice(0, MAX_EDITORS_PER_FILE),
    remaining: Math.max(0, unique.length - MAX_EDITORS_PER_FILE),
    latestKey: entries[0]?.entryId,
  };
}

/**
 * Notes live editors of the files a tool call touched, optionally adds compact
 * auditTrail hints only after successful edits (never reads or searches),
 * then records the caller's own successful edit.
 * Returns the content with one note appended, or undefined when there is nothing to add, so callers
 * never rewrite a result needlessly.
 */
export async function observePresence<TContent extends PresenceContent>(
  path: Path.Path,
  hostCrypto: FileTagCrypto,
  presence: PoEditPresence,
  agent: PresenceAgent,
  call: PresenceToolCall<TContent>,
  now: number | undefined,
  files: PresenceFiles,
  audit?: AuditTrailService,
  seenNotices?: Set<string>,
  onError?: (error: unknown) => void,
  hostRuntime?: ResolveInputPathOptions,
  pendingNotices = new WeakSet<AuditTrailService>(),
  invocation?: PoInvocation['Service'],
): Promise<(TContent | PresenceNote)[] | undefined> {
  const timestamp = now ?? Date.now();
  const recording = isEditTool(call.toolName) && !call.isError;
  const allowHistory = recording && audit !== undefined;
  const lines: string[] = [];
  for (const file of await touchedFiles(path, call, files, hostRuntime)) {
    const real = await files.realpath(file);
    if (real === undefined) continue;
    const shown = displayPath(file, call.cwd, path);
    const others = presence.touch(real, agent);
    let bytes: Uint8Array | undefined;
    if (others.length > 0) {
      bytes = await files.read(real);
      const current = bytes === undefined ? undefined : computeFileTag(bytes, hostCrypto);
      const liveShown = others.slice(0, MAX_EDITORS_PER_FILE);
      for (const entry of liveShown) {
        const state = entry.tag === current ? 'unchanged' : 'changed';
        lines.push(`- ${shown}: ${entry.agent.label()}, ${ago(timestamp - entry.at)}, file ${state} since their edit.`);
      }
      const extra = others.length - liveShown.length;
      if (extra > 0) lines.push(`- ${shown}: and ${extra} more active ${extra === 1 ? 'editor' : 'editors'}.`);
    }
    if (allowHistory && others.length === 0) {
      const grouped = groupHistoryEntries(await recentEditors(pendingNotices, audit, real, onError, invocation));
      if (grouped.shown.length > 0) {
        const dedupeKey = `${real}:${grouped.latestKey ?? ''}`;
        if (!seenNotices?.has(dedupeKey)) {
          if (seenNotices && seenNotices.size >= MAX_SEEN_NOTICES)
            seenNotices.delete(seenNotices.values().next().value!);
          seenNotices?.add(dedupeKey);
          const editors = grouped.shown.map((entry) => formatAuditActor(entry.actor));
          const suffix = grouped.remaining > 0 ? ` and ${grouped.remaining} more` : '';
          lines.push(`- ${shown}: recently edited by ${editors.join(', ')}${suffix} (via auditTrail).`);
        }
      }
    }
    if (recording) {
      bytes ??= await files.read(real);
      if (bytes !== undefined) presence.record(real, { agent, tag: computeFileTag(bytes, hostCrypto), at: timestamp });
    }
  }
  if (lines.length === 0) return undefined;
  return [...call.content, { type: 'text', text: renderNote(lines) }];
}

export interface SessionPresenceOptions {
  readonly path: Path.Path;
  readonly hostCrypto: FileTagCrypto;
  readonly hostRuntime?: ResolveInputPathOptions;
  /** The hub's workspace-scoped scope service. */
  readonly presence: PoEditPresence;
  readonly sessionId: string;
  readonly cwd: string;
  readonly workflowStep: boolean;
  readonly isLive: () => boolean;
  /** Team names for child runs. Undefined without a team layer. */
  readonly labelFor: (runId: string) => string | undefined;
  readonly onError?: (error: unknown) => void;
  /** The host's files, injected from the session file system. */
  readonly files: PresenceFiles;
  /** Optional audit trail resolver for conditional single-file history hints. */
  readonly audit?: () => AuditTrailService | undefined;
  readonly invocation?: PoInvocation['Service'];
}

export interface SessionPresence {
  readonly operationAfter: PoHeadlessHook<'operation_after'>;
  readonly childHooks: PoChildSessionHooks;
  dispose(): void;
}

/** Edit presence for one hub session and the in-process children it spawns. */
export function createSessionPresence(options: SessionPresenceOptions): SessionPresence {
  const pendingNotices = new WeakSet<AuditTrailService>();
  const { sessionId, presence } = options;
  const seenNotices = new Set<string>();
  const sessionAgent: PresenceAgent = {
    key: `session:${sessionId}`,
    label: () => `session ${sessionId}${options.workflowStep ? ' (workflow step)' : ''}`,
    contact: sessionId,
    isLive: options.isLive,
  };
  // Presence is advisory: a failure must never change the tool result it observes.
  const safely = async <T>(work: () => Promise<T | undefined>): Promise<T | undefined> => {
    try {
      return await work();
    } catch (error) {
      options.onError?.(error);
      return undefined;
    }
  };
  const operationAfter: PoHeadlessHook<'operation_after'> = {
    event: 'operation_after',
    async handle(event, execution) {
      if (execution.sessionId !== sessionId || event.outcome !== 'executed') return;
      const direct = event.operation.kind === 'tool';
      const name = event.operation.name;
      const fsWrite =
        event.operation.kind === 'codemode' &&
        ['fs.writeFile', 'fs.appendFile', 'fs.copyFile', 'fs.rename'].includes(name);
      const result = event.result;
      const fileCall =
        event.operation.kind === 'codemode' && ['files.read', 'files.write', 'files.edit', 'files.grep'].includes(name);
      if (!direct && !fsWrite && !fileCall) return;
      const text = result && typeof result === 'object' && 'text' in result ? result.text : result;
      const content =
        result && typeof result === 'object' && 'content' in result && Array.isArray(result.content)
          ? (result.content as PoHeadlessContent[])
          : name === 'files.grep' && typeof text === 'string'
            ? [{ type: 'text' as const, text }]
            : [];
      const toolName = fsWrite ? 'write' : fileCall ? name.slice('files.'.length) : name;
      const args = fsWrite ? { path: event.args[['fs.copyFile', 'fs.rename'].includes(name) ? 1 : 0] } : event.args[0];
      const next = await safely(() =>
        observePresence(
          options.path,
          options.hostCrypto,
          presence,
          sessionAgent,
          {
            toolName,
            args,
            content,
            isError: !!(result && typeof result === 'object' && 'isError' in result && result.isError),
            cwd: execution.cwd,
          },
          undefined,
          options.files,
          isEditTool(toolName) ? options.audit?.() : undefined,
          seenNotices,
          options.onError,
          options.hostRuntime,
          pendingNotices,
          options.invocation,
        ),
      );
      if (next === undefined) return undefined;
      return direct && result && typeof result === 'object'
        ? { result: { ...result, content: next } }
        : {
            notes: next
              .slice(content.length)
              .flatMap((part) => ('text' in part && typeof part.text === 'string' ? [part.text] : [])),
          };
    },
  };
  const childHooks: PoChildSessionHooks = {
    bind(scope) {
      const { runId, parentSessionId, agent } = scope.request;
      const child: PresenceAgent = {
        key: `run:${runId}`,
        label: () =>
          `${options.labelFor(runId) ?? `${agent} (run ${runId.slice(0, SHORT_ID_LENGTH)})`} (subagent of session ${parentSessionId})`,
        contact: parentSessionId,
        isLive: () => !scope.signal.aborted,
      };
      return {
        beforeTool: () => undefined,
        async afterTool(event) {
          const next = await safely(() =>
            observePresence(
              options.path,
              options.hostCrypto,
              presence,
              child,
              {
                toolName: event.toolName,
                args: event.args,
                content: event.content,
                isError: event.isError,
                cwd: scope.request.cwd || options.cwd,
              },
              undefined,
              options.files,
              isEditTool(event.toolName) ? options.audit?.() : undefined,
              seenNotices,
              options.onError,
              options.hostRuntime,
              pendingNotices,
              options.invocation,
            ),
          );
          return next === undefined ? undefined : { content: next };
        },
        dispose: async () => presence.forget(child.key),
      };
    },
  };
  return { operationAfter, childHooks, dispose: () => presence.forget(sessionAgent.key) };
}
