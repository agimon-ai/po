/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`.
 *
 * Design target for Session MCP on the phone: an "MCP clients" row in the
 * composer's Insert sheet opens this page, listing this session's MCP clients.
 * The phone sees and revokes them; connecting new ones stays on the computer.
 * The sheet's own header and back control belong to the app, not this page.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { ScrollView } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type { SessionMcpClient } from '../../../types/sessionMcp';
import type { SessionMcpClientsModel } from './SessionMcpClientsView.native';
import { SessionMcpInsertView } from './SessionMcpInsertPanel.native';

type Scheme = 'dark' | 'light';

const CLIENTS: SessionMcpClient[] = [
  {
    clientId: 'c1',
    name: 'ChatGPT',
    redirectUri: '',
    tokenEndpointAuthMethod: 'url_token',
    createdAt: 0,
    scope: 'session',
    routing: 'conversation',
    tools: [],
    skills: [],
    audience: '',
  },
  {
    clientId: 'c2',
    name: 'Claude Desktop',
    redirectUri: '',
    tokenEndpointAuthMethod: 'api_key',
    toolPrefix: 'po',
    createdAt: 0,
    scope: 'restricted',
    routing: 'conversation',
    tools: [],
    skills: [],
    audience: '',
  },
];

function Target({ scheme = 'dark', ...model }: Partial<SessionMcpClientsModel> & { scheme?: Scheme }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={{ width: 393 }}>
        <SessionMcpInsertView error="" busy={false} revoke={() => undefined} {...model} />
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'SessionMcp/Insert page (native)',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = { render: () => <Target clients={CLIENTS} /> };
export const PlaygroundLight = { render: () => <Target scheme="light" clients={CLIENTS} /> };
export const Loading = { render: () => <Target /> };
export const Empty = { render: () => <Target clients={[]} /> };
export const RevokeFailed = {
  render: () => <Target clients={CLIENTS.slice(0, 1)} error="Po answered 500." />,
};
