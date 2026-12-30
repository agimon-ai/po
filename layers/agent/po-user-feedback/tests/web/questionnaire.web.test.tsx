import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { isValidElement, type ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ values: [] as unknown[], setters: [] as ReturnType<typeof vi.fn>[] }));
const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@agimon-ai/po-web-security/browser', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransport: { fetch },
}));
vi.mock('@agimon-ai/po-core/web', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/web')>();
  return {
    ...actual,
    useT: () => actual.t,
    sessionApiPath: (sessionId: string) => `/api/workspaces/w1/sessions/${sessionId}`,
  };
});
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useEffect: () => undefined,
  useRef: () => ({ current: null }),
  useState: () => {
    const setter = vi.fn();
    hooks.setters.push(setter);
    return [hooks.values.shift(), setter];
  },
}));
vi.mock('@agimon-ai/po-web-components', () => ({
  Badge: 'Badge',
  Button: 'Button',
  ChevronDownIcon: 'ChevronDownIcon',
  ChevronUpIcon: 'ChevronUpIcon',
  Kbd: 'Kbd',
  Markdown: 'Markdown',
  OptionLabel: 'OptionLabel',
  OptionRow: 'OptionRow',
  SectionLabel: 'SectionLabel',
  Separator: 'Separator',
  Textarea: 'Textarea',
}));

import { QuestionnairePrompt } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/QuestionnairePrompt';
import {
  emptyDraft,
  type QuestionnaireDraft,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/questionnaireDraft';

function nodes(value: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement<Record<string, unknown>>(value)) return [];
  return [value, ...nodes(value.props.children)];
}

function call(tree: unknown, id: string, action: string, ...args: unknown[]) {
  const node = nodes(tree).find((item) => item.props['data-testid'] === id);
  if (!node) throw new Error(`Missing ${id}`);
  (node.props[action] as (...values: unknown[]) => void)(...args);
}
function render(
  preview = true,
  draft: QuestionnaireDraft = emptyDraft(2),
  current = 0,
  cursor = 0,
  sessionId: string | null = 'preview-session',
  collapsed = false,
) {
  // Setters are indexed by hook order, so each render starts its own list.
  hooks.setters = [];
  hooks.values = [draft, current, cursor, collapsed];
  const answer = vi.fn();
  const tree = QuestionnairePrompt({
    ...toolMessagePropsFixture({
      toolName: 'ask_user_question',
      args: {
        questions: [
          {
            question: 'Choose a concept',
            options: [
              { label: 'A', ...(preview ? { preview: '![Concept A](/concept-a.png)' } : {}) },
              { label: 'B', ...(preview ? { preview: 'Concept B' } : {}) },
            ],
          },
          { question: 'Details', options: [{ label: 'Short' }] },
        ],
      },
    }).props,
    sessionId,
    dialog: { id: 'test', method: 'select', title: '', message: '', options: [], placeholder: '', prefill: '' },
    answer,
    cancel: vi.fn(),
  });
  const body = nodes(tree).find((node) => typeof node.props.onCursor === 'function');
  if (!body) return { tree, body: null, answer };
  return { tree, body: (body.type as (props: unknown) => ReactElement)(body.props), answer };
}

beforeEach(() => {
  fetch.mockReset();
});

it('clicking a concept updates its preview cursor and draft without advancing or sending', () => {
  const { body, answer } = render();
  const option = nodes(body).find((node) => node.props['data-testid'] === 'questionnaire-option-1');
  if (!option) throw new Error('Option missing');
  (option.props.onClick as () => void)();
  expect(hooks.setters[2]).toHaveBeenCalledWith(1);
  expect(hooks.setters[0]).toHaveBeenCalledWith([
    { selected: ['B'], custom: null, notes: '' },
    { selected: [], custom: null, notes: '' },
  ]);
  expect(hooks.setters[1]).not.toHaveBeenCalled();
  expect(answer).not.toHaveBeenCalled();
  const preview = nodes(body).find((node) => node.props['data-testid'] === 'questionnaire-preview');
  expect(nodes(preview).find((node) => node.type === 'Markdown')?.props.text).toContain('/concept-a.png');
});

it('loads local preview images through the session file route instead of browser file paths', async () => {
  fetch.mockResolvedValue(new Response(new Blob(['png'], { type: 'image/png' })));
  const { body } = render();
  const markdown = nodes(body).find((node) => node.type === 'Markdown');
  const loadImage = markdown?.props.loadImage as (path: string) => Promise<{ url: string; dispose(): void }>;
  const asset = await loadImage('.tmp/approved target.png');
  expect(fetch).toHaveBeenCalledWith(
    '/api/workspaces/w1/sessions/preview-session/file?path=.tmp%2Fapproved%20target.png',
    {
      cache: 'no-store',
    },
  );
  expect(asset.url).toMatch(/^blob:/);
  asset.dispose();

  fetch.mockResolvedValue(new Response(null, { status: 403 }));
  await expect(loadImage('../outside.png')).rejects.toThrow('Image could not be loaded (403).');

  const missing = render(true, emptyDraft(2), 0, 0, null);
  const missingLoader = nodes(missing.body).find((node) => node.type === 'Markdown')?.props
    .loadImage as typeof loadImage;
  await expect(missingLoader('preview.png')).rejects.toThrow('The session is unavailable.');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['artifact:reviews/light closed.png', '@artifact:reviews/深色.png'])(
  'loads %s from the owning session artifact route',
  async (reference) => {
    fetch.mockResolvedValue(new Response(new Blob(['png'], { type: 'image/png' })));
    const { body } = render();
    const loadImage = nodes(body).find((node) => node.type === 'Markdown')?.props.loadImage as (
      path: string,
    ) => Promise<{ url: string; dispose(): void }>;
    const asset = await loadImage(reference);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `/api/workspaces/w1/sessions/preview-session/plugins/artifacts/content?path=${encodeURIComponent(reference.replace(/^@?artifact:/u, ''))}`,
      { cache: 'no-store' },
    );
    expect(asset.url).toMatch(/^blob:/);
    asset.dispose();
  },
);

