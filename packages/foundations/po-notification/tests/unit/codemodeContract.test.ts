import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createNotificationSettingsNamespace } from '../../src/services/notificationSettingsNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the NotificationSettings discovery contract', () => {
  const namespace = createNotificationSettingsNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
