/// <reference types="node" />

import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Root } from '../../../../../packages/clients/po-web/node_modules/@types/react-dom/client';
import { GitReviewPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewPanel.native';
import type { GitReviewViewProps } from '../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewView.native';
import { gitChanges } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitChangesStore.native';
import {
  fetchReviewFile,
  fetchReviewSummary,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewApi.native';
import { gitReview } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewStore.native';

const captured = vi.hoisted(() => ({
  view: undefined as GitReviewViewProps | undefined,
  viewRenders: 0,
  draft: undefined as { snippet: string; onChange: (value: string) => void; onAdd: () => void } | undefined,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/GitReviewView.native', () => ({
  GitReviewView: (props: GitReviewViewProps) => {
    captured.viewRenders++;
    captured.view = props;
    return null;
  },
  CommentSheet: (props: typeof captured.draft) => {
    captured.draft = props;
    return null;
  },
  styles: { dim: {} },
}));
vi.mock('react-native', () => ({
  Text: ({ children }: { children: ReactNode }) => createElement('span', null, children),
}));
vi.mock('@agimon-ai/po-native-components', async () => {
  const Box = ({ children }: { children: ReactNode }) => createElement('div', null, children);
  // The real formatter, so the phone's message is checked against the web's anchors.
  const { buildReviewPrompt } = await import('@agimon-ai/po-web-components');
  return {
    buildReviewPrompt,
    Button: Box,
    Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    SheetBody: Box,
    SheetContent: Box,
    SheetHeader: Box,
    SheetTitle: Box,
  };
});
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewApi.native', () => ({
  fetchReviewSummary: vi.fn(),
  fetchReviewFile: vi.fn(),
}));
const requireFixture = createRequire(new URL('../../../../../packages/clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom');

describe('native review container (mocked presentation, no device)', () => {
  let root: Root;
  let dom: InstanceType<typeof JSDOM>;
  const fixture = slotPropsFixture({ sessionId: 'native-review' });
  const sender = vi.fn();
  const view = () => captured.view!;
  beforeEach(async () => {
    vi.clearAllMocks();
    captured.view = undefined;
    captured.draft = undefined;
    gitReview.reset();
    dom = new JSDOM('<div id="root"></div>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.window.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = requireFixture('react-dom/client').createRoot(document.getElementById('root')!);
    vi.mocked(fetchReviewSummary).mockResolvedValue({
      ok: true,
      summary: {
        repository: true,
        branch: 'topic',
        files: [
          { path: 'a.ts', status: 'modified', added: 1, removed: 1 },
          { path: 'b.ts', status: 'added', added: 1, removed: 0 },
        ],
      },
    });
    vi.mocked(fetchReviewFile).mockImplementation(async (_id, path) => ({
      ok: true,
      diff: {
        path,
        hunks: [
          {
            start: 1,
            rows: [
              { line: 1, marker: '-', content: 'old' },
              { line: 1, marker: '+', content: 'new' },
              { line: 2, marker: ' ', content: 'context' },
            ],
          },
        ],
      },
    }));
    await act(async () =>
      root.render(<GitReviewPanel {...fixture.props} sessionId="native-review" sendSessionFrame={sender} />),
    );
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    gitReview.reset();
    gitChanges.drop('native-review');
    dom.window.close();
    vi.unstubAllGlobals();
  });
  it('opens one file locally, queues a same-side tapped range, and removes comments', async () => {
    expect(view().screen).toBe('changes');
    await act(async () => view().onFile('a.ts'));
    expect(view().screen).toBe('file');
    expect(view().file?.path).toBe('a.ts');
    await act(async () => view().onLine({ line: 1, marker: '+', content: 'new' }));
    expect(captured.draft).toBeUndefined();
    await act(async () => view().onLine({ line: 2, marker: ' ', content: 'context' }));
    expect(captured.draft?.snippet).toBe('new\ncontext');
    const beforeTyping = captured.viewRenders;
    await act(async () => captured.draft!.onChange('Please update this'));
    expect(captured.viewRenders).toBe(beforeTyping);
    await act(async () => captured.draft!.onAdd());
    expect(view().comments).toMatchObject([
      { path: 'a.ts', side: 'new', startLine: 1, endLine: 2, snippet: 'new\ncontext', body: 'Please update this' },
    ]);
    await act(async () => view().onScreen('review'));
    expect(view().screen).toBe('review');
    await act(async () => view().onRemove(view().comments[0]!.id));
    expect(view().comments).toEqual([]);
  });
  it('sends the shared review prompt with path:line anchors', async () => {
    await act(async () => view().onFile('a.ts'));
    await act(async () => view().onLine({ line: 1, marker: '+', content: 'new' }));
    await act(async () => view().onLine({ line: 2, marker: ' ', content: 'context' }));
    await act(async () => captured.draft!.onChange('Rename this'));
    await act(async () => captured.draft!.onAdd());
    await act(async () => view().onSend());
    const message = String(vi.mocked(sender).mock.calls.at(-1)?.[1]?.message);
    expect(message).toContain('### a.ts:1-2\n\n> new\n> context\n\nRename this');
  });
  it('wires dirty-tree and auth recovery to the agent and the Git remote settings', async () => {
    const openSettings = vi.fn();
    await act(async () =>
      root.render(
        <GitReviewPanel
          {...fixture.props}
          sessionId="native-review"
          sendSessionFrame={sender}
          openSettings={openSettings}
        />,
      ),
    );
    await act(async () => view().onOpenSettings?.());
    expect(openSettings).toHaveBeenCalledWith('repository-git');
    await act(async () => view().onAskToCommit?.());
    expect(sender).toHaveBeenLastCalledWith('native-review', {
      type: 'follow_up',
      message: expect.stringContaining('topic'),
    });
  });
  it('preserves queued file comments after a failed send and clears only after acceptance', async () => {
    await act(async () => view().onFile('a.ts'));
    await act(async () => view().onComment());
    expect(captured.draft!.snippet).toBe('');
    await act(async () => captured.draft!.onChange('File comment'));
    await act(async () => captured.draft!.onAdd());
    expect(view().comments[0]?.startLine).toBeUndefined();
    sender.mockImplementationOnce(() => {
      throw new Error('Disconnected');
    });
    await act(async () => view().onSend());
    expect(view().error).toBe('Disconnected');
    expect(view().comments).toHaveLength(1);
    await act(async () => view().onSend());
    expect(sender).toHaveBeenLastCalledWith('native-review', {
      type: 'follow_up',
      message: expect.stringContaining('File comment'),
    });
    expect(view().comments).toEqual([]);
  });
  it('resets local navigation and drafts when the session changes', async () => {
    await act(async () => view().onFile('a.ts'));
    await act(async () =>
      root.render(<GitReviewPanel {...fixture.props} sessionId="other-review" sendSessionFrame={sender} />),
    );
    expect(view().screen).toBe('changes');
    expect(view().file).toBeUndefined();
    expect(view().path).toBeUndefined();
  });
  it('keeps the summary through count notifications and rereads it once a sync ends', async () => {
    const update = (patch: { added?: number; pending?: string }) =>
      act(async () => {
        gitChanges.update('native-review', (current) => ({
          ...current,
          changes: { branch: 'topic', added: patch.added ?? 1, removed: 0, files: 1 },
          pending: patch.pending,
        }));
      });
    expect(fetchReviewSummary).toHaveBeenCalledTimes(1);
    await update({ added: 2 });
    await update({ added: 3, pending: 'pulling' });
    expect(fetchReviewSummary).toHaveBeenCalledTimes(1);
    await update({ added: 4 });
    expect(fetchReviewSummary).toHaveBeenCalledTimes(2);
  });
});
