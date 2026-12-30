import type { ReactNode } from 'react';

import { renderRegion } from '../lib/pluginSlotProps';
import { usePluginSlotProps } from '../stores/usePluginSlotProps';

/**
 * A part of the cockpit a person's own package may wrap: its fills receive `children`, the
 * host's part, and decorate or replace it. With no fills it renders `children` unchanged, so a
 * template looks exactly as before until someone customises it.
 */
export function Region({
  slot,
  sessionId,
  children,
}: {
  slot: string;
  sessionId: string | null;
  children?: ReactNode;
}) {
  const props = usePluginSlotProps(sessionId);
  return <>{renderRegion(slot, children ?? null, props, sessionId)}</>;
}
