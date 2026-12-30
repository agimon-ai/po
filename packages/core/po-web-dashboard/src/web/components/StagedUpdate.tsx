import { useT } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useState, type ReactElement } from 'react';

import { webPluginCompositionStore } from '../lib/pluginCompositions';
import { applyStagedUpdate } from '../lib/stagedUpdate';

export type StagedUpdatePhase = 'ready' | 'applying' | 'reloading' | 'failed';

export interface StagedUpdateControl {
  /** The accessible name and tooltip, which also says when applying failed. */
  readonly label: string;
  readonly phase: StagedUpdatePhase;
  /** True from the click until the page reloads or the update fails; a click does nothing meanwhile. */
  readonly busy: boolean;
  readonly apply: () => void;
}

/**
 * The control that applies an update background sync staged, shown only while one waits. The caller
 * draws the button so it matches its neighbours.
 */
export function StagedUpdate({
  children,
  available,
  initialPhase = 'ready',
  onApply = applyStagedUpdate,
}: {
  children: (control: StagedUpdateControl) => ReactElement;
  /** Overrides the host's state, as a story shows it. */
  available?: boolean;
  /** The phase to start in, as a story shows it. */
  initialPhase?: StagedUpdatePhase;
  onApply?: () => Promise<void>;
}) {
  const t = useT();
  const staged = useStore(webPluginCompositionStore, (state) => state.stagedUpdate === true);
  const [phase, setPhase] = useState<StagedUpdatePhase>(initialPhase);
  // The host clears its flag before the page reloads, so an update being applied stays visible.
  const busy = phase === 'applying' || phase === 'reloading';
  if (!(available ?? staged) && !busy) return null;
  const label = {
    ready: t('webDashboard.stagedUpdate.ready', 'Update ready. Apply and reload'),
    applying: t('webDashboard.stagedUpdate.applying', 'Applying update'),
    reloading: t('webDashboard.stagedUpdate.reloading', 'Update applied. Reloading'),
    failed: t('webDashboard.stagedUpdate.failed', 'Update failed. Try again'),
  }[phase];
  const apply = (): void => {
    if (busy) return;
    setPhase('applying');
    void onApply().then(
      () => setPhase('reloading'),
      () => setPhase('failed'),
    );
  };
  return children({ label, phase, busy, apply });
}
