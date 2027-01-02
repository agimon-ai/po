import type { ServerMigrationSource } from '../schemas/hostServiceContracts';

interface DbOwner {
  readonly ownerKind: string;
  readonly packageName: string;
  readonly generationId: number;
  readonly open: () => boolean;
}
export interface MigrationReadiness extends DbOwner {
  readonly bindingToken: symbol;
  readonly value: { ready(prefix: string, owner: string): Promise<void> };
}
type Apply = (sources: readonly ServerMigrationSource[]) => Promise<void>;
interface Follower extends DbOwner {
  readonly applyToken: symbol;
  readonly apply: Apply;
}
export interface MigrationPin {
  check(): void;
  refresh(source: ServerMigrationSource | undefined): Promise<void>;
}

interface Lease {
  token: symbol;
  history: string;
}

interface Membership {
  count: number;
  required: number;
  models: Map<object, NonNullable<ServerMigrationSource['models']>>;
}

function freezeHistory<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeHistory(child);
  }
  return value;
}

/** The apply callback and the direct host readiness binding must belong to one live DB generation. */
export class MigrationProvider {
  host: readonly ServerMigrationSource[] = [];
  readonly levels = new Map<object, Map<string, ServerMigrationSource>>();
  private follower?: Follower;
  private updates = Promise.resolve();
  private readonly leases = new Map<object, Map<string, Lease>>();
  private readonly histories = new Map<string, Map<string, number>>();
  private readonly members = new Map<string, Membership>();
  private readonly selected = new Map<string, ServerMigrationSource>();
  private composition?: readonly ServerMigrationSource[];

  protected serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.updates.then(work);
    this.updates = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Reservations precede retirement. A late cleanup can release only its own lease. */
  protected reserve(scope: object, name: string, source: ServerMigrationSource | undefined) {
    const prior = this.leases.get(scope)?.get(name);
    const next = source && { token: Symbol(name), history: JSON.stringify(source.contributions) };
    if (source && source.ownerPackage !== name) throw new Error('Migration owner mismatch: ' + name);
    // Each verified module supplies exactly one namespace for its package. Reservations
    // precede staging, so index them separately from the published level membership.
    if (next)
      for (const [history, count] of this.histories.get(name) ?? []) {
        // Reuse the validated bytes, never the owning scope's token or mutable model metadata.
        if (history === next.history) next.history = history;
        else if (count > Number(prior?.history === history))
          throw new Error('Conflicting shared migration source: ' + name);
      }
    this.replaceLease(scope, name, next);
    return () => {
      if (this.leases.get(scope)?.get(name)?.token === next?.token) this.replaceLease(scope, name, prior);
    };
  }

  private replaceLease(scope: object, name: string, next?: Lease) {
    const owners = this.leases.get(scope) ?? new Map<string, Lease>();
    const histories = this.histories.get(name) ?? new Map<string, number>();
    const prior = owners.get(name);
    if (prior) {
      const count = histories.get(prior.history)! - 1;
      if (count) histories.set(prior.history, count);
      else histories.delete(prior.history);
      owners.delete(name);
    }
    if (next) {
      owners.set(name, next);
      histories.set(next.history, (histories.get(next.history) ?? 0) + 1);
      this.leases.set(scope, owners);
      this.histories.set(name, histories);
    }
    if (!owners.size) this.leases.delete(scope);
    if (!histories.size) this.histories.delete(name);
  }

