import { DI_TX_PARTICIPANT_SYMBOL, type DiTransactionParticipant } from '@agimon-ai/po-di/transaction';
import { Effect, Exit, Scope } from 'effect';

import { SiblingRegistryConflict } from '../dataTypes/serverScopeErrors';
import { PO_HOST_SERVICES_SERVICE, type PoHostServices } from '../schemas/hostServices';
import {
  type PoServerQuery,
  type PoProviderGate,
  type PoServerScopeService,
  type PoServiceBindingMetadata,
  type PoServiceContract,
} from '../schemas/serverScope';
import { hostContextParticipant } from '../services/contextContributions';
import type { PoHostServicesRegistry } from '../services/hostServices';
import { canonical, checkAlias, checkProvider } from './serverScopeAccess';
import { samePackage } from './serverScopeBindings';
import { checkParticipantProvider, projectAuthenticatedBindingMetadata } from './serverScopeProvenance';
import { PoServerScopeReconcile } from './serverScopeReconcile';
import { describe, nameOfContract, type Binding } from './serverScopeSupport';

/** @internal */
export type ScopePublication = ReturnType<PoServerScopeCandidate['beginPublication']>;
export abstract class PoServerScopeCandidate extends PoServerScopeReconcile {
  // The scope queue admits overlapping mounts only within a concurrent startup group.
  private readonly registryWriters = new WeakMap<object, symbol>();
  /** @internal */
  protected beginPublication() {
    const tx = this.transactions.begin();
    const readiness: Effect.Effect<void>[] = [];
    const writes: Array<(bindings: ReturnType<typeof this.runtime.prepareBindings>) => void> = [];
    const promote: Array<() => void> = [];
    const after: Array<() => void> = [];
    const undo: Array<() => Promise<void>> = [];
    const overlay = new Map<object, Map<string, Binding>>();
    const validate: Array<() => void> = [];
    const views = new Map<Binding, unknown>();
    const locked = new Set<object>();
    const release = () => {
      readiness.length = 0;
      locked.clear();
      overlay.clear();
      views.clear();
      writes.length = promote.length = after.length = undo.length = validate.length = 0;
    };
    let complete = false;
    return {
      tx,
      readiness,
      locked,
      writes,
      promote,
      after,
      undo,
      overlay,
      validate,
      views,
      abort: async () => {
        if (complete) return;
        complete = true;
        for (const error of await tx.abort()) this.notice(describe(error));
        for (const cancel of undo.reverse()) await cancel().catch((error) => this.notice(describe(error)));
        release();
      },
      commit: (onConflict?: () => void) => {
        // A surface-only generation still validates reads, publishes readiness and promotes participants.
        const bindings = writes.length ? this.runtime.prepareBindings(tx) : undefined;
        try {
          if (bindings) for (const write of writes) write(bindings);
          const batch = bindings?.prepareCommit();
          tx.prepareCommit(batch?.swaps ?? []);
          for (const check of validate) check();
          if (!tx.commit(Effect.forEach(readiness, (publish) => publish, { discard: true }))) {
            onConflict?.();
            throw new Error('Stale candidate transaction');
          }
          complete = true;
          // Committed cells cannot roll back. A failed observer must not strand the other notifications.
          const errors: unknown[] = [];
          for (const action of [...promote, () => batch?.notify(), ...after]) {
            try {
              action();
            } catch (error) {
              errors.push(error);
            }
          }
          release();
          void tx.postCommit().then((results) => {
            for (const error of errors) this.notice(describe(error));
            for (const result of results) if (result.status === 'rejected') this.notice(describe(result.reason));
          });
        } catch (error) {
          if (!complete) bindings?.abort();
          throw error;
        }
      },
    };
  }

  /** @internal */
  protected effectiveBinding(name: string, publication?: ScopePublication) {
    for (const scope of this.ancestry()) {
      const binding =
        publication?.overlay.get(scope)?.get(name) ?? (scope as PoServerScopeCandidate).bound.get(name)?.at(-1);
      if (binding) return binding;
    }
    return undefined;
  }

