/*
 * Story-only targets for explicit, progressively disclosed large content.
 * Not runtime budgets. Counts and step sizes require human target approval.
 * Native appearance is approximated with react-native-web, not device evidence.
 */
import { Button, EmptyState, fontOf, Input, List, ListRow, Markdown, Spinner } from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { DelimitedArtifact } from '../../../../../layers/automation/po-workflow/src/extensions/workspaces/sessions/(frontend)/_components/DelimitedArtifact.native';
// Story-only source composition. The native shell never bundles this extension as an app dependency.
import type {} from '../../../../../layers/automation/po-workflow/src/types/unistyles.native';
import { type DesignScheme, PhoneFrame } from './designFrame';

const ROW_STEP = 20;
const COLUMN_STEP = 8;
const LINE_STEP = 200;
const TEXT_STEP = 8000;
const BLOCK_STEP = 20;
const ROW_TOTAL = 500;
const COLUMN_TOTAL = 500;
// Generated labels belong to the View. Every fixture record below is original data.
const CSV_TEXT = Array.from({ length: ROW_TOTAL }, (_, row) =>
  Array.from({ length: COLUMN_TOTAL }, (_, column) => `${row + 1}:${column + 1} Original value`).join(','),
).join('\n');
const TEXT_LINES = Array.from(
  { length: 1200 },
  (_, index) => `${index + 1}  const entry${index + 1} = "Kept in the original document";`,
);
const LARGE_TEXT = 'All of this original text remains available. '.repeat(1000);
const BLOCKS = Array.from(
  { length: 80 },
  (_, index) => `## Section ${index + 1}\n\nPo kept the source content. Open the next part whenever you need it.`,
);
const RESULTS = Array.from({ length: 120 }, (_, index) => ({
  id: String(index),
  title: `Review change ${index + 1}`,
  detail: 'Saved prompt · Available to insert',
}));

type ContentKind =
  | 'csv'
  | 'diff'
  | 'hashline'
  | 'markdown'
  | 'paragraph'
  | 'table'
  | 'mcp'
  | 'mcpText'
  | 'search'
  | 'storySearch';
type WindowKind = 'sessions' | 'agents' | 'gallery' | 'resume' | 'context' | 'model';
type LoadState = 'populated' | 'loading' | 'empty' | 'error';

function Frame({
  title,
  scheme = 'dark',
  children,
  rail = false,
}: {
  title: string;
  scheme?: DesignScheme;
  children: ReactNode;
  rail?: boolean;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={[styles.screen, rail && styles.rail]}>
        <View style={styles.header}>
          <Text style={styles.heading}>{title}</Text>
        </View>
        {children}
      </View>
    </PhoneFrame>
  );
}

