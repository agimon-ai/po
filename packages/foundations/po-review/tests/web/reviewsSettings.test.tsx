// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ReviewsSettingsPanel } from '../../src/extensions/(frontend)/setting/_components/ReviewsSettingsPanel';
import {
  ReviewsSettingsView,
  type ReviewsSettingsViewProps,
} from '../../src/extensions/(frontend)/setting/_components/ReviewsSettingsView';
import type { ReviewSettingsFeature } from '../../src/types/reviewSettings';

const catalog = [
  { id: 'a/one', name: 'One', provider: 'a', providerName: 'Alpha' },
  { id: 'b/two', name: 'Two', provider: 'b', providerName: 'Beta' },
];
const feature: ReviewSettingsFeature = {
  descriptor: {
    id: 'extra',
    label: 'Extra review',
    icon: 'shield',
    description: 'Check extra rules.',
    selection: 'multiple',
    maxModels: 2,
    defaultEnabled: true,
    supportsWorkspace: true,
    order: 3,
  },
  local: { models: ['a/one'] },
  inherited: { models: [], enabled: true, origins: { enabled: 'host', models: 'default' } },
  effective: { models: ['a/one'], enabled: true, origins: { enabled: 'host', models: 'workspace' } },
};
const onChange = vi.fn();
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  onChange.mockClear();
});
function render(props: Partial<ReviewsSettingsViewProps> = {}, entry = feature) {
  act(() =>
    root.render(
      <ReviewsSettingsView
        state={{ scope: 'workspace', writable: true, hash: 'hash', registryRevision: 1, features: [entry] }}
        catalog={catalog}
        onChange={onChange}
        onReload={vi.fn()}
        {...props}
      />,
    ),
  );
}
function button(text: string) {
  return [...document.querySelectorAll('button')].find(
    (el) => (el.getAttribute('aria-label') ?? el.textContent) === text,
  )!;
}
function key(el: Element, key: string) {
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}
it('only changes the edited field and resets both overrides on request', () => {
  render();
  expect(document.body.textContent).toContain('Inherited from this computer');
  act(() => button('Extra review').click());
  act(() => button('Remove One').click());
  act(() => button('Reset to inherited').click());
  expect(onChange.mock.calls).toEqual([
    [{ id: 'extra', enabled: false }],
    [{ id: 'extra', models: [] }],
    [{ id: 'extra', models: null, enabled: null }],
  ]);
});
it('keeps stale selections removable and distinguishes a failed catalog from a disconnected provider', () => {
  render({ catalog: undefined, catalogError: true });
  expect(document.body.textContent).toContain('Could not load models');
  expect(document.body.textContent).not.toContain('Unavailable');
  render({ catalog: [] });
  expect(document.body.textContent).toContain('Unavailable');
  act(() => button('Remove a/one').click());
  expect(onChange).toHaveBeenCalledWith({ id: 'extra', models: [] });
});
it('blocks conflicting edits, preserves disabled selections and enforces the model limit', () => {
  render({ error: 'conflict' });
  expect(button('Extra review').disabled).toBe(true);
  render({}, { ...feature, effective: { ...feature.effective, enabled: false } });
  expect(button('Remove One').disabled).toBe(true);
  render({}, { ...feature, effective: { ...feature.effective, models: ['a/one', 'b/two'] } });
  expect(button('Add model').disabled).toBe(true);
});
const tiers = {
  fast: { model: 'a/one', models: ['a/one'], thinking: 'low' },
  standard: { model: 'b/two', models: ['b/two'], thinking: 'medium' },
  strong: { model: 'b/two', models: ['b/two', 'a/one'], thinking: 'high' },
};

it('offers tiers and provider-grouped models in multiple selection and appends the chosen model', async () => {
  render({ tiers });
  await act(async () => button('Add model').click());
  const input = document.querySelector('[role=combobox]')!;
  expect(document.querySelectorAll('[role=option]')).toHaveLength(5);
  expect(document.body.textContent).toContain('Model tiers');
  expect(document.body.textContent).toContain('One · low');
  expect(document.querySelector('[aria-selected=true]')?.textContent).toContain('One');
  key(input, 'ArrowDown');
  key(input, 'Enter');
  expect(onChange).toHaveBeenCalledWith({ id: 'extra', models: ['a/one', 'b/two'] });
});

