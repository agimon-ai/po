/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type HostProps = {
  children?: ReactNode;
  onPress?: () => void;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityValue?: { text?: string };
  testID?: string;
};

const calls = vi.hoisted(() => ({
  frame: vi.fn(),
  selects: [] as {
    title: string;
    value?: string;
    options: readonly { value: string; label: string; group?: string }[];
    onValueChange: (value: string) => void;
    onClear?: () => void;
  }[],
}));

vi.mock('react-native', () => ({
  Platform: { OS: 'ios', select: () => '' },
  View: ({ children }: HostProps) => createElement('div', null, children),
  Text: ({ children }: HostProps) => createElement('span', null, children),
  Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityValue, testID }: HostProps) =>
    createElement(
      'button',
      {
        onClick: disabled ? undefined : onPress,
        disabled,
        'aria-label': accessibilityLabel,
        'data-value': accessibilityValue?.text,
        'data-testid': testID,
      },
      children,
    ),
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    hairlineWidth: 1,
    create: () => new Proxy({}, { get: () => ({}) }),
  },
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: () => null }));
vi.mock('@gorhom/bottom-sheet', () => ({ useBottomSheetScrollableCreator: () => () => null }));
vi.mock('@agimon-ai/po-native-components/shell', () => ({ useInsideSheet: () => false }));
vi.mock('../src/components/Button', () => ({
  Button: ({ children, onPress, accessibilityLabel }: HostProps) =>
    createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel }, children),
}));
vi.mock('../src/components/Select', () => ({
  Select: (props: (typeof calls.selects)[number]) => {
    calls.selects.push(props);
    return createElement('div', { 'data-select': props.title }, props.value ?? '');
  },
}));
vi.mock('../src/icons/icons', () => ({
  ChevronDownIcon: () => null,
  ChevronRightIcon: () => null,
  CloseIcon: () => null,
}));
vi.mock('../src/lib/haptics', () => ({ selectionTick: () => undefined }));
vi.mock('../src/components/SheetFrame', () => ({
  SheetFrame: (props: { children?: ReactNode; footer?: ReactNode; open: boolean }) => {
    calls.frame(props);
    return null;
  },
}));

import { ModelChoice, type ModelChoiceModel, type ModelChoiceTiers } from '../src/components/ModelChoice';

const TIERS: ModelChoiceTiers = {
  fast: { models: ['vertex-gemini/gemini-helium'], thinking: 'off' },
  standard: { models: ['vertex-gemini/gemini-helium'], thinking: 'medium' },
  strong: { models: ['vertex-anthropic/claude-opus-5-5'], thinking: 'medium' },
};

const MODELS: readonly ModelChoiceModel[] = [
  { value: 'vertex-gemini/gemini-helium', label: 'gemini-helium', group: 'Vertex Gemini' },
  { value: 'vertex-anthropic/claude-opus-5-5', label: 'claude-opus-5-5', group: 'Vertex Anthropic' },
  { value: 'vertex-anthropic/claude-sonnet-5', label: 'claude-sonnet-5', group: 'Vertex Anthropic' },
];

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(node: ReactNode): void; unmount(): void } } =
  await import(domClient);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let sheetSurface: HTMLDivElement;
let sheetRoot: ReturnType<typeof createRoot>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  calls.selects.length = 0;
  container = document.createElement('div');
  root = createRoot(container);
  sheetSurface = document.createElement('div');
  sheetRoot = createRoot(sheetSurface);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    sheetRoot.unmount();
  });
});

async function renderWithSheet(node: ReactNode) {
  await act(async () => root.render(node));
  const frameProps = calls.frame.mock.lastCall![0] as { children?: ReactNode; footer?: ReactNode; open: boolean };
  calls.selects.length = 0;
  await act(async () => sheetRoot.render(createElement('div', null, frameProps.children, frameProps.footer)));
  return frameProps;
}

it('shows the active tier and live model · thinking on the trigger', async () => {
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Summarization model',
      value: 'strong',
      tiers: TIERS,
      models: MODELS,
      defaultTier: 'fast',
      testID: 'model-choice',
      onChange: vi.fn(),
    }),
  );
  const trigger = container.querySelector('[data-testid="model-choice"]')!;
  expect(trigger.textContent).toContain('Strong');
  expect(trigger.textContent).toContain('claude-opus-5-5 · medium');
});

it('shows inheritLabel with no model summary when unset and no defaultTier is set', async () => {
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Plan main',
      tiers: TIERS,
      models: MODELS,
      inheritLabel: 'Session model',
      testID: 'inherit-choice',
      onChange: vi.fn(),
    }),
  );
  const trigger = container.querySelector('[data-testid="inherit-choice"]')!;
  expect(trigger.textContent).toBe('Session model');
  expect(sheetSurface.textContent).toContain('Follows your tier settings.');
});

