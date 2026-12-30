import type { PoApiCaller } from '@agimon-ai/po-core/packageApi';
import {
  type AuditAction,
  type AuditActorRef,
  type AuditEntry,
  type AuditHistoryPage,
  type AuditHistoryQuery,
  type AuditResourceInput,
  type AuditResourceProvider,
  type AuditResourceRef,
  type AuditResourceRegistry,
  type AuditStore,
  type AuditStoreMutation,
  type AuditStoreQuery,
  type AuditTrailService,
  type CommittedAuditMutation,
  PO_AUDIT_RESOURCE_CONTRACT,
  PO_AUDIT_RESOURCE_SERVICE,
  PO_AUDIT_STORE_CONTRACT,
  PO_AUDIT_STORE_SERVICE,
  PO_AUDIT_TRAIL_CONTRACT,
  PO_AUDIT_TRAIL_SERVICE,
} from '@agimon-ai/po-core/serverPlugin';
import { Context } from 'effect';
import { describe, expect, expectTypeOf, it } from 'vitest';

describe('po-core audit trail contracts', () => {
  it('declares service keys and scopes matching the shared spec', () => {
    expect(PO_AUDIT_RESOURCE_SERVICE).toBe('po/audit-resource');
    expect(PO_AUDIT_RESOURCE_CONTRACT.key).toBe(PO_AUDIT_RESOURCE_SERVICE);
    expect(PO_AUDIT_RESOURCE_CONTRACT.scope).toBe('session');
    expect(PO_AUDIT_RESOURCE_CONTRACT.description?.length).toBeGreaterThan(0);

    expect(PO_AUDIT_TRAIL_SERVICE).toBe('po/audit-trail');
    expect(PO_AUDIT_TRAIL_CONTRACT.key).toBe(PO_AUDIT_TRAIL_SERVICE);
    expect(PO_AUDIT_TRAIL_CONTRACT.scope).toBe('session');
    expect(PO_AUDIT_TRAIL_CONTRACT.description?.length).toBeGreaterThan(0);

    expect(PO_AUDIT_STORE_SERVICE).toBe('po/audit-store');
    expect(PO_AUDIT_STORE_CONTRACT.key).toBe(PO_AUDIT_STORE_SERVICE);
    expect(PO_AUDIT_STORE_CONTRACT.scope).toBe('host');
    expect(PO_AUDIT_STORE_CONTRACT.description?.length).toBeGreaterThan(0);
  });

  it('supports optional lookup and round-trip binding through Effect Context', async () => {
    const resource: AuditResourceRef = {
      kind: 'workspace.file',
      scope: 'ws-1',
      id: 'src/index.ts',
    };
    const fileInput: AuditResourceInput = { kind: 'file', path: '/workspace/src/index.ts' };

    const providers = new Map<string, AuditResourceProvider>();
    const registry: AuditResourceRegistry = {
      register(provider) {
        providers.set(provider.kind, provider);
        return () => {
          if (providers.get(provider.kind) === provider) {
            providers.delete(provider.kind);
          }
        };
      },
    };

    const recorded: AuditStoreMutation[] = [];
    const store: AuditStore = {
      async append(input) {
        recorded.push(input);
      },
      async history(query) {
        const entries = recorded.filter(
          (entry) =>
            entry.partition === query.partition &&
            entry.resource.kind === query.resource.kind &&
            entry.resource.scope === query.resource.scope &&
            entry.resource.id === query.resource.id,
        );
        return { entries: entries.slice(0, query.limit) };
      },
    };

    const service: AuditTrailService = {
      async recordCommitted(input) {
        const actor: AuditActorRef =
          input.caller === null
            ? { kind: 'unknown' }
            : input.systemService
              ? { kind: 'system', service: input.systemService }
              : { kind: 'assistant', sessionId: 'sess-1' };
        await store.append({
          partition: 'ws-1',
          mutationKey: input.mutationKey ?? 'mut-1',
          entryId: 'entry-1',
          resource,
          actor,
          action: input.action,
          producer: input.producer,
          occurredAt: 1,
          ...(input.revisionRef === undefined ? {} : { revisionRef: input.revisionRef }),
          ...(input.turnRef === undefined ? {} : { turnRef: input.turnRef }),
        });
      },
      async history(query) {
        return store.history({
          partition: 'ws-1',
          resource,
          limit: query.limit ?? 10,
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
        });
      },
    };

    const empty = Context.empty();
    expect(Context.getOption(empty, PO_AUDIT_RESOURCE_CONTRACT)._tag).toBe('None');
    expect(Context.getOption(empty, PO_AUDIT_TRAIL_CONTRACT)._tag).toBe('None');
    expect(Context.getOption(empty, PO_AUDIT_STORE_CONTRACT)._tag).toBe('None');

    const bound = empty.pipe(
      Context.add(PO_AUDIT_RESOURCE_CONTRACT, registry),
      Context.add(PO_AUDIT_TRAIL_CONTRACT, service),
      Context.add(PO_AUDIT_STORE_CONTRACT, store),
    );

    const resolvedRegistry = Context.get(bound, PO_AUDIT_RESOURCE_CONTRACT);
    const provider: AuditResourceProvider = {
      kind: 'file',
      async canonicalize(input) {
        return input.path ? resource : undefined;
      },
      async canRead(ref) {
        return ref.scope === 'ws-1';
      },
    };
    const unregister = resolvedRegistry.register(provider);
    expect(providers.get('file')).toBe(provider);
    expect(await provider.canonicalize(fileInput)).toEqual(resource);
    expect(await provider.canRead(resource)).toBe(true);
    unregister();
    expect(providers.has('file')).toBe(false);

    const resolvedTrail = Context.get(bound, PO_AUDIT_TRAIL_CONTRACT);
    const httpMutation: CommittedAuditMutation = {
      resource: fileInput,
      action: 'update',
      producer: 'po-file-edit',
      caller: null,
    };
    await resolvedTrail.recordCommitted(httpMutation);
    const page: AuditHistoryPage = await resolvedTrail.history({ resource: fileInput, limit: 5 });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.actor).toEqual({ kind: 'unknown' });
    expect(page.entries[0]?.action).toBe('update');
  });

  it('exposes the expected TypeScript shapes for all audit trail types', () => {
    expectTypeOf<AuditAction>().toEqualTypeOf<
      'create' | 'update' | 'delete' | 'move' | 'copy' | 'trash' | 'restore' | 'cancel'
    >();

    expectTypeOf<CommittedAuditMutation['caller']>().toEqualTypeOf<PoApiCaller | null | undefined>();

    expectTypeOf<AuditActorRef>().toEqualTypeOf<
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
      | { readonly kind: 'unknown' }
    >();

    expectTypeOf<AuditStoreMutation>().toEqualTypeOf<
      AuditEntry & { readonly partition: string; readonly mutationKey: string }
    >();

    expectTypeOf<AuditHistoryQuery['resource']>().toEqualTypeOf<AuditResourceInput>();
    expectTypeOf<AuditStoreQuery['resource']>().toEqualTypeOf<AuditResourceRef>();
  });
});
