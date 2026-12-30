import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { TSchema, Static } from 'typebox';
import { Check } from 'typebox/value';

import { Attach, Get, History, List, Report, Revision, Update } from '../../schemas/blockerNamespace';
import { blockerLink } from '../blockerAuthority';
import type { BlockerNamespaceOptions } from './type';

function parse<T extends TSchema>(schema: T, input: unknown): Static<T> {
  const data = structuredClone(input);
  if (!Check(schema, data)) throw new TypeError('Invalid blockers input. See discover for supported fields.');
  return data;
}

const DECLARATIONS = `interface BlockerDetails {action:string; impact?:string; decision?:string}
type BlockerLinkInput='session'|{kind:'task';taskId:number}|{kind:'objective';ownerType:'organization'|'workspace'|'position';ownerId:string;objectiveId:string;revision:number};
interface BlockerReport extends BlockerDetails {requestId:string;category:'technical'|'access'|'internalDependency'|'information'|'externalDependency'|'decision'}
interface BlockerRecord extends BlockerReport {
 id:string; revision:number; createdAt:number; state:'open'|'recovering'|'escalated'|'resolved'|'cancelled'; policyId:string; escalatedAt?:number; nextRetryAt?:number; nextEscalationAt?:number;
 origin:{workspaceId:string;sessionId:string;authorityPartition:string;seat?:{positionId:string;tenureId:string}};
 links:{relation:string;entity:{authorityPartition:string} & ({kind:'task';workspaceId:string;sessionId:string;taskId:number}|{kind:'objective';ownerType:'organization'|'workspace'|'position';ownerId:string;objectiveId:string;revision:number}|{kind:'workspace'|'session'|'kpi'|'binding'|'credit'|'metric'|'position'|'profile'|'routine'|'blocker'|'wake'|'handoff'|'reading'|'review'|'attempt'|'check';ownerType:string;ownerId:string;id:string})}[];
}
interface BlockerEvent {eventId:string; revision:number;type:string;actor:string;timestamp:number}
interface BlockerRevision {blockerId:string; expectedRevision:number}
interface BlockerPaging {cursor?:string;limit?:number}
interface BlockerPage<T>{coverage:{sourceId:string}&({state:'ready'|'partial';sourceRevision:number}|{state:'missingSource'|'unavailable';sourceRevision:number|null});records:T[];nextCursor?:string}
type BlockerReceipt={status:'accepted';blocker:BlockerRecord}|{status:'conflict';currentRevision:number}|{status:'unavailable'};
declare const blockers:{
 /** Persist blocked work with a stable request ID, with up to 50 distinct owner-verified links. */
 report(input:BlockerReport & {links?:BlockerLinkInput[]}):Promise<BlockerReceipt>;
 /** List this session's blockers, 1 to 100 at a time. */
 list(input?:BlockerPaging):Promise<BlockerPage<BlockerRecord>>;
 /** Read one blocker as a page with coverage. */
 get(input:{blockerId:string}):Promise<BlockerPage<BlockerRecord>>;
 /** Change at least one detail. */
 update(input:BlockerRevision & {changes:Partial<BlockerDetails> & ({action:string}|{impact:string}|{decision:string})}):Promise<BlockerReceipt>;
 /** Link this session, one of its tasks or a current objective. */
 attach(input:BlockerRevision & {link:BlockerLinkInput}):Promise<BlockerReceipt>;
 /** Request recovery assessment, not a replay. */
 retry(input:BlockerRevision):Promise<BlockerReceipt>;
 /** Record verified recovery. */
 resolve(input:BlockerRevision):Promise<BlockerReceipt>;
 /** End tracking of abandoned work. */
 cancel(input:BlockerRevision):Promise<BlockerReceipt>;
 /** Inspect lifecycle events. */
 history(input:BlockerPaging & {blockerId:string}):Promise<BlockerPage<BlockerEvent>>;
};`;

export function createBlockerNamespace(options: BlockerNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'blockers',
    summary: 'Report blocked work, inspect recovery history and revise operational blockers.',
    guide: 'codemode-how-to-blocker',
    portable: true,
    declarations: DECLARATIONS,
    access: {
      caller: 'main',
      effect: 'write',
      members: { list: { effect: 'read' }, get: { effect: 'read' }, history: { effect: 'read' } },
    },
    bind(run) {
      if (run.sessionId !== options.sessionId || run.caller !== 'main')
        throw new Error('Blockers require the owning main session');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      function current() {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Blockers run disposed');
        options.assertAvailable();
        const service = options.service();
        if (!service) throw new Error('Operational blockers unavailable');
        const origin = options.origin();
        return { service, origin, authorityPartition: origin.authorityPartition };
      }
      function recheck(previous: ReturnType<typeof current>) {
        const { service, origin } = current();
        if (
          service !== previous.service ||
          origin.authorityPartition !== previous.authorityPartition ||
          origin.seat?.positionId !== previous.origin.seat?.positionId ||
          origin.seat?.tenureId !== previous.origin.seat?.tenureId
        )
          throw new Error('Blocker authority changed');
      }
      const transition = (kind: 'retry' | 'resolve' | 'cancel') => async (input: unknown) => {
        const target = parse(Revision, input);
        const { service, origin, authorityPartition } = current();
        return structuredClone(await service.mutate(origin, { ...target, authorityPartition, kind }));
      };
      return {
        async report(input: unknown) {
          const { links, ...report } = parse(Report, input);
          const context = current();
          const verified = await Promise.all(
            (links ?? []).map((ref) => blockerLink(context.origin, ref, options.verifyLink)),
          );
          recheck(context);
          return structuredClone(await context.service.report(context.origin, { ...report, links: verified }));
        },
        async list(input: unknown = {}) {
          const page = parse(List, input);
          const { service, authorityPartition } = current();
          return structuredClone(await service.list({ ...page, limit: page.limit ?? 25, authorityPartition }));
        },
        async get(input: unknown) {
          const { blockerId } = parse(Get, input);
          const { service, authorityPartition } = current();
          return structuredClone(await service.list({ blockerId, limit: 1, authorityPartition }));
        },
        async history(input: unknown) {
          const page = parse(History, input);
          const { service, authorityPartition } = current();
          return structuredClone(await service.history({ ...page, limit: page.limit ?? 25, authorityPartition }));
        },
        async update(input: unknown) {
          const target = parse(Update, input);
          const { service, origin, authorityPartition } = current();
          return structuredClone(await service.mutate(origin, { ...target, authorityPartition, kind: 'update' }));
        },
        async attach(input: unknown) {
          const target = parse(Attach, input);
          const context = current();
          const link = await blockerLink(context.origin, target.link, options.verifyLink);
          recheck(context);
          return structuredClone(
            await context.service.mutate(context.origin, {
              ...target,
              authorityPartition: context.authorityPartition,
              kind: 'attach',
              link,
            }),
          );
        },
        retry: transition('retry'),
        resolve: transition('resolve'),
        cancel: transition('cancel'),
      };
    },
  };
}