it('folds to the step bar and ignores keys until it is opened again', () => {
  const open = render();
  call(open.tree, 'questionnaire-collapse', 'onClick');
  expect(hooks.setters[3]).toHaveBeenCalledWith(true);

  const { tree, body, answer } = render(true, emptyDraft(2), 0, 0, 'preview-session', true);
  expect(body).toBeNull();
  expect(nodes(tree).some((node) => node.props['data-testid'] === 'questionnaire-submit')).toBe(false);
  for (const key of ['Enter', 'ArrowDown', 'Escape']) {
    call(tree, 'questionnaire', 'onKeyDown', { key, preventDefault() {} });
  }
  expect(hooks.setters[0]).not.toHaveBeenCalled();
  expect(hooks.setters[2]).not.toHaveBeenCalled();
  expect(answer).not.toHaveBeenCalled();
  call(tree, 'questionnaire-collapse', 'onClick');
  expect(hooks.setters[3]).toHaveBeenCalledWith(false);
  const steps = nodes(tree).find((node) => typeof node.props.onPick === 'function');
  if (!steps) throw new Error('Missing step bar');
  (steps.props.onPick as (index: number) => void)(1);
  expect(hooks.setters[1]).toHaveBeenCalledWith(1);
});

it('keeps plain questions compact and preserves their automatic advance', () => {
  const { body } = render(false);
  expect(nodes(body).some((node) => node.props['data-testid'] === 'questionnaire-preview')).toBe(false);
  const option = nodes(body).find((node) => node.props['data-testid'] === 'questionnaire-option-0');
  if (!option) throw new Error('Option missing');
  (option.props.onClick as () => void)();
  expect(hooks.setters[1]).toHaveBeenCalledWith(1);
});

it('supports keyboard preview browsing, selection, question navigation and explicit submission', () => {
  const { tree, answer } = render();
  const press = (key: string, ctrlKey = false) =>
    call(tree, 'questionnaire', 'onKeyDown', { key, ctrlKey, preventDefault() {} });
  press('ArrowDown');
  expect(hooks.setters[2]).toHaveBeenCalledWith(1);
  press('ArrowUp');
  press('ArrowRight');
  expect(hooks.setters[1]).toHaveBeenCalledWith(1);
  press('ArrowLeft');
  press('Enter');
  expect(hooks.setters[0]).toHaveBeenCalled();
  press('Enter', true);
  expect(answer).not.toHaveBeenCalled();
  press('Escape');
  press('Tab');
});

it('submits completed answers only through the explicit action', () => {
  const { tree, answer } = render(true, [
    { selected: ['B'], custom: null, notes: 'Keep it calm' },
    { selected: ['Short'], custom: null, notes: '' },
  ]);
  call(tree, 'questionnaire-submit', 'onClick');
  expect(answer).toHaveBeenCalledOnce();
});

it('keeps custom answers and missing previews readable', () => {
  const { tree, body } = render(true, [
    { selected: [], custom: 'My direction', notes: 'A note' },
    { selected: [], custom: null, notes: '' },
  ]);
  expect(nodes(body).some((node) => node.type === 'Markdown')).toBe(false);
  call(body, 'questionnaire-custom', 'onChange', { target: { value: 'Updated' } });
  call(body, 'questionnaire-notes', 'onChange', { target: { value: 'New note' } });
  call(body, 'questionnaire-option-custom', 'onClick');
  call(tree, 'questionnaire', 'onKeyDown', { key: 'ArrowDown' });
  expect(hooks.setters[2]).not.toHaveBeenCalled();
  for (const key of ['Escape', 'Enter', 'ArrowDown']) {
    call(body, 'questionnaire-custom', 'onKeyDown', { key, preventDefault() {}, stopPropagation() {} });
  }
  call(body, 'questionnaire-notes', 'onKeyDown', { key: 'Enter', preventDefault() {}, stopPropagation() {} });
  expect(hooks.setters[0]).toHaveBeenCalled();
  const missing = render(true, emptyDraft(2), 0, 5);
  expect(nodes(missing.body).some((node) => node.type === 'Markdown')).toBe(false);
});

it('localizes controls without translating question text or submitted answers', async () => {
  const { registerLocaleCatalog, setLocale, resetLocaleForTests } = await import('@agimon-ai/po-core/web');
  registerLocaleCatalog('zh-CN', { 'userFeedback.ui.submit': '提交回答', 'userFeedback.ui.cancel': '取消' });
  setLocale('zh-CN');
  try {
    const draft = [
      { selected: ['A'], custom: null, notes: 'raw note' },
      { selected: ['Short'], custom: null, notes: '' },
    ];
    const { tree, body, answer } = render(true, draft);
    expect(nodes(tree).find((node) => node.props['data-testid'] === 'questionnaire-submit')?.props.children).toBe(
      '提交回答',
    );
    expect(nodes(body).find((node) => node.props['data-testid'] === 'questionnaire-question')?.props.children).toBe(
      'Choose a concept',
    );
    call(tree, 'questionnaire-submit', 'onClick');
    expect(answer.mock.calls[0]?.[0]).toContain('A');
    expect(answer.mock.calls[0]?.[0]).toContain('raw note');
    expect(draft[0]?.selected).toEqual(['A']);
  } finally {
    resetLocaleForTests();
  }
});
