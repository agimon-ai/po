/*
 * Design target for adding an MCP server from the phone, now rendered by the real screen: the
 * Settings, MCP servers list with the Add server sheet over it. The approved mockup images in
 * tmp/design-evidence/mcp-add-server-2026-10-18 are the fidelity baseline. Runtime code never imports it.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { McpConfiguredServer } from '../services/settingsApi';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { type McpServerDraft, McpServersScreen } from './McpServersScreen';

type State = 'remote' | 'localUntrusted' | 'localTrusted' | 'invalid' | 'closed';

const SERVERS: McpConfiguredServer[] = [
  { name: 'linear', kind: 'remote', target: 'https://mcp.linear.app/mcp' },
  { name: 'github', kind: 'remote', target: 'https://api.githubcopilot.com/mcp' },
  { name: 'sentry', kind: 'local', target: 'npx' },
];

const LOCAL: McpServerDraft = {
  kind: 'local',
  name: 'filesystem',
  command: 'npx',
  args: '-y\n@modelcontextprotocol/server-filesystem\n.',
};

const DRAFTS: Record<State, McpServerDraft> = {
  remote: { name: 'personal', url: 'https://mcp.example.com/mcp' },
  localUntrusted: LOCAL,
  localTrusted: { ...LOCAL, trusted: true },
  invalid: { name: 'linear', url: 'https://mcp.example.com/mcp' },
  closed: {},
};

function McpServersSettings({ state, scheme }: { state: State; scheme?: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      {/* The app's navigator paints this background behind every Settings screen. */}
      <View style={styles.screen}>
        <McpServersScreen
          servers={SERVERS}
          error=""
          adding={state !== 'closed'}
          pending={false}
          addError=""
          openAdd={() => undefined}
          closeAdd={() => undefined}
          submit={() => undefined}
          onRetry={() => undefined}
          draft={DRAFTS[state]}
        />
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Design/McpAddServer',
  component: McpServersSettings,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <McpServersSettings state="remote" /> };
export const LocalUntrusted = { render: () => <McpServersSettings state="localUntrusted" /> };
export const LocalTrusted = { render: () => <McpServersSettings state="localTrusted" /> };
export const Invalid = { render: () => <McpServersSettings state="invalid" /> };
export const Light = { render: () => <McpServersSettings state="remote" scheme="light" /> };
export const List = { render: () => <McpServersSettings state="closed" /> };

const styles = StyleSheet.create((theme) => ({ screen: { flex: 1, backgroundColor: theme.colors.bg } }));
