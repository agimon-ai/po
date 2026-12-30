/** Approved native MCP target, now exercising the runtime renderer. Keep mockup until runtime/fidelity acceptance. */
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { ScrollView } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../../types/unistyles.native';
import type { McpToolDetails } from '../../../../../../types/webMcp';
import { McpToolMessage } from './McpToolMessage.native';

const PHONE_WIDTH = 402;
const PHONE_HEIGHT = 852;
// Existing Markdown story fixture: a bundled PNG, no remote image service.
const IMAGE =
  'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAvklEQVR42u3RMRGAMBBFwaijpkZE6qsRETmRgQ4qanT8m515Ct6Ob5caNywALMACLMACLMACDFiABViABViABRiwACsQ+F1TjQMMWIAFWIAFWIAFGLAAC7AAC7AACzBgAVYi8DNLjQMMWIAFWIAFWIAFGLAAC7AAC7AACzBgAVYi8LpuNQ4wYAEWYAEWYAEWYMACLMACLMACLMCABViJwMdZahxgwAIswAIswAIswIAFWIAFWIAFWIABC7AC+wHcDRCDtrTwhwAAAABJRU5ErkJggg==';
const OUTPUT = Array.from(
  { length: 70 },
  (_, index) => `LIN-${4821 + index} ${index === 0 ? 'Native UI audit' : `Follow-up issue ${index + 1}`}`,
).join('\n');
const RESOURCE = Array.from(
  { length: 80 },
  (_, index) => `Record ${index + 1}: ${'Complete resource text. '.repeat(index === 0 ? 80 : 1)}`,
).join('\n');
const DETAILS: McpToolDetails = {
  server: 'linear',
  tool: 'list_issues',
  blocks: [
    { type: 'resource_link', uri: 'https://linear.app/po/issue/LIN-4821', name: 'LIN-4821', title: 'Native UI audit' },
    {
      type: 'structured',
      value: { total: 70, hasMore: false, notes: 'All structured text stays reachable. '.repeat(80) },
    },
    { type: 'resource', uri: 'file:///reports/issues.txt', mimeType: 'text/plain', text: RESOURCE },
    {
      type: 'resource_link',
      uri: 'https://linear.app/po/issue/LIN-4822',
      name: 'LIN-4822',
      title: 'Follow-up issue 2',
    },
    { type: 'resource', uri: 'file:///reports/issues.bin', mimeType: 'application/octet-stream', blob: 'AA==' },
    { type: 'audio', data: 'AA==', mimeType: 'audio/wav' },
  ],
};
type State = 'complete' | 'running' | 'failed' | 'empty' | 'app';
function fixture(state: State, singleLine: boolean, longInput: boolean): ToolMessageRenderProps {
  const output =
    state === 'empty' || state === 'running'
      ? ''
      : state === 'failed'
        ? 'MCP error -32001: request timed out'
        : singleLine
          ? 'Complete single-line output. '.repeat(300)
          : OUTPUT;
  const details =
    state === 'app'
      ? { ...DETAILS, app: { version: 1, resourceUri: 'ui://linear/issues.html' } }
      : state === 'complete'
        ? DETAILS
        : { server: 'linear', tool: 'list_issues' };
  return toolMessagePropsFixture({
    toolName: 'linear_list_issues',
    args: { team: 'po', limit: 70, ...(longInput ? { query: RESOURCE } : {}) },
    running: state === 'running',
    isError: state === 'failed',
    output,
    result: {
      content: [
        { type: 'text', text: output },
        ...(state === 'complete'
          ? Array.from({ length: 3 }, () => ({ type: 'image' as const, data: IMAGE, mimeType: 'image/png' }))
          : []),
      ],
      details,
    },
  }).props;
}

function Target({
  scheme = 'dark',
  state = 'complete',
  singleLine = false,
  longInput = false,
  all = false,
  expanded = true,
  revealed = false,
}: {
  scheme?: 'light' | 'dark';
  revealed?: boolean;
  state?: State;
  singleLine?: boolean;
  longInput?: boolean;
  all?: boolean;
  expanded?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.phone} contentContainerStyle={styles.content}>
        <McpToolMessage
          {...fixture(state, singleLine, longInput)}
          defaultExpanded={expanded}
          initialReveal={all ? 'all' : revealed ? 'output' : 'first'}
        />
      </ScrollView>
    </PoNativeProvider>
  );
}
const meta = { title: 'Mcp/Design/Inline result (native)', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const AfterOutputReveal = { render: () => <Target revealed /> };
export const AfterOutputRevealLight = { render: () => <Target revealed scheme="light" /> };
export const Collapsed = { render: () => <Target expanded={false} /> };
export const CollapsedLight = { render: () => <Target expanded={false} scheme="light" /> };
export const SingleLine = { render: () => <Target singleLine /> };
export const SingleLineLight = { render: () => <Target singleLine scheme="light" /> };
export const LongInput = { render: () => <Target longInput /> };
export const LongInputLight = { render: () => <Target longInput scheme="light" /> };
export const AllContent = { render: () => <Target all /> };
export const AllContentLight = { render: () => <Target all scheme="light" /> };
export const Running = { render: () => <Target state="running" /> };
export const RunningLight = { render: () => <Target state="running" scheme="light" /> };
export const Failed = { render: () => <Target state="failed" /> };
export const FailedLight = { render: () => <Target state="failed" scheme="light" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const EmptyLight = { render: () => <Target state="empty" scheme="light" /> };
export const App = { render: () => <Target state="app" /> };
export const AppLight = { render: () => <Target state="app" scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  phone: { width: PHONE_WIDTH, height: PHONE_HEIGHT, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4) },
}));
