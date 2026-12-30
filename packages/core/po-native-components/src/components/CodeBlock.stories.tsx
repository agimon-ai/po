/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word; the native block takes
 * the fence word as `language` rather than a `language-*` class, and colours
 * only hashline snippets, with no mermaid picture yet. `Playground` is the story the style-system
 * extension renders by default.
 */
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CodeBlock } from './CodeBlock';
import { SectionLabel } from './SectionLabel';

const TYPESCRIPT = [
  'export function label(session: Session): string {',
  '  // the id is the fallback name',
  '  return session.title ?? session.id;',
  '}',
].join('\n');

const PLAIN = ['no fence language, so no grammar', 'and the block stays plain text'].join('\n');

const MERMAID = 'graph TD; A-->B;';

const HASHLINE = [
  'Edited src/a.ts (2 ranges).',
  '@file src/a.ts#NEWTAG8',
  '[lines 4-7, was 4-5]',
  '4#abc|context line before',
  '5#def|const x = 2;',
  '6#ghi|const y = 3;',
  '7#jkl|context line after',
  '[lines 20-21, was 18-20]',
  '20#mno|context before deletion',
  '21#pqr|context after deletion',
  '[Earlier anchors stay valid outside these ranges.]',
].join('\n');

/** A quoted grep result: `>>` marks matches among context rows, which people see as a bar, not a prefix. */
const GREP_SNIPPET = [
  '@file src/lib/cn.ts#a1b2c3d4',
  '   6#nsj|import { twMerge } from "tailwind-merge";',
  '>> 7#qwe|export function cn(...inputs: ClassValue[]): string {',
  '   8#rty|  return twMerge(clsx(inputs));',
].join('\n');

const meta = {
  title: 'Native/Components/CodeBlock',
  component: CodeBlock,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>language-typescript</SectionLabel>
        <CodeBlock text={TYPESCRIPT} language="typescript" />
      </View>
      <View style={styles.section}>
        <SectionLabel>bare fence</SectionLabel>
        <CodeBlock text={PLAIN} />
      </View>
      <View style={styles.section}>
        <SectionLabel>language-mermaid</SectionLabel>
        <CodeBlock text={MERMAID} language="mermaid" />
      </View>
      <View style={styles.section}>
        <SectionLabel>hashline snippet</SectionLabel>
        <CodeBlock text={HASHLINE} />
      </View>
    </View>
  ),
};

export const GrepSnippet = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>grep snippet with context</SectionLabel>
        <CodeBlock text={GREP_SNIPPET} />
      </View>
    </View>
  ),
};

const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
