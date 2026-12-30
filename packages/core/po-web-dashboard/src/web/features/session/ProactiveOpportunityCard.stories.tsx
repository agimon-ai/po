import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Badge,
  Button,
  EmptyState,
  Panel,
  PanelBody,
  PanelHeader,
  SectionLabel,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

const meta = {
  title: 'Web/Session/Proactive opportunity card',
  tags: ['style-system', 'mockup'],
};
export default meta;

type FeedbackStatus =
  | 'submitted'
  | 'acknowledged'
  | 'addressed'
  | 'verified'
  | 'clarification-needed'
  | 'unable-to-address';

interface EvidenceItem {
  readonly id: string;
  readonly label: string;
  readonly revision: string;
  readonly sizeLabel: string;
  readonly state: 'ready' | 'stale' | 'unavailable';
  readonly excerpt: string;
  readonly integrityHash: string;
}

interface FeedbackEntry {
  readonly id: string;
  readonly status: FeedbackStatus;
  readonly note: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly updatedAt: string;
}

interface CardFixture {
  readonly itemId: string;
  readonly revision: string;
  readonly recommendation: string;
  readonly rationale: string;
  readonly sourceBadges: readonly string[];
  readonly disposition: 'active' | 'snoozed' | 'dismissed';
  readonly expiryLabel: string;
  readonly assistantLabel: string;
  readonly ownerLabel: string;
  readonly evidence: EvidenceItem;
  readonly feedback?: readonly FeedbackEntry[];
}

const baseFixture: CardFixture = {
  itemId: 'opp_01J9WK7Q2M',
  revision: 'rev-3',
  recommendation: 'Review the release branch test summary before merging the scheduled migration.',
  rationale: 'Routine check finished 14 minutes ago and no active session is watching this branch.',
  sourceBadges: ['Routine', 'Checks'],
  disposition: 'active',
  expiryLabel: 'Expires today at 18:00',
  assistantLabel: 'Release assistant',
  ownerLabel: 'Verified owner only',
  evidence: {
    id: 'ev_01J9WK8A1P',
    label: 'Release check summary',
    revision: 'ev-rev-2',
    sizeLabel: '4.2 KiB of 64 KiB preview limit',
    state: 'ready',
    excerpt: '42 passed, 0 failed. Migration lock hash matches the staged schema. No permissions were changed.',
    integrityHash: 'sha256:9f2c...b41e',
  },
};

const feedbackEntries: readonly FeedbackEntry[] = [
  {
    id: 'fb-1',
    status: 'submitted',
    note: 'Please verify whether the rollback check also ran against Postgres 16.',
    itemId: 'opp_01J9WK7Q2M',
    itemRevision: 'rev-3',
    evidenceRevision: 'ev-rev-2',
    updatedAt: '09:12',
  },
  {
    id: 'fb-2',
    status: 'acknowledged',
    note: 'Logged against opp_01J9WK7Q2M rev-3 and queued for the release assistant.',
    itemId: 'opp_01J9WK7Q2M',
    itemRevision: 'rev-3',
    evidenceRevision: 'ev-rev-2',
    updatedAt: '09:13',
  },
  {
    id: 'fb-3',
    status: 'addressed',
    note: 'Added the Postgres 16 rollback note to evidence revision ev-rev-3.',
    itemId: 'opp_01J9WK7Q2M',
    itemRevision: 'rev-3',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:18',
  },
  {
    id: 'fb-4',
    status: 'verified',
    note: 'Confirmed rollback output matches the revised snapshot hash.',
    itemId: 'opp_01J9WK7Q2M',
    itemRevision: 'rev-3',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:20',
  },
  {
    id: 'fb-5',
    status: 'clarification-needed',
    note: 'Which environment should be treated as the staging baseline for the next run?',
    itemId: 'opp_01J9WK7Q2M',
    itemRevision: 'rev-3',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:22',
  },
  {
    id: 'fb-6',
    status: 'unable-to-address',
    note: 'Cannot access external billing logs under the current read-only scope.',
    itemId: 'opp_01J9WK7Q2M',
    itemRevision: 'rev-3',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:24',
  },
];

