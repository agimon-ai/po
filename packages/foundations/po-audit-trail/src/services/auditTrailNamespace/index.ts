import {
  PO_CODEMODE_CONTRACT,
  type PoCodemodeNamespace,
  type PoCodemodeRun,
  type PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import type {
  AuditActorRef,
  AuditEntry,
  AuditResourceInput,
  AuditResourceRef,
  AuditTrailService,
  PoServerScopeService,
  PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';

import { type AuditContactCallerContext, type AuditContactHint, resolveAuditContact } from '../contactResolver';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const AUDIT_TRAIL_PACKAGE = '@agimon-ai/po-audit-trail';
const DEFAULT_HISTORY_LIMIT = 10;
const MAX_HISTORY_LIMIT = 50;
const MAX_REF_LENGTH = 4096;

const RESOURCE_ALLOWED_KEYS = new Set(['kind', 'path', 'id', 'scope', 'space']);
const HISTORY_ALLOWED_KEYS = new Set(['resource', 'limit', 'cursor', 'includeLineage', 'includeContacts']);
const LATEST_ALLOWED_KEYS = new Set(['resource', 'excludeSelf']);
// Top-level resource fields are accepted as a shorthand for { resource }, so they are not reported as unexpected.
const HISTORY_INPUT_KEYS = new Set([...HISTORY_ALLOWED_KEYS, ...RESOURCE_ALLOWED_KEYS]);
const LATEST_INPUT_KEYS = new Set([...LATEST_ALLOWED_KEYS, ...RESOURCE_ALLOWED_KEYS]);

export interface AuditTrailEntryResult {
  readonly entryId: string;
  readonly resource: AuditResourceRef;
  readonly previousResource?: AuditResourceRef;
  readonly actor: AuditActorRef;
  readonly action: AuditEntry['action'];
  readonly producer: string;
  readonly occurredAt: number;
  readonly revisionRef?: string;
  readonly turnRef?: string;
  readonly contact?: AuditContactHint;
}

export interface AuditTrailHistoryResult {
  readonly entries: readonly AuditTrailEntryResult[];
  readonly cursor?: string;
  readonly degraded?: boolean;
}

export interface AuditTrailLatestResult {
  readonly entry?: AuditTrailEntryResult;
  readonly degraded?: boolean;
}

export interface AuditTrailNamespaceOptions {
  /** When set, bind refuses runs belonging to a different session ID. */
  readonly sessionId?: string;
  /** Optional availability guard checked before each query. */
  readonly assertAvailable?: () => void;
  /** Supplies live caller context (permissions, active team runs, communication endpoint) per run. */
  readonly getContactContext?: (run: PoCodemodeRun) => AuditContactCallerContext | undefined;
  /** Optional override for contact hint resolution (useful in focused tests). */
  readonly resolveContact?: (actor: AuditActorRef, context: AuditContactCallerContext) => AuditContactHint;
}

export const AUDIT_TRAIL_DECLARATIONS = `declare namespace AuditTrail {
  export type Action = 'create' | 'update' | 'delete' | 'move' | 'copy' | 'trash' | 'restore' | 'cancel';
  export interface ResourceRef {
    readonly kind: string;
    readonly scope: string;
    readonly id: string;
  }
  export interface ResourceInput {
    readonly kind: string;
    readonly path?: string;
    readonly id?: string;
    readonly scope?: string;
    readonly space?: string;
  }
  export type ActorRef =
    | {
        readonly kind: 'assistant';
        readonly sessionId: string;
        readonly parentSessionId?: string;
        readonly runId?: string;
        readonly agent?: string;
        readonly profileRef?: string;
        readonly trusted?: boolean;
      }
    | { readonly kind: 'human'; readonly profileId: string }
    | { readonly kind: 'system'; readonly service: string }
    | { readonly kind: 'unknown' };
  export type ContactChannel = 'self' | 'team.ask' | 'network.ask' | 'feedback.ask' | 'parent' | 'unavailable';
  export interface ContactHint {
    readonly channel: ContactChannel;
    readonly available: boolean;
    readonly target?: string;
    readonly reason: string;
    readonly guidance: string;
  }
  export interface Entry {
    readonly entryId: string;
    readonly resource: ResourceRef;
    readonly previousResource?: ResourceRef;
    readonly actor: ActorRef;
    readonly action: Action;
    readonly producer: string;
    readonly occurredAt: number;
    readonly revisionRef?: string;
    readonly turnRef?: string;
    readonly contact?: ContactHint;
  }
  export interface HistoryInput {
    readonly resource: ResourceInput;
    readonly limit?: number;
    readonly cursor?: string;
    readonly includeLineage?: boolean;
    readonly includeContacts?: boolean;
  }
  export interface HistoryResult {
    readonly entries: readonly Entry[];
    readonly cursor?: string;
    readonly degraded?: boolean;
  }
  export interface LatestInput {
    readonly resource: ResourceInput;
    readonly excludeSelf?: boolean;
  }
  export interface LatestResult {
    readonly entry?: Entry;
    readonly degraded?: boolean;
  }
}

declare const auditTrail: {
  /** Read newest-first audit entries for a resource you can currently access. Default limit 10, max 50. */
  history(input: AuditTrail.HistoryInput): Promise<AuditTrail.HistoryResult>;
  /** Read the newest qualifying edit for a resource, excluding the calling session by default. */
  latest(input: AuditTrail.LatestInput): Promise<AuditTrail.LatestResult>;
};`;

type Warn = (message: string) => void;

function invalidArgs(message: string): Error {
  return Object.assign(new Error(message), { code: 'member/invalid_args' });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Extra fields are harmless: ignore them and tell the caller instead of failing the call. */
function ignoreUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  warn: Warn,
): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.has(key));
  if (unknown.length) {
    warn(
      `auditTrail ignored unexpected ${label} field(s): ${unknown.join(', ')}. Accepted: ${[...allowed].join(', ')}.`,
    );
  }
}

