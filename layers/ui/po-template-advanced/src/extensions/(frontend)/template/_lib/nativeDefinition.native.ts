import type { NativeTemplateFile } from '@agimon-ai/po-core/native';
import { ChildConversationScreen, SessionScreen, SessionsScreen } from '@agimon-ai/po-native-dashboard';

/** The phone half of Advanced: the shared session list and conversation in their cockpit look. */
export const advancedNativeTemplate = {
  label: 'Advanced',
  description: 'Workspace-grouped session cards, matching the cockpit rail.',
  translateCopy: (t) => ({
    label: t('templateAdvanced.layout.label', 'Advanced'),
    description: t(
      'templateAdvanced.nativeLayout.description',
      'Workspace-grouped session cards, matching the cockpit rail.',
    ),
  }),
  contractVersion: 2,
  screens: { sessions: SessionsScreen, session: SessionScreen, childConversation: ChildConversationScreen },
} satisfies NativeTemplateFile;
