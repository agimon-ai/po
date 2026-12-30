import type { NativeTemplateFile } from '@agimon-ai/po-core/native';

import { ElegantChildConversation, ElegantSession } from '../_components/ElegantSession.native';
import { ElegantSessions } from '../_components/ElegantSessions.native';

/** The phone half of Elegant: a quiet session list and a focused conversation. */
export const elegantNativeTemplate = {
  label: 'Elegant',
  description: 'A quiet session list and a focused conversation: activity folds under each message.',
  translateCopy: (t) => ({
    label: t('templateElegant.layout.label', 'Elegant'),
    description: t(
      'templateElegant.nativeLayout.description',
      'A quiet session list and a focused conversation: activity folds under each message.',
    ),
  }),
  contractVersion: 2,
  screens: { sessions: ElegantSessions, session: ElegantSession, childConversation: ElegantChildConversation },
} satisfies NativeTemplateFile;
