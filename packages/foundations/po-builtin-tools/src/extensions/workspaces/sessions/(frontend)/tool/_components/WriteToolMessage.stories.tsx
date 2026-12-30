import { MessageItem } from '@agimon-ai/po-web-components';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. The props come from the contracts package's own testing fixture
 * rather than a hand-rolled stub, so a change to the tool contract breaks this
 * story at the type level instead of silently drifting.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { WriteToolMessage } from './WriteToolMessage';

/** Past the ten-line collapsed budget, so the preview reports what it hid. */
const CONTENT = [
  "import { clsx, type ClassValue } from 'clsx';",
  "import { twMerge } from 'tailwind-merge';",
  '',
  '/** The one class merger every component uses. */',
  'export function cn(...inputs: ClassValue[]) {',
  '  return twMerge(clsx(inputs));',
  '}',
  '',
  'export function cx(...inputs: ClassValue[]) {',
  '  return clsx(inputs);',
  '}',
  '',
  'export const noop = () => undefined;',
].join('\n');

const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  toolMessagePropsFixture({ toolName: 'write', ...overrides }).props;

const args = { path: 'src/lib/cn.ts', content: CONTENT };

const meta = {
  title: 'Ui/WriteToolMessage',
  component: WriteToolMessage,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">running · preview so far</span>
        <WriteToolMessage {...props({ args, running: true })} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">complete · ten of thirteen lines</span>
        <WriteToolMessage {...props({ args, result: { content: [], details: null } })} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">complete · path opens a tab</span>
        <WriteToolMessage
          {...props({
            args,
            result: { content: [], details: null },
            fileTab: (path) => ({ id: `file-${path}`, label: path, panel: () => null }),
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">failed</span>
        <WriteToolMessage
          {...props({
            args,
            result: { content: [{ type: 'text', text: 'EACCES: permission denied' }], details: null },
            output: 'EACCES: permission denied',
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
            <WriteToolMessage
              {...props({
                args: { ...args, path: 'services/claims-motor-damage-bff/src/bridge/service.ts' },
                result: { content: [], details: null },
              })}
            />
          </div>
          <div className="py-1.5" ref={openCard}>
            <WriteToolMessage {...props({ args, result: { content: [], details: null } })} />
          </div>
        </MessageItem>
      ))}
    </div>
  ),
};