function assertBoundedString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REF_LENGTH || value.includes('\0')) {
    throw invalidArgs(`Invalid ${field}: expected a non-empty bounded string.`);
  }
  return value;
}

function parseResourceInput(raw: unknown, warn: Warn): AuditResourceInput {
  if (typeof raw === 'string' && raw.length > 0) {
    warn("auditTrail read a string resource as a file path. Pass { resource: { kind: 'file', path } }.");
    return { kind: 'file', path: assertBoundedString(raw, 'resource.path') };
  }
  if (!isPlainObject(raw)) {
    throw invalidArgs("Invalid resource: expected an object such as { kind: 'file', path: 'src/index.ts' }.");
  }
  ignoreUnknownKeys(raw, RESOURCE_ALLOWED_KEYS, 'resource', warn);
  const path = raw.path === undefined ? undefined : assertBoundedString(raw.path, 'resource.path');
  const id = raw.id === undefined ? undefined : assertBoundedString(raw.id, 'resource.id');
  const scope = raw.scope === undefined ? undefined : assertBoundedString(raw.scope, 'resource.scope');
  const space = raw.space === undefined ? undefined : assertBoundedString(raw.space, 'resource.space');
  let kind: string;
  if (raw.kind === undefined && path !== undefined) {
    warn("auditTrail assumed resource.kind 'file' because only path was given.");
    kind = 'file';
  } else {
    kind = assertBoundedString(raw.kind, 'resource.kind');
  }

  if (kind === 'file' && path === undefined) {
    throw invalidArgs('Invalid resource: file resources require path.');
  }
  if (kind === 'calendar.event' && id === undefined) {
    throw invalidArgs('Invalid resource: calendar.event resources require id.');
  }

  return {
    kind,
    ...(path !== undefined ? { path } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(space !== undefined ? { space } : {}),
  };
}

/** Accepts the documented { resource } shape, or resource fields such as { path } passed at the top level. */
function resourceOf(raw: Record<string, unknown>, warn: Warn): AuditResourceInput {
  if (raw.resource !== undefined) return parseResourceInput(raw.resource, warn);
  const flat = Object.fromEntries(Object.entries(raw).filter(([key]) => RESOURCE_ALLOWED_KEYS.has(key)));
  if (Object.keys(flat).length === 0) {
    throw invalidArgs("Missing resource: pass { resource: { kind: 'file', path: 'src/index.ts' } }.");
  }
  warn('auditTrail read top-level resource fields as resource. Pass { resource: { kind, path } } next time.');
  return parseResourceInput(flat, warn);
}

function parseLimit(raw: unknown, warn: Warn): number {
  if (raw === undefined) return DEFAULT_HISTORY_LIMIT;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    throw invalidArgs(`Invalid limit: expected a positive integer up to ${MAX_HISTORY_LIMIT}.`);
  }
  const whole = Math.floor(raw);
  if (whole > MAX_HISTORY_LIMIT) {
    warn(`auditTrail capped limit ${raw} to ${MAX_HISTORY_LIMIT}; use cursor for more entries.`);
    return MAX_HISTORY_LIMIT;
  }
  if (whole !== raw) warn(`auditTrail rounded limit ${raw} down to ${whole}.`);
  return whole;
}

function parseBoolean(raw: unknown, field: string, fallback: boolean, warn: Warn): boolean {
  if (raw === undefined) return fallback;
  if (raw === 'true' || raw === 'false') {
    warn(`auditTrail read ${field} '${raw}' as a boolean.`);
    return raw === 'true';
  }
  if (typeof raw !== 'boolean') {
    throw invalidArgs(`Invalid ${field}: expected a boolean.`);
  }
  return raw;
}

