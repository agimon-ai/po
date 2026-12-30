import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import type { EnvironmentSessionView } from '../../../../../../types/environmentSettings';
import type { SwitchProps } from '../../_lib/useEnvironmentSwitch';
import { EnvironmentSwitchView } from './EnvironmentSwitchDialog';

// Story-only display data. No hub, store or socket is simulated.
const DEVELOPMENT = { id: 'env-dev', key: 'development', label: 'Development' };
const PRODUCTION = { id: 'env-prod', key: 'production', label: 'Production' };
const STAGING = { id: 'env-staging', key: 'staging', label: 'Staging' };
const FOLLOWING: EnvironmentSessionView = {
  active: DEVELOPMENT,
  source: 'default',
  generation: 3,
  default: DEVELOPMENT,
  profiles: [DEVELOPMENT, STAGING, PRODUCTION],
};
const ATTEMPT_BASE = {
  request: { sessionId: 'story-session', requestId: 'story-req', profileId: PRODUCTION.id, expectedGeneration: 3 },
  previous: null,
};
const LONG_LABELS: EnvironmentSessionView = {
  active: { id: 'env-long-1', key: 'long-dev', label: 'Môi trường phát triển khu vực châu Á Thái Bình Dương' },
  source: 'default',
  generation: 3,
  default: { id: 'env-long-1', key: 'long-dev', label: 'Môi trường phát triển khu vực châu Á Thái Bình Dương' },
  profiles: [
    { id: 'env-long-1', key: 'long-dev', label: 'Môi trường phát triển khu vực châu Á Thái Bình Dương' },
    { id: 'env-long-2', key: 'long-prod', label: 'Sản xuất chính thức có kiểm soát truy cập nghiêm ngặt' },
  ],
};

function Frame({ view, attempt, onCheck }: Pick<SwitchProps, 'view' | 'attempt' | 'onCheck'>) {
  const dark = typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!;
  return (
    <div
      style={themeCssVariables(theme) as CSSProperties}
      className="flex min-h-screen w-screen items-start justify-center bg-po-bg px-4 py-12 font-sans text-po-text"
    >
      <div className="w-full max-w-96">
        <EnvironmentSwitchView view={view} attempt={attempt} onCheck={onCheck} />
      </div>
    </div>
  );
}
const meta = {
  title: 'Environment/Session switch',
  component: EnvironmentSwitchView,
  tags: ['style-system', 'mockup'],
};
export default meta;
export const FollowingDefault = { render: () => <Frame view={FOLLOWING} /> };
export const PinnedToProduction = {
  render: () => <Frame view={{ ...FOLLOWING, active: PRODUCTION, source: 'session' }} />,
};
export const Switching = {
  render: () => <Frame view={FOLLOWING} attempt={{ ...ATTEMPT_BASE, phase: 'sending' }} />,
};
export const CheckingStatus = {
  render: () => (
    <Frame
      view={{ ...FOLLOWING, pending: true }}
      attempt={{ ...ATTEMPT_BASE, phase: 'unknown' }}
      onCheck={() => undefined}
    />
  ),
};
export const LongLabels = { render: () => <Frame view={LONG_LABELS} /> };
export const Refused = {
  render: () => (
    <Frame view={{ ...FOLLOWING, error: 'Environments changed since you loaded them. Reload and try again.' }} />
  ),
};
export const Loading = { render: () => <Frame view={{ profiles: [] }} /> };
export const Unavailable = {
  render: () => <Frame view={{ profiles: [], error: 'Environments are unavailable on this Po server.' }} />,
};
export const ConfirmedWaitingForSnapshot = {
  render: () => <Frame view={FOLLOWING} attempt={{ ...ATTEMPT_BASE, phase: 'done', generation: 4 }} />,
};
