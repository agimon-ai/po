import {
  Badge,
  Button,
  EmptyState,
  InfoStrip,
  Panel,
  PanelBody,
  PanelHeader,
  PoNativeProvider,
  SectionLabel,
  StatusBadge,
  fontOf,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

export const meta = {
  title: 'Native/Design/Proactive opportunity card',
  tags: ['style-system', 'mockup', 'native'],
};
export { meta as default };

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
    sizeLabel: '4.2 KiB of 64 KiB limit',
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
    evidenceRevision: 'ev-rev-2',
    updatedAt: '09:12',
  },
  {
    id: 'fb-2',
    status: 'acknowledged',
    note: 'Logged against opp_01J9WK7Q2M rev-3 and queued for the release assistant.',
    evidenceRevision: 'ev-rev-2',
    updatedAt: '09:13',
  },
  {
    id: 'fb-3',
    status: 'addressed',
    note: 'Added the Postgres 16 rollback note to evidence revision ev-rev-3.',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:18',
  },
  {
    id: 'fb-4',
    status: 'verified',
    note: 'Confirmed rollback output matches the revised snapshot hash.',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:20',
  },
  {
    id: 'fb-5',
    status: 'clarification-needed',
    note: 'Which environment should be treated as the staging baseline for the next run?',
    evidenceRevision: 'ev-rev-3',
    updatedAt: '09:22',
  },
  {
    id: 'fb-6',
    status: 'unable-to-address',
    note: 'Cannot access external billing logs under the current read-only scope.',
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

function ProactivePhone({
  fixture,
  dark = false,
  narrow = false,
  largeText = false,
  showEvidence = false,
  showFeedback = false,
}: {
  fixture: CardFixture;
  dark?: boolean;
  narrow?: boolean;
  largeText?: boolean;
  showEvidence?: boolean;
  showFeedback?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');

  return (
    <PoNativeProvider>
      <View style={[styles.screen, narrow && styles.narrowScreen]}>
        <View style={styles.headerRow}>
          <SectionLabel>Proactive note</SectionLabel>
          <Text style={[styles.monoMeta, largeText && styles.largeBody]}>
            {fixture.itemId} / {fixture.revision}
          </Text>
        </View>

        <Panel>
          <PanelHeader style={styles.panelHeader}>
            <View style={styles.badgeRow}>
              <StatusBadge tone="info" size="sm">
                {fixture.disposition === 'active' ? 'Optional review' : fixture.disposition}
              </StatusBadge>
              {fixture.sourceBadges.map((badge) => (
                <Badge key={badge} tone="neutral" size="xs">
                  {badge}
                </Badge>
              ))}
            </View>
            <Text style={[styles.metaText, largeText && styles.largeBody]}>{fixture.expiryLabel}</Text>
          </PanelHeader>

          <PanelBody style={styles.cardBody}>
            <Text style={[styles.title, largeText && styles.largeTitle]}>{fixture.recommendation}</Text>
            <Text style={[styles.bodyDim, largeText && styles.largeBody]}>{fixture.rationale}</Text>
            <Text style={[styles.metaText, largeText && styles.largeBody]}>
              {fixture.assistantLabel} | {fixture.ownerLabel} | No alert sent
            </Text>

            <View style={styles.actions}>
              <Button variant="primary" size="lg" style={styles.touchTarget} onPress={() => undefined}>
                Open evidence
              </Button>
              <View style={styles.secondaryActions}>
                <Button variant="outline" size="md" style={styles.secondaryButton} onPress={() => undefined}>
                  Snooze
                </Button>
                <Button variant="ghost" size="md" style={styles.secondaryButton} onPress={() => undefined}>
                  Dismiss
                </Button>
              </View>
            </View>
          </PanelBody>
        </Panel>

        {showEvidence ? (
          <Panel>
            <PanelHeader style={styles.panelHeader}>
              <View style={styles.badgeRow}>
                <Text style={[styles.evidenceTitle, largeText && styles.largeBody]}>{fixture.evidence.label}</Text>
                <Badge tone="neutral" size="xs">
                  {fixture.evidence.revision}
                </Badge>
              </View>
              <Text style={[styles.metaText, largeText && styles.largeBody]}>{fixture.evidence.sizeLabel}</Text>
            </PanelHeader>
            <PanelBody style={styles.cardBody}>
              {fixture.evidence.state === 'ready' ? (
                <>
                  <Text style={[styles.body, largeText && styles.largeBody]}>{fixture.evidence.excerpt}</Text>
                  <Text style={[styles.monoMeta, largeText && styles.largeBody]}>{fixture.evidence.integrityHash}</Text>
                  <InfoStrip message="Reauthorized on every view. Separate from permission approvals." />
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
                  description="Preview stays paused until the latest authorized snapshot loads."
                  action={{ label: 'Try again', onAction: () => undefined }}
                />
              )}
            </PanelBody>
          </Panel>
        ) : null}

        {showFeedback && fixture.feedback ? (
          <Panel>
            <PanelHeader style={styles.panelHeader}>
              <Text style={[styles.evidenceTitle, largeText && styles.largeBody]}>Item feedback</Text>
              <Text style={[styles.monoMeta, largeText && styles.largeBody]}>
                {fixture.itemId} / {fixture.revision}
              </Text>
            </PanelHeader>
            <PanelBody style={styles.cardBody}>
              {fixture.feedback.map((entry) => (
                <View key={entry.id} style={styles.feedbackRow}>
                  <View style={styles.feedbackHeader}>
                    <StatusBadge tone={feedbackTone(entry.status)} size="xs">
                      {feedbackLabel(entry.status)}
                    </StatusBadge>
                    <Text style={styles.monoMeta}>
                      {entry.evidenceRevision} / {entry.updatedAt}
                    </Text>
                  </View>
                  <Text style={[styles.body, largeText && styles.largeBody]}>{entry.note}</Text>
                </View>
              ))}
            </PanelBody>
          </Panel>
        ) : null}
      </View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: {
    width: 390,
    minHeight: 844,
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(4),
    gap: theme.spacing(3),
  },
  narrowScreen: {
    width: 320,
    padding: theme.spacing(3),
  },
  headerRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
  },
  panelHeader: {
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: theme.spacing(1.5),
    paddingVertical: theme.spacing(2),
  },
  badgeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(1.5),
  },
  cardBody: {
    backgroundColor: theme.colors.panel,
    gap: theme.spacing(2.5),
    paddingVertical: theme.spacing(3),
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  largeTitle: {
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
  },
  evidenceTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  bodyDim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  largeBody: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  metaText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  monoMeta: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  actions: {
    gap: theme.spacing(2),
    paddingTop: theme.spacing(1),
  },
  touchTarget: {
    minHeight: 44,
    width: '100%',
  },
  secondaryActions: {
    flexDirection: 'row',
    gap: theme.spacing(2),
  },
  secondaryButton: {
    flex: 1,
    minHeight: 44,
  },
  feedbackRow: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    padding: theme.spacing(2.5),
    gap: theme.spacing(1.5),
  },
  feedbackHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(1),
  },
}));

export const Playground = {
  render: () => <ProactivePhone fixture={baseFixture} />,
};

export const Dark = {
  render: () => <ProactivePhone fixture={baseFixture} dark showEvidence />,
};

export const NarrowPhone = {
  render: () => <ProactivePhone fixture={baseFixture} narrow showEvidence />,
};

export const NarrowPhoneDark = {
  render: () => <ProactivePhone fixture={baseFixture} narrow dark showEvidence />,
};

export const EvidencePreview = {
  render: () => <ProactivePhone fixture={baseFixture} showEvidence />,
};

export const FeedbackLifecycle = {
  render: () => <ProactivePhone fixture={{ ...baseFixture, feedback: feedbackEntries }} showFeedback />,
};

export const EvidenceUnavailable = {
  render: () => (
    <ProactivePhone
      fixture={{
        ...baseFixture,
        evidence: { ...baseFixture.evidence, state: 'stale' },
      }}
      showEvidence
    />
  ),
};

export const LongLocalizedCopy = {
  render: () => (
    <ProactivePhone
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
  ),
};

export const LargeText = {
  render: () => <ProactivePhone fixture={baseFixture} largeText showEvidence />,
};
