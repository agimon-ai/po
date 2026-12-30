import type { NativeTemplateSessionsProps } from '@agimon-ai/po-core/native';
import { SessionsScreen } from '@agimon-ai/po-native-dashboard';

/** The phone's session list in the Elegant rail's look: chat-list rows under quiet workspace labels. */
export function ElegantSessions(props: NativeTemplateSessionsProps) {
  return <SessionsScreen {...props} quiet />;
}