function feedbackTone(status: FeedbackStatus): 'neutral' | 'info' | 'ok' | 'running' {
  if (status === 'verified') return 'ok';
  if (status === 'addressed' || status === 'acknowledged') return 'info';
  if (status === 'clarification-needed' || status === 'unable-to-address') return 'running';
  return 'neutral';
}

function feedbackLabel(status: FeedbackStatus): string {
  switch (status) {
    case 'submitted':
      return 'Submitted';
    case 'acknowledged':
      return 'Acknowledged';
    case 'addressed':
      return 'Addressed';
    case 'verified':
      return 'Verified';
    case 'clarification-needed':
      return 'Clarification needed';
    case 'unable-to-address':
      return 'Unable to address';
  }
}

function Frame({
  children,
  dark = false,
  narrow = false,
  largeText = false,
}: {
  children: ReactNode;
  dark?: boolean;
  narrow?: boolean;
  largeText?: boolean;
}) {
  const darkTheme = dark ? builtinTheme('po-nord-dark') : undefined;
  const vars = darkTheme
    ? ({ ...themeCssVariables(darkTheme), colorScheme: darkTheme.scheme } as CSSProperties)
    : undefined;
  return (
    <div
      style={vars}
      className={
        narrow
          ? 'min-h-screen w-full max-w-[390px] bg-po-bg p-4 text-po-hi'
          : 'min-h-screen w-full bg-po-bg p-6 text-po-hi'
      }
    >
      <div
        className={narrow ? 'mx-auto flex w-full flex-col gap-4' : 'mx-auto flex w-full max-w-[720px] flex-col gap-4'}
        style={largeText ? { fontSize: '125%', lineHeight: 1.45 } : undefined}
      >
        {children}
      </div>
    </div>
  );
}

function ProactiveCard({
  fixture,
  showEvidence = false,
  showFeedback = false,
  largeText = false,
}: {
  fixture: CardFixture;
  showEvidence?: boolean;
  showFeedback?: boolean;
  largeText?: boolean;
}) {
  return (
    <section aria-label="Proactive review note" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionLabel>Proactive note</SectionLabel>
        <span className="font-mono text-sm text-po-dim">
          {fixture.itemId} / {fixture.revision}
        </span>
      </div>

      <Panel>
        <PanelHeader className="flex-wrap justify-between gap-2 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge tone="info" size="sm">
              {fixture.disposition === 'active' ? 'Optional review' : fixture.disposition}
            </StatusBadge>
            {fixture.sourceBadges.map((badge) => (
              <Badge key={badge} tone="neutral" size="xs">
                {badge}
              </Badge>
            ))}
          </div>
          <span className="text-sm text-po-dim">{fixture.expiryLabel}</span>
        </PanelHeader>

        <PanelBody className="flex flex-col gap-3 bg-po-panel py-3">
          <div className="flex flex-col gap-1.5">
            <h2 className={largeText ? 'text-lg font-semibold text-po-hi' : 'text-base font-semibold text-po-hi'}>
              {fixture.recommendation}
            </h2>
            <p className="text-sm text-po-dim">{fixture.rationale}</p>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-po-dim">
            <span>{fixture.assistantLabel}</span>
            <span aria-hidden="true">|</span>
            <span>{fixture.ownerLabel}</span>
            <span aria-hidden="true">|</span>
            <span>No automatic alert sent</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button variant="primary" size="md">
              Open evidence
            </Button>
            <Button variant="outline" size="md">
              Snooze
            </Button>
            <Button variant="ghost" size="md">
              Dismiss
            </Button>
          </div>
        </PanelBody>
      </Panel>

      {showEvidence ? (
        <Panel aria-label="Revision-pinned evidence preview">
          <PanelHeader className="flex-wrap justify-between gap-2 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-po-hi">{fixture.evidence.label}</span>
              <Badge tone="neutral" size="xs">
                {fixture.evidence.revision}
              </Badge>
            </div>
            <span className="text-sm text-po-dim">{fixture.evidence.sizeLabel}</span>
          </PanelHeader>

          <PanelBody className="flex flex-col gap-2 py-3">
            {fixture.evidence.state === 'ready' ? (
              <>
                <p className="text-sm text-po-hi">{fixture.evidence.excerpt}</p>
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-po-dim">
                  <span className="font-mono">{fixture.evidence.integrityHash}</span>
                  <span>Reauthorized on every view. Separate from permission approvals.</span>
                </div>
              </>
            ) : (
              <EmptyState
                size="compact"
                surface="plain"
                tone="neutral"
                title={
                  fixture.evidence.state === 'stale'
                    ? 'Evidence changed since this note was created'
                    : 'Evidence is no longer available'
                }
                description="This preview stays paused until the latest authorized snapshot is loaded. Proactive notes never grant new permissions."
                action={{ label: 'Try again', onAction: () => undefined }}
              />
            )}
          </PanelBody>
        </Panel>
      ) : null}

      {showFeedback && fixture.feedback ? (
        <Panel aria-label="Exact-item feedback status">
          <PanelHeader className="flex-wrap justify-between gap-2 py-2">
            <span className="font-semibold text-po-hi">Item feedback</span>
            <span className="font-mono text-sm text-po-dim">
              {fixture.itemId} / {fixture.revision}
            </span>
          </PanelHeader>
          <PanelBody className="flex flex-col gap-2 py-3">
            {fixture.feedback.map((entry) => (
              <div key={entry.id} className="flex flex-col gap-1 rounded border border-po-border bg-po-panel px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <StatusBadge tone={feedbackTone(entry.status)} size="xs">
                    {feedbackLabel(entry.status)}
                  </StatusBadge>
                  <span className="font-mono text-sm text-po-dim">
                    {entry.evidenceRevision} / {entry.updatedAt}
                  </span>
                </div>
                <p className="text-sm text-po-hi">{entry.note}</p>
              </div>
            ))}
          </PanelBody>
        </Panel>
      ) : null}
    </section>
  );
}

