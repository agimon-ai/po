// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ModelChoice,
  type ModelChoiceModelOption,
  type ModelChoiceProps,
  type ModelChoiceTiers,
} from '../../src/components/ModelChoice';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const TIERS: ModelChoiceTiers = {
  fast: { model: 'vertex-gemini/gemini-helium', thinking: 'off' },
  standard: { model: 'vertex-gemini/gemini-helium', thinking: 'medium' },
  strong: { model: 'vertex-anthropic/claude-opus-5-5', thinking: 'medium' },
};

const MODELS: readonly ModelChoiceModelOption[] = [
  { value: 'vertex-gemini/gemini-helium', label: 'gemini-helium', group: 'Vertex Gemini' },
  { value: 'vertex-gemini/gemini-flash', label: 'gemini-flash', group: 'Vertex Gemini' },
  { value: 'vertex-anthropic/claude-opus-5-5', label: 'claude-opus-5-5', group: 'Vertex Anthropic' },
  { value: 'vertex-anthropic/claude-sonnet-5', label: 'claude-sonnet-5', group: 'Vertex Anthropic' },
];

function renderHtml(props: Partial<ModelChoiceProps> = {}) {
  return renderToStaticMarkup(<ModelChoice tiers={TIERS} models={MODELS} onChange={vi.fn()} {...props} />);
}

const roots: Array<{ unmount: () => void; host: HTMLElement }> = [];

function mount(props: Partial<ModelChoiceProps> = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(<ModelChoice tiers={TIERS} models={MODELS} onChange={vi.fn()} {...props} />);
  });
  roots.push({ unmount: () => root.unmount(), host });
  return host;
}

afterEach(() => {
  for (const entry of roots.splice(0)) {
    act(() => entry.unmount());
    entry.host.remove();
  }
  document.body.innerHTML = '';
});

