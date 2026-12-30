/**
 * Approved fixture parts stay story-only boundaries. Each part now exercises the runtime reader.
 * The production reader pages the real parser AST, not these fixture parts.
 */
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { Button } from './Button';
import { CodeBlock } from './CodeBlock';
import { EmptyState } from './EmptyState';
import { Markdown } from './Markdown';

// Proposed approval budgets, not production policy.
const PART_PAGE = 3;
const PHONE_WIDTH = 402;
const PHONE_HEIGHT = 852;
const LONG_PARAGRAPH = 'The audit keeps the existing navigation, links and complete source available. '.repeat(80);
const LONG_CODE = Array.from(
  { length: 80 },
  (_, index) => `const item${index + 1} = '${'source'.repeat(index === 0 ? 200 : 1)}';`,
).join('\n');
const HEADER = Array.from({ length: 10 }, (_, index) => `Column ${index + 1}`);
const ROWS = Array.from({ length: 60 }, (_, row) =>
  HEADER.map((_, column) =>
    row === 0 && column === 0 ? 'Full cell text stays reachable. '.repeat(80) : `Row ${row + 1}, value ${column + 1}`,
  ),
);
const TABLE_SOURCE = [
  HEADER.join(' | '),
  HEADER.map(() => '---').join(' | '),
  ...ROWS.map((row) => row.join(' | ')),
].join('\n');
type Part = { id: string; kind: 'markdown' | 'paragraph' | 'code' | 'table'; source: string };
const PARTS: readonly Part[] = [
  {
    id: 'opening',
    kind: 'markdown',
    source:
      '## Release summary\n\nPo finished the first checks. The remaining detail stays here, whenever you want to read it.\n\nOpen the [design guide](https://example.com/design) or inspect `src/app.ts`.',
  },
  {
    id: 'overview',
    kind: 'markdown',
    source:
      '### What changed\n\nThese notes cover pairing and clearer previews. The existing navigation and source links stay in place.',
  },
  {
    id: 'example',
    kind: 'markdown',
    source:
      '### A small example\n\n```ts\nconst preview = { rows: 20, columns: 8 };\n```\n\nThe detailed cases follow below.',
  },
  { id: 'paragraph', kind: 'paragraph', source: LONG_PARAGRAPH },
  { id: 'code', kind: 'code', source: LONG_CODE },
  { id: 'table', kind: 'table', source: TABLE_SOURCE },
  {
    id: 'quote',
    kind: 'markdown',
    source:
      '> Full text is not replaced by an automatic summary.\n\n- Existing links stay links.\n- Code copies the whole source, including hidden lines.',
  },
  {
    id: 'image',
    kind: 'markdown',
    source:
      '![Architecture diagram](out/architecture.png)\n\nRelative images use the existing host loader. Without one, the existing unavailable state remains.',
  },
  ...Array.from({ length: 6 }, (_, index): Part => ({
    id: `detail-${index}`,
    kind: 'markdown',
    source: `### Detail ${index + 1}\n\nThe next section is revealed inline. Nothing opens in a new reader.`,
  })),
];

function TextPart({ part, all = false, revealed = false }: { part: Part; all?: boolean; revealed?: boolean }) {
  const initialPage = all ? Infinity : revealed ? 2 : 1;
  return (
    <View style={styles.part}>
      {part.kind === 'code' ? (
        <CodeBlock text={part.source} initialPage={initialPage} />
      ) : (
        <Markdown
          text={part.source}
          initialPage={initialPage}
          onFileLink={(path) => (path === 'src/app.ts' ? () => undefined : undefined)}
        />
      )}
    </View>
  );
}

function TablePart({ all = false }: { all?: boolean }) {
  return (
    <View style={styles.part}>
      <Markdown text={TABLE_SOURCE} initialPage={all ? Infinity : 1} />
    </View>
  );
}

