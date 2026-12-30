import { defineSessionStore, liveDesktopConsent } from '@agimon-ai/po-core/web';

import { createComputerUseStore } from './computerUseSession';
export type { ComputerUseSession } from './computerUseSession';

export const { computerUse, computerUseChannel } = createComputerUseStore(defineSessionStore, liveDesktopConsent);
