/*
 * Plain CSF objects, as the web stories: style-system parses the file and
 * mounts the exported `render`, so no Storybook runtime is installed.
 * Section labels match the web story word for word. `Playground` is the story
 * the style-system extension renders by default.
 */
import { Data, Effect } from 'effect';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Markdown, type MarkdownImageLoader } from './Markdown';
import { SectionLabel } from './SectionLabel';

const DOC = [
  '## Release notes',
  '',
  '**Ships today:** the `--watch` flag, plus a [changelog](https://example.com).',
  '',
  '- pty output streams again',
  '- `src/app.ts` reloads in place',
  '',
  '```ts',
  "export const version = '2.1.0';",
  '```',
].join('\n');

/** A 160 by 90 PNG of sunset bands, inline so the render needs no host. */
const SUNSET =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAAvklEQVR42u3RMRGAMBBFwaijpkZE6qsRETmRgQ4qanT8m515Ct6Ob5caNywALMACLMACLMACDFiABViABViABRiwACsQ+F1TjQMMWIAFWIAFWIAFGLAAC7AAC7AACzBgAVYi8DNLjQMMWIAFWIAFWIAFGLAAC7AAC7AACzBgAVYi8LpuNQ4wYAEWYAEWYAEWYMACLMACLMACLMCABViJwMdZahxgwAIswAIswAIswIAFWIAFWIAFWIABC7AC+wHcDRCDtrTwhwAAAABJRU5ErkJggg==';
/** The host's loader, settled per path: one image loads, one never answers, one is refused. */
class StoryImageDeniedError extends Data.TaggedError('StoryImageDeniedError')<{ message: string }> {}
const loadImage: MarkdownImageLoader = (path) =>
  path === 'out/sunset.png'
    ? Effect.runPromise(Effect.succeed({ url: SUNSET, dispose: () => {} }))
    : path === 'out/pending.png'
      ? Effect.runPromise(Effect.never)
      : Effect.runPromise(
          Effect.fail(new StoryImageDeniedError({ message: 'Session file is outside the working directory.' })),
        );
const IMAGES = [
  'Here is the image:',
  '',
  '![Sunset over the ocean](out/sunset.png)',
  '',
  'Still loading: ![Draft render](out/pending.png)',
  '',
  '![Sunset over the ocean](/private/var/folders/xy/T/sunset.png)',
].join('\n');

const meta = {
  title: 'Native/Components/Markdown',
  component: Markdown,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>document</SectionLabel>
        <Markdown text={DOC} />
      </View>
      <View style={styles.section}>
        <SectionLabel>with file links</SectionLabel>
        <Markdown text={DOC} onFileLink={(text) => (text.endsWith('.ts') ? () => undefined : undefined)} />
      </View>
    </View>
  ),
};
/** A loaded image, one still loading, and one the host refused, as the web Markdown shows them. */
export const Images = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>images</SectionLabel>
        <Markdown text={IMAGES} loadImage={loadImage} />
      </View>
    </View>
  ),
};
/** A README's opening: its HTML logo is left out, wrapped lines read as one paragraph, then a quote and a table. */
const README = [
  '<p align="center">',
  '  <picture>',
  '    <img alt="Po" src="packages/cli/po-cli/assets/logo-light.png" width="440">',
  '  </picture>',
  '</p>',
  '',
  '# Po',
  '',
  '**Po handles it. The extensible agent harness: a small core, extensions for everything else.**',
  '',
  '> It begins with one useful MCP server. Then another. Soon the agent fixing a heading',
  '> wakes up with database tools, browser controls, and their small novel of schemas.',
  '',
  'Po is to agents what WordPress is to websites. The core runs sessions, serves the console, and',
  'loads packages. Everything an agent can do is an extension package you switch on.',
  '',
  '| WordPress | Po |',
  '| --- | --- |',
  '| Core | `po-core`: sessions, console, packages |',
  '| Plugins | Extension packages |',
  '| Themes | Templates |',
].join('\n');
export const Readme = {
  render: () => (
    <View style={styles.frame}>
      <View style={styles.section}>
        <SectionLabel>readme</SectionLabel>
        <Markdown text={README} />
      </View>
    </View>
  ),
};
const styles = StyleSheet.create((theme) => ({
  frame: { flex: 1, gap: theme.spacing(6), padding: theme.spacing(6), backgroundColor: theme.colors.bg },
  section: { gap: theme.spacing(2) },
}));
