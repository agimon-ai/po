import type { ProviderAuthSummary } from '@agimon-ai/po-web-dashboard/types';

import { PhoneFrame } from './designFrame';
import { ProvidersScreen } from './ProvidersScreen';

interface NativeTargetProps {
  scheme?: 'light' | 'dark';
  zeroModelHost?: boolean;
  initialSheetOpen?: boolean;
}

const OAUTH_METHOD = { type: 'oauth' as const, label: 'Browser sign-in' };

const PEERS = [
  { hostId: 'studio', machineName: 'Studio Mac', status: 'ok' as const },
  { hostId: 'laptop', machineName: 'Travel laptop', status: 'unreachable' as const },
  { hostId: 'desk', status: 'no-https' as const },
];

function NativeProvidersTarget({
  scheme = 'light',
  zeroModelHost = false,
  initialSheetOpen = false,
}: NativeTargetProps) {
  const models: ProviderAuthSummary[] = zeroModelHost
    ? []
    : [
        {
          id: 'openai-codex',
          name: 'OpenAI Codex',
          methods: [OAUTH_METHOD],
          authenticated: { type: 'oauth', source: 'stored' },
        },
        { id: 'anthropic', name: 'Anthropic', methods: [OAUTH_METHOD] },
        { id: 'google', name: 'Google', methods: [OAUTH_METHOD] },
      ];

  const noop = () => undefined;

  return (
    <PhoneFrame scheme={scheme} width={402} height={852}>
      <ProvidersScreen
        providers={models}
        sharing={
          zeroModelHost
            ? null
            : {
                providers: [{ id: 'openai-codex', shared: true }],
                peers: PEERS,
              }
        }
        error=""
        flow={null}
        busy={false}
        hostLabel="Studio Mac"
        initialActionProviderId={initialSheetOpen ? 'openai-codex' : undefined}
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
  title: 'Native/Design/Provider sharing',
  component: ProvidersScreen,
  tags: ['style-system', 'native'],
};
export default meta;

export const Playground = { render: () => <NativeProvidersTarget /> };
export const Dark = { render: () => <NativeProvidersTarget scheme="dark" /> };
export const OverflowSheetOpen = {
  render: () => <NativeProvidersTarget initialSheetOpen />,
};
export const ZeroModelHost = {
  render: () => <NativeProvidersTarget zeroModelHost />,
};
