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

/** The apply callback and the direct host readiness binding must belong to one live DB generation. */
export class MigrationProvider {
  host: readonly ServerMigrationSource[] = [];
  readonly levels = new Map<object, Map<string, ServerMigrationSource>>();
  private follower?: Follower;
  private updates = Promise.resolve();
  private readonly leases = new Map<object, Map<string, { token: symbol; source: ServerMigrationSource }>>();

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
    const owners = this.leases.get(scope) ?? new Map<string, { token: symbol; source: ServerMigrationSource }>();
    const prior = owners.get(name);
    const token = Symbol(name);
    if (source) {
      if (source.ownerPackage !== name) throw new Error('Migration owner mismatch: ' + name);
      const incoming = new Map(source.contributions.map((item) => [item.prefix, JSON.stringify(item)]));
      for (const [other, leases] of this.leases) {
        if (other === scope) continue;
        const shared = leases.get(name)?.source;
        if (
          shared?.contributions.some(
            (item) => incoming.has(item.prefix) && incoming.get(item.prefix) !== JSON.stringify(item),
          )
        )
          throw new Error('Conflicting shared migration source: ' + name);
      }
      owners.set(name, { token, source });
      this.leases.set(scope, owners);
    } else if (prior) owners.delete(name);
    return () => {
      if (owners.get(name)?.token !== (source ? token : undefined)) return;
      if (prior) owners.set(name, prior);
      else owners.delete(name);
      if (!owners.size) this.leases.delete(scope);
    };
  }

  release(scope: object, names?: readonly string[]) {
    const owners = this.leases.get(scope);
    const selected = (names ?? [...(owners?.keys() ?? [])]).map((name) => [name, owners?.get(name)?.token] as const);
    return this.serialize(async () => {
      const level = this.levels.get(scope);
      let changed = false;
      for (const [name, token] of selected) {
        if (this.leases.get(scope)?.get(name)?.token !== token) continue;
        owners?.delete(name);
        if (level?.delete(name)) changed = true;
      }
      if (!owners?.size) this.leases.delete(scope);
      if (!level?.size) this.levels.delete(scope);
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
    const sources = new Map<string, ServerMigrationSource>();
    for (const level of this.levels.values())
      for (const [name, source] of level) {
        const prior = sources.get(name);
        if (!prior) sources.set(name, source);
        else {
          // Sibling sessions usually repeat exactly the catalog already selected for this package.
          if (
            (prior.required || !source.required) &&
            (prior.models || !source.models) &&
            source.contributions.every((item) => prior.contributions.some((known) => known.prefix === item.prefix))
          )
            continue;
          const prefixes = new Set(prior.contributions.map((item) => item.prefix));
          const extra = source.contributions.filter((item) => !prefixes.has(item.prefix));
          sources.set(name, {
            ownerPackage: name,
            required: prior.required || source.required,
            contributions: [...prior.contributions, ...extra],
            ...((prior.models ?? source.models) && { models: prior.models ?? source.models }),
          });
        }
      }
    await current.apply([...this.host, ...sources.values()]);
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
