import { createApiClient, sessionApiAddress, useT, type SettingsPanelProps } from '@agimon-ai/po-core/native';
import { useMemo } from 'react';

import { routes } from '../../../types/apiRoutes';
import { useMyProfile } from '../_lib/useMyProfile';
import { MyProfile } from './MyProfile.native';

export function MyProfileSettings({ requestWithStepUp, pickAvatar }: SettingsPanelProps) {
  const api = useMemo(
    () =>
      createApiClient(routes, {
        scopes: ['host'],
        basePath: 'profile',
        transport: requestWithStepUp,
        sessionAddress: sessionApiAddress,
      }).host,
    [requestWithStepUp],
  );
  const t = useT();
  return <MyProfile {...useMyProfile(api, t, pickAvatar)} />;
}
