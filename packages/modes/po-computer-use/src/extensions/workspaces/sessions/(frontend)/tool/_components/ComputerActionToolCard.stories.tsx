import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`. The fixtures are the JSON the tool
 * really returns, which the card lays out rather than printing; the states
 * mirror ComputerActionToolCard.native.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { computerActionToolName } from '../_lib/computerActionToolRender';
import { ComputerActionToolCard } from './ComputerActionToolCard';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: computerActionToolName, ...overrides }).props;

const text = (value: string) => ({
  content: [{ type: 'text', text: value }],
  details: null,
});

/** The tool's real answers: the desktop helper's result, pretty-printed JSON. */
const json = (value: object) => text(JSON.stringify(value, null, 2));

const APPLIED = json({ applied: true });
const LAUNCHED = json({
  launched: true,
  bundleId: 'com.apple.iWork.Numbers',
  applicationName: 'Numbers',
});
const FAILURE = 'The element e7 is no longer in the window. Observe again before acting.';

const press = { kind: 'press', elementRef: 'e1' };
/* A long element ref: the action stays whole and the ref truncates. */
const setValue = {
  kind: 'set_value',
  elementRef: 'textbox:Search customers, invoices, quarterly reports and every archived statement since 2019',
};
const launch = { kind: 'launch', bundleId: 'com.apple.iWork.Numbers' };

function State({ caption, children }: { caption: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs text-po-dim uppercase tracking-widest">{caption}</span>
      {children}
    </div>
  );
}

function Cards() {
  return (
    <div className="flex w-180 flex-col gap-6 bg-po-bg p-6">
      <State caption="applied · one line">
        <ComputerActionToolCard {...props({ args: press, result: APPLIED })} />
      </State>
      <State caption="running · long ref truncates, action stays whole">
        <ComputerActionToolCard {...props({ args: setValue, running: true })} />
      </State>
      <State caption="launched · app and bundle">
        <ComputerActionToolCard {...props({ args: launch, result: LAUNCHED })} />
      </State>
      <State caption="empty · no result text">
        <ComputerActionToolCard {...props({ args: press, result: text('') })} />
      </State>
      <State caption="failed">
        <ComputerActionToolCard
          {...props({
            args: press,
            result: text(FAILURE),
            output: FAILURE,
            isError: true,
          })}
        />
      </State>
    </div>
  );
}

const meta = {
  title: 'ComputerUse/ComputerActionToolCard',
  component: ComputerActionToolCard,
  tags: ['style-system'],
};

export default meta;

export const Playground = { render: () => <Cards /> };

export const Dark = {
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <Cards />
    </div>
  ),
};
