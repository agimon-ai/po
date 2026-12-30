import { MessageItem } from '@agimon-ai/po-web-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the tool contract breaks this
 * story at the type level instead of silently drifting.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { FindToolMessage } from './FindToolMessage';

const DIR = 'src/extensions/workspaces/sessions/(frontend)/tool';

/** What Pi's find returns: paths relative to the searched folder, one per line. */
const MATCHES = [
  '_components/FindToolMessage.tsx',
  '_components/FindToolMessage.native.tsx',
  '_components/ListingBody.tsx',
  '_components/LsToolMessage.tsx',
  '_components/WriteToolMessage.tsx',
  '_lib/builtinToolView.ts',
].join('\n');

const result = (details: unknown = null) => ({ content: [{ type: 'text', text: MATCHES }], details });

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'find', ...overrides }).props;

const args = { pattern: '**/*.ts*', path: DIR };

const meta = {
  title: 'Ui/FindToolMessage',
  component: FindToolMessage,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">running</span>
        <FindToolMessage {...props({ args, running: true })} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">complete</span>
        <FindToolMessage {...props({ args, result: result(), output: MATCHES })} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">complete · result limit reached</span>
        <FindToolMessage
          {...props({
            args: { ...args, limit: 6 },
            result: result({ resultLimitReached: 6 }),
            output: MATCHES,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">failed</span>
        <FindToolMessage
          {...props({
            args: { pattern: '[unclosed', path: DIR },
            result: { content: [{ type: 'text', text: 'invalid regex: missing ]' }], details: null },
            output: 'invalid regex: missing ]',
            isError: true,
          })}
        />
      </div>
    </div>
  ),
};

const openCard = (node: HTMLDivElement | null) =>
  node?.querySelector<HTMLButtonElement>('[data-testid="tool-expand"]')?.click();

/** Nested in the Activity sheet, which drops the card frame: docked drawer (352px) and phone sheet (332px) inner widths. */
export const NestedInSheet = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      {[
        'w-88 divide-y divide-po-border-soft rounded-none border-0',
        'w-83 divide-y divide-po-border-soft rounded-none border-0',
      ].map((frame) => (
        <MessageItem key={frame} className={frame}>
          <div className="py-1.5">
            <FindToolMessage
              {...props({
                args: { ...args, path: 'services/claims-motor-damage-bff/src/bridge' },
                result: result(),
                output: MATCHES,
              })}
            />
          </div>
          <div className="py-1.5" ref={openCard}>
            <FindToolMessage {...props({ args, result: result(), output: MATCHES })} />
          </div>
        </MessageItem>
      ))}
    </div>
  ),
};
