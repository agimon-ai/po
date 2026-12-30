import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

import { iosActivityChannel } from '../types/iosUi';
import { iosSettingsMethod } from './iosSettingsMethods';
import { IosActivitySchema, iosFrameMethod, iosShareBuildMethod, iosStatusMethod } from './iosUiMethods';

export const apiContracts = defineApiContract({
  version: 1,
  http: [],
  dynamic: [],
  sockets: [
    ...[iosStatusMethod, iosFrameMethod, iosShareBuildMethod].map((method) => ({
      id: `ios.${method.method}`,
      scope: 'session' as const,
      service: method.service,
      member: method.method,
      kind: 'method' as const,
      direction: 'client-to-server' as const,
      description: `Session-owned iOS ${method.method}.`,
      input: method.input,
      output: method.output,
    })),
    {
      id: 'ios.settings',
      scope: 'host',
      service: iosSettingsMethod.service,
      member: iosSettingsMethod.method,
      kind: 'method',
      direction: 'client-to-server',
      description: 'Applied iOS configuration and discovered inventory.',
      input: iosSettingsMethod.input,
      output: iosSettingsMethod.output,
    },
    {
      id: 'ios.activity',
      scope: 'session',
      service: 'po.hub',
      member: iosActivityChannel,
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Real session iOS devices and registered build metadata.',
      input: IosActivitySchema,
    },
  ],
});
export default apiContracts;
