import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoChildReportOutcome } from '@agimon-ai/po-core/hubChannel';
import { formatMessage } from '@agimon-ai/po-core/locale';

import { parseLogbookQuery, parseLogInput, parseMarkReadInput } from '../logbook';
import { detach, fields, formatListDeclaration, type PendingQuery } from '../sessionsNamespace';
import type { NetworkNamespaceOptions } from './type';

export { PO_NETWORK_VOICE_CATALOG, type NetworkVoiceCatalog, type NetworkNamespaceOptions } from './type';

/** What a child may say about its own work. The host files `interrupted` itself. */
const CHILD_OUTCOMES: readonly PoChildReportOutcome[] = ['done', 'blocked', 'failed', 'cancelled'];

const PURPOSE_MAX = 200;

interface ParsedSend {
  to: string;
  text: string;
  urgent: boolean;
  taskId?: number;
  purpose?: string;
  terminal?: PoChildReportOutcome;
}

function parsePurpose(raw: unknown, allowed: boolean): string | undefined {
  if (raw === undefined) return undefined;
  if (!allowed) throw new Error('Unknown operation field.');
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('purpose must be non-empty text.');
  const trimmed = raw.trim();
  if (trimmed.length > PURPOSE_MAX) throw new Error(`purpose must be at most ${PURPOSE_MAX} characters.`);
  return trimmed;
}

/** `{ to, text, urgent?, purpose?, terminal?, outcome? }`, validated at the namespace boundary. */
function parseSend(raw: unknown, lanes: boolean, terminal = false, allowPurpose = false, tracked = false): ParsedSend {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected an object.');
  const { urgent, purpose, taskId, terminal: isTerminal, outcome, ...rest } = raw as Record<string, unknown>;
  if (urgent !== undefined && !lanes) throw new Error('Unknown operation field.');
  if (urgent !== undefined && typeof urgent !== 'boolean') throw new Error('urgent must be a boolean.');
  if (!terminal && (isTerminal !== undefined || outcome !== undefined)) throw new Error('Unknown operation field.');
  if (isTerminal !== undefined && typeof isTerminal !== 'boolean') throw new Error('terminal must be a boolean.');
  if (outcome !== undefined && isTerminal !== true) throw new Error('outcome needs terminal: true.');
  if (outcome !== undefined && !CHILD_OUTCOMES.includes(outcome as PoChildReportOutcome))
    throw new Error(`outcome must be one of ${CHILD_OUTCOMES.join(', ')}.`);
  if (
    taskId !== undefined &&
    (!tracked || typeof taskId !== 'number' || !Number.isSafeInteger(taskId) || taskId < 1 || isTerminal)
  )
    throw new Error('taskId requires a positive open task ID and durable non-terminal delivery.');
  const parsedPurpose = parsePurpose(purpose, allowPurpose);
  const { to, text } = fields(rest, ['to', 'text']);
  return {
    to: to!,
    text: text!,
    urgent: urgent === true,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(parsedPurpose !== undefined ? { purpose: parsedPurpose } : {}),
    ...(isTerminal === true ? { terminal: (outcome as PoChildReportOutcome | undefined) ?? 'done' } : {}),
  };
}

function parsePendingQuery(raw: unknown, outboundSupported: boolean): PendingQuery | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected an object.');
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => !['direction', 'limit', 'cursor'].includes(key)))
    throw new Error('Unknown operation field.');
  const { direction, limit, cursor } = input;
  if (direction !== undefined && direction !== 'inbound' && direction !== 'outbound')
    throw new Error("direction must be 'inbound' or 'outbound'.");
  if (direction === 'outbound' && !outboundSupported)
    throw new Error('Outbound pending ask recovery is not available on this host.');
  if ((limit !== undefined || cursor !== undefined) && direction !== 'outbound')
    throw new Error("limit and cursor require direction: 'outbound'.");
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100))
    throw new Error('limit must be an integer between 1 and 100.');
  if (cursor !== undefined && (typeof cursor !== 'string' || !cursor.trim()))
    throw new Error('cursor must be non-empty text.');
  return {
    ...(direction !== undefined ? { direction } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor: cursor.trim() } : {}),
  };
}

