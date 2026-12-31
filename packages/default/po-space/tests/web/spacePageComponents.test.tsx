/// <reference types="node" />
import { createRequire } from 'node:module';

import { act, useState } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SpaceEditorMode } from '../../src/extensions/(frontend)/_components/SpacePageEditor';
import type { SpacePageDraftEntry } from '../../src/extensions/(frontend)/_lib/spacePageDraft';
import { buildSpacePageTree } from '../../src/extensions/(frontend)/_lib/spacePages';

const { releaseImportDom } = await vi.hoisted(() => import('../../../../../tests/support/radixDom'));
releaseImportDom();

const { mockCodeEditor } = vi.hoisted(() => ({
  mockCodeEditor: vi.fn(),
}));

vi.mock('../../src/extensions/(frontend)/_lib/spaceApi', () => ({}));

vi.mock('@agimon-ai/po-web-components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-web-components')>();
  return {
    ...actual,
    CodeEditor: ({
      value,
      onChange,
      readOnly,
      controllerRef,
    }: {
      value: string;
      onChange?: (next: string) => void;
      readOnly?: boolean;
      controllerRef?: { current: { focus: () => void } | null };
    }) => {
      mockCodeEditor({ value, readOnly });
      if (controllerRef) controllerRef.current = { focus: vi.fn() };
      return (
        <textarea
          data-testid="space-code-editor"
          value={value}
          readOnly={readOnly}
          onChange={(e) => onChange?.(e.target.value)}
        />
      );
    },
    Markdown: ({ text }: { text: string }) => <div data-testid="mock-markdown">{text}</div>,
  };
});

const requireFixture = createRequire(new URL('../../../../clients/po-web/package.json', import.meta.url));
const { JSDOM } = requireFixture('jsdom') as {
  JSDOM: new (html: string) => { window: Window & typeof globalThis };
};

