import { sessionApiPath } from '@agimon-ai/po-core/web';

import { voiceMediaUrl } from './clientMedia';

/** Browser compatibility API. Native callers supply their SDK-owned session root. */
export function voiceMediaClientUrl(sessionId: string, route: string, params: Record<string, string> = {}): string {
  return voiceMediaUrl(sessionApiPath(sessionId), sessionId, route, params);
}