/** Records one outgoing message in the run, so a view of the exec call can show what was said and to whom. */
async function recorded(
  run: PoCodemodeRun,
  name: string,
  input: unknown,
  call: () => Promise<unknown>,
): Promise<unknown> {
  const started = Date.now();
  const base = {
    name,
    tool: name,
    args: typeof input === 'object' && input !== null && !Array.isArray(input) ? { ...input } : {},
  };
  try {
    const value = await call();
    run.record?.({
      ...base,
      ok: true,
      ms: Date.now() - started,
      result: { content: [{ type: 'text', text: JSON.stringify(value, null, 2) ?? '' }], details: value },
    });
    return value;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    run.record?.({
      ...base,
      ok: false,
      ms: Date.now() - started,
      error: message,
      result: { content: [{ type: 'text', text: message }] },
    });
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}

const OUT_OF_SCOPE = 'Session is outside your communication scope.';
/** A session name long enough to recognise and short enough to fit the approval card title. */
const TITLE_NAME_MAX = 80;
const DETAIL_VALUE_MAX = PO_APPROVAL_TEXT_LIMITS.value;
const TERMINAL_FIELDS = `; terminal?: boolean; outcome?: ${CHILD_OUTCOMES.map((outcome) => `'${outcome}'`).join(' | ')}`;

function clampDetail(value: string): string {
  return value.length > DETAIL_VALUE_MAX ? `${value.slice(0, DETAIL_VALUE_MAX - 3)}...` : value;
}

function steerWarning(t: NonNullable<NetworkNamespaceOptions['translate']>) {
  return t(
    'session.approval.steerWarning',
    "Steering interrupts the recipient's active turn and may disrupt its in-progress task. Use default queued delivery unless the work cannot safely wait.",
  );
}

/** Only trusted approval arguments may pin delivery and one-off scope. Old asks had no lane or urgent field. */
function reviewedInput(raw: unknown, ask = false) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected an object.');
  const { once, delivery, lane, ...input } = raw as Record<string, unknown>;
  if (once !== undefined && once !== true) throw new Error('Invalid approval scope.');
  const legacyApproval = delivery === undefined && lane === undefined && input.urgent === undefined;
  if (
    (delivery !== undefined || lane !== undefined || (ask && !legacyApproval)) &&
    (typeof input.urgent !== 'boolean' ||
      delivery !== (input.urgent ? 'steer' : 'followUp') ||
      lane !== (input.urgent ? 'urgent' : 'queue'))
  )
    throw new Error('Approved delivery changed. Request fresh approval.');
  return { input, once: once === true ? true : undefined, legacyApproval };
}

