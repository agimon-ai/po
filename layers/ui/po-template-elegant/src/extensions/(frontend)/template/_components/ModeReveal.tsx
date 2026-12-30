import { resolveModes, pluginActivityGroups, useActiveSession, useDockFaces } from '@agimon-ai/po-web-dashboard';
import { useEffect, useRef } from 'react';

import { offModes, revealedTab } from '../_lib/modeReveal';

/**
 * Opens Activity on a mode's tab the moment the mode turns on, from the settings panel, a shortcut
 * or the agent, so its work is in view rather than behind a closed dock. Renders nothing; it sits
 * apart so status updates re-render only this, not the conversation frame.
 */
export function ModeReveal({ sessionId, onReveal }: { sessionId: string | null; onReveal: (tab: string) => void }) {
  const statuses = useActiveSession((state) => state.statuses);
  const widgets = useActiveSession((state) => state.widgets);
  const catalog = useActiveSession((state) => state.modes);
  const faces = useDockFaces(sessionId);
  const previous = useRef<{ sessionId: string | null; off: ReadonlySet<string> } | undefined>(undefined);
  useEffect(() => {
    const modes = resolveModes(statuses, widgets, catalog);
    const before = previous.current;
    previous.current = { sessionId, off: offModes(modes) };
    // A session just focused is not news: only a change seen while it stays focused reveals.
    if (before?.sessionId !== sessionId) return;
    const tab = revealedTab(before.off, modes, faces, pluginActivityGroups(sessionId));
    if (tab !== null) onReveal(tab);
  }, [sessionId, statuses, widgets, catalog, faces, onReveal]);
  return null;
}