function parseHistoryInput(
  raw: unknown,
  warn: Warn,
): {
  resource: AuditResourceInput;
  limit: number;
  cursor?: string;
  includeLineage: boolean;
  includeContacts: boolean;
} {
  if (!isPlainObject(raw)) {
    throw invalidArgs("Invalid history input: expected { resource: { kind: 'file', path } }.");
  }
  ignoreUnknownKeys(raw, HISTORY_INPUT_KEYS, 'history input', warn);
  const resource = resourceOf(raw, warn);
  const limit = parseLimit(raw.limit, warn);
  const cursor = raw.cursor === undefined ? undefined : assertBoundedString(raw.cursor, 'cursor');
  const includeLineage = parseBoolean(raw.includeLineage, 'includeLineage', true, warn);
  const includeContacts = parseBoolean(raw.includeContacts, 'includeContacts', true, warn);
  return {
    resource,
    limit,
    ...(cursor !== undefined ? { cursor } : {}),
    includeLineage,
    includeContacts,
  };
}

function parseLatestInput(
  raw: unknown,
  warn: Warn,
): {
  resource: AuditResourceInput;
  excludeSelf: boolean;
} {
  if (!isPlainObject(raw)) {
    throw invalidArgs("Invalid latest input: expected { resource: { kind: 'file', path } }.");
  }
  ignoreUnknownKeys(raw, LATEST_INPUT_KEYS, 'latest input', warn);
  const resource = resourceOf(raw, warn);
  const excludeSelf = parseBoolean(raw.excludeSelf, 'excludeSelf', true, warn);
  return { resource, excludeSelf };
}

function detachResourceRef(ref: AuditResourceRef): AuditResourceRef {
  return { kind: ref.kind, scope: ref.scope, id: ref.id };
}

function detachActorRef(actor: AuditActorRef): AuditActorRef {
  if (actor.kind === 'assistant') {
    return {
      kind: 'assistant',
      sessionId: actor.sessionId,
      ...(actor.parentSessionId !== undefined ? { parentSessionId: actor.parentSessionId } : {}),
      ...(actor.runId !== undefined ? { runId: actor.runId } : {}),
      ...(actor.agent !== undefined ? { agent: actor.agent } : {}),
      ...(actor.profileRef !== undefined ? { profileRef: actor.profileRef } : {}),
      ...(actor.trusted !== undefined ? { trusted: actor.trusted } : {}),
    };
  }
  if (actor.kind === 'human') {
    return { kind: 'human', profileId: actor.profileId };
  }
  if (actor.kind === 'system') {
    return { kind: 'system', service: actor.service };
  }
  return { kind: 'unknown' };
}

function detachContactHint(hint: AuditContactHint): AuditContactHint {
  return {
    channel: hint.channel,
    available: hint.available,
    ...(hint.target !== undefined ? { target: hint.target } : {}),
    reason: hint.reason,
    guidance: hint.guidance,
  };
}

function detachEntry(entry: AuditEntry, contact: AuditContactHint | undefined): AuditTrailEntryResult {
  return {
    entryId: entry.entryId,
    resource: detachResourceRef(entry.resource),
    ...(entry.previousResource !== undefined ? { previousResource: detachResourceRef(entry.previousResource) } : {}),
    actor: detachActorRef(entry.actor),
    action: entry.action,
    producer: entry.producer,
    occurredAt: entry.occurredAt,
    ...(entry.revisionRef !== undefined ? { revisionRef: entry.revisionRef } : {}),
    ...(entry.turnRef !== undefined ? { turnRef: entry.turnRef } : {}),
    ...(contact !== undefined ? { contact: detachContactHint(contact) } : {}),
  };
}

function contactContextForRun(
  run: PoCodemodeRun,
  getContactContext: AuditTrailNamespaceOptions['getContactContext'],
): AuditContactCallerContext {
  const provided = getContactContext?.(run);
  if (provided) {
    return {
      ...provided,
      sessionId: run.sessionId,
      caller: run.caller ?? provided.caller,
    };
  }
  return {
    sessionId: run.sessionId,
    caller: run.caller,
  };
}

