/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The sheets render open over the section, one per story, as the phone shows them.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { McpSessionToolDetail } from '../../../../../../types/webMcp';
import { McpServerSheet } from './McpServerSheet.native';
import { type McpSessionServerRow, McpSessionServers } from './McpSessionServers.native';
import { McpToolSchemaSheet } from './McpToolSchemaSheet.native';

const SERVERS: McpSessionServerRow[] = [
  {
    name: 'linear',
    state: 'connected',
    tools: [
      { name: 'linear_list_issues', tokens: 1420, active: true },
      { name: 'linear_create_issue', tokens: 980, active: true },
      { name: 'linear_search_docs', tokens: 610, active: false },
    ],
  },
  { name: 'agiflow-mcp', state: 'needs-auth', tools: [] },
  { name: 'sentry', state: 'connecting', tools: [] },
  { name: 'notion', state: 'failed', tools: [] },
  { name: 'slack', state: 'disabled', tools: [] },
];

const SECRET_SERVERS: readonly McpSessionServerRow[] = SERVERS.map((server) =>
  server.name === 'notion' ? { ...server, missingSecrets: ['notion-Authorization'] } : server,
);

const AUTH_URL = 'https://mcp.example.test/api/v1/oauth/authorize?client_id=po&response_type=code';

const DETAIL: McpSessionToolDetail = {
  server: 'linear',
  tool: 'list_issues',
  piName: 'linear_list_issues',
  description: 'List issues for a team, newest first. Filter by state or assignee.',
  inputSchema: {
    type: 'object',
    properties: { team: { type: 'string' }, state: { enum: ['open', 'closed'] }, limit: { type: 'number' } },
    required: ['team'],
  },
  tokens: 1420,
};

const noop = () => undefined;

function Section({ servers = SERVERS }: { servers?: readonly McpSessionServerRow[] }) {
  return <McpSessionServers servers={servers} onAuthorize={noop} onOpenServer={noop} onOpenTool={noop} />;
}

const meta = {
  title: 'Mcp/McpSessionServers (native)',
  component: McpSessionServers,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen}>
        <Section />
      </ScrollView>
    </PoNativeProvider>
  ),
};

function ApprovalStory({ dark, host }: { dark: boolean; host: boolean }) {
  const [session, setSession] = useState(false);
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <McpSessionServers
          servers={SERVERS.slice(0, 1)}
          approval={{ host, session }}
          onApprovalChange={setSession}
          onAuthorize={noop}
          onOpenServer={noop}
          onOpenTool={noop}
        />
      </View>
    </PoNativeProvider>
  );
}

export const SessionApproval = { render: () => <ApprovalStory dark={false} host={false} /> };
export const HostApprovalDark = { render: () => <ApprovalStory dark host /> };

export const SignIn = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Section />
        <McpServerSheet
          server={{ name: 'agiflow-mcp', state: 'needs-auth', authorizationUrl: AUTH_URL }}
          onOpenLink={noop}
          onReauthorize={noop}
          onDisconnect={noop}
          onClose={noop}
        />
      </View>
    </PoNativeProvider>
  ),
};

export const Manage = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Section />
        <McpServerSheet
          server={{ name: 'linear', state: 'connected' }}
          onOpenLink={noop}
          onReauthorize={noop}
          onDisconnect={noop}
          onClose={noop}
        />
      </View>
    </PoNativeProvider>
  ),
};

function NeedsSecretTarget({ scheme }: { scheme: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Section servers={SECRET_SERVERS} />
        <McpServerSheet
          server={{ name: 'notion', state: 'failed', missingSecrets: ['notion-Authorization'] }}
          onOpenLink={noop}
          onReauthorize={noop}
          onDisconnect={noop}
          onClose={noop}
        />
      </View>
    </PoNativeProvider>
  );
}

/** A missing `${vault:NAME}`: the phone names it and points to the web panel, with no input of its own. */
export const NeedsSecret = { render: () => <NeedsSecretTarget scheme="light" /> };

export const NeedsSecretDark = { render: () => <NeedsSecretTarget scheme="dark" /> };

export const ToolSchema = {
  render: () => (
    <PoNativeProvider>
      <View style={styles.screen}>
        <Section />
        <McpToolSchemaSheet
          target={{ piName: 'linear_list_issues', server: 'linear', inContext: true }}
          detail={DETAIL}
          onClose={noop}
        />
      </View>
    </PoNativeProvider>
  ),
};

function SequentialToolsTarget({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const servers: McpSessionServerRow[] = [
    { name: 'sign-in-needed', state: 'needs-auth', tools: [] },
    ...Array.from({ length: 4 }, (_, server) => ({
      name: `server-${server + 1}`,
      state: 'connected' as const,
      tools: Array.from({ length: 30 }, (_, tool) => ({
        name: `server_${server + 1}_tool_${tool + 1}`,
        active: tool % 2 === 0,
        tokens: 140,
      })),
    })),
  ];
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen}>
        <McpSessionServers servers={servers} onAuthorize={noop} onOpenServer={noop} onOpenTool={noop} />
      </ScrollView>
    </PoNativeProvider>
  );
}
export const SequentialTools = { render: () => <SequentialToolsTarget /> };
export const SequentialToolsLight = { render: () => <SequentialToolsTarget scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, minHeight: 852, backgroundColor: theme.colors.bg },
}));
