import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import type { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { PO_TOOL_SURFACE_CONTRACT, type PoToolSurfaceService } from '@agimon-ai/po-core/toolSurface';

import { PO_HELP_CONTRACT } from '../../schemas/helpService';

/** Keep package-owned Pi tools closed when Help or its session provider is absent. */
export function createPiHelpToolGate(source: string, names: readonly string[]) {
  const controlled = new Set(names);
  let active: AbortController | undefined;
  let surface: PoToolSurfaceService | undefined;
  let refresh = () => {};
  const deactivate = () => {
    active?.abort(new Error('Help tools are no longer active.'));
    active = undefined;
  };
  const bind = (scope: Pick<PoServerScope, 'follow'>): (() => void) =>
    scope.follow(PO_TOOL_SURFACE_CONTRACT, (current) => {
      surface = current;
      const restrict = (incoming: readonly string[]) =>
        active ? incoming : incoming.filter((name) => !controlled.has(name));
      const registration = current.register({
        source,
        controlledTools: [...controlled],
        attribution: PO_HELP_WHEN.attribution,
        restrict,
      });
      refresh = () => registration.update(restrict);
      // This restriction outlives the Help binding. Removing Help must not restore its tools.
      const stopHelp = scope.follow(PO_HELP_CONTRACT, (help) => {
        const synchronize = () => {
          const state = help.getSnapshot().activation;
          if (state === 'active' || state === 'degraded') active ??= new AbortController();
          else deactivate();
          registration.update(restrict);
        };
        const unsubscribe = help.subscribeSnapshot(synchronize);
        synchronize();
        return () => {
          unsubscribe();
          deactivate();
          registration.update(restrict);
        };
      });
      return () => {
        stopHelp();
        deactivate();
        if (surface === current) {
          surface = undefined;
          refresh = () => {};
        }
        registration.dispose();
      };
    });
  return {
    services: [bind],
    // Native tools have been registered by this point, including a late package mount.
    onStart(this: void) {
      refresh();
    },
    assertActive(name: string, signal?: AbortSignal): AbortSignal {
      signal?.throwIfAborted();
      if (!controlled.has(name) || !active || !surface?.active().includes(name))
        throw new Error(`Help tool '${name}' is inactive or restricted.`);
      active.signal.throwIfAborted();
      return signal ? AbortSignal.any([signal, active.signal]) : active.signal;
    },
  };
}
