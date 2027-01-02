import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { ComponentProps } from 'react';

import { BlockerDecisions } from './BlockersFill.web';

type Props = ComponentProps<typeof BlockerDecisions>;
const meta = {
  title: 'Web/Home/Blockers/DetailRuntime',
  component: BlockerDecisions,
  tags: ['style-system', 'mockup'],
};
export default meta;

const request = { sessionId: 'release', requestId: 'notes', revision: 3 };
const snapshotAt = (revision: number) => async () => ({
  coverage: 'complete',
  items: [
    {
      id: 'notes',
      sessionId: 'release',
      revision,
      action: 'Version 2 adds offline reading. Save an article to read it without a connection.',
      impact: 'Publication is paused. Other release checks can continue.',
      decision: 'Publish release notes?',
      category: 'decision',
      createdAt: 1_798_848_000_000,
      state: 'open',
      owner: 'Studio · Release · Tuck',
      affectedCount: 1,
      canRetry: false,
      canResolve: true,
    },
  ],
});
const current = { sessionId: null, requestIntent: request, homeInvoke: snapshotAt(3) } as unknown as Props;
const newer = { sessionId: null, requestIntent: request, homeInvoke: snapshotAt(4) } as unknown as Props;

function Frame({ dark = false, stale = false }: { dark?: boolean; stale?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <main
      style={{ ...(theme ? themeCssVariables(theme) : {}), colorScheme: dark ? 'dark' : 'light' }}
      className="min-h-screen w-screen bg-po-bg p-4 font-sans text-sm text-po-text"
    >
      <BlockerDecisions {...(stale ? newer : current)} />
    </main>
  );
}

export const Playground = { render: () => <Frame /> };
export const Detail = Playground;
export const DetailDark = { render: () => <Frame dark /> };
export const Changed = { render: () => <Frame stale /> };
