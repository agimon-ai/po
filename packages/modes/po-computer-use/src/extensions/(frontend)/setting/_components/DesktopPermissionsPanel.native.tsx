import type { SettingsPanelProps } from '@agimon-ai/po-core/native';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import type { DesktopPermission } from '../../../../types/desktopPermissions';
import { readDesktopPermissions, type DesktopPermissionsViewState } from '../_lib/desktopPermissions.native';
import { DesktopPermissionsView } from './DesktopPermissionsView.native';

export function DesktopPermissionsPanel({ request, requestWithStepUp }: SettingsPanelProps) {
  const [state, setState] = useState<DesktopPermissionsViewState>({
    status: 'loading',
  });
  const generation = useRef(0);
  const busy = useRef(false);

  const run = useCallback(
    async (permission?: DesktopPermission) => {
      if (busy.current) return;
      busy.current = true;
      const version = ++generation.current;
      setState((current) =>
        permission !== undefined && current.status === 'ready'
          ? { ...current, asking: permission }
          : { status: 'loading' },
      );
      const next = await readDesktopPermissions(permission === undefined ? request : requestWithStepUp, permission);
      if (generation.current !== version) return;
      busy.current = false;
      setState(next);
    },
    [request, requestWithStepUp],
  );

  useEffect(() => {
    // Read macOS on mount and when returning from its permission prompt or System Settings.
    // oxlint-disable-next-line react/set-state-in-effect
    void run();
    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') void run();
    });
    return () => {
      generation.current += 1;
      busy.current = false;
      subscription.remove();
    };
  }, [run]);

  return (
    <DesktopPermissionsView state={state} onAsk={(permission) => void run(permission)} onRefresh={() => void run()} />
  );
}
