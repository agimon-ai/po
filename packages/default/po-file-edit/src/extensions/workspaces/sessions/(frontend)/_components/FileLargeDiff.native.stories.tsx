/*
 * Approved file-edit target using the production FileDiff view. FilePanel.native owns the real API/store container.
 * Its ReviewSheet, toolbar, versions and queued comments are composed
 * here from the same native primitives and styles, without a transport or store mock.
 * The sole approved display change is a per-diff first-200/+200 row disclosure.
 * File-edit selects one row per tap, not Git's two-tap range selection.
 */
import {
  Button,
  CodeBlock,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  Label,
  PoNativeProvider,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  Textarea,
  fontOf,
} from '@agimon-ai/po-native-components';
import type { ReviewComment } from '@agimon-ai/po-web-components';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { FileEditsDetailView, FileEditsDiffHunk } from '../../../../../types/fileEditsApi';
import type {} from '../../../../../types/unistyles.native';
import { FileDiff } from './FileDiff.native';

const ROW_STEP = 200;
const REL_PATH = 'src/generated/settings.ts';
const FILE_PATH = `/project/${REL_PATH}`;
const HUNKS: FileEditsDiffHunk[] = Array.from({ length: 3 }, (_, hunk) => {
  const start = 340 + hunk * 400;
  return {
    start,
    rows: Array.from({ length: 200 }, (_, index) => {
      const line = start + index;
      return [
        { marker: '-' as const, line, content: `const item${line} = false;` },
        { marker: '+' as const, line, content: `const item${line} = true;` },
      ];
    }).flat(),
  };
});
const SOURCE = Array.from({ length: 1339 }, (_, index) => `const item${index + 1} = true;`).join('\n');
const DETAIL: FileEditsDetailView = {
  path: FILE_PATH,
  relPath: REL_PATH,
  cumulative: { additions: 600, removals: 600, hunks: HUNKS },
  working: { content: SOURCE, hash: 'file-edit-target-fixture', unavailable: false },
  versions: [
    {
      index: 1,
      tool: 'write',
      at: Date.parse('2024-05-04T10:00:00Z'),
      origin: 'tool',
      additions: 1339,
      removals: 0,
      hunks: [
        { start: 1, rows: SOURCE.split('\n').map((content, index) => ({ marker: '+', line: index + 1, content })) },
      ],
    },
    {
      index: 2,
      tool: 'edit',
      at: Date.parse('2024-05-04T10:01:00Z'),
      origin: 'tool',
      additions: 600,
      removals: 600,
      hunks: HUNKS,
    },
  ],
};
const COMMENTS: ReviewComment[] = [
  {
    id: 'hidden-removed-line',
    path: FILE_PATH,
    relPath: REL_PATH,
    side: 'old',
    startLine: 1195,
    endLine: 1195,
    snippet: 'const item1195 = false;',
    body: 'This removed default still needs review.',
  },
];
type Selection = Pick<ReviewComment, 'snippet' | 'side' | 'startLine' | 'endLine'>;
type LoadState = 'ready' | 'loading' | 'error' | 'empty' | 'no-baseline';