  /** All candidate registrations stay local until their cells pass the same CAS. */
  /** @internal */
  protected candidate(
    metadata: PoServiceBindingMetadata,
    gate: PoProviderGate,
    own: PoServerScopeService['own'],
    open: () => boolean,
    publication?: ScopePublication,
  ) {
    // Live followers retain this scope view, but not its one-shot publication transaction.
    const shared = publication !== undefined;
    let pending: ScopePublication | undefined = publication ?? this.beginPublication();
    let staged: Map<string, { binding: Binding; tag: ReturnType<typeof canonical> }> | undefined;
    let observed:
      | Map<DiTransactionParticipant['cells'][number], { writer: symbol | undefined; value: unknown }>
      | undefined;
    let answers: Map<string, Set<(input: unknown) => unknown>> | undefined;
    let registrations: Set<() => void> | undefined;
    const base = this.view(metadata, own, open, gate);
    let reads: Map<string, number> | undefined;
    pending.validate.push(() => {
      if (!reads) return;
      for (const [id, version] of reads)
        if (this.runtime.version(this.key, id) !== version) throw new Error('Stale structural read: ' + id);
    });
    // Workspace host surfaces are write-only. Subscribe after successful publication, not
    // to a snapshot of every other workspace's registrations taken during async mount.
    const workspaceId = this.level === 'workspace' ? this.router?.context.workspaceId : undefined;
    const packageName = metadata.owner.packageName;
    const followOwner = (value: unknown, attach: () => void | (() => void)) => {
      const registry = value as PoHostServicesRegistry;
      if (!registry?.followRegistration || !workspaceId || !packageName) return undefined;
      let stop: (() => void) | undefined;
      const start = () => {
        stop = registry.followRegistration!(packageName, workspaceId, attach);
      };
      if (!pending) start();
      else (registrations ??= new Set()).add(start);
      return () => {
        registrations?.delete(start);
        stop?.();
      };
    };
    const project = <T>(name: string, value: T): T => {
      // Direct resolve/inject callers get the same deferred handoff as followers.
      if (workspaceId && name === PO_HOST_SERVICES_SERVICE && (value as PoHostServicesRegistry)?.followRegistration) {
        const registry = value as PoHostServices;
        return {
          register: (...args: Parameters<PoHostServices['register']>) =>
            followOwner(value, () => registry.register(...args))!,
        } as T;
      }
      if (!pending) return value;
      const { tx, views } = pending;
      const binding = this.effectiveBinding(name, pending);
      if (!binding || binding.value !== value || !checkParticipantProvider(name, binding.metadata)) return value;
      if (views.has(binding)) return views.get(binding) as T;
      if (!value || typeof value !== 'object') return value;
      const registry =
        binding.metadata.owner.kind === 'host' && name === 'po/context-contributions'
          ? (hostContextParticipant(value, this.transactions.factory) ?? value)
          : value;
      if (!(DI_TX_PARTICIPANT_SYMBOL in registry)) return value;
      const participant = registry as unknown as DiTransactionParticipant<T>;
      const view = tx.stage(binding.metadata.owner.packageName ?? 'host', participant, {
        contract: name,
        metadata: binding.metadata,
      });
      for (const cell of participant.cells)
        (observed ??= new Map()).set(cell, { writer: this.registryWriters.get(cell), value: cell.read() });
      views.set(binding, view);
      return view;
    };
    const stage = async (contract: PoServiceContract<unknown>, value: unknown, fallback: boolean) => {
      if (!open()) throw new Error('Generation closed');
      if (!pending && fallback) throw new Error('Closed fallback publication');
      if (!pending) return base.provide(contract, value);
      const tag = canonical(contract);
      const { name, scope } = tag;
      checkProvider(tag, metadata);
      checkAlias(this.serviceNames, name, value);
      if (fallback ? this.level !== 'session' || scope !== 'workspace' : scope !== this.level)
        throw new Error(
          `Contract '${name}' belongs to the ${scope} scope and cannot be provided from the ${this.level} scope.`,
        );
      const previous = this.bound.get(name)?.at(-1);
      if (staged?.has(name) || (previous && !samePackage(metadata, previous.metadata)))
        throw new Error(`Contract '${name}' is already provided in this ${this.level} scope.`);
      const binding: Binding = {
        name,
        ...(fallback ? ({ fallback: true, declaredScope: 'workspace', physicalScope: 'session' } as const) : {}),
        contract: { name, scope, ...(tag.po.description ? { description: tag.po.description } : {}) },
        metadata: projectAuthenticatedBindingMetadata(metadata),
        value,
        lifetime: Scope.makeUnsafe(),
      };
      this.providerGates.set(binding, gate);
      (staged ??= new Map()).set(name, { binding, tag });
      let released = false;
      const withdraw = async () => {
        if (released) return;
        released = true;
        staged?.delete(name);
        const stack = this.bound.get(name);
        if (stack?.includes(binding)) {
          const rest = stack.filter((item) => item !== binding);
          if (rest.length) this.bound.set(name, rest);
          else this.bound.delete(name);
        }
        await Effect.runPromiseWith(this.telemetry())(Scope.close(binding.lifetime, Exit.void));
      };
      own(withdraw);
      return withdraw;
    };
    let followers: Set<() => void> | undefined;
    const deactivate = () => {
      if (!followers) return;
      for (const stop of followers) {
        try {
          stop();
        } catch (error) {
          this.notice(describe(error));
        }
      }
      followers.clear();
    };
    const observe =
      (subscribeBinding: PoServerScopeService['follow']): PoServerScopeService['follow'] =>
      <T>(contract: PoServiceContract<T>, attach: (value: T) => (() => void) | void) => {
        const name = nameOfContract(contract);
        const local = pending && staged?.get(name);
        const deliver = (value: T) => {
          if (workspaceId && name === PO_HOST_SERVICES_SERVICE) {
            const stop = followOwner(value, () => attach(value));
            if (stop) return stop;
          }
          return attach(project(name, value));
        };
        // Ordinary follows have no staged winner to hand off. Keep only the live subscription.
        if (!local && !(pending && shared)) {
          const release = subscribeBinding(contract, deliver);
          const stop = () => {
            if (followers?.delete(stop)) release();
          };
          (followers ??= new Set()).add(stop);
          return stop;
        }
        let initial = local ? local.binding : this.effectiveBinding(name, pending);
        let cleanup = initial ? deliver(initial.value as T) : undefined;
        let release: (() => void) | undefined;
        const register = () => {
          release = subscribeBinding(contract, (value) => {
            const previous = initial;
            initial = undefined;
            if (previous && value === previous.value) {
              const detach = cleanup;
              cleanup = undefined;
              return detach;
            }
            return deliver(value);
          });
        };
        (registrations ??= new Set()).add(register);
        const stop = () => {
          followers?.delete(stop);
          registrations?.delete(register);
          initial = undefined;
          release?.();
          release = undefined;
          cleanup?.();
          cleanup = undefined;
        };
        (followers ??= new Set()).add(stop);
        own(stop);
        return stop;
      };
    const service: PoServerScopeService = {
      ...base,
      provide: (contract, value) => stage(contract, value, false),
      follow: observe((tag, deliver) => base.follow(tag, deliver)),
      followLeased: observe((tag, deliver) => base.followLeased!(tag, deliver)),
      followDeferredDestructive: observe((tag, deliver) => base.followDeferredDestructive!(tag, deliver)),
      resolve: <T>(contract: PoServiceContract<T>) => {
        const name = nameOfContract(contract);
        if (pending && staged?.has(name)) return staged.get(name)!.binding.value as T;
        if (pending && !reads?.has(name)) (reads ??= new Map()).set(name, this.runtime.version(this.key, name));
        if (pending && shared) {
          const binding = this.effectiveBinding(name, pending);
          if (binding) return project(name, binding.value as T);
        }
        return project(name, base.resolve(contract));
      },
      answer: (query, answerer) => {
        if (!pending) {
          const stop = base.answer(query, answerer);
          (followers ??= new Set()).add(stop);
          return stop;
        }
        answers ??= new Map();
        const bucket = answers.get(query.name) ?? new Set();
        answers.set(query.name, bucket);
        const local = (input: unknown) => answerer(input as never);
        bucket.add(local);
        let release: (() => void) | undefined;
        const register = () => {
          release = this.answer(query, answerer);
        };
        (registrations ??= new Set()).add(register);
        const stop = () => {
          registrations?.delete(register);
          bucket.delete(local);
          release?.();
          release = undefined;
        };
        (followers ??= new Set()).add(stop);
        own(stop);
        return stop;
      },
      ask: <I, A>(query: PoServerQuery<I, A>, input: I) => {
        if (pending)
          for (const answer of answers?.get(query.name) ?? []) {
            const value = answer(input);
            if (value !== undefined) return value as A;
          }
        return base.ask(query, input);
      },
    };
    let rollback: Promise<void> | undefined;
    const rollbackCandidate = async () => {
      if (pending) {
        if (!shared) await pending.abort();
        observed?.clear();
        pending.views.clear();
        answers?.clear();
        registrations?.clear();
      }
    };
    const abort = () => (rollback ??= rollbackCandidate());
    own(abort);
    return {
      service,
      provideFallback: (tag: PoServiceContract<unknown>, value: unknown) => stage(tag, value, true),
      abort,
      deactivate,
      commit: (promote: () => void, publish: Effect.Effect<void>) => {
        if (!pending) throw new Error('Candidate already published');
        const group = pending;
        group.readiness.push(publish);
        if (shared && staged?.size) {
          const local = group.overlay.get(this) ?? new Map<string, Binding>();
          group.overlay.set(this, local);
          for (const [name, { binding }] of staged) {
            if (local.has(name)) throw new Error('Duplicate binding ' + name);
            local.set(name, binding);
          }
        }
        if (shared || staged?.size)
          group.writes.push((bindings) => {
            if (!staged) return;
            for (const { binding, tag } of staged.values()) {
              const previous = this.bound.get(binding.name)?.at(-1);
              if (previous && !samePackage(metadata, previous.metadata))
                throw new Error(`Duplicate binding ${binding.name}`);
              bindings.bind(
                this.key,
                tag,
                binding.value,
                metadata.owner.packageName ?? metadata.owner.kind,
                binding.lifetime,
              );
            }
          });
        group.validate.push(() => {
          if (!open()) throw new Error('Stale candidate transaction');
        });
        group.promote.push(() => {
          pending = undefined;
          if (observed)
            for (const [cell, { value }] of observed)
              if (!Object.is(value, cell.read())) this.registryWriters.set(cell, group.tx.id);
          observed = undefined;
          reads = undefined;
          promote();
          if (staged)
            for (const { binding } of staged.values())
              this.bound.set(binding.name, [...(this.bound.get(binding.name) ?? []), binding]);
          staged = undefined;
          group.views.clear();
          answers = undefined;
        });
        group.after.push(() => {
          if (!registrations) return;
          for (const register of registrations) register();
          registrations = undefined;
        });
        if (shared) return;
        group.commit(() => {
          if (!observed) return;
          for (const [cell, { writer }] of observed)
            if (this.registryWriters.get(cell) !== writer)
              throw new SiblingRegistryConflict({ message: 'Stale candidate transaction' });
        });
      },
    };
  }
}