/** Creates the read-only `auditTrail` code-mode namespace definition. */
export function createAuditTrailNamespace(
  trail: Pick<AuditTrailService, 'history'>,
  options: AuditTrailNamespaceOptions = {},
  lifetime?: AbortSignal,
): PoCodemodeNamespace {
  const contactFn = options.resolveContact ?? resolveAuditContact;
  return {
    name: 'auditTrail',
    portable: true,
    access: { effect: 'read' },
    summary: 'Inspect who last changed a resource you can currently access and who you can ask about it now.',
    declarations: AUDIT_TRAIL_DECLARATIONS,
    bind(run) {
      if (options.sessionId !== undefined && run.sessionId !== options.sessionId) {
        throw new Error('Audit trail namespace belongs to another session.');
      }
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = () => {
        if (disposed) throw new Error('Audit trail namespace run is disposed.');
        lifetime?.throwIfAborted();
        run.signal.throwIfAborted();
        options.assertAvailable?.();
      };
      const contacts = () => contactContextForRun(run, options.getContactContext);
      const warn: Warn = (message) => run.note?.(message);
      return {
        async history(raw: unknown): Promise<AuditTrailHistoryResult> {
          assertAvailable();
          const input = parseHistoryInput(raw, warn);
          const page = await trail.history({
            resource: input.resource,
            limit: input.limit,
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            includeLineage: input.includeLineage,
          });
          assertAvailable();
          const context = input.includeContacts && page.entries.length ? contacts() : undefined;
          return {
            entries: page.entries.map((entry) => detachEntry(entry, context && contactFn(entry.actor, context))),
            ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
            ...(page.degraded === true ? { degraded: true } : {}),
          };
        },
        async latest(raw: unknown): Promise<AuditTrailLatestResult> {
          assertAvailable();
          const input = parseLatestInput(raw, warn);
          const page = await trail.history({
            resource: input.resource,
            limit: 1,
            includeLineage: true,
            excludeSelf: input.excludeSelf,
          });
          assertAvailable();
          const first = page.entries[0];
          return {
            ...(first !== undefined ? { entry: detachEntry(first, contactFn(first.actor, contacts())) } : {}),
            ...(page.degraded === true ? { degraded: true } : {}),
          };
        },
      };
    },
  };
}

interface AuditMountOptions extends AuditTrailNamespaceOptions {
  readonly context?: Pick<PoServerHostService['context'], 'sessionCommunication'>;
  readonly voiceActive?: () => boolean;
}

function liveContacts(codemode: PoCodemodeService, options: AuditMountOptions) {
  // Bind once per registration and run, but never cache permissions or membership.
  const bindings = new WeakMap<PoCodemodeRun, WeakMap<PoCodemodeNamespace, Record<string, unknown>>>();
  return (run: PoCodemodeRun): AuditContactCallerContext => {
    const caller = { sessionId: run.sessionId, caller: run.caller };
    if (run.caller !== 'main') return caller;
    const cache = bindings.get(run) ?? new WeakMap<PoCodemodeNamespace, Record<string, unknown>>();
    bindings.set(run, cache);
    const available = (name: string, members: string[]) => {
      try {
        const namespace = codemode.list().find((entry) => entry.name === name);
        if (
          !namespace ||
          namespace.eligible?.(run.callerToolNames) === false ||
          members.some((member) => codemode.isActive?.(namespace, member) !== true)
        )
          return;
        const bound = cache.get(namespace) ?? namespace.bind(run);
        cache.set(namespace, bound);
        return members.every((member) => typeof bound[member] === 'function') ? bound : undefined;
      } catch {
        // A withdrawn channel must not prevent reading historical attribution.
        return undefined;
      }
    };
    const team = available('team', ['ask', 'members']);
    const activeTeamRunIds = new Set<string>();
    if (team) {
      try {
        const members = (team.members as () => { role: string; runId?: string }[])();
        for (const member of members) {
          if (member.role === 'subagent' && member.runId) activeTeamRunIds.add(member.runId);
        }
      } catch {
        activeTeamRunIds.clear();
      }
    }
    const endpoint = options.context?.sessionCommunication;
    return {
      ...caller,
      communication: endpoint?.sessionId === run.sessionId ? endpoint : undefined,
      activeTeamRunIds,
      permissions: {
        teamAsk: !!team,
        networkAsk: !!available('network', ['ask']),
        feedbackAsk: !run.background && !options.voiceActive?.() && !!available('feedback', ['ask']),
      },
    };
  };
}

/**
 * Registers the read-only `auditTrail` code-mode namespace whenever `PO_CODEMODE_CONTRACT`
 * is present in `scope`. Returns a stop callback that withdraws the registration.
 */
export function mountAuditNamespace(
  scope: Pick<PoServerScopeService, 'follow'>,
  trail: Pick<AuditTrailService, 'history'>,
  options: AuditMountOptions = {},
): () => void {
  return scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    const lifetime = new AbortController();
    const namespace = createAuditTrailNamespace(
      trail,
      { ...options, getContactContext: options.getContactContext ?? liveContacts(codemode, options) },
      lifetime.signal,
    );
    const registration = codemode.register(AUDIT_TRAIL_PACKAGE, namespace);
    return () => {
      lifetime.abort();
      registration.dispose();
    };
  });
}