describe('ModelChoice', () => {
  it('shows the default tier label and live summary on the trigger when unset with defaultTier', () => {
    const html = renderHtml({ defaultTier: 'fast', label: 'Summarization model' });
    expect(html).toContain('data-testid="model-choice"');
    expect(html).toContain('Fast');
    expect(html).toContain('gemini-helium · off');
    expect(html).toContain('aria-label="Summarization model: Fast, gemini-helium · off"');
  });

  it('shows the chosen tier label and summary when value is a tier name', () => {
    const html = renderHtml({ value: 'strong', defaultTier: 'fast', overridden: true });
    expect(html).toContain('Strong');
    expect(html).toContain('claude-opus-5-5 · medium');
    expect(html).toContain('data-overridden="true"');
  });

  it('derives overridden state from origin when overridden is omitted', () => {
    expect(renderHtml({ value: 'strong', origin: 'host' })).toContain('data-overridden="true"');
    expect(renderHtml({ value: 'strong', origin: 'default' })).not.toContain('data-overridden="true"');
  });

  it('shows Custom with short model name and thinking level when value is a provider/model-id', () => {
    const html = renderHtml({
      value: 'vertex-anthropic/claude-sonnet-5',
      thinking: 'low',
      defaultTier: 'fast',
    });
    expect(html).toContain('Custom');
    expect(html).toContain('claude-sonnet-5 · low');
  });

  it('falls back to the short model name when a custom model is not in the catalog', () => {
    const html = renderHtml({
      value: 'openai/gpt-5-mini',
      thinking: null,
    });
    expect(html).toContain('Custom');
    expect(html).toContain('gpt-5-mini');
  });

  it('omits thinking from the trigger when hasThinking is false', () => {
    const html = renderHtml({
      value: 'vertex-anthropic/claude-sonnet-5',
      thinking: 'low',
      hasThinking: false,
    });
    expect(html).toContain('Custom');
    expect(html).toContain('claude-sonnet-5');
    expect(html).not.toContain('claude-sonnet-5 · low');
  });

  it('shows inheritLabel with no model summary when unset and defaultTier is omitted', () => {
    const html = renderHtml({ inheritLabel: "Team's choice", label: 'Plan subagents' });
    expect(html).toContain('Team&#x27;s choice');
    expect(html).not.toContain('gemini-helium');
    expect(html).toContain('aria-label="Plan subagents: Team&#x27;s choice"');
  });

  it('handles missing tier summaries without rendering a dangling separator', () => {
    const html = renderHtml({ defaultTier: 'fast', tiers: {} });
    expect(html).toContain('Fast');
    expect(html).not.toContain('·');
  });

  it('marks the trigger disabled when disabled is true', () => {
    const html = renderHtml({ defaultTier: 'fast', disabled: true });
    expect(html).toContain('disabled=""');
  });

  it('renders open popover with tier rows, Default tag, Custom row, and footer', () => {
    mount({ defaultTier: 'fast', open: true, onEditTiers: vi.fn() });
    const popover = document.body.querySelector('[data-testid="model-choice-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('Fast');
    expect(popover?.textContent).toContain('Default');
    expect(popover?.textContent).toContain('Standard');
    expect(popover?.textContent).toContain('Strong');
    expect(popover?.textContent).toContain('Custom');
    expect(popover?.textContent).toContain('Follows your tier settings.');
    expect(popover?.textContent).toContain('Edit tiers');
    const fastRadio = document.body.querySelector('[data-testid="model-choice-tier-fast"] button[role="radio"]');
    expect(fastRadio?.getAttribute('data-state')).toBe('checked');
  });

  it('leaves every radio unchecked in the inherit state (unset with no defaultTier)', () => {
    mount({ inheritLabel: "Team's choice", open: true });
    const checked = document.body.querySelectorAll('button[role="radio"][data-state="checked"]');
    expect(checked.length).toBe(0);
  });

  it('emits { model: tier, thinking: null } when a tier radio is clicked', () => {
    const onChange = vi.fn();
    mount({ value: 'fast', defaultTier: 'fast', open: true, onChange });
    const strongRadio = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="model-choice-tier-strong"] button[role="radio"]',
    );
    expect(strongRadio).not.toBeNull();
    act(() => {
      strongRadio?.click();
    });
    expect(onChange).toHaveBeenCalledWith({ model: 'strong', thinking: null });
  });

  it('seeds Custom from the active tier when switching from a tier to Custom', () => {
    const onChange = vi.fn();
    mount({ value: 'strong', defaultTier: 'fast', open: true, onChange });
    const customRadio = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="model-choice-custom"] button[role="radio"]',
    );
    expect(customRadio).not.toBeNull();
    act(() => {
      customRadio?.click();
    });
    expect(onChange).toHaveBeenCalledWith({
      model: 'vertex-anthropic/claude-opus-5-5',
      thinking: 'medium',
    });
  });

  it('seeds Custom with thinking: null when hasThinking is false and supports ungrouped model options', () => {
    const onChange = vi.fn();
    const flatModels: readonly ModelChoiceModelOption[] = [{ value: 'openai/gpt-5', label: 'gpt-5' }];
    mount({
      tiers: { fast: { model: 'gpt-5', thinking: 'high' } },
      models: flatModels,
      defaultTier: 'fast',
      hasThinking: false,
      open: true,
      onChange,
    });
    const customRadio = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="model-choice-custom"] button[role="radio"]',
    );
    act(() => {
      customRadio?.click();
    });
    expect(onChange).toHaveBeenCalledWith({ model: 'openai/gpt-5', thinking: null });
  });

  it('shows Model and Thinking pickers when Custom is selected, and hides Thinking when hasThinking is false', () => {
    mount({
      value: 'vertex-anthropic/claude-sonnet-5',
      thinking: 'low',
      defaultTier: 'fast',
      open: true,
    });
    expect(document.body.querySelector('[data-testid="model-choice-model-select"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="model-choice-thinking-select"]')).not.toBeNull();
    expect(document.body.textContent).toContain('Pinned. Tier changes do not apply.');

    for (const entry of roots.splice(0)) {
      act(() => entry.unmount());
      entry.host.remove();
    }
    document.body.innerHTML = '';

    mount({
      value: 'vertex-anthropic/claude-sonnet-5',
      defaultTier: 'fast',
      hasThinking: false,
      open: true,
    });
    expect(document.body.querySelector('[data-testid="model-choice-model-select"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="model-choice-thinking-select"]')).toBeNull();
  });

  it('invokes onEditTiers and onReset when their footer buttons are clicked', () => {
    const onEditTiers = vi.fn();
    const onReset = vi.fn();
    mount({
      value: 'strong',
      defaultTier: 'fast',
      overridden: true,
      open: true,
      onEditTiers,
      onReset,
    });
    const editBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="model-choice-edit-tiers"]');
    const resetBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="model-choice-reset"]');
    expect(editBtn).not.toBeNull();
    expect(resetBtn).not.toBeNull();
    act(() => {
      editBtn?.click();
      resetBtn?.click();
    });
    expect(onEditTiers).toHaveBeenCalledTimes(1);
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
