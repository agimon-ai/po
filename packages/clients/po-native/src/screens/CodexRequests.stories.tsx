import { currentLocale, registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/native';
import type { ProviderAuthSummary } from '@agimon-ai/po-web-dashboard/types';
import { useLayoutEffect } from 'react';

import { PhoneFrame } from './designFrame';
import { ProvidersScreen } from './ProvidersScreen';

type State = 'connected' | 'disconnected' | 'reauthorize';

function CodexRequests({
  state = 'connected',
  narrow = false,
  empty = false,
  showActions = false,
}: {
  state?: State;
  narrow?: boolean;
  empty?: boolean;
  showActions?: boolean;
}) {
  useLayoutEffect(() => {
    if (!narrow) return;
    const previous = currentLocale();
    const unregister = registerLocaleCatalog('de', {
      'native.settings.providers': 'Anbieter',
      'native.providers.appliesTo': 'Gilt für {host}',
      'native.providers.storageCaption': 'Anmeldedaten bleiben auf {host}.',
      'native.providers.chatModels': 'Chatmodellanbieter',
      'native.providers.chatModelsDesc': 'Verbinde Anbieter, die Chatmodelle auf {host} bereitstellen.',
      'native.providers.connectedBadge': 'Verbunden',
      'native.providers.signedInStored.oauth': 'Mit OAuth angemeldet, auf deinem Computer gespeichert.',
      'native.providers.shared': 'Freigegeben. Freigabe auf diesem Computer ändern.',
      'providers.requests.search': 'Websuche',
      'providers.requests.images': 'Bilderstellung',
      'providers.requests.voice': 'Sprachsteuerung',
      'providers.requests.list': '{first} und {last}',
      'providers.requests.many': '{plugins} benötigen Zugriff, um Konnektoren zu lesen und aufzurufen.',
      'native.providers.reauthorize': 'Melde dich erneut an, um diesen Zugriff zu erlauben.',
      'native.providers.addProvider': 'Chatmodellanbieter hinzufügen',
      'native.providers.search': 'Anbieter suchen',
      'native.providers.action.oauth': 'Anmelden',
      'native.providers.action.apiKey': 'API-Schlüssel',
      'native.providers.rowActions': 'Aktionen für {name}',
    });
    setLocale('de');
    return () => {
      unregister();
      setLocale(previous);
    };
  }, [narrow]);
  const connected = state !== 'disconnected';
  const provider: ProviderAuthSummary = {
    id: 'openai-codex',
    name: 'OpenAI Codex',
    methods: [{ type: 'oauth', label: 'Sign in' }],
    ...(connected ? { authenticated: { type: 'oauth', source: 'stored' } } : {}),
    poFeatures: {
      status: state === 'reauthorize' ? 'missing_scope' : connected ? 'ready' : 'signed_out',
      requests: empty
        ? []
        : [
            {
              capability: 'connectors',
              scopes: ['api.connectors.read', 'api.connectors.invoke'],
              pluginIds:
                !connected && !narrow
                  ? ['@agimon-ai/po-voice']
                  : ['@agimon-ai/po-web-search', '@agimon-ai/po-image-gen', '@agimon-ai/po-voice'],
            },
          ],
    },
  };
  const noop = () => undefined;
  return (
    <PhoneFrame scheme={narrow ? 'dark' : 'light'} width={narrow ? 320 : 402} height={narrow ? 700 : 852}>
      <ProvidersScreen
        providers={[provider, { id: 'openai', name: 'OpenAI', methods: [{ type: 'api_key', label: 'API key' }] }]}
        sharing={{ providers: [{ id: provider.id, shared: true }], peers: [] }}
        error=""
        flow={null}
        busy={false}
        hostLabel="Studio Mac"
        initialActionProviderId={showActions ? provider.id : undefined}
        begin={noop}
        answer={noop}
        cancel={noop}
        close={noop}
        signOut={noop}
        onRetry={noop}
      />
    </PhoneFrame>
  );
}
export const meta = {
  title: 'Native/Design/Codex requests',
  component: CodexRequests,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <CodexRequests /> };
export const Disconnected = { render: () => <CodexRequests state="disconnected" /> };
export const Reauthorization = { render: () => <CodexRequests state="reauthorize" /> };
export const ReauthorizationActions = { render: () => <CodexRequests state="reauthorize" showActions /> };
export const NoRequests = { render: () => <CodexRequests empty /> };
export const NarrowConnected = { render: () => <CodexRequests narrow /> };
export const NarrowDisconnected = { render: () => <CodexRequests narrow state="disconnected" /> };
export const NarrowReauthorization = { render: () => <CodexRequests narrow state="reauthorize" /> };
