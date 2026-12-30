import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. Every root is `open` so the portalled picker paints without a
 * click, anchored above a chip the way the selection bar anchors it. The
 * fixtures are the five pickers the bar opens; values are illustrative.
 */
import { useEffect, useState, type ReactNode } from 'react';

import { ChevronDownIcon } from '../icons/icons.ts';
import { Button } from './Button.tsx';
import { Dot, type DotTone } from './Dot.tsx';
import { Kbd } from './Kbd.tsx';
import { PickerContent, type PickerItem } from './Picker.tsx';
import { Popover, PopoverAnchor } from './Popover.tsx';

const PRESETS: PickerItem[] = [
  { value: 'minimal', title: 'minimal', subtitle: 'team, task, llm' },
  {
    value: 'copilot',
    title: 'copilot',
    subtitle: 'team, ask-user, task, sandbox, llm, source-control, design',
  },
  { value: 'examples', title: 'examples', subtitle: 'Core only' },
];

const PROFILES: PickerItem[] = [
  { value: 'caveman', title: 'caveman', subtitle: 'Short words. Few of them.' },
  { value: 'ponytail', title: 'ponytail', subtitle: 'Lazy senior developer: least code that works' },
];

const DOMAINS: PickerItem[] = [
  { value: 'blog', title: 'blog', subtitle: 'Drafting and editing posts' },
  { value: 'default', title: 'default' },
  { value: 'design', title: 'design', subtitle: 'Portable UI guidance and story review' },
  { value: 'development', title: 'development', subtitle: 'Repository changes and native checks' },
  { value: 'engineering', title: 'engineering', subtitle: 'Architecture and review' },
  { value: 'testing', title: 'testing', subtitle: 'Focused tests and verification' },
];

const keys = (value: string): ReactNode => <Kbd className="w-8 justify-center">{value}</Kbd>;

const MODES: PickerItem[] = [
  { value: 'workflow', title: 'workflow', subtitle: 'Run a saved workflow', lead: keys('w e') },
  { value: 'voice', title: 'voice', lead: keys('v e'), disabledReason: 'Needs a microphone on this device' },
  { value: 'plan', title: 'plan', subtitle: 'Plan before changing files', lead: keys('p e') },
  { value: 'help', title: 'help', lead: keys('h e') },
  { value: 'loop', title: 'loop', subtitle: 'Repeat a prompt on a schedule', lead: keys('l l') },
  { value: 'goal', title: 'goal', subtitle: 'Keep working until a goal is met', lead: keys('g e') },
  { value: 'author', title: 'author', subtitle: 'Edit a document on a canvas', lead: keys('o a') },
];

const provider = (name: string): ReactNode => <span className="w-24 truncate text-sm text-po-dim">{name}</span>;

const MODELS: PickerItem[] = [
  'gpt-5.3-codex-spark',
  'gpt-5.5',
  'gpt-5.6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-6-astra',
  'gpt-6-luna',
  'gpt-6-sol',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
].map((id) => ({ value: `openai-codex/${id}`, title: id, lead: provider('openai-codex'), trail: 'thinks' }));

const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** A chip at the bottom of a frame, so the picker opens upwards as it does above the composer. */
function Frame({ chip, tone = 'violet', children }: { chip: string; tone?: DotTone; children: ReactNode }) {
  return (
    <div className="flex h-screen min-h-[560px] items-end bg-po-bg p-6 font-sans text-po-text">
      <Popover open>
        <PopoverAnchor asChild>
          <Button variant="outline" size="lg" className="px-3 font-sans font-medium text-po-text">
            <Dot tone={tone} />
            {chip}
            <ChevronDownIcon className="size-3.5 opacity-60" />
          </Button>
        </PopoverAnchor>
        {children}
      </Popover>
    </div>
  );
}

function ModelFooter() {
  const [level, setLevel] = useState<string>('medium');
  const [fast, setFast] = useState(false);
  return (
    <>
      <div className="flex flex-wrap items-center gap-1 px-3 py-2">
        <span className="mr-1 text-sm font-semibold text-po-dim">Thinking</span>
        {LEVELS.map((item) => (
          <Button
            key={item}
            variant="ghost"
            size="xs"
            onClick={() => setLevel(item)}
            className={item === level ? 'bg-po-tint-green font-semibold text-po-green' : undefined}
          >
            {item}
          </Button>
        ))}
      </div>
      <div className="flex items-center gap-2 border-t border-po-border-soft px-3 py-2">
        <Button
          variant="ghost"
          size="xs"
          role="switch"
          aria-checked={fast}
          onClick={() => setFast(!fast)}
          className={fast ? 'bg-po-tint-green text-po-green' : undefined}
        >
          Fast {fast ? 'on' : 'off'}
        </Button>
        <span className="text-sm text-po-dim">Priority processing may cost more.</span>
      </div>
    </>
  );
}

