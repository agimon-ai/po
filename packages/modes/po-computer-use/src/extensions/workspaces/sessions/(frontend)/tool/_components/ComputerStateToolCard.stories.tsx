import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { MessageItem, MessageItemBody, MessageItemHeader, ViewableImage } from '@agimon-ai/po-web-components';
/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`. The fixtures are the JSON the tool
 * really returns, which the card lays out rather than printing; the states
 * mirror ComputerStateToolCard.native.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';

import { computerStateToolName } from '../_lib/computerStateToolRender';
import { computerToolTitle } from '../_lib/computerToolView';
import { ComputerResultBody } from './ComputerResultBody';
import { ComputerStateToolCard } from './ComputerStateToolCard';

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({
    toolName: computerStateToolName,
    args: {},
    ...overrides,
  }).props;

const text = (value: string) => ({
  content: [{ type: 'text', text: value }],
  details: null,
});

/** The Numbers window as the desktop helper reports it: refs, AX roles, labels, enabled and secure flags. */
const ELEMENTS = [
  {
    ref: 'e1',
    role: 'AXButton',
    label: 'Save',
    enabled: true,
    secure: false,
    actions: ['press'],
  },
  {
    ref: 'e2',
    role: 'AXButton',
    label: 'Publish',
    enabled: false,
    secure: false,
    actions: [],
  },
  {
    ref: 'e3',
    role: 'AXTextField',
    label: 'Search customers, invoices and quarterly reports',
    enabled: true,
    secure: false,
    actions: ['focus', 'set_value'],
  },
  {
    ref: 'e4',
    role: 'AXRow',
    label: 'Q1 revenue',
    enabled: true,
    secure: false,
    actions: ['press'],
  },
  {
    ref: 'e5',
    role: 'AXRow',
    label: 'Q2 revenue',
    enabled: true,
    secure: false,
    actions: ['press'],
  },
  {
    ref: 'e6',
    role: 'AXSecureTextField',
    value: '',
    label: 'Account password',
    enabled: true,
    secure: true,
    actions: ['focus'],
  },
  {
    ref: 'e7',
    role: 'AXPopUpButton',
    label: 'Range',
    enabled: true,
    secure: false,
    actions: ['press', 'perform'],
  },
  {
    ref: 'e8',
    role: 'AXStaticText',
    value: 'saved 14:32',
    enabled: true,
    secure: false,
    actions: [],
  },
];

const OBSERVATION = {
  runId: 'run_7f3a',
  snapshotId: 'snap_0192',
  targetGeneration: 'gen_4',
  applicationName: 'Numbers',
  bundleId: 'com.apple.iWork.Numbers',
  windowTitle: 'Quarterly report, Acme Holdings 2026',
  elements: ELEMENTS,
};

/** The tool's real answer: the observation as one JSON text block, the screenshot as an image block the card drops. */
const observed = (value: object) => ({
  content: [
    { type: 'text', text: JSON.stringify(value) },
    { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
  ],
  details: null,
});

const FULL = observed(OBSERVATION);
/** A filtered page that filled up, with the screenshot saved as an artifact. */
const PAGED = observed({
  ...OBSERVATION,
  elements: ELEMENTS.slice(0, 2),
  truncated: true,
  nextOffset: 2,
  screenshotArtifact: 'artifact:computer-use/run_7f3a/screenshot-0192.png',
});
/** A window with nothing to act on. */
const EMPTY = observed({
  ...OBSERVATION,
  windowTitle: 'Untitled',
  elements: [],
});
/** Not JSON the card knows: it falls back to the text. */
const PLAIN = text('Desktop returned an empty accessibility tree.\nTry again once the window has finished loading.');
const FAILURE = 'Computer use is not active for this session.';

/* Opens the card once it mounts, so the render shows the expanded body. */
const openCard = (node: HTMLDivElement | null) => {
  const toggle = node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"][aria-expanded="false"]');
  toggle?.click();
};

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2" ref={open ? openCard : undefined}>
      <span className="text-2xs text-po-dim uppercase tracking-widest">{caption}</span>
      {children}
    </div>
  );
}

function Cards() {
  return (
    <div className="flex w-180 flex-col gap-6 bg-po-bg p-6">
      <State caption="collapsed · window, count, first elements">
        <ComputerStateToolCard {...props({ result: FULL })} />
      </State>
      <State caption="running">
        <ComputerStateToolCard {...props({ running: true })} />
      </State>
      <State caption="expanded · every element" open>
        <ComputerStateToolCard {...props({ result: FULL })} />
      </State>
      <State caption="paged · more from offset, screenshot saved">
        <ComputerStateToolCard {...props({ result: PAGED })} />
      </State>
      <State caption="empty · no elements">
        <ComputerStateToolCard {...props({ result: EMPTY })} />
      </State>
      <State caption="plain text · result is not JSON">
        <ComputerStateToolCard {...props({ result: PLAIN })} />
      </State>
      <State caption="failed">
        <ComputerStateToolCard {...props({ result: text(FAILURE), output: FAILURE, isError: true })} />
      </State>
    </div>
  );
}

const meta = {
  title: 'ComputerUse/ComputerStateToolCard',
  component: ComputerStateToolCard,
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

/** Target only: the shared result body is mounted on expansion, returned media stays visible. */
function CollapsedTargetCards() {
  const screenshot = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="180"><rect width="480" height="180" fill="whitesmoke"/><path d="M24 24H456M24 56H456M24 88H456M24 120H456M24 152H456M24 24V152M168 24V152M312 24V152M456 24V152" stroke="silver" fill="none"/><path d="M40 42H120M40 74H104M184 74H248M328 74H408M40 106H116M184 106H264M328 106H424M40 138H96M184 138H240M328 138H392" stroke="gray" stroke-width="6"/></svg>')}`;
  const fixtures = [
    {
      caption: 'Collapsed: screenshot included',
      result: FULL,
      image: true,
      isError: false,
    },
    {
      caption: 'Collapsed: long result, no media',
      result: text('Long result\n'.repeat(100)),
      image: false,
      isError: false,
    },
    {
      caption: 'Collapsed: failed, expand for the reason',
      result: text(FAILURE),
      image: false,
      isError: true,
    },
  ];
  return (
    <div className="flex w-180 flex-col gap-6 bg-po-bg p-6">
      {fixtures.map((fixture) => (
        <State key={fixture.caption} caption={fixture.caption}>
          <MessageItem tone={fixture.isError ? 'error' : 'ok'} expandable>
            {({ expanded }) => (
              <>
                <MessageItemHeader title={computerToolTitle(computerStateToolName)} />
                {fixture.image ? (
                  <MessageItemBody>
                    <ViewableImage
                      src={screenshot}
                      alt="Screenshot fixture"
                      className="max-h-48 max-w-full rounded-md"
                    />
                  </MessageItemBody>
                ) : null}
                {expanded ? (
                  <ComputerResultBody
                    props={props({
                      result: fixture.result,
                      isError: fixture.isError,
                    })}
                    expanded
                  />
                ) : null}
              </>
            )}
          </MessageItem>
        </State>
      ))}
    </div>
  );
}

export const CollapsedResultTarget = {
  tags: ['style-system', 'mockup'],
  render: () => <CollapsedTargetCards />,
};

export const CollapsedResultTargetDark = {
  tags: ['style-system', 'mockup'],
  render: () => (
    <div ref={(node) => (node ? applyTheme(builtinTheme('po-nord-dark')!, node) : undefined)}>
      <CollapsedTargetCards />
    </div>
  ),
};

export const TargetAndRequest = {
  tags: ['style-system', 'mockup'],
  render: () => (
    <div className="flex w-96 max-w-full flex-col gap-6 bg-po-bg p-6">
      <ComputerStateToolCard
        {...toolMessagePropsFixture({
          toolName: 'computer_targets',
          result: { content: [{ type: 'text', text: 'Notes window' }], details: null },
        }).props}
      />
      <ComputerStateToolCard
        {...toolMessagePropsFixture({
          toolName: 'computer_request',
          isError: true,
          result: { content: [{ type: 'text', text: 'The person declined the request.' }], details: null },
        }).props}
      />
    </div>
  ),
};