function ContentTarget({
  kind = 'csv',
  scheme,
  expanded = false,
  state = 'populated',
}: {
  kind?: ContentKind;
  scheme?: DesignScheme;
  expanded?: boolean;
  state?: LoadState;
}) {
  const [rows, setRows] = useState(expanded ? ROW_STEP * 2 : ROW_STEP);
  const [columns, setColumns] = useState(COLUMN_STEP);
  const [parts, setParts] = useState(expanded ? 2 : 1);
  const [query, setQuery] = useState('review');
  const title = {
    csv: 'Data preview',
    diff: 'File changes',
    hashline: 'File contents',
    markdown: 'Document',
    paragraph: 'Document',
    table: 'Document table',
    mcp: 'Tool result',
    mcpText: 'Tool result',
    search: 'Insert a prompt',
    storySearch: 'Choose a story',
  }[kind];
  let content: ReactNode;
  if (state !== 'populated') {
    content = (
      <View style={styles.body}>
        {state === 'loading' ? (
          <Spinner label="Loading content" />
        ) : (
          <EmptyState
            title={state === 'empty' ? 'No content yet' : 'Content could not load'}
            description={
              state === 'empty'
                ? 'New content will appear here.'
                : 'The original content is unchanged. Try loading it again.'
            }
          />
        )}
        {state === 'error' ? (
          <Button variant="outline" onPress={() => undefined}>
            Try again
          </Button>
        ) : null}
      </View>
    );
  } else if (kind === 'csv') {
    content = <DelimitedArtifact text={CSV_TEXT} delimiter="," initialRows={expanded ? ROW_STEP * 2 : ROW_STEP} />;
  } else if (kind === 'table') {
    content = (
      <View style={styles.body}>
        <Text style={styles.meta}>
          Rows 1–{rows} of {ROW_TOTAL} · Columns 1–{columns} of {COLUMN_TOTAL}
        </Text>
        <Text style={styles.copy}>Scroll within the preview. Load more rows or columns when you need them.</Text>
        <ScrollView style={styles.preview} nestedScrollEnabled>
          <ScrollView horizontal>
            <View>
              {Array.from({ length: rows + 1 }, (_, row) => (
                <View key={row} style={styles.tableRow}>
                  {Array.from({ length: columns }, (_, column) => (
                    <Text key={column} selectable style={styles.cell}>
                      {row === 0 ? `Column ${column + 1}` : `${row}:${column + 1} Original value`}
                    </Text>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        </ScrollView>
        <Button
          variant="outline"
          size="card"
          disabled={rows === ROW_TOTAL}
          onPress={() => setRows(Math.min(ROW_TOTAL, rows + ROW_STEP))}
        >
          {rows === ROW_TOTAL ? 'All rows shown' : `Show ${Math.min(ROW_STEP, ROW_TOTAL - rows)} more rows`}
        </Button>
        <Button
          variant="ghost"
          size="card"
          disabled={columns === COLUMN_TOTAL}
          onPress={() => setColumns(Math.min(COLUMN_TOTAL, columns + COLUMN_STEP))}
        >
          {columns === COLUMN_TOTAL
            ? 'All columns shown'
            : `Show ${Math.min(COLUMN_STEP, COLUMN_TOTAL - columns)} more columns`}
        </Button>
      </View>
    );
  } else if (kind === 'search' || kind === 'storySearch') {
    const matches = RESULTS.filter((item) => item.title.toLowerCase().includes(query.toLowerCase()));
    const shown = Math.min(matches.length, parts * ROW_STEP);
    content = (
      <View style={styles.body}>
        <Input
          value={query}
          onChangeText={(value) => {
            setQuery(value);
            setParts(1);
          }}
          accessibilityLabel={kind === 'search' ? 'Search saved prompts' : 'Search stories'}
        />
        <Text style={styles.meta}>
          Showing {shown} of {matches.length} matching {kind === 'search' ? 'prompts' : 'stories'}
        </Text>
        <ScrollView style={styles.preview}>
          {matches.slice(0, shown).map((item) => (
            <ListRow
              key={item.id}
              title={item.title}
              description={kind === 'search' ? item.detail : 'Native/Design/Review · Available to preview'}
              onPress={() => undefined}
            />
          ))}
        </ScrollView>
        <Button variant="outline" size="card" disabled={shown === matches.length} onPress={() => setParts(parts + 1)}>
          {shown === matches.length
            ? 'All results shown'
            : `Show ${Math.min(ROW_STEP, matches.length - shown)} more results`}
        </Button>
      </View>
    );
  } else if (kind === 'paragraph' || kind === 'mcpText') {
    const shown = Math.min(LARGE_TEXT.length, parts * TEXT_STEP);
    content = (
      <View style={styles.body}>
        <Text style={styles.meta}>
          {kind === 'mcpText' ? 'Text result 1 of 1' : 'Paragraph 1 of 1'} · {shown.toLocaleString('en-US')} of{' '}
          {LARGE_TEXT.length.toLocaleString('en-US')} characters
        </Text>
        <ScrollView style={styles.preview}>
          <Text selectable style={styles.copy}>
            {LARGE_TEXT.slice(0, shown)}
          </Text>
        </ScrollView>
        <Button
          variant="outline"
          size="card"
          disabled={shown === LARGE_TEXT.length}
          onPress={() => setParts(parts + 1)}
        >
          {shown === LARGE_TEXT.length ? 'All text shown' : 'Show more text'}
        </Button>
        <Text style={styles.meta}>One large block continues here. Nothing was discarded.</Text>
      </View>
    );
  } else if (kind === 'markdown') {
    const shown = Math.min(BLOCKS.length, parts * BLOCK_STEP);
    content = (
      <View style={styles.body}>
        <Text style={styles.meta}>
          Showing {shown} of {BLOCKS.length} sections
        </Text>
        <ScrollView style={styles.preview}>
          <Markdown text={BLOCKS.slice(0, shown).join('\n\n')} />
        </ScrollView>
        <Button variant="outline" size="card" disabled={shown === BLOCKS.length} onPress={() => setParts(parts + 1)}>
          {shown === BLOCKS.length
            ? 'All sections shown'
            : `Show ${Math.min(BLOCK_STEP, BLOCKS.length - shown)} more sections`}
        </Button>
      </View>
    );
  } else if (kind === 'mcp') {
    const shown = Math.min(80, parts * BLOCK_STEP);
    content = (
      <View style={styles.body}>
        <Text style={styles.meta}>Showing {shown} of 80 result blocks</Text>
        <ScrollView style={styles.preview}>
          {Array.from({ length: shown }, (_, index) => (
            <View key={index} style={styles.result}>
              <Text style={styles.copy}>Result {index + 1}</Text>
              <Text selectable style={styles.mono}>
                Original tool output {index + 1}
              </Text>
            </View>
          ))}
        </ScrollView>
        <Button variant="outline" size="card" disabled={shown === 80} onPress={() => setParts(parts + 1)}>
          {shown === 80 ? 'All results shown' : `Show ${Math.min(BLOCK_STEP, 80 - shown)} more results`}
        </Button>
      </View>
    );
  } else {
    const lineCount = Math.min(TEXT_LINES.length, parts * LINE_STEP);
    const text = TEXT_LINES.slice(0, lineCount).join('\n');
    const shown = Math.min(text.length, parts * TEXT_STEP);
    content = (
      <View style={styles.body}>
        <Text style={styles.meta}>
          src/catalog.ts · {shown.toLocaleString('en-US')} of {TEXT_LINES.join('\n').length.toLocaleString('en-US')}{' '}
          characters
        </Text>
        <Text style={styles.copy}>Original line numbers and syntax context are kept.</Text>
        <ScrollView style={styles.preview}>
          <ScrollView horizontal>
            <Text selectable style={styles.mono}>
              {text.slice(0, shown)}
            </Text>
          </ScrollView>
        </ScrollView>
        <Button
          variant="outline"
          size="card"
          disabled={lineCount === TEXT_LINES.length && shown === text.length}
          onPress={() => setParts(parts + 1)}
        >
          Show more lines
        </Button>
        <Text style={styles.meta}>
          Next part: up to {LINE_STEP} lines or {TEXT_STEP.toLocaleString('en-US')} characters.
        </Text>
      </View>
    );
  }
  return (
    <Frame title={title} scheme={scheme}>
      {content}
    </Frame>
  );
}

const WINDOW_LABEL: Record<WindowKind, string> = {
  sessions: 'Sessions',
  agents: 'Agents',
  gallery: 'Images',
  resume: 'Resume a session',
  context: 'Add context',
  model: 'Choose a model',
};
const WINDOW_ROWS = Array.from({ length: 1000 }, (_, index) => ({
  id: String(index),
  name: `Review workspace ${index + 1}`,
}));
function WindowTarget({
  kind = 'sessions',
  scheme,
  state = 'populated',
  longLabel = false,
}: {
  kind?: WindowKind;
  scheme?: DesignScheme;
  state?: LoadState;
  longLabel?: boolean;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const rows =
    state === 'populated' ? WINDOW_ROWS.filter((item) => item.name.toLowerCase().includes(query.toLowerCase())) : [];
  return (
    <Frame title={WINDOW_LABEL[kind]} scheme={scheme} rail={kind === 'sessions'}>
      <View style={styles.body}>
        <Input
          value={query}
          onChangeText={setQuery}
          accessibilityLabel={`Search ${WINDOW_LABEL[kind].toLowerCase()}`}
          placeholder="Search"
        />
        <Text style={styles.meta}>
          {rows.length.toLocaleString('en-US')} {kind === 'gallery' ? 'images' : 'items'} · Scroll to see every item
        </Text>
        <List
          data={rows}
          keyExtractor={(item) => item.id}
          accessibilityLabel={WINDOW_LABEL[kind]}
          style={styles.window}
          empty={
            state === 'loading' ? (
              <Spinner label="Loading items" />
            ) : (
              <EmptyState
                title={state === 'error' ? 'Items could not load' : 'No matching items'}
                description={state === 'error' ? 'Try loading them again.' : 'Try another search.'}
              />
            )
          }
          renderItem={(item) =>
            kind === 'gallery' ? (
              <View style={styles.imageCard}>
                <View style={styles.imagePlaceholder}>
                  <Text style={styles.meta}>Saved image {Number(item.id) + 1}</Text>
                </View>
                <ListRow
                  title={`Screenshot ${Number(item.id) + 1}`}
                  description="Original image remains available"
                  selected={selected === item.id}
                  onPress={() => setSelected(item.id)}
                />
              </View>
            ) : (
              <ListRow
                title={
                  longLabel
                    ? `${item.name}: preserve the full workspace name and task description on a narrow phone`
                    : item.name
                }
                description={
                  kind === 'agents'
                    ? 'Po finished the review · Open transcript'
                    : kind === 'sessions'
                      ? 'Quiet · 2 minutes ago'
                      : 'Available'
                }
                selected={selected === item.id}
                onPress={() => setSelected(item.id)}
              />
            )
          }
        />
        <Text style={styles.meta}>Only visible rows mount. Selection stays with the item.</Text>
      </View>
    </Frame>
  );
}

const meta = { title: 'Native/Design/Large content', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <ContentTarget /> };
export const CsvLight = { render: () => <ContentTarget scheme="light" /> };
export const CsvExpanded = { render: () => <ContentTarget expanded /> };
export const FileDiff = { render: () => <ContentTarget kind="diff" /> };
export const Hashlines = { render: () => <ContentTarget kind="hashline" /> };
export const MarkdownSections = { render: () => <ContentTarget kind="markdown" /> };
export const HugeParagraph = { render: () => <ContentTarget kind="paragraph" /> };
export const HugeParagraphExpanded = { render: () => <ContentTarget kind="paragraph" expanded /> };
export const HugeTable = { render: () => <ContentTarget kind="table" /> };
export const McpResults = { render: () => <ContentTarget kind="mcp" /> };
export const HugeMcpText = { render: () => <ContentTarget kind="mcpText" /> };
export const StorySearch = { render: () => <ContentTarget kind="storySearch" /> };
export const PromptSearch = { render: () => <ContentTarget kind="search" /> };
export const Sessions = { render: () => <WindowTarget /> };
export const SessionsLight = { render: () => <WindowTarget scheme="light" /> };
export const Agents = { render: () => <WindowTarget kind="agents" /> };
export const Gallery = { render: () => <WindowTarget kind="gallery" /> };
export const Resume = { render: () => <WindowTarget kind="resume" /> };
export const Context = { render: () => <WindowTarget kind="context" /> };
export const Model = { render: () => <WindowTarget kind="model" /> };
export const LongLabels = { render: () => <WindowTarget kind="sessions" longLabel /> };
export const Loading = { render: () => <ContentTarget state="loading" /> };
export const Empty = { render: () => <ContentTarget state="empty" /> };
export const Error = { render: () => <ContentTarget state="error" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  rail: { backgroundColor: theme.colors.rail },
  header: { padding: 16, paddingTop: 24, borderBottomWidth: 1, borderBottomColor: theme.colors['border-soft'] },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: { flex: 1, padding: 16, gap: 16 },
  copy: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: 24,
    color: theme.colors.text,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: 18,
    color: theme.colors.dim,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    color: theme.colors.text,
  },
  preview: { flex: 1, borderWidth: 1, borderColor: theme.colors['border-soft'], borderRadius: theme.borderRadius.md },
  tableRow: { flexDirection: 'row' },
  cell: {
    width: 144,
    padding: 8,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: theme.colors['border-soft'],
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    color: theme.colors.text,
  },
  result: { padding: 12, gap: 8, borderBottomWidth: 1, borderBottomColor: theme.colors['border-soft'] },
  window: { flex: 1 },
  imageCard: {
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.md,
    marginBottom: 12,
  },
  imagePlaceholder: {
    height: 144,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.panel,
  },
}));
