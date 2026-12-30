import { CodeBlock } from './CodeBlock';

const TYPESCRIPT = [
  'export function label(session: Session): string {',
  '  // the id is the fallback name',
  '  return session.title ?? session.id;',
  '}',
].join('\n');

const PLAIN = ['no fence language, so no grammar', 'and the block stays plain text'].join('\n');

const MERMAID = 'graph TD; A-->B;';

const HASHLINE = [
  'Edited src/a.ts (2 ranges).',
  '@file src/a.ts#NEWTAG8',
  '[lines 4-7, was 4-5]',
  '4#abc|context line before',
  '5#def|const x = 2;',
  '6#ghi|const y = 3;',
  '7#jkl|context line after',
  '[lines 20-21, was 18-20]',
  '20#mno|context before deletion',
  '21#pqr|context after deletion',
  '[Earlier anchors stay valid outside these ranges.]',
].join('\n');

/** A quoted grep result: `>>` marks matches among context rows, which people see as a bar, not a prefix. */
const GREP_SNIPPET = [
  '@file src/lib/cn.ts#a1b2c3d4',
  '   6#nsj|import { twMerge } from "tailwind-merge";',
  '>> 7#qwe|export function cn(...inputs: ClassValue[]): string {',
  '   8#rty|  return twMerge(clsx(inputs));',
].join('\n');

const meta = {
  title: 'Components/CodeBlock',
  component: CodeBlock,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-faint uppercase tracking-widest">language-typescript</span>
        <CodeBlock text={TYPESCRIPT} className="language-typescript" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-faint uppercase tracking-widest">bare fence</span>
        <CodeBlock text={PLAIN} />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-faint uppercase tracking-widest">language-mermaid</span>
        <CodeBlock text={MERMAID} className="language-mermaid" />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-faint uppercase tracking-widest">hashline snippet</span>
        <CodeBlock text={HASHLINE} />
      </div>
    </div>
  ),
};

export const GrepSnippet = {
  render: () => (
    <div className="flex flex-col gap-2 bg-po-bg p-6">
      <span className="text-sm text-po-faint uppercase tracking-widest">grep snippet with context</span>
      <CodeBlock text={GREP_SNIPPET} />
    </div>
  ),
};

/** Activity sheet inner widths: docked drawer (352px) and phone sheet (332px). */
export const NestedWidths = {
  render: () => (
    <div className="flex flex-wrap items-start gap-6 bg-po-bg p-6">
      {['flex w-88 flex-col gap-2', 'flex w-83 flex-col gap-2'].map((frame) => (
        <div key={frame} className={frame}>
          <CodeBlock text={GREP_SNIPPET} />
          <CodeBlock text={HASHLINE} />
        </div>
      ))}
    </div>
  ),
};