function ThemeFrame({ name, children }: { name: string; children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute('data-theme');
    const theme = builtinTheme(name);
    if (theme === undefined) throw new Error(`Unknown story theme: ${name}`);
    applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousName);
    };
  }, [name]);
  return children;
}

function TriggerRow() {
  const triggers: { label: string; tone: DotTone }[] = [
    { label: 'copilot', tone: 'blue' },
    { label: 'ponytail', tone: 'magenta' },
    { label: 'development, testing', tone: 'violet' },
    { label: 'Modes', tone: 'teal' },
    { label: 'gpt-6.1-sol', tone: 'cyan' },
  ];
  return (
    <div className="min-h-screen w-screen bg-po-bg pt-6 font-sans text-po-text">
      <div className="flex w-full items-center gap-1.5 overflow-x-auto px-3 sm:gap-2 sm:px-5">
        {triggers.map(({ label, tone }) => (
          <Button
            key={tone}
            variant="outline"
            size="lg"
            className={`min-w-0 px-3 font-medium text-po-text max-sm:min-w-24 max-sm:flex-1 max-sm:basis-0 max-sm:shrink ${tone === 'blue' || tone === 'teal' ? 'max-sm:max-w-24' : 'max-sm:max-w-28'}`}
          >
            <Dot tone={tone} />
            <span className="truncate">{label}</span>
            <ChevronDownIcon className="size-3.5 opacity-60" />
          </Button>
        ))}
      </div>
    </div>
  );
}

const meta = {
  title: 'Components/Picker',
  component: PickerContent,
  tags: ['style-system', 'mockup'],
};

export default meta;

/** Many choices: drafted with checks, applied together. */
export const Playground = {
  render: () => (
    <Frame chip="development, testing">
      <PickerContent
        align="start"
        title="Domains"
        filterable
        filterPlaceholder="Filter domains"
        meta="2 active"
        items={DOMAINS}
        value={['development', 'testing']}
        multiple
        onApply={() => undefined}
        onCancel={() => undefined}
      />
    </Frame>
  ),
};

/** One choice: the current one carries the check, a pick closes. */
export const Preset = {
  render: () => (
    <Frame chip="copilot" tone="blue">
      <PickerContent
        align="start"
        title="Preset"
        filterable
        filterPlaceholder="Filter presets"
        meta="copilot"
        items={PRESETS}
        value={['copilot']}
        onSelect={() => undefined}
      />
    </Frame>
  ),
};

export const Profile = {
  render: () => (
    <Frame chip="ponytail" tone="magenta">
      <PickerContent
        align="start"
        title="Profile"
        filterable
        filterPlaceholder="Filter profiles"
        meta="ponytail"
        items={PROFILES}
        value={['ponytail']}
        onSelect={() => undefined}
      />
    </Frame>
  ),
};

/** Keys lead each row; a mode that cannot run here says why instead of a subtitle. */
export const Modes = {
  render: () => (
    <Frame chip="plan +1" tone="teal">
      <PickerContent
        align="start"
        title="Modes"
        filterable
        filterPlaceholder="Filter modes"
        actions
        meta="2 on"
        items={MODES}
        value={['plan', 'goal']}
        onSelect={() => undefined}
      />
    </Frame>
  ),
};

/** Past nine choices the filter takes the keyboard; model controls sit in the footer slot. */
export const Model = {
  render: () => (
    <Frame chip="gpt-6.1-sol" tone="cyan">
      <PickerContent
        align="start"
        title="Model"
        filterable
        meta="openai-codex/gpt-6.1-sol"
        items={MODELS}
        value={['openai-codex/gpt-6.1-sol']}
        filterPlaceholder="Filter models"
        onSelect={() => undefined}
        footer={<ModelFooter />}
      />
    </Frame>
  ),
};

export const Triggers = { render: () => <TriggerRow /> };
export const TriggersLight = {
  render: () => (
    <ThemeFrame name="po-one-light">
      <TriggerRow />
    </ThemeFrame>
  ),
};
export const TriggersNord = {
  render: () => (
    <ThemeFrame name="po-nord-dark">
      <TriggerRow />
    </ThemeFrame>
  ),
};
export const Light = {
  render: () => (
    <ThemeFrame name="po-one-light">
      <Playground.render />
    </ThemeFrame>
  ),
};
export const Nord = {
  render: () => (
    <ThemeFrame name="po-nord-dark">
      <Playground.render />
    </ThemeFrame>
  ),
};
export const Loading = {
  render: () => (
    <Frame chip="Model" tone="cyan">
      <PickerContent title="Model" items={[]} value={[]} filterable loading="Loading models…" />
    </Frame>
  ),
};
export const Empty = {
  render: () => (
    <Frame chip="No domains">
      <PickerContent title="Domains" items={[]} value={[]} filterable multiple onApply={() => undefined} />
    </Frame>
  ),
};
