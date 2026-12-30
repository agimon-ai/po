import { Button, Textarea } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { offlineOutboxStore, type OutboxItem } from '../../stores/offlineOutboxStore.ts';
import { sessionsStore } from '../../stores/sessionsStore.ts';
import { Composer } from './Composer.tsx';
import { OfflineOutboxStrip, ReplacementNotice } from './OfflineOutboxStrip.tsx';
import { seedConversationStory } from './session.fixture.ts';

export const meta = {
  title: 'Web/Session/OfflineOutboxStrip',
  component: OfflineOutboxStrip,
  tags: ['style-system'],
};
export default meta;

const envelope = {
  schemaVersion: 2 as const,
  accountKey: { userId: 'person', orgId: null },
  hostId: 'local',
  workspaceId: null,
  destination: 'assistant' as const,
  targetProfileId: null,
  targetProfileVersion: null,
  audienceRevision: 0,
  participationRevision: 0,
  quotes: [],
  attachments: [],
  payloadDigest: '0'.repeat(64),
};

const sampleItems: OutboxItem[] = [
  {
    clientRequestId: 'req-queued-1',
    authority: 'local',
    sessionId: 'story-session',
    intent: 'next_run',
    message: 'Summarize the verification results and list any remaining blockers.',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    ...envelope,
    deliveryState: 'pending',
    status: 'queued',
    dispatchedOnce: false,
  },
  {
    clientRequestId: 'req-draining-2',
    authority: 'local',
    sessionId: 'story-session',
    intent: 'next_run',
    message: 'Run the Cloudflare soak telemetry summary once reconnected.',
    createdAt: 1_700_000_060_000,
    expiresAt: 1_700_086_460_000,
    ...envelope,
    deliveryState: 'reconciling',
    status: 'draining',
    dispatchedOnce: true,
  },
  {
    clientRequestId: 'req-paused-3',
    authority: 'local',
    sessionId: 'story-session',
    intent: 'next_run',
    message: 'Deploy the updated worker configuration after checks pass.',
    createdAt: 1_700_000_120_000,
    expiresAt: 1_700_086_520_000,
    ...envelope,
    deliveryState: 'paused_conflict',
    status: 'paused',
    dispatchedOnce: false,
    pauseReason: 'expired',
  },
];

function seedOfflineComposer(draft: string, items: readonly OutboxItem[]) {
  seedConversationStory({}, { draft });
  sessionsStore.setState((state) => {
    const existing = state.byId['story-session'];
    if (!existing) return state;
    return {
      ...state,
      byId: {
        ...state.byId,
        'story-session': {
          ...existing,
          attach: 'offline',
          canInteract: true,
          reason: 'Reconnecting to host…',
        },
      },
    };
  });
  offlineOutboxStore.setState(() => items);
}

export const OfflineComposer = {
  render: () => {
    seedOfflineComposer('Follow up on the iOS soak latency numbers once we are back online.', sampleItems);
    return (
      <StoryFrame className="flex min-h-[420px] flex-col justify-end bg-po-bg">
        <Composer />
      </StoryFrame>
    );
  },
};

export const OfflineComposerDark = {
  render: () => {
    seedOfflineComposer('Follow up on the iOS soak latency numbers once we are back online.', sampleItems);
    return (
      <div style={storyTheme('dark')}>
        <StoryFrame className="flex min-h-[420px] flex-col justify-end bg-po-bg">
          <Composer />
        </StoryFrame>
      </div>
    );
  },
};

export const SlashCommandOnlineOnly = {
  render: () => {
    seedOfflineComposer('/compact', [sampleItems[0]!]);
    return (
      <StoryFrame className="flex min-h-[320px] flex-col justify-end bg-po-bg">
        <Composer />
      </StoryFrame>
    );
  },
};

function ReplacementFixture() {
  const [step, setStep] = useState<'queued' | 'replaced' | 'edited' | 'kept'>('edited');
  const original = 'Summarize the verification results.';
  const [draft, setDraft] = useState('Summarize the results and flag any blockers.');
  const [previous, setPrevious] = useState('');
  return (
    <StoryFrame className="flex flex-col gap-2 bg-po-bg p-3 text-sm text-po-text">
      {step === 'queued' && (
        <section className="space-y-2 rounded-xl border border-po-border-soft bg-po-deep p-3">
          <p className="text-xs text-po-dim">Queued · sends when online</p>
          <p>{original}</p>
          <Button
            onClick={() => {
              setPrevious(draft);
              setDraft(original);
              setStep('replaced');
            }}
          >
            Move to draft
          </Button>
        </section>
      )}
      {(step === 'edited' || step === 'replaced') && (
        <ReplacementNotice
          edited={step === 'edited'}
          busy={false}
          choose={(choice) => {
            if (choice === 'undo') setDraft(previous);
            setStep(choice === 'keep-draft' ? 'kept' : 'queued');
          }}
        />
      )}
      {step === 'kept' && <p>Draft kept. Nothing is queued.</p>}
      <Textarea
        aria-label="Draft"
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          if (step === 'replaced') setStep('edited');
        }}
      />
    </StoryFrame>
  );
}

export const ReplacementConflict = {
  render: () => (
    <div style={storyTheme('light')}>
      <ReplacementFixture />
    </div>
  ),
};

export const ReplacementConflictDark = {
  render: () => (
    <div style={storyTheme('dark')}>
      <ReplacementFixture />
    </div>
  ),
};
