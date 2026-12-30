import { Button, NavTab } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { ContextGroup } from '../../lib/contextComposition.ts';
import { ContextPanelView } from './ContextPanel.tsx';

const meta = { title: 'Web/Activity/ContextPanel', component: ContextPanelView, tags: ['style-system', 'mockup'] };
export default meta;

const packages = [
  ['po-edit', 'edit', 313],
  ['po-git', 'codemode-how-to-git', 64],
  ['po-git', 'run_worktree', 618],
  ['po-grep', 'grep', 179],
  ['po-image-gen', 'imagegen', 159],
  ['po-read', 'read', 161],
  ['po-runner', 'bash', 266],
  ['po-skill', 'load_skill', 1047],
  ['po-style-system', 'design-workflow', 109],
  ['po-task', 'task', 886],
  ['po-team', 'intercom', 261],
  ['po-team', 'subagent', 497],
  ['po-ui', 'ui', 347],
] as const;

const groups: ContextGroup[] = [
  {
    id: 'copilot',
    label: 'copilot',
    kind: 'preset',
    detail: '',
    tokens: 8457,
    inactiveTokens: 3126,
    items: packages.map(([owner, name, tokens]) => ({
      owner: `@agimon-ai/${owner}`,
      name,
      tokens,
      active: true,
      source: 'extension',
      itemKind: name === 'codemode-how-to-git' || name === 'design-workflow' ? 'skill' : 'tool',
    })),
  },
];

const off = (owner: string, items: readonly (readonly [string, number])[]) =>
  items.map(([name, tokens]) => ({
    owner: `@agimon-ai/${owner}`,
    name,
    tokens,
    active: false,
    source: 'extension' as const,
    itemKind: 'tool' as const,
  }));

const inactiveGroups: ContextGroup[] = [
  {
    id: 'copilot',
    label: 'copilot',
    kind: 'preset',
    detail: '',
    tokens: 943,
    inactiveTokens: 497,
    items: [
      {
        owner: '@agimon-ai/po-git',
        name: 'codemode-how-to-git',
        tokens: 64,
        active: true,
        source: 'extension',
        itemKind: 'skill',
      },
      {
        owner: '@agimon-ai/po-git',
        name: 'run_worktree',
        tokens: 618,
        active: true,
        source: 'extension',
        itemKind: 'tool',
      },
      {
        owner: '@agimon-ai/po-team',
        name: 'intercom',
        tokens: 261,
        active: true,
        source: 'extension',
        itemKind: 'tool',
      },
      ...off('po-team', [['subagent', 497]]),
    ],
  },
  {
    id: 'voice-auto',
    label: 'voice-auto',
    kind: 'mode',
    detail: '',
    tokens: 0,
    inactiveTokens: 464,
    items: off('po-voice', [
      ['describe_voice_tools', 99],
      ['narrate', 52],
      ['transfer_voice', 70],
      ['use_voice_tools', 243],
    ]),
  },
];

const sharedGroups: ContextGroup[] = [
  { id: 'copilot', label: 'copilot', kind: 'preset', detail: '', tokens: 0, inactiveTokens: 0, items: [] },
  ...['development', 'testing'].map((domain) => ({
    id: domain,
    label: domain,
    kind: 'domain' as const,
    detail: '',
    tokens: 64,
    inactiveTokens: 0,
    items: [
      {
        name: domain === 'development' ? 'po-development' : 'po-testing',
        itemKind: 'skill' as const,
        source: 'plugin' as const,
        owner: '@agimon-ai/po-skill',
        tokens: 64,
        active: true,
      },
    ],
  })),
  {
    id: 'po:shared',
    label: 'shared',
    kind: 'shared',
    detail: '',
    tokens: 384,
    inactiveTokens: 0,
    items: ['playwriter', 'po-runner', 'po-self-verify', 'po-telemetry', 'scaffolding', 'vibe-lint'].map((name) => ({
      name,
      itemKind: 'skill',
      source: 'plugin',
      owner: '@agimon-ai/po-skill',
      tokens: 64,
      active: true,
    })),
  },
];

function Preview({
  empty = false,
  warnings = false,
  inactive = false,
  shared = false,
}: {
  empty?: boolean;
  warnings?: boolean;
  inactive?: boolean;
  shared?: boolean;
}) {
  const [selected, setSelected] = useState('');
  const total = empty ? null : inactive ? 943 : shared ? 512 : 10412;
  return (
    <div className="flex h-screen w-96 max-w-full flex-col bg-po-rail font-sans text-po-text">
      <div className="flex items-center gap-4 border-b border-po-border px-4 pt-3">
        <NavTab>Activity</NavTab>
        <NavTab active>Context</NavTab>
      </div>
      <ContextPanelView
        groups={empty ? [] : inactive ? inactiveGroups : shared ? sharedGroups : groups}
        total={total}
        idle={empty || shared ? 0 : inactive ? 2338 : 3126}
        systemPrompt={empty ? undefined : { stage: 'base', tokens: 2467 }}
        requestTokens={total === null ? undefined : total + 1872}
        warnings={
          warnings ? { run_worktree: [{ source: 'worktrees', path: 'properties', message: 'Schema warning' }] } : {}
        }
        onSelect={(target) => setSelected(target.name)}
      />
      {selected ? (
        <Button variant="ghost" onClick={() => setSelected('')}>
          Selected: {selected}
        </Button>
      ) : null}
    </div>
  );
}

export const Playground = { render: () => <Preview /> };
export const Empty = { render: () => <Preview empty /> };
export const Warnings = { render: () => <Preview warnings /> };
export const Inactive = { render: () => <Preview inactive /> };
export const Shared = { render: () => <Preview shared /> };
