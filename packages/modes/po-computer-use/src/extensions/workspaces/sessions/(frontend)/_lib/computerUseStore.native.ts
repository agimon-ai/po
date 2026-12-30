import { defineSessionStore, liveDesktopConsent } from '@agimon-ai/po-core/native';

import type { ComputerUseSessionView } from '../../../../../types/computerUseApi';
import { createComputerUseStore } from './computerUseSession';
export type { ComputerUseSession } from './computerUseSession';

export const { computerUse, computerUseChannel } = createComputerUseStore(defineSessionStore, liveDesktopConsent);

/** Revision zero must hydrate the empty selector once; equal status polls then retain identity. */
export function updateComputerUseState(sessionId: string, state: ComputerUseSessionView) {
  computerUse.update(sessionId, (current) =>
    current.state.sessionId === '' || state.revision > current.state.revision ? { ...current, state } : current,
  );
}