  protected writeLevel(scope: object, name: string, source?: ServerMigrationSource) {
    const level = this.levels.get(scope) ?? new Map<string, ServerMigrationSource>();
    const prior = level.get(name);
    if (prior === source) return;
    const group = this.members.get(name) ?? { count: 0, required: 0, models: new Map() };
    group.count += Number(!!source) - Number(!!prior);
    group.required += Number(!!source?.required) - Number(!!prior?.required);
    if (source?.models) group.models.set(scope, source.models);
    else group.models.delete(scope);
    if (source) level.set(name, source);
    else level.delete(name);
    if (level.size) this.levels.set(scope, level);
    else this.levels.delete(scope);
    if (!group.count) {
      this.members.delete(name);
      this.selected.delete(name);
    } else {
      this.members.set(name, group);
      const previous = this.selected.get(name);
      const required = group.required > 0;
      const models = group.models.values().next().value;
      // The last holder may replace the history. Siblings were checked by reserve.
      const contributions =
        !previous || (prior && source && group.count === 1)
          ? freezeHistory(structuredClone(source!.contributions))
          : previous.contributions;
      if (previous?.contributions === contributions && previous.required === required && previous.models === models)
        return;
      this.selected.set(
        name,
        Object.freeze({ ownerPackage: name, required, contributions, ...(models && { models }) }),
      );
    }
    this.composition = undefined;
  }

  release(scope: object, names?: readonly string[]) {
    const owners = this.leases.get(scope);
    const selected = (names ?? [...(owners?.keys() ?? [])]).map((name) => [name, owners?.get(name)?.token] as const);
    return this.serialize(async () => {
      const level = this.levels.get(scope);
      let changed = false;
      for (const [name, token] of selected) {
        if (this.leases.get(scope)?.get(name)?.token !== token) continue;
        this.replaceLease(scope, name);
        if (level?.has(name)) {
          this.writeLevel(scope, name);
          changed = true;
        }
      }
      if (changed) await this.refresh();
    });
  }

  grantFor(generationId: number, open: () => boolean) {
    let token: symbol | undefined;
    return {
      follow: (apply: Apply) => {
        if (!open()) throw new Error('Closed database migration grant');
        const applyToken = Symbol('migration apply');
        token = applyToken;
        this.follower = {
          ownerKind: 'package',
          packageName: '@agimon-ai/po-db',
          generationId,
          open,
          applyToken,
          apply,
        };
        return () => {
          if (this.follower?.applyToken === applyToken) this.follower = undefined;
        };
      },
      refresh: async () => {
        if (!token) throw new Error('Missing database migration follower');
        await this.serialize(() => this.refreshPinned(token!));
      },
    };
  }

  protected get live() {
    return this.follower?.open() === true;
  }

  private requireFollower(token: symbol) {
    const current = this.follower;
    if (current?.applyToken !== token || !current.open()) throw new Error('Database migration follower changed');
    return current;
  }
  async refreshPinned(token: symbol) {
    const current = this.requireFollower(token);
    const previous = this.composition;
    if (
      !previous ||
      previous.length !== this.host.length + this.selected.size ||
      this.host.some((source, index) => previous[index] !== source)
    ) {
      this.composition = Object.freeze([...this.host, ...this.selected.values()]);
    }
    await current.apply(this.composition!);
    this.requireFollower(token);
  }
  async refresh() {
    if (this.follower?.open()) await this.refreshPinned(this.follower.applyToken);
  }
  capture(readHost: () => MigrationReadiness | undefined): MigrationPin | undefined {
    const follower = this.follower;
    const binding = readHost();
    if (!follower && !binding) return undefined;
    if (!follower || !binding) throw new Error('Incomplete database migration provider');
    const { bindingToken } = binding;
    const check = () => {
      this.requireFollower(follower.applyToken);
      const current = readHost();
      if (
        !binding.open() ||
        !current?.open() ||
        current.bindingToken !== bindingToken ||
        current.ownerKind !== follower.ownerKind ||
        current.packageName !== follower.packageName ||
        current.generationId !== follower.generationId
      )
        throw new Error('Database readiness binding changed');
    };
    check();
    return {
      check,
      refresh: async (source) => {
        check();
        await this.refreshPinned(follower.applyToken);
        check();
        if (!source) return;
        for (const { prefix } of source.contributions) {
          await binding.value.ready(prefix, source.ownerPackage);
          check();
        }
      },
    };
  }
}
