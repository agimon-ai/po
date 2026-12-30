import { useT } from '@agimon-ai/po-core/native';
import { Badge, CheckIcon, fontOf, SectionLabel, Spinner } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { api } from '../../../../../../../generated/client.native';
import { brainSummaryView, type BrainSummaryView } from '../_lib/brainSummaryView';

export type BrainSummaryState =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'ready'; readonly view: BrainSummaryView };

/**
 * Reads the session's /health, /latent and /proposals once per session. Health
 * is required; a missing catalog (404) or proposal store (503) only empties its
 * section. Read-only: approvals stay in the approval activity section.
 */
export function BrainSummaryContainer({ sessionId }: { sessionId: string }) {
  const t = useT();
  const [state, setState] = useState<BrainSummaryState>({ status: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    const session = api.session(sessionId);
    setState({ status: 'loading' });
    void Promise.all([session.health({ signal }), session.latent({ signal }), session.proposals({ signal })])
      .then(([health, latent, proposals]) => {
        if (signal.aborted) return;
        if (!health.ok) {
          setState({ status: 'error', message: t('help.ui.brainSummaryUnavailable', 'Brain summary is unavailable.') });
          return;
        }
        setState({
          status: 'ready',
          view: brainSummaryView({
            health: health.data,
            ...(latent.ok ? { latent: latent.data } : {}),
            ...(proposals.ok ? { proposals: proposals.data } : {}),
          }),
        });
      })
      .catch(() => {
        if (!signal.aborted)
          setState({ status: 'error', message: t('help.ui.brainSummaryUnavailable', 'Brain summary is unavailable.') });
      });
    return () => controller.abort();
  }, [sessionId, t]);
  return <BrainSummary state={state} />;
}