/** Exact ReviewSheet composition: quotation is editable and a single row's original snippet is retained. */
function TargetReviewSheet({
  selection,
  close,
  submit,
}: {
  selection: Selection;
  close: () => void;
  submit: (body: string, snippet: string) => void;
}) {
  const [body, setBody] = useState('');
  const [snippet, setSnippet] = useState(selection.snippet);
  return (
    <Sheet open onOpenChange={(open) => !open && close()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>review comment</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <Label>quotation</Label>
          <Textarea accessibilityLabel="quotation" value={snippet} onChangeText={setSnippet} rows={3} />
          <Label>comment</Label>
          <Textarea accessibilityLabel="comment" value={body} onChangeText={setBody} rows={3} />
          <View style={styles.actions}>
            <Button variant="ghost" onPress={close}>
              cancel
            </Button>
            <Button variant="primary" disabled={!body.trim()} onPress={() => submit(body.trim(), snippet)}>
              add comment
            </Button>
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function Target({
  scheme = 'dark',
  initialRows = ROW_STEP,
  initialExpanded,
  initialView = 'diff',
  state = 'ready',
}: {
  scheme?: 'light' | 'dark';
  initialRows?: number;
  initialExpanded?: number;
  initialView?: string;
  state?: LoadState;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [view, setView] = useState(initialView);
  const [expanded, setExpanded] = useState(initialExpanded);
  const [source, setSource] = useState<string>();
  const [selection, setSelection] = useState<Selection>();
  const [draft, setDraft] = useState<Selection>();
  const [comments, setComments] = useState(COMMENTS);
  const [notice, setNotice] = useState<string>();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const detail: FileEditsDetailView | undefined =
    state === 'loading' || state === 'error'
      ? undefined
      : state === 'empty'
        ? { ...DETAIL, cumulative: { additions: 0, removals: 0, hunks: [] }, versions: [] }
        : state === 'no-baseline'
          ? {
              ...DETAIL,
              cumulative: { additions: 0, removals: 0, note: 'no baseline was captured for this file' },
              versions: [
                { ...DETAIL.versions[0]!, origin: 'scan', hunks: undefined, note: 'no baseline was captured' },
              ],
            }
          : DETAIL;
  return (
    <PoNativeProvider>
      <View style={styles.phone} testID="file-large-diff-target">
        <ScrollView contentContainerStyle={styles.panel} testID="file-target-scroll">
          <View style={styles.header}>
            <Text selectable style={styles.path}>
              {REL_PATH}
            </Text>
            <DropdownMenu>
              <DropdownMenuTrigger variant="ghost" size="icon" accessibilityLabel="file actions">
                <KebabIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => setNotice('Preview only. No file downloaded.')}>
                  download
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!detail} onSelect={() => setView('edit')}>
                  edit
                </DropdownMenuItem>
                <DropdownMenuItem variant="destructive" disabled={!detail} onSelect={() => setConfirmingDelete(true)}>
                  delete
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setNotice('Preview only. No file tab closed.')}>
                  close
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </View>
          <SegmentedControl
            accessibilityLabel="file view"
            options={[
              { value: 'preview', label: 'preview' },
              { value: 'diff', label: 'diff' },
            ]}
            value={view}
            onValueChange={setView}
          />
          {view === 'edit' ? <Text style={styles.meta}>editing</Text> : null}
          {state === 'loading' ? <Text style={styles.meta}>reading this file's history…</Text> : null}
          {state === 'error' ? (
            <Text accessibilityRole="alert" style={styles.error}>
              The connection closed while reading this file's history.
            </Text>
          ) : null}
          {detail ? (
            view === 'diff' ? (
              <>
                <Text style={styles.meta}>
                  +{detail.cumulative.additions} -{detail.cumulative.removals}
                </Text>
                {detail.cumulative.note ? <Text style={styles.meta}>{detail.cumulative.note}</Text> : null}
                {detail.cumulative.hunks ? (
                  <FileDiff
                    hunks={detail.cumulative.hunks}
                    comment={setDraft}
                    initialRows={initialRows}
                    label="file-cumulative-diff"
                  />
                ) : null}
                <Text style={styles.title}>{detail.versions.length} changes this session</Text>
                {detail.versions.map((version) => (
                  <View key={version.index}>
                    <Button
                      variant="ghost"
                      accessibilityState={{ expanded: expanded === version.index }}
                      onPress={() => setExpanded(expanded === version.index ? undefined : version.index)}
                    >
                      #{version.index} {version.tool} +{version.additions} -{version.removals}
                      {version.origin === 'scan' ? ' · no baseline' : ''}
                    </Button>
                    {expanded === version.index ? (
                      version.hunks ? (
                        <FileDiff
                          hunks={version.hunks}
                          comment={setDraft}
                          label={`file-version-${version.index}-diff`}
                        />
                      ) : (
                        <Text style={styles.meta}>{version.note ?? 'nothing to show'}</Text>
                      )
                    ) : null}
                  </View>
                ))}
              </>
            ) : view === 'edit' ? (
              <>
                <Textarea
                  accessibilityLabel="file source"
                  value={source ?? detail.working.content}
                  onChangeText={setSource}
                  rows={12}
                  onSelectionChange={(event) => {
                    const content = source ?? detail.working.content;
                    const { start, end } = event.nativeEvent.selection;
                    setSelection(
                      end > start
                        ? {
                            snippet: content.slice(start, end),
                            startLine: content.slice(0, start).split('\n').length,
                            endLine: content.slice(0, end).split('\n').length,
                          }
                        : undefined,
                    );
                  }}
                />
                <View style={styles.actions}>
                  <Button
                    variant="primary"
                    disabled={source === undefined}
                    onPress={() => setNotice('Preview only. No file saved to disk.')}
                  >
                    save to disk
                  </Button>
                  <Button variant="ghost" disabled={source === undefined} onPress={() => setSource(undefined)}>
                    discard edits
                  </Button>
                </View>
                <Button variant="ghost" disabled={!selection} onPress={() => setDraft(selection)}>
                  comment on selection
                </Button>
              </>
            ) : (
              // FilePreview.native's exact text-file branch. No media/API container is simulated.
              <CodeBlock text={source ?? detail.working.content} language="ts" />
            )
          ) : null}
          {detail ? (
            <Button variant="ghost" onPress={() => setDraft({ snippet: '' })}>
              add review comment
            </Button>
          ) : null}
          {comments.length ? (
            <View style={styles.diff} testID="file-queued-comments">
              <Button variant="outline" onPress={() => setNotice('Preview only. No review sent.')}>
                send review ({comments.length})
              </Button>
              {comments.map((comment) => (
                <View key={comment.id}>
                  <Text style={styles.meta}>
                    {comment.relPath}
                    {comment.startLine === undefined ? '' : `:${comment.startLine}`} · {comment.body}
                  </Text>
                  <Button
                    variant="ghost"
                    onPress={() => setComments((items) => items.filter((item) => item.id !== comment.id))}
                  >
                    remove comment
                  </Button>
                </View>
              ))}
            </View>
          ) : null}
          {notice ? <Text style={styles.meta}>{notice}</Text> : null}
        </ScrollView>
        {draft ? (
          <TargetReviewSheet
            selection={draft}
            close={() => setDraft(undefined)}
            submit={(body, snippet) => {
              setComments((items) => [
                ...items,
                { id: `target-${items.length}`, path: FILE_PATH, relPath: REL_PATH, ...draft, snippet, body },
              ]);
              setDraft(undefined);
            }}
          />
        ) : null}
        <Sheet open={confirmingDelete} onOpenChange={setConfirmingDelete}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>delete file</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <Text style={styles.meta}>This removes {REL_PATH} from disk. It cannot be undone here.</Text>
              <View style={styles.actions}>
                <Button variant="ghost" onPress={() => setConfirmingDelete(false)}>
                  cancel
                </Button>
                <Button
                  variant="danger"
                  onPress={() => {
                    setConfirmingDelete(false);
                    setNotice('Preview only. No file deleted.');
                  }}
                >
                  delete
                </Button>
              </View>
            </SheetBody>
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}

// Production FilePanel styles copied without changes; only the phone fixture has fixed dimensions.
const styles = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, overflow: 'hidden', backgroundColor: theme.colors.bg },
  panel: { padding: theme.spacing(4), gap: theme.spacing(3) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  diff: { gap: theme.spacing(2) },
  title: { fontSize: theme.fontSize.base, fontWeight: '600', color: theme.colors.hi },
  path: { flex: 1, fontFamily: fontOf(theme.fontFamily.mono), fontSize: theme.fontSize.base, color: theme.colors.hi },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.dim },
  error: { fontSize: theme.fontSize.sm, color: theme.colors.red },
}));

const meta = { title: 'Native/Design/File-edit large diff', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const AfterFirstReveal = { render: () => <Target initialRows={400} /> };
export const AfterFirstRevealLight = { render: () => <Target initialRows={400} scheme="light" /> };
export const HunkBoundary = { render: () => <Target initialRows={600} /> };
export const HunkBoundaryLight = { render: () => <Target initialRows={600} scheme="light" /> };
export const AllRows = { render: () => <Target initialRows={1200} /> };
export const AllRowsLight = { render: () => <Target initialRows={1200} scheme="light" /> };
export const VersionExpanded = { render: () => <Target initialExpanded={2} /> };
export const VersionExpandedLight = { render: () => <Target initialExpanded={2} scheme="light" /> };
export const Preview = { render: () => <Target initialView="preview" /> };
export const Edit = { render: () => <Target initialView="edit" /> };
export const Loading = { render: () => <Target state="loading" /> };
export const Error = { render: () => <Target state="error" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const NoBaseline = { render: () => <Target state="no-baseline" /> };
