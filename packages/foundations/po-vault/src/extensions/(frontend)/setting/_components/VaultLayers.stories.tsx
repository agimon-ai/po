import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { SettingsTitle } from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import {
  type VaultLayerOwnerId,
  type VaultLayerRow,
  VaultLayersView,
  type VaultLayersViewProps,
} from './VaultLayersView';

type Environment = 'current' | 'default';
type Sample = { key: string; owner: VaultLayerOwnerId; environment: Environment; masked?: boolean; updated: string };

const ENV = 'Production';
const RANK: Record<VaultLayerOwnerId, number> = { profile: 0, user: 1, workspace: 2, host: 3 };
const LABEL: Record<VaultLayerOwnerId, string> = {
  profile: 'Profile',
  user: 'You',
  workspace: 'Workspace',
  host: 'Host',
};
const SAMPLES: Sample[] = [
  { key: 'GITHUB_TOKEN', owner: 'host', environment: 'default', updated: 'Dec 2' },
  { key: 'OPENAI_KEY', owner: 'user', environment: 'default', updated: 'Yesterday' },
  { key: 'LINEAR_TOKEN', owner: 'workspace', environment: 'current', updated: 'Dec 10' },
  { key: 'SENTRY_DSN', owner: 'profile', environment: 'current', masked: true, updated: 'Today' },
];
const rank = (s: Pick<Sample, 'owner' | 'environment'>) => RANK[s.owner] * 2 + (s.environment === 'current' ? 0 : 1);
const where = (s: Pick<Sample, 'owner' | 'environment'>) =>
  LABEL[s.owner] + ' · ' + (s.environment === 'current' ? ENV : 'Default');

type Props = { owner?: VaultLayerOwnerId; target?: string; environment?: string; light?: boolean; offline?: boolean };
/** Sample-only driver for the real layer view: nothing is fetched or saved. */
function Target({ owner: start, target: startTarget, environment: startEnv, light = false, offline = false }: Props) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(light ? 'po-one-light' : 'po-nord-dark')!, document.documentElement);
  }, [light]);
  const [owner, setOwner] = useState(start);
  const [target, setTarget] = useState(startTarget);
  const [environment, setEnvironment] = useState(startEnv);
  const [samples, setSamples] = useState(SAMPLES);
  const [notice, setNotice] = useState<string>();
  const needsTarget = owner === 'profile' || owner === 'workspace';
  const complete = !!owner && (!needsTarget || !!target) && !!environment;
  const selected = complete
    ? { owner: owner!, environment: (environment === 'default' ? 'default' : 'current') as Environment }
    : undefined;
  const rows: VaultLayerRow[] | undefined = selected
    ? samples
        .filter((s) => rank(s) >= rank(selected))
        .sort((a, b) => a.key.localeCompare(b.key) || rank(a) - rank(b))
        .filter((s, index, all) => all.findIndex((other) => other.key === s.key) === index)
        .map((s) => {
          const own = rank(s) === rank(selected);
          return {
            key: s.key,
            own,
            masked: !!s.masked,
            revision: 1,
            source: s.masked
              ? 'Hidden here · lower values are not used'
              : own
                ? 'Set in this layer · ' + s.updated
                : 'Inherited from ' + where(s) + ' · ' + s.updated,
          };
        })
    : undefined;
  const targetLabel = target;
  const path = [
    owner && LABEL[owner],
    needsTarget ? targetLabel : undefined,
    environment && (environment === 'default' ? 'Default' : ENV),
  ]
    .filter(Boolean)
    .join(' › ');
  const props: VaultLayersViewProps = {
    owners: (['profile', 'user', 'workspace', 'host'] as const).map((id) => ({
      id,
      label: LABEL[id],
      hint: {
        profile: 'Only sessions using this agent profile',
        user: 'Follows you to any host',
        workspace: 'Only sessions in this workspace',
        host: 'Everyone on this host',
      }[id],
    })),
    targets: {
      profile: { label: 'Which profile', choices: ['Reviewer', 'Writer'].map((id) => ({ id, label: id })), empty: '' },
      workspace: {
        label: 'Which workspace',
        choices: ['po-example', 'docs-site'].map((id) => ({ id, label: id })),
        empty: '',
      },
    },
    environments: [
      { id: 'production', label: ENV },
      { id: 'default', label: 'Default' },
    ],
    owner,
    target,
    environment,
    path,
    rows,
    notice,
    offline: offline && owner === 'user',
    canManage: true,
    t: (_key, fallback) => fallback,
    onOwner(next) {
      setOwner(next);
      setTarget(undefined);
      setEnvironment(undefined);
      setNotice(undefined);
    },
    onTarget(next) {
      setTarget(next);
      setEnvironment(undefined);
    },
    onEnvironment: setEnvironment,
    onOpen: () => undefined,
    onDialogChange: () => undefined,
    onDialogSubmit: () => undefined,
    onDialogCancel: () => undefined,
    onHide(row) {
      if (!selected) return;
      setSamples([...samples, { key: row.key, ...selected, masked: true, updated: 'Just now' }]);
      setNotice('Hidden in ' + path + '. Lower layers are unchanged.');
    },
    onUnhide(row) {
      setSamples(samples.filter((s) => !(s.key === row.key && s.masked && selected && rank(s) === rank(selected))));
      setNotice('Showing ' + row.key + ' from lower layers again.');
    },
    onRetry: () => undefined,
  };
  return (
    <main className="mx-auto grid max-w-3xl gap-4 bg-po-background p-6 text-po-text">
      <SettingsTitle>Secrets</SettingsTitle>
      <VaultLayersView {...props} />
    </main>
  );
}

const meta = { title: 'Vault/Layers', component: Target, tags: ['style-system', 'web'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const PickWorkspace = { render: () => <Target owner="workspace" /> };
export const Workspace = { render: () => <Target owner="workspace" target="po-example" environment="production" /> };
export const Profile = { render: () => <Target owner="profile" target="Reviewer" environment="default" /> };
export const YouOffline = { render: () => <Target owner="user" environment="default" offline /> };
export const Host = { render: () => <Target owner="host" environment="default" /> };
export const Light = { render: () => <Target owner="workspace" target="po-example" environment="production" light /> };
