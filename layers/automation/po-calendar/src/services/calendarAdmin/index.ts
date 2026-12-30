import { PO_APPROVAL_TEXT_LIMITS, type PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { canonicalCalendarJson, parseCalendarEventInput } from '../../schemas/calendar';
import type { CalendarEvent, CalendarEventInput } from '../../types/calendar';
import { createCalendarApproval, takeReview } from '../calendarApproval';
import type { CalendarReview } from '../calendarApproval/type';
import { CALENDAR_EVENT_TYPES } from '../calendarNamespace';
import { sameCalendarOwner } from '../calendarScope';
import type { CalendarAdminOptions } from './type';

const UNSUPPORTED = 'Calendar administration is not supported on this host. Nothing ran.';

const DECLARATIONS = `${CALENDAR_EVENT_TYPES}

/** Reads are open to the main assistant; every write asks the person (host owner only), including your own events. */
declare const calendarAdmin: {
  /** Page events on this host within the host principal's reach. Same options as calendar.list. */
  list(options?: CalendarListOptions): Promise<CalendarEventPage>;
  /** Move pending local one-time prompts to the exact live trusted assistant matching their creator profile. Never fires them. */
  transferPrompts(ids: string[], sessionId: string): Promise<CalendarEvent[]>;
  /** Schedule one-time prompts for the unique trusted assistant with this session's applied profile and workspace. at is future epoch ms. */
  createFollowUps(prompts: {title: string; prompt: string; at: number}[]): Promise<CalendarEvent[]>;
  /** Change one event on this host. The owner reviews the event, its owner and the change. Refused for plugin-managed and central events. */
  update(id: string, patch: CalendarPatch): Promise<CalendarEvent>;
  /** Cancel one event on this host. Its history is kept. Refused for central events. */
  cancel(id: string): Promise<CalendarEvent>;
  /** Permanently delete one already-cancelled local event and its Calendar run history. Requires host-owner approval. */
  delete(id: string): Promise<{ deleted: string }>;
};`;

const eventId = (value: unknown): string => {
  if (typeof value !== 'string' || !value || value.length > 256) throw new Error('Provide the Calendar event id.');
  return value;
};

/**
 * Main assistant administration of this host's events. Writes always ask the host owner.
 * It reuses the reviewed mutation path of a coordinator: the saved owner's scope, with the revision checked in the write.
 */
export function createCalendarAdminNamespace(options: CalendarAdminOptions): PoCodemodeNamespace {
  const { agent, root } = options;
  // Central events are authorised by Cloud, which this path cannot check, so they fail closed.
  const reach = async (id: string) => {
    agent.assertActive();
    if (!root.administered) throw new Error(UNSUPPORTED);
    const reached = await root.administered(id);
    return reached && !reached.event.centralJob ? reached : undefined;
  };
  const approval = createCalendarApproval({
    sessionId: options.sessionId,
    workspaceId: options.workspaceId,
    personLocale: options.personLocale,
    translate: options.translate,
    personTimeZone: () => options.personTimeZone(),
    reach: async (id) => {
      const reached = await reach(id);
      return reached && { event: reached.event, cross: true };
    },
  });
  // Always asks, only a host owner may decide, and session activity is checked again when the request is resolved.
  const gate = (policy: PoApprovalPolicy): PoApprovalPolicy => {
    const { applies: _always, ...rest } = policy;
    return {
      ...rest,
      ownerOnly: true,
      resolve: async (args) => {
        agent.assertActive();
        return policy.resolve!(args);
      },
    };
  };
  /** Everything is read again now: the event on this host, its owner and its revision. */
  const reviewed = async (id: string, review: CalendarReview) => {
    if (!review.owner || review.eventId !== id || typeof review.revision !== 'number')
      throw new Error('Its review details are missing. Nothing ran.');
    const reached = await reach(id);
    if (!reached) throw new Error('That event is no longer within reach. Nothing ran.');
    if (!sameCalendarOwner(reached.event.owner, review.owner))
      throw new Error('The event now belongs to someone else. Nothing ran.');
    if (reached.event.revision !== review.revision)
      throw new Error('The event changed after it was reviewed. Nothing ran.');
    return reached;
  };
  type FollowUp = CalendarEvent | CalendarEventInput;
  type Batch = { sessionId: string; prompts: FollowUp[] };
  const prepare = async (move: boolean, args: readonly unknown[]): Promise<Batch> => {
    const [items, destination] = args;
    if (!root.assistantSession || !root.saveFollowUps || !root.hostId) throw new Error(UNSUPPORTED);
    if (args.length !== (move ? 2 : 1) || !Array.isArray(items) || !items.length || items.length > 10)
      throw new Error('Provide one to ten follow-ups.');
    if (move) {
      const sessionId = eventId(destination);
      const ids = items.map(eventId);
      if (new Set(ids).size !== ids.length) throw new Error('Duplicate Calendar event id.');
      const prompts: CalendarEvent[] = [];
      for (const id of ids) {
        const reached = await reach(id);
        const event = reached?.event;
        if (
          !event ||
          event.id !== id ||
          event.source ||
          event.homeHostId !== root.hostId() ||
          event.owner.level !== 'session' ||
          event.target.kind !== 'newSession' ||
          event.assignment?.profile ||
          event.target.workspaceId !== event.owner.workspaceId ||
          (event.target.hostId && event.target.hostId !== event.homeHostId) ||
          (event.owner.hostId && event.owner.hostId !== event.homeHostId) ||
          event.status !== 'active' ||
          event.schedule.kind !== 'once' ||
          !event.nextDueAt ||
          event.nextDueAt <= Date.now() ||
          !event.prompt ||
          event.createdBy?.hostId !== event.homeHostId ||
          event.createdBy.workspaceId !== event.owner.workspaceId ||
          event.createdBy.sessionId !== event.owner.sessionId ||
          !event.createdBy.profile ||
          root.assistantSession(event.owner.workspaceId, event.createdBy.profile) !== sessionId ||
          (await reached.scope.history(id)).occurrences.length
        )
          throw new Error('Expected pending local prompts with no runs and a matching trusted assistant.');
        prompts.push(event);
      }
      return { sessionId, prompts };
    }
    const creator = await options.creator?.();
    const hostId = root.hostId();
    const { workspaceId } = options;
    if (!hostId || !creator?.profile || creator.workspaceId !== workspaceId || creator.sessionId !== options.sessionId)
      throw new Error('The live Calendar creator profile is unavailable.');
    const sessionId = root.assistantSession(workspaceId, creator.profile);
    const prompts = items.map((item: unknown) => {
      if (
        !item ||
        typeof item !== 'object' ||
        !('at' in item) ||
        !('title' in item) ||
        !('prompt' in item) ||
        Object.keys(item).length !== 3 ||
        typeof item.at !== 'number' ||
        item.at <= Date.now()
      )
        throw new Error('Give only title, prompt and a future at in epoch milliseconds.');
      return parseCalendarEventInput({
        title: item.title,
        prompt: item.prompt,
        schedule: { kind: 'once', at: item.at, tz: 'UTC' },
        owner: { level: 'session', workspaceId, sessionId },
        target: { kind: 'existingSession', sessionId },
        createdBy: { ...creator, hostId },
      });
    });
    if (new Set(prompts.map((p) => p.title)).size !== prompts.length) throw new Error('Use distinct follow-up titles.');
    return { sessionId, prompts };
  };
  const followUps = (move: boolean): PoApprovalPolicy =>
    gate({
      requirement: 'human',
      async resolve(args) {
        const batch = await prepare(move, args);
        return [...args, { calendarReview: batch }];
      },
      describe(_input, context) {
        const { sessionId, prompts } = takeReview(context?.arguments ?? [], false).review as Batch;
        const content = prompts
          .map((p) =>
            [
              p.title,
              'id' in p && p.owner.level === 'session'
                ? `Event ${p.id} (revision ${p.revision}), from session ${p.owner.sessionId}`
                : '',
              p.schedule.kind === 'once'
                ? `Once: ${new Date('id' in p ? p.nextDueAt! : p.schedule.at).toISOString()}`
                : '',
              p.assignment ? `Remove new-session settings: ${JSON.stringify(p.assignment)}` : '',
              p.prompt,
            ]
              .filter(Boolean)
              .join('\n'),
          )
          .join('\n\n');
        if (content.length > PO_APPROVAL_TEXT_LIMITS.content)
          throw new Error('Too long to review in full. Use a smaller batch.');
        return {
          source: 'Calendar',
          title: move ? 'Transfer scheduled follow-ups' : 'Schedule assistant follow-ups',
          summary: move
            ? 'Move ownership and delivery to this assistant. Keep the same IDs, schedules, prompts and history. Nothing runs now.'
            : 'The assistant will own and receive these prompts in its existing session at the times shown. Nothing runs now.',
          details: [
            { label: 'Prompts', value: String(prompts.length) },
            { label: 'Assistant profile', value: prompts[0]!.createdBy!.profile! },
            { label: 'Workspace', value: prompts[0]!.createdBy!.workspaceId! },
            { label: 'Destination session', value: sessionId },
          ],
          content,
        };
      },
    });
  return {
    name: 'calendarAdmin',
    summary:
      'List host events. Transfer or create assistant follow-ups, update, cancel or delete cancelled events after host-owner approval.',
    declarations: DECLARATIONS,
    access: { caller: 'main', effect: 'write', members: { list: { effect: 'read' } } },
    approval: {
      transferPrompts: followUps(true),
      createFollowUps: followUps(false),
      update: gate(approval.update),
      cancel: gate(approval.cancel),
      delete: gate(approval.delete),
    },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Calendar administration belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Calendar administration run is disposed.');
        agent.assertActive();
        if (run.caller !== 'main') throw new Error('Only the main agent may use calendarAdmin.');
      };
      const call = async <T>(work: () => Promise<T>): Promise<T> => {
        assertAvailable();
        const value = await work();
        assertAvailable();
        return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
      };
      // Core binds approved calls as the main caller and supplies a replay receipt.
      const write =
        <T>(work: () => Promise<T>) =>
        () => {
          if (!run.approvedCall) throw new Error('Calendar administration writes run only after the owner approves.');
          return work();
        };
      const save =
        (move: boolean) =>
        (...args: unknown[]) =>
          call(
            write(async () => {
              const { args: inputs, review } = takeReview(args, false);
              const current = await prepare(move, inputs);
              if (canonicalCalendarJson(current) !== canonicalCalendarJson(review))
                throw new Error('The follow-ups changed after review. Nothing ran.');
              assertAvailable();
              return root.saveFollowUps!(current.prompts, current.sessionId, assertAvailable);
            }),
          );
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        transferPrompts: save(true),
        createFollowUps: save(false),
        list: (input?: unknown) =>
          call(async () => {
            const owner = root.administrationOwner?.();
            if (!owner) throw new Error(UNSUPPORTED);
            return root.forOwner(owner).scope.page(input);
          }),
        update: (...args: unknown[]) =>
          call(
            write(async () => {
              const { args: list, review } = takeReview(args, false);
              const id = eventId(list[0]);
              const reached = await reviewed(id, review);
              assertAvailable();
              return reached.scope.update(id, list[1], review.revision);
            }),
          ),
        cancel: (...args: unknown[]) =>
          call(
            write(async () => {
              const { args: list, review } = takeReview(args, false);
              const id = eventId(list[0]);
              const reached = await reviewed(id, review);
              assertAvailable();
              return reached.scope.action(id, 'cancel', review.revision);
            }),
          ),
        delete: (...args: unknown[]) =>
          call(
            write(async () => {
              const { args: list, review } = takeReview(args, false);
              const id = eventId(list[0]);
              const reached = await reviewed(id, review);
              assertAvailable();
              await reached.deleteCancelled();
              return { deleted: id };
            }),
          ),
      });
    },
  };
}

/** Registers calendarAdmin once for the session. */
export function registerCalendarAdmin(
  options: CalendarAdminOptions,
  register: (namespace: PoCodemodeNamespace) => { dispose(): void },
): () => void {
  const registration = register(createCalendarAdminNamespace(options));
  return () => registration.dispose();
}