export const Playground = {
  render: () => (
    <Frame>
      <ProactiveCard fixture={baseFixture} />
    </Frame>
  ),
};

export const Dark = {
  render: () => (
    <Frame dark>
      <ProactiveCard fixture={baseFixture} showEvidence />
    </Frame>
  ),
};

export const EvidencePreview = {
  render: () => (
    <Frame>
      <ProactiveCard fixture={baseFixture} showEvidence />
    </Frame>
  ),
};

export const FeedbackLifecycle = {
  render: () => (
    <Frame>
      <ProactiveCard fixture={{ ...baseFixture, feedback: feedbackEntries }} showFeedback />
    </Frame>
  ),
};

export const EvidenceUnavailable = {
  render: () => (
    <Frame>
      <ProactiveCard
        fixture={{
          ...baseFixture,
          evidence: { ...baseFixture.evidence, state: 'stale' },
        }}
        showEvidence
      />
    </Frame>
  ),
};

export const LongLocalizedCopy = {
  render: () => (
    <Frame>
      <ProactiveCard
        fixture={{
          ...baseFixture,
          recommendation:
            'Überprüfen Sie die zusammengefassten Testergebnisse des Veröffentlichungszweigs, bevor die geplante Datenbankmigration für den produktiven Mandantenbereich freigegeben wird.',
          rationale:
            'Die automatische Routineprüfung wurde vor vierzehn Minuten erfolgreich abgeschlossen. Kein aktiver Arbeitsbereich beobachtet diese Änderung derzeit, daher liegt diese ruhige Empfehlung ohne Dringlichkeitsmeldung bereit.',
          sourceBadges: ['Routineprüfung', 'Datenbankmigration', 'Freigabe-Hinweis'],
        }}
        showEvidence
      />
    </Frame>
  ),
};

export const LargeText = {
  render: () => (
    <Frame largeText>
      <ProactiveCard fixture={baseFixture} showEvidence largeText />
    </Frame>
  ),
};

export const NarrowViewport = {
  render: () => (
    <Frame narrow>
      <ProactiveCard fixture={baseFixture} showEvidence />
    </Frame>
  ),
};
