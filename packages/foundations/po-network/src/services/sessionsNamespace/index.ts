import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { COORDINATOR_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { ExecutionProbeSchema } from '@agimon-ai/po-core/sharedModels';
import { codemodeToolContext } from '@agimon-ai/po-core/toolOutput';
import { Check } from 'typebox/value';

import {
  createSetDecisionBoundaryTool,
  createStartSessionTool,
  parseSetDecisionBoundaryInput,
  parseStartSessionInput,
  SET_DECISION_BOUNDARY_TOOL_NAME,
  START_SESSION_TOOL_NAME,
} from '../coordinatorSessions';
import type { SessionOperations, SessionsNamespaceOptions } from './type';

export { PO_SESSION_OPERATIONS_CONTRACT, PO_SESSION_OPERATIONS_SERVICE } from './type';
export type {
  OutboundPendingItem,
  OutboundPendingPage,
  PendingQuery,
  SessionMessageRequest,
  SessionOperations,
  SessionOperationsDeclarations,
  SessionsNamespaceOptions,
} from './type';

/** Shared `list()` declaration formatter so `network.list()` and `sessions.list()` stay identical. */
export function formatListDeclaration(operations: SessionOperations): string {
  const row = operations.declarations?.listRow;
  return row ? `list(): Promise<(${row})[]>;` : 'list(): Promise<{ sessionId: string; name?: string }[]>;';
}

export const detach = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

export function fields(raw: unknown, keys: string[]): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected an object.');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => !keys.includes(key))) throw new Error('Unknown operation field.');
  const parsed: Record<string, string> = {};
  for (const key of keys) {
    const value = input[key];
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be non-empty text.`);
    parsed[key] = value.trim();
  }
  return parsed;
}

// oxlint-disable-next-line no-control-regex -- Status lines are one display line; control bytes become spaces.
const STATUS_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu;

function parseSetStatusInput(raw: unknown): { text?: string; busy?: boolean } | undefined {
  if (raw === null) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Expected an object or null to clear status.');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== 'text' && key !== 'busy')) throw new Error('Unknown operation field.');
  if (input.text !== undefined && typeof input.text !== 'string') throw new Error('text must be a string.');
  if (input.busy !== undefined && typeof input.busy !== 'boolean') throw new Error('busy must be a boolean.');
  const text = input.text?.replace(STATUS_CONTROL_CHARACTERS, ' ').trim() || undefined;
  const busy = input.busy === true ? true : undefined;
  if (text === undefined && busy === undefined)
    throw new Error('Set busy: true, non-empty text, or pass null to clear.');
  return {
    ...(text === undefined ? {} : { text }),
    ...(busy === undefined ? {} : { busy }),
  };
}

const POSITION_SUMMARY_DECLARATION =
  "interface PositionSummary { id: string; title: string; workspaceId: string; role: 'lead' | 'member'; responsibility?: string; reportsTo?: string; lineSuspended?: true; filled: boolean }\n";

const CLOSE_DECLARATION =
  '/** Close an idle child session you started, once its work is finished. It is kept dormant, not deleted, but you cannot message, read or wake it again; only the person can reopen it. Throws if it is not your child or not live. closed:false means it still owes its report, has live children, or is busy. */\n  close(input: { sessionId: string }): Promise<{ sessionId: string; closed: boolean; reason?: "awaiting-report" | "has-children" | "busy" }>;';

export function createSessionsNamespace(options: SessionsNamespaceOptions): PoCodemodeNamespace {
  const canStart =
    options.provenance?.() === COORDINATOR_SESSION_PROVENANCE && options.coordination?.()?.startSession !== undefined;
  const canProbe = canStart && !!options.remoteExecution?.()?.readiness;
  const canSetStatus = options.publishStatus !== undefined;
  return {
    name: 'sessions',
    access: {
      caller: 'main',
      effect: 'write',
      members: {
        list: { effect: 'read' },
        ...(canProbe ? { machines: { effect: 'read' as const } } : {}),
        read: { effect: 'read' },
        ...(options.operations.close ? { close: { effect: 'write' as const } } : {}),
        setStatus: { effect: 'session' },
        ...options.positions?.access,
      },
    },
    ...(options.positions ? { approval: options.positions.approval } : {}),
    guide: 'codemode-how-to-session',
    summary:
      'List related sessions and start briefed work as a coordinator. Message them with network. Close an idle child you started when its work is finished. No delete.',
    portable: true,
    declarations: `${options.positions ? POSITION_SUMMARY_DECLARATION : ''}declare const sessions: {
  ${options.positions?.declarations ?? ''}
  ${formatListDeclaration(options.operations)}
  ${canProbe ? '/** Advisory only. Never grants admission. */ machines(input: {workspaceId: string; placement: {mode: "auto"} | {mode:"host";target:{networkId:string;hostId:string}}} & ({kind:"session"; name:string;brief:string} | {kind:"workflow"; definition:{source:string;key:string}; revision:string;job?:string} | {kind:"child"; prompt:string;delegationId:string;parentGeneration:number})): Promise<{target:{networkId:string;hostId:string;workspaceId:string};generation:number;observedAt:number;expiresAt:number;state:"ready"|"busy"|"incompatible"|"unavailable";capabilities:string[]}[]>;' : ''}
  ${canSetStatus ? "/** Set or clear this session's advisory busy flag and short activity line (max 160 chars, expires after 4 hours). Pass null to clear. */\n  setStatus(input: { text?: string; busy?: boolean } | null): Promise<{ status: { text?: string; busy?: true; expiresAt: string } | null; persisted: boolean }>;" : ''}
  ${canStart ? '/** goal: the session keeps the brief as its goal (true) or read it as one prompt (false). A brief holds at most 4,000 characters. Defaults to local. For host or auto supply a unique attemptId; retry only with identical input. */\n  start(input: { name: string; brief: string; workspaceId?: string; placement?: { mode: "local" } | { mode: "auto" } | { mode: "host"; target: {networkId: string; hostId: string} }; attemptId?: string }): Promise<{ sessionId: string; promptError?: string; goal?: boolean }>;' : ''}
  /** Incumbent coordinators only: publish or clear your own workspace seat's plain-text decision boundary (max 2,000 chars). */
  setDecisionBoundary(input: { decisionBoundary: string | null; expectedRevision?: number }): Promise<{ workspaceId: string; decisionBoundary: string | null; decisionBoundaryRevision: number; decisionBoundaryAuthor?: { kind: 'owner' } | { kind: 'member'; sessionId: string } }>;
  ${options.operations.read ? `read(input: { sessionId: string }): Promise<${options.operations.declarations?.readResult ?? '{ status?: string; live?: boolean }'}>;` : ''}
  ${options.operations.close ? CLOSE_DECLARATION : ''}
};`,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Session namespace belongs to another session.');
      const lifetime = new AbortController();
      const signal = AbortSignal.any([run.signal, lifetime.signal]);
      run.onDispose(() => lifetime.abort(new Error('Session code-mode run is disposed.')));
      const check = () => {
        if (run.caller !== 'main') throw new Error('Session operations require the main agent.');
        signal.throwIfAborted();
        options.assertAvailable();
      };
      const methods: Record<string, unknown> = Object.create(null);
      methods.list = async () => {
        check();
        const result = await options.operations.list(signal);
        check();
        return detach(result);
      };
      if (options.operations.read)
        methods.read = async (raw: unknown) => {
          check();
          const { sessionId } = fields(raw, ['sessionId']);
          const result = await options.operations.read!(sessionId!, signal);
          check();
          return detach(result);
        };
      if (options.operations.close)
        methods.close = async (raw: unknown) => {
          check();
          const { sessionId } = fields(raw, ['sessionId']);
          const result = await options.operations.close!(sessionId!, signal);
          check();
          return detach(result);
        };
      if (canProbe)
        methods.machines = async (raw: unknown) => {
          check();
          if (!Check(ExecutionProbeSchema, raw) || raw.placement.mode === 'local')
            throw new Error('Expected a remote execution probe.');
          const remote = options.remoteExecution?.();
          if (!remote?.readiness || options.provenance?.() !== COORDINATOR_SESSION_PROVENANCE) return [];
          const rows = await remote.readiness(raw);
          check();
          return options.remoteExecution?.() === remote && options.provenance?.() === COORDINATOR_SESSION_PROVENANCE
            ? detach(rows)
            : [];
        };
      if (canSetStatus)
        methods.setStatus = async (raw: unknown) => {
          check();
          const parsed = parseSetStatusInput(raw);
          const result = await options.publishStatus!(parsed);
          check();
          options.observeStatusSet?.({
            busy: result.status?.busy === true,
            hasText: result.status?.text !== undefined,
            cleared: parsed === undefined,
          });
          return detach(result);
        };
      if (canStart)
        methods.start = async (raw: unknown) => {
          check();
          const input = parseStartSessionInput(raw);
          const startedAt = Date.now();
          try {
            const result = await createStartSessionTool(options).execute(
              run.toolCallId ?? '',
              input,
              signal,
              undefined,
              codemodeToolContext(undefined as never),
            );
            run.record?.({
              name: 'sessions.start',
              tool: START_SESSION_TOOL_NAME,
              args: input.placement ? { mode: input.placement.mode } : { ...input },
              ok: true,
              ms: Date.now() - startedAt,
              result,
            });
            return detach(result.details);
          } catch (error) {
            run.record?.({
              name: 'sessions.start',
              tool: START_SESSION_TOOL_NAME,
              args: input.placement ? { mode: input.placement.mode } : { ...input },
              ok: false,
              ms: Date.now() - startedAt,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error instanceof Error ? error : new Error(String(error), { cause: error });
          }
        };
      methods.setDecisionBoundary = async (raw: unknown) => {
        check();
        const input = parseSetDecisionBoundaryInput(raw);
        const startedAt = Date.now();
        try {
          const result = await createSetDecisionBoundaryTool(options).execute(
            run.toolCallId ?? '',
            input,
            signal,
            undefined,
            codemodeToolContext(undefined as never),
          );
          run.record?.({
            name: 'sessions.setDecisionBoundary',
            tool: SET_DECISION_BOUNDARY_TOOL_NAME,
            args: { ...input },
            ok: true,
            ms: Date.now() - startedAt,
            result,
          });
          return detach(result.details);
        } catch (error) {
          run.record?.({
            name: 'sessions.setDecisionBoundary',
            tool: SET_DECISION_BOUNDARY_TOOL_NAME,
            args: { ...input },
            ok: false,
            ms: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
      };
      if (options.positions)
        for (const [name, method] of Object.entries(
          options.positions.bind({ approved: run.approvedCall !== undefined, check }),
        ))
          methods[name] = async (...args: unknown[]) =>
            detach(await (method as (...input: unknown[]) => unknown)(...args));
      return methods;
    },
  };
}
