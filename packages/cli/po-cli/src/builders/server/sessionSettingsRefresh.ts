import { PO_CONFIG_CONTRACT, readAdmittedPoConfig, refreshPoConfigSettings } from '@agimon-ai/po-config';
import type { PoServerScope } from '@agimon-ai/po-core/serverPlugin';

import { createScopeCheckQueue } from './packageReloadCheck';

/** API saves and watcher events share a trailing refresh per live config generation. */
export function createSessionSettingsRefresh(
  notice: (message: string) => void,
  bindAsyncContext: <T extends (...args: never[]) => unknown>(fn: T) => T,
) {
  const refreshers = new Set<{ refresh: () => Promise<void>; workspaceId?: () => string | undefined }>();
  return {
    // The queued refresh belongs to the host, not the API request that saved the settings.
    configurationChanged: bindAsyncContext((blockedWorkspaceIds?: ReadonlySet<string>) => {
      for (const entry of refreshers) {
        const workspaceId = entry.workspaceId?.();
        if (workspaceId !== undefined && blockedWorkspaceIds?.has(workspaceId)) continue;
        void entry.refresh();
      }
    }),
    follow(
      scope: PoServerScope,
      atBoundary: (apply: () => Promise<void>) => Promise<void>,
      read: (root: string | undefined) => ReturnType<typeof readAdmittedPoConfig>,
      workspaceId?: () => string | undefined,
    ) {
      return scope.follow(PO_CONFIG_CONTRACT, (service) => {
        const current = () => scope.resolve(PO_CONFIG_CONTRACT)?.generation === service.generation;
        const entry = {
          refresh: createScopeCheckQueue<void>(async () => {
            if (!refreshers.has(entry)) return;
            try {
              await atBoundary(async () => {
                if (!current()) return;
                await refreshPoConfigSettings(service, () => read(service.getSnapshot().harness.root), current);
              });
            } catch (error) {
              notice('Settings kept the last good copy: ' + (error instanceof Error ? error.message : String(error)));
            }
          }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
        };
        refreshers.add(entry);
        return () => {
          refreshers.delete(entry);
        };
      });
    },
  };
}
