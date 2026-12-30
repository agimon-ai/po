/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. Every card is rendered in
 * the state it should be screenshotted in, so nothing waits on a press.
 * `Playground` is the story the style-system extension renders by default.
 */
import { STATUS_TONES } from '@agimon-ai/po-theme';
import { ScrollView, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { MessageItem, MessageItemBody, MessageItemGroup, MessageItemHeader, MessageItemStatus } from './MessageItem';
import { SectionLabel } from './SectionLabel';

const meta = {
  title: 'Native/Components/MessageItem',
  component: MessageItem,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>card · one per tone</SectionLabel>
        {STATUS_TONES.map((tone) => (
          <MessageItem key={tone} tone={tone} expandable defaultExpanded>
            <MessageItemHeader title="bash">pnpm test po-native-components</MessageItemHeader>
            <MessageItemBody>
              <MessageItemStatus tone={tone}>{tone}</MessageItemStatus>
            </MessageItemBody>
          </MessageItem>
        ))}
      </View>

      <View style={styles.section}>
        <SectionLabel>card · collapsed with more hint</SectionLabel>
        <MessageItem tone="ok" expandable>
          <MessageItemHeader title="read">src/lib/fonts.ts</MessageItemHeader>
          <MessageItemStatus expands containerStyle={styles.more}>
            12 more lines
          </MessageItemStatus>
        </MessageItem>
      </View>

      <View style={styles.section}>
        <SectionLabel>group · always open, items become rows</SectionLabel>
        <MessageItemGroup tone="error" title="3 tool calls" summary="bash">
          <MessageItem tone="ok">
            <MessageItemHeader title="bash">pnpm install</MessageItemHeader>
          </MessageItem>
          <MessageItem tone="running">
            <MessageItemHeader title="bash">pnpm build</MessageItemHeader>
          </MessageItem>
          <MessageItem tone="error" defaultExpanded>
            <MessageItemHeader title="bash">pnpm test</MessageItemHeader>
            <MessageItemBody>exit code 1</MessageItemBody>
          </MessageItem>
        </MessageItemGroup>
      </View>

      <View style={styles.section}>
        <SectionLabel>status · one glyph per tone</SectionLabel>
        <View style={styles.statusRow}>
          {STATUS_TONES.map((tone) => (
            <MessageItemStatus key={tone} tone={tone}>
              {tone}
            </MessageItemStatus>
          ))}
        </View>
      </View>
    </ScrollView>
  ),
};

/** The transcript's tool group as the concept shows it: mixed tools, every outcome icon, one row opened inline. */
export const ToolGroup = {
  render: () => (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>group · settled</SectionLabel>
        <MessageItemGroup tone="ok" title="4 tool calls" summary="read, grep">
          <MessageItem tone="ok" expandable>
            <MessageItemHeader title="read">src/components/MessageItem.tsx</MessageItemHeader>
          </MessageItem>
          <MessageItem tone="ok" expandable>
            <MessageItemHeader title="read">src/components/StatusBadge.tsx</MessageItemHeader>
          </MessageItem>
          <MessageItem tone="ok" expandable defaultExpanded>
            <MessageItemHeader title="grep">MessageItemGroup</MessageItemHeader>
            <MessageItemBody>4 matches in 3 files</MessageItemBody>
          </MessageItem>
          <MessageItem tone="ok" expandable>
            <MessageItemHeader title="read">src/lib/tone.ts</MessageItemHeader>
          </MessageItem>
        </MessageItemGroup>
      </View>

      <View style={styles.section}>
        <SectionLabel>group · worst outcome leads</SectionLabel>
        <MessageItemGroup tone="error" title="3 tool calls" summary="edit, bash">
          <MessageItem tone="ok" expandable>
            <MessageItemHeader title="edit">src/screens/SessionScreen.tsx</MessageItemHeader>
          </MessageItem>
          <MessageItem tone="running" expandable>
            <MessageItemHeader title="bash">pnpm build</MessageItemHeader>
          </MessageItem>
          <MessageItem tone="error" expandable defaultExpanded>
            <MessageItemHeader title="bash">pnpm test</MessageItemHeader>
            <MessageItemBody>exit code 1</MessageItemBody>
          </MessageItem>
        </MessageItemGroup>
      </View>
    </ScrollView>
  ),
};
const styles = StyleSheet.create((theme) => ({
  scroll: { flex: 1, backgroundColor: theme.colors.bg },
  frame: { gap: theme.spacing(6), padding: theme.spacing(6) },
  section: { gap: theme.spacing(2) },
  more: { marginHorizontal: theme.spacing(3), marginBottom: theme.spacing(2) },
  statusRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(4) },
}));
