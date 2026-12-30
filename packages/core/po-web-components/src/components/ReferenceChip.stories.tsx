import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect } from 'react';

import { FileIcon, MessageIcon } from '../icons/icons';
import { Markdown } from './Markdown';
import { ReferenceChip } from './ReferenceChip';

/** A reply that names files and a session, the way an agent writes them. `missing.md` is claimed by nothing. */
const REPLY = [
  'Removed the repeated plugin-catalog scans. @artifact:session-open-findings.md has the read-only telemetry query, live baseline, and rerun instructions. I also verified a fresh pair from @artifact:catalog-reproduction.tar.gz.',
  '',
  'The brief you saved, @space:personal/briefs/quarterly-planning-brief-with-a-long-name.md, and the older shelf copy @artifact:host/notes.md both open in Personal. Ask @session:release about the branch.',
  '',
  'Nothing claims @artifact:missing.md, so it stays as text.',
].join('\n');

const SESSIONS: Record<string, string> = { 'session:release': 'Release notes' };

/** The story's stand-in for the host: what each reference would open, without a real tab. */
function renderReference(reference: string): ReactNode | undefined {
  if (reference === 'artifact:missing.md') return undefined;
  const session = SESSIONS[reference];
  if (session !== undefined)
    return (
      <ReferenceChip icon={<MessageIcon aria-hidden />} label={session} reference={`@${reference}`} onOpen={() => {}} />
    );
  const path = reference.slice(reference.indexOf(':') + 1);
  return (
    <ReferenceChip
      icon={<FileIcon aria-hidden />}
      label={path.split('/').at(-1) ?? path}
      reference={`@${reference}`}
      onOpen={() => {}}
    />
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

function Reply() {
  return (
    <div className="max-w-2xl bg-po-bg p-6 text-lg leading-relaxed text-po-hi">
      <Markdown text={REPLY} renderReference={renderReference} />
    </div>
  );
}

const meta = {
  title: 'Components/ReferenceChip',
  component: ReferenceChip,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => (
    <ThemeFrame name="po-one-light">
      <Reply />
    </ThemeFrame>
  ),
};

export const Dark = {
  render: () => (
    <ThemeFrame name="po-nord-dark">
      <Reply />
    </ThemeFrame>
  ),
};
