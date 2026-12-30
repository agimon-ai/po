import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { UnistylesRuntime } from 'react-native-unistyles';

import { SwitchNotice } from './SwitchNotice';
import { TimelineItem } from './TimelineItem';
export const meta = { title: 'Native/Session/SwitchNotice', tags: ['style-system', 'mockup', 'native'] };
export default meta;
function preview(phase: 'waiting' | 'compacting' | 'applying' | 'complete' | 'failed') {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('light');
  return (
    <PoNativeProvider>
      <SwitchNotice
        change={{
          id: 'example',
          from: { mode: ['Chat'] },
          to: { mode: ['Plan'] },
          phase,
          retryable: phase === 'failed',
        }}
        onRetry={() => undefined}
      />
    </PoNativeProvider>
  );
}
export const Playground = { render: () => preview('compacting') };
export const Waiting = { render: () => preview('waiting') };
export const Applying = { render: () => preview('applying') };
export const Complete = { render: () => preview('complete') };
export const Failed = { render: () => preview('failed') };

const failure = {
  id: 'held',
  phase: 'failed' as const,
  from: { preset: ['Chat'] },
  to: { preset: ['Review'] },
  actual: { preset: ['Chat'] },
  reason: 'Review is unavailable.',
  held: true,
  retryable: true,
};
function recovery(props: Parameters<typeof SwitchNotice>[0], scheme: 'light' | 'dark' = 'light') {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <SwitchNotice onRetry={() => undefined} onDismiss={async () => true} {...props} />
    </PoNativeProvider>
  );
}
export const HeldFailure = { render: () => recovery({ change: failure, heldCount: 2 }) };
export const Partial = {
  render: () =>
    recovery({
      change: {
        ...failure,
        from: { ...failure.from, domains: ['Docs'] },
        to: { ...failure.to, domains: ['Design'] },
        actual: { ...failure.actual, domains: ['Design'] },
        retryable: false,
      },
      heldCount: 1,
    }),
};
export const InterruptedNoChange = {
  render: () => recovery({ change: { ...failure, restored: true, retryable: false, reason: undefined } }),
};
export const DismissPending = { render: () => recovery({ change: failure, pending: true, heldCount: 1 }) };
export const AlreadyResolved = { render: () => recovery({ change: { ...failure, resolution: 'dismissed' } }) };
export const ChangedElsewhereHeld = { render: () => recovery({ remote: 'Review', onSend: async () => true }) };
export const HeldFailureDark = { render: () => recovery({ change: failure, heldCount: 2 }, 'dark') };

function historyRow(scheme: 'light' | 'dark' = 'light') {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <TimelineItem
        entry={{
          id: 'switch:example',
          role: 'switch',
          text: '',
          timestamp: new Date(2026, 0, 1, 9, 30).getTime(),
          payload: {
            switchId: 'example',
            from: { mode: [] },
            to: { mode: ['plan', 'plan:high'], model: ['vertex-gemini/gemini-4-neon'], thinking: ['high'] },
          },
        }}
      />
    </PoNativeProvider>
  );
}
export const HistoryRow = { render: () => historyRow() };
export const HistoryRowDark = { render: () => historyRow('dark') };
