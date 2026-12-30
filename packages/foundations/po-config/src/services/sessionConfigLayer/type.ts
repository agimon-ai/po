import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';

export type { SessionConfigOverride, SessionConfigOverrides } from '../../types/config';

/** The two journal calls the session layer needs, available on Node and on the Cloudflare edge alike. */
export type SessionConfigJournal = Pick<PoHeadlessExecutionContext['session'], 'customSnapshot' | 'appendCustomEntry'>;
