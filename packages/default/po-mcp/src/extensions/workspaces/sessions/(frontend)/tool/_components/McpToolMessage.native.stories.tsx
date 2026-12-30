import { PoNativeProvider } from '@agimon-ai/po-native-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The fixtures mirror the web story's, and the props come from the contracts
 * package's own testing fixture, so a change to the tool contract breaks this story.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { McpToolDetails } from '../../../../../../types/webMcp';
import { MCP_STATUS_KEY } from '../_lib/mcpToolMatch';
import { McpToolMessage } from './McpToolMessage.native';

const statuses = { [MCP_STATUS_KEY]: 'linear,github' };
const SHORT = ['LIN-4821 Cockpit metrics panel', 'LIN-4822 Prompt library dialog'].join('\n');
const details: McpToolDetails = {
  server: 'linear',
  tool: 'list_issues',
  blocks: [
    {
      type: 'resource_link',
      uri: 'https://linear.app/po/issue/LIN-4821',
      name: 'LIN-4821',
      title: 'Cockpit metrics panel',
    },
    { type: 'structured', value: { total: 2, cursor: null, hasMore: false } },
  ],
};

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) =>
  toolMessagePropsFixture({ statuses, ...overrides }).props;

const RUNNING = props({ toolName: 'linear_list_issues', args: { team: 'po', limit: 25 }, running: true });
const COMPLETE = props({
  toolName: 'linear_list_issues',
  args: { team: 'po', limit: 25 },
  result: { content: [{ type: 'text', text: SHORT }], details },
  output: SHORT,
});
const APP = props({
  toolName: 'linear_list_issues',
  args: { team: 'po' },
  result: {
    content: [{ type: 'text', text: SHORT }],
    details: { server: 'linear', tool: 'list_issues', app: { version: 1, resourceUri: 'ui://linear/issues.html' } },
  },
  output: SHORT,
});
const FAILED = props({
  toolName: 'notion_search',
  args: { query: 'release checklist' },
  result: { content: [{ type: 'text', text: 'MCP error -32001: request timed out' }], details: null },
  output: 'MCP error -32001: request timed out',
  isError: true,
});

function Case({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.case}>
      <Text style={styles.label}>{label}</Text>
      {children}
    </View>
  );
}

const meta = {
  title: 'Mcp/McpToolMessage (native)',
  component: McpToolMessage,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.stack}>
        <Case label="Running, collapsed">
          <McpToolMessage {...RUNNING} />
        </Case>
        <Case label="Completed, expanded: input then output">
          <McpToolMessage {...COMPLETE} defaultExpanded />
        </Case>
        <Case label="Completed, collapsed">
          <McpToolMessage {...COMPLETE} />
        </Case>
        <Case label="An MCP App, which runs on the computer">
          <McpToolMessage {...APP} />
        </Case>
        <Case label="Failed, collapsed">
          <McpToolMessage {...FAILED} />
        </Case>
      </ScrollView>
    </PoNativeProvider>
  ),
};

export const Failed = {
  render: () => (
    <PoNativeProvider>
      <View style={[styles.screen, styles.stack]}>
        <McpToolMessage {...FAILED} defaultExpanded />
      </View>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  stack: { gap: theme.spacing(6), padding: theme.spacing(4) },
  case: { gap: theme.spacing(2) },
  label: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
}));
