import { AgentAvatar } from './AgentAvatar';

const meta = {
  title: 'Components/AgentAvatar',
  component: AgentAvatar,
  tags: ['style-system'],
};

export default meta;

const PEOPLE = [
  { name: 'Faris', seed: 'faris-c-6', state: 'running' },
  { name: 'Gita', seed: 'gita-a-7', state: 'waiting' },
  { name: 'Hugo', seed: 'hugo-b-8', state: 'done' },
  { name: 'Ines', seed: 'ines-d-2', state: 'failed' },
  { name: 'po-developer', seed: 'po-developer', state: undefined },
] as const;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex items-center gap-4">
        {PEOPLE.map((person) => (
          <AgentAvatar key={person.seed} name={person.name} seed={person.seed} state={person.state} />
        ))}
      </div>
      <div className="flex items-center gap-4">
        {PEOPLE.map((person) => (
          <AgentAvatar key={person.seed} name={person.name} seed={person.seed} state={person.state} size="sm" />
        ))}
      </div>
    </div>
  ),
};

/** Normal, assistant, coordinator and dormant faces at every size. */
export const AssistantKinds = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {(['sm', 'md', 'lg', 'xl'] as const).map((size) => (
        <div key={size} className="flex items-center gap-6">
          <AgentAvatar name="Faris" seed="faris-c-6" size={size} />
          <AgentAvatar name="po-developer" size={size} assistant state="running" />
          <AgentAvatar name="Home" size={size} coordinator />
          <AgentAvatar name="po-reviewer" size={size} assistant dormant />
        </div>
      ))}
    </div>
  ),
};
