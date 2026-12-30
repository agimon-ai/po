import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it, vi } from 'vitest';

import { PromptEditor } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/PromptEditor';
import { PromptPickerList } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/PromptPickerList';
import { PromptsComposerMenuItem } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/PromptsComposerMenuItem';
import { PromptsDialogHost } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/PromptsDialogHost';
import type { SavedPromptView } from '../../src/types/webPrompts';

vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransport: { fetch: vi.fn() },
}));

const PROMPT: SavedPromptView = { name: 'review', description: 'Review the diff', text: 'Review the diff\nnow' };

describe('the composer menu entry', () => {
  it('offers the library as one menu row', () => {
    const rendered = renderPlugin(PromptsComposerMenuItem, {});

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('composer-menu-prompts');
    expect(rendered.includes('Prompt template')).toBe(true);
  });

  it('sits in a menu rather than a list of choices', () => {
    const rendered = renderPlugin(PromptsComposerMenuItem, {});

    expect(rendered.html).toContain('role="menuitem"');
  });
});

describe('the prompts dialog host', () => {
  it('renders nothing until something asks for the library', () => {
    const { props } = slotPropsFixture();

    const rendered = renderPlugin(PromptsDialogHost, props);

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).not.toContain('prompts-dialog');
  });

  it('mounts with no session focused', () => {
    const { props } = slotPropsFixture({ sessionId: null });

    expect(renderPlugin(PromptsDialogHost, props).error).toBeUndefined();
  });
});

describe('the prompt picker list', () => {
  const listProps = (overrides: Partial<Parameters<typeof PromptPickerList>[0]> = {}) => ({
    prompts: [PROMPT],
    filter: '',
    loading: false,
    busy: false,
    error: '',
    onFilterChange: vi.fn(),
    onInsert: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onRetry: vi.fn(),
    ...overrides,
  });

  it('lists a saved prompt as the command it also is', () => {
    const rendered = renderPlugin(PromptPickerList, listProps());

    expect(rendered.error).toBeUndefined();
    expect(rendered.includes('/review')).toBe(true);
    expect(rendered.includes('Review the diff')).toBe(true);
  });

  it('offers insertion, editing and removing each entry', () => {
    const rendered = renderPlugin(PromptPickerList, listProps());

    expect(rendered.html).toContain('prompts-insert-review');
    expect(rendered.html).toContain('prompts-edit-review');
    expect(rendered.html).toContain('prompts-delete-review');
    expect(rendered.includes('Remove')).toBe(true);
  });

  it('says so when the library is empty', () => {
    const rendered = renderPlugin(PromptPickerList, listProps({ prompts: [] }));

    expect(rendered.includes('No saved prompts yet')).toBe(true);
  });

  it('tells an empty filter result apart from an empty library', () => {
    const rendered = renderPlugin(PromptPickerList, listProps({ filter: 'zzz' }));

    expect(rendered.includes('Nothing matches that filter')).toBe(true);
  });

  it('shows the failure the dialog handed it', () => {
    const rendered = renderPlugin(PromptPickerList, listProps({ error: 'The hub answered 404.' }));

    expect(rendered.includes('The hub answered 404.')).toBe(true);
  });

  it('never shows the prompt body in a row', () => {
    const rendered = renderPlugin(PromptPickerList, listProps());

    expect(rendered.includes('now')).toBe(false);
  });

  it('shows loading separately from an empty library', () => {
    const rendered = renderPlugin(PromptPickerList, listProps({ prompts: [], loading: true }));

    expect(rendered.html).toContain('prompts-loading');
    expect(rendered.html).not.toContain('prompts-empty');
  });
});

describe('the editor', () => {
  const editorProps = (draft = { name: 'review', text: 'body', original: 'review' }, busy = false) => ({
    draft,
    busy,
    onChange: vi.fn(),
    onSave: vi.fn(),
    onCancel: vi.fn(),
  });

  it('renders the draft it was given', () => {
    const rendered = renderPlugin(PromptEditor, editorProps());

    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('prompts-name');
    expect(rendered.html).toContain('prompts-text');
  });

  it('disables save for an incomplete draft', () => {
    const rendered = renderPlugin(PromptEditor, editorProps({ name: '', text: '', original: '' }));

    expect(rendered.html).toContain('disabled');
  });

  it('disables save while a write is in flight', () => {
    const rendered = renderPlugin(PromptEditor, editorProps(undefined, true));

    expect(rendered.html).toContain('disabled');
  });
});

it('translates prompt controls and accessibility copy without translating saved content', () => {
  registerLocaleCatalog('zh-CN', {
    'prompts.ui.filterPrompts': '筛选提示词',
    'prompts.ui.edit': '编辑 /{name}',
  });
  setLocale('zh-CN');
  try {
    const rendered = renderPlugin(PromptPickerList, {
      prompts: [PROMPT],
      filter: '',
      loading: false,
      busy: false,
      error: '',
      onFilterChange: vi.fn(),
      onInsert: vi.fn(),
      onEdit: vi.fn(),
      onDelete: vi.fn(),
      onRetry: vi.fn(),
    });
    expect(rendered.error).toBeUndefined();
    expect(rendered.html).toContain('筛选提示词');
    expect(rendered.html).toContain('编辑 /review');
    expect(rendered.includes('Review the diff')).toBe(true);
    expect(PROMPT.text).toBe('Review the diff\nnow');
    const editor = renderPlugin(PromptEditor, {
      draft: { name: 'review', text: PROMPT.text, original: 'review' },
      busy: false,
      onChange: vi.fn(),
      onSave: vi.fn(),
      onCancel: vi.fn(),
    });
    expect(editor.includes('Review the diff')).toBe(true);
  } finally {
    resetLocaleForTests();
  }
});