/** Human review of a single directory action or the restoration of an expired user mention. */
function messageApproval(
  operations: NetworkNamespaceOptions['operations'],
  verb: 'message' | 'ask',
  parse: (raw: unknown) => {
    to: string;
    text: string;
    urgent?: boolean;
    purpose?: string;
    taskId?: number;
    terminal?: PoChildReportOutcome;
  },
  t: NonNullable<NetworkNamespaceOptions['translate']>,
  observe: NetworkNamespaceOptions['observe'],
): PoApprovalPolicy {
  return {
    requirement: 'human',
    applies: (raw) => {
      const to = (raw as { to?: unknown } | null | undefined)?.to;
      return typeof to === 'string' && to.trim() !== '' && operations.mentionApprovalTarget?.(to.trim()) !== undefined;
    },
    // Pins the exact session and material fields the person approves, so replay never re-resolves a name or silently drops fields.
    resolve: ([raw]) => {
      const { to, text, urgent, purpose, taskId, terminal } = parse(raw);
      if (terminal !== undefined) {
        throw new Error('A terminal report cannot be routed through expired-mention approval.');
      }
      if (text.length > PO_APPROVAL_TEXT_LIMITS.content) {
        throw new Error(
          `Message is too long for approval review (${text.length} characters; max ${PO_APPROVAL_TEXT_LIMITS.content}). Put long detail in a file and share its path.`,
        );
      }
      const target = operations.mentionApprovalTarget?.(to);
      if (target === undefined) throw new Error(OUT_OF_SCOPE);
      return [
        {
          to: target.sessionId,
          ...(taskId !== undefined ? { taskId } : {}),
          text,
          ...(target.once && { once: true }),
          ...(operations.lanes && {
            urgent: urgent === true,
            delivery: urgent ? 'steer' : 'followUp',
            lane: urgent ? 'urgent' : 'queue',
          }),
          ...(purpose !== undefined ? { purpose } : {}),
        },
      ];
    },
    describe: (raw) => {
      const { input, once } = reviewedInput(raw, verb === 'ask');
      const { to, text, urgent, purpose, taskId } = parse(input);
      const target = operations.mentionApprovalTarget?.(to);
      if (!target || target.once !== once || target.sessionId !== to) throw new Error(OUT_OF_SCOPE);
      const { name, sessionId: targetId } = target;
      const deliveryLabel = urgent
        ? t('session.approval.deliveryUrgent', 'Urgent (interrupts turn)')
        : t('session.approval.deliveryQueued', 'Queued');
      // The gate describes each gated call once, as it asks the person.
      const lane = urgent ? 'urgent' : 'queue';
      observe?.(verb === 'ask' ? 'ask' : 'send', 'needs_approval', { lane });
      return {
        source: t('session.approval.source', 'Sessions'),
        title: once
          ? t('session.approval.contactOnce', 'Contact {name} once', { name: name.slice(0, TITLE_NAME_MAX) })
          : verb === 'ask'
            ? t('session.approval.askAgain', 'Let this session ask {name} again', {
                name: name.slice(0, TITLE_NAME_MAX),
              })
            : t('session.approval.messageAgain', 'Let this session message {name} again', {
                name: name.slice(0, TITLE_NAME_MAX),
              }),
        summary: once
          ? verb === 'ask'
            ? t(
                'session.approval.askOnce',
                'Allow this question and one reply. Delivery wakes sleeping sessions. No ongoing access.',
              )
            : t(
                'session.approval.sendOnce',
                'Allow only this message and wake the recipient if asleep. No ongoing access.',
              )
          : t(
              'session.approval.restoreMention',
              'The earlier @session: mention expired when this session compacted. Approving restores access until the next compaction and delivers this message.',
            ),
        details: [
          { label: t('session.approval.session', 'Session'), value: clampDetail(name) },
          { label: t('session.approval.sessionId', 'Session ID'), value: clampDetail(targetId) },
          ...(taskId !== undefined
            ? [{ label: t('session.approval.task', 'Outcome task'), value: String(taskId) }]
            : []),
          { label: t('session.approval.delivery', 'Delivery'), value: clampDetail(deliveryLabel) },
          ...(urgent
            ? [
                {
                  label: t('session.approval.impact', 'Impact'),
                  value: steerWarning(t),
                },
              ]
            : []),
          ...(purpose !== undefined
            ? [{ label: t('session.approval.purpose', 'Purpose'), value: clampDetail(purpose) }]
            : []),
          { label: t('session.approval.message', 'Message'), value: clampDetail(text) },
        ],
        content: text,
      };
    },
  };
}

/** Approved actions retain their original stable replay identity. */
export function dispatchKey(sessionId: string, verb: 'ask' | 'send', approvalId?: string) {
  if (approvalId) return 'approved-' + verb + ':' + sessionId + ':' + approvalId;
  return (verb === 'ask' ? 'ask:' : 'sessions:') + sessionId + ':' + crypto.randomUUID();
}

