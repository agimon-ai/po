import { createApiClient, sessionApiAddress, useT, type ApiTransport } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { SettingsHeader, SettingsTitle } from '@agimon-ai/po-web-components';
import type { CSSProperties } from 'react';

import { routes } from '../../../types/apiRoutes';
import { CloudProfiles } from './CloudProfiles';

const meta = { title: 'Web/Profile/CloudProfilesRuntime', tags: ['style-system'] };
export default meta;
const transport: ApiTransport = async (path) => {
  const scope = new URL(path, 'https://preview.invalid').searchParams.get('scope') ?? 'org';
  return Response.json({
    profiles: [
      {
        name: 'rhea',
        identity: {
          name: 'Rhea',
          role:
            scope === 'member'
              ? 'Your systems architect. Only you can use this profile.'
              : 'Shared systems architect for the org.',
        },
        origin: 'personal',
        sourceId: 'files',
        kind: 'explicit',
        isDefault: true,
        editableSections: ['identity', 'playbook'],
      },
    ],
    default: { name: 'rhea', scope, available: true, from: 'personal' },
    defaultRevision: 'v1',
    readiness: 'ready',
  });
};
const api = createApiClient(routes, {
  scopes: ['host'],
  basePath: 'profile',
  sessionAddress: sessionApiAddress,
  transport,
});
/** Production surface with a deterministic transport, never imported by runtime code. */
function RuntimeAdminList({ embedded = false }: { embedded?: boolean }) {
  const t = useT();
  const dark = typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches;
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      className="min-h-screen w-screen bg-po-bg text-base text-po-text"
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
    >
      {embedded && (
        <SettingsHeader>
          <SettingsTitle>{t('profile.ui.profiles', 'Profiles')}</SettingsTitle>
        </SettingsHeader>
      )}
      <CloudProfiles api={api.host} orgEditable embedded={embedded} />
    </div>
  );
}

export const AdminList = { render: () => <RuntimeAdminList /> };

export const EmbeddedAdminList = { render: () => <RuntimeAdminList embedded /> };
