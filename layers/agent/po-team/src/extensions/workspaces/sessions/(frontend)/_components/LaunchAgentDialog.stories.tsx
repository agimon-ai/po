import { Dialog } from '@agimon-ai/po-web-components';

import type { SubagentCatalogAgent } from '../../../../../types/webSubagents';
import { AgentLauncherView } from './AgentLauncherView';

const AGENTS: SubagentCatalogAgent[] = [
  {
    name: 'po-developer',
    source: 'plugin',
    packageName: 'Example development package',
    description: 'Implement focused code changes.',
    filePath: 'example-package/agents/po-developer.md',
    fallbackModels: [],
    tools: [],
    skills: ['po-development'],
    extensions: [],
    defaultContext: 'fresh',
  },
  {
    name: 'po-reviewer',
    source: 'project',
    description:
      'Reviews scoped code changes for defects, regressions, and contract violations. Reports concrete findings with file references.',
    filePath: '.po/agents/po-reviewer.md',
    fallbackModels: [],
    tools: ['read', 'grep', 'find', 'bash', 'ls', 'git_diff'],
    skills: ['po-review'],
    extensions: [],
    defaultContext: 'fresh',
  },
  {
    name: 'po-tester',
    source: 'plugin',
    packageName: 'Example testing package',
    description: 'Run focused tests and explain failures.',
    filePath: 'example-package/agents/po-tester.md',
    model: 'anthropic/claude-sonnet-4-5',
    fallbackModels: ['anthropic/claude-haiku-4-5'],
    tools: ['read', 'bash'],
    skills: ['po-testing'],
    extensions: [],
    defaultContext: 'fork',
  },
];

const MODELS = ['anthropic/claude-sonnet-4-5', 'openai/gpt-5'];

const meta = {
  title: 'Team/LaunchAgentDialog',
  component: AgentLauncherView,
  tags: ['style-system'],
};
export default meta;

export const Default = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <Dialog open onOpenChange={() => {}}>
        <AgentLauncherView
          agents={AGENTS}
          models={MODELS}
          initialSelected="po-reviewer"
          initialTask="Review the navigation changes for accessibility and regressions."
          cwd="/Users/dev/workspace/po"
          onClose={() => {}}
          onLaunch={async () => {}}
        />
      </Dialog>
    </div>
  ),
};

export const Loading = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <Dialog open onOpenChange={() => {}}>
        <AgentLauncherView agents={[]} models={[]} loading onClose={() => {}} onLaunch={async () => {}} />
      </Dialog>
    </div>
  ),
};

export const LoadError = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <Dialog open onOpenChange={() => {}}>
        <AgentLauncherView
          agents={[]}
          models={[]}
          warning="Could not reach the session catalog endpoint."
          onRetry={() => {}}
          onClose={() => {}}
          onLaunch={async () => {}}
        />
      </Dialog>
    </div>
  ),
};

export const LaunchError = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <Dialog open onOpenChange={() => {}}>
        <AgentLauncherView
          agents={AGENTS}
          models={MODELS}
          initialSelected="po-reviewer"
          initialTask="Review the diff"
          runNote="Launch failed: model quota exceeded for anthropic/claude-sonnet-4-5."
          onClose={() => {}}
          onLaunch={async () => {
            throw new Error('Model quota exceeded');
          }}
        />
      </Dialog>
    </div>
  ),
};

export const EmptyCatalog = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <Dialog open onOpenChange={() => {}}>
        <AgentLauncherView agents={[]} models={[]} onClose={() => {}} onLaunch={async () => {}} />
      </Dialog>
    </div>
  ),
};

export const NoMatch = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <Dialog open onOpenChange={() => {}}>
        <AgentLauncherView
          agents={AGENTS}
          models={MODELS}
          initialSearch="calendar"
          onClose={() => {}}
          onLaunch={async () => {}}
        />
      </Dialog>
    </div>
  ),
};