type TargetProps = {
  scheme?: 'light' | 'dark';
  kind?: Part['kind'];
  all?: boolean;
  state?: 'populated' | 'empty' | 'loading' | 'error';
  initialCount?: number;
  revealedPart?: string;
};
function Target({
  scheme = 'dark',
  kind,
  all = false,
  state = 'populated',
  initialCount = PART_PAGE,
  revealedPart,
}: TargetProps) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const parts = kind === undefined ? PARTS : PARTS.filter((part) => part.kind === kind);
  const [count, setCount] = useState(all ? parts.length : initialCount);
  return (
    <ScrollView style={styles.phone} contentContainerStyle={styles.content} testID="inline-reading-target">
      {state === 'empty' ? <EmptyState title="No reply yet" description="The reply will appear here." /> : null}
      {state === 'loading' ? <Markdown text="Po is writing…" /> : null}
      {state === 'error' ? (
        <Text accessibilityRole="alert" style={styles.error}>
          The reply could not be loaded. Open the session again to retry.
        </Text>
      ) : null}
      {state === 'populated' ? (
        <>
          {parts
            .slice(0, count)
            .map((part) =>
              part.kind === 'table' ? (
                <TablePart key={part.id} all={all} />
              ) : (
                <TextPart key={part.id} part={part} all={all} revealed={part.id === revealedPart} />
              ),
            )}
          {count < parts.length ? (
            <View style={styles.disclosure}>
              <Text style={styles.meta}>
                {Math.min(count, parts.length)} of {parts.length} parts
              </Text>
              <Button variant="ghost" onPress={() => setCount((value) => value + PART_PAGE)}>
                Show more
              </Button>
            </View>
          ) : null}
        </>
      ) : null}
    </ScrollView>
  );
}

function StreamingTarget({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const opening = '## Streaming reply\n\nThe source stays inline while Po writes.\n\n```ts\n';
  const [source, setSource] = useState(opening + LONG_CODE.slice(0, 1800));
  return (
    <ScrollView style={styles.phone} contentContainerStyle={styles.content}>
      <Markdown text={source} />
      <Button variant="ghost" onPress={() => setSource(opening + LONG_CODE + '\n```\n\nThe reply is complete.')}>
        Append reply
      </Button>
    </ScrollView>
  );
}

const meta = { title: 'Native/Design/Inline reading', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Streaming = { render: () => <StreamingTarget /> };
export const StreamingLight = { render: () => <StreamingTarget scheme="light" /> };
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const AfterFirstReveal = { render: () => <Target initialCount={PART_PAGE * 2} /> };
export const AfterFirstRevealLight = { render: () => <Target initialCount={PART_PAGE * 2} scheme="light" /> };
export const CodeAfterFirstReveal = { render: () => <Target kind="code" revealedPart="code" /> };
export const CodeAfterFirstRevealLight = { render: () => <Target kind="code" revealedPart="code" scheme="light" /> };
export const LongParagraph = { render: () => <Target kind="paragraph" /> };
export const LongParagraphLight = { render: () => <Target kind="paragraph" scheme="light" /> };
export const LongCode = { render: () => <Target kind="code" /> };
export const LongCodeLight = { render: () => <Target kind="code" scheme="light" /> };
export const LongTable = { render: () => <Target kind="table" /> };
export const LongTableLight = { render: () => <Target kind="table" scheme="light" /> };
export const AllContent = { render: () => <Target all /> };
export const AllContentLight = { render: () => <Target all scheme="light" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const EmptyLight = { render: () => <Target state="empty" scheme="light" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const LoadingLight = { render: () => <Target state="loading" scheme="light" /> };
export const Failed = { render: () => <Target state="error" /> };
export const FailedLight = { render: () => <Target state="error" scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  phone: { width: PHONE_WIDTH, height: PHONE_HEIGHT, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4), gap: theme.spacing(4) },
  part: { gap: theme.spacing(2), minWidth: 0 },
  disclosure: { gap: theme.spacing(1), alignItems: 'flex-start' },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
}));
