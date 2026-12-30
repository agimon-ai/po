import { currentLocale, registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { SettingsCard } from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import type { ProviderAuthSummary } from '../../../types/auth';
import { storyTheme } from '../../components/Story.fixture.tsx';
import { AvailableRow, ConnectedRow } from './ProviderSettings';

const requests = ['@agimon-ai/po-web-search', '@agimon-ai/po-image-gen', '@agimon-ai/po-voice'];
const germanCatalog = {
  'providers.requests.many':
    'Websuche, Bilderzeugung und Sprachsteuerung möchten Informationen zu Konnektoren lesen und deren Funktionen aufrufen.',
  'webDashboard.settings.providers.connectedBadge': 'Verbunden',
  'webDashboard.settings.providers.status.stored': 'Mit OAuth angemeldet, auf diesem Computer gespeichert',
  'webDashboard.settings.providers.share': 'Freigeben',
  'webDashboard.settings.providers.shareProvider': 'OpenAI Codex freigeben',
  'webDashboard.settings.providers.rowActions': 'Aktionen für OpenAI Codex',
  'webDashboard.settings.providers.requestAgain': 'Wähle im Menü „Erneut anmelden“, um diesen Zugriff anzufordern.',
  'webDashboard.settings.providers.signInAgain': 'Erneut anmelden',
  'webDashboard.settings.providers.signOut': 'Abmelden',
  'webDashboard.settings.providers.action.oauth': 'Anmelden',
};

function CodexRequests({
  state = 'connected',
  request = requests,
  german = false,
}: {
  state?: 'connected' | 'disconnected' | 'reauthorize';
  request?: string[];
  german?: boolean;
}) {
  const connected = state !== 'disconnected';
  useEffect(() => {
    const previous = currentLocale();
    const remove = registerLocaleCatalog('de', germanCatalog);
    setLocale(german ? 'de' : 'en');
    return () => {
      remove();
      setLocale(previous);
    };
  }, [german]);
  const provider: ProviderAuthSummary = {
    id: 'openai-codex',
    name: 'OpenAI Codex',
    methods: [{ type: 'oauth', label: 'Browser sign-in' }],
    ...(connected ? { authenticated: { type: 'oauth', source: 'stored' } } : {}),
    poFeatures: {
      status: state === 'reauthorize' ? 'missing_scope' : connected ? 'ready' : 'signed_out',
      requests: request.length
        ? [{ capability: 'connectors', pluginIds: request, scopes: ['api.connectors.read', 'api.connectors.invoke'] }]
        : [],
    },
  };
  return (
    <main
      lang={german ? 'de' : 'en'}
      style={storyTheme('light')}
      className="min-h-screen bg-po-bg p-4 font-sans text-po-text sm:p-8"
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-3">
        <h2 className="text-base font-semibold text-po-hi">
          {connected
            ? german
              ? 'Modellanbieter'
              : 'Model providers'
            : german
              ? 'Anbieter hinzufügen'
              : 'Add a provider'}
        </h2>
        <SettingsCard asChild>
          <ul>
            {connected ? (
              <ConnectedRow
                provider={provider}
                busy={false}
                sharing={{ shared: false, editable: true }}
                onLogin={() => {}}
                onLogout={() => {}}
              />
            ) : (
              <AvailableRow provider={provider} busy={false} readOnly={false} onLogin={() => {}} />
            )}
          </ul>
        </SettingsCard>
      </div>
    </main>
  );
}
export const meta = {
  title: 'Web/Settings/Codex requests',
  component: CodexRequests,
  tags: ['style-system'],
};
export default meta;
export const Playground = { render: () => <CodexRequests /> };
export const Disconnected = { render: () => <CodexRequests state="disconnected" /> };
export const Reauthorization = { render: () => <CodexRequests state="reauthorize" /> };
export const NoRequests = { render: () => <CodexRequests request={[]} /> };
export const VoiceOnly = { render: () => <CodexRequests request={['@agimon-ai/po-voice']} /> };
export const ConnectedLong = { render: () => <CodexRequests german /> };
export const DisconnectedLong = { render: () => <CodexRequests german state="disconnected" /> };
export const ReauthorizationLong = { render: () => <CodexRequests german state="reauthorize" /> };