it('adds a tier to multiple-selection reviewers and renders its live summary without Unavailable', async () => {
  render({ tiers });
  await act(async () => button('Add model').click());
  const options = [...document.querySelectorAll<HTMLElement>('[role=option]')];
  const standardOption = options.find((el) => el.textContent?.includes('Standard'))!;
  await act(async () => standardOption.click());
  expect(onChange).toHaveBeenCalledWith({ id: 'extra', models: ['a/one', 'standard'] });

  render({ tiers }, { ...feature, effective: { ...feature.effective, models: ['standard', 'a/one:high'] } });
  expect(document.body.textContent).toContain('Standard');
  expect(document.body.textContent).toContain('Two · medium');
  expect(document.body.textContent).not.toContain('Unavailable');
  expect(button('Remove Standard')).toBeDefined();
});

it('renders ModelChoice for a single reviewer, picks a tier, picks custom and resets to Automatic', async () => {
  const single = { ...feature, descriptor: { ...feature.descriptor, selection: 'single' as const, maxModels: 1 } };
  render({ tiers }, { ...single, effective: { ...single.effective, models: ['strong'] } });
  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="model-choice"]')!;
  expect(trigger.textContent).toContain('Strong');
  expect(trigger.textContent).toContain('Two · high');
  expect(document.body.textContent).not.toContain('Unavailable');

  await act(async () => trigger.click());
  expect(document.querySelector('[data-testid="model-choice-thinking"]')).toBeNull();
  const fastRadio = document.querySelector<HTMLElement>('[data-testid="model-choice-tier-fast"]')!;
  await act(async () => fastRadio.click());
  expect(onChange).toHaveBeenCalledWith({ id: 'extra', models: ['fast'] });

  onChange.mockClear();
  const resetBtn = document.querySelector<HTMLButtonElement>('[data-testid="model-choice-reset"]')!;
  await act(async () => resetBtn.click());
  expect(onChange).toHaveBeenCalledWith({ id: 'extra', models: [] });

  onChange.mockClear();
  render({ tiers }, { ...single, effective: { ...single.effective, models: [] } });
  const autoTrigger = document.querySelector<HTMLButtonElement>('[data-testid="model-choice"]')!;
  expect(autoTrigger.textContent).toContain('Automatic');
  const customRow = document.querySelector<HTMLElement>('[data-testid="model-choice-custom"]')!;
  await act(async () => customRow.click());
  expect(onChange).toHaveBeenCalledWith({ id: 'extra', models: ['a/one'] });
});

