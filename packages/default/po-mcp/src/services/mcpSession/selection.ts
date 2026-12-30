import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_CONTRACT, type SessionEnvironment } from '@agimon-ai/po-environment/contract';

/** Notifications cover every session. Rebuild only if this session's authoritative selection moved. */
export function createMcpSelection() {
  let environment: SessionEnvironment | undefined;
  let stop: (() => void) | undefined;
  let key: string | undefined;
  let environmentId: string | undefined;
  let environmentLabel: string | undefined;
  let epoch = 0;
  let withdrawn = false;
  const listeners = new Set<() => void>();
  const invalidate = () => {
    epoch++;
    for (const listener of listeners) listener();
  };
  const detach = () => {
    const unsubscribe = stop;
    stop = undefined;
    unsubscribe?.();
  };
  const attach = (service: SessionEnvironment) => {
    if (stop) return;
    stop = service.subscribe(() => {
      if (environment !== service || withdrawn) return;
      const version = epoch;
      void check(version).catch(() => {
        if (environment === service && version === epoch) invalidate();
      });
    });
  };
  const check = async (expected: number) => {
    const stale = () => {
      throw new Error('MCP environment changed. Start a new action.');
    };
    if (withdrawn || expected !== epoch) return stale();
    const active = environment;
    if (!active) return;
    attach(active);
    const current = await active.current();
    if (withdrawn || environment !== active || expected !== epoch) return stale();
    environmentId = current.profile.id;
    environmentLabel = current.profile.label;
    const next = JSON.stringify([current.profile.id, current.generation]);
    if (key !== undefined && next !== key) {
      key = next;
      invalidate();
      return stale();
    }
    key = next;
  };
  return {
    invalidate,
    currentKey: () => key,
    environmentId: () => environmentId,
    environmentLabel: () => (environmentId ? environmentLabel : undefined),
    mount(scope: PoServerScopeService) {
      let mounted = true;
      const release = scope.follow(PO_ENVIRONMENT_CONTRACT, (service) => {
        detach();
        withdrawn = false;
        environment = service;
        key = undefined;
        environmentId = undefined;
        attach(service);
        invalidate();
        // Best-effort eager baseline read; catalog-not-ready errors are handled on the next event or check().
        const version = epoch;
        void check(version).catch(() => undefined);
        return () => {
          detach();
          if (environment === service) {
            environment = undefined;
            key = undefined;
            environmentId = undefined;
            withdrawn = true;
            if (mounted) invalidate();
          }
        };
      });
      return () => {
        mounted = false;
        withdrawn = true;
        epoch++;
        detach();
        release();
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    capture() {
      const expected = epoch;
      return () => check(expected);
    },
  };
}
export type McpSelection = ReturnType<typeof createMcpSelection>;