describe('SpacePageTree and SpacePageEditor', () => {
  let host: HTMLDivElement;
  let root: Root;
  let closeDom: () => void;
  let SpaceView: typeof import('../../src/extensions/(frontend)/_components/SpacePage').SpaceView;
  let SpacePageEditor: typeof import('../../src/extensions/(frontend)/_components/SpacePageEditor').SpacePageEditor;
  let SpacePageTree: typeof import('../../src/extensions/(frontend)/_components/SpacePageTree').SpacePageTree;

  beforeEach(async () => {
    const dom = new JSDOM('<div id="root"></div>');
    closeDom = () => dom.window.close();
    for (const name of [
      'window',
      'document',
      'Element',
      'EventTarget',
      'HTMLElement',
      'HTMLInputElement',
      'HTMLFormElement',
      'HTMLSelectElement',
      'DocumentFragment',
      'CustomEvent',
      'KeyboardEvent',
      'Node',
      'NodeFilter',
      'Event',
      'MutationObserver',
      'getComputedStyle',
    ] as const) {
      vi.stubGlobal(name, dom.window[name]);
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    ({ SpaceView } = await import('../../src/extensions/(frontend)/_components/SpacePage'));
    ({ SpacePageEditor } = await import('../../src/extensions/(frontend)/_components/SpacePageEditor'));
    ({ SpacePageTree } = await import('../../src/extensions/(frontend)/_components/SpacePageTree'));
    const { createRoot } = await import('react-dom/client');
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    closeDom();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('supports tree filtering, expand/collapse, keyboard navigation, subpage creation, error retry, and footer actions', async () => {
    const nodes = buildSpacePageTree(
      [
        { path: 'Plan.md', name: 'Plan.md', size: 10, modifiedAt: 1 },
        { path: 'Plan/Goals.md', name: 'Goals.md', size: 10, modifiedAt: 1 },
        { path: 'Budget.pdf', name: 'Budget.pdf', size: 10, modifiedAt: 1 },
      ],
      [
        { path: 'Plan', name: 'Plan', modifiedAt: 1 },
        { path: 'Archive', name: 'Archive', modifiedAt: 1 },
      ],
    );
    const onSelectPage = vi.fn();
    const onCreatePage = vi.fn();
    const onFromTemplate = vi.fn();
    const onRetry = vi.fn();

    function Harness() {
      const [filter, setFilter] = useState('');
      return (
        <SpacePageTree
          nodes={nodes}
          selectedPath="Plan.md"
          dirtyPaths={new Set(['Plan.md'])}
          canWrite
          filter={filter}
          onFilterChange={setFilter}
          onSelectPage={onSelectPage}
          onCreatePage={onCreatePage}
          onFromTemplate={onFromTemplate}
          error="Load failed"
          onRetry={onRetry}
        />
      );
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // Error banner & Try again
    expect(host.querySelector('[data-testid="space-page-tree-error"]')?.textContent).toContain('Load failed');
    const retryBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Try again'));
    await act(async () => {
      retryBtn?.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    // New page button
    const newPageBtn = host.querySelector<HTMLButtonElement>('[data-testid="space-new-page-btn"]');
    await act(async () => {
      newPageBtn?.click();
    });
    expect(onCreatePage).toHaveBeenCalledWith(undefined);

    // Expand Plan via chevron button, then collapse, then keyboard navigate
    const planRow = host.querySelector<HTMLDivElement>('[data-testid="space-tree-node-Plan.md"]')!;
    const expandBtn = planRow.querySelector<HTMLButtonElement>('button[aria-label*="Expand"]')!;
    await act(async () => {
      expandBtn.click();
    });
    expect(host.querySelector('[data-testid="space-tree-node-Plan/Goals.md"]')).not.toBeNull();

    // Keyboard navigation: ArrowDown, ArrowUp, ArrowLeft, ArrowRight, Enter
    await act(async () => {
      planRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      planRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      planRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
      planRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      planRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelectPage).toHaveBeenCalledWith('Plan.md');

    // Add subpage button on Plan.md
    const addSubBtn = host.querySelector<HTMLButtonElement>('[data-testid="space-add-subpage-Plan.md"]')!;
    await act(async () => {
      addSubBtn.click();
    });
    expect(onCreatePage).toHaveBeenCalledWith('Plan');

    // Folder row click / Enter toggles expand
    const archiveRow = host.querySelector<HTMLDivElement>('[data-testid="space-tree-node-Archive"]')!;
    await act(async () => {
      archiveRow.click();
      archiveRow.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });

    // Footer button (sole From template... trigger; Trash lives in Host More)
    const tmplBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('From template'));
    await act(async () => {
      tmplBtn?.click();
    });
    expect(onFromTemplate).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain('Recently deleted');

    // Filter input matches and no-matches empty state
    const filterInput = host.querySelector<HTMLInputElement>('[data-testid="space-page-filter"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(filterInput, 'zzzz-no-match');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
      filterInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // Re-render without error to verify no-matches empty state
    await act(async () => {
      root.render(
        <SpacePageTree
          nodes={nodes}
          canWrite={false}
          filter="zzzz-no-match"
          onFilterChange={vi.fn()}
          onSelectPage={onSelectPage}
          onCreatePage={onCreatePage}
        />,
      );
    });
    expect(host.querySelector('[data-testid="space-page-tree-empty"]')?.textContent).toContain('No matching pages');
  });

  it('offers the page reference for manual copying when the clipboard rejects', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('Clipboard unavailable'));
    await act(async () => {
      root.render(
        <SpacePageEditor
          space="personal"
          path="Notes.md"
          mode="preview"
          onModeChange={vi.fn()}
          canWrite={false}
          canDelete={false}
          canMoveOut={false}
          hasChildFolder={false}
          onChangeText={vi.fn()}
          onSave={vi.fn()}
          onReloadLatest={vi.fn()}
          onKeepMine={vi.fn()}
          onSaveAsCopy={vi.fn()}
          onRecreateHere={vi.fn()}
          onDiscard={vi.fn()}
          onRetryLoad={vi.fn()}
        />,
      );
    });
    const trigger = host.querySelector('[data-testid="space-page-more"]')!;
    await act(async () => {
      trigger.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const item = document.querySelector<HTMLElement>('[role="menuitem"]');
    expect(item, document.body.textContent ?? '').not.toBeNull();
    await act(async () => item!.click());
    expect(host.querySelector('output')?.textContent).toContain("Couldn't copy: @space:personal/Notes.md");
  });
  it('supports editor modes, Cmd+S save, leaf title rename, parent hint, copy reference, and conflict/missing/error banners', async () => {
    const onSave = vi.fn();
    const onReloadLatest = vi.fn();
    const onKeepMine = vi.fn();
    const onSaveAsCopy = vi.fn();
    const onRecreateHere = vi.fn();
    const onDiscard = vi.fn();
    const onRetryLoad = vi.fn();
    const onRenameTitle = vi.fn();
    const onChangeText = vi.fn();
    const onBack = vi.fn();
    const onOpenInSession = vi.fn();

    const makeDraft = (status: SpacePageDraftEntry['status'], errorMessage?: string): SpacePageDraftEntry => ({
      key: 'local\npersonal\nNotes.md',
      hostId: 'local',
      spaceId: 'personal',
      path: 'Notes.md',
      text: '# Notes',
      baseText: '# Saved notes',
      baseSha256: 'a'.repeat(64),
      status,
      activationGeneration: 1,
      draftVersion: 2,
      submittedVersion: 1,
      errorMessage,
    });

    function EditorHarness({
      draft,
      hasChildFolder = false,
    }: {
      draft: SpacePageDraftEntry;
      hasChildFolder?: boolean;
    }) {
      const [mode, setMode] = useState<SpaceEditorMode>('edit');
      return (
        <SpacePageEditor
          space="personal"
          path="Notes.md"
          draft={draft}
          mode={mode}
          onModeChange={setMode}
          canWrite
          canDelete
          canMoveOut
          hasChildFolder={hasChildFolder}
          autoFocusEditor
          onBack={onBack}
          onChangeText={onChangeText}
          onSave={onSave}
          onReloadLatest={onReloadLatest}
          onKeepMine={onKeepMine}
          onSaveAsCopy={onSaveAsCopy}
          onRecreateHere={onRecreateHere}
          onDiscard={onDiscard}
          onRetryLoad={onRetryLoad}
          onAddSubpage={vi.fn()}
          onOpenInSession={onOpenInSession}
          onRenameItem={onRenameTitle}
          onMoveItem={vi.fn()}
          onDownloadItem={vi.fn()}
          onDeleteItem={vi.fn()}
        />
      );
    }

    // Dirty state: test mode toggles, Cmd+S, title rename, copy reference
    await act(async () => {
      root.render(<EditorHarness draft={makeDraft('dirty')} />);
    });

    const editorContainer = host.querySelector<HTMLDivElement>('[data-testid="space-page-editor"]')!;
    await act(async () => {
      editorContainer.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledTimes(1);

    // Switch to preview and back to edit
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-mode-preview"]')?.click();
    });
    expect(host.querySelector('[data-testid="space-page-preview"]')).not.toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-mode-edit"]')?.click();
    });
    expect(host.querySelector('[data-testid="space-code-editor"]')).not.toBeNull();

    const openMore = async () => {
      const trigger = host.querySelector<HTMLButtonElement>('[data-testid="space-page-more"]')!;
      await act(async () => trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    };
    await openMore();
    await act(async () => document.querySelector<HTMLElement>('[data-testid="space-mode-split"]')!.click());
    expect(host.querySelector('[data-testid="space-code-editor"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="space-page-preview"]')).not.toBeNull();

    const action = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent === label)!;
    await openMore();
    await act(async () => action('Rename').click());
    expect(onRenameTitle).toHaveBeenCalledTimes(1);
    await openMore();
    await act(async () => action('Copy reference').click());
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('@space:personal/Notes.md');

    // Conflict banner actions (with red danger confirmation for destructive options)
    await act(async () => {
      root.render(<EditorHarness draft={makeDraft('conflict')} hasChildFolder />);
    });
    expect(host.querySelector('[data-testid="space-conflict-banner"]')).not.toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-conflict-save-copy"]')?.click();
    });
    expect(onSaveAsCopy).toHaveBeenCalledTimes(1);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-conflict-keep-mine"]')?.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-conflict-confirm-replace"]')?.click();
    });
    expect(onKeepMine).toHaveBeenCalledTimes(1);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-conflict-reload"]')?.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-conflict-confirm-discard"]')?.click();
    });
    expect(onReloadLatest).toHaveBeenCalledTimes(1);

    // Dirty missing banner actions
    await act(async () => {
      root.render(<EditorHarness draft={{ ...makeDraft('missing'), text: '# Unsaved missing' }} />);
    });
    expect(host.querySelector('[data-testid="space-missing-banner"]')).not.toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-missing-recreate"]')?.click();
      host.querySelector<HTMLButtonElement>('[data-testid="space-missing-save-copy"]')?.click();
      host.querySelector<HTMLButtonElement>('[data-testid="space-missing-discard"]')?.click();
    });
    expect(onRecreateHere).toHaveBeenCalledTimes(1);
    expect(onSaveAsCopy).toHaveBeenCalledTimes(2);
    expect(onDiscard).toHaveBeenCalledTimes(1);

    // Save error banner + sole primary Try again (toolbar Save hidden)
    await act(async () => {
      root.render(<EditorHarness draft={{ ...makeDraft('error'), failedOp: 'save' }} />);
    });
    expect(host.querySelector('[data-testid="space-editor-error-banner"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="space-save-btn"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-save-retry"]')?.click();
    });
    expect(onSave).toHaveBeenCalledTimes(2);

    // Unverified load error EmptyState + Try again
    await act(async () => {
      root.render(<EditorHarness draft={{ ...makeDraft('error'), baseSha256: undefined, failedOp: 'load' }} />);
    });
    expect(host.querySelector('[data-testid="space-load-error"]')).not.toBeNull();
    const retryBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Try again'));
    await act(async () => {
      retryBtn?.click();
    });
    expect(onRetryLoad).toHaveBeenCalledTimes(1);

    // Denied and read-only drafts remain readable but cannot be saved.
    for (const status of ['denied', 'read_only'] as const) {
      await act(async () => root.render(<EditorHarness draft={makeDraft(status)} />));
      expect(
        host.querySelector(`[data-testid="space-${status === 'denied' ? 'denied' : 'readonly'}-banner"]`),
      ).not.toBeNull();
      expect(host.querySelector('[data-testid="space-save-btn"]')).toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="space-access-retry"]')!.click());
    }
    expect(onRetryLoad).toHaveBeenCalledTimes(3);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="space-access-discard"]')!.click());
    expect(onDiscard).toHaveBeenCalledTimes(2);
    await act(async () =>
      root.render(<EditorHarness draft={{ ...makeDraft('clean'), readOnlyReason: 'File too large' }} />),
    );
    expect(host.querySelector('output[data-testid="space-editor-readonly-reason"]')?.textContent).toBe(
      'File too large',
    );

    // Loading state
    await act(async () => {
      root.render(<EditorHarness draft={makeDraft('loading')} />);
    });
    expect(host.textContent).toContain('Loading page');
  });

  it('covers SpaceView Pages-mode states (denied+draft, non-Markdown preview, empty, loading) and SpaceUnsavedGuardDialog', async () => {
    const spaces = [{ id: 'personal', label: 'Personal', kind: 'personal' as const }];
    const onOpenInSession = vi.fn();
    const onDownloadItem = vi.fn();
    const onClosePreview = vi.fn();
    const onCreatePage = vi.fn();
    const onFromTemplate = vi.fn();
    const onRetry = vi.fn();
    const draft: SpacePageDraftEntry = {
      key: 'local\npersonal\nNotes.md',
      hostId: 'local',
      spaceId: 'personal',
      path: 'Notes.md',
      text: '# Local unsaved',
      baseText: '# Saved',
      baseSha256: 'a'.repeat(64),
      status: 'denied',
      activationGeneration: 1,
      draftVersion: 2,
      submittedVersion: 1,
    };

    // 1. Denied with preserved local draft
    await act(async () => {
      root.render(
        <SpaceView
          spaces={spaces}
          space="personal"
          onSpaceChange={vi.fn()}
          items={[]}
          now={Date.now()}
          denied
          draft={draft}
          path="Notes.md"
          onDraftChange={vi.fn()}
          onOpen={vi.fn()}
          onRetry={onRetry}
        />,
      );
    });
    expect(host.textContent).toContain('You no longer have access to this space.');

    // 2. Non-Markdown file preview in Pages mode (with previewMissing)
    await act(async () => {
      root.render(
        <SpaceView
          spaces={spaces}
          space="personal"
          onSpaceChange={vi.fn()}
          items={[{ path: 'report.pdf', name: 'report.pdf', size: 120, modifiedAt: 1 }]}
          now={Date.now()}
          path="report.pdf"
          previewMissing
          onOpen={vi.fn()}
          onOpenInSession={onOpenInSession}
          onDownloadItem={onDownloadItem}
          onClosePreview={onClosePreview}
        />,
      );
    });
    expect(host.textContent).toContain('File not found');
    const workBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Open in session'));
    const dlBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Download'));
    const closeBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Close'));
    await act(async () => {
      workBtn?.click();
      dlBtn?.click();
      closeBtn?.click();
    });
    expect(onOpenInSession).toHaveBeenCalledWith('report.pdf');
    expect(onDownloadItem).toHaveBeenCalledWith('report.pdf');
    expect(onClosePreview).toHaveBeenCalledTimes(1);

    // 3. Loading and empty states in Pages mode
    await act(async () => {
      root.render(
        <SpaceView
          spaces={spaces}
          space="personal"
          onSpaceChange={vi.fn()}
          items={[]}
          loading
          now={Date.now()}
          onOpen={vi.fn()}
        />,
      );
    });
    expect(host.textContent).toContain('Loading Space');

    await act(async () => {
      root.render(
        <SpaceView
          spaces={spaces}
          space="personal"
          onSpaceChange={vi.fn()}
          items={[]}
          now={Date.now()}
          onOpen={vi.fn()}
          onCreatePage={onCreatePage}
          onFromTemplate={onFromTemplate}
        />,
      );
    });
    expect(host.querySelector('[data-testid="space-pages-empty"]')).not.toBeNull();
  });

  it('covers SpaceDirtyDeleteDialog, SpaceUnsavedGuardDialog conflict/missing modes, read_only/clean-missing editor states, and W1 OpenInSessionDialog error/retry', async () => {
    const { SpaceDirtyDeleteDialog, SpaceUnsavedGuardDialog, OpenInSessionDialog } =
      await import('../../src/extensions/(frontend)/_components/SpaceDialogs');
    const { SpacePageEditor } = await import('../../src/extensions/(frontend)/_components/SpacePageEditor');

    const onKeepEditing = vi.fn();
    const onDiscardAndDelete = vi.fn();
    await act(async () => {
      root.render(
        <SpaceDirtyDeleteDialog
          open
          name="Plan.md"
          onKeepEditing={onKeepEditing}
          onDiscardAndDelete={onDiscardAndDelete}
        />,
      );
    });
    expect(document.body.textContent).toContain('Delete "Plan.md" with unsaved edits?');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="space-dirty-delete-keep"]')?.click();
      document.querySelector<HTMLButtonElement>('[data-testid="space-dirty-delete-confirm"]')?.click();
    });
    expect(onKeepEditing).toHaveBeenCalledTimes(1);
    expect(onDiscardAndDelete).toHaveBeenCalledTimes(1);

    const onSaveAsCopy = vi.fn();
    const onRecreateHere = vi.fn();
    await act(async () => {
      root.render(
        <SpaceUnsavedGuardDialog
          open
          pageTitle="Plan"
          mode="conflict"
          onStay={vi.fn()}
          onDiscard={vi.fn()}
          onSave={vi.fn()}
          onSaveAsCopy={onSaveAsCopy}
        />,
      );
    });
    expect(document.querySelector('[data-testid="space-guard-save-copy"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="space-guard-save"]')).toBeNull();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="space-guard-save-copy"]')?.click();
    });
    expect(onSaveAsCopy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <SpaceUnsavedGuardDialog
          open
          pageTitle="Plan"
          mode="missing"
          onStay={vi.fn()}
          onDiscard={vi.fn()}
          onSave={vi.fn()}
          onSaveAsCopy={onSaveAsCopy}
          onRecreateHere={onRecreateHere}
        />,
      );
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="space-guard-recreate"]')?.click();
    });
    expect(onRecreateHere).toHaveBeenCalledTimes(1);

    // W1 OpenInSessionDialog load error + Try again
    const onRetryPicker = vi.fn();
    await act(async () => {
      root.render(
        <OpenInSessionDialog
          open
          fileName="Plan.md"
          spaceLabel="Personal"
          hostLabel="MacBook Pro (mac)"
          sessions={[]}
          error="Network down"
          onClose={vi.fn()}
          onRetry={onRetryPicker}
          onSelectSession={vi.fn()}
          onCreateSession={vi.fn()}
        />,
      );
    });
    expect(document.body.textContent).toContain("Couldn't load sessions");
    expect(document.body.textContent).not.toContain('Network down');
    const tryAgain = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Try again');
    await act(async () => tryAgain?.click());
    expect(onRetryPicker).toHaveBeenCalledTimes(1);

    // SpacePageEditor read_only + clean missing states
    const onBackToSpace = vi.fn();
    const onRetryAccess = vi.fn();
    const baseDraft: SpacePageDraftEntry = {
      key: 'local\npersonal\nPlan.md',
      hostId: 'local',
      spaceId: 'personal',
      path: 'Plan.md',
      text: '# Local edit',
      baseText: '# Saved',
      baseSha256: 'a'.repeat(64),
      status: 'read_only',
      activationGeneration: 1,
      draftVersion: 1,
    };
    await act(async () => {
      root.render(
        <SpacePageEditor
          space="personal"
          spaceLabel="Personal"
          path="Plan.md"
          draft={baseDraft}
          mode="preview"
          onModeChange={vi.fn()}
          canWrite={false}
          canDelete={false}
          canMoveOut={false}
          hasChildFolder={false}
          onChangeText={vi.fn()}
          onSave={vi.fn()}
          onReloadLatest={vi.fn()}
          onKeepMine={vi.fn()}
          onSaveAsCopy={vi.fn()}
          onRecreateHere={vi.fn()}
          onDiscard={vi.fn()}
          onRetryLoad={vi.fn()}
          onRetryAccess={onRetryAccess}
        />,
      );
    });
    expect(host.querySelector('[data-testid="space-readonly-banner"]')).not.toBeNull();
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="space-access-retry"]')?.click();
    });
    expect(onRetryAccess).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <SpacePageEditor
          space="personal"
          spaceLabel="Personal"
          path="Plan.md"
          draft={{ ...baseDraft, text: '# Saved', status: 'missing' }}
          mode="preview"
          onModeChange={vi.fn()}
          canWrite
          canDelete
          canMoveOut
          hasChildFolder={false}
          onBackToSpace={onBackToSpace}
          onChangeText={vi.fn()}
          onSave={vi.fn()}
          onReloadLatest={vi.fn()}
          onKeepMine={vi.fn()}
          onSaveAsCopy={vi.fn()}
          onRecreateHere={vi.fn()}
          onDiscard={vi.fn()}
          onRetryLoad={vi.fn()}
        />,
      );
    });
    expect(host.querySelector('[data-testid="space-missing-clean"]')).not.toBeNull();
    const backBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Back to Personal');
    await act(async () => backBtn?.click());
    expect(onBackToSpace).toHaveBeenCalledTimes(1);
  });
});
