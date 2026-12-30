import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { DiscoverToolCard } from './DiscoverToolCard';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'discover', ...overrides }).props;

const DECLARATIONS = `/** JSON text: Browser.ExpectResult */
declare namespace Browser {
  interface ExpectResult {
    /** True whenever the check ran. It does not say whether the assertion held: read passed. */
    success: true;
    assertion: string;
    selector: string | null;
    passed: boolean;
    failureMessage?: string;
  }
}
declare const browser: {
  expect(options: { selector?: string; assertion: 'toBeVisible' | 'toHaveText' }): Promise<string>;
  launch(options?: { url?: string }): Promise<string>;
};`;

// discover heads a namespace's declarations with these; the card lifts them into labelled facts.
const HINTED = `Guide: codemode-how-to-browse (skills.load)
Owner: @agimon-ai/po-browse
Related: brain.related("browser")
${DECLARATIONS}`;

const LIST = `Namespaces:
- browser: Live browser for this session. members: launch, snapshot, click, fill, expect
- mcp: Session MCP tools by exact server and tool name. members: call, github
Call discover({ namespace }) for full types.`;

const meta = { title: 'Codemode/DiscoverToolCard', component: DiscoverToolCard, tags: ['style-system'] };
export default meta;

const body = (value: string) => ({ content: [{ type: 'text', text: value }], details: undefined });

export const Playground = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <DiscoverToolCard
        {...props({ args: { namespace: 'browser' }, result: body(DECLARATIONS), output: DECLARATIONS })}
      />
      <DiscoverToolCard {...props({ args: {}, result: body(LIST), output: LIST })} />
      <DiscoverToolCard {...props({ args: { query: 'expect' }, running: true })} />
    </div>
  ),
};

export const Expanded = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <DiscoverToolCard
        {...props({ args: { namespace: 'browser' }, result: body(HINTED), output: HINTED })}
        defaultExpanded
      />
      <DiscoverToolCard {...props({ args: {}, result: body(LIST), output: LIST })} defaultExpanded />
    </div>
  ),
};

/** Nothing came back yet, so there is nothing to open. */
export const Running = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <DiscoverToolCard {...props({ args: { namespace: 'browser' }, running: true })} />
    </div>
  ),
};

const MISSING = 'Unknown namespace "browsr". Call discover() for the list.';

export const Failed = {
  render: () => (
    <div className="flex w-[640px] flex-col gap-4 bg-po-bg p-6">
      <DiscoverToolCard
        {...props({ args: { namespace: 'browsr' }, isError: true, result: body(MISSING), output: MISSING })}
        defaultExpanded
      />
    </div>
  ),
};

/** A phone timeline at 390px: long hints and declarations stay inside the card. */
export const Narrow = {
  render: () => (
    <div className="flex w-[390px] flex-col gap-4 bg-po-bg p-3">
      <DiscoverToolCard
        {...props({ args: { namespace: 'browser' }, result: body(HINTED), output: HINTED })}
        defaultExpanded
      />
    </div>
  ),
};