/** Messaging between sessions on this host and linked hosts, with Team intercom's send, ask, reply and pending. */
export function createNetworkNamespace(options: NetworkNamespaceOptions): PoCodemodeNamespace {
  const { operations, terminal } = options;
  const t = options.translate ?? ((_key, fallback, vars) => formatMessage(fallback, vars));
  const allowPurpose = operations.mentionApprovalTarget !== undefined;
  const parse = (raw: unknown) =>
    parseSend(raw, operations.lanes === true, terminal !== undefined, allowPurpose, operations.outcomeDispatch);
  const parseAsk = (raw: unknown) =>
    parseSend(raw, operations.lanes === true, false, allowPurpose, operations.outcomeDispatch);
  const taskField = operations.outcomeDispatch ? '; taskId?: number' : '';
  const urgentField = operations.lanes ? '; urgent?: boolean' : '';
  const warning = operations.lanes ? steerWarning(t) : '';
  const sendResultType = (() => {
    const base =
      operations.declarations?.sendResult ??
      '{ deliveryId?: string; to?: string; sender?: string; delivered?: boolean }';
    return terminal ? `${base} | { to: string; reported: true; duplicate?: true }` : base;
  })();
  const sendNote = operations.declarations?.sendNote
    ? `/** ${operations.declarations.sendNote} */\n  `
    : operations.lanes
      ? `/** Queued: arrives in one digest when the recipient's run ends. Both lanes are budgeted per session. ${warning} */\n  `
      : '';
  const purposeField = allowPurpose ? '; purpose?: string' : '';
  const pendingDecl = operations.pending
    ? operations.outboundPending
      ? `/** Lists inbound unanswered questions by default, or pages retained outbound unanswered asks with { direction: 'outbound', limit?, cursor? }. */
  pending(input?: { direction?: 'inbound' }): Promise<{ requestId: string; from: string }[]>;
  pending(input: { direction: 'outbound'; limit?: number; cursor?: string }): Promise<{ items: { requestId: string; to?: string; askedAt: string; status: 'awaiting-reply' | 'revoked'; deliveryState: 'queued' | 'acknowledged' | 'revoked' }[]; nextCursor?: string }>;`
      : "pending(input?: { direction?: 'inbound' }): Promise<{ requestId: string; from: string }[]>;"
    : '';
  return {
    name: 'network',
    access: {
      caller: 'main',
      childScope: 'session-only',
      effect: 'write',
      members: {
        list: { effect: 'read', forkReadonly: true as const },
        pending: { effect: 'read', forkReadonly: true as const },
        receipt: { effect: 'read', forkReadonly: true as const },
        communications: { effect: 'read', forkReadonly: true as const },
        logbook: { effect: 'read', forkReadonly: true as const },
        markRead: { effect: 'session' },
      },
    },
    guide: 'codemode-how-to-network',
    summary:
      'Message sessions on this host and linked hosts: send, ask with a tracked reply, answer questions, and keep a coordinator logbook.',
    portable: true,
    ...(operations.mentionApprovalTarget === undefined
      ? {}
      : {
          approval: {
            send: messageApproval(operations, 'message', parse, t, options.observe),
            ...(operations.ask ? { ask: messageApproval(operations, 'ask', parseAsk, t, options.observe) } : {}),
          },
        }),
    declarations: `declare const network: {
  ${formatListDeclaration(operations)}
  ${options.voiceCatalog ? '/** Authorized Voice destinations. Daily Work can start in an idle session. Pass target and revision to transfer_voice on an explicit request, never to send. */ list(input: { voice: true }): Promise<{ name: string; target: number; revision: string }[]>;' : ''}
  ${`${sendNote}send(input: { to: string; text: string${operations.lanes ? '; urgent?: boolean' : ''}${purposeField}${taskField}${terminal ? TERMINAL_FIELDS : ''} }): Promise<${sendResultType}>;${terminal ? `\n  /** terminal: true reports how your work for parent session '${terminal.parentSessionId}' ended, once per piece of work; to must be that parent. */` : ''}`}
  ${
    operations.ask
      ? `/** Queued by default. ${warning} The reply arrives later as a message. */
  ask(input: { to: string; text: string${urgentField}${purposeField}${taskField} }): Promise<{ requestId: string }>;`
      : ''
  }
  ${
    operations.reply
      ? `/** Queued by default. ${warning} */
  reply(input: { requestId: string; text: string${urgentField} }): Promise<${operations.declarations?.replyResult ?? '{ deliveryId?: string; requestId?: string; to?: string }'}>;`
      : ''
  }
  ${pendingDecl}
  ${
    operations.receipt
      ? `/** Exact-ID receipt lookup for one outbound delivery in your own outbox. Returns undefined if not found; omits \`to\` and the hold when that envelope is no longer authorized. heldAtAdmission is historical, not a placement or current status. */
  receipt(input: { deliveryId: string }): Promise<{ deliveryId: string; kind: 'message' | 'ask' | 'reply' | 'log'; to?: string; state: 'queued' | 'acknowledged' | 'revoked'; recipientState?: 'accepted' | 'admitting' | 'admitted' | 'recovery_required' | 'revoked'; heldAtAdmission?: 'switch_pending' | 'switch_failed' | 'stopped' | 'paused' | 'locked' | 'queued' } | undefined>;`
      : ''
  }
  ${
    operations.log
      ? `/** Append to your coordinator's logbook (hierarchy only, never a group). 'blocked' wakes a live coordinator, batched; queued: true means queued in the sender outbox (not confirmed read). Empty to / queued: false means no active coordinator was queued (with optional privacy-safe reason: 'nominee_unreachable' | 'seat_vacant' | 'reporting_suspended'). */
  log(input: { text: string; level?: 'info' | 'blocked' }): Promise<{ to: string[]; queued: boolean; unconfirmed?: string[]; reason?: 'nominee_unreachable' | 'seat_vacant' | 'reporting_suspended' }>;`
      : ''
  }
  ${
    operations.communications
      ? `/** Explicit manager only. Newest sent messages within your current direct team, including peer exchanges. at is epoch milliseconds. */
    communications(input?: { search?: string; sessionId?: string; offset?: number; limit?: number }): Promise<{id:string; from:string; to:string; at:number; text:string; kind:string; requestId:string}[]>;`
      : ''
  }
  ${
    operations.logbook
      ? `/** Your own logbook as a coordinator, newest first. limit defaults to 20, at most 100. */
  logbook(input?: { unread?: boolean; sessionId?: string; offset?: number; limit?: number }): Promise<{
    entries: { id: string; from: string; name?: string; level: 'info' | 'blocked'; text: string; at?: string; read: boolean }[];
    total: number;
    nextOffset?: number;
  }>;`
      : ''
  }
  ${operations.markRead ? 'markRead(input: { ids: string[] }): Promise<{ marked: number }>;' : ''}
};`,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Network namespace belongs to another session.');
      const lifetime = new AbortController();
      const signal = AbortSignal.any([run.signal, lifetime.signal]);
      run.onDispose(() => lifetime.abort(new Error('Network code-mode run is disposed.')));
      const caller: string | undefined = run.caller;
      const isForkReadonly = caller === 'fork-readonly';
      const check = () => {
        if (run.caller !== 'main') throw new Error('Network operations require the main agent.');
        signal.throwIfAborted();
        options.assertAvailable();
      };
      const checkRead = () => {
        if (caller !== 'main' && !isForkReadonly) throw new Error('Network operations require the main agent.');
        signal.throwIfAborted();
        options.assertAvailable();
      };
      const methods: Record<string, unknown> = Object.create(null);
      methods.list = async (input?: unknown) => {
        checkRead();
        if (input === undefined) {
          const result = await operations.list(signal);
          checkRead();
          return detach(result);
        }
        if (
          !options.voiceCatalog ||
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          Object.keys(input).length !== 1 ||
          !Object.hasOwn(input, 'voice') ||
          !('voice' in input) ||
          input.voice !== true
        )
          throw new Error('Expected list() or list({ voice: true }).');
        // Voice supplies its own authorized names. Never merge in discovery-only peers,
        // expose a messaging address, or run federated discovery for a Voice read.
        const targets = options.voiceCatalog()?.read() ?? [];
        checkRead();
        return targets.map(({ name, target, revision }) => ({ name, target, revision }));
      };
      if (!isForkReadonly)
        methods.send = (raw: unknown) =>
          recorded(run, 'network.send', raw, async () => {
            check();
            const { input, once } = run.approvedCall?.approvalId ? reviewedInput(raw) : { input: raw };
            const { to, text, urgent, taskId, terminal: outcome } = parse(input);
            if (outcome !== undefined && terminal) {
              if (to !== terminal.parentSessionId)
                throw new Error(`A terminal report goes to your parent session '${terminal.parentSessionId}' only.`);
              const report = await terminal.report(outcome, text);
              if (report) return { to, reported: true, ...(report.duplicate ? { duplicate: true } : {}) };
            }
            const sendOptions = {
              ...(taskId !== undefined
                ? { taskId, dispatchKey: dispatchKey(options.sessionId, 'send', run.approvedCall?.approvalId) }
                : {}),
              ...(urgent ? { urgent } : {}),
              ...(run.approvedCall?.approvalId ? { approvalId: run.approvedCall.approvalId } : {}),
              ...(once && { once }),
            };
            const result = await (Object.keys(sendOptions).length > 0
              ? operations.send(to, text, signal, sendOptions)
              : operations.send(to, text, signal));
            const resolved = (result as { to?: unknown } | null)?.to;
            options.rearm?.(typeof resolved === 'string' ? resolved : to);
            return detach(result);
          });
      if (!isForkReadonly && operations.ask)
        methods.ask = (raw: unknown) =>
          recorded(run, 'network.ask', raw, async () => {
            check();
            const { input, once, legacyApproval } = run.approvedCall?.approvalId
              ? reviewedInput(raw, true)
              : { input: raw };
            const { to, text, urgent, taskId } = parseAsk(input);
            const handoff = operations.outcomeDispatch
              ? { dispatchKey: dispatchKey(options.sessionId, 'ask', run.approvedCall?.approvalId), taskId }
              : undefined;
            const result = await (run.approvedCall?.approvalId
              ? operations.ask!(to, text, signal, {
                  urgent,
                  ...handoff,
                  legacyApproval,
                  approvalId: run.approvedCall.approvalId,
                  ...(once && { once }),
                })
              : urgent || handoff
                ? operations.ask!(to, text, signal, { ...handoff, urgent })
                : operations.ask!(to, text, signal));
            options.rearm?.(to);
            return detach(result);
          });
      if (!isForkReadonly && operations.reply)
        methods.reply = (raw: unknown) =>
          recorded(run, 'network.reply', raw, async () => {
            check();
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected an object.');
            const { urgent, ...rest } = raw as Record<string, unknown>;
            if (urgent !== undefined && !operations.lanes) throw new Error('Unknown operation field.');
            if (urgent !== undefined && typeof urgent !== 'boolean') throw new Error('urgent must be a boolean.');
            const { requestId, text } = fields(rest, ['requestId', 'text']);
            return detach(
              await (urgent
                ? operations.reply!(requestId!, text!, signal, { urgent })
                : operations.reply!(requestId!, text!, signal)),
            );
          });
      if (operations.pending)
        methods.pending = async (raw?: unknown) => {
          checkRead();
          const query = parsePendingQuery(raw, operations.outboundPending === true);
          const result = await (query !== undefined ? operations.pending!(signal, query) : operations.pending!(signal));
          checkRead();
          return detach(result);
        };
      if (operations.receipt)
        methods.receipt = async (raw: unknown) => {
          checkRead();
          const { deliveryId } = fields(raw, ['deliveryId']);
          const result = await operations.receipt!(deliveryId!, signal);
          checkRead();
          return result === undefined ? undefined : detach(result);
        };
      if (!isForkReadonly && operations.log)
        methods.log = async (raw: unknown) => {
          check();
          const { text, level } = parseLogInput(raw);
          return detach(await operations.log!(text, level, signal));
        };
      if (operations.communications)
        methods.communications = async (raw: unknown = {}) => {
          checkRead();
          if (!raw || typeof raw !== 'object' || Array.isArray(raw) || 'unread' in raw)
            throw new Error('Expected communication filters.');
          const { search, ...filters } = raw as Record<string, unknown>;
          if (search !== undefined && typeof search !== 'string') throw new Error('Expected search text.');
          const result = await operations.communications!(
            { ...parseLogbookQuery(filters), ...(search === undefined ? {} : { search }) },
            signal,
          );
          checkRead();
          return detach(result);
        };
      if (operations.logbook)
        methods.logbook = async (raw?: unknown) => {
          checkRead();
          const result = await operations.logbook!(parseLogbookQuery(raw), signal);
          checkRead();
          return detach(result);
        };
      if (!isForkReadonly && operations.markRead)
        methods.markRead = async (raw: unknown) => {
          check();
          return detach(await operations.markRead!(parseMarkReadInput(raw), signal));
        };
      return methods;
    },
  };
}
