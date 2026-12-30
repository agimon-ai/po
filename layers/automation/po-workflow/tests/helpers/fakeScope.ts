import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

type Contract = Parameters<PoServerScopeService['resolve']>[0];

/** A contract's service id, whether it is a plain contract or an Effect contract key. */
export const contractId = (contract: unknown): string => {
  const value = contract as { name?: unknown; key?: unknown; po?: { id?: unknown } };
  if (typeof value.po?.id === 'string') return value.po.id;
  if (typeof value.name === 'string') return value.name;
  return String(value.key);
};

export interface FakeScope extends Pick<PoServerScopeService, 'resolve' | 'follow' | 'provide' | 'level'> {
  /** Binds `value` under `id`, attaching every follower; `undefined` withdraws it. */
  set(id: string, value: unknown): void;
  /** What this runtime published under `id`. */
  provided(id: string): unknown;
}

/** An in-memory scope service: bound values by id, followers that reattach on change, and recorded provides. */
export function fakeScope(
  initial: Record<string, unknown> = {},
  level: PoServerScopeService['level'] = 'session',
): FakeScope {
  const values = new Map<string, unknown>(Object.entries(initial));
  const provided = new Map<string, unknown>();
  const followers = new Map<
    string,
    Set<{ attach: (value: unknown) => (() => void) | void; cleanup?: (() => void) | void }>
  >();
  const reattach = (id: string) => {
    for (const follower of followers.get(id) ?? []) {
      follower.cleanup?.();
      follower.cleanup = undefined;
      const value = values.get(id);
      if (value !== undefined) follower.cleanup = follower.attach(value);
    }
  };
  return {
    level,
    resolve: (<T>(contract: Contract) =>
      values.get(contractId(contract)) as T | undefined) as PoServerScopeService['resolve'],
    follow: ((contract: Contract, attach: (value: unknown) => (() => void) | void) => {
      const id = contractId(contract);
      const follower: { attach: typeof attach; cleanup?: (() => void) | void } = { attach };
      const set = followers.get(id) ?? new Set();
      followers.set(id, set);
      set.add(follower);
      const value = values.get(id);
      if (value !== undefined) follower.cleanup = attach(value);
      return () => {
        set.delete(follower);
        follower.cleanup?.();
      };
    }) as PoServerScopeService['follow'],
    provide: (async (contract: Contract, value: unknown) => {
      const id = contractId(contract);
      provided.set(id, value);
      return async () => {
        if (provided.get(id) === value) provided.delete(id);
      };
    }) as PoServerScopeService['provide'],
    set(id, value) {
      if (value === undefined) values.delete(id);
      else values.set(id, value);
      reattach(id);
    },
    provided: (id) => provided.get(id),
  };
}
