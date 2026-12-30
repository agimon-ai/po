import { createApiClient, sessionApiAddress, useT, type SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useMemo } from 'react';

import { routes } from '../../../types/apiRoutes';
import { pickWebAvatar } from '../_lib/pickWebAvatar.web';
import { useMyProfile } from '../_lib/useMyProfile';
import { MyProfile } from './MyProfile';

export function MyProfileSettings({ requestWithStepUp, isSignedInWorkerOrigin }: SettingsPanelProps) {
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
  const profile = useMyProfile(api, t, pickWebAvatar);
  return <MyProfile {...profile} accountBacked={isSignedInWorkerOrigin || profile.accountBacked} embedded />;
}
