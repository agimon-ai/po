/*
 * Approved Git review target, now exercising the production bounded diff View.
 * Deterministic fixture rows retain original source anchors on both sides.
 * This target does not cover a single pathological long line or file-edit's separate review contract.
 */
import { PoNativeProvider, Sheet, SheetBody, SheetContent, fontOf } from '@agimon-ai/po-native-components';
import type { ReviewComment } from '@agimon-ai/po-web-components';
import { useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type { GitDiffHunk, GitDiffRow, GitReviewFileEntry } from '../../../../../types/gitReview';
import type {} from '../../../../../types/unistyles.native';
import { reviewRangeRows, selectReviewLine, type GitLineRange } from '../_lib/gitReviewSelection';
import { CommentSheet, ConfirmSheet, GitReviewView } from './GitReviewView.native';

const ROW_STEP = 200;
const FILES: GitReviewFileEntry[] = [
  { path: 'src/generated/settings.ts', status: 'modified', added: 600, removed: 600 },
  { path: 'README.md', status: 'modified', added: 1, removed: 1 },
];
const HUNKS: GitDiffHunk[] = Array.from({ length: 3 }, (_, hunk) => {
  const start = 340 + hunk * 400;
  return {
    start,
    rows: Array.from({ length: 200 }, (_, index): GitDiffRow[] => {
      const line = start + index;
      return [
        { marker: '-', line, content: `const item${line} = false;` },
        { marker: '+', line, content: `const item${line} = true;` },
      ];
    }).flat(),
  };
});
const ALL_ROWS = HUNKS.flatMap((hunk) => hunk.rows);
const OTHER_HUNKS: GitDiffHunk[] = [
  {
    start: 8,
    rows: [
      { marker: '-', line: 8, content: 'Previous settings' },
      { marker: '+', line: 8, content: 'Current settings' },
    ],
  },
];
const COMMENTS: ReviewComment[] = [
  {
    id: 'visible-comment',
    path: FILES[0]!.path,
    relPath: FILES[0]!.path,
    side: 'new',
    startLine: 345,
    endLine: 345,
    snippet: 'const item345 = true;',
    body: 'Keep this default enabled.',
  },
  {
    id: 'last-hunk-comment',
    path: FILES[0]!.path,
    relPath: FILES[0]!.path,
    side: 'old',
    startLine: 1195,
    endLine: 1195,
    snippet: 'const item1195 = false;',
    body: 'This removed default still needs review.',
  },
];

type LoadState = 'ready' | 'loading' | 'error' | 'binary' | 'empty';

function Target({
  scheme = 'dark',
  initialRows = ROW_STEP,
  boundary = false,
  state = 'ready',
}: {
  scheme?: 'light' | 'dark';
  initialRows?: number;
  boundary?: boolean;
  state?: LoadState;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [screen, setScreen] = useState<'changes' | 'file' | 'review'>(state === 'empty' ? 'changes' : 'file');
  const [path, setPath] = useState(FILES[0]!.path);
  const [selection, setSelection] = useState<GitLineRange | undefined>(
    boundary ? { side: 'new', startLine: 439, endLine: 439 } : undefined,
  );
  const [draft, setDraft] = useState<{ range?: GitLineRange; snippet: string }>();
  const [body, setBody] = useState('');
  const [comments, setComments] = useState(COMMENTS);
  const commentSerial = useRef(0);
  const [discarding, setDiscarding] = useState(false);
  const [notice, setNotice] = useState<string>();
  const hunks = path === FILES[0]!.path ? HUNKS : OTHER_HUNKS;
  const file = useMemo(
    () =>
      state === 'loading' || state === 'error'
        ? undefined
        : { path, hunks, ...(state === 'binary' ? { binary: true as const } : {}) },
    [state, path, hunks],
  );
  const closeDraft = () => {
    setDraft(undefined);
    setSelection(undefined);
    setBody('');
  };
  return (
    <PoNativeProvider>
      <View style={styles.phone} testID="git-large-diff-target">
        <View style={styles.header}>
          <Text style={styles.title}>Changes</Text>
        </View>
        <GitReviewView
          initialVisibleRows={initialRows}
          screen={screen}
          path={path}
          activity={{ changes: { branch: 'review/settings', base: 'origin/main', added: 601, removed: 601, files: 2 } }}
          summary={{
            repository: true,
            branch: 'review/settings',
            base: 'origin/main',
            files: state === 'empty' ? [] : FILES,
          }}
          file={file}
          error={state === 'error' ? 'The connection closed while reading the diff.' : undefined}
          comments={comments}
          selection={selection}
          onScreen={setScreen}
          onFile={(next) => {
            setPath(next);
            setSelection(undefined);
            setScreen('file');
          }}
          onLine={(row) => {
            const next = selectReviewLine(selection, row);
            setSelection(next.range);
            if (next.complete) {
              const source = path === FILES[0]!.path ? ALL_ROWS : OTHER_HUNKS.flatMap((hunk) => hunk.rows);
              setDraft({
                range: next.range,
                snippet: reviewRangeRows(source, next.range)
                  .map((item) => item.content)
                  .join('\n'),
              });
            }
          }}
          onComment={() => {
            setSelection(undefined);
            setDraft({ snippet: '' });
          }}
          onRemove={(id) => setComments((current) => current.filter((comment) => comment.id !== id))}
          onDiscard={() => setDiscarding(true)}
          onSend={() => setNotice('Preview only. No review sent.')}
          onSync={(action) => setNotice(`Preview only. ${action} was not sent.`)}
          onForce={() => setNotice('Preview only. Force push was not sent.')}
          onAbort={() => setNotice('Preview only. Abort was not sent.')}
          onResolve={() => setNotice('Preview only. No agent request sent.')}
          onDismiss={() => setNotice(undefined)}
        />
        {notice ? <Text style={styles.meta}>{notice}</Text> : null}
        <Sheet
          open={draft !== undefined}
          onOpenChange={(open) => {
            if (!open) closeDraft();
          }}
        >
          <SheetContent>
            <SheetBody>
              <CommentSheet
                range={draft?.range}
                snippet={draft?.snippet ?? ''}
                value={body}
                onChange={setBody}
                onCancel={closeDraft}
                onAdd={() => {
                  if (!draft || !body.trim()) return;
                  const id = `draft-${commentSerial.current++}`;
                  setComments((current) => [
                    ...current,
                    {
                      id,
                      path,
                      relPath: path,
                      ...draft.range,
                      snippet: draft.snippet,
                      body: body.trim(),
                    },
                  ]);
                  closeDraft();
                }}
              />
            </SheetBody>
          </SheetContent>
        </Sheet>
        <Sheet open={discarding} onOpenChange={setDiscarding}>
          <SheetContent>
            <SheetBody>
              <ConfirmSheet
                discard
                onCancel={() => setDiscarding(false)}
                onConfirm={() => {
                  setComments([]);
                  setDiscarding(false);
                }}
              />
            </SheetBody>
          </SheetContent>
        </Sheet>
      </View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, overflow: 'hidden', backgroundColor: theme.colors.bg },
  header: { padding: theme.spacing(4), borderBottomWidth: 1, borderColor: theme.colors.border },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
}));

const meta = { title: 'Native/Design/Git large diff', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Light = { render: () => <Target scheme="light" /> };
export const BoundarySelection = { render: () => <Target boundary /> };
export const BoundarySelectionLight = { render: () => <Target boundary scheme="light" /> };
export const AllRows = { render: () => <Target initialRows={ALL_ROWS.length} /> };
export const Loading = { render: () => <Target state="loading" /> };
export const Error = { render: () => <Target state="error" /> };
export const Empty = { render: () => <Target state="empty" /> };
export const Binary = { render: () => <Target state="binary" /> };