/** Phone-first summary of setup health, capabilities and recent self-improvement proposals. */
export function BrainSummary({ state }: { state: BrainSummaryState }) {
  const t = useT();
  if (state.status === 'loading')
    return (
      <View style={styles.panel}>
        <Spinner label={t('help.ui.loadingBrainSummary', 'Loading brain summary')} />
      </View>
    );
  if (state.status === 'error')
    return (
      <View style={styles.panel}>
        <Text selectable style={[styles.small, styles.error]}>
          {state.message}
        </Text>
      </View>
    );
  const { view } = state;
  return (
    <View style={styles.panel}>
      <View style={styles.section}>
        <SectionLabel>{t('help.ui.setupAndPackageHealth', 'Setup and package health')}</SectionLabel>
        {view.failures.length === 0 ? (
          <View style={styles.row}>
            <CheckIcon size={14} color="green" />
            <Text style={[styles.small, styles.text]}>
              {view.ready
                ? t('help.ui.noSetupProblems', 'No setup or package problems.')
                : t('help.ui.sessionNotReady', 'The session is still starting.')}
            </Text>
          </View>
        ) : (
          view.failures.map((failure, index) => (
            <View key={`${String(index)}-${failure.message}`} style={styles.entry}>
              {failure.packageName !== undefined ? (
                <Text numberOfLines={1} style={[styles.mono, styles.text]}>
                  {failure.packageName}
                </Text>
              ) : null}
              <Text selectable style={[styles.small, styles.error]}>
                {failure.message}
              </Text>
            </View>
          ))
        )}
        {!view.storeAvailable ? (
          <Text style={[styles.small, styles.faint]}>
            {t(
              'help.ui.proposalStoreUnavailable',
              'Self-improve proposals need po/db, which this host does not provide.',
            )}
          </Text>
        ) : null}
      </View>
      <View style={styles.section}>
        <SectionLabel>{t('help.ui.activeAndLatentCapabilities', 'Active and latent capabilities')}</SectionLabel>
        {!view.latentAvailable || view.total === 0 ? (
          <Text style={[styles.small, styles.faint]}>
            {view.latentAvailable
              ? t('help.ui.noLatentCapabilities', 'No latent capabilities in this session.')
              : t('help.ui.latentCatalogUnavailable', 'This host has no latent catalog.')}
          </Text>
        ) : (
          <>
            <View style={styles.figures}>
              <Figure label={t('help.ui.active', 'Active')} value={view.active} />
              <Figure label={t('help.ui.requestable', 'Requestable')} value={view.requestable} />
              <Figure label={t('help.ui.sources', 'Sources')} value={view.sources} />
            </View>
            <View style={styles.wrapRow}>
              {view.kinds.map((kind) => (
                <Badge key={kind.kind} size="xs">
                  {t('help.ui.kindCount', '{kind} {active}/{total}', {
                    kind: kind.kind,
                    active: kind.active,
                    total: kind.active + kind.latent,
                  })}
                </Badge>
              ))}
            </View>
            {view.capabilities.map((capability) => (
              <View key={capability.id} style={styles.row}>
                <Text
                  numberOfLines={1}
                  style={[styles.mono, capability.active ? styles.text : styles.dim, styles.name]}
                >
                  {capability.label}
                </Text>
                <Badge size="xs" tone={capability.active ? 'green' : capability.requestable ? 'blue' : 'neutral'}>
                  {capability.active
                    ? t('help.ui.active', 'Active')
                    : capability.requestable
                      ? t('help.ui.requestable', 'Requestable')
                      : t('help.ui.latent', 'Latent')}
                </Badge>
              </View>
            ))}
            {view.hiddenCapabilities > 0 ? (
              <Text style={[styles.small, styles.faint]}>
                {t('help.ui.moreItems', 'and {count} more', { count: view.hiddenCapabilities })}
              </Text>
            ) : null}
          </>
        )}
      </View>
      {view.storeAvailable ? (
        <View style={styles.section}>
          <SectionLabel>{t('help.ui.recentProposals', 'Recent self-improvement proposals')}</SectionLabel>
          {view.proposals.length === 0 ? (
            <Text style={[styles.small, styles.faint]}>{t('help.ui.noProposals', 'No proposals yet.')}</Text>
          ) : (
            view.proposals.map((proposal) => (
              <View key={proposal.id} style={styles.entry}>
                <View style={styles.row}>
                  <Text numberOfLines={1} ellipsizeMode="head" style={[styles.mono, styles.text, styles.name]}>
                    {proposal.path}
                  </Text>
                  <Badge
                    size="xs"
                    tone={
                      proposal.state === 'applied'
                        ? 'green'
                        : proposal.state === 'failed'
                          ? 'red'
                          : proposal.state === 'pending'
                            ? 'yellow'
                            : 'neutral'
                    }
                  >
                    {proposal.state}
                  </Badge>
                </View>
                <Text numberOfLines={2} style={[styles.small, styles.dim]}>
                  {proposal.gap}
                </Text>
                {proposal.diff.length > 0 ? (
                  <View style={styles.diff}>
                    {proposal.diff.map((line, index) => (
                      <Text
                        key={`${String(index)}-${line}`}
                        numberOfLines={1}
                        style={[
                          styles.mono,
                          line.startsWith('+') && !line.startsWith('+++')
                            ? styles.added
                            : line.startsWith('-') && !line.startsWith('---')
                              ? styles.error
                              : styles.dim,
                        ]}
                      >
                        {line}
                      </Text>
                    ))}
                    {proposal.hiddenLines > 0 ? (
                      <Text style={[styles.small, styles.faint]}>
                        {t('help.ui.moreLines', '{count} more lines', { count: proposal.hiddenLines })}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

function Figure({ label, value }: { label: string; value: number }) {
  return (
    <View style={styles.figure}>
      <Text numberOfLines={1} style={[styles.small, styles.dim]}>
        {label}
      </Text>
      <Text numberOfLines={1} style={[styles.value, styles.hi]}>
        {value}
      </Text>
    </View>
  );
}

/** Numbers line up down a column. */
const TABULAR = ['tabular-nums'] as ['tabular-nums'];

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: {
    gap: theme.spacing(4),
    padding: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  section: { gap: theme.spacing(2) },
  entry: { gap: theme.spacing(0.5) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minWidth: 0 },
  wrapRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: theme.spacing(2) },
  name: { flex: 1, minWidth: 0 },
  figures: { flexDirection: 'row' },
  figure: { flex: 1, gap: theme.spacing(0.5), paddingRight: theme.spacing(2) },
  diff: {
    gap: theme.spacing(0.5),
    padding: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.bg,
  },
  small: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  value: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    fontVariant: TABULAR,
  },
  text: { color: theme.colors.text },
  hi: { color: theme.colors.hi },
  dim: { color: theme.colors.dim },
  faint: { color: theme.colors.faint },
  added: { color: theme.colors.green },
  error: { color: theme.colors.red },
}));