const hostState = { scope: 'host', writable: true, hash: 'v1', registryRevision: 1, features: [feature] };
it('keeps saved models on catalog failure, uses step-up with the loaded hash and reloads a conflict', async () => {
  const request = vi.fn(async (url: string) => {
    if (url === '/api/plugins/po/models') return new Response(null, { status: 503 });
    if (url === '/api/plugins/po/model-tiers') return Response.json({ tiers: {} });
    return Response.json(hostState);
  });
  const requestWithStepUp = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 409 }));
  await act(async () => root.render(<ReviewsSettingsPanel request={request} requestWithStepUp={requestWithStepUp} />));
  expect(document.body.textContent).toContain('Could not load models');
  expect(document.body.textContent).toContain('a/one');
  await act(async () => button('Extra review').click());
  const [path, init] = requestWithStepUp.mock.calls[0];
  expect(path).toBe('/api/plugins/review-settings');
  expect(init?.method).toBe('PUT');
  expect(JSON.parse(init?.body as string)).toEqual({ expectedHash: 'v1', changes: [{ id: 'extra', enabled: false }] });
  expect(button('Extra review').disabled).toBe(true);
  await act(async () => button('Reload').click());
  expect(button('Extra review').disabled).toBe(false);
  expect(request).toHaveBeenCalledTimes(6);
});
it('ignores a late workspace response after navigation and renders a contributor from the new scope', async () => {
  let release!: (r: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = vi.fn(async (url: string) => {
    if (url === '/api/plugins/po/models')
      return Response.json({ models: [{ value: 'a/one', label: 'One', group: 'Alpha' }] });
    if (url.includes('old')) return late;
    return Response.json({ ...hostState, scope: 'workspace' });
  });
  const open = (id: string) =>
    act(async () =>
      root.render(<ReviewsSettingsPanel key={id} workspaceId={id} request={request} requestWithStepUp={vi.fn()} />),
    );
  await open('old');
  await open('new id');
  release(Response.json({ ...hostState, scope: 'workspace', features: [] }));
  await act(async () => {
    await late;
  });
  expect(request.mock.calls.map(([url]) => url)).toContain('/api/workspaces/new%20id/plugins/review-settings');
  expect(button('Extra review')).toBeDefined();
  expect(button('Remove One')).toBeDefined();
});

const story = {
  ...feature,
  descriptor: { ...feature.descriptor, id: 'story' },
  inherited: { ...feature.inherited, enabled: false },
  effective: { ...feature.effective, trigger: 'artifact', fallbackModels: ['b/two', 'c/three'] },
};
const models = ['a/one', 'b/two', 'c/three', 'd/text'].map((value) => ({
  value,
  label: value,
  input: value === 'd/text' ? ['text'] : ['image'],
}));
function storyRequests() {
  let revision = 0;
  const drafts: unknown[] = [];
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ models });
    if (url.endsWith('/model-tiers'))
      return Response.json({
        tiers: {
          fast: { models: ['a/one:low'] },
          standard: { models: ['b/two:medium'] },
          strong: { models: ['c/three:high'] },
        },
      });
    if (url.endsWith('/preview')) {
      expect(init?.method).toBe('POST');
      const draft = JSON.parse(init?.body as string);
      drafts.push(draft);
      return Response.json({
        normalizedDraft: draft,
        resolvedDestinations: [draft.models[0] ?? 'a/one', ...draft.fallbackModels],
        draftPolicyRevision: 'policy' + drafts.length,
      });
    }
    return Response.json({
      ...hostState,
      scope: url.includes('/workspaces/') ? 'workspace' : 'host',
      hash: 'v' + ++revision,
      features: [story],
    });
  });
  const requestWithStepUp = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 409 }));
  return { request, requestWithStepUp, drafts };
}
it('previews Story reviewer with ModelChoice, supports tiers and Automatic, and reconfirms after drift without writing fallbackModels', async () => {
  const props = storyRequests();
  await act(async () => root.render(<ReviewsSettingsPanel {...props} />));
  expect(document.body.textContent).toContain('Interaction review is unavailable');
  expect(button('Add fallback')).toBeUndefined();
  expect(button('Move up')).toBeUndefined();

  const trigger = document.querySelector<HTMLButtonElement>('[data-testid="model-choice"]')!;
  await act(async () => trigger.click());
  expect(document.querySelector('[data-testid="model-choice-thinking"]')).toBeNull();
  const strongRadio = document.querySelector<HTMLElement>('[data-testid="model-choice-tier-strong"]')!;
  await act(async () => strongRadio.click());
  expect(props.drafts.at(-1)).toMatchObject({ models: ['strong'], enabled: true });

  const resetBtn = document.querySelector<HTMLButtonElement>('[data-testid="model-choice-reset"]')!;
  await act(async () => resetBtn.click());
  await act(async () => button('On demand').click());
  const expectedPreview = { trigger: 'on-demand', models: [], fallbackModels: ['b/two', 'c/three'], enabled: true };
  expect(props.drafts.at(-1)).toEqual(expectedPreview);
  expect(props.requestWithStepUp).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('a/one → b/two → c/three');
  await act(async () => button('Save and enable').click());
  expect(props.requestWithStepUp).toHaveBeenCalledTimes(1);
  const confirmedRevision = 'policy' + props.drafts.length;
  await act(async () => button('Confirm destinations').click());
  expect(JSON.parse(props.requestWithStepUp.mock.calls[1][1]?.body as string)).toEqual({
    expectedHash: 'v2',
    expectedDraftPolicyRevision: confirmedRevision,
    changes: [{ id: 'story', enabled: true, trigger: 'on-demand', models: [] }],
  });
});
it('previews inherited values and clears overrides without touching fallbackModels', async () => {
  const props = storyRequests();
  props.requestWithStepUp.mockResolvedValueOnce(Response.json({ ...hostState, features: [story] }));
  await act(async () => root.render(<ReviewsSettingsPanel {...props} />));
  await act(async () => button('Reset to inherited').click());
  expect(props.drafts.at(-1)).toEqual({
    enabled: false,
    models: [],
    fallbackModels: ['b/two', 'c/three'],
    trigger: 'artifact',
  });
  await act(async () => {
    button('Save changes').click();
    button('Save changes').click();
  });
  expect(props.requestWithStepUp).toHaveBeenCalledTimes(1);
  expect(JSON.parse(props.requestWithStepUp.mock.calls[0][1]?.body as string).changes).toEqual([
    { id: 'story', enabled: null, models: null, trigger: null },
  ]);
});
it('does not preview or expose writes for a repository', async () => {
  const props = storyRequests();
  await act(async () => root.render(<ReviewsSettingsPanel {...props} workspaceId="repo" />));
  expect(document.body.textContent).toContain('Repository · Read-only');
  expect(button('Story review')).toBeUndefined();
  expect(button('Add fallback')).toBeUndefined();
  expect(props.drafts).toHaveLength(0);
});
it('retains edits after a failed preview and checks again before saving', async () => {
  const props = storyRequests();
  await act(async () => root.render(<ReviewsSettingsPanel {...props} />));
  props.request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => button('On demand').click());
  expect(button('Save and enable')).toBeUndefined();
  expect(document.body.textContent).toContain('Your draft is still here');
  await act(async () => button('Check again').click());
  expect(props.drafts.at(-1)).toMatchObject({ trigger: 'on-demand' });
  expect(button('Save and enable').disabled).toBe(false);
  expect(props.requestWithStepUp).not.toHaveBeenCalled();
});
it('still allows disabling disconnected saved reviewers when no vision model is connected', async () => {
  const props = storyRequests();
  const request = async (url: string, init?: RequestInit) =>
    url.endsWith('/models') ? Response.json({ models: [] }) : props.request(url, init);
  await act(async () => root.render(<ReviewsSettingsPanel {...props} request={request} />));
  expect(document.body.textContent).toContain('No connected model accepts images');
  expect(document.querySelector<HTMLButtonElement>('[data-testid="model-choice"]')!.disabled).toBe(true);
  await act(async () => button('Story review').click());
  await act(async () => button('Save changes').click());
  expect(JSON.parse(props.requestWithStepUp.mock.calls[0][1]?.body as string).changes).toEqual([
    { id: 'story', enabled: false, trigger: 'artifact', models: ['a/one'] },
  ]);
});
it('aborts an outstanding preview when the computer changes and rejects its late response', async () => {
  const props = storyRequests();
  let signal: AbortSignal | null | undefined;
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const request = async (url: string, init?: RequestInit) => {
    if (url.endsWith('/preview')) {
      signal = init?.signal;
      return late;
    }
    return props.request(url, init);
  };
  await act(async () => root.render(<ReviewsSettingsPanel {...props} request={request} />));
  expect(button('Story review').disabled).toBe(true);
  await act(async () => root.render(<ReviewsSettingsPanel {...props} />));
  expect(signal?.aborted).toBe(true);
  await act(async () =>
    release(Response.json({ draftPolicyRevision: 'late', resolvedDestinations: ['old/host', 'b/two', 'c/three'] })),
  );
  expect(document.body.textContent).not.toContain('old/host');
  expect(document.body.textContent).toContain('a/one → b/two → c/three');
});
it('cannot reuse rejected consent if refreshing the host after a conflict also fails', async () => {
  const props = storyRequests();
  await act(async () => root.render(<ReviewsSettingsPanel {...props} />));
  await act(async () => button('On demand').click());
  props.request.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => button('Save and enable').click());
  expect(button('Save and enable')).toBeUndefined();
  expect(button('Confirm destinations')).toBeUndefined();
  await act(async () => button('Check again').click());
  expect(props.drafts.at(-1)).toMatchObject({ trigger: 'on-demand' });
  expect(button('Confirm destinations').disabled).toBe(false);
  expect(props.requestWithStepUp).toHaveBeenCalledTimes(1);
});

it('shows an empty unavailable state when review-settings returns 404', async () => {
  const request = vi.fn(async (url: string) => {
    if (url === '/api/plugins/po/models') return Response.json({ models: [] });
    return Response.json({ error: 'not found' }, { status: 404 });
  });
  await act(async () => root.render(<ReviewsSettingsPanel request={request} requestWithStepUp={vi.fn()} />));
  expect(document.body.textContent).toContain('No reviews available');
  expect(document.body.textContent).not.toContain('Could not load reviews');
});