it('picks a tier with { model: tier, thinking: null } and closes the sheet', async () => {
  const onChange = vi.fn();
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Summarization model',
      value: 'vertex-anthropic/claude-sonnet-5',
      thinking: 'low',
      tiers: TIERS,
      models: MODELS,
      defaultTier: 'fast',
      defaultOpen: true,
      onChange,
    }),
  );
  const standardButton = Array.from(sheetSurface.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Standard'),
  )!;
  await act(async () => standardButton.click());
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ model: 'standard', thinking: null });
  expect((calls.frame.mock.lastCall![0] as { open: boolean }).open).toBe(false);
});

it('switches to Custom seeded from the current tier and keeps the sheet open', async () => {
  const onChange = vi.fn();
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Summarization model',
      value: 'strong',
      tiers: TIERS,
      models: MODELS,
      defaultTier: 'fast',
      defaultOpen: true,
      onChange,
    }),
  );
  const customButton = Array.from(sheetSurface.querySelectorAll('button')).find((button) =>
    button.textContent?.includes('Custom'),
  )!;
  await act(async () => customButton.click());
  expect(onChange).toHaveBeenCalledExactlyOnceWith({
    model: 'vertex-anthropic/claude-opus-5-5',
    thinking: 'medium',
  });
  expect((calls.frame.mock.lastCall![0] as { open: boolean }).open).toBe(true);
});

it('renders Model and Thinking pickers for Custom and saves { model, thinking | null }', async () => {
  const onChange = vi.fn();
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Summarization model',
      value: 'vertex-anthropic/claude-sonnet-5',
      thinking: 'low',
      tiers: TIERS,
      models: MODELS,
      defaultTier: 'fast',
      defaultOpen: true,
      onChange,
    }),
  );
  expect(sheetSurface.textContent).toContain('Pinned. Tier changes do not apply.');
  const modelSelect = calls.selects.find((s) => s.title === 'Model')!;
  const thinkingSelect = calls.selects.find((s) => s.title === 'Thinking')!;
  expect(modelSelect.value).toBe('vertex-anthropic/claude-sonnet-5');
  expect(thinkingSelect.value).toBe('low');

  modelSelect.onValueChange('vertex-gemini/gemini-helium');
  expect(onChange).toHaveBeenLastCalledWith({ model: 'vertex-gemini/gemini-helium', thinking: 'low' });

  thinkingSelect.onValueChange('high');
  expect(onChange).toHaveBeenLastCalledWith({ model: 'vertex-anthropic/claude-sonnet-5', thinking: 'high' });

  thinkingSelect.onClear!();
  expect(onChange).toHaveBeenLastCalledWith({ model: 'vertex-anthropic/claude-sonnet-5', thinking: null });
});

it('hides the Thinking picker when hasThinking is false', async () => {
  const onChange = vi.fn();
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Voice correction',
      value: 'vertex-anthropic/claude-sonnet-5',
      thinking: 'high',
      tiers: TIERS,
      models: MODELS,
      defaultTier: 'fast',
      hasThinking: false,
      defaultOpen: true,
      testID: 'voice-choice',
      onChange,
    }),
  );
  const trigger = container.querySelector('[data-testid="voice-choice"]')!;
  expect(trigger.textContent).toBe('Customclaude-sonnet-5');
  expect(calls.selects.find((s) => s.title === 'Model')).toBeDefined();
  expect(calls.selects.find((s) => s.title === 'Thinking')).toBeUndefined();
});

it('wires Reset and Edit tiers actions and respects disabled', async () => {
  const onReset = vi.fn();
  const onEditTiers = vi.fn();
  await renderWithSheet(
    createElement(ModelChoice, {
      label: 'Summarization model',
      value: 'strong',
      tiers: TIERS,
      models: MODELS,
      defaultTier: 'fast',
      overridden: true,
      onReset,
      onEditTiers,
      defaultOpen: true,
      onChange: vi.fn(),
    }),
  );
  const resetButton = Array.from(sheetSurface.querySelectorAll('button')).find((b) => b.textContent === 'Reset')!;
  await act(async () => resetButton.click());
  expect(onReset).toHaveBeenCalledOnce();

  const editTiersButton = Array.from(sheetSurface.querySelectorAll('button')).find(
    (b) => b.textContent === 'Edit tiers',
  )!;
  await act(async () => editTiersButton.click());
  expect(onEditTiers).toHaveBeenCalledOnce();

  await act(async () =>
    root.render(
      createElement(ModelChoice, {
        label: 'Disabled model',
        value: 'fast',
        tiers: TIERS,
        models: MODELS,
        disabled: true,
        testID: 'disabled-choice',
        onChange: vi.fn(),
      }),
    ),
  );
  const trigger = container.querySelector('[data-testid="disabled-choice"]') as HTMLButtonElement;
  expect(trigger.disabled).toBe(true);
});
