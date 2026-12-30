import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Badge, Button, Panel } from '@agimon-ai/po-web-components';
import { Effect } from 'effect';
import { type CSSProperties, useState } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { EmptyHost, HostList, HostsSettings } from './HostsSettings.tsx';

const HOSTS = [
  { hostKey: 'studio-mac', label: 'Studio Mac', origin: 'https://studio.example.com' },
  { hostKey: 'travel-mac', label: 'Travel Mac', origin: 'https://travel.example.com' },
];

const ready = async () => Response.json({ hosts: HOSTS });
const pending = () => Effect.runPromise(Effect.never);
const failing = async () => Response.json({ error: 'Travel Mac is unreachable.' }, { status: 502 });

const meta = { title: 'Web/HostsSettings', component: HostsSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => (
    <StoryFrame>
      <HostsSettings request={ready} />
    </StoryFrame>
  ),
};
export const Loading = {
  render: () => (
    <StoryFrame>
      <HostsSettings request={pending} />
    </StoryFrame>
  ),
};
export const Unreachable = {
  render: () => (
    <StoryFrame>
      <HostsSettings request={failing} />
    </StoryFrame>
  ),
};

const machines = [
  ['Acme Cloud', 'Po Cloud team', 'All 12 Acme members can see sessions. Your team profile connects you to this host.'],
  [
    'Mini Studio',
    'Shared team computer',
    'Only people granted access can see a shared session. Joining Acme does not grant access.',
  ],
  ['Travel Mac', 'Personal host', 'Only you can see your local sessions.'],
] as const;
function HostContext({ policy = false }: { policy?: boolean }) {
  const [selected, setSelected] = useState(policy ? 1 : -1);
  const host = machines[selected];
  return (
    <>
      <p className="text-po-dim">Settings / Hosts</p>
      <h1 className="text-xl font-semibold text-po-hi">{host ? host[0] : 'Connected hosts'}</h1>
      {host ? (
        <>
          <Panel className="grid justify-items-start gap-3 p-5">
            <Badge>{host[1]}</Badge>
            <p>{host[2]}</p>
            {selected === 1 && (
              <>
                <h2 className="font-semibold text-po-hi">Already linked to Acme</h2>
                <p>
                  This computer can belong to only one team. Ask its owner to disconnect Acme before linking a different
                  team.
                </p>
              </>
            )}
          </Panel>
          <Button variant="outline" className="min-h-11" onClick={() => setSelected(-1)}>
            Back to hosts
          </Button>
        </>
      ) : (
        <Panel className="divide-y divide-po-border-soft">
          {machines.map(([name, type, summary], index) => (
            <section key={name} className="grid gap-2 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="font-semibold text-po-hi">{name}</h2>
                <Badge tone={index === 0 ? 'green' : 'neutral'}>{type}</Badge>
                <Button className="ml-auto min-h-11" variant="outline" onClick={() => setSelected(index)}>
                  View access
                </Button>
              </div>
              <p className="text-po-dim">{summary}</p>
            </section>
          ))}
        </Panel>
      )}
    </>
  );
}
function candidate(content: import('react').ReactNode, dark = false) {
  return (
    <main
      data-theme={dark ? 'dark' : 'light'}
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen w-screen bg-po-bg p-6 text-base text-po-text"
    >
      <div className="mx-auto grid max-w-3xl gap-4">{content}</div>
    </main>
  );
}

export const CloudVsSharedNodeTenancy = {
  tags: ['style-system', 'mockup'],
  render: () => candidate(<HostContext />, false),
};
export const CloudVsSharedNodeTenancyDark = {
  tags: ['style-system', 'mockup'],
  render: () => candidate(<HostContext />, true),
};
export const NodeSingleTeamPolicy = {
  tags: ['style-system', 'mockup'],
  render: () => candidate(<HostContext policy />, false),
};
export const NodeSingleTeamPolicyDark = {
  tags: ['style-system', 'mockup'],
  render: () => candidate(<HostContext policy />, true),
};

function HostScope({ empty = false }: { empty?: boolean }) {
  const [showEmpty, setShowEmpty] = useState(empty);
  if (showEmpty) return <EmptyHost host={HOSTS[0]!} onBack={() => setShowEmpty(false)} />;
  return (
    <>
      <h1 className="text-xl font-semibold text-po-hi">Hosts</h1>
      <HostList
        hosts={HOSTS}
        connected={HOSTS.slice(0, 1)}
        onOpen={() => setShowEmpty(true)}
        onConnect={() => undefined}
        onForget={() => undefined}
      />
      <Button className="justify-self-start" variant="primary">
        Add host
      </Button>
    </>
  );
}
export const HostScopeTarget = { tags: ['style-system', 'mockup'], render: () => candidate(<HostScope />) };
export const HostScopeTargetDark = {
  tags: ['style-system', 'mockup'],
  render: () => candidate(<HostScope />, true),
};
export const EmptyHostTarget = { tags: ['style-system', 'mockup'], render: () => candidate(<HostScope empty />) };
