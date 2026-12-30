import type { ChildConversationSpec } from '@agimon-ai/po-core/web';
import { createContext, type ReactNode } from 'react';

import type { bindSessionActivityRenderer } from './sessionActivityRenderer';
import type { bindSessionTranscriptRenderer } from './sessionTranscriptRenderer';
import type { bindThreadRenderer } from './threadRenderer';

export interface DashboardRenderers {
  childConversation?: (ownerSessionId: string, spec: ChildConversationSpec) => ReactNode;
  thread: Parameters<typeof bindThreadRenderer>[0];
  activity: Parameters<typeof bindSessionActivityRenderer>[0];
  transcript: Parameters<typeof bindSessionTranscriptRenderer>[0];
}

/** Renderers belong to an app tree, not the durable runtime or an abandoned React render. */
export const DashboardRendererContext = createContext<DashboardRenderers | null>(null);
export const DashboardRendererProvider = DashboardRendererContext.Provider;
