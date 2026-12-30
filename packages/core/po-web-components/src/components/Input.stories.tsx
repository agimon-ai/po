/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. `Playground` is the story the Po style-system extension renders
 * by default.
 */
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect } from 'react';

import { Input } from './Input';
import { Textarea } from './Textarea';

const VARIANTS = ['default', 'bare'] as const;
const SIZES = ['xs', 'sm', 'md', 'lg'] as const;

const meta = {
  title: 'Components/Input',
  component: Input,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {VARIANTS.map((variant) => (
        <div key={variant} className="flex flex-col gap-3">
          <span className="text-2xs text-po-dim uppercase tracking-widest">variant {variant}</span>
          {SIZES.map((size) => (
            <div key={size} className="flex flex-col gap-1">
              <span className="text-2xs text-po-dim uppercase tracking-widest">size {size}</span>
              <Input variant={variant} size={size} defaultValue={`${variant} ${size}`} className="w-64" />
            </div>
          ))}
        </div>
      ))}
      <div className="flex flex-col gap-1">
        <span className="text-2xs text-po-dim uppercase tracking-widest">state placeholder</span>
        <Input placeholder="search sessions" className="w-64" />
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-2xs text-po-dim uppercase tracking-widest">state invalid</span>
        <Input aria-invalid defaultValue="not a path" className="w-64" />
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-2xs text-po-dim uppercase tracking-widest">state disabled</span>
        <Input disabled defaultValue="locked while the run is live" className="w-64" />
      </div>
    </div>
  ),
};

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

/** A labelled form as Settings draws it; the named field takes keyboard focus on render. */
function FocusForm({ focus }: { focus: 'name' | 'invalid' | 'objective' }) {
  return (
    <div className="flex w-[420px] flex-col gap-4 bg-po-bg p-6 font-sans text-po-text">
      <label className="flex flex-col gap-1 text-base font-medium">
        Name
        <Input defaultValue="Vuong" autoFocus={focus === 'name'} />
      </label>
      <label className="flex flex-col gap-1 text-base font-medium">
        Role
        <Input aria-invalid defaultValue="not a role" autoFocus={focus === 'invalid'} />
      </label>
      <label className="flex flex-col gap-1 text-base font-medium">
        Objective
        <Textarea rows={3} defaultValue="Make money" autoFocus={focus === 'objective'} />
      </label>
    </div>
  );
}

/** Keyboard focus: a jade ring around the well, as on Button and Select. */
export const Focused = { render: () => <FocusForm focus="name" /> };
/** An invalid field keeps its red edge and takes a red ring while focused. */
export const FocusedInvalid = { render: () => <FocusForm focus="invalid" /> };
export const FocusedTextarea = { render: () => <FocusForm focus="objective" /> };
export const FocusedLight = {
  render: () => (
    <ThemeFrame name="po-one-light">
      <FocusForm focus="name" />
    </ThemeFrame>
  ),
};
export const FocusedNord = {
  render: () => (
    <ThemeFrame name="po-nord-dark">
      <FocusForm focus="name" />
    </ThemeFrame>
  ),
};
